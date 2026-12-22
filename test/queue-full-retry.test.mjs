import { expect, test } from "bun:test"
import { ChatflowsAIPlugin, OmniAIPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"

const pending = () => Response.json({
  error: { type: "rate_limit_error", code: "gateway_queue_full", message: "Too many pending requests, please retry later" },
}, { status: 429 })

const request = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "gpt-6.3-astra", input: [{ role: "user", content: "hello" }], stream: true }),
}

async function withShortBackoff(run) {
  const originalFetch = globalThis.fetch
  const originalTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) =>
    originalTimeout(fn, [1500, 3000, 5000].includes(ms) ? 1 : ms, ...args)
  try {
    await run()
  } finally {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalTimeout
  }
}

for (const [factory, site] of [[ChatflowsAIPlugin, SITES.chatflowsai], [OmniAIPlugin, SITES.omniai]]) {
  test(`${site.name} 队列满 429 在零输出时短退避重试并成功`, async () => {
    await withShortBackoff(async () => {
      let calls = 0
      globalThis.fetch = async () => {
        calls++
        if (calls < 3) return pending()
        return Response.json({ status: "completed", output: [] })
      }
      const plugin = await factory({})
      const client = await plugin.auth.loader(async () => ({ type: "api", key: "queue-full-key" }))
      const response = await client.fetch(`${site.baseUrl}/responses`, request)
      expect(response.status).toBe(200)
      expect(calls).toBe(3)
    })
  })

  test(`${site.name} 队列满 429 重试用尽后原样返回 429`, async () => {
    await withShortBackoff(async () => {
      let calls = 0
      globalThis.fetch = async () => {
        calls++
        return pending()
      }
      const plugin = await factory({})
      const client = await plugin.auth.loader(async () => ({ type: "api", key: "queue-full-exhausted-key" }))
      const response = await client.fetch(`${site.baseUrl}/responses`, request)
      expect(response.status).toBe(429)
      expect(calls).toBe(4)
    })
  })
}

test("普通 429 限流不按队列满重试", async () => {
  await withShortBackoff(async () => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({ error: { type: "rate_limit_error", message: "Upstream rate limit exceeded" } }, { status: 429 })
    }
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "plain-rate-limit-key" }))
    const response = await client.fetch(`${SITES.chatflowsai.baseUrl}/responses`, request)
    expect(response.status).toBe(429)
    expect(calls).toBe(1)
  })
})
