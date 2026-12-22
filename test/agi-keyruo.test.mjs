import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AGIPlugin, KeyRuoPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"

const json = data => Response.json({ code: 0, data })
const userCount = input => input.filter(item => item?.role === "user").length
const conversation = count => Array.from({ length: count }, (_, i) => [
  { role: "user", content: `Keep exact value ${i}` },
  ...(i + 1 < count ? [{ role: "assistant", content: `Reply ${i}` }] : []),
]).flat()

const accounts = {
  agi: { type: "api", key: "agi-key", panelToken: "agi-jwt", metadata: { site: "agi" } },
  keyruo: { type: "api", key: "keyruo-key", panelToken: "keyruo-jwt", metadata: { site: "keyruo" } },
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "agi-keyruo-"))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test("AGI 与 KEY RUO 各自是独立供应商，且不标自动签到", async () => {
  for (const [factory, id, name] of [
    [AGIPlugin, "agi", "AGI"],
    [KeyRuoPlugin, "keyruo", "KEY RUO"],
  ]) {
    const plugin = await factory({})
    const cfg = {}
    await plugin.config(cfg)
    expect(Object.keys(cfg.provider)).toEqual([id])
    expect(plugin.auth.provider).toBe(id)
    expect(cfg.provider[id].name).toBe(name)
    const labels = plugin.auth.methods.map(method => method.label)
    expect(labels.length).toBe(3)
    expect(labels.every(label => label.startsWith(name))).toBe(true)
    expect(labels.every(label => !label.includes("自动签到"))).toBe(true)
  }
})

test("AGI 与 KEY RUO 用量卡片显示面板计费与余额，没有签到窗口", async () => {
  for (const [factory, site, stats] of [
    [AGIPlugin, SITES.agi, { total_actual_cost: 7.5, today_actual_cost: 0.5, today_requests: 4, today_tokens: 900 }],
    [KeyRuoPlugin, SITES.keyruo, { total_actual_cost: 21.2, today_actual_cost: 1.1, today_requests: 6, today_tokens: 1200 }],
  ]) {
    const paths = []
    await withFetch(async (url) => {
      const target = new URL(String(url))
      expect(target.origin).toBe(new URL(site.baseUrl).origin)
      paths.push(target.pathname)
      if (target.pathname === "/v1/usage") {
        return Response.json({ code: "GROUP_DISABLED", message: "group disabled" }, { status: 403 })
      }
      if (target.pathname === "/api/v1/usage/dashboard/stats") return json(stats)
      if (target.pathname === "/api/v1/user/profile") return json({ balance: 88 })
      if (target.pathname === "/api/v1/user/checkin") {
        return Response.json({ message: "404 page not found" }, { status: 404 })
      }
      throw new Error(`Unexpected request: ${url}`)
    }, async () => {
      const plugin = await factory({})
      const usage = await plugin.auth.usage(async () => accounts[site.id])
      expect(usage.error).toBeUndefined()
      expect(usage.balance).toBe("88.00 USD")
      expect(usage.windows.find(item => item.name === "累计消费")?.display).toBe(`${stats.total_actual_cost.toFixed(2)} USD`)
      expect(usage.windows.find(item => item.name === "今日消费")?.display)
        .toContain(`${stats.today_actual_cost.toFixed(2)} USD`)
      expect(usage.windows.some(item => item.name === "每日签到")).toBe(false)
      expect(paths.some(path => path.includes("check-in") || path.includes("redeem"))).toBe(false)
    })
  }
})

test("AGI 与 KEY RUO 的签到接口返回未开放", async () => {
  for (const [factory, site] of [[AGIPlugin, SITES.agi], [KeyRuoPlugin, SITES.keyruo]]) {
    await withFetch(async (url) => {
      const target = new URL(String(url))
      expect(target.pathname).toBe("/api/v1/user/checkin")
      return Response.json({ message: "404 page not found" }, { status: 404 })
    }, async () => {
      const plugin = await factory({})
      const result = await plugin.auth.checkin(async () => accounts[site.id])
      expect(result.outcome).toBe("inactive")
    })
  }
})

test("AGI 不学习轮次也不压缩历史", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${SITES.agi.baseUrl}/responses`)
      sent.push(JSON.parse(init.body))
      return Response.json({ error: {
        code: "session_turn_limit_exceeded", message: "当前会话已满 20 轮对话",
      } }, { status: 400 })
    }, async () => {
      const plugin = await AGIPlugin({ directory }, { historyPacking: true })
      const client = await plugin.auth.loader(async () => accounts.agi)
      const response = await client.fetch(`${SITES.agi.baseUrl}/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-6.1-sol", input: conversation(25),
          store: true, previous_response_id: "old-response",
        }),
      })
      expect(response.status).toBe(400)
      expect(sent.length).toBe(1)
      expect(userCount(sent[0].input)).toBe(25)
      expect(sent[0].store).toBe(false)
      expect(sent[0].previous_response_id).toBeUndefined()
      expect(await readdir(directory)).not.toContain("xingchi-turn-limits.json")
    })
  })
})

test("KEY RUO 按 105 轮上限提前压缩，并识别上游的模型轮数报错", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${SITES.keyruo.baseUrl}/responses`)
      const input = JSON.parse(init.body).input
      const assistants = input.filter(item => item?.role === "assistant").length
      sent.push(assistants)
      if (assistants > 50) return Response.json({ error: {
        code: "invalid_request_error",
        message: "当前会话模型已回复 105 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话。" +
          "This conversation has reached 105 model turns. Run /compact to continue with a summarized context, or /new to start a new session.",
      } }, { status: 400 })
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await KeyRuoPlugin({ directory })
      const client = await plugin.auth.loader(async () => accounts.keyruo)
      const response = await client.fetch(`${SITES.keyruo.baseUrl}/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: conversation(106) }),
      })
      expect(response.status).toBe(200)
      // 首次按预设 105 打包（对齐后约 90 条）；收到 rejectedAt 报错后按学到的 45 预算再打包（约 39 条）。
      expect(sent[0]).toBeLessThanOrEqual(100)
      expect(sent.length).toBeGreaterThanOrEqual(2)
      expect(sent.at(-1)).toBeLessThan(sent[0])
    })
  })
})

test("KEY RUO 学习轮数并在超限后压缩历史", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${SITES.keyruo.baseUrl}/responses`)
      const body = JSON.parse(init.body)
      sent.push(userCount(body.input))
      if (userCount(body.input) > 10) return Response.json({ error: {
        code: "session_turn_limit_exceeded", message: "当前会话已满 10 轮对话",
      } }, { status: 400 })
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await KeyRuoPlugin({ directory })
      const client = await plugin.auth.loader(async () => accounts.keyruo)
      for (let round = 0; round < 2; round++) {
        const response = await client.fetch(`${SITES.keyruo.baseUrl}/responses`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-6.1-sol", input: conversation(21) }),
        })
        expect(response.status).toBe(200)
      }
      expect(sent).toEqual([21, 6, 6])
      expect(await readdir(directory)).toContain("xingchi-turn-limits.json")
    })
  })
})
