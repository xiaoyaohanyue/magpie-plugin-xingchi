import { expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AGIPlugin, ApikeyCasaPlugin, ApifuliPlugin, ChatflowsAIPlugin, JarvisAIPlugin, KeyRuoPlugin, OmniAIPlugin, OpenMindsPlugin, QingxiangPlugin, _internal, XingchiPlugin } from "../index.mjs"
import {
  browserArgs,
  browserProfileDir,
  findBrowser,
  waitForBrowserSession,
} from "../browser.mjs"

const {
  normalizeResponsesBody,
  pickUserAgent,
  resolveUserAgent,
  uaToken,
  probeToolSupport,
  mapWithLimit,
  classifyCheckin,
  extractList,
  parseTokenInput,

  apiKeyOf,
  panelTokenOf,
  refreshTokenOf,
  emailOf,
  panelBaseFrom,
  panelUrl,
  refreshPanelSession,
  resolvePanelApiKey,
  resolveGroupId,
  rateLabel,
  modelInBody,
  stripModelMark,
  listGroups,
  ensureGroupKeys,
  UA_PRESETS,
  DEFAULT_UA,
  requiresCodexClient,
  hasCurrentCodexUserAgent,
} = _internal

test("uaToken 只取斜杠前的客户端名", () => {
  expect(uaToken("omp/18.22.2")).toBe("omp")
  expect(uaToken("opencode/1.0.0 (magpie)")).toBe("opencode")
  expect(uaToken("Bun/1.4.2")).toBe("bun")
  expect(uaToken("omp")).toBe(null)
  expect(uaToken(undefined)).toBe(null)
})

test("白名单内的 UA 保留，其余替换成默认客户端", () => {
  expect(pickUserAgent("claude-cli/2.0.0")).toBe("claude-cli/2.0.0")
  expect(pickUserAgent("cursor/1.0")).toBe("cursor/1.0")
  expect(pickUserAgent("codex_cli_rs/0.177.4 (Windows; x86_64)")).toBe("codex_cli_rs/0.177.4 (Windows; x86_64)")
  expect(pickUserAgent("Bun/1.4.2")).toBe(DEFAULT_UA)
  expect(pickUserAgent(null)).toBe(DEFAULT_UA)
  expect(DEFAULT_UA).toBe("opencode/2.5.0")
})

test.each([
  "gpt-5.6-sol",
  "gpt-5.4-mini",
  "gpt-5.3-codex-spark",
  "gpt-6.2-sol",
  "gpt-6.3-astra",
  "codex-auto-review",
  "xingchi/gpt-6.1-terra-g4",
])("所有 GPT/Codex 家族模型都走最新 Codex 身份：%s", model => {
  expect(requiresCodexClient(model)).toBe(true)
})

test.each(["claude-opus-5-5", "deepseek-chat", undefined])("非 GPT/Codex 模型保留常规客户端策略：%s", model => {
  expect(requiresCodexClient(model)).toBe(false)
})

test.each([
  ["codex_cli_rs/0.178.0", true],
  ["codex_cli_rs/0.178.0 (Windows; x86_64)", true],
  ["codex_cli_rs/0.179.0", true],
  ["codex_cli_rs/0.177.4 (Windows; x86_64)", false],
  ["codex_cli_rs/0.177.99", false],
  ["opencode/2.5.0", false],
  [undefined, false],
])("只有达到当前版本的 Codex UA 才原样保留：%s", (ua, current) => {
  expect(hasCurrentCodexUserAgent(ua)).toBe(current)
})

test("GPT 请求保留或更新为当前 Codex UA，不使用全局 UA 覆盖", async () => {
  const original = globalThis.fetch
  const seen = []
  try {
    globalThis.fetch = async (_url, init) => {
      seen.push(new Headers(init.headers).get("user-agent"))
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await XingchiPlugin({}, { userAgent: "claude" })
    const loader = await plugin.auth.loader(async () => ({
      type: "api",
      key: "gpt-codex-identity-key",
      metadata: { groupKeys: { 4: "gpt-codex-group-key" } },
    }))
    const request = (model, ua) => loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", ...(ua ? { "user-agent": ua } : {}) },
      body: JSON.stringify({ model, input: "ping" }),
    })
    for (const model of ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.3-astra-g4", "codex-auto-review"]) {
      expect((await request(model)).status).toBe(200)
    }
    expect((await request("gpt-6.2-sol", "codex_cli_rs/0.177.4 (Windows; x86_64)")).status).toBe(200)
    expect((await request("gpt-6.2-sol", "codex_cli_rs/0.178.0 (Windows; x86_64)")).status).toBe(200)
    expect(seen).toEqual([
      "codex_cli_rs/0.178.0",
      "codex_cli_rs/0.178.0",
      "codex_cli_rs/0.178.0",
      "codex_cli_rs/0.178.0",
      "codex_cli_rs/0.178.0",
      "codex_cli_rs/0.178.0 (Windows; x86_64)",
    ])
  } finally {
    globalThis.fetch = original
  }
})

test.each(["gpt-6.3-astra", "gpt-6.2-sol"])("%s 的客户端拒绝不降级成 OpenCode", async model => {
  const original = globalThis.fetch
  const seen = []
  const rejection = { error: { code: "client_not_allowed", message: "client_not_allowed" } }
  try {
    globalThis.fetch = async (_url, init) => {
      seen.push(new Headers(init.headers).get("user-agent"))
      return Response.json(rejection, { status: 403 })
    }
    const plugin = await XingchiPlugin({}, { userAgent: "omp" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "gpt-rejected-key" }))
    const response = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: "ping" }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(rejection)
    expect(seen).toEqual(["codex_cli_rs/0.178.0"])
  } finally {
    globalThis.fetch = original
  }
})

test("非 GPT 模型的 UA 被拒后仍回退到默认 UA 一次", async () => {
  const original = globalThis.fetch
  const seen = []
  try {
    globalThis.fetch = async (_url, init) => {
      seen.push(new Headers(init.headers).get("user-agent"))
      if (seen.length === 1) {
        return Response.json({ error: { message: "本站仅支持编程客户端使用" } }, { status: 403 })
      }
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await XingchiPlugin({}, { userAgent: "claude" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "non-gpt-ua-key" }))
    const response = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", input: "ping" }),
    })
    expect(response.status).toBe(200)
    expect(seen).toEqual(["claude-cli/2.1.327 (external, cli)", "opencode/2.5.0"])
  } finally {
    globalThis.fetch = original
  }
})

test("显式配置的 UA 优先", () => {
  expect(pickUserAgent("claude-cli/2.0.0", "omp/18.22.2")).toBe("omp/18.22.2")
  expect(pickUserAgent("Bun/1.4.2", "omp/18.22.2")).toBe("omp/18.22.2")
})

test("UA 预设名解析成真实客户端的 UA", () => {
  expect(resolveUserAgent("opencode")).toBe(UA_PRESETS.opencode)
  expect(resolveUserAgent("Claude")).toBe(UA_PRESETS.claude)
  expect(resolveUserAgent("cline")).toBe(UA_PRESETS.cline)
})

test("UA 预设名大小写不敏感", () => {
  expect(resolveUserAgent("OMP")).toBe(UA_PRESETS.omp)
  expect(resolveUserAgent("Cursor")).toBe(UA_PRESETS.cursor)
})

test("完整 UA 字符串原样使用，未知值返回 null", () => {
  expect(resolveUserAgent("claude-cli/2.1.327 (external, cli)")).toBe("claude-cli/2.1.327 (external, cli)")
  expect(resolveUserAgent("Bun/1.4.2")).toBe("Bun/1.4.2")
  expect(resolveUserAgent("nonsense")).toBe(null)
  expect(resolveUserAgent(undefined)).toBe(null)
})

test("每个 UA 预设的第一段都在网关白名单里", () => {
  for (const [key, ua] of Object.entries(UA_PRESETS)) {
    expect(uaToken(ua)).not.toBe(null)
    expect(_internal.ALLOWED_UA_TOKENS.has(uaToken(ua))).toBe(true)
  }
})

