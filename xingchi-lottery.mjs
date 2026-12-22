import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const GATE_FILE = "xingchi-lottery-gate.json"
const LOTTERY_MIN_GAP_MS = 2 * 60 * 60 * 1000
const PENDING_MIN_GAP_MS = 3 * 60 * 1000

export function createXingchiLottery({
  apiKeyOf,
  emailOf,
  panelRequest,
  panelSucceeded,
  panelTokenOf,
  persistPanelSession,
  refreshPanelSession,
  refreshTokenOf,
}) {
  const stores = new Map()

  async function step(panelBase, token, userAgent, signal) {
    const result = {
      enabled: true,
      statusKnown: false,
      status: 0,
      action: "",
      balance: 0,
      blindTicket: 0,
      boxBalance: 0,
      boxDedicated: 0,
      ticketsLeft: 0,
      boxesLeft: 0,
      errors: [],
    }
    if (!token) return { ...result, enabled: false }

    const call = async (path, method = "GET") => {
      try {
        signal?.throwIfAborted()
        return await panelRequest(panelBase, path, { token, method, ua: userAgent, signal })
      } catch (error) {
        return { ok: false, status: 0, reason: "NETWORK", message: String(error?.message ?? error) }
      }
    }
    const retryBusy = async request => {
      let response
      for (let attempt = 0; attempt < 3; attempt++) {
        response = await request()
        if (panelSucceeded(response) || response.reason !== "LOTTERY_BUSY" || attempt === 2) return response
        try { await delay(400 * (attempt + 1), undefined, { signal }) } catch { return response }
      }
      return response
    }

    const status = await call("/lottery")
    result.status = status.status
    if (!panelSucceeded(status)) {
      result.errors.push(status.message ?? `HTTP ${status.status}`)
      return { ...result, enabled: false }
    }
    result.statusKnown = true
    if (status.data?.enabled === false) return { ...result, enabled: false }

    let tickets = Number(status.data?.available_tickets) || 0
    let boxes = Number(status.data?.available_blind_boxes) || 0
    const dailyLimit = Number(status.data?.daily_limit) || 0
    const drawsToday = Number(status.data?.draws_today) || 0
    result.ticketsLeft = tickets
    result.boxesLeft = boxes

    if (boxes > 0) {
      const info = await call("/lottery/blind-box")
      if (!panelSucceeded(info)) {
        result.status = info.status
        result.errors.push(info.message ?? `HTTP ${info.status}`)
        return result
      }
      if (info.data?.enabled === false) return result
      if (typeof info.data?.available === "number") boxes = info.data.available
      result.boxesLeft = boxes
      if (boxes > 0) {
        const opened = await retryBusy(() => call("/lottery/blind-box/open", "POST"))
        result.status = opened.status
        if (panelSucceeded(opened)) {
          result.action = "box"
          const amount = Number(opened.data?.prize_amount) || 0
          if (opened.data?.prize_kind === "dedicated") result.boxDedicated = amount
          else result.boxBalance = amount
          result.boxesLeft = typeof opened.data?.available === "number" ? opened.data.available : Math.max(0, boxes - 1)
        } else if (opened.reason === "BLIND_BOX_NO_CHANCE") {
          result.boxesLeft = 0
        } else {
          result.errors.push(opened.message ?? `HTTP ${opened.status}`)
        }
        return result
      }
    }

    if (tickets > 0 && !(dailyLimit > 0 && drawsToday >= dailyLimit)) {
      const draw = await retryBusy(() => call("/lottery/draw", "POST"))
      result.status = draw.status
      if (panelSucceeded(draw)) {
        result.action = "draw"
        const amount = Number(draw.data?.prize_amount) || 0
        if (draw.data?.prize_kind === "blind_box") result.blindTicket = 1
        else result.balance = amount
        result.ticketsLeft = typeof draw.data?.available_tickets === "number"
          ? draw.data.available_tickets
          : Math.max(0, tickets - 1)
        result.boxesLeft = typeof draw.data?.available_blind_boxes === "number"
          ? draw.data.available_blind_boxes
          : result.boxesLeft
      } else if (draw.reason === "LOTTERY_NO_TICKET") {
        result.ticketsLeft = 0
      } else if (draw.reason !== "LOTTERY_DAILY_LIMIT") {
        result.errors.push(draw.message ?? `HTTP ${draw.status}`)
      }
    }
    return result
  }

  async function drain(panelBase, token, userAgent, signal = AbortSignal.timeout(8000)) {
    let draws = 0
    let boxes = 0
    for (let attempt = 0; attempt < 20; attempt++) {
      let result
      try { result = await step(panelBase, token, userAgent, signal) } catch { break }
      if (!result?.statusKnown || result.errors.length) break
      if (result.action === "box") boxes++
      else if (result.action === "draw") draws++
      else break
      if (result.ticketsLeft <= 0 && result.boxesLeft <= 0) break
    }
    if (!draws && !boxes) return null
    return { draws, boxes, message: `签到后清票：抽奖 ${draws} 次，盲盒 ${boxes} 个` }
  }

  function message(result) {
    if (!result || result.enabled === false) return ""
    if (result.action === "box") {
      const balance = result.boxBalance > 0 ? `${result.boxBalance} 额度` : ""
      const dedicated = result.boxDedicated > 0 ? `${result.boxDedicated} 专属额度` : ""
      const gain = [balance, dedicated].filter(Boolean).join(" + ")
      return `开盲盒${gain ? `得 ${gain}` : ""}`
    }
    if (result.action === "draw") {
      if (result.blindTicket > 0) return "转盘抽到盲盒次数+1"
      return result.balance > 0 ? `转盘抽到 ${result.balance} 额度` : ""
    }
    return ""
  }

  function windowFrom(data) {
    const tickets = Number(data?.available_tickets) || 0
    const boxes = Number(data?.available_blind_boxes) || 0
    const parts = []
    if (tickets > 0) parts.push(`可抽 ${tickets} 次`)
    if (boxes > 0) parts.push(`待开盲盒 ${boxes} 个`)
    return {
      name: "转盘抽奖",
      display: parts.length ? parts.join(" · ") : `本周已抽完（共 ${Number(data?.total_tickets) || 0} 次）`,
      ...(typeof data?.reset_at === "string" ? { resetsAt: data.reset_at } : {}),
      aside: true,
    }
  }

  async function tick(input, auth, panelBase, userAgent, spent, signal = AbortSignal.timeout(3000)) {
    if (!panelTokenOf(auth)) return null
    const store = await readGate(input?.directory ?? input?.worktree)
    const account = emailOf(auth) || apiKeyOf(auth) || "default"
    const previous = store.accounts.get(account) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(() => runTick(store, account, input, auth, panelBase, userAgent, spent, signal))
    store.accounts.set(account, current)
    try { return await current } finally {
      if (store.accounts.get(account) === current) store.accounts.delete(account)
    }
  }

  async function runTick(store, account, input, auth, panelBase, userAgent, spent, signal) {
    let token = String(panelTokenOf(auth) ?? "").trim()
    if (!token) return null
    const entries = store.entries
    if (signal.aborted) return entries[account]?.window ?? null
    const now = Date.now()
    const entry = entries[account] && typeof entries[account] === "object" ? { ...entries[account] } : {}
    const previousSpent = Number(entry.spent)
    const spentNow = Number(spent)
    const tickets = Number(entry.tickets) || 0
    const boxes = Number(entry.boxes) || 0
    const retries = Number(entry.retries) || 0
    const spentGrew = Number.isFinite(spentNow) && (!Number.isFinite(previousSpent) || spentNow > previousSpent + 1e-6)
    const hasPending = tickets > 0 || boxes > 0

    if (!spentGrew && !hasPending) {
      const lastWindowAt = Number(entry.winAt) || 0
      if (entry.window && now - lastWindowAt < 30 * 60 * 1000) return entry.window
      let response
      try { response = await panelRequest(panelBase, "/lottery", { token, ua: userAgent, signal }) } catch {}
      const window = response && panelSucceeded(response) && response.data?.enabled !== false
        ? windowFrom(response.data) : null
      if (window) {
        entry.tickets = Number(response.data?.available_tickets) || 0
        entry.boxes = Number(response.data?.available_blind_boxes) || 0
        if (entry.tickets > 0 || entry.boxes > 0) entry.at = now
        entry.window = window
        entry.winAt = now
        entries[account] = entry
        await writeGate(store)
      }
      return window ?? entry.window ?? null
    }

    const gap = hasPending ? PENDING_MIN_GAP_MS : LOTTERY_MIN_GAP_MS
    if (now - (Number(entry.at) || 0) < gap) return entry.window ?? null
    entry.at = now
    entries[account] = entry
    await writeGate(store)
    let result
    try { result = await step(panelBase, token, userAgent, signal) } catch { return entry.window ?? null }
    if (result.status === 401 && !result.action && !signal.aborted) {
      const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), userAgent, signal)
      if (renewed && !renewed.dead) {
        await persistPanelSession(input, auth, renewed, "xingchi")
        token = renewed.accessToken
        try { result = await step(panelBase, token, userAgent, signal) } catch {}
      }
    }
    if (!result.statusKnown) return entry.window ?? null
    if (result.errors.length) {
      entry.tickets = Number(result.ticketsLeft) || 0
      entry.boxes = Number(result.boxesLeft) || 0
      await writeGate(store)
      return entry.window ?? null
    }

    const acted = result.action === "box" || result.action === "draw"
    const remainingTickets = Number(result.ticketsLeft) || 0
    const remainingBoxes = Number(result.boxesLeft) || 0
    entry.at = now
    entry.tickets = remainingTickets
    entry.boxes = remainingBoxes
    if (spentGrew && !acted && remainingTickets === 0 && remainingBoxes === 0 && retries < 1) {
      entry.retries = retries + 1
    } else {
      entry.retries = 0
      if (Number.isFinite(spentNow)) entry.spent = spentNow
    }

    let window
    const description = message(result)
    if (description) window = { name: "转盘抽奖", display: description, aside: true }
    else if (remainingTickets > 0 || remainingBoxes > 0) {
      window = windowFrom({ available_tickets: remainingTickets, available_blind_boxes: remainingBoxes })
    } else window = entry.window ?? null
    if (window) {
      entry.window = window
      entry.winAt = now
    }
    entries[account] = entry
    await writeGate(store)
    return window ?? null
  }

  async function readGate(directory) {
    const path = directory ? join(directory, GATE_FILE) : null
    if (!stores.has(path)) {
      const loading = (async () => {
        let entries = {}
        if (path) {
          try {
            const data = JSON.parse(await readFile(path, "utf8"))
            if (data && typeof data === "object" && !Array.isArray(data)) entries = data
          } catch {}
        }
        return { path, entries, accounts: new Map(), writing: Promise.resolve() }
      })()
      stores.set(path, loading)
    }
    return stores.get(path)
  }

  async function writeGate(store) {
    if (!store.path) return
    const text = JSON.stringify(store.entries)
    store.writing = store.writing.then(async () => {
      const temporary = `${store.path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await mkdir(dirname(store.path), { recursive: true })
        await writeFile(temporary, text, { mode: 0o600 })
        await rename(temporary, store.path)
      } catch {
      } finally {
        await rm(temporary, { force: true }).catch(() => {})
      }
    })
    await store.writing
  }

  function reset() {
    stores.clear()
  }

  return { drain, reset, step, tick }
}
