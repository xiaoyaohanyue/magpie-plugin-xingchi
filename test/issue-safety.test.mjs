import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { XingchiPlugin, _internal } from "../index.mjs"
import { browserUnavailableMessage } from "../browser.mjs"

const panel = "https://xingchiapi.com/api/v1"
const response = data => Response.json({ code: 0, data })

async function withFetch(fetch, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetch
  try { await run() } finally { globalThis.fetch = original }
}

test("网页令牌登录必须填写手动创建的 key", async () => {
  const writes = []
  const plugin = await XingchiPlugin({}, {})
  const method = plugin.auth.methods.find(item => item.label.startsWith("Xingchi 网页令牌"))
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith("/auth/me")) return response({ email: "headless@example.test" })
    if (path.endsWith("/keys")) {
      if (init.method && init.method !== "GET") {
        writes.push(init.method)
        return response({ key: "unexpected-created-key" })
      }
      return response({ items: [] })
    }
    if (path.endsWith("/groups/available")) return response([{ id: 3 }])
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const result = await method.authorize({ accessToken: "jwt" })
    expect(result.type).toBe("failed")
    expect(result.error).toContain("缺少 API key")
    expect(writes).toEqual([])
  })
})

test("旧的 autoProvisionKeys 选项也不能创建 key", async () => {
  const writes = []
  const plugin = await XingchiPlugin({}, { autoProvisionKeys: true })
  const method = plugin.auth.methods.find(item => item.label.startsWith("Xingchi 网页令牌"))
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith("/auth/me")) return response({ email: "provision@example.test" })
    if (path.endsWith("/groups/available")) return response([{ id: 3 }, { id: 4 }])
    if (path.endsWith("/keys")) {
      if (init.method && init.method !== "GET") {
        writes.push(init.method)
        return response({ key: "unexpected-key" })
      }
      return response({ items: [] })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const result = await method.authorize({ accessToken: "jwt", apiKey: "manual-key" })
    expect(result.type).toBe("success")
    expect(result.key).toBe("manual-key")
    expect(result.metadata.groupKeys).toEqual({})
    expect(writes).toEqual([])
  })
})

test("tool capability probes are off by default", async () => {
  let probes = 0
  const plugin = await XingchiPlugin({}, {})
  await withFetch(async url => {
    const path = new URL(url).pathname
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "gpt-probe-test" }] })
    if (path.endsWith("/responses")) { probes++; return response({ output: [] }) }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const models = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: "probe-key" } })
    expect(models["gpt-probe-test"].tool_call).toBe(true)
    expect(probes).toBe(0)
  })
})

test("opted-in model probes persist hashed results across plugin reloads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "xingchi-probes-"))
  let probes = 0
  try {
    const auth = { type: "api", key: "billing-key-must-not-be-written" }
    await withFetch(async url => {
      const path = new URL(url).pathname
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "gpt-probe-test" }] })
      if (path.endsWith("/responses")) {
        probes++
        return Response.json({ error: { message: "This account does not support tools" } }, { status: 400 })
      }
      throw new Error(`Unexpected request ${path}`)
    }, async () => {
      const first = await XingchiPlugin({ client: {}, directory }, { probeToolCapabilities: true })
      expect((await first.provider.models({ models: {} }, { auth }))['gpt-probe-test'].tool_call).toBe(false)
      const contents = await readFile(join(directory, "xingchi-tool-probes.json"), "utf8")
      expect(contents).not.toContain("billing-key-must-not-be-written")
      expect(contents).toContain('"version":1')
      const second = await XingchiPlugin({ client: {}, directory }, { probeToolCapabilities: true })
      expect((await second.provider.models({ models: {} }, { auth }))['gpt-probe-test'].tool_call).toBe(false)
      expect(probes).toBe(1)
    })
  } finally {
    _internal.resetProbeCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test("探测未得到结论的冷却跨重载生效，不影响其他 key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "xingchi-cooldown-"))
  let attempts = 0
  try {
    await withFetch(async url => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "gpt-cooldown" }] })
      attempts++
      return Response.json({ error: { message: "temporary" } }, { status: 503 })
    }, async () => {
      for (const key of ["test-cold-a", "test-cold-a", "test-cold-b"]) {
        _internal.resetProbeCache()
        const plugin = await XingchiPlugin({ directory }, { probeToolCapabilities: true })
        const models = await plugin.provider.models({}, { auth: { type: "api", key } })
        expect(models["gpt-cooldown"].capabilities.toolcall).toBe(true)
      }
      expect(attempts).toBe(2)
      expect(await readFile(join(directory, "xingchi-tool-probes.json"), "utf8")).not.toContain("test-cold-")
    })
  } finally {
    _internal.resetProbeCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test("concurrent model refreshes share one live capability probe", async () => {
  const plugin = await XingchiPlugin({}, { probeToolCapabilities: true })
  let probes = 0
  let release
  let signalProbe
  const probeStarted = new Promise(resolve => { signalProbe = resolve })
  const barrier = new Promise(resolve => { release = resolve })
  await withFetch(async url => {
    const path = new URL(url).pathname
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "gpt-parallel-probe" }] })
    if (path.endsWith("/responses")) {
      probes++
      signalProbe()
      await barrier
      return Response.json({ output: [{ type: "function_call" }] })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const auth = { type: "api", key: "parallel-probe-key" }
    const first = plugin.provider.models({ models: {} }, { auth })
    const second = plugin.provider.models({ models: {} }, { auth })
    await Promise.race([probeStarted, new Promise(resolve => setTimeout(resolve, 100))])
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a["gpt-parallel-probe"].tool_call).toBe(true)
    expect(b["gpt-parallel-probe"].tool_call).toBe(true)
    expect(probes).toBe(1)
  })
})