test("删掉 previous_response_id 并关闭 store", () => {
  const out = JSON.parse(
    normalizeResponsesBody(
      JSON.stringify({ model: "gpt-5.6", previous_response_id: "resp_1", store: true, input: "hi" }),
    ),
  )
  expect(out.previous_response_id).toBeUndefined()
  expect(out.store).toBe(false)
  expect(out.input).toBe("hi")
})

test("system / developer 消息提升为 instructions", () => {
  const out = JSON.parse(
    normalizeResponsesBody(
      JSON.stringify({
        model: "gpt-5.6",
        input: [
          { role: "system", content: [{ type: "input_text", text: "sys" }] },
          { role: "developer", content: "dev" },
          { role: "user", content: [{ type: "input_text", text: "hi" }] },
        ],
      }),
    ),
  )
  expect(out.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "hi" }] }])
  expect(out.instructions).toBe("sys\n\ndev")
})

test("只有 system 消息时降级成 user 消息", () => {
  const out = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-5.6", input: [{ role: "system", content: "only" }] })),
  )
  expect(out.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "only" }] }])
  expect(out.instructions).toBeUndefined()
})

test("非法 JSON 原样返回", () => {
  expect(normalizeResponsesBody("not json")).toBe("not json")
})

test("max/ultra 落到 xhigh（上游只认 high 和 xhigh）", () => {
  const max = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: "max" } })),
  )
  expect(max.reasoning.effort).toBe("xhigh")
  expect(max.reasoning.summary).toBe("auto")

  const ultra = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: "ultra" } })),
  )
  expect(ultra.reasoning.effort).toBe("xhigh")

  // low/medium/high 保持原样
  for (const e of ["low", "medium", "high", "xhigh"]) {
    const out = JSON.parse(
      normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: e } })),
    )
    expect(out.reasoning.effort).toBe(e)
  }
})

test.each(["claude-opus-4-8", "claude-opus-5-g6", "claude-opus-5-5"])("Claude Responses 保留 max，不套 GPT 档位降级（%s）", (model) => {
  const reasoning = { effort: "max" }
  const out = JSON.parse(normalizeResponsesBody(JSON.stringify({ model, input: "hi", reasoning })))
  expect(out.reasoning).toEqual(reasoning)
})

test("mapWithLimit 限制并发", async () => {
  let running = 0
  let peak = 0
  await mapWithLimit([1, 2, 3, 4, 5, 6, 7], 3, async () => {
    running++
    peak = Math.max(peak, running)
    await new Promise((r) => setTimeout(r, 5))
    running--
  })
  expect(peak).toBeLessThanOrEqual(3)
  expect(peak).toBeGreaterThan(1)
})

test("mapWithLimit 全部执行", async () => {
  const seen = []
  await mapWithLimit([1, 2, 3, 4], 2, async (n) => {
    seen.push(n)
  })
  expect(seen.sort()).toEqual([1, 2, 3, 4])
})

test("mapWithLimit 空数组不报错", async () => {
  await mapWithLimit([], 4, async () => {
    throw new Error("不该被调用")
  })
})

test("探测把各种网关回答归类", async () => {
  const original = globalThis.fetch
  const reply = async (status, body) => {
    globalThis.fetch = async () => new Response(body, { status })
  }
  try {
    // 成功 → 支持工具
    await reply(200, JSON.stringify({ output: [{ type: "function_call" }] }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(true)

    // 明确不支持工具 → 不支持
    await reply(400, JSON.stringify({ error: { message: "m requires Responses for tool calls; this account only supports Chat Completions" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(false)

    // 模型已不在账号池里 → 没测出来（不是"不支持工具"）
    await reply(400, JSON.stringify({ error: { message: 'Model "m" is not supported by any configured account in this group' } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 限流 → 没测出来
    await reply(429, JSON.stringify({ error: { message: "Upstream rate limit exceeded" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 上游 5xx → 没测出来
    await reply(503, JSON.stringify({ error: { message: "Service temporarily unavailable" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 网络异常 → 没测出来
    globalThis.fetch = async () => {
      throw new Error("boom")
    }
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)
  } finally {
    globalThis.fetch = original
  }
})

// ---- 签到相关 ----------------------------------------------------------

test("令牌输入支持裸 token 和 JSON 块", () => {
  expect(parseTokenInput("jwt-abc")).toEqual({ accessToken: "jwt-abc", refreshToken: "" })
  expect(parseTokenInput("")).toEqual({ accessToken: "", refreshToken: "" })
  expect(parseTokenInput('{"access_token":"a","refresh_token":"r"}')).toEqual({
    accessToken: "a",
    refreshToken: "r",
  })
  // 坏掉的 JSON 当作裸 token
  expect(parseTokenInput("{oops").accessToken).toBe("{oops")
})

test("面板地址由网关地址推出来", () => {
  expect(panelBaseFrom("https://api.xingchiapi.com/v1")).toBe("https://api.xingchiapi.com")
  expect(panelBaseFrom("https://api.xingchiapi.com/v1/")).toBe("https://api.xingchiapi.com")
  expect(panelBaseFrom("https://api.xingchiapi.com")).toBe("https://api.xingchiapi.com")
  expect(panelUrl("https://api.xingchiapi.com", "/user/checkin")).toBe(
    "https://api.xingchiapi.com/api/v1/user/checkin",
  )
})

test("分页容器都能摊平成列表", () => {
  expect(extractList([{ id: 1 }])).toEqual([{ id: 1 }])
  expect(extractList({ items: [{ id: 2 }] })).toEqual([{ id: 2 }])
  expect(extractList({ list: [{ id: 3 }] })).toEqual([{ id: 3 }])
  expect(extractList({ data: [{ id: 4 }] })).toEqual([{ id: 4 }])
  expect(extractList(null)).toEqual([])
  expect(extractList(undefined)).toEqual([])
})

test("签到状态分类：未开启 / 已签 / 可签", () => {
  expect(classifyCheckin({ enabled: false }).outcome).toBe("inactive")
  expect(classifyCheckin({ enabled: true, claimed_today: true, total_count: 3 }).outcome).toBe("done")
  expect(classifyCheckin({ enabled: true, claimed_today: true, total_count: 3 }).streak).toBe(3)

  const claim = classifyCheckin({ enabled: true, claimed_today: false, total_count: 0 }, 300)
  expect(claim.outcome).toBe("claimed")
  expect(claim.credit).toBe(300)
})

test("refreshPanelSession 换新令牌", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ code: 0, message: "success", data: { access_token: "new", refresh_token: "r2", expires_in: 3600 } }),
        { status: 200 },
      )
    const renewed = await refreshPanelSession("https://api.xingchiapi.com", "r1", "omp/1")
    expect(renewed.accessToken).toBe("new")
    expect(renewed.refreshToken).toBe("r2")
    expect(renewed.expiresAt).toBeGreaterThan(Date.now())

    // 没有 refresh_token 就没法续
    expect(await refreshPanelSession("https://api.xingchiapi.com", "", "omp/1")).toBe(null)

    // 服务端拒绝 → null
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 401, message: "nope" }), { status: 401 })
    expect(await refreshPanelSession("https://api.xingchiapi.com", "r1", "omp/1")).toBe(null)
  } finally {
    globalThis.fetch = original
  }
})

test("resolvePanelApiKey 只读复用用户已创建的 key", async () => {
  const original = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? "GET" })
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ code: 0, data: { key: "sk-new" } }), { status: 200 })
      }
      // 绑好了分组的现有 key（没分组的不能用，网关会回 403）
      return new Response(
        JSON.stringify({ code: 0, data: { items: [{ key: "sk-old", status: "active", group_id: 3 }] } }),
        { status: 200 },
      )
    }
    expect(await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1", true)).toBe("sk-old")
    expect(calls).toHaveLength(1)

    const writes = []
    globalThis.fetch = async (url, init) => {
      if (init?.method && init.method !== "GET") writes.push(init.method)
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200 })
    }
    expect(await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1", true)).toBe("")
    expect(writes).toEqual([])
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：没有网页令牌 → ineligible", async () => {
  const plugin = await XingchiPlugin({}, {})
  const result = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-x" }))
  expect(result.outcome).toBe("ineligible")
})

test("checkin 钩子：领取成功", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      const method = init?.method ?? "GET"
      if (method === "POST") {
        return new Response(
          JSON.stringify({ code: 0, data: { status: { total_count: 2 }, amount: 300 } }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: { enabled: true, claimed_today: false, amount: 300, total_count: 1, total_amount: 300 },
        }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.streak).toBe(2)
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：今天已签 → done", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: { enabled: true, claimed_today: true, amount: 300, total_count: 7, total_amount: 2100 },
        }),
        { status: 200 },
      )
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("done")
    expect(result.streak).toBe(7)
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：重复领取 → done", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      if ((init?.method ?? "GET") === "POST") {
        return new Response(
          JSON.stringify({ code: 409, message: "already claimed", reason: "CHECKIN_ALREADY_CLAIMED" }),
          { status: 409 },
        )
      }
      return new Response(
        JSON.stringify({ code: 0, data: { enabled: true, claimed_today: false, amount: 300 } }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("done")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：会话过期且无法续期 → failed", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 401, message: "unauthorized" }), { status: 401 })
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt", refreshToken: "" },
    }))
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("会话已过期")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：会话过期时用 refresh_token 换新的再签", async () => {
  const original = globalThis.fetch
  try {
    const seen = []
    let refreshed = false
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      seen.push(u)
      if (u.endsWith("/auth/refresh")) {
        refreshed = true
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: "jwt2", refresh_token: "r2", expires_in: 3600 } }),
          { status: 200 },
        )
      }
      if ((init?.method ?? "GET") === "POST") {
        return new Response(JSON.stringify({ code: 0, data: { amount: 300, status: { total_count: 2 } } }), {
          status: 200,
        })
      }
      // 换令牌之前一律 401，换过之后才放行
      if (!refreshed) {
        return new Response(JSON.stringify({ code: 401, message: "unauthorized" }), { status: 401 })
      }
      return new Response(
        JSON.stringify({ code: 0, data: { enabled: true, claimed_today: false, amount: 300 } }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt", refreshToken: "r1" },
    }))
    expect(result.outcome).toBe("claimed")
    expect(seen.some((u) => u.endsWith("/auth/refresh"))).toBe(true)
  } finally {
    globalThis.fetch = original
  }
})

