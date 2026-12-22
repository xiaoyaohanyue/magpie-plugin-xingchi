import { expect, test } from "bun:test"
import { ChatflowsAIPlugin, XingchiPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"

const site = SITES.chatflowsai
const xingchi = SITES.xingchi

const event = (payload) => `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`
const request = (key) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "gpt-6.1-sol",
    input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
    stream: true,
  }),
})

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

test("ChatflowsAI 的 200 流在完成前中断时零输出返回可切换错误", async () => {
  const stream = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial answer" }),
    event({
      type: "response.failed",
      response: { status: "failed", error: { message: "upstream response was interrupted" } },
    }),
  ].join("")
  await withFetch(async (url, init) => {
    expect(String(url)).toBe(`${site.baseUrl}/responses`)
    expect(JSON.parse(init.body).stream).toBe(true)
    return new Response(stream, { headers: { "content-type": "text/event-stream" } })
  }, async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-fail" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    // 关键：失败发生在插件内部，响应体还没有流向 magpie。
    expect(response.status).toBe(502)
    expect(response.headers.get("content-type")).toContain("application/json")
    const payload = await response.json()
    expect(payload.error.code).toBe("upstream_stream_failed")
    expect(payload.error.message).toContain("interrupted")
  })
})

test("缓冲流瞬时中断先在同一账号重试一次", async () => {
  let calls = 0
  const incomplete = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" }),
  ].join("")
  const complete = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" }),
    event({ type: "response.completed", response: { status: "completed", output: [] } }),
  ].join("")
  await withFetch(async () => {
    calls++
    return new Response(calls === 1 ? incomplete : complete, {
      headers: { "content-type": "text/event-stream" },
    })
  }, async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-retry" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("hello")
    expect(calls).toBe(2)
  })
})

test("两次缓冲流都中断才返回 502", async () => {
  let calls = 0
  const incomplete = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" }),
  ].join("")
  await withFetch(async () => {
    calls++
    return new Response(incomplete, { headers: { "content-type": "text/event-stream" } })
  }, async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-retry-fail" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    expect(response.status).toBe(502)
    expect(calls).toBe(2)
  })
})

test("response.failed 没有 message 也按失败处理", async () => {
  const stream = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.failed", response: { status: "failed" } }),
  ].join("")
  await withFetch(async () => new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  }), async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-failed-empty" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    expect(response.status).toBe(502)
    expect((await response.json()).error.code).toBe("upstream_stream_failed")
  })
})

test("ChatflowsAI 完整流会先读完再原样放行", async () => {
  const stream = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" }),
    event({ type: "response.completed", response: { status: "completed", output: [] } }),
  ].join("")
  await withFetch(async () => new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  }), async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-ok" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain("hello")
    expect(text).toContain("response.completed")
  })
})

test("完成的终止事件超过前缀上限时仍按完整流放行", async () => {
  const padding = "x".repeat(80 * 1024)
  const stream = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" }),
    event({
      type: "response.completed",
      response: { status: "completed", output: [], attribution: { padding } },
    }),
  ].join("")
  await withFetch(async () => new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  }), async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-big-done" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("response.completed")
  })
})

test("只发 [DONE] 的流也按完成处理", async () => {
  const stream = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" }),
    "data: [DONE]\n\n",
  ].join("")
  await withFetch(async () => new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  }), async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-done-only" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("[DONE]")
  })
})

test("分块到达的超大终止事件仍按完整流放行", async () => {
  const payload = {
    type: "response.completed",
    response: { status: "completed", output: [], attribution: { padding: "x".repeat(80 * 1024) } },
  }
  const raw = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" }),
    event(payload),
  ].join("")
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      // 第一段超过 64 KiB 且不包含事件边界，模拟真实的网络分块。
      controller.enqueue(encoder.encode(raw.slice(0, 70 * 1024)))
      controller.enqueue(encoder.encode(raw.slice(70 * 1024)))
      controller.close()
    },
  })
  await withFetch(async () => new Response(body, {
    headers: { "content-type": "text/event-stream" },
  }), async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-chunked-done" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("response.completed")
  })
})

test("星驰 max 档的 200 流中断时零输出返回可切换错误", async () => {
  const stream = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial answer" }),
  ].join("")
  const body = JSON.stringify({
    model: "gpt-6.1-sol",
    input: "hello",
    stream: true,
    reasoning: { effort: "max" },
  })
  let calls = 0
  await withFetch(async (url) => {
    expect(String(url)).toBe(`${xingchi.baseUrl}/responses`)
    calls++
    return new Response(stream, { headers: { "content-type": "text/event-stream" } })
  }, async () => {
    const plugin = await XingchiPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "xingchi-max-buffer" }))
    const response = await client.fetch(`${xingchi.baseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
    expect(response.status).toBe(502)
    expect((await response.json()).error.code).toBe("upstream_stream_failed")
    // 第一次失败后会在同账号重试一次，仍然是零输出。
    expect(calls).toBe(2)
  })
})

test("星驰非 max 档保持边读边转发", async () => {
  const stream = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" }),
  ].join("")
  await withFetch(async () => new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  }), async () => {
    const plugin = await XingchiPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "xingchi-low-stream" }))
    const response = await client.fetch(`${xingchi.baseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        input: "hello",
        stream: true,
        reasoning: { effort: "medium" },
      }),
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("partial")
  })
})

test("bufferChatflowsStream=false 时保留原来的边读边转发", async () => {
  const stream = [
    event({ type: "response.created", response: { status: "in_progress" } }),
    event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" }),
  ].join("")
  await withFetch(async () => new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  }), async () => {
    const plugin = await ChatflowsAIPlugin({}, { bufferChatflowsStream: false })
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "buffer-off" }))
    const response = await client.fetch(`${site.baseUrl}/responses`, request())
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("partial")
  })
})
