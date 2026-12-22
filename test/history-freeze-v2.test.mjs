import { expect, test } from "bun:test"
import {
  countModelActions, freezeHistory, isFrozenBlock, measureHistory, prepareFreeze,
} from "../history-freeze.mjs"

const user = (text) => ({ role: "user", content: text })
const call = (index, type = "function_call") => ({
  type, call_id: `c${index}`, name: "read", arguments: `{"i":${index}}`,
})
const result = (index, type = "function_call_output", output = `result ${index}`) => ({
  type, call_id: `c${index}`, output,
})
const tools = (count, callType = "function_call", outputType = "function_call_output") => [
  user("Continue the task."),
  ...Array.from({ length: count }, (_, i) => [call(i, callType), result(i, outputType, `result ${i}`)]).flat(),
]
const blocks = (input) => input.filter(isFrozenBlock)
const recordsOf = (block) => block.content[0].text.split("\n")
  .filter((line) => line.startsWith("{"))
  .map((line) => JSON.parse(line).record)

test("冻结块带稳定编号，追加后旧块编号不变", () => {
  const first = freezeHistory(tools(200), { blockActions: 90, keepActions: 6 })
  const frozen = blocks(first)
  expect(frozen.length).toBe(2)
  expect(frozen[0].content[0].text).toContain("block=1\n")
  expect(frozen[1].content[0].text).toContain("block=2\n")

  const second = freezeHistory(tools(230), { blockActions: 90, keepActions: 6 })
  const next = blocks(second)
  expect(next.slice(0, 2).map((item) => item.content[0].text))
    .toEqual(frozen.map((item) => item.content[0].text))
})

test("任意 *_call / *_output 工具类型都参与冻结与配对", () => {
  const input = tools(120, "web_search_call", "web_search_call_output")
  expect(countModelActions(input)).toBe(120)
  const frozen = freezeHistory(input, { blockActions: 90, keepActions: 6 })
  expect(blocks(frozen).length).toBeGreaterThan(0)
  const records = blocks(frozen).flatMap(recordsOf)
  expect(records.some((item) => item.type === "web_search_call")).toBe(true)
  expect(records.some((item) => item.type === "web_search_call_output")).toBe(true)
})

test("item_reference 指向的旧条目不会被单独冻走", () => {
  const input = tools(120)
  input.push({ type: "item_reference", id: "ref-1", item_reference: "c0" })
  const frozen = freezeHistory(input, { blockActions: 90, keepActions: 6 })
  // 依赖跨不过冻结边界时整段保持原生，引用目标仍在请求里。
  expect(blocks(frozen).length).toBe(0)
  expect(frozen.includes(input[1])).toBe(true)
})

test("reasoning 与其后的模型动作不会被切成两块", () => {
  const input = [user("task")]
  for (let i = 0; i < 120; i++) {
    input.push({ type: "reasoning", summary: [{ type: "summary_text", text: `think ${i}` }] })
    input.push(call(i))
    input.push(result(i))
    if (i % 10 === 9) input.push(user(`continue ${i}`))
  }
  const frozen = freezeHistory(input, { blockActions: 90, keepActions: 6 })
  for (const block of blocks(frozen)) {
    const records = recordsOf(block)
    for (let i = 0; i < records.length; i++) {
      if (records[i].type !== "reasoning") continue
      const next = records[i + 1]
      expect(next?.type?.endsWith("_call")).toBe(true)
    }
  }
})

test("超出文本预算的片段保持原生，不进冻结块", () => {
  const input = tools(120)
  const marker = "HUGE-" + "x".repeat(4096)
  input[2].output = marker
  const frozen = freezeHistory(input, {
    blockActions: 90, keepActions: 6, maxBlockTextBytes: 1024,
  })
  expect(blocks(frozen).some((block) => block.content[0].text.includes(marker))).toBe(false)
})

test("measureHistory 与 prepareFreeze 报告预算", () => {
  const metrics = measureHistory(tools(120))
  expect(metrics.modelActions).toBe(120)
  expect(metrics.modelTurns).toBe(120)
  expect(metrics.totalItems).toBe(241)

  const prepared = prepareFreeze(tools(120), {
    blockActions: 90, keepActions: 6, maxModelActions: 10,
  })
  expect(prepared.changed).toBe(true)
  expect(prepared.ok).toBe(false)
  expect(prepared.violations.some((line) => line.startsWith("model_actions="))).toBe(true)
})

test("冻结块附带受限索引，指向 block#N:seq#M", () => {
  const frozen = freezeHistory(tools(120), {
    blockActions: 90, keepActions: 6, anchor: true,
  })
  const anchor = frozen.find((item) =>
    item?.role === "user" && item.content?.[0]?.text?.startsWith("[HISTORY_FREEZE_INDEX]"))
  expect(anchor).toBeTruthy()
  const text = anchor.content[0].text
  expect(text).toContain("block#1:seq#")
  expect(text).toContain("Call observations")
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(12 * 1024)
})

test("aggressive 选项使用更小的冻结窗口", () => {
  const input = tools(200)
  const normal = freezeHistory(input, { blockActions: 90, keepActions: 10 })
  const aggressive = freezeHistory(input, { blockActions: 90, keepActions: 10, aggressive: true })
  expect(countModelActions(aggressive)).toBeLessThan(countModelActions(input))
  expect(blocks(aggressive).length).toBeGreaterThan(blocks(normal).length)
})