// ---- 浏览器登录与多账号 ------------------------------------------------

test("三种登录形态的凭据都能读出来", () => {
  // api 型：只粘了 API key
  const apiOnly = { type: "api", key: "sk-1" }
  expect(apiKeyOf(apiOnly)).toBe("sk-1")
  expect(panelTokenOf(apiOnly)).toBe("")
  expect(refreshTokenOf(apiOnly)).toBe("")

  // api 型：粘了面板令牌
  const pasted = {
    type: "api",
    key: "sk-2",
    accountId: "a@example.com",
    metadata: { accessToken: "jwt-2", refreshToken: "r-2" },
  }
  expect(apiKeyOf(pasted)).toBe("sk-2")
  expect(panelTokenOf(pasted)).toBe("jwt-2")
  expect(refreshTokenOf(pasted)).toBe("r-2")
  expect(emailOf(pasted)).toBe("a@example.com")

  // oauth 型：浏览器登录，access 是网关 key，panelToken 是面板令牌
  const browser = {
    type: "oauth",
    access: "sk-3",
    refresh: "r-3",
    panelToken: "jwt-3",
    accountId: "b@example.com",
  }
  expect(apiKeyOf(browser)).toBe("sk-3")
  expect(panelTokenOf(browser)).toBe("jwt-3")
  expect(refreshTokenOf(browser)).toBe("r-3")
  expect(emailOf(browser)).toBe("b@example.com")
})

test("浏览器参数带独立 profile 与调试端口", () => {
  const args = browserArgs("/tmp/profile", 9333, "https://xingchiapi.com/login")
  expect(args).toContain("--user-data-dir=/tmp/profile")
  expect(args).toContain("--remote-debugging-port=9333")
  expect(args).toContain("--remote-debugging-address=127.0.0.1")
  expect(args[args.length - 1]).toBe("https://xingchiapi.com/login")
})

test("profile 目录按平台落到 magpie 目录下", () => {
  const win = browserProfileDir({ LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }, "win32")
  expect(win).toContain("magpie")
  expect(win).toContain("xingchi-browser")
  const linux = browserProfileDir({ HOME: "/home/x", XDG_CONFIG_HOME: "/home/x/.config" }, "linux")
  expect(linux).toBe(join("/home/x/.config", "magpie", "xingchi-browser"))
  // 环境变量优先
  expect(browserProfileDir({ XINGCHI_PROFILE: "/custom" }, "linux")).toBe("/custom")
})

test("找不到浏览器时给出空串（交给上层报错）", () => {
  expect(findBrowser("linux", {})).toBe("")
})

test("轮询到 localStorage 里的面板会话", async () => {
  let calls = 0
  const evaluate = async () => {
    calls++
    if (calls < 2) return { access: null, refresh: null, user: null }
    return {
      access: "jwt-9",
      refresh: "r-9",
      user: JSON.stringify({ email: "c@example.com" }),
      expiresAt: "1893456000000",
    }
  }
  const found = await waitForBrowserSession(evaluate, 5000, { pollMs: 1 })
  expect(found.accessToken).toBe("jwt-9")
  expect(found.refreshToken).toBe("r-9")
  expect(found.email).toBe("c@example.com")
  expect(found.expiresAt).toBe(1893456000000)
})

test("轮询超时返回 null", async () => {
  const evaluate = async () => ({ access: null, refresh: null, user: null })
  expect(await waitForBrowserSession(evaluate, 30, { pollMs: 1 })).toBe(null)
})

test("auth.refresh 钩子用 refresh_token 换新会话", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ code: 0, data: { access_token: "jwt-new", refresh_token: "r-new", expires_in: 3600 } }),
        { status: 200 },
      )
    const plugin = await XingchiPlugin({}, {})
    const renewed = await plugin.auth.refresh({
      type: "oauth",
      access: "sk-3",
      refresh: "r-3",
      panelToken: "jwt-3",
    })
    expect(renewed.access).toBe("sk-3")
    expect(renewed.refresh).toBe("r-new")
    expect(renewed.panelToken).toBe("jwt-new")
    expect(renewed.expires).toBeGreaterThan(Date.now())

    // 没有 refresh_token → 不返回任何东西
    const none = await plugin.auth.refresh({ type: "oauth", access: "sk-3" })
    expect(none).toEqual({})
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子也认 oauth 型账号", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      if ((init?.method ?? "GET") === "POST") {
        return new Response(JSON.stringify({ code: 0, data: { amount: 300, status: { total_count: 5 } } }), {
          status: 200,
        })
      }
      return new Response(
        JSON.stringify({ code: 0, data: { enabled: true, claimed_today: false, amount: 300 } }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "oauth",
      access: "sk-3",
      refresh: "r-3",
      panelToken: "jwt-3",
      accountId: "c@example.com",
    }))
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.streak).toBe(5)
  } finally {
    globalThis.fetch = original
  }
})

test("十个站点各自是独立供应商，各提供三种登录方式", async () => {
  for (const [factory, id, name] of [
    [XingchiPlugin, "xingchi", "Xingchi"],
    [ChatflowsAIPlugin, "chatflowsai", "ChatflowsAI"],
    [OmniAIPlugin, "omniai", "OmniAI"],
    [ApifuliPlugin, "apifuli", "Apifuli"],
    [ApikeyCasaPlugin, "apikey-casa", "Apikey Casa"],
    [QingxiangPlugin, "qingxiang", "轻享AI"],
    [OpenMindsPlugin, "openminds", "OpenMinds"],
    [AGIPlugin, "agi", "AGI"],
    [KeyRuoPlugin, "keyruo", "KEY RUO"],
    [JarvisAIPlugin, "jarvisai", "JarvisAI"],
  ]) {
    const plugin = await factory({}, {})
    const cfg = {}
    await plugin.config(cfg)
    expect(Object.keys(cfg.provider)).toEqual([id])
    expect(plugin.auth.provider).toBe(id)
    expect(plugin.provider.id).toBe(id)
    const labels = plugin.auth.methods.map((m) => m.label)
    expect(labels.length).toBe(3)
    expect(labels.every(label => label.startsWith(name))).toBe(true)
    expect(labels[0]).toContain("浏览器登录")
    expect(plugin.auth.methods[0].type).toBe("oauth")
    expect(plugin.auth.methods[0].authorize).toBeDefined()
    expect(await plugin.auth.methods[0].authorize({})).toMatchObject({
      type: "failed",
      error: expect.stringContaining("缺少 API key"),
    })
    expect(plugin.auth.methods[0].prompts).toMatchObject([
      { key: "apiKey", message: expect.stringContaining("手动创建并分配分组") },
    ])
    expect(plugin.auth.methods[2].prompts.at(-1)).toMatchObject({ key: "apiKey" })
  }
})