test("opted-in probes skip dedicated and multiplier>1 groups", async () => {
  let probes = 0
  // 两个实例使用同一个测试网关，避免读取本机星驰的旧版分组缓存。
  const options = { baseUrl: "https://group-isolation.example/v1", probeToolCapabilities: true }
  const plugin = await XingchiPlugin({}, options)
  await withFetch(async (url, init = {}) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith("/groups/available")) return response([
      { id: 9, name: "exclusive", rate_multiplier: 1, balance_source: "dedicated" },
      { id: 10, name: "high-rate", rate_multiplier: 9999, balance_source: "normal" },
    ])
    if (parsed.pathname.endsWith("/keys")) return response({ items: [
      { id: 1, group_id: 9, status: "active", key: "expensive-key" },
      { id: 2, group_id: 10, status: "active", key: "high-rate-key" },
    ] })
    if (parsed.pathname.endsWith("/user/profile")) return response({ balance: 1, dedicated_balance: 1 })
    if (parsed.pathname.endsWith("/models")) {
      const key = new Headers(init.headers).get("authorization")
      return Response.json({ data: [{ id: key === "Bearer expensive-key" ? "gpt-dedicated" : "gpt-high-rate" }] })
    }
    if (parsed.pathname.endsWith("/responses")) { probes++; return response({ output: [] }) }
    throw new Error(`Unexpected request ${parsed.pathname} ${init.method ?? "GET"}`)
  }, async () => {
    const models = await plugin.provider.models({ models: {} }, { auth: {
      type: "api", key: "expensive-key", metadata: {
        accessToken: "jwt", primaryGroup: 9, groupKeys: { 9: "expensive-key", 10: "high-rate-key" },
      },
    } })
    expect(models["gpt-dedicated"]).toBeDefined()
    expect(models["gpt-high-rate"]).toBeDefined()
    expect(probes).toBe(0)
    // 同一实例里的单 key 仍受已知倍率保护；另一个实例不能继承这个账号的专属分组。
    const single = { auth: { type: "api", key: "single-fixture" } }
    await plugin.provider.models({}, single)
    expect(probes).toBe(0)
    const other = await XingchiPlugin({}, options)
    const fresh = await other.provider.models({}, single)
    expect(fresh["gpt-high-rate"].rate).toBeUndefined()
    expect(probes).toBe(1)
  })
})

const gateway = "https://api.xingchiapi.com/v1"
const tools = [{ type: "function", name: "lookup", parameters: { type: "object" } }]
const refusal = { message: "Requires Responses for tool calls; this account only supports Chat Completions" }

