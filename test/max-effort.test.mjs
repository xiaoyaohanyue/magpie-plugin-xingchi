import { expect, test } from "bun:test"
import { XingchiPlugin, _internal } from "../index.mjs"

const { normalizeResponsesBody } = _internal
const model = "gpt-6.1-sol"
const body = effort => JSON.stringify({ model, input: "hi", reasoning: { effort } })

function effortOf(text) {
  return JSON.parse(text).reasoning.effort
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

test("preserveMax 保留 GPT max，ultra 归一为 max；关闭或强制时落 xhigh", () => {
  expect(effortOf(normalizeResponsesBody(body("max"), { preserveMax: true }))).toBe("max")
  expect(effortOf(normalizeResponsesBody(body("ultra"), { preserveMax: true }))).toBe("max")
  expect(effortOf(normalizeResponsesBody(body("max"), { preserveMax: false }))).toBe("xhigh")
  expect(effortOf(normalizeResponsesBody(body("max"), { preserveMax: true, forceXhigh: true }))).toBe("xhigh")
  // 直接调用辅助函数仍保持旧的 xhigh 默认；只有插件默认开启 preserveMax。
  expect(effortOf(normalizeResponsesBody(body("max")))).toBe("xhigh")
  // Claude 不受 GPT 降级规则影响。
  expect(effortOf(normalizeResponsesBody(JSON.stringify({
    model: "claude-opus-5", input: "hi", reasoning: { effort: "max" },
  }), { preserveMax: false }))).toBe("max")
})

test("上游明确拒绝 max 时非流式降级 xhigh 并只重试一次", async () => {
  const efforts = []
  await withFetch(async (_url, init) => {
    const sent = JSON.parse(init.body)
    efforts.push(sent.reasoning?.effort)
    if (sent.reasoning?.effort === "max") {
      return Response.json({
        error: { message: "reasoning effort max is not supported by this model" },
      }, { status: 400 })
    }
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const plugin = await XingchiPlugin({}, {})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "max-test" }))
    const response = await client.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: body("max"),
    })
    expect(response.status).toBe(200)
    expect(efforts).toEqual(["max", "xhigh"])
  })
})

test("preserveMax 关闭时直接发送 xhigh，不做 max 重试", async () => {
  const efforts = []
  await withFetch(async (_url, init) => {
    efforts.push(JSON.parse(init.body).reasoning?.effort)
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const plugin = await XingchiPlugin({}, { preserveMax: false })
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "max-off" }))
    const response = await client.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: body("max"),
    })
    expect(response.status).toBe(200)
    expect(efforts).toEqual(["xhigh"])
  })
})

test("流式请求在输出前被 max 错误拒绝时降级重试", async () => {
  const efforts = []
  await withFetch(async (_url, init) => {
    const sent = JSON.parse(init.body)
    efforts.push(sent.reasoning?.effort)
    if (sent.reasoning?.effort === "max") {
      const event = {
        type: "response.failed",
        response: { error: { message: "reasoning effort max is invalid" } },
      }
      return new Response(`event: response.failed\ndata: ${JSON.stringify(event)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    }
    const event = { type: "response.completed", response: { status: "completed" } }
    return new Response(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  }, async () => {
    const plugin = await XingchiPlugin({}, {})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "max-stream" }))
    const response = await client.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: body("max"),
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("response.completed")
    expect(efforts).toEqual(["max", "xhigh"])
  })
})