test("旧的 provisioning 参数不会改绑未分组 key", async () => {
  const original = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      const method = init?.method ?? "GET"
      calls.push(method + " " + u)
      if (u.endsWith("/groups/available")) {
        return new Response(
          JSON.stringify({ code: 0, data: [{ id: 3, name: "GPT公益", status: "active" }] }),
          { status: 200 },
        )
      }
      if (new URL(u).pathname.endsWith("/keys")) {
        return new Response(
          JSON.stringify({ code: 0, data: { items: [{ id: 47165, name: "magpie", status: "active", group_id: null, key: "sk-old" }] } }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    const key = await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1", true)
    expect(key).toBe("")
    expect(calls.every((c) => c.startsWith("GET"))).toBe(true)
  } finally {
    globalThis.fetch = original
  }
})

test("旧的 provisioning 参数不会创建新 key", async () => {
  const original = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push(init?.method ?? "GET")
      if (new URL(url).pathname.endsWith("/keys")) {
        return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200 })
      }
      return new Response("{}", { status: 200 })
    }
    const key = await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1", true)
    expect(key).toBe("")
    expect(calls).toEqual(["GET"])
  } finally {
    globalThis.fetch = original
  }
})

test("已有绑好分组的 key 直接用，不新建", async () => {
  const original = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push(String(url))
      if (new URL(url).pathname.endsWith("/keys")) {
        return new Response(
          JSON.stringify({ code: 0, data: { items: [{ id: 1, name: "mine", status: "active", group_id: 3, key: "sk-good" }] } }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    expect(await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1", true)).toBe("sk-good")
    expect(calls.some((c) => c.includes("/groups/available"))).toBe(false)
  } finally {
    globalThis.fetch = original
  }
})

test("resolveGroupId 取第一个可用分组", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: [
            { id: 3, name: "GPT公益", status: "active" },
            { id: 4, name: "Astra-专属余额", status: "active" },
          ],
        }),
        { status: 200 },
      )
    expect(await resolveGroupId("https://api.xingchiapi.com", "tok", "omp/1")).toBe(3)
  } finally {
    globalThis.fetch = original
  }
})


test("usage 钩子认新版 /v1/usage：顶层余额 + 累计消费 + 今日消费", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.endsWith("/v1/usage")) {
        return new Response(
          JSON.stringify({
            balance: 297.45,
            remaining: 297.45,
            unit: "USD",
            mode: "unrestricted",
            planName: "钱包余额",
            usage: {
              today: { actual_cost: 5.1, requests: 98, total_tokens: 2330799 },
              total: { actual_cost: 42.5 },
            },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            enabled: true,
            claimed_today: true,
            amount: 300,
            total_count: 1,
            next_claim_at: "2026-11-21T00:00:00+08:00",
          },
        }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const usage = await plugin.auth.usage(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(usage.plan).toBe("钱包余额")
    // 顶层余额：magpie 记进 balance-history.json，账号卡片据此画走势图
    expect(usage.balance).toBe("297.45 USD")
    // 星驰钱包制额度 = 已用 /（余额+累计消费），与上游一致。
    const quota = usage.windows.find((w) => w.name === "额度")
    expect(quota).toBeDefined()
    expect(quota.display).toContain("42.50 / 339.95 USD")
    const today = usage.windows.find((w) => w.name === "今日消费")
    expect(today.display).toContain("5.10 USD")
    expect(today.display).toContain("98 次请求")
    const checkin = usage.windows.find((w) => w.name === "每日签到")
    expect(checkin.display).toContain("今日已签到")
    expect(checkin.resetsAt).toBe("2026-11-21T00:00:00+08:00")
  } finally {
    globalThis.fetch = original
  }
})

test("账号用量卡片显示各自的专属额度", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith("/v1/usage")) {
        return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      }
      if (path.endsWith("/user/checkin")) {
        return Response.json({ code: 0, data: { enabled: true, claimed_today: true } })
      }
      if (path.endsWith("/user/profile")) {
        const bearer = new Headers(init.headers).get("authorization")
        expect(["Bearer jwt-a", "Bearer jwt-b"]).toContain(bearer)
        return Response.json({ code: 0, data: { balance: 20, dedicated_balance: bearer === "Bearer jwt-a" ? 31 : 47 } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const plugin = await XingchiPlugin({}, {})
    const authFor = (email, key, panelToken) => ({
      type: "oauth",
      access: key,
      panelToken,
      accountId: email,
    })
    const usageA = await plugin.auth.usage(async () => authFor("a@example.test", "sk-a", "jwt-a"))
    const usageB = await plugin.auth.usage(async () => authFor("b@example.test", "sk-b", "jwt-b"))

    expect(usageA.windows.find((window) => window.name === "专属额度")).toMatchObject({
      display: "31.00 额度",
      aside: true,
    })
    expect(usageB.windows.find((window) => window.name === "专属额度")).toMatchObject({
      display: "47.00 额度",
      aside: true,
    })
  } finally {
    globalThis.fetch = original
  }
})

test("专属额度超时仍能在宿主截止前返回普通余额和签到状态", async () => {
  const originalFetch = globalThis.fetch
  const originalTimeout = AbortSignal.timeout
  const deadlines = new WeakMap()
  let elapsed = 0
  let profileRequested = false
  try {
    AbortSignal.timeout = (ms) => {
      const { signal } = new AbortController()
      deadlines.set(signal, elapsed + ms)
      return signal
    }
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith("/v1/usage")) {
        elapsed += 14_000
        return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      }
      if (path.endsWith("/user/checkin")) {
        return Response.json({ code: 0, data: { enabled: true, claimed_today: true } })
      }
      if (path.endsWith("/user/profile")) {
        profileRequested = true
        elapsed = deadlines.get(init.signal) ?? Infinity
        throw new DOMException("Profile timed out", "TimeoutError")
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const plugin = await XingchiPlugin({}, {})
    const usage = await plugin.auth.usage(async () => ({
      type: "oauth", access: "sk-a", panelToken: "jwt-a",
    }))
    expect(profileRequested).toBe(true)
    expect(usage.balance).toBe("20.00 USD")
    expect(usage.windows.find((window) => window.name === "每日签到")?.display).toContain("今日已签到")
    expect(usage.windows.some((window) => window.name === "专属额度")).toBe(false)
    expect(elapsed).toBeLessThan(20_000)
  } finally {
    globalThis.fetch = originalFetch
    AbortSignal.timeout = originalTimeout
  }
})