test("普通请求被拒后刷新即可看到工具限制，按账号隔离，六小时后失效", async () => {
  const directory = await mkdtemp(join(tmpdir(), "xingchi-learn-"))
  const originalNow = Date.now
  const auth = { type: "api", key: "local-learn-key" }
  const model = "gpt-6.3-astra"
  let posts = 0
  try {
    await withFetch(async url => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: model }] })
      posts++
      return Response.json({ error: refusal }, { status: 400 })
    }, async () => {
      const plugin = await XingchiPlugin({ directory })
      const list = async (p, account = auth) => (await p.provider.models({}, { auth: account }))[model]
      expect((await list(plugin)).tool_call).toBe(true)
      const client = await plugin.auth.loader(async () => auth)
      const result = await client.fetch(`${gateway}/responses`, {
        method: "POST", body: JSON.stringify({ model, input: "hi", tools }),
      })
      expect(result.status).toBe(400)
      expect(await result.json()).toEqual({ error: refusal })
      _internal.resetProbeCache()
      const reloaded = await XingchiPlugin({ directory })
      const entry = await list(reloaded)
      expect(entry.tool_call).toBe(false)
      expect(entry.capabilities.toolcall).toBe(false)
      expect(entry.tag).toBe("曾拒绝工具调用")
      expect(entry.serviceTiers).toEqual(["priority"])
      expect((await list(reloaded, { ...auth, key: "another-local-key" })).tool_call).toBe(true)
      const cache = await readFile(join(directory, "xingchi-tool-probes.json"), "utf8")
      expect(cache).not.toContain(auth.key)
      expect(cache).not.toContain(refusal.message)
      Date.now = () => originalNow() + 6 * 60 * 60 * 1000
      const fresh = await list(reloaded)
      expect(fresh.tool_call).toBe(true)
      expect(fresh.tag).toBeUndefined()
      expect(posts).toBe(1)
    })
  } finally {
    Date.now = originalNow
    _internal.resetProbeCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test("工具拒绝只记在实际选中的分组，按自定义网关列模型，昂贵分组只读缓存", async () => {
  const baseUrl = "https://fixture.example/v1"
  const model = "gpt-group-learn"
  const auth = { type: "api", key: "local-primary", metadata: { accessToken: "fixture" } }
  const plugin = await XingchiPlugin({}, { baseUrl })
  const hosts = []
  const posts = []
  await withFetch(async (url, init) => {
    const { origin, pathname } = new URL(url)
    if (pathname.endsWith("/groups/available")) return response([{ id: 1 }, { id: 2, rate_multiplier: 5 }])
    if (pathname.endsWith("/keys")) return response({ items: [
      { group_id: 1, key: auth.key }, { group_id: 2, key: "local-secondary" },
    ] })
    if (pathname.endsWith("/user/profile")) return response({ balance: 20 })
    const bearer = new Headers(init.headers).get("authorization")
    if (pathname.endsWith("/models")) {
      hosts.push(origin)
      return Response.json({ data: [{ id: bearer === "Bearer local-secondary" ? model : "gpt-primary" }] })
    }
    posts.push(bearer)
    return Response.json({ error: { message: "This account does not support tools" } }, { status: 400 })
  }, async () => {
    const listed = await plugin.provider.models({}, { auth })
    expect(listed[model].tool_call).toBe(true)
    const client = await plugin.auth.loader(async () => auth)
    await client.fetch(`${baseUrl}/responses`, { method: "POST", body: JSON.stringify({ model, input: "hi", tools }) })
    const next = await plugin.provider.models({}, { auth })
    expect(posts).toEqual(["Bearer local-secondary"])
    expect(next[model].capabilities.toolcall).toBe(false)
    expect(next["gpt-primary"].tool_call).toBe(true)
    expect(next[model].api.url).toBe(baseUrl)
    expect(new Set(hosts)).toEqual(new Set([new URL(baseUrl).origin]))
  })
})

test("工具能力不从成功正文、非工具请求、其他接口或临时错误推断", async () => {
  const auth = { type: "api", key: "local-ignore-key" }
  const model = "gpt-ignore-learn"
  const plugin = await XingchiPlugin({})
  const client = await plugin.auth.loader(async () => auth)
  const error = { error: refusal }
  for (const [status, result, path = "responses", offered = tools] of [
    [200, { status: "completed", output_text: refusal.message }],
    [200, { status: "completed", ...error }], [400, error, "responses", []],
    [400, error, "other"], [429, error], [503, error], [403, error],
    [400, { error: { message: "This model does not support tool_choice: required" } }],
    [400, { error: { message: "Model is not supported by any configured account" } }],
    [400, { error: { message: "Parallel tool calls are not supported" } }],
    [400, { error: { message: "Tools not available due to rate limit" } }],
    [400, { error: { message: "This model does not support tools with JSON mode" } }],
    [200, { type: "response.failed", response: { status: "failed", output_text: "partial", ...error } }],
  ]) {
    await withFetch(async url => String(url).endsWith("/models") ? Response.json({ data: [{ id: model }] })
      : Response.json(result, { status }), async () => {
      const res = await client.fetch(`${gateway}/${path}`, {
        method: "POST", body: JSON.stringify({ model, input: "hi", tools: offered }),
      })
      expect(await res.json()).toEqual(result)
      expect((await plugin.provider.models({}, { auth }))[model].tool_call).toBe(true)
    })
  }
})

test("headless browser error points directly to web-token sign-in", () => {
  const message = browserUnavailableMessage()
  expect(message).toContain("magpie plugin login xingchi 3")
  expect(message).toContain("localStorage.auth_token")
  expect(message).toContain("本机")
})

test("web-token method is visibly marked for server and Docker users", async () => {
  const plugin = await XingchiPlugin({}, {})
  const method = plugin.auth.methods.find(item => item.label.startsWith("Xingchi 网页令牌"))
  expect(method.label).toContain("服务器/Docker")
  expect(method.label).toContain("无需浏览器")
})
