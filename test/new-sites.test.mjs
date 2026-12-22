import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ChatflowsAIPlugin, OpenMindsPlugin, QingxiangPlugin, XingchiPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"

const qingxiang = SITES.qingxiang
const openminds = SITES.openminds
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

const qingxiangAuth = {
  type: "api",
  key: "qingxiang-key",
  panelToken: "qingxiang-jwt",
  metadata: { site: "qingxiang" },
}
const openmindsAuth = {
  type: "api",
  key: "openminds-key",
  panelToken: "openminds-jwt",
  metadata: { site: "openminds" },
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "new-sites-"))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test("轻享AI 读取签到状态并领取", async () => {
  const seen = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    expect(target.origin).toBe(new URL(qingxiang.baseUrl).origin)
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer qingxiang-jwt")
    const method = init?.method ?? "GET"
    seen.push(`${method} ${target.pathname}`)
    if (target.pathname === "/api/v1/check-in/status") {
      return json({ enabled: true, checked_in_today: false, today_reward: 3.2, current_streak: 4 })
    }
    if (target.pathname === "/api/v1/check-in") {
      return json({ already_checked_in: false, reward_amount: 3.2, current_streak: 5 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await QingxiangPlugin({})
    const claimed = await plugin.auth.checkin(async () => qingxiangAuth)
    expect(claimed.outcome).toBe("claimed")
    expect(claimed.credit).toBe(3.2)
    expect(claimed.streak).toBe(5)
    expect(claimed.until).toBe(nextBeijingMidnight())
    expect(seen).toEqual(["GET /api/v1/check-in/status", "POST /api/v1/check-in"])
  })
})

test("轻享AI 已签到时不重复领取", async () => {
  for (const claim of [
    null,
    { status: 200, body: { code: 0, data: { already_checked_in: true } } },
  ]) {
    const seen = []
    await withFetch(async (url, init) => {
      const target = new URL(String(url))
      const method = init?.method ?? "GET"
      seen.push(method)
      if (target.pathname === "/api/v1/check-in/status") {
        return json({ enabled: true, checked_in_today: true, current_streak: 6 })
      }
      if (target.pathname === "/api/v1/check-in" && claim) {
        return Response.json(claim.body, { status: claim.status })
      }
      throw new Error(`Unexpected request: ${url}`)
    }, async () => {
      const plugin = await QingxiangPlugin({})
      const done = await plugin.auth.checkin(async () => qingxiangAuth)
      expect(done.outcome).toBe("done")
      expect(done.streak).toBe(6)
      expect(done.until).toBe(nextBeijingMidnight())
      expect(seen).toEqual(["GET"])
    })
  }
})

test("轻享AI 领取接口返回 already_checked_in 时按已签到处理", async () => {
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    if (target.pathname === "/api/v1/check-in/status") {
      return json({ enabled: true, checked_in_today: false, today_reward: 2 })
    }
    if (target.pathname === "/api/v1/check-in" && init?.method === "POST") {
      return json({ already_checked_in: true })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await QingxiangPlugin({})
    const done = await plugin.auth.checkin(async () => qingxiangAuth)
    expect(done.outcome).toBe("done")
  })
})