test("读取专属额度遇到过期令牌时续期并保存到当前账号，同轮返回签到状态", async () => {
  const original = globalThis.fetch
  const saves = []
  try {
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname
      const bearer = new Headers(init.headers).get("authorization")
      if (path.endsWith("/v1/usage")) {
        return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      }
      if (path.endsWith("/user/checkin")) {
        return bearer === "Bearer jwt-new"
          ? Response.json({ code: 0, data: { enabled: true, claimed_today: true } })
          : Response.json({ code: 401, message: "expired" }, { status: 401 })
      }
      if (path.endsWith("/user/profile")) {
        return bearer === "Bearer jwt-new"
          ? Response.json({ code: 0, data: { balance: 20, dedicated_balance: 88 } })
          : Response.json({ code: 401, message: "expired" }, { status: 401 })
      }
      if (path.endsWith("/auth/refresh")) {
        expect(JSON.parse(init.body)).toEqual({ refresh_token: "refresh-old" })
        return Response.json({ code: 0, data: { access_token: "jwt-new", refresh_token: "refresh-new", expires_in: 3600 } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const plugin = await XingchiPlugin({ client: { auth: { set: async (value) => saves.push(value) } } }, {})
    const usage = await plugin.auth.usage(async () => ({
      type: "api",
      key: "sk-a",
      accountId: "a@example.test",
      metadata: { accessToken: "jwt-old", refreshToken: "refresh-old" },
    }))
    expect(usage.windows.find((window) => window.name === "专属额度").display).toBe("88.00 额度")
    expect(saves).toHaveLength(1)
    expect(saves[0].path.id).toBe("xingchi")
    expect(saves[0].body.metadata.accessToken).toBe("jwt-new")
    expect(saves[0].body.metadata.refreshToken).toBe("refresh-new")
    expect(usage.windows.find((window) => window.name === "每日签到")?.display).toContain("今日已签到")
  } finally {
    globalThis.fetch = original
  }
})

test("usage 钩子认旧版 quota 格式：给出已用/总量的额度窗口", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/v1/usage")) {
        return new Response(
          JSON.stringify({ quota: { limit: 100, used: 25, remaining: 75, unit: "USD" }, usage: {} }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ code: 0, data: { enabled: true, claimed_today: true } }), {
        status: 200,
      })
    }
    const plugin = await XingchiPlugin({}, {})
    const usage = await plugin.auth.usage(async () => ({ type: "api", key: "sk-x" }))
    const quota = usage.windows.find((w) => w.name === "额度")
    expect(quota.used).toBe(25)
    expect(quota.amount).toBe(25)
    expect(quota.limit).toBe(100)
    expect(quota.display).toContain("25.00 / 100.00 USD")
    expect(usage.balance).toBe("75.00 USD")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子回报下次可领时间", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            enabled: true,
            claimed_today: true,
            amount: 300,
            total_count: 1,
            next_claim_at: "2026-11-21T00:00:00+08:00",
          },
        }),
        { status: 200 },
      )
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("done")
    expect(result.until).toBe("2026-11-21T00:00:00+08:00")
    expect(result.streak).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})


test("倍率标签与分组标记", () => {
  expect(rateLabel(0.5)).toBe("0.5x")
  expect(rateLabel(1)).toBe("1x")
  expect(rateLabel(0.25)).toBe("0.25x")
  const marked = modelInBody(JSON.stringify({ model: "gpt-6.1-sol-g4" }))
  expect(marked.group).toBe("4")
  expect(marked.raw).toBe("gpt-6.1-sol-g4")
  // 没标记就不是分组模型
  expect(modelInBody(JSON.stringify({ model: "gpt-6.1-sol" }))).toBe(null)
  expect(modelInBody("not json")).toBe(null)
  // 去掉标记
  expect(JSON.parse(stripModelMark(JSON.stringify({ model: "gpt-6.1-sol-g4" }), "gpt-6.1-sol-g4")).model).toBe(
    "gpt-6.1-sol",
  )
})

test("分组清单读出倍率", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/groups/available")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { id: 3, name: "GPT公益", rate_multiplier: 0.5 },
              { id: 4, name: "Astra-专属余额", rate_multiplier: 1 },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ code: 0, data: [] }), { status: 200 })
    }
    const groups = await listGroups("https://api.xingchiapi.com", "tok", "omp/1")
    expect(groups.length).toBe(2)
    expect(groups[0].id).toBe(3)
    expect(groups[0].rate).toBe(0.5)
    expect(groups[1].rate).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})

test("每个分组只复用用户手动创建的现有 key", async () => {
  const original = globalThis.fetch
  try {
    const writes = []
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith("/groups/available")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { id: 3, name: "A", rate_multiplier: 0.5 },
              { id: 4, name: "B", rate_multiplier: 1 },
            ],
          }),
          { status: 200 },
        )
      }
      if (new URL(u).pathname.endsWith("/keys")) {
        if (init?.method && init.method !== "GET") writes.push(init.method)
        return new Response(
          JSON.stringify({ code: 0, data: { items: [{ id: 1, name: "mine", status: "active", group_id: 3, key: "sk-old" }] } }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    const { groups, groupKeys } = await ensureGroupKeys("https://api.xingchiapi.com", "tok", "omp/1", "", true)
    expect(groups.length).toBe(2)
    expect(groupKeys["3"]).toBe("sk-old")
    expect(groupKeys["4"]).toBeUndefined()
    expect(writes).toEqual([])
  } finally {
    globalThis.fetch = original
  }
})

test("面板 API Key 翻页后复用第二页的现有分组 key", async () => {
  const original = globalThis.fetch
  const writes = []
  const pages = []
  try {
    globalThis.fetch = async (url, init) => {
      const target = new URL(url)
      if (target.pathname.endsWith("/groups/available")) {
        return Response.json({ code: 0, data: [{ id: 6 }] })
      }
      if (init.method !== "GET") {
        writes.push(init.method)
        return Response.json({ code: 0, data: { key: "fixture-new" } })
      }
      const page = Number(target.searchParams.get("page") ?? 1)
      pages.push(page)
      const items = page === 1
        ? [{ id: 1, group_id: 6, status: "disabled", key: "fixture-disabled" }]
        : [{ id: 2, group_id: 6, status: "active", key: "fixture-existing" }]
      return Response.json({ code: 0, data: { page, page_size: 1, total: 2, pages: 2, items } })
    }
    const key = await resolvePanelApiKey("https://api.xingchiapi.com", "fixture-token", "omp/1", true)
    const { groupKeys } = await ensureGroupKeys("https://api.xingchiapi.com", "fixture-token", "omp/1", "", true)
    expect(writes).toEqual([])
    expect(pages).toEqual([1, 2, 1, 2])
    expect(key).toBe("fixture-existing")
    expect(groupKeys).toEqual({ 6: "fixture-existing" })
  } finally {
    globalThis.fetch = original
  }
})

for (const failure of ["HTTP 503", "业务错误", "重复页", "缺少列表", "数组记录", "缺少分组字段"]) {
  test(`面板 API Key 分页读取不完整时不创建或改绑（${failure}）`, async () => {
    const original = globalThis.fetch
    const writes = []
    try {
      globalThis.fetch = async (url, init) => {
        const target = new URL(url)
        if (target.pathname.endsWith("/groups/available")) {
          return Response.json({ code: 0, data: [{ id: 6 }] })
        }
        if (init.method !== "GET") {
          writes.push(init.method)
          return Response.json({ code: 0, data: { key: "fixture-new" } })
        }
        const firstPage = { page: 1, page_size: 1, total: 2, pages: 2, items: [
          { id: 1, name: "magpie", group_id: null, status: "active", key: "fixture-orphan" },
        ] }
        if (target.searchParams.get("page") === "2") {
          if (failure === "HTTP 503") return new Response(null, { status: 503 })
          if (failure === "业务错误") return Response.json({
            code: 1,
            data: { ...firstPage, page: 2, items: [{ id: 2, status: "disabled", group_id: 6 }] },
          })
          if (failure === "重复页") return Response.json({ code: 0, data: { ...firstPage, page: 2 } })
          const items = failure === "数组记录" ? [[]] : failure === "缺少分组字段" ? [{ id: 2 }] : null
          return Response.json({ code: 0, data: { ...firstPage, page: 2, items } })
        }
        return Response.json({ code: 0, data: firstPage })
      }
      const key = await resolvePanelApiKey("https://api.xingchiapi.com", "fixture-token", "omp/1", true)
      const { groupKeys } = await ensureGroupKeys("https://api.xingchiapi.com", "fixture-token", "omp/1", "", true)
      expect(writes).toEqual([])
      expect(key).toBe("")
      expect(groupKeys).toEqual({})
    } finally {
      globalThis.fetch = original
    }
  })
}

