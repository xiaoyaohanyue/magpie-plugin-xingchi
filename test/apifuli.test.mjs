import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApifuliPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"

const site = SITES.apifuli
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
const auth = { type: "api", key: "apifuli-key", panelToken: "apifuli-jwt", metadata: { site: "apifuli" } }

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "apifuli-"))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test("Apifuli 签到读取兑换状态并领取，映射人民币余额与连续天数", async () => {
  const calls = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    expect(target.origin).toBe(new URL(site.baseUrl).origin)
    expect(target.pathname).toBe("/api/v1/redeem/checkin")
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer apifuli-jwt")
    const method = init?.method ?? "GET"
    calls.push([method, target.search])
    if (method === "GET") {
      expect(target.searchParams.get("month")).toMatch(/^\d{4}-\d{2}$/)
      return json({
        enabled: true, checked_in: false, reward: 1.5, consecutive_days: 2,
        rewards: [0.5, 1, 1.5, 2, 2.5], records: [],
      })
    }
    return json({ reward: 2, consecutive_days: 3, checked_in: true })
  }, async () => {
    const plugin = await ApifuliPlugin({})
    const outcome = await plugin.auth.checkin(async () => auth)
    expect(outcome.outcome).toBe("claimed")
    expect(outcome.credit).toBe(2)
    expect(outcome.streak).toBe(3)
    expect(outcome.until).toBe(nextBeijingMidnight())
    expect(outcome.message).toContain("¥2")
    expect(calls.map(([method]) => method)).toEqual(["GET", "POST"])
  })
})

test("Apifuli 已签到、未开放与用量窗口按站点返回", async () => {
  await withFetch(async (url) => {
    const target = new URL(String(url))
    expect(target.origin).toBe(new URL(site.baseUrl).origin)
    if (target.pathname === "/v1/usage") {
      return Response.json({
        balance: 8, unit: "CNY",
        usage: { today: { requests: 5, total_tokens: 1000, actual_cost: 1.5 } },
      })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ dedicated_balance: 3 })
    if (target.pathname === "/api/v1/redeem/checkin") {
      return json({ enabled: true, checked_in: true, reward: 2.5, consecutive_days: 4 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await ApifuliPlugin({})
    const done = await plugin.auth.checkin(async () => auth)
    expect(done.outcome).toBe("done")
    expect(done.streak).toBe(4)
    expect(done.until).toBe(nextBeijingMidnight())

    const usage = await plugin.auth.usage(async () => auth)
    expect(usage.balance).toBe("8.00 CNY")
    expect(usage.windows.some(item => ["余额", "累计消费"].includes(item.name))).toBe(true)
    expect(usage.windows.some(item => item.name === "今日消费")).toBe(true)
    const window = usage.windows.find(item => item.name === "每日签到")
    expect(window.display).toBe("今日已签到 · 连续 4 天")
    expect(window.resetsAt).toBe(nextBeijingMidnight())
    expect(usage.windows.some(item => item.name === "专属额度")).toBe(true)
  })

  await withFetch(async (url) => {
    const target = new URL(String(url))
    if (target.pathname === "/api/v1/redeem/checkin") return new Response("404 page not found", { status: 404 })
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await ApifuliPlugin({})
    const missing = await plugin.auth.checkin(async () => auth)
    expect(missing.outcome).toBe("inactive")
    expect(missing.message).toContain("Apifuli")
  })
})

test("Apifuli 不学习轮次也不压缩历史，即使选项开启也原样发送", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${site.baseUrl}/responses`)
      const body = JSON.parse(init.body)
      sent.push(body)
      return Response.json({ error: {
        code: "session_turn_limit_exceeded",
        message: "当前会话已满 20 轮对话",
      } }, { status: 400 })
    }, async () => {
      const plugin = await ApifuliPlugin({ directory }, { historyPacking: true })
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
