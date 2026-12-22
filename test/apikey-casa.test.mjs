import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApikeyCasaPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"

const site = SITES.apikeyCasa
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
const auth = { type: "api", key: "apikey-casa-key", panelToken: "apikey-casa-jwt", metadata: { site: "apikey-casa" } }

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "apikey-casa-"))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test("Apikey Casa 读取兑换签到并领取，无连续天数时按北京时间重置", async () => {
  const calls = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    expect(target.origin).toBe(new URL(site.baseUrl).origin)
    expect(target.pathname).toBe("/api/v1/redeem/checkin")
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer apikey-casa-jwt")
    const method = init?.method ?? "GET"
    calls.push(method)
    if (method === "GET") return json({ reward: 10, checked_in: true, date: "2026-12-06" })
    return json({ reward: 10, checked_in: true, date: "2026-12-06" })
  }, async () => {
    const plugin = await ApikeyCasaPlugin({})
    const done = await plugin.auth.checkin(async () => auth)
    expect(done.outcome).toBe("done")
    expect(done.until).toBe(nextBeijingMidnight())
    expect(calls).toEqual(["GET"])
  })

  const claimCalls = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const method = init?.method ?? "GET"
    claimCalls.push(method)
    if (method === "GET") return json({ reward: 10, checked_in: false, date: "2026-12-06" })
    return json({ reward: 10, checked_in: true, date: "2026-12-06" })
  }, async () => {
    const plugin = await ApikeyCasaPlugin({})
    const claimed = await plugin.auth.checkin(async () => auth)
    expect(claimed.outcome).toBe("claimed")
    expect(claimed.credit).toBe(10)
    expect(claimed.until).toBe(nextBeijingMidnight())
    expect(claimCalls).toEqual(["GET", "POST"])
  })
})

test("Apikey Casa 用量卡片显示额度、今日消费和签到", async () => {
  await withFetch(async (url) => {
    const target = new URL(String(url))
    expect(target.origin).toBe(new URL(site.baseUrl).origin)
    if (target.pathname === "/v1/usage") {
      return Response.json({
        balance: 100, unit: "USD",
        usage: { today: { requests: 5, total_tokens: 1000, actual_cost: 1.5 } },
        daily_usage: [],
      })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ balance: 100 })
    if (target.pathname === "/api/v1/redeem/checkin") {
      return json({ reward: 10, checked_in: true, date: "2026-12-06" })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await ApikeyCasaPlugin({})
    const usage = await plugin.auth.usage(async () => auth)
    expect(usage.balance).toBe("100.00 USD")
    expect(usage.windows.some(item => ["余额", "累计消费"].includes(item.name))).toBe(true)
    expect(usage.windows.some(item => item.name === "今日消费")).toBe(true)
    const checkin = usage.windows.find(item => item.name === "每日签到")
    expect(checkin.display).toContain("今日已签到")
    expect(checkin.resetsAt).toBe(nextBeijingMidnight())
  })
})

test("Apikey Casa 额度刷新时自动补签一次", async () => {
  const calls = []
  const autoAuth = { type: "api", key: "auto-checkin-key", panelToken: "auto-checkin-jwt", metadata: { site: "apikey-casa" } }
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const method = init?.method ?? "GET"
    if (target.pathname === "/v1/usage") {
      return Response.json({ balance: 10, unit: "USD", usage: { today: {} }, daily_usage: [] })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ balance: 10 })
    if (target.pathname === "/api/v1/usage/dashboard/stats") return json({})
    if (target.pathname === "/api/v1/redeem/checkin") {
      calls.push(method)
      return json({ reward: 10, checked_in: method === "POST" })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await ApikeyCasaPlugin({})
    await plugin.auth.usage(async () => autoAuth)
    // 自动签到是后台任务，等它跑完再断言。
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(calls.filter(method => method === "POST")).toHaveLength(1)
    expect(calls).toContain("GET")
  })
})

test("Apikey Casa 网关额度超时时仍用面板数据返回", async () => {
  const timeoutAuth = { type: "api", key: "timeout-key", panelToken: "timeout-jwt", metadata: { site: "apikey-casa" } }
  await withFetch(async (url) => {
    const target = new URL(String(url))
    if (target.pathname === "/v1/usage") {
      throw new DOMException("The operation timed out.", "TimeoutError")
    }
    if (target.pathname === "/api/v1/usage/dashboard/stats") {
      return json({ total_actual_cost: 12, today_actual_cost: 2, today_requests: 3, today_tokens: 100 })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ balance: 88 })
    if (target.pathname === "/api/v1/redeem/checkin") return json({ reward: 10, checked_in: true })
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await ApikeyCasaPlugin({})
    const usage = await plugin.auth.usage(async () => timeoutAuth)
    expect(usage.error).toBeUndefined()
    expect(usage.balance).toBe("88.00 USD")
    expect(usage.windows.some(item => ["余额", "累计消费"].includes(item.name))).toBe(true)
    expect(usage.windows.some(item => item.name === "今日消费")).toBe(true)
  })
})

test("Apikey Casa 不学习轮次也不压缩历史", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${site.baseUrl}/responses`)
      sent.push(JSON.parse(init.body))
      return Response.json({ error: {
        code: "session_turn_limit_exceeded", message: "当前会话已满 20 轮对话",
      } }, { status: 400 })
    }, async () => {
      const plugin = await ApikeyCasaPlugin({ directory }, { historyPacking: true })
      const client = await plugin.auth.loader(async () => auth)
      const response = await client.fetch(`${site.baseUrl}/responses`, {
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