test("即使启用旧选项，并发网页令牌登录也只使用手动输入的 key", async () => {
  const original = globalThis.fetch
  const writes = []
  try {
    globalThis.fetch = async (url, init) => {
      const { pathname } = new URL(url)
      if (pathname.endsWith("/auth/me")) {
        return Response.json({ code: 0, data: { email: "fixture@example.test" } })
      }
      if (pathname.endsWith("/groups/available")) {
        return Response.json({ code: 0, data: [{ id: 3 }, { id: 6 }] })
      }
      if (pathname.endsWith("/keys")) {
        if (init.method && init.method !== "GET") writes.push(init.method)
        return Response.json({ code: 0, data: { items: [] } })
      }
      throw new Error(`Unexpected request ${pathname}`)
    }
    const plugin = await XingchiPlugin({}, { autoProvisionKeys: true })
    const method = plugin.auth.methods.find((m) => m.label.startsWith("Xingchi 网页令牌"))
    const results = await Promise.all(["fixture-token-one", "fixture-token-two"].map(
      (accessToken) => method.authorize({ accessToken, apiKey: "manually-created-key" }),
    ))
    expect(writes).toEqual([])
    for (const result of results) {
      expect(result.type).toBe("success")
      expect(result.key).toBe("manually-created-key")
      expect(result.metadata.groupKeys).toEqual({})
    }
  } finally {
    globalThis.fetch = original
  }
})

test("面板 API Key 并发刷新模型只读取已有 key", async () => {
  const original = globalThis.fetch
  const writes = []
  try {
    globalThis.fetch = async (url, init = {}) => {
      const { pathname } = new URL(url)
      if (pathname.endsWith("/groups/available")) {
        return Response.json({ code: 0, data: [{ id: 3 }, { id: 6 }] })
      }
      if (pathname.endsWith("/keys")) {
        if (init.method !== "GET") {
          writes.push(init.method)
          return Response.json({ code: 0, data: { key: "fixture-new" } })
        }
        return Response.json({ code: 0, data: { items: [{ group_id: 3, status: "active", key: "fixture-g3" }] } })
      }
      if (pathname.endsWith("/models")) return Response.json({ data: [{ id: "gpt-6.1-sol" }] })
      return Response.json({})
    }
    const plugin = await XingchiPlugin({}, {})
    const auth = { type: "api", key: "fixture-g3", metadata: { accessToken: "fixture-token", primaryGroup: 3 } }
    const lists = await Promise.all([1, 2].map(() => plugin.provider.models({ models: {} }, { auth })))
    expect(writes).toEqual([])
    for (const models of lists) expect(Object.keys(models)).toEqual(["gpt-6.1-sol"])
  } finally {
    globalThis.fetch = original
  }
})

for (const panelSession of [false, true]) {
  test(`Claude 模型显示友好名称并声明推理档位（${panelSession ? "分组" : "API key"}）`, async () => {
    const original = globalThis.fetch
    const probed = []
    let savedAuth
    const key = panelSession ? "fixture-names-group" : "fixture-names-direct"
    const cases = [
      ["claude-opus-4-8", "claude-opus-4-8", "Claude Opus 4.8"],
      ["claude-opus-5", "claude-opus-5", "Claude Opus 5"],
      ["claude-opus-5-5", "claude-opus-5-5", "Claude Opus 5.5"],
      ["claude-sonnet-4-6", undefined, "Claude Sonnet 4.6"],
      ["claude-haiku-4-5", "Haiku Custom", "Haiku Custom"],
      ["vendor-model-v2", "Vendor Model", "Vendor Model"],
    ]
    try {
      globalThis.fetch = async (url, init) => {
        const u = String(url)
        if (u.endsWith("/responses")) probed.push(JSON.parse(init.body).model)
        if (u.endsWith("/groups/available")) {
          return Response.json({ code: 0, data: [{ id: 6, name: "kiro0.2", rate_multiplier: 0.2 }] })
        }
        if (new URL(u).pathname.endsWith("/keys")) {
          return Response.json({ code: 0, data: { items: [{ status: "active", group_id: 6, key }] } })
        }
        if (u.endsWith("/models")) {
          return Response.json({ data: cases.map(([id, display_name]) => ({ id, display_name })) })
        }
        return Response.json({})
      }
      const plugin = await XingchiPlugin({ client: { auth: { set: async ({ body }) => { savedAuth = body } } } }, {})
      const auth = { type: "api", key }
      if (panelSession) auth.metadata = { accessToken: "jwt", primaryGroup: 3, groupKeys: { 6: key } }
      const models = await plugin.provider.models({ models: {} }, { auth })
      expect(probed).toEqual([])
      if (panelSession) {
        expect(savedAuth.metadata.modelGroups).toEqual(Object.fromEntries(cases.map(([id]) => [id, 6])))
        expect(savedAuth.metadata.groupKeys).toEqual({ 6: key })
      }
      for (const [id, , name] of cases) {
        const apiId = id
        const entry = models[apiId]
        const isClaude = id.startsWith("claude-")
        expect(entry.name).not.toContain("（Claude Code 专用）")
        if (panelSession) expect(entry.name).toBe(`${name} · 0.2x`)
        else expect(entry.name.split(" · ")[0]).toBe(name)
        expect(entry.id).toBe(apiId)
        expect(entry.api).toMatchObject({ id: apiId, npm: isClaude ? "@ai-sdk/anthropic" : "@ai-sdk/openai" })
        const supportsReasoning = id.startsWith("claude-opus-")
        expect(entry.reasoning).toBe(supportsReasoning)
        expect(entry.capabilities.reasoning).toBe(supportsReasoning)
        expect(Object.keys(entry.variants)).toEqual(supportsReasoning ? ["low", "medium", "high", "xhigh", "max"] : [])
        expect(entry.limit).toEqual(id.startsWith("claude-opus-")
          ? { context: 1000000, output: 128000 }
          : { context: 128000, output: 32768 })
      }
    } finally {
      globalThis.fetch = original
    }
  })
}

test("模型清单合并全部分组，名字后面带倍率", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith("/groups/available")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { id: 3, name: "GPT公益", rate_multiplier: 0.5 },
              { id: 4, name: "Astra", rate_multiplier: 1 },
            ],
          }),
          { status: 200 },
        )
      }
      if (new URL(u).pathname.endsWith("/keys")) {
        return Response.json({ code: 0, data: { items: [
          { id: 1, group_id: 3, status: "active", key: "sk-g3" },
          { id: 2, group_id: 4, status: "active", key: "sk-g4" },
        ] } })
      }
      if (u.endsWith("/models")) {
        const key = init?.headers?.authorization ?? ""
        if (key.includes("sk-g3")) {
          return new Response(
            JSON.stringify({ data: [{ id: "gpt-6.1-sol", display_name: "GPT-6.1 Sol" }] }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            data: [
              ...[
                "gpt-5.6",
                "gpt-5.6-sol",
                "gpt-5.6-terra",
                "gpt-5.6-luna",
                "gpt-6",
                "gpt-6-sol",
                "gpt-6-luna",
                "gpt-6-astra",
                "gpt-6.1-sol",
                "gpt-6.1-terra",
                "gpt-5.5",
                "gpt-5.4",
                "gpt-5.4-mini",
                "gpt-5.3-codex-spark",
                "codex-auto-review",
                "gpt-5.2",
              ].map((id) => ({ id, display_name: id })),
              { id: "gpt-image-1", display_name: "Image" },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: { auth: { set: async () => {} } } }, {})
    const models = await plugin.provider.models(
      { models: {} },
      {
        auth: {
          type: "api",
          key: "sk-g3",
          metadata: { accessToken: "jwt", primaryGroup: 3, groupKeys: { 3: "sk-g3", 4: "sk-g4" } },
        },
      },
    )
    const ids = Object.keys(models)
    // 所有分组使用上游原始 id，同名模型只保留主分组的一条。
    expect(ids).toContain("gpt-6.1-sol")
    expect(ids).toContain("gpt-5.6-sol")
    expect(ids.some(id => /-g\d+$/.test(id))).toBe(false)
    // 图片模型不列
    expect(ids.some((id) => id.startsWith("gpt-image"))).toBe(false)
    // 名字后面带倍率
    expect(models["gpt-6.1-sol"].name).toBe("GPT-6.1 Sol · 0.5x")
    expect(models["gpt-5.6-sol"].name).toBe("GPT-5.6 Sol · 1x")
    expect(models["gpt-5.6-sol"].api.id).toBe("gpt-5.6-sol")
    expect(models["gpt-5.6-sol"].rate).toBe(1)
    // 内部形状：推理能力在 capabilities 里，否则 magpie 当成"这模型不推理"
    expect(models["gpt-6.1-sol"].capabilities.reasoning).toBe(true)
    // 所有目录匹配项都应同步为上游总上下文与输出规格。
    for (const [id, context, output] of [
      ["gpt-5.6", 1050000, 128000],
      ["gpt-5.6-sol", 1050000, 128000],
      ["gpt-5.6-terra", 1050000, 128000],
      ["gpt-5.6-luna", 1050000, 128000],
      ["gpt-6", 1050000, 128000],
      ["gpt-6-sol", 1050000, 128000],
      ["gpt-6-luna", 1050000, 128000],
      ["gpt-6-astra", 1050000, 128000],
      ["gpt-6.1-sol", 1050000, 128000],
      ["gpt-6.1-terra", 1050000, 128000],
      ["gpt-5.5", 1050000, 128000],
      ["gpt-5.4", 1050000, 128000],
      ["gpt-5.4-mini", 400000, 128000],
      ["gpt-5.3-codex-spark", 128000, 32000],
      ["gpt-5.2", 400000, 128000],
    ]) {
      expect(models[id].limit).toEqual({ context, output })
    }
    expect(models["codex-auto-review"].limit).toEqual({ context: 128000, output: 32768 })
    expect(models["gpt-6.1-sol"].limit).toEqual({ context: 1050000, output: 128000 })
    expect(Object.keys(models["gpt-6.1-sol"].variants)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ])
  } finally {
    globalThis.fetch = original
  }
})

