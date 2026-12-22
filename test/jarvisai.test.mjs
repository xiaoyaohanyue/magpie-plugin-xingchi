import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { JarvisAIPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"

const jarvisai = SITES.jarvisai
const json = data => Response.json({ code: 0, data })
const userCount = input => input.filter(item => item?.role === "user").length
const conversation = count => Array.from({ length: count }, (_, i) => [
  { role: "user", content: `Keep exact value ${i}` },
  ...(i + 1 < count ? [{ role: "assistant", content: `Reply ${i}` }] : []),
]).flat()
const nextBeijingMidnight = () => {
  const shifted = new Date(Date.now() + 8 * 60 * 60 * 1000)
  shifted.setUTCHours(24, 0, 0, 0)
  return new Date(shifted.getTime() - 8 * 60 * 60 * 1000).toISOString()
}

const jarvisaiAuth = {
  type: "api",
  key: "jarvisai-key",
  panelToken: "jarvisai-jwt",
  metadata: { site: "jarvisai" },
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "jarvisai-"))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test("JarvisAI 是独立供应商，浏览器登录标可自动签到", async () => {
  const plugin = await JarvisAIPlugin({})
  const cfg = {}
  await plugin.config(cfg)
  expect(Object.keys(cfg.provider)).toEqual(["jarvisai"])
  expect(plugin.auth.provider).toBe("jarvisai")
  expect(plugin.provider.id).toBe("jarvisai")
  expect(cfg.provider.jarvisai.name).toBe("JarvisAI")
  const labels = plugin.auth.methods.map(method => method.label)
  expect(labels.length).toBe(3)
  expect(labels[0]).toContain("可自动签到")
  expect(labels[2]).toContain("可自动签到")
})

test("JarvisAI 读取福利签到状态并领取", async () => {
  const seen = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    expect(target.origin).toBe(new URL(jarvisai.baseUrl).origin)
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer jarvisai-jwt")
    const method = init?.method ?? "GET"
    seen.push(`${method} ${target.pathname}`)
    if (target.pathname === "/perks/api/status") {
      return Response.json({
        user: { id: 7, name: "测试***", banned: false },
        checkin: { done: false, amount: 340, streak: 2, tomorrow: 360, ladder: [300, 320, 340, 360, 380, 400, 420], month: [], today: "20261213" },
      })
    }
    if (target.pathname === "/perks/api/checkin" && method === "POST") {
      return Response.json({ amount: 340, streak: 3 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await JarvisAIPlugin({})
    const claimed = await plugin.auth.checkin(async () => jarvisaiAuth)
    expect(claimed.outcome).toBe("claimed")
    expect(claimed.credit).toBe(340)
    expect(claimed.streak).toBe(3)
    expect(claimed.until).toBe(nextBeijingMidnight())
    expect(claimed.message).toContain("$340")
    expect(seen).toEqual(["GET /perks/api/status", "POST /perks/api/checkin"])
  })
})

test("JarvisAI 已签到时不重复领取", async () => {
  const seen = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const method = init?.method ?? "GET"
    seen.push(`${method} ${target.pathname}`)
    if (target.pathname === "/perks/api/status") {
      return Response.json({
        user: { id: 7, banned: false },
        checkin: { done: true, amount: 340, streak: 3, tomorrow: 360, ladder: [300, 320, 340, 360, 380, 400, 420], month: ["20261213"], today: "20261213" },
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await JarvisAIPlugin({})
    const done = await plugin.auth.checkin(async () => jarvisaiAuth)
    expect(done.outcome).toBe("done")
    expect(done.streak).toBe(3)
    expect(done.until).toBe(nextBeijingMidnight())
    expect(seen).toEqual(["GET /perks/api/status"])
  })
})

test("JarvisAI 账号被停用时签到不可用", async () => {
  await withFetch(async (url) => {
    const target = new URL(String(url))
    if (target.pathname === "/perks/api/status") {
      return Response.json({
        user: { id: 7, banned: true },
        checkin: { done: false, amount: 340, streak: 2 },
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await JarvisAIPlugin({})
    const result = await plugin.auth.checkin(async () => jarvisaiAuth)
    expect(result.outcome).toBe("inactive")
  })
})

test("JarvisAI 用量卡片显示签到窗口并在额度刷新时自动补签", async () => {
  const posts = []
  const autoAuth = { type: "api", key: "jarvisai-auto", panelToken: "jarvisai-auto-jwt", metadata: { site: "jarvisai" } }
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const method = init?.method ?? "GET"
    if (target.pathname === "/v1/usage") {
      return Response.json({ code: "GROUP_DISABLED", message: "group disabled" }, { status: 403 })
    }
    if (target.pathname === "/api/v1/usage/dashboard/stats") {
      return json({ total_actual_cost: 12.5, today_actual_cost: 1.25, today_requests: 3, today_tokens: 800 })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ balance: 66 })
    if (target.pathname === "/perks/api/status") {
      return Response.json({
        user: { id: 7, banned: false },
        checkin: { done: false, amount: 340, streak: 2, tomorrow: 360 },
      })
    }
    if (target.pathname === "/perks/api/checkin" && method === "POST") {
      posts.push(method)
      return Response.json({ amount: 340, streak: 3 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await JarvisAIPlugin({})
    const usage = await plugin.auth.usage(async () => autoAuth)
    expect(usage.error).toBeUndefined()
    expect(usage.balance).toBe("66.00 USD")
    const checkin = usage.windows.find(item => item.name === "每日签到")
    expect(checkin).toBeDefined()
    expect(checkin.display).toContain("今日可签到")
    expect(checkin.display).toContain("$340")
    expect(checkin.resetsAt).toBe(nextBeijingMidnight())
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(posts).toEqual(["POST"])
  })
})

test("JarvisAI 没有对话限制，不学习轮次也不压缩历史", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${jarvisai.baseUrl}/responses`)
      sent.push(JSON.parse(init.body))
      return Response.json({ error: {
        code: "session_turn_limit_exceeded", message: "当前会话已满 20 轮对话",
      } }, { status: 400 })
    }, async () => {
      const plugin = await JarvisAIPlugin({ directory }, { historyPacking: true })
      const client = await plugin.auth.loader(async () => jarvisaiAuth)
      const response = await client.fetch(`${jarvisai.baseUrl}/responses`, {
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