test("轻享AI 用量卡片显示面板计费、余额和签到", async () => {
  await withFetch(async (url) => {
    const target = new URL(String(url))
    expect(target.origin).toBe(new URL(qingxiang.baseUrl).origin)
    if (target.pathname === "/v1/usage") {
      return Response.json({ code: "GROUP_DISABLED", message: "group disabled" }, { status: 403 })
    }
    if (target.pathname === "/api/v1/usage/dashboard/stats") {
      return json({ total_actual_cost: 12.5, today_actual_cost: 1.25, today_requests: 3, today_tokens: 800 })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ balance: 66 })
    if (target.pathname === "/api/v1/check-in/status") {
      return json({ enabled: true, checked_in_today: false, today_reward: 2, current_streak: 3 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await QingxiangPlugin({})
    const usage = await plugin.auth.usage(async () => qingxiangAuth)
    expect(usage.error).toBeUndefined()
    expect(usage.balance).toBe("66.00 USD")
    expect(usage.windows.find(item => item.name === "累计消费")?.display).toBe("12.50 USD")
    expect(usage.windows.find(item => item.name === "今日消费")?.display).toContain("1.25 USD")
    const checkin = usage.windows.find(item => item.name === "每日签到")
    expect(checkin.display).toContain("今日可签到")
    expect(checkin.display).toContain("¥2")
    expect(checkin.resetsAt).toBe(nextBeijingMidnight())
  })
})

test("轻享AI 额度刷新时自动补签一次", async () => {
  const calls = []
  const autoAuth = { type: "api", key: "qingxiang-auto", panelToken: "qingxiang-auto-jwt", metadata: { site: "qingxiang" } }
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const method = init?.method ?? "GET"
    if (target.pathname === "/v1/usage") {
      return Response.json({ balance: 8, unit: "USD", usage: { today: {} }, daily_usage: [] })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ balance: 8 })
    if (target.pathname === "/api/v1/usage/dashboard/stats") return json({})
    if (target.pathname === "/api/v1/check-in/status") {
      calls.push("GET")
      return json({ enabled: true, checked_in_today: false, today_reward: 2 })
    }
    if (target.pathname === "/api/v1/check-in") {
      calls.push(method)
      return json({ already_checked_in: false, reward_amount: 2 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await QingxiangPlugin({})
    await plugin.auth.usage(async () => autoAuth)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(calls.filter(method => method === "POST")).toHaveLength(1)
    expect(calls).toContain("GET")
  })
})

test("OpenMinds 每日领取状态与用量展示（/claim/api）", async () => {
  const paths = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    expect(target.origin).toBe(new URL(openminds.baseUrl).origin)
    paths.push(target.pathname)
    if (target.pathname === "/v1/usage") {
      return Response.json({ code: "GROUP_DISABLED", message: "group disabled" }, { status: 403 })
    }
    if (target.pathname === "/api/v1/usage/dashboard/stats") {
      return json({ total_actual_cost: 34.63, today_actual_cost: 2.33, today_requests: 9, today_tokens: 2100 })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ balance: 395.37 })
    if (target.pathname === "/claim/api/status") {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer openminds-jwt")
      return Response.json({ enabled: true, claimed_today: false, claimed_amount: 0, available: 12.5, target_usd: 20, balance: 7.5 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await OpenMindsPlugin({})
    const usage = await plugin.auth.usage(async () => openmindsAuth)
    expect(usage.error).toBeUndefined()
    expect(usage.balance).toBe("395.37 USD")
    expect(usage.windows.find(item => item.name === "累计消费")?.display).toBe("34.63 USD")
    expect(usage.windows.find(item => item.name === "今日消费")?.display).toContain("2.33 USD")
    const checkin = usage.windows.find(item => item.name === "每日签到")
    expect(checkin).toBeDefined()
    expect(checkin.display).toContain("今日可领取")
    expect(checkin.display).toContain("$12.5")
    expect(checkin.display).toContain("23:59 自动领")
    expect(checkin.resetsAt).toBe(nextBeijingMidnight())
    expect(paths.some(path => path.includes("/check-in"))).toBe(false)
  })
})

test("OpenMinds 手动领取调用 /claim/api/daily 并按到账金额返回", async () => {
  const seen = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const method = init?.method ?? "GET"
    seen.push(`${method} ${target.pathname}`)
    if (target.pathname === "/claim/api/status") {
      return Response.json({ enabled: true, claimed_today: false, claimed_amount: 0, available: 8, target_usd: 10, balance: 2 })
    }
    if (target.pathname === "/claim/api/daily" && method === "POST") {
      return Response.json({ amount: 8 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await OpenMindsPlugin({})
    const claimed = await plugin.auth.checkin(async () => openmindsAuth)
    expect(claimed.outcome).toBe("claimed")
    expect(claimed.credit).toBe(8)
    expect(claimed.until).toBe(nextBeijingMidnight())
    expect(claimed.message).toContain("$8")
    expect(seen).toEqual(["GET /claim/api/status", "POST /claim/api/daily"])
  })
})

test("OpenMinds 今天已领取时手动 checkin 返回 done，不再调领取接口", async () => {
  const seen = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    seen.push(`${init?.method ?? "GET"} ${target.pathname}`)
    if (target.pathname === "/claim/api/status") {
      return Response.json({ enabled: true, claimed_today: true, claimed_amount: 10, available: 0, target_usd: 10, balance: 10 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await OpenMindsPlugin({})
    const done = await plugin.auth.checkin(async () => openmindsAuth)
    expect(done.outcome).toBe("done")
    expect(done.until).toBe(nextBeijingMidnight())
    expect(seen).toEqual(["GET /claim/api/status"])
  })
})

test("OpenMinds 23:59 自动领取窗口：窗口外不领、窗口内才领", async () => {
  const { _internal } = await import("../index.mjs")
  const beijing = (hour, minute = 0) => Date.UTC(2026, 11, 12, hour - 8, minute, 0)
  const site = { checkin: { claimAtBeijing: "23:59" } }
  expect(_internal.claimWindowOpen(site, beijing(12))).toBe(false)
  expect(_internal.claimWindowOpen(site, beijing(23, 58))).toBe(false)
  expect(_internal.claimWindowOpen(site, beijing(23, 59))).toBe(true)
  expect(_internal.claimWindowOpen(site, beijing(23, 59, 30))).toBe(true)
  expect(_internal.claimWindowOpen(site, beijing(0, 0))).toBe(false)
  expect(_internal.msUntilClaimWindow(site, beijing(12))).toBeGreaterThan(0)
})

test("OpenMinds 额度刷新不在 23:59 窗口时不自动领取", async () => {
  // 默认运行时刻若恰在窗口内，此用例不适用；窗口判断本身由上一条覆盖。
  const { _internal } = await import("../index.mjs")
  if (_internal.claimWindowOpen(SITES.openminds)) return
  const posts = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const method = init?.method ?? "GET"
    if (target.pathname === "/v1/usage") {
      return Response.json({ balance: 5, unit: "USD", usage: { today: {} }, daily_usage: [] })
    }
    if (target.pathname === "/api/v1/user/profile") return json({ balance: 5 })
    if (target.pathname === "/api/v1/usage/dashboard/stats") return json({})
    if (target.pathname === "/claim/api/status") {
      return Response.json({ enabled: true, claimed_today: false, available: 8, target_usd: 10, balance: 2 })
    }
    if (target.pathname === "/claim/api/daily") {
      posts.push(method)
      return Response.json({ amount: 8 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const auth = { type: "api", key: "openminds-auto-outside", panelToken: "openminds-auto-outside-jwt", metadata: { site: "openminds" } }
    const plugin = await OpenMindsPlugin({})
    await plugin.auth.usage(async () => auth)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(posts).toEqual([])
  })
})

test("带签到的站点都会在额度刷新时自动补签", async () => {
  const cases = [
    {
      factory: XingchiPlugin,
      siteName: "Xingchi",
      auth: { type: "api", key: "xingchi-auto-checkin", panelToken: "xingchi-auto-jwt", metadata: {} },
      statusPath: "/api/v1/user/checkin",
      status: { enabled: true, claimed_today: false, amount: 2 },
      claim: { code: 0, data: { amount: 2 } },
      claimPath: "/api/v1/user/checkin",
    },
    {
      factory: ChatflowsAIPlugin,
      siteName: "ChatflowsAI",
      auth: { type: "api", key: "chatflows-auto-checkin", panelToken: "chatflows-auto-jwt", metadata: { site: "chatflowsai" } },
      statusPath: "/api/checkin/status",
      status: { enabled: true, checked_in: false, can_checkin: true, amount: 50 },
      claim: { code: 0, data: { amount: 50 } },
      claimPath: "/api/checkin",
    },
  ]
  for (const entry of cases) {
    const posts = []
    await withFetch(async (url, init) => {
      const target = new URL(String(url))
      const method = init?.method ?? "GET"
      if (target.pathname === "/v1/usage") {
        return Response.json({ balance: 5, unit: "USD", usage: { today: {} }, daily_usage: [] })
      }
      if (target.pathname === "/api/v1/user/profile") return json({})
      if (target.pathname === "/api/v1/usage/dashboard/stats") return json({})
      if (target.pathname === entry.statusPath || target.pathname === entry.claimPath) {
        if (method === "POST") {
          posts.push(entry.siteName)
          return Response.json(entry.claim)
        }
        return json(entry.status)
      }
      throw new Error(`Unexpected request: ${url}`)
    }, async () => {
      const plugin = await entry.factory({})
      await plugin.auth.usage(async () => entry.auth)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(posts).toEqual([entry.siteName])
    })
  }
})

test("轻享AI 与 OpenMinds 不学习轮次也不压缩历史", async () => {
  for (const [factory, site, auth] of [
    [QingxiangPlugin, qingxiang, qingxiangAuth],
    [OpenMindsPlugin, openminds, openmindsAuth],
  ]) {
    await withDirectory(async directory => {
      const sent = []
      await withFetch(async (url, init) => {
        expect(String(url)).toBe(`${site.baseUrl}/responses`)
        sent.push(JSON.parse(init.body))
        return Response.json({ error: {
          code: "session_turn_limit_exceeded", message: "当前会话已满 20 轮对话",
        } }, { status: 400 })
      }, async () => {
        const plugin = await factory({ directory }, { historyPacking: true })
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
  }
})