test("单 key 的工具能力与宿主字段同步，缓存结果也保持一致", async () => {
  const original = globalThis.fetch
  let probes = 0
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "test-tool-capability" }] })
      }
      if (String(url).endsWith("/responses")) {
        probes++
        return Response.json({ error: { message: "This account does not support tools" } }, { status: 400 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const plugin = await XingchiPlugin({ client: {} }, { toolProbe: true })
    const auth = { type: "api", key: "sk-test-capability-sync" }
    for (let i = 0; i < 2; i++) {
      const models = await plugin.provider.models({ models: {} }, { auth })
      expect(models["test-tool-capability"].tool_call).toBe(false)
      expect(models["test-tool-capability"].capabilities.toolcall).toBe(false)
    }
    expect(probes).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})

test("工具探测限流时保留能力，短时间内不重复探测", async () => {
  const original = globalThis.fetch
  let probes = 0
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "test-tool-probe-retry" }] })
      }
      if (String(url).endsWith("/responses")) {
        probes++
        return Response.json({ error: { message: "Upstream rate limit exceeded" } }, { status: 429 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const plugin = await XingchiPlugin({ client: {} }, { toolProbe: true })
    const auth = { type: "api", key: "sk-test-capability-retry" }
    const first = await plugin.provider.models({ models: {} }, { auth })
    expect(first["test-tool-probe-retry"].tool_call).toBe(true)
    expect(first["test-tool-probe-retry"].capabilities.toolcall).toBe(true)
    // 没测出来的结果短暂缓存，连续刷新模型清单不会反复打探测请求。
    const second = await plugin.provider.models({ models: {} }, { auth })
    expect(second["test-tool-probe-retry"].tool_call).toBe(true)
    expect(second["test-tool-probe-retry"].capabilities.toolcall).toBe(true)
    expect(probes).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})

test("非星驰站点默认不发送工具探测请求", async () => {
  const original = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url) => {
      calls.push(new URL(String(url)).pathname)
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "cf-model-a" }, { id: "cf-model-b" }] })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const plugin = await ChatflowsAIPlugin({}, {})
    const models = await plugin.provider.models({ models: {} }, {
      auth: { type: "api", key: "sk-no-tool-probe", metadata: { site: "chatflowsai" } },
    })
    expect(models["cf-model-a"].tool_call).toBe(true)
    expect(models["cf-model-b"].tool_call).toBe(true)
    expect(calls.some(path => path.endsWith("/responses"))).toBe(false)
  } finally {
    globalThis.fetch = original
  }
})

test("真实请求遇到只支持 Chat Completions 时记住该模型不带工具", async () => {
  const original = globalThis.fetch
  let responses = 0
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "runtime-tool-learn" }] })
      }
      if (String(url).endsWith("/responses")) {
        responses++
        return Response.json({ error: { message: "this account only supports Chat Completions" } }, { status: 400 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const plugin = await XingchiPlugin({ client: {} })
    const auth = { type: "api", key: "sk-runtime-tool-learn" }
    const before = await plugin.provider.models({ models: {} }, { auth })
    expect(before["runtime-tool-learn"].tool_call).toBe(true)
    expect(responses).toBe(0)

    const client = await plugin.auth.loader(async () => auth)
    const response = await client.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "runtime-tool-learn", input: "hi", stream: false,
        tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      }),
    })
    expect(response.status).toBe(400)
    expect(responses).toBe(1)

    // 运行时学到的结果写进探测缓存，下一次模型清单直接标记不支持工具。
    const after = await plugin.provider.models({ models: {} }, { auth })
    expect(after["runtime-tool-learn"].tool_call).toBe(false)
    expect(after["runtime-tool-learn"].capabilities.toolcall).toBe(false)
    expect(responses).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})

test("星驰工具探测结果写入磁盘，重建插件后不再重测", async () => {
  const original = globalThis.fetch
  const directory = await mkdtemp(join(tmpdir(), "xingchi-probe-cache-"))
  let probes = 0
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "persist-tool-model" }] })
      }
      if (String(url).endsWith("/responses")) {
        probes++
        return Response.json({ status: "completed", output: [] })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const auth = { type: "api", key: "sk-persist-tool-probe" }
    const first = await XingchiPlugin({ directory }, { toolProbe: true })
    await first.provider.models({ models: {} }, { auth })
    expect(probes).toBe(1)
    const second = await XingchiPlugin({ directory }, { toolProbe: true })
    const models = await second.provider.models({ models: {} }, { auth })
    expect(models["persist-tool-model"].tool_call).toBe(true)
    // 磁盘缓存命中，重建插件不再发探测请求。
    expect(probes).toBe(1)
    const files = await readdir(directory)
    expect(files).toContain("xingchi-tool-probes.json")
    const cache = JSON.parse(await readFile(join(directory, "xingchi-tool-probes.json"), "utf8"))
    expect(Object.values(cache.entries)).toHaveLength(1)
  } finally {
    globalThis.fetch = original
    await rm(directory, { recursive: true, force: true })
  }
})

test("同名模型选择主分组，工具能力只探测所选分组并缓存", async () => {
  const original = globalThis.fetch
  const probes = []
  try {
    globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      const bearer = new Headers(init?.headers).get("authorization")
      if (path.endsWith("/groups/available")) {
        return Response.json({ code: 0, data: [
          { id: 31, name: "支持工具", rate_multiplier: 1 },
          { id: 32, name: "纯文本", rate_multiplier: 2 },
        ] })
      }
      if (path.endsWith("/keys")) {
        return Response.json({ code: 0, data: [
          { id: 31, key: "sk-test-group-tools-31", group_id: 31, status: "active" },
          { id: 32, key: "sk-test-group-tools-32", group_id: 32, status: "active" },
        ] })
      }
      if (path.endsWith("/user/profile")) {
        return Response.json({ code: 0, data: { balance: 100, dedicated_balance: 100 } })
      }
      if (path.endsWith("/models")) {
        return Response.json({ data: [{ id: "test-group-tool-capability" }] })
      }
      if (path.endsWith("/responses")) {
        probes.push(bearer)
        return bearer === "Bearer sk-test-group-tools-31"
          ? Response.json({ output: [{ type: "function_call" }] })
          : Response.json({ error: { message: "This account only supports Chat Completions" } }, { status: 400 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const plugin = await XingchiPlugin({ client: { auth: { set: async () => {} } } }, { toolProbe: true })
    const auth = {
      type: "api",
      key: "sk-test-group-tools-31",
      metadata: { accessToken: "jwt-test-groups", primaryGroup: 31 },
    }
    for (let i = 0; i < 2; i++) {
      const models = await plugin.provider.models({ models: {} }, { auth })
      expect(models["test-group-tool-capability"].tool_call).toBe(true)
      expect(models["test-group-tool-capability"].capabilities.toolcall).toBe(true)
      expect(Object.keys(models)).toEqual(["test-group-tool-capability"])
    }
    expect(probes).toEqual(["Bearer sk-test-group-tools-31"])
  } finally {
    globalThis.fetch = original
  }
})

test("loader 用内部模型路由选择分组 key，不改变公开模型 ID", async () => {
  const original = globalThis.fetch
  try {
    let seenAuth = null
    let seenBody = null
    globalThis.fetch = async (input, init) => {
      seenAuth = init?.headers?.authorization ?? init?.headers?.get?.("authorization")
      seenBody = init?.body
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: {} }, {})
    const loader = await plugin.auth.loader(async () => ({
      type: "api",
      key: "sk-main",
      metadata: { groupKeys: { 4: "sk-group4" }, modelGroups: { "gpt-5.6-sol": 4 } },
    }))
    await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer sk-main", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.6-sol", input: "hi" }),
    })
    expect(seenAuth).toBe("Bearer sk-group4")
    expect(JSON.parse(seenBody).model).toBe("gpt-5.6-sol")

    // 没有内部路由的模型仍用账号自己的 key
    seenAuth = null
    await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer sk-main", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })
    expect(seenAuth).toBe("Bearer sk-main")
    expect(JSON.parse(seenBody).model).toBe("gpt-6.1-sol")
  } finally {
    globalThis.fetch = original
  }
})

test.each(["URL", "Request"])("Claude Code Messages 保留真实 UA、消息和同源分组 x-api-key（%s）", async (form) => {
  const original = globalThis.fetch
  const seen = []
  const ua = "claude-cli/0.0.0 (external, cli)"
  try {
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      seen.push({ headers: request.headers, body: await request.json(), redirect: request.redirect })
      return Response.json({ type: "message" })
    }
    const plugin = await XingchiPlugin({}, { userAgent: "omp" })
    const loader = await plugin.auth.loader(async () => ({
      type: "api",
      key: "fixture-main",
      metadata: { groupKeys: { 6: "fixture-group" }, modelGroups: { "claude-opus-5": 6 } },
    }))
    const message = {
      model: "claude-opus-5", messages: [{ role: "user", content: "ping" }], max_tokens: 128,
      thinking: { type: "adaptive" }, output_config: { effort: "max" },
    }
    const init = {
      method: "POST",
      headers: { "user-agent": ua, "x-api-key": "fixture-main", "anthropic-version": "2023-06-01" },
      body: JSON.stringify(message),
    }
    const send = (url) => form === "Request" ? loader.fetch(new Request(url, init)) : loader.fetch(url, init)
    expect((await send("https://api.xingchiapi.com/v1/messages")).ok).toBe(true)
    expect((await send("https://elsewhere.test/v1/messages")).ok).toBe(true)
    expect(seen).toHaveLength(2)
    expect(seen[0].headers.get("user-agent")).toBe(ua)
    expect(seen[0].headers.get("x-api-key")).toBe("fixture-group")
    expect(seen[0].headers.has("authorization")).toBe(false)
    expect(seen[0].headers.get("anthropic-version")).toBe("2023-06-01")
    expect(seen[0].redirect).toBe("manual")
    expect(seen[0].body).toEqual({ ...message, model: "claude-opus-5", system: "You are Claude Code, Anthropic's official CLI for Claude." })
    expect(seen[1].headers.has("x-api-key")).toBe(false)
    expect(seen[1].headers.has("authorization")).toBe(false)
  } finally {
    globalThis.fetch = original
  }
})

test.each(["URL", "Request"])("Claude 通用客户端的 403 原样返回，不切换客户端身份重试（%s）", async (form) => {
  const original = globalThis.fetch
  const seen = []
  const rejection = { error: { code: "client_not_allowed", message: "本站 Claude 模型仅支持 Claude Code 客户端使用" } }
  try {
    globalThis.fetch = async (_url, init) => {
      seen.push(init.headers.get("user-agent"))
      return Response.json(rejection, { status: 403 })
    }
    const plugin = await XingchiPlugin({}, { userAgent: "claude" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "fixture-main" }))
    const headers = new Headers(loader.headers)
    headers.set("content-type", "application/json")
    const url = "https://api.xingchiapi.com/v1/responses"
    const init = { method: "POST", headers, body: JSON.stringify({ model: "claude-opus-5", input: "ping" }) }
    const response = form === "Request" ? await loader.fetch(new Request(url, init)) : await loader.fetch(url, init)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(rejection)
    expect(seen).toEqual([null])
  } finally {
    globalThis.fetch = original
  }
})

test.each(["URL", "Request"])("Claude 请求补上 Claude Code 身份后再发往星驰（%s）", async (form) => {
  const original = globalThis.fetch
  const identity = "You are Claude Code, Anthropic's official CLI for Claude."
  const native = [{ type: "text", text: "x-anthropic-billing-header: cc_version=0" }, { type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." }]
  const cases = [
    ["/v1/messages", { model: "claude-opus-5", messages: [], max_tokens: 1 }, { system: identity }],
    ["/v1/messages", { model: "claude-opus-5", messages: [], system: "Be brief." }, { system: `${identity}\n\nBe brief.` }],
    ["/v1/messages", { model: "claude-opus-5", messages: [], system: [{ type: "text", text: "Be brief." }] },
      { system: [{ type: "text", text: identity }, { type: "text", text: "Be brief." }] }],
    ["/v1/messages", { model: "claude-opus-5", messages: [], system: native }, { system: native }],
    ["/v1/responses", { model: "claude-opus-5", input: "ping" }, { instructions: identity }],
    ["/v1/responses", { model: "claude-opus-5", input: "ping", instructions: "Be brief." }, { instructions: `${identity}\n\nBe brief.` }],
    ["/v1/responses", { model: "gpt-6.1-sol", input: "ping" }, { instructions: undefined }],
  ]
  const seen = []
  try {
    globalThis.fetch = async (input, init) => {
      seen.push(await new Request(input, init).json())
      return Response.json({})
    }
    const plugin = await XingchiPlugin({}, {})
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "fixture-main" }))
    const send = (url, body) => {
      const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      return form === "Request" ? loader.fetch(new Request(url, init)) : loader.fetch(url, init)
    }
    for (const [path, body, expected] of cases) {
      await send(`https://api.xingchiapi.com${path}`, body)
      const sent = seen.at(-1)
      for (const [field, value] of Object.entries(expected)) expect(sent[field]).toEqual(value)
    }
    await send("https://elsewhere.test/v1/messages", cases[0][1])
    expect(seen.at(-1)).not.toHaveProperty("system")
  } finally {
    globalThis.fetch = original
  }
})

test("loader 不向配置网关以外的地址自动注入 API key", async () => {
  const original = globalThis.fetch
  const seen = []
  try {
    globalThis.fetch = async (input, init) => {
      seen.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      })
      return new Response(JSON.stringify({ output: [] }), { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: {} }, {})
    const loader = await plugin.auth.loader(async () => ({
      type: "api",
      key: "test-key-origin-binding",
      metadata: { groupKeys: { 4: "test-group-key-origin-binding" } },
    }))
    await loader.fetch("https://other.example/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer caller-supplied-key" },
      body: JSON.stringify({ model: "gpt-6.1-sol-g4", input: [{ role: "user", content: "hello" }] }),
    })
    await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: [{ role: "user", content: "hello" }] }),
    })
    expect(seen).toEqual([
      { url: "https://other.example/v1/responses", authorization: null },
      { url: "https://api.xingchiapi.com/v1/responses", authorization: "Bearer test-key-origin-binding" },
    ])
  } finally {
    globalThis.fetch = original
  }
})
