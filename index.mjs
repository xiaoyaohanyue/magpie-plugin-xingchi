// magpie / OpenCode provider plugin: Xingchi (api.xingchiapi.com)、
// ChatflowsAI (ai.chatflowsai.com) 与 OmniAI (sub.omniai.cc)
//
// 三个网关特性必须在这里处理：
//
// 1) UA 白名单与客户端身份：网关按 User-Agent 的第一段（"/" 之前）判定客户端，
//    只放行真实的编程客户端，并会拒绝过期客户端身份：
//      - 大小写不敏感（OPENCODE/1.0 与 opencode/1.0 都放行）；
//      - 必须是 "<token>/..." 的形式，单独的 opencode 被拒；
//      - Bun 默认发 "Bun/x.y.z"，不在名单里，会被 client_not_allowed 拒绝；
//      - GPT/Codex 模型（gpt-*、codex-*）需要当前 Codex CLI 身份
//        （codex_cli_rs，>= 0.178.0），不能用旧的通用 UA。
//    所以每次请求都要显式带一个放行的客户端 token；上游 agent 自带的 UA
//    若已在名单里就保留，否则换成 UA_PRESETS 里的默认项。
//
// 2) 协议：网关不支持 Responses 的 store / previous_response_id 链式
//    （previous_response_id is not available for this user），并且会把
//    input 数组里的 system / developer 角色丢掉——只发这些角色时上游会报
//    "One of input or previous_response_id ... must be provided"。
//    因此这里强制 store:false、删掉 previous_response_id，并把 system/developer
//    消息提升成 instructions。
//
// 3) 每日签到：签到不在网关的 /v1 下，而在面板的 /api/v1 下，且用网页登录的
//    JWT 鉴权（不是 API key）。面板登录本身被 Cloudflare Turnstile 守着，
//    无法程序化登录，只能由用户从浏览器里复制令牌过来（见下面的「网页令牌」）。

import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join as joinPath } from "node:path"
import { fileURLToPath } from "node:url"

import { openBrowserSession } from "./browser.mjs"
import { countResponsesModelTurns, countUserInputs, isPersonalUserInput, packResponsesHistory } from "./history.mjs"
import { createXingchiLottery } from "./xingchi-lottery.mjs"
import { createTurnLimitCache, isTurnLimit, parseTurnFeedback, turnLimitScope } from "./turn-limits.mjs"
import { bufferStreamResponse, inspectStreamTurnLimit } from "./stream-limits.mjs"
import {
  hasResponseOutput, isClientRejection, isNonInteractiveClientRejection, isResponsesPost,
  rejectsToolCalls, recoveryFailure, recoveryKind, recoveryPlan, recoveryRequestAllowed, recoveryTransportFailure,
  readRecoveryText, waitForRecovery,
} from "./recovery.mjs"
import { SITES, resolveSite, siteAccount } from "./sites.mjs"

const BASE_URL = SITES.xingchi.baseUrl

// 网关放行的客户端 token（UA 的 "<token>/" 位置，实测）。
const ALLOWED_UA_TOKENS = new Set([
  "claude-cli",
  "claude-code",
  "codex_cli_rs",
  "opencode",
  "omp",
  "pi",
  "cline",
  "cursor",
  "trae",
  "qoder",
  "minis",
  "zcode",
  "hermes",
  "hermes-agent",
  "workbuddy",
  "deepseek-harness",
  "kilo-code",
  "roo-code",
])

// User-Agent 预设使用客户端真实的 token 和版本格式。OpenCode 默认版本须符合
// 星驰当前要求的 >= 2.0；其余预设可通过 options.userAgent 显式选择。
// 网关会按具体 UA 字符串拉黑旧版本：opencode/2.4.5 已被拒，2.5.0 可用（上游实测）。
const UA_PRESETS = {
  opencode: "opencode/2.5.0",
  deepseek: "deepseek-harness/0.4.4",
  claude: "claude-cli/2.1.327 (external, cli)",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/18.22.2",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

const DEFAULT_UA_KEY = "opencode"
const DEFAULT_UA = UA_PRESETS[DEFAULT_UA_KEY]
const CODEX_UA = "codex_cli_rs/0.178.0"

// 文本模型的静态兜底清单（网关另有 gpt-image-* 图片模型，其生图接口对本账号未开通，故不暴露）。
// context/output 取上游模型目录（https://models.dev/api.json，2026-11-20）中的总上下文/输出值。
// GPT-6.1 Sol 按用户指定使用模型 API 规格 1050000/128000；星驰该 Key 的 Codex 清单
// 单独报告默认 500000、最大 872000。gpt-6 是 gpt-6-astra 的别名；codex-auto-review
// 没有目录记录，保留 128000/32768 通用兜底。
//
// 这份清单只是兜底：登录后 provider.models 钩子会拉网关的实时清单，并逐个实测
// 模型能不能带工具调用（见 probeToolSupport）。网关按模型分上游账号池，池子会变
// （同一个模型昨天不支持工具、今天支持），所以能力不能写死在清单里。
const MODELS = {
  "gpt-5.6": { name: "GPT-5.6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6": { name: "GPT-6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-sol": { name: "GPT-6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-luna": { name: "GPT-6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.3-astra": { name: "GPT-6.3 Astra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max", "persistent"], serviceTiers: ["priority"] },
  "gpt-5.5": { name: "GPT-5.5", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4": { name: "GPT-5.4", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4-mini": { name: "GPT-5.4 Mini", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.3-codex-spark": { name: "GPT-5.3 Codex Spark", context: 128000, output: 32000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.2": { name: "GPT-5.2", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "codex-auto-review": { name: "Codex Auto Review", context: 128000, output: 32768, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

const CLAUDE_OPUS_MODELS = {
  "claude-opus-4-8": { name: "Claude Opus 4.8", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5": { name: "Claude Opus 5", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5-5": { name: "Claude Opus 5.5", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

function liveModelLimit(id) {
  const spec = CLAUDE_OPUS_MODELS[id]
  return spec
    ? { context: spec.context, output: spec.output }
    : { context: 128000, output: 32768 }
}

function isClaudeModel(id) {
  return typeof id === "string" && id.startsWith("claude-")
}

// 星驰只放行系统提示里带 Claude Code 身份的 Claude 请求（实测：UA 和请求头都不看）。
// 调用方没有带时补在最前面；真 Claude Code 已经带了，原样不动。
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const CLAUDE_CODE_IDENTITY_PATTERN = /You are Claude Code, Anthropic's official CLI for Claude|built on Anthropic's Claude Agent SDK/

function withClaudeCodeIdentity(body) {
  const prepend = value => {
    if (typeof value === "string" && value) return `${CLAUDE_CODE_IDENTITY}\n\n${value}`
    if (Array.isArray(value)) return [{ type: "text", text: CLAUDE_CODE_IDENTITY }, ...value]
    return CLAUDE_CODE_IDENTITY
  }
  const field = "input" in body ? "instructions" : Array.isArray(body.messages) ? "system" : null
  if (!field || CLAUDE_CODE_IDENTITY_PATTERN.test(JSON.stringify(body[field] ?? ""))) return body
  return { ...body, [field]: prepend(body[field]) }
}

function modelDisplayName(id, upstreamName) {
  const name = MODELS[id]?.name ?? upstreamName
  if (name && name !== id) return name
  const match = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/.exec(id)
  if (!match) return id
  const [, family, major, minor] = match
  return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`
}

// ---- 面板 API（每日签到） -----------------------------------------------
//
// 面板 API 与网关同主机，但挂在 /api/v1 下：
//
//   GET  /api/v1/user/checkin
//        -> { enabled, claimed_today, amount, total_count, total_amount }
//   POST /api/v1/user/checkin
//        -> { status: { ...同上 }, amount }
//   重复领取时返回 { code, message, reason: "CHECKIN_ALREADY_CLAIMED" }
//
// 鉴权用的是网页登录的 JWT（jwt_auth 中间件），API key 会被判成
// INVALID_TOKEN。面板登录本身被 Cloudflare Turnstile 挡着
// （POST /api/v1/auth/login 不带 turnstile_token 时返回
//  "turnstile verification failed"），没法程序化登录，所以令牌由用户从
// 浏览器 localStorage 里复制过来。
const PANEL_PREFIX = "/api/v1"

// 网关地址是 https://host/v1，面板地址是 https://host/api/v1。
function panelBaseFrom(baseUrl) {
  const trimmed = String(baseUrl ?? "").replace(/\/+$/, "")
  if (!trimmed) return ""
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed
}

// Credentials may only be added to requests sent to the configured gateway.
// The SDK passes the request URL through to this loader, so treating an
// arbitrary caller-supplied URL as trusted would leak the account key.
function sameOriginAsBase(input, baseUrl) {
  try {
    const target = new URL(input?.url ?? String(input), String(baseUrl))
    const configured = new URL(String(baseUrl))
    return target.origin === configured.origin
  } catch {
    return false
  }
}

function panelUrl(panelBase, path) {
  return `${String(panelBase).replace(/\/+$/, "")}${PANEL_PREFIX}${path}`
}

// 自定义页面（如 /checkin/）的接口直接挂在站点根下，不带 /api/v1 前缀。
function panelApiUrl(panelBase, path) {
  return `${String(panelBase).replace(/\/+$/, "")}${path}`
}

// 面板响应统一包一层 { code: 0, message: "success", data: {...} }，
// 错误则是 { code, message, reason? }。这里统一拆成 { status, ok, data, reason, message }。
async function requestPanelUrl(url, options = {}) {
  const { token, method = "GET", body, ua, signal } = options
  const headers = { accept: "application/json" }
  if (token) headers.authorization = `Bearer ${token}`
  if (ua) headers["user-agent"] = ua
  if (body !== undefined) headers["content-type"] = "application/json"

  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    // 面板挂了就当没有，不能把宿主的额度查询一起拖死
    signal: signal ?? AbortSignal.timeout(10000),
  })

  const text = await res.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const payload =
    parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed

  return {
    status: res.status,
    ok: res.ok,
    code: parsed?.code,
    data: payload,
    reason: parsed && typeof parsed === "object" ? parsed.reason : undefined,
    message: parsed && typeof parsed === "object" ? parsed.message : undefined,
  }
}

function panelSucceeded({ ok, code }) {
  return ok && (code === undefined || code === 0)
}

async function panelRequest(panelBase, path, options = {}) {
  return requestPanelUrl(panelUrl(panelBase, path), options)
}

async function panelApiRequest(panelBase, path, options = {}) {
  return requestPanelUrl(panelApiUrl(panelBase, path), options)
}

// 星驰用面板自带的 /user/checkin；ChatflowsAI/OmniAI 用自定义签到页的
// /api/checkin 系列；Apifuli/Apikey Casa 用面板里的 /redeem/checkin；
// 轻享AI 用新版 Sub2API 的 /check-in 系列；OpenMinds 用每日领取页
// /custom/claim 背后的 /claim/api 系列；JarvisAI 用福利页 /perks/ 背后的
// /perks/api 系列。
function checkinMode(site) {
  const style = site?.checkin?.style
  return style === "custom" || style === "redeem" || style === "signin" || style === "claim" || style === "perks" ? style : "panel"
}

// 每个样式的签到状态接口：自定义页面挂在站点根下，其余挂在 /api/v1 下；
// 兑换签到顺带查当月日历，新版签到、每日领取与福利签到直接读状态。
function checkinStatusPath(site, mode) {
  if (mode === "custom" || mode === "signin" || mode === "claim" || mode === "perks") return site.checkin.statusPath
  if (mode === "redeem") return `${site.checkin.statusPath}?month=${beijingMonth()}&page=1&page_size=1`
  return "/user/checkin"
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

function beijingMonth(now = Date.now()) {
  return new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 7)
}

// 北京时间下一个 00:00，作为签到重置时间返回。
function nextBeijingMidnight(now = Date.now()) {
  const shifted = new Date(now + BEIJING_OFFSET_MS)
  shifted.setUTCHours(24, 0, 0, 0)
  return new Date(shifted.getTime() - BEIJING_OFFSET_MS).toISOString()
}

// OpenMinds 每日领取只在北京时间 23:59 窗口自动执行；manual checkin 不受此限。
function beijingClock(now = Date.now()) {
  const shifted = new Date(now + BEIJING_OFFSET_MS)
  return {
    day: shifted.toISOString().slice(0, 10),
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  }
}

function claimWindowOpen(site, now = Date.now()) {
  const at = site?.checkin?.claimAtBeijing
  if (typeof at !== "string") return true
  const match = /^(\d{1,2}):(\d{2})$/.exec(at.trim())
  if (!match) return true
  const target = Number(match[1]) * 60 + Number(match[2])
  const { minutes } = beijingClock(now)
  // 23:59 窗口持续到北京日结束（00:00 前），覆盖整点刷新的临界时刻。
  return minutes >= target
}

function msUntilClaimWindow(site, now = Date.now()) {
  const at = site?.checkin?.claimAtBeijing
  if (typeof at !== "string") return 30 * 60 * 1000
  const match = /^(\d{1,2}):(\d{2})$/.exec(at.trim())
  if (!match) return 30 * 60 * 1000
  const target = Number(match[1]) * 60 + Number(match[2])
  const { minutes } = beijingClock(now)
  if (minutes >= target) return 30 * 60 * 1000
  return Math.max(60_000, (target - minutes) * 60 * 1000)
}

// Apifuli 的兑换/签到状态：reward 是人民币余额，连续天数在 consecutive_days。
function redeemCheckinData(state) {
  const status = state?.data ?? {}
  const amount = Number(status.reward)
  const streak = Number(status.consecutive_days)
  return {
    status,
    enabled: status.enabled !== false,
    checkedIn: status.checked_in === true,
    amount: Number.isFinite(amount) ? amount : undefined,
    streak: Number.isFinite(streak) ? streak : undefined,
    until: typeof status.next_reset_at === "string" && status.next_reset_at
      ? status.next_reset_at
      : nextBeijingMidnight(),
  }
}

// 新版 Sub2API 的签到状态：checked_in_today / today_reward / current_streak。
function signinCheckinData(state) {
  const status = state?.data ?? {}
  const amount = Number(status.today_reward)
  const streak = Number(status.current_streak)
  return {
    status,
    enabled: status.enabled !== false,
    checkedIn: status.checked_in_today === true,
    amount: Number.isFinite(amount) ? amount : undefined,
    streak: Number.isFinite(streak) ? streak : undefined,
    until: nextBeijingMidnight(),
  }
}

// 星驰面板签到：claimed_today / amount / total_count。
function panelCheckinData(state) {
  const status = state?.data ?? {}
  const amount = Number(status.amount)
  return {
    status,
    enabled: status.enabled !== false,
    checkedIn: status.claimed_today === true,
    amount: Number.isFinite(amount) ? amount : undefined,
  }
}

// OpenMinds 每日领取状态：GET /claim/api/status 直接返回（无 {code,data} 包装时
// requestPanelUrl 把整段 JSON 当 data）；字段 claimed_today / available /
// claimed_amount 与领取页一致。可领判断只看 enabled 且未领取且 available>=0.01。
function claimCheckinData(state) {
  const status = state?.data ?? {}
  const available = Number(status.available)
  const claimedAmount = Number(status.claimed_amount)
  const amount = Number(status.target_usd)
  return {
    status,
    enabled: status.enabled !== false,
    checkedIn: status.claimed_today === true,
    canClaim: status.enabled !== false && status.claimed_today !== true &&
      Number.isFinite(available) && available >= 0.01,
    amount: Number.isFinite(available) && available >= 0.01
      ? available
      : Number.isFinite(claimedAmount) && status.claimed_today === true
        ? claimedAmount
        : Number.isFinite(amount) ? amount : undefined,
    until: nextBeijingMidnight(),
  }
}

// JarvisAI 福利签到状态：GET /perks/api/status 直接返回整段状态，签到在
// checkin 子对象里（done/amount/streak）。账号被停用（user.banned）时不当作
// 已启用活动，手工签到应提示不可用。
function perksCheckinData(state) {
  const root = state?.data ?? {}
  const status = root.checkin && typeof root.checkin === "object" ? root.checkin : root
  const amount = Number(status.amount)
  const streak = Number(status.streak)
  return {
    status,
    enabled: status.enabled !== false && root.user?.banned !== true,
    checkedIn: status.done === true,
    amount: Number.isFinite(amount) ? amount : undefined,
    streak: Number.isFinite(streak) ? streak : undefined,
    until: nextBeijingMidnight(),
  }
}

// 自定义签到状态：两站字段不完全相同，按实际返回取值，不写死金额或重置时间。
function customCheckinData(state) {
  const status = state?.data ?? {}
  const amount = Number(status.amount)
  const streak = Number(status.streak)
  return {
    status,
    enabled: status.enabled !== false,
    checkedIn: status.checked_in === true,
    canCheckin: status.can_checkin === true,
    amount: Number.isFinite(amount) ? amount : undefined,
    streak: Number.isFinite(streak) ? streak : undefined,
    until: typeof status.next_reset_at === "string" ? status.next_reset_at : "",
  }
}

// 面板的分页返回形状各版本不一样，这里把可能的容器都摊平。
function extractList(data, missing = []) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== "object") return missing
  for (const field of ["items", "list", "records", "rows", "data"]) {
    const value = data[field]
    if (Array.isArray(value)) return value
  }
  return missing
}

// 用 refresh_token 换一个新的面板会话。
async function refreshPanelSession(panelBase, refreshToken, ua, signal) {
  if (!refreshToken) return null
  try {
    const res = await panelRequest(panelBase, "/auth/refresh", {
      method: "POST",
      body: { refresh_token: refreshToken },
      ua,
      signal,
    })
    if (!res.ok) return null
    const data = res.data ?? {}
    if (!data.access_token) return null
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : 0,
    }
  } catch {
    return null
  }
}

// 找一个用户可用的分组。新建/修复 key 时必须带上 group_id，
// 否则网关会直接回 403："API Key is not assigned to any group and cannot be used"。
async function resolveGroupId(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/groups/available", { token, ua })
    if (!panelSucceeded(res)) return 0
    const active = extractList(res.data).find((group) => {
      const status = String(group?.status ?? "").toLowerCase()
      return status === "" || status === "active"
    })
    const id = Number(active?.id)
    return Number.isSafeInteger(id) && id > 0 ? id : 0
  } catch {
    return 0
  }
}

// ---- 分组（渠道）与倍率 ------------------------------------------------
//
// 面板按分组（渠道）划分模型：每个分组有自己的倍率（rate_multiplier）和自己的
// 模型清单，而一把 API key 只属于一个分组。所以「同时显示全部渠道」需要每个
// 分组各配一把 key，请求时按模型带走的分组标记选对应的那把。
//
// 模型 id 上带的分组标记形如 "gpt-6.1-sol-g4"，倍率只写在显示名里
// （"GPT-6.1 Sol · 1x"）。标记会经 apiId 传到 loader，loader 据此换 key
// 并把标记从请求体里去掉。
const GROUP_MARK = /-g(\d+)$/

function rateLabel(rate) {
  const n = Number(rate)
  if (!Number.isFinite(n)) return "1x"
  return String(n) + "x"
}

function isActiveKey(key) {
  const status = String(key?.status ?? "").toLowerCase()
  return status === "" || status === "active" || status === "enabled"
}

// 分组缓存按网关和面板隔离，写在宿主配置目录，避免触发插件热重载。
function createGroupStore(directory, baseUrl, panelBase) {
  const legacy = baseUrl === BASE_URL && panelBase === panelBaseFrom(BASE_URL)
  const suffix = createHash("sha256").update(`${baseUrl}\n${panelBase}`).digest("hex").slice(0, 24)
  const filename = legacy ? "xingchi-groups.json" : `xingchi-groups-${suffix}.json`
  const path = directory ? joinPath(directory, filename) : null
  let lastText = ""
  return {
    async read() {
      const oldPath = legacy ? joinPath(dirname(fileURLToPath(import.meta.url)), filename) : null
      for (const p of [path, oldPath]) {
        if (!p) continue
        try {
          const data = JSON.parse(await readFile(p, "utf8"))
          if (data && typeof data === "object") return data
        } catch {}
      }
      return null
    },
    async write(data) {
      if (!path) return
      try {
        const text = JSON.stringify(data)
        if (text === lastText) return
        await writeFile(path, text, "utf8")
        lastText = text
      } catch {
        // 缓存写入失败不影响列模型。
      }
    },
  }
}

// 面板给这个账号开放的分组
async function listGroups(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/groups/available", { token, ua })
    if (!panelSucceeded(res)) return []
    return extractList(res.data)
      .map((g) => ({
        id: Number(g?.id),
        name: typeof g?.name === "string" ? g.name : "",
        rate: Number(g?.rate_multiplier ?? 1) || 1,
        // balance_source=dedicated 的分组从「专属余额」里扣，没余额就列了也用不了
        source: typeof g?.balance_source === "string" ? g.balance_source : "normal",
        maxEffort: typeof g?.max_reasoning_effort === "string" ? g.max_reasoning_effort : "",
      }))
      .filter((g) => Number.isSafeInteger(g.id) && g.id > 0)
  } catch {
    return []
  }
}

// null 表示未能读完，不能当成空列表去创建 key。
async function listPanelKeys(panelBase, token, ua) {
  const keys = []
  const ids = new Set()
  const signal = AbortSignal.timeout(15000)
  let size = 100
  let total, pages
  try {
    for (let page = 1; ; page++) {
      const res = await panelRequest(panelBase, `/keys?page=${page}&page_size=${size}`, { token, ua, signal })
      if (!panelSucceeded(res)) return null
      const data = res.data
      const items = extractList(data, null)
      if (!items || items.some((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return true
        const group = item.group_id
        if (group === null) return false
        if (typeof group !== "number" && typeof group !== "string") return true
        const groupId = Number(group)
        return !Number.isSafeInteger(groupId) || groupId < 1
      })) return null
      if (page === 1) {
        if (data.page === undefined && data.page_size === undefined &&
            data.total === undefined && data.pages === undefined) {
          return items.length < size ? items : null
        }
        total = data.total
        size = data.page_size
        pages = data.pages
        if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(size) || size < 1 ||
            (pages !== Math.ceil(total / size) && !(total === 0 && pages === 1))) return null
      }
      if (data.page !== page || data.page_size !== size || data.total !== total || data.pages !== pages ||
          items.length !== Math.min(size, total - keys.length)) return null
      for (const item of items) {
        if (item.id != null) {
          if (ids.has(item.id)) return null
          ids.add(item.id)
        }
        keys.push(item)
      }
      if (page >= pages) return keys
    }
  } catch {
    return null
  }
}

// 只读取用户已经创建并分配到分组的 key。provision 参数保留是为了兼容
// 旧版内部调用，但无论传入什么值都不会创建或改绑 key。
async function collectGroupKeys(panelBase, token, ua, primaryKey, _provision = false) {
  const groups = await listGroups(panelBase, token, ua)
  const groupKeys = {}
  const keyGroups = Object.create(null)
  const keys = groups.length ? await listPanelKeys(panelBase, token, ua) : null
  for (const g of keys ? groups : []) {
    if (groupKeys[g.id]) continue
    const active = keys.filter((item) => Number(item.group_id) === g.id && isActiveKey(item))
    const existing = active.find((item) => item.key && item.key === primaryKey) ??
      active.find((item) => typeof item.key === "string" && item.key)
    const key = existing?.key
    if (key) {
      groupKeys[g.id] = key
      keyGroups[key] = g.id
    }
  }
  return { groups, groupKeys, keyGroups }
}

function ensureGroupKeys(panelBase, token, ua, primaryKey, provision = false) {
  return collectGroupKeys(panelBase, token, ua, primaryKey, provision)
}

// 某个 key 能用的模型
async function listModelsForKey(baseUrl, key, ua) {
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${key}`, "user-agent": ua },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return []
    const body = await res.json()
    return Array.isArray(body?.data) ? body.data : []
  } catch {
    return []
  }
}

// 面板账号的余额：普通余额与专属余额
async function readPanelBalances(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/user/profile", { token, ua })
    if (!res.ok) return null
    return {
      balance: Number(res.data?.balance),
      dedicated: Number(res.data?.dedicated_balance),
    }
  } catch {
    return null
  }
}

// 这个分组现在还有余额可用吗
function groupUsable(group, balances) {
  if (!balances) return true
  const pool = group.source === "dedicated" ? balances.dedicated : balances.balance
  return Number.isFinite(pool) ? pool > 0 : true
}

// 账号里记着的「每组一把 key」
function groupKeysOf(auth) {
  const value = auth?.metadata?.groupKeys
  return value && typeof value === "object" ? value : {}
}

// 把每组一把 key 记到账号里，loader 才知道请求该用哪把。
async function saveGroupKeys(input, auth, groupKeys, primary, modelGroups, providerId) {
  try {
    const metadata = { ...(auth?.metadata ?? {}), groupKeys, primaryGroup: primary, modelGroups }
    await input?.client?.auth?.set?.({
      path: { id: providerId },
      body: { ...auth, metadata },
    })
  } catch {
    // 存不进去也不影响这次列模型
  }
}

// 请求体里的模型名，带分组标记时一并给出
function modelInBody(text) {
  try {
    const body = JSON.parse(text)
    const model = typeof body?.model === "string" ? body.model : null
    if (!model) return null
    const m = GROUP_MARK.exec(model)
    if (!m) return null
    return { raw: model, group: m[1] }
  } catch {
    return null
  }
}

// 把模型名里的分组标记去掉
function stripModelMark(text, raw) {
  try {
    const body = JSON.parse(text)
    if (typeof body?.model === "string") body.model = raw.replace(GROUP_MARK, "")
    return JSON.stringify(body)
  } catch {
    return text
  }
}

// 只返回面板里已经存在且已绑定分组的 key。provision 参数保留兼容旧调用，
// 但永远不会创建、改绑或删除 key；新 key 必须由用户在面板手动创建。
async function resolvePanelApiKey(panelBase, token, ua, _provision = false) {
  const list = await listPanelKeys(panelBase, token, ua)
  if (!list) return ""
  const usable = list.find((item) =>
    isActiveKey(item) && Number(item.group_id) > 0 && typeof item.key === "string" && item.key,
  )
  return usable?.key ?? ""
}

// 用户粘贴的令牌可能是裸 token，也可能是浏览器里 copy 出来的 JSON 块。
function parseTokenInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return { accessToken: "", refreshToken: "" }
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text)
      return {
        accessToken: String(obj.access_token ?? obj.accessToken ?? obj.token ?? "").trim(),
        refreshToken: String(obj.refresh_token ?? obj.refreshToken ?? "").trim(),
      }
    } catch {
      // 不是 JSON，当作裸 token
    }
  }
  return { accessToken: text, refreshToken: "" }
}

// 把签到状态翻译成 magpie 的 checkin 结果。
// outcome: claimed / done / ineligible / inactive / captcha / failed
function classifyCheckin(status, amount) {
  if (!status || typeof status !== "object") {
    return { outcome: "failed", message: "签到状态返回异常" }
  }
  if (status.enabled === false) {
    return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
  }
  if (status.claimed_today === true) {
    const total = typeof status.total_count === "number" ? status.total_count : undefined
    return {
      outcome: "done",
      streak: total,
      message: `今天已签到${total ? `，累计 ${total} 次` : ""}`,
    }
  }
  return {
    outcome: "claimed",
    credit: typeof amount === "number" ? amount : undefined,
    streak: typeof status.total_count === "number" ? status.total_count : undefined,
    message: `签到成功，获得 ${typeof amount === "number" ? amount : 0} 额度`,
  }
}

function uaToken(ua) {
  if (!ua) return null
  const slash = ua.indexOf("/")
  if (slash <= 0) return null
  return ua.slice(0, slash).trim().toLowerCase()
}

// options.userAgent 可以是预设名（opencode / claude / cline / cursor / omp /
// pi / kilo / roo），也可以是完整的 UA 字符串（"claude-cli/2.1.327 (external, cli)"）。
function resolveUserAgent(option) {
  if (!option) return null
  const preset = UA_PRESETS[String(option).trim().toLowerCase()]
  if (preset) return preset
  return uaToken(option) ? String(option) : null
}

function pickUserAgent(current, override) {
  if (override && uaToken(override)) return override
  const token = uaToken(current)
  if (token && ALLOWED_UA_TOKENS.has(token)) return current
  return DEFAULT_UA
}

function requiresCodexClient(model) {
  const id = String(model ?? "").trim().replace(/^xingchi\//i, "").replace(GROUP_MARK, "").toLowerCase()
  return id.startsWith("gpt-") || id.startsWith("codex-")
}

function hasCurrentCodexUserAgent(userAgent) {
  const versionPattern = /^codex_cli_rs\/(\d+)\.(\d+)\.(\d+)/i
  const current = String(userAgent ?? "").match(versionPattern)
  const minimum = CODEX_UA.match(versionPattern)
  if (!current) return false
  for (let index = 1; index < current.length; index++) {
    const difference = Number(current[index]) - Number(minimum[index])
    if (difference !== 0) return difference > 0
  }
  return true
}

function requestUserAgent(model, current, override) {
  if (!requiresCodexClient(model)) return pickUserAgent(current, override)
  return hasCurrentCodexUserAgent(current) ? current : CODEX_UA
}

// 插件的 fetch 是宿主 RPC 转发，连接级失败会被折成一句 reqwest 措辞
// （error sending request → connection error → connection reset）回给脚本，
// error.code 不一定落在 recovery.mjs 的连接错误集合里，所以正文也认一遍。
// 这类失败发生在响应头之前，客户端一个字节都没收到，重发是安全的。
const TRANSPORT_FAILURE_MARKERS = [
  "connection reset",
  "connection closed",
  "connection error",
  "socket hang up",
  "broken pipe",
  "econnreset",
  "econnaborted",
  "sendrequest",
]

function transportFailure(error) {
  if (["AbortError", "TimeoutError"].includes(error?.name)) return undefined
  const known = recoveryTransportFailure(error)
  if (known) return known
  const text = `${error?.cause?.code ?? ""} ${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase()
  if (!TRANSPORT_FAILURE_MARKERS.some(marker => text.includes(marker))) return undefined
  return { code: "upstream_unavailable", message: text.trim().slice(0, 160) }
}

function itemText(item) {
  const content = item?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

// 把 Responses 请求体改写成网关能接受的形式。
function normalizeResponsesBody(text, {
  historyPacking = true, maxTurns, maxModelTurns, preserveMax = false, forceXhigh = false,
  aggressive = false, userInputOnly = false, repackQuantum,
} = {}) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return text
  }
  if (!body || typeof body !== "object") return text

  // 只有 Responses 形态（带 input 字段）才做下面这些改写；chat completions 原样放行。
  if (!("input" in body)) return text

  // 网关没有 store 链，previous_response_id 一律被拒。
  if ("previous_response_id" in body) delete body.previous_response_id
  body.store = false

  // GPT 推理档位：默认保留 max（ultra 归一成 max）；只有显式关闭 preserveMax
  // 或上游明确拒绝 max 后，才落到 xhigh。Claude 支持自己的 effort，不套用这条规则。
  if (!isClaudeModel(body.model) && body.reasoning && typeof body.reasoning === "object") {
    const effort = String(body.reasoning.effort ?? "").toLowerCase()
    let next = body.reasoning
    if (effort === "max" || effort === "ultra") {
      const target = forceXhigh || !preserveMax ? "xhigh" : "max"
      if (effort !== target) next = { ...next, effort: target }
    }
    // 明确要一次摘要（上游愿意转发时一定转发）
    if (next.summary === undefined) next = { ...next, summary: "auto" }
    body.reasoning = next
  }

  if (Array.isArray(body.input)) {
    const kept = []
    const systemParts = []
    for (const item of body.input) {
      const role = item && typeof item === "object" ? item.role : undefined
      if (role === "system" || role === "developer") {
        const t = itemText(item)
        if (t) systemParts.push(t)
        continue
      }
      kept.push(item)
    }
    if (systemParts.length) {
      if (kept.length) {
        body.input = kept
        body.instructions = [body.instructions, ...systemParts].filter(Boolean).join("\n\n")
      } else {
        // 网关要求 input 里至少有 user 内容；只有 system 时降级成一条 user 消息。
        body.input = [{ role: "user", content: [{ type: "input_text", text: systemParts.join("\n\n") }] }]
        delete body.instructions
      }
    }
  }

  if (historyPacking) {
    body.input = packResponsesHistory(body.input, maxTurns, maxModelTurns, repackQuantum)
  }
  return JSON.stringify(body)
}

// 上游明确拒绝 max 档位时（而不是静默忽略），才把这次请求降级到 xhigh。
function rejectsMaxEffort(message) {
  const text = String(message ?? "")
  if (!text) return false
  return /reasoning|effort|thinking|reason/i.test(text) &&
    /max|maximum|最高/i.test(text) &&
    /unsupported|not supported|invalid|unknown|unrecognized|unexpected|不支持|无效|未知/i.test(text)
}

function modelEntry(spec, id, toolCall = true) {
  const variants = {}
  for (const effort of spec.efforts) variants[effort] = {}
  return {
    id,
    name: spec.name,
    limit: { context: spec.context, output: spec.output },
    reasoning: true,
    tool_call: toolCall,
    modalities: { input: ["text"] },
    variants,
    ...(spec.serviceTiers ? { serviceTiers: spec.serviceTiers } : {}),
  }
}

// Magpie 从 config 重建模型时会漏掉 serviceTiers。保留原列表引用，供宿主识别回退。
function fallbackModels(models) {
  for (const [id, model] of Object.entries(models ?? {})) {
    const tiers = MODELS[id]?.serviceTiers
    if (tiers && model) model.serviceTiers ??= tiers
  }
  return models
}

// magpie 的 models 钩子读的是内部形状：推理能力在 capabilities 里，
// 发给厂商的模型名在 api.id 里。形状不对，magpie 会当成"这个模型不推理"。
function wireEntry(entry, { apiId, name, rate, baseUrl, reasoning = true } = {}) {
  const claude = isClaudeModel(entry.id)
  const out = {
    ...entry,
    id: apiId ?? entry.id,
    name: name ?? entry.name,
    api: { id: apiId ?? entry.id, url: baseUrl, npm: claude ? "@ai-sdk/anthropic" : "@ai-sdk/openai" },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: false,
      toolcall: entry.tool_call !== false,
      input: { text: true },
      output: { text: true },
    },
    variants: entry.variants ?? {},
  }
  if (typeof rate === "number") out.rate = rate
  return out
}

// 同时更新配置形状与宿主内部形状，避免工具能力互相矛盾。
function setToolSupport(entry, supported) {
  entry.tool_call = supported
  entry.capabilities.toolcall = supported
}

function recoveryFailureFromText(text) {
  const message = String(text ?? "").trim()
  if (!message) return undefined
  try {
    return recoveryFailure(JSON.parse(message), "error")
  } catch {
    return { message }
  }
}

// 探测一个模型能不能带工具调用。
//
// 网关按模型分上游账号池，池子会变：同一个模型今天能带工具、明天可能不能
// （换成了只支持 Chat Completions 的上游，就报
// "requires Responses for tool calls; this account only supports Chat Completions"）。
// 所以能力只能现测，不能写死在清单里。
//
// 用 tool_choice 强制调用来探测：只带 tools 而不强制，模型可以走纯文本回答，
// 网关的通道检查就不会触发（实测 tool_choice:none 在不支持工具的通道上也通过）。
//
// 返回 true / false；探测本身失败（限流、模型已不在池子里、网络问题）返回 null，
// 表示"这次没测出来"，调用方应保留原值而不是当成 false。
async function probeToolSupport(baseUrl, key, model, ua) {
  // 通用 Responses 探测无法测出 Claude Code 的工具能力。
  if (isClaudeModel(model)) return null
  try {
    const res = await fetch(`${baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": requestUserAgent(model, ua),
      },
      body: JSON.stringify({
        model,
        input: "probe",
        tools: [
          {
            type: "function",
            name: "probe_tool",
            description: "Tool support probe. Never call it.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
        tool_choice: { type: "function", name: "probe_tool" },
        max_output_tokens: 16,
      }),
      // 单个探测卡住不能拖垮整个模型列表
      signal: AbortSignal.timeout(20000),
    })
    const text = await res.text()
    if (res.redirected) return null
    let failure
    try {
      const payload = JSON.parse(text)
      failure = recoveryFailure(payload, res.ok ? undefined : "error")
      if (res.ok && !failure && payload?.status !== "failed") return true
    } catch {
      if (!res.ok) failure = { message: text }
    }
    return rejectsToolCalls(failure, res.status) ? false : null
  } catch {
    return null
  }
}

// null 只表示暂时没测出来，冷却期间不改模型能力。undefined 表示无缓存。
const PROBE_TTL_MS = 6 * 60 * 60 * 1000
const PROBE_MISS_TTL_MS = 30 * 60 * 1000
const PROBE_CACHE_FILE = "xingchi-tool-probes.json"
const probeCacheStores = new Map()

function validProbe(entry, now) {
  return (typeof entry?.value === "boolean" || entry?.value === null) &&
    Number.isSafeInteger(entry.at) && entry.at >= 0 && entry.at <= now &&
    now - entry.at < (entry.value === null ? PROBE_MISS_TTL_MS : PROBE_TTL_MS)
}

function cacheKey(baseUrl, key, model) {
  return createHash("sha256").update(JSON.stringify([baseUrl, key, model])).digest("hex")
}

async function probeCacheStore(directory) {
  const path = directory ? joinPath(directory, PROBE_CACHE_FILE) : null
  if (!probeCacheStores.has(path)) {
    const loading = (async () => {
      const store = { path, entries: {}, inFlight: new Map(), writing: Promise.resolve() }
      if (path) {
        try {
          const text = await readFile(path, "utf8")
          const data = text.length <= 1024 * 1024 ? JSON.parse(text) : null
          if (data?.version === 1 && data.entries && typeof data.entries === "object" && !Array.isArray(data.entries)) {
            const now = Date.now()
            for (const [scope, entry] of Object.entries(data.entries)) {
              if (/^[a-f0-9]{64}$/.test(scope) && validProbe(entry, now)) {
                store.entries[scope] = { at: entry.at, value: entry.value }
              }
            }
          }
        } catch {}
      }
      return store
    })()
    probeCacheStores.set(path, loading)
  }
  return probeCacheStores.get(path)
}

function resetProbeCache() {
  probeCacheStores.clear()
}

function cachedProbe(store, scope) {
  const hit = store.entries[scope]
  return validProbe(hit, Date.now()) ? hit.value : undefined
}

async function rememberProbe(store, scope, value) {
  const now = Date.now()
  store.entries[scope] = { at: now, value }
  for (const [id, entry] of Object.entries(store.entries)) {
    if (!validProbe(entry, now)) delete store.entries[id]
  }
  if (!store.path) return
  store.writing = store.writing.then(async () => {
    const temporary = `${store.path}.${process.pid}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(store.path), { recursive: true })
      await writeFile(temporary, JSON.stringify({ version: 1, entries: store.entries }), { mode: 0o600 })
      await rename(temporary, store.path)
    } catch {
      // A failed cache write must not change the current model result.
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  })
  await store.writing
}

async function toolSupportWithCache(store, baseUrl, key, model, ua, allowProbe) {
  const scope = cacheKey(baseUrl, key, model)
  const cached = cachedProbe(store, scope)
  if (cached !== undefined || !allowProbe) return cached
  if (store.inFlight.has(scope)) return store.inFlight.get(scope)
  const pending = (async () => {
    const value = await probeToolSupport(baseUrl, key, model, ua)
    // 探测在途时，普通请求可能已经收到明确的工具拒绝。
    if (cachedProbe(store, scope) === false) return false
    await rememberProbe(store, scope, value)
    return value
  })()
  store.inFlight.set(scope, pending)
  try { return await pending } finally {
    store.inFlight.delete(scope)
  }
}

// 一次最多 limit 个并发。
async function mapWithLimit(items, limit, fn) {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++]
      await fn(item)
    }
  })
  await Promise.all(workers)
}

// 换到新的面板会话后，把新令牌写回账号。写不进去也不影响本次签到。
async function persistPanelSession(input, auth, renewed, providerId) {
  try {
    const body =
      auth?.type === "oauth"
        ? {
            type: "oauth",
            access: apiKeyOf(auth),
            refresh: renewed.refreshToken,
            expires: renewed.expiresAt,
            panelToken: renewed.accessToken,
            accountId: emailOf(auth),
            metadata: {
              ...(auth?.metadata ?? {}),
              panelToken: renewed.accessToken,
              refreshToken: renewed.refreshToken,
            },
          }
        : {
            type: "api",
            key: apiKeyOf(auth),
            ...(auth?.accountId ? { accountId: auth.accountId } : {}),
            metadata: {
              ...(auth?.metadata ?? {}),
              accessToken: renewed.accessToken,
              refreshToken: renewed.refreshToken,
            },
          }
    await input?.client?.auth?.set?.({ path: { id: providerId }, body })
  } catch {
    // 忽略
  }
}

// 浏览器登录：起一个浏览器窗口，用户正常登录，插件用 CDP 取回面板令牌。
async function browserAuthorize({ panelBase, userAgent, loginSite, name, apiKey }) {
  const session = await openBrowserSession(`${loginSite}/login`, {
    targetPrefix: `${loginSite}/`,
  })
  return {
    url: "",
    instructions:
      `在刚打开的浏览器窗口里登录 ${name}（${new URL(loginSite).host}），登录完插件会自动接手。`,
    method: "auto",
    opened: true,
    callback: async () => {
      try {
        const found = await session.session(5 * 60 * 1000)
        if (!found?.accessToken) {
          return { type: "failed", error: "登录超时了，请重新发起登录" }
        }
        const ua = pickUserAgent(null, userAgent)
        const key = String(apiKey ?? "").trim()
        if (!key) {
          return {
            type: "failed",
            error: "缺少 API key。请先在面板手动创建并分配分组，再重新登录。",
          }
        }
        const { groupKeys, keyGroups } = await ensureGroupKeys(panelBase, found.accessToken, ua, key)
        return {
          type: "success",
          access: key,
          refresh: found.refreshToken,
          expires: found.expiresAt ?? 0,
          panelToken: found.accessToken,
          accountId: found.email,
          metadata: {
            email: found.email,
            panelToken: found.accessToken,
            refreshToken: found.refreshToken,
            groupKeys,
            primaryGroup: keyGroups[key] ?? 0,
          },
        }
      } catch (error) {
        return {
          type: "failed",
          error: String(error?.message ?? error).slice(0, 500),
        }
      } finally {
        await session.close()
      }
    },
  }
}

// 面板的账号级用量统计。ChatflowsAI 等站点的网关 /v1/usage 只给余额，
// usage.today 全为 0；面板的 dashboard/stats 才有真实消耗。
async function readPanelUsageStats(panelBase, auth, ua, signal = AbortSignal.timeout(3000)) {
  const token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) return null
  const read = (path) => panelRequest(panelBase, path, { token, ua, signal }).catch(() => null)
  let dashboard = true
  let res = await read("/usage/dashboard/stats")
  if (!res?.ok) {
    dashboard = false
    res = await read("/usage/stats?period=today")
  }
  if (!res?.ok) return null
  const data = res.data ?? {}
  const num = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  return {
    todayRequests: num(data.today_requests ?? data.total_requests),
    todayTokens: num(data.today_tokens ?? data.total_tokens),
    todayCost: num(data.today_actual_cost ?? data.today_cost ?? data.total_actual_cost ?? data.total_cost),
    totalCost: dashboard ? num(data.total_actual_cost ?? data.total_cost) : undefined,
  }
}

const autoCheckinDays = new Map()

// magpie 的每日签到是逐个供应商的开关（settings.json 的 pluginCheckins），
// 新加的站点默认不在里面。所有带签到的供应商都在额度刷新时顺带补签一次，
// 按北京日去重，失败 30 分钟后再试；签到失败不影响额度读取。
async function autoCheckinOnce(input, auth, panelBase, site, providerId, ua, panelSignal) {
  if (site.autoCheckin !== true || !site.checkin) return
  const mode = checkinMode(site)
  const key = apiKeyOf(auth)
  const token = String(panelTokenOf(auth) ?? "").trim()
  if (!key || !token) return
  const day = beijingClock().day
  const cacheKey = `${site.id}:${key}`
  const cached = autoCheckinDays.get(cacheKey)
  if (cached?.day === day && (cached.done || cached.nextAt > Date.now())) return
  if (cached?.day === day && cached.running) return cached.running
  // OpenMinds 每日领取只在 23:59 窗口自动执行；窗口外不调领取接口，
  // 下次额度刷新到窗口开启时再试（手动 auth.checkin 不受此限）。
  const run = (async () => {
    let done = false
    let nextAt = Date.now() + 30 * 60 * 1000
    try {
      if (mode === "claim" && !claimWindowOpen(site)) {
        nextAt = Date.now() + msUntilClaimWindow(site)
        return
      }
      const signal = panelSignal ?? AbortSignal.timeout(5000)
      const read = (value) => mode === "custom" || mode === "claim" || mode === "perks"
        ? panelApiRequest(panelBase, site.checkin.statusPath, { token: value, ua, signal })
        : panelRequest(panelBase, checkinStatusPath(site, mode), { token: value, ua, signal })
      const state = await read(token)
      // 401 交给 auth.refresh / readPanelUsageWindows 处理，避免两个
      // 并发任务拿同一个 refresh_token 各换一次、互相作废。
      // 404 表示站点没有签到接口，今天不用再试。
      if (!state.ok) {
        done = state.status === 404
        return
      }
      const summary = mode === "custom" ? customCheckinData(state)
        : mode === "claim" ? claimCheckinData(state)
        : mode === "perks" ? perksCheckinData(state)
        : mode === "signin" ? signinCheckinData(state)
          : mode === "redeem" ? redeemCheckinData(state)
            : panelCheckinData(state)
      if (!summary.enabled || summary.checkedIn) {
        done = true
        return
      }
      // 自定义签到页有「可签到时段」，不在时段内先不领，30 分钟后再看。
      if (mode === "custom" && !summary.canCheckin) return
      // OpenMinds 余额已满（available<0.01）时不要空领，30 分钟后再看。
      if (mode === "claim" && !summary.canClaim) return
      // 星驰的 checkin 预设只有样式，领取地址沿用面板默认路径。
      const claimPath = site.checkin.claimPath ?? "/user/checkin"
      const claim = mode === "custom" || mode === "claim" || mode === "perks"
        ? await panelApiRequest(panelBase, claimPath, { method: "POST", token, ua, signal })
        : await panelRequest(panelBase, claimPath, { method: "POST", token, ua, signal })
      done = panelSucceeded(claim) || claim.status === 409 || claim.code === 409 ||
        claim.reason === "CHECKIN_ALREADY_CLAIMED" ||
        claim.data?.already_checked_in === true ||
        /already|已签到|已领取/i.test(String(claim.message ?? claim.reason ?? ""))
    } catch {
      // 留给额度刷新下一次重试。
    } finally {
      autoCheckinDays.set(cacheKey, { day, done, nextAt, running: null })
    }
  })()
  autoCheckinDays.set(cacheKey, { day, done: false, nextAt: 0, running: run })
  return run
}

// 面板数据只用于账号卡片展示，不参与路由。
async function readPanelUsageWindows(input, auth, panelBase, ua, site, providerId, signal = AbortSignal.timeout(3000)) {
  const token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) return { windows: [], balance: undefined, auth }

  // 网关用量请求最多 15 秒；面板读取与续期共享同一 3 秒信号，给宿主的 20 秒上限留余量。
  const mode = checkinMode(site)
  const read = (path, token) => panelRequest(panelBase, path, { token, ua, signal }).catch(() => null)
  const readCheckin = (token) => mode === "custom" || mode === "claim" || mode === "perks"
    ? panelApiRequest(panelBase, site.checkin.statusPath, { token, ua, signal }).catch(() => null)
    : read(checkinStatusPath(site, mode), token)
  let [checkin, profile] = await Promise.all([
    readCheckin(token),
    read("/user/profile", token),
  ])
  let effectiveAuth = auth
  if (profile?.status === 401 && !signal.aborted) {
    const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), ua, signal)
    if (renewed) {
      await persistPanelSession(input, auth, renewed, providerId)
      effectiveAuth = {
        ...auth,
        panelToken: renewed.accessToken,
        refresh: renewed.refreshToken,
        metadata: { ...auth?.metadata, panelToken: renewed.accessToken, refreshToken: renewed.refreshToken },
      }
      const [nextCheckin, nextProfile] = await Promise.all([
        checkin?.ok ? checkin : readCheckin(renewed.accessToken),
        read("/user/profile", renewed.accessToken),
      ])
      checkin = nextCheckin
      profile = nextProfile
    }
  }

  const windows = []
  if (checkin?.ok) {
    if (mode === "custom") {
      const summary = customCheckinData(checkin)
      if (summary.enabled) {
        windows.push({
          name: "每日签到",
          display: summary.checkedIn
            ? `今日已签到${summary.streak !== undefined ? ` · 连续 ${summary.streak} 天` : ""}`
            : summary.canCheckin
              ? `今日可签到${summary.amount !== undefined ? ` · 奖励 ${summary.amount} 额度` : ""}`
              : "今日暂不可签到",
          ...(summary.until ? { resetsAt: summary.until } : {}),
          aside: true,
        })
      }
    } else if (mode === "claim") {
      const summary = claimCheckinData(checkin)
      if (summary.enabled) {
        windows.push({
          name: "每日签到",
          display: summary.checkedIn
            ? `今日已领取 · $${summary.amount !== undefined ? summary.amount : 0}`
            : summary.canClaim
              ? `今日可领取 · $${summary.amount !== undefined ? summary.amount : 0}（23:59 自动领）`
              : "余额已满，暂不可领取",
          resetsAt: summary.until,
          aside: true,
        })
      }
    } else if (mode === "perks") {
      const summary = perksCheckinData(checkin)
      if (summary.enabled) {
        windows.push({
          name: "每日签到",
          display: summary.checkedIn
            ? `今日已签到${summary.streak !== undefined ? ` · 连续 ${summary.streak} 天` : ""}`
            : `今日可签到${summary.amount !== undefined ? ` · 奖励 $${summary.amount} 额度` : ""}`,
          resetsAt: summary.until,
          aside: true,
        })
      }
    } else if (mode === "redeem" || mode === "signin") {
      const summary = mode === "signin" ? signinCheckinData(checkin) : redeemCheckinData(checkin)
      if (summary.enabled) {
        windows.push({
          name: "每日签到",
          display: summary.checkedIn
            ? `今日已签到${summary.streak !== undefined ? ` · 连续 ${summary.streak} 天` : ""}`
            : `今日可签到${summary.amount !== undefined ? ` · 奖励 ¥${summary.amount}` : ""}`,
          resetsAt: summary.until,
          aside: true,
        })
      }
    } else {
      const status = checkin.data ?? {}
      if (status.enabled !== false) {
        const total = typeof status.total_count === "number" ? status.total_count : 0
        const amount = typeof status.amount === "number" ? status.amount : 0
        const next = typeof status.next_claim_at === "string" ? status.next_claim_at : ""
        windows.push({
          name: "每日签到",
          display: status.claimed_today === true
            ? `今日已签到 · 累计 ${total} 次`
            : `今日可签到 · 奖励 ${amount} 额度`,
          ...(next ? { resetsAt: next } : {}),
          aside: true,
        })
      }
    }
  }
  const dedicated = profile?.ok ? Number(profile.data?.dedicated_balance) : NaN
  if (Number.isFinite(dedicated)) {
    windows.push({ name: "专属额度", display: `${dedicated.toFixed(2)} 额度`, aside: true })
  }
  const balance = profile?.ok ? Number(profile.data?.balance) : NaN
  return { windows, balance: Number.isFinite(balance) ? balance : undefined, auth: effectiveAuth }
}

// 三种登录方式下凭据存放的位置不一样，这里统一读出来：
//   - api 型（粘贴 API key）：key = 网关 key，metadata.accessToken = 面板令牌
//   - oauth 型（浏览器登录）：access = 网关 key，panelToken = 面板令牌
//   - api 型（粘贴面板令牌）：key = 网关 key，metadata.accessToken = 面板令牌
function apiKeyOf(auth) {
  return auth?.key ?? auth?.access ?? auth?.metadata?.apiKey ?? ""
}

function panelTokenOf(auth) {
  return auth?.panelToken ?? auth?.metadata?.panelToken ?? auth?.metadata?.accessToken ?? ""
}

function refreshTokenOf(auth) {
  return auth?.refresh ?? auth?.metadata?.refreshToken ?? ""
}

function emailOf(auth) {
  return auth?.accountId ?? auth?.metadata?.email ?? undefined
}

const xingchiLottery = createXingchiLottery({
  apiKeyOf,
  emailOf,
  panelRequest,
  panelSucceeded,
  panelTokenOf,
  persistPanelSession,
  refreshPanelSession,
  refreshTokenOf,
})

export const _internal = {
  normalizeResponsesBody,
  pickUserAgent,
  requestUserAgent,
  requiresCodexClient,
  resolveUserAgent,
  uaToken,
  probeToolSupport,
  resetProbeCache,
  beijingClock,
  claimWindowOpen,
  msUntilClaimWindow,
  mapWithLimit,
  classifyCheckin,
  extractList,
  parseTokenInput,
  apiKeyOf,
  panelTokenOf,
  refreshTokenOf,
  emailOf,
  tickLottery: xingchiLottery.tick,
  resetLotteryGateCache: xingchiLottery.reset,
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
  ALLOWED_UA_TOKENS,
  UA_PRESETS,
  DEFAULT_UA,
  CODEX_UA,
  hasCurrentCodexUserAgent,
}

// 只缓冲 Responses 的 SSE。Chat Completions 用 [DONE] 结束，现有扫描器
// 不把它当终止事件，整段等待会误判成中断。
function isResponsesStreamRequest(input, fetched) {
  if (!fetched.ok || !fetched.headers.get("content-type")?.includes("text/event-stream")) return false
  return /\/responses(?:[?#]|$)/.test(String(input?.url ?? input))
}

// 把 200 流里的上游错误映射成 magpie 能识别的状态：429 会歇账号，
// 5xx 会换下一个成员，400 是请求本身的问题，不换供应商。
function streamFailureStatus(message) {
  const text = String(message ?? "")
  if (/rate limit|too many requests|限流|请求过于频繁/i.test(text)) return 429
  if (/context|too long|prompt is too long|exceeds|max.*token|token.*limit/i.test(text)) return 400
  return 502
}

// Sub2API 网关的账号并发等待队列满（gateway_queue_full）：返回 429
// "Too many pending requests, please retry later"。这不是额度或限流，只是
// 上一批长请求还在排队/占用编号池；瞬时重试几次通常就能抢到槽位，不应直接
// 交给 Magpie 把账号冷却 60 秒并放弃本轮。仅在尚未输出任何内容时重试。
function isGatewayQueueFullPause(text) {
  const value = String(text ?? "")
  return /Too many pending requests|gateway_queue_full/i.test(value)
}

// 短暂等待后重试同一请求：让网关等待队列里的长请求先释放槽位。
// 只用于尚未输出任何内容的 429 队列满，最多三次（合计约 9.5 秒）。
const QUEUE_FULL_RETRY_DELAYS = [1500, 3000, 5000]

function upstreamFailureResponse(status, message) {
  return Response.json({
    error: {
      type: "upstream_error",
      code: "upstream_stream_failed",
      message: String(message || "上游在回复完成前中断").slice(0, 1000),
    },
  }, { status })
}

// 限轮数供应商在长会话上先在上游请求之前拦下，返回 502 零输出：
// magpie 路由组会把它当成「这个成员失败了」直接换下一个（不限轮数）成员，
// 不会再把同样的长历史发给限轮数上游去触发 session_turn_limit_exceeded。
// 直接调单个限轮数供应商时，这条 502 会由上层显示为失败，用户可 /new 新开会话。
function turnLimitRoutedAwayResponse(siteName, detail) {
  return Response.json({
    error: {
      type: "upstream_error",
      code: "turn_limit_routed_away",
      message: `${siteName} 会话已达到模型回复轮数上限，为避免长会话报错已跳过本次请求${detail ? `（${detail}）` : ""}，请改用不限轮数的供应商或 /new 新开会话。`,
    },
  }, { status: 502 })
}

// 上游已完整读完，再原样交给 magpie。去掉 content-length/encoding：
// fetch 已解压，继续保留会按压缩字节去解一份明文。
function bufferedReplyResponse(fetched, buffered) {
  const headers = new Headers(fetched.headers)
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name)
  const response = new Response(buffered.body, {
    status: fetched.status,
    statusText: fetched.statusText,
    headers,
  })
  for (const name of ["url", "redirected", "type"]) {
    Object.defineProperty(response, name, { value: fetched[name] })
  }
  return response
}

const userTurnWindows = new Map()

function userInputFingerprint(item) {
  return createHash("sha256").update(JSON.stringify(item)).digest("hex")
}

function userTurnSessionKey(headers, url, input) {
  const session = headers.get("x-magpie-session") || headers.get("x-magpie-conversation") || ""
  if (session) return session
  const first = input.find(isPersonalUserInput)
  return createHash("sha256")
    .update(`${url}|${first ? userInputFingerprint(first) : ""}`).digest("hex")
}

// 每个会话只在新的一条“用户亲自输入”出现时记一次；工具续发沿用上一条
// 输入，不会重复计数。滚动窗口按请求到达时间近似用户实际输入时间。
function checkUserTurnWindow(sessionKey, input, rule, now = Date.now()) {
  const last = [...input].reverse().find(isPersonalUserInput)
  if (!last) return { allowed: true, count: 0 }
  const fingerprint = userInputFingerprint(last)
  let state = userTurnWindows.get(sessionKey)
  if (!state) {
    state = { stamps: [], last: "" }
    userTurnWindows.set(sessionKey, state)
  }
  state.stamps = state.stamps.filter(stamp => now - stamp < rule.windowMs)
  if (state.last === fingerprint) return { allowed: true, count: state.stamps.length }
  if (state.stamps.length >= rule.max) {
    return {
      allowed: false,
      count: state.stamps.length,
      retryAfter: Math.max(0, state.stamps[0] + rule.windowMs - now),
    }
  }
  state.stamps.push(now)
  state.last = fingerprint
  return { allowed: true, count: state.stamps.length }
}

function chatflowsTurnLimitMessage(rule, retryAfter) {
  const minutes = Math.max(1, Math.ceil((retryAfter || rule.windowMs) / 60000))
  return `ChatflowsAI 每个会话在 1 小时内最多 ${rule.max} 次用户输入，当前窗口已满。` +
    `请换一个窗口，或使用 /new /clear 开始新会话；约 ${minutes} 分钟后本窗口会释放一次额度。`
}

function sessionTurnLimitResponse(message) {
  return Response.json({
    error: { code: "session_turn_limit_exceeded", message },
  }, { status: 400 })
}

// 上游明确说“1 小时 / 100 次”时不要再做历史重排重试：这是滚动速率限制，
// 不是历史长度限制，重排不会让它提前解除。
function isHourlyUserLimit(message, rule) {
  const text = String(message ?? "")
  if (!rule || rule.unit !== "user" || !rule.max) return false
  return /(?:1\s*小时|一小时|60\s*分钟|hour|hourly)/i.test(text) &&
    new RegExp(`(?:^|\\D)${rule.max}(?:\\D|$)`).test(text) &&
    /(?:用户|user|输入|input|轮|turn)/i.test(text)
}

function createSitePlugin(input, options, site, turnLimits, providerId = site.id) {
  const magpieDir = String(input?.directory ?? input?.worktree ?? "").trim()
  const baseUrl = String(options?.baseUrl ?? site.baseUrl).replace(/\/+$/, "")
  const panelBase = String(options?.panelBaseUrl ?? panelBaseFrom(baseUrl)).replace(/\/+$/, "")
  const loginSite = options?.panelBaseUrl ? panelBase : site.panelSite
  // Responses 可选预设 UA；Claude 请求沿用真实客户端发送的 UA。
  const userAgent = resolveUserAgent(options?.userAgent)
  // Apifuli 只适配签到与常规供应商能力，不做轮次学习与历史封装。
  const conversationLimits = site.conversationLimits !== false
  const historyPacking = conversationLimits && options?.historyPacking !== false
  // 默认保留 GPT 的 max；只有显式关闭或上游明确拒绝时才降级 xhigh。
  const preserveMax = options?.preserveMax !== false
  // ChatflowsAI 的 200 中断只有在本插件零输出时才允许 magpie 换成员。
  // 星驰只缓冲 max 推理档：这一档的长回复最容易在正文之后被上游中断。
  const bufferStreams = options?.bufferChatflowsStream === false ? false : site.bufferStreams
  // ChatflowsAI 只按用户亲自输入计数；其他站点继续用原有的自适应模型轮数。
  const userTurnLimit = site.turnLimit?.unit === "user" ? site.turnLimit : undefined
  const modelTurnLimits = site.turnLimit?.modelActions !== false
  // 站点已知的模型轮数上限：打包时用它兜底，并留 5 轮余量。
  // 可用 presetTurnLimits=false 关掉，只依赖上游反馈动态学习。
  const presetTurnLimits = options?.presetTurnLimits !== false
  const presetModelTurns = presetTurnLimits && site.turnLimit?.unit === "model" && isTurnLimit(site.turnLimit.max)
    ? site.turnLimit.max : undefined
  // 路由区分：conversationLimits 关闭的站点是不限轮数成员，长会话可直接进；
  // 限轮数成员在长会话上先拦截成零输出 502，让路由组换到不限成员，
  // 不再把长历史发给限轮数上游触发 session_turn_limit_exceeded。
  // 关闭对话限制的站点（conversationLimits:false）不受此拦截影响。
  const turnLimitedSite = conversationLimits
  const routeAwayLongSessions = options?.routeAwayLongSessions !== false
  // 归档边界按 repackQuantum 对齐（默认 15，实际上限为预算的 1/4）。
  const repackQuantum = Number.isSafeInteger(options?.repackQuantum) && options.repackQuantum > 0
    ? Math.min(options.repackQuantum, 60)
    : undefined
  // 上游故障恢复（可选，默认关闭）；loop 死循环默认立即重发，不占用恢复预算。
  const upstreamRecovery = options?.upstreamRecovery === true
  // 工具能力探测只对账号池会变的星驰默认开启；其他站点直接按支持工具处理，
  // 避免刷新模型清单时向站点发出一批测试请求。可用 toolProbe 强制开关；
  // 新选项名 probeToolCapabilities 与旧名等价（显式 true 开、false 关）。
  const toolProbeEnabled = options?.toolProbe === true || options?.probeToolCapabilities === true
    ? true
    : options?.toolProbe === false || options?.probeToolCapabilities === false
      ? false
      : site.toolProbe === true
  async function applyToolSupport(models, ua) {
    const store = await probeCacheStore(magpieDir)
    await mapWithLimit(models, 4, async ({ entry, key, group }) => {
      if (isClaudeModel(entry.id)) return
      const allowProbe = toolProbeEnabled && (!group || group.source !== "dedicated" && Number(group.rate) <= 1)
      const supported = await toolSupportWithCache(store, baseUrl, key, entry.id, ua, allowProbe)
      if (typeof supported !== "boolean") return
      setToolSupport(entry, supported)
      if (!supported) entry.tag = "曾拒绝工具调用"
    })
  }
  const groupStore = createGroupStore(magpieDir, baseUrl, panelBase)
  let groupCache = null
  const groupRoutes = new Map()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[site.id] ??= {
        name: site.name,
        npm: "@ai-sdk/openai", // OpenAI Responses
        api: baseUrl,
        models: Object.fromEntries(Object.entries(MODELS).map(([id, spec]) => [id, modelEntry(spec, id)])),
      }
    },

    auth: {
      provider: site.id,
      methods: [
        {
          // 点一下就能登录：起一个浏览器窗口让用户正常登录，
          // 插件用 CDP 把面板的会话令牌取回来。
          type: "oauth",
          label: `${site.name} 浏览器登录${site.checkin ? "（可自动签到）" : ""}`,
          prompts: [{
            type: "password",
            key: "apiKey",
            message: `${site.name} API key（请先在面板手动创建并分配分组）`,
            placeholder: "sk-…",
          }],
          authorize: async (inputs) => {
            const apiKey = String(inputs?.apiKey ?? "").trim()
            if (!apiKey) return { type: "failed", error: "缺少 API key。请先在面板手动创建并分配分组。" }
            const login = await browserAuthorize({ panelBase, userAgent, loginSite, name: site.name, apiKey })
            return { ...login, callback: async () => siteAccount(await login.callback(), site) }
          },
        },
        {
          type: "api",
          label: `${site.name} API key`,
          placeholder: "sk-…",
          ...(site.id === "xingchi" ? {} : {
            prompts: [{ type: "password", key: "apiKey", message: `${site.name} API key`, placeholder: "sk-…" }],
            async authorize(inputs) {
              const key = String(inputs?.apiKey ?? "").trim()
              if (!key) return { type: "failed", error: "缺少 API key" }
              return siteAccount({ type: "success", key }, site)
            },
          }),
        },
        {
          // 网页令牌方式：签到需要面板的 JWT，API key 干不了这事。
          // 面板登录被 Turnstile 守着，只能让用户从浏览器里复制令牌。
          type: "api",
          label: site.id === "xingchi"
            ? "Xingchi 网页令牌（服务器/Docker 可用，无需浏览器，可自动签到）"
            : `${site.name} 网页令牌${site.checkin ? "（可自动签到）" : ""}`,
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message: "网页 access_token",
              placeholder: "localStorage 的 auth_token",
            },
            {
              type: "password",
              key: "refreshToken",
              message: "refresh_token（可选，用于自动续期）",
              placeholder: "localStorage 的 refresh_token",
            },
            {
              type: "password",
              key: "apiKey",
              message: "API key（请先在面板手动创建并分配分组）",
              placeholder: "sk-…",
            },
          ],
          async authorize(inputs) {
            const parsed = parseTokenInput(inputs?.accessToken)
            const accessToken = parsed.accessToken
            const refreshToken = parsed.refreshToken || String(inputs?.refreshToken ?? "").trim()
            const explicitKey = String(inputs?.apiKey ?? "").trim()
            const ua = pickUserAgent(null, userAgent)

            if (!accessToken) {
              return { type: "failed", error: "缺少 access_token" }
            }

            // 先验一下令牌，顺便拿到账号邮箱。
            let email
            try {
              const me = await panelRequest(panelBase, "/auth/me", { token: accessToken, ua })
              if (!me.ok) {
                return {
                  type: "failed",
                  error: `网页令牌无效：${me.message ?? `HTTP ${me.status}`}`,
                }
              }
              email = me.data?.email ?? undefined
            } catch (err) {
              return { type: "failed", error: `无法访问面板：${String(err?.message ?? err)}` }
            }

            if (!explicitKey) {
              return {
                type: "failed",
                error: "缺少 API key。请先在面板手动创建并分配分组，再重试网页令牌登录。",
              }
            }
            const key = explicitKey

            // 每个分组（渠道）各一把 key，这样模型清单能同时列出全部渠道。
            let groupKeys = {}
            let primaryGroup = 0
            try {
              const { groups, groupKeys: gk, keyGroups } = await ensureGroupKeys(
                panelBase,
                accessToken,
                ua,
                key,
              )
              groupKeys = gk
              primaryGroup = keyGroups[key] ?? 0
              groupCache = {
                groups: Object.fromEntries(
                  groups.map((g) => [String(g.id), { name: g.name, rate: g.rate, source: g.source }]),
                ),
                models: {},
                primary: primaryGroup,
              }
              await groupStore.write(groupCache)
            } catch {
              // 拿不到分组就不分组
            }

            return siteAccount({
              type: "success",
              key,
              accountId: email,
              metadata: {
                email,
                accessToken,
                refreshToken,
                groupKeys,
                primaryGroup,
              },
            }, site)
          },
        },
      ],
      // 网关额度。
      //
      // 网关有两种形态，都认：
      //   新：{ balance, remaining, unit, mode, planName, daily_usage, usage }
      //   旧：{ quota: { limit, used, remaining, unit }, usage }
      //
      // 钱包制（mode=unrestricted）没有额度上限，所以「额度」窗口只在网关
      // 真的报了上限时才有；平时给的是「余额」（预付钱包的读数）。
      //
      // 顶层 balance 是关键：magpie 把它记进 balance-history.json，账号卡片
      // 据此画「余额走势」曲线和「每天用掉多少」。
      async usage(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        if (!key) return { error: "没有登录", windows: [] }
        const ua = pickUserAgent(null, userAgent)
        try {
          // 面板统计、面板余额/签到、网关余额同时读。网关慢或超时也不能
          // 把整个 usage 拖过 magpie 的 20 秒上限：面板有数据就照常显示。
          // 网关与面板并行读：网关信号最先创建，面板三秒信号随后紧跟创建，
          // 两者都是相对起点计时，面板窗口不会被生产者初始化顺序悄悄吃掉。
          const gatewaySignal = AbortSignal.timeout(15000)
          const panelSignal = AbortSignal.timeout(3000)
          const panelStatsPromise = readPanelUsageStats(panelBase, auth, ua, panelSignal)
          const panelPromise = readPanelUsageWindows(input, auth, panelBase, ua, site, providerId, panelSignal)
            .catch(() => ({ windows: [], balance: undefined, auth }))
          void autoCheckinOnce(input, auth, panelBase, site, providerId, ua, panelSignal)
          let u = {}
          let gatewayError = ""
          try {
            const res = await fetch(`${baseUrl}/usage`, {
              headers: { authorization: `Bearer ${key}`, "user-agent": ua },
              signal: gatewaySignal,
            })
            if (res.ok) {
              try { u = await res.json() } catch { gatewayError = `${site.name} returned invalid usage JSON` }
            } else {
              gatewayError = `${site.name} answered ${res.status}`
            }
          } catch (err) {
            gatewayError = String(err?.message ?? err)
          }
          const totalUsage = u?.usage?.total ?? {}
          const days = Array.isArray(u?.daily_usage) ? u.daily_usage : []
          let lotterySpent = Number(totalUsage.actual_cost ?? totalUsage.cost)
          if (!Number.isFinite(lotterySpent) || lotterySpent === 0) {
            lotterySpent = days.reduce((sum, day) => sum + Number(day?.actual_cost ?? day?.cost ?? 0) || 0, 0)
          }
          const lotteryPromise = site.id === "xingchi"
            ? panelPromise.then(panel => xingchiLottery.tick(
              input, panel.auth ?? auth, panelBase, ua, lotterySpent, panelSignal,
            )).catch(() => null)
            : Promise.resolve(null)
          const [panelStats, panel, lottery] = await Promise.all([panelStatsPromise, panelPromise, lotteryPromise])
          const windows = []

          const quota = u?.quota ?? {}
          const unit =
            typeof u?.unit === "string"
              ? u.unit
              : typeof quota.unit === "string"
                ? quota.unit
                : "USD"
          let balance = Number(u?.balance ?? quota.remaining)
          if (!Number.isFinite(balance)) balance = panel.balance
          let remaining = Number(u?.remaining ?? quota.remaining)
          if (!Number.isFinite(remaining)) remaining = panel.balance
          const limit = Number(quota.limit)
          const used = Number(quota.used)

          const today = u?.usage?.today ?? {}
          let requests = Number(today.requests)
          let tokens = Number(today.total_tokens)

          // 各天的花费。网关的 usage.total 是它们的和；拿不到就按天累加。
          const sumDays = () =>
            days.reduce((a, d) => a + Number(d?.actual_cost ?? d?.cost ?? 0) || 0, 0)
          let spent = Number(totalUsage.actual_cost ?? totalUsage.cost)
          if (!Number.isFinite(spent) || spent === 0) spent = panelStats?.totalCost ?? sumDays()
          let todayCost = Number(today.actual_cost ?? today.cost)
          if (!Number.isFinite(todayCost) || todayCost === 0) {
            todayCost = panelStats?.todayCost ?? todayCost
          }
          if (!Number.isFinite(requests) || requests === 0) requests = panelStats?.todayRequests
          if (!Number.isFinite(tokens) || tokens === 0) tokens = panelStats?.todayTokens
          // ChatflowsAI 的面板读数是账号级 actual cost，比可能停用的网关读数可靠。
          if (site.panelUsageAuthoritative && panelStats) {
            if (Number.isFinite(panelStats.totalCost)) spent = panelStats.totalCost
            if (Number.isFinite(panelStats.todayCost)) todayCost = panelStats.todayCost
            if (Number.isFinite(panelStats.todayRequests)) requests = panelStats.todayRequests
            if (Number.isFinite(panelStats.todayTokens)) tokens = panelStats.todayTokens
          }

          // 1) 额度：已用 / 总量 + 进度条
          //
          //    网关报了上限就用它的（限额的 key）。钱包制没有上限，就用
          //    「累计消费 / 累计获得」——累计获得 = 现在的余额 + 累计消费。
          //    这样窗口的「剩余」正好等于钱包余额，magpie 画出的那条曲线
          //    就是余额走势。
          if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used)) {
            const pct = (used / limit) * 100
            windows.push({
              name: "额度",
              used: pct,
              amount: used,
              limit,
              unit,
              display: `${used.toFixed(2)} / ${limit.toFixed(2)} ${unit} · 剩余 ${(100 - pct).toFixed(1)}%`,
            })
          } else if (site.id === "xingchi" && Number.isFinite(spent) && Number.isFinite(balance) && spent + balance > 0) {
            // 星驰钱包制：额度 = 已用 /（余额+已用），与上游一致；其余站点仍只报累计消费。
            const granted = balance + spent
            const pct = (spent / granted) * 100
            windows.push({
              name: "额度",
              used: pct,
              amount: spent,
              limit: granted,
              unit,
              display: `${spent.toFixed(2)} / ${granted.toFixed(2)} ${unit} · 剩余 ${(100 - pct).toFixed(1)}%`,
            })
          } else if (Number.isFinite(spent) && spent > 0) {
            // 钱包制没有真实额度上限；不造一个假配额，只报累计消费，余额由顶层 balance 显示。
            windows.push({
              name: "累计消费",
              display: `${spent.toFixed(2)} ${unit}`,
              aside: true,
            })
          } else if (Number.isFinite(balance)) {
            windows.push({ name: "余额", display: `${balance.toFixed(2)} ${unit}`, aside: true })
          }

          // 3) 今日消费
          if (Number.isFinite(todayCost) && todayCost > 0) {
            const bits = [`${todayCost.toFixed(2)} ${unit}`]
            if (Number.isFinite(requests) && requests > 0) bits.push(`${requests} 次请求`)
            if (Number.isFinite(tokens) && tokens > 0) bits.push(`${tokens} tokens`)
            windows.push({ name: "今日消费", display: bits.join(" · "), aside: true })
          }

          windows.push(...panel.windows)
          if (lottery) windows.push(lottery)

          if (gatewayError && windows.length === 0) {
            return { error: gatewayError, windows: [] }
          }
          const out = { plan: u?.planName ?? u?.mode ?? (gatewayError ? "钱包余额" : null), windows }

          // 顶层余额：magpie 记历史，账号卡片据此画走势图
          const shown = Number.isFinite(balance) ? balance : remaining
          if (Number.isFinite(shown)) out.balance = `${shown.toFixed(2)} ${unit}`
          return out
        } catch (err) {
          return { error: String(err?.message ?? err), windows: [] }
        }
      },
      // 每日签到：星驰走面板的 /user/checkin，另外两个站点走自定义签到页的
      // /api/checkin 系列；OpenMinds 走每日领取页 /claim/api；JarvisAI 走福利页
      // /perks/api；都用网页会话令牌鉴权。
      async checkin(getAuth) {
        const auth = await getAuth()
        if (!apiKeyOf(auth)) return { outcome: "failed", message: "账号未登录" }

        const ua = pickUserAgent(null, userAgent)
        const mode = checkinMode(site)
        const statusPath = checkinStatusPath(site, mode)
        const readState = (token) => mode === "custom" || mode === "claim" || mode === "perks"
          ? panelApiRequest(panelBase, statusPath, { token, ua })
          : panelRequest(panelBase, statusPath, { token, ua })
        let token = String(panelTokenOf(auth) ?? "").trim()
        if (!token) {
          return {
            outcome: "ineligible",
            message:
              `该账号没有网页会话令牌，无法自动签到。请用「${site.name} 浏览器登录」或「网页令牌」方式登录。`,
          }
        }
        const finishXingchiCheckin = async result => {
          if (site.id !== "xingchi" || !["claimed", "done"].includes(result.outcome)) return result
          const lottery = await xingchiLottery.drain(panelBase, token, ua).catch(() => null)
          if (lottery?.message) result.message = `${result.message} · ${lottery.message}`
          return result
        }

        let state
        try {
          state = await readState(token)
        } catch (err) {
          return { outcome: "failed", message: `无法访问面板：${String(err?.message ?? err)}` }
        }

        // 会话过期：拿 refresh_token 换一张新的，再试一次。
        if (state.status === 401) {
          const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), ua)
          if (!renewed) {
            return {
              outcome: "failed",
              message: `${site.name} 网页会话已过期，请运行 magpie plugin login xingchi 并选择该站点重新登录`,
            }
          }
          token = renewed.accessToken
          await persistPanelSession(input, auth, renewed, providerId)
          try {
            state = await readState(token)
          } catch (err) {
            return { outcome: "failed", message: `无法访问面板：${String(err?.message ?? err)}` }
          }
        }

        if (!state.ok) {
          // 站点没有部署签到接口时是 404，属于未开放，不是失败。
          if (state.status === 404) {
            return { outcome: "inactive", message: `${site.name} 当前没有提供每日签到` }
          }
          return {
            outcome: "failed",
            message: `读取签到状态失败：${state.message ?? `HTTP ${state.status}`}`,
          }
        }

        if (mode === "custom") {
          if (!panelSucceeded(state)) {
            return {
              outcome: "failed",
              message: `读取签到状态失败：${state.message ?? `HTTP ${state.status}`}`,
            }
          }
          const summary = customCheckinData(state)
          if (summary.enabled === false) {
            return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
          }
          if (summary.checkedIn) {
            return {
              outcome: "done",
              streak: summary.streak,
              ...(summary.until ? { until: summary.until } : {}),
              message: `今天已签到${summary.streak !== undefined ? `，连续 ${summary.streak} 天` : ""}`,
            }
          }
          if (!summary.canCheckin) {
            return { outcome: "inactive", message: "当前不在可签到时段" }
          }

          let claim
          try {
            claim = await panelApiRequest(panelBase, site.checkin.claimPath, { method: "POST", token, ua })
          } catch (err) {
            return { outcome: "failed", message: `签到失败：${String(err?.message ?? err)}` }
          }
          if (panelSucceeded(claim)) {
            const credit = Number(claim.data?.amount ?? summary.amount)
            const streak = Number(claim.data?.streak ?? summary.streak)
            return {
              outcome: "claimed",
              credit: Number.isFinite(credit) ? credit : undefined,
              streak: Number.isFinite(streak) ? streak : undefined,
              ...(summary.until ? { until: summary.until } : {}),
              message: `签到成功，获得 ${Number.isFinite(credit) ? credit : 0} 额度`,
            }
          }
          if (claim.status === 409 || claim.code === 409 || claim.reason === "CHECKIN_ALREADY_CLAIMED") {
            return {
              outcome: "done",
              ...(summary.until ? { until: summary.until } : {}),
              message: "今天已经签过到了",
            }
          }
          return {
            outcome: "failed",
            message: `签到失败：${claim.message ?? `HTTP ${claim.status}`}`,
          }
        }

        if (mode === "claim") {
          const summary = claimCheckinData(state)
          if (!summary.enabled) {
            return { outcome: "inactive", message: "站点当前没有开启每日领取" }
          }
          if (summary.checkedIn) {
            return {
              outcome: "done",
              until: summary.until,
              message: `今天已领取${summary.amount !== undefined ? `，到账 $${summary.amount}` : ""}`,
            }
          }
          if (!summary.canClaim) {
            return { outcome: "inactive", until: summary.until, message: "当前余额已满，暂无可领取额度" }
          }

          let claim
          try {
            claim = await panelApiRequest(panelBase, site.checkin.claimPath, { method: "POST", token, ua })
          } catch (err) {
            return { outcome: "failed", message: `领取失败：${String(err?.message ?? err)}` }
          }
          if (panelSucceeded(claim)) {
            const credit = Number(claim.data?.amount ?? summary.amount)
            return {
              outcome: "claimed",
              credit: Number.isFinite(credit) ? credit : undefined,
              until: summary.until,
              message: `领取成功，获得 $${Number.isFinite(credit) ? credit : 0} 额度`,
            }
          }
          if (claim.status === 409 || claim.code === 409 ||
              /already|已签到|已领取|已领取过|请先登录/i.test(String(claim.message ?? claim.reason ?? ""))) {
            return {
              outcome: "done",
              until: summary.until,
              message: "今天已经领取过了",
            }
          }
          return {
            outcome: "failed",
            message: `领取失败：${claim.message ?? claim.data?.error ?? `HTTP ${claim.status}`}`,
          }
        }

        if (mode === "perks") {
          const summary = perksCheckinData(state)
          if (!summary.enabled) {
            return { outcome: "inactive", message: "站点当前没有开启签到活动或账号不可用" }
          }
          if (summary.checkedIn) {
            return {
              outcome: "done",
              streak: summary.streak,
              until: summary.until,
              message: `今天已签到${summary.streak !== undefined ? `，连续 ${summary.streak} 天` : ""}`,
            }
          }

          let claim
          try {
            claim = await panelApiRequest(panelBase, site.checkin.claimPath, { method: "POST", token, ua })
          } catch (err) {
            return { outcome: "failed", message: `签到失败：${String(err?.message ?? err)}` }
          }
          if (panelSucceeded(claim)) {
            const credit = Number(claim.data?.amount ?? summary.amount)
            const streak = Number(claim.data?.streak ?? summary.streak)
            return {
              outcome: "claimed",
              credit: Number.isFinite(credit) ? credit : undefined,
              streak: Number.isFinite(streak) ? streak : undefined,
              until: summary.until,
              message: `签到成功，获得 $${Number.isFinite(credit) ? credit : 0} 额度${Number.isFinite(streak) ? `，连续 ${streak} 天` : ""}`,
            }
          }
          if (claim.status === 409 || claim.code === 409 ||
              /already|已签到|已领取|请先登录/i.test(String(claim.message ?? claim.reason ?? claim.data?.error ?? ""))) {
            return {
              outcome: "done",
              until: summary.until,
              message: "今天已经签过到了",
            }
          }
          return {
            outcome: "failed",
            message: `签到失败：${claim.message ?? claim.data?.error ?? `HTTP ${claim.status}`}`,
          }
        }

        if (mode === "redeem") {
          if (!panelSucceeded(state)) {
            return {
              outcome: "failed",
              message: `读取签到状态失败：${state.message ?? `HTTP ${state.status}`}`,
            }
          }
          const summary = redeemCheckinData(state)
          if (!summary.enabled) {
            return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
          }
          if (summary.checkedIn) {
            return {
              outcome: "done",
              streak: summary.streak,
              until: summary.until,
              message: `今天已签到${summary.streak !== undefined ? `，连续 ${summary.streak} 天` : ""}`,
            }
          }

          let claim
          try {
            claim = await panelRequest(panelBase, site.checkin.claimPath, { method: "POST", token, ua })
          } catch (err) {
            return { outcome: "failed", message: `签到失败：${String(err?.message ?? err)}` }
          }
          if (panelSucceeded(claim)) {
            const credit = Number(claim.data?.reward ?? summary.amount)
            const streak = Number(claim.data?.consecutive_days ?? summary.streak)
            return {
              outcome: "claimed",
              credit: Number.isFinite(credit) ? credit : undefined,
              streak: Number.isFinite(streak) ? streak : undefined,
              until: summary.until,
              message: `签到成功，获得 ¥${Number.isFinite(credit) ? credit : 0} 余额`,
            }
          }
          if (claim.status === 409 || claim.code === 409 ||
              /already|已签到|已领取/i.test(String(claim.message ?? claim.reason ?? ""))) {
            return {
              outcome: "done",
              until: summary.until,
              message: "今天已经签过到了",
            }
          }
          return {
            outcome: "failed",
            message: `签到失败：${claim.message ?? `HTTP ${claim.status}`}`,
          }
        }

        if (mode === "signin") {
          if (!panelSucceeded(state)) {
            return {
              outcome: "failed",
              message: `读取签到状态失败：${state.message ?? `HTTP ${state.status}`}`,
            }
          }
          const summary = signinCheckinData(state)
          if (!summary.enabled) {
            return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
          }
          if (summary.checkedIn) {
            return {
              outcome: "done",
              streak: summary.streak,
              until: summary.until,
              message: `今天已签到${summary.streak !== undefined ? `，连续 ${summary.streak} 天` : ""}`,
            }
          }

          let claim
          try {
            claim = await panelRequest(panelBase, site.checkin.claimPath, { method: "POST", token, ua })
          } catch (err) {
            return { outcome: "failed", message: `签到失败：${String(err?.message ?? err)}` }
          }
          // 已经签过时接口仍可能返回 200，用 already_checked_in 区分。
          if (panelSucceeded(claim) && claim.data?.already_checked_in !== true) {
            const credit = Number(claim.data?.reward_amount ?? summary.amount)
            const streak = Number(claim.data?.current_streak ?? summary.streak)
            return {
              outcome: "claimed",
              credit: Number.isFinite(credit) ? credit : undefined,
              streak: Number.isFinite(streak) ? streak : undefined,
              until: summary.until,
              message: `签到成功，获得 ¥${Number.isFinite(credit) ? credit : 0} 余额`,
            }
          }
          if (claim.data?.already_checked_in === true || claim.status === 409 || claim.code === 409 ||
              /already|已签到|已领取/i.test(String(claim.message ?? claim.reason ?? ""))) {
            return {
              outcome: "done",
              until: summary.until,
              message: "今天已经签过到了",
            }
          }
          return {
            outcome: "failed",
            message: `签到失败：${claim.message ?? `HTTP ${claim.status}`}`,
          }
        }

        const status = state.data ?? {}
        // 下次可领的时间（北京时间 0 点），magpie 用它显示"何时再问"
        const next = typeof status.next_claim_at === "string" ? status.next_claim_at : ""
        if (status.enabled === false) {
          return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
        }
        if (status.claimed_today === true) {
          const total = typeof status.total_count === "number" ? status.total_count : undefined
          return finishXingchiCheckin({
            outcome: "done",
            streak: total,
            ...(next ? { until: next } : {}),
            message: `今天已签到${total ? `，累计 ${total} 次` : ""}`,
          })
        }

        // 领取
        let claim
        try {
          claim = await panelRequest(panelBase, "/user/checkin", { method: "POST", token, ua })
        } catch (err) {
          return { outcome: "failed", message: `签到失败：${String(err?.message ?? err)}` }
        }

        if (panelSucceeded(claim)) {
          const amount = claim.data?.amount ?? status.amount
          const total = claim.data?.status?.total_count ?? status.total_count
          return finishXingchiCheckin({
            outcome: "claimed",
            credit: typeof amount === "number" ? amount : undefined,
            streak: typeof total === "number" ? total : undefined,
            ...(next ? { until: next } : {}),
            message: `签到成功，获得 ${typeof amount === "number" ? amount : 0} 额度`,
          })
        }
        if (claim.reason === "CHECKIN_ALREADY_CLAIMED") {
          return finishXingchiCheckin({
            outcome: "done",
            ...(next ? { until: next } : {}),
            message: "今天已经签过到了",
          })
        }
        return {
          outcome: "failed",
          message: `签到失败：${claim.message ?? `HTTP ${claim.status}`}`,
        }
      },
      // magpie 自己的钩子：账号的会话快过期时由 magpie 调，续期后写回账号。
      // 面板令牌过期不影响网关请求，但签到要用，所以两者都要保住。
      refreshLead: 5 * 60 * 1000,
      async refresh(auth) {
        const refreshToken = refreshTokenOf(auth)
        if (!refreshToken) return {}
        const renewed = await refreshPanelSession(
          panelBase,
          refreshToken,
          pickUserAgent(null, userAgent),
        )
        if (!renewed) return {}
        return {
          access: apiKeyOf(auth),
          refresh: renewed.refreshToken,
          expires: renewed.expiresAt,
          panelToken: renewed.accessToken,
        }
      },
      async loader(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        if (!key) return {}
        return {
          baseURL: baseUrl,
          apiKey: key,
          async fetch(input, init) {
            const headers = new Headers(init?.headers ?? input?.headers)
            const credentialAllowed = sameOriginAsBase(input, baseUrl)
            if (credentialAllowed) {
              if (!headers.get("authorization") && !headers.has("x-api-key")) {
                headers.set("authorization", `Bearer ${key}`)
              }
            } else {
              headers.delete("authorization")
              headers.delete("x-api-key")
            }

            let claudeRequest = false
            const multipart = headers.get("content-type")?.includes("multipart")
            let body = init?.body
            if (body == null && !multipart && input instanceof Request && input.body) {
              body = await input.clone().arrayBuffer()
            }
            let replayable = false
            let originalText
            let serialized
            let scope
            let modelScope
            let toolScope
            let requestModel = ""
            let requestCredential = ""
            let encode
            let canPack = false
            let maxRequested = false
            const packingOptions = async () => {
              const learnedTurns = scope ? await turnLimits.get(scope) : undefined
              const maxTurns = isTurnLimit(learnedTurns) ? learnedTurns : userTurnLimit?.max
              const learnedModelTurns = modelTurnLimits && modelScope
                ? await turnLimits.get(modelScope) : undefined
              // 预设直接作打包预算（上游对齐到量子后自然留余量，不再额外 -5）；
              // 学习值优先。预检转走另用原始预设上限判定，避免打包后计数
              // 略高于学习预算就误拦截正常长会话。
              const presetBudget = isTurnLimit(presetModelTurns) ? presetModelTurns : undefined
              const learnedBudget = Number.isSafeInteger(learnedModelTurns) && learnedModelTurns >= 0
                ? learnedModelTurns : undefined
              const maxModelTurns = learnedBudget !== undefined ? learnedBudget : presetBudget
              return {
                historyPacking, maxTurns, maxModelTurns, preserveMax, repackQuantum,
                userInputOnly: userTurnLimit?.includeToolResults === false,
              }
            }
            if (body != null && !multipart) {
              const sourceBody = body
              const text = typeof sourceBody === "string" ? sourceBody : new TextDecoder().decode(sourceBody)
              let normalized = normalizeResponsesBody(text, { historyPacking: false, preserveMax })

              const marked = modelInBody(text)
              if (marked) normalized = stripModelMark(normalized, marked.raw)
              if (credentialAllowed) {
                const currentAuth = await getAuth()
                const routing = groupRoutes.get(apiKeyOf(currentAuth)) ?? currentAuth?.metadata ?? {}
                try {
                  const parsed = JSON.parse(normalized)
                  const group = marked?.group ?? routing.modelGroups?.[parsed?.model]
                  const groupKey = routing.groupKeys?.[group]
                  if (group && !groupKey) {
                    return Response.json({ error: { code: "group_key_unavailable", message: `The API key for this ${site.name} model group is unavailable. Refresh the model list or sign in again.` } }, { status: 503 })
                  }
                  if (groupKey) {
                    if (headers.has("x-api-key")) headers.set("x-api-key", groupKey)
                    if (headers.has("authorization")) headers.set("authorization", `Bearer ${groupKey}`)
                  }
                  if (parsed && typeof parsed === "object" && isClaudeModel(parsed.model)) {
                    const identified = withClaudeCodeIdentity(parsed)
                    if (identified !== parsed) normalized = JSON.stringify(identified)
                  }
                } catch {}
              }

              originalText = normalized
              encode = typeof sourceBody === "string" ? value => value
                : value => value === text ? sourceBody : new TextEncoder().encode(value)
              try {
                const parsed = JSON.parse(originalText)
                claudeRequest = isClaudeModel(parsed?.model)
                const requestedEffort = String(parsed?.reasoning?.effort ?? "").toLowerCase()
                maxRequested = preserveMax && !claudeRequest &&
                  (requestedEffort === "max" || requestedEffort === "ultra")
                if (parsed && typeof parsed === "object" && "input" in parsed) {
                  canPack = Array.isArray(parsed.input) && (parsed.input.filter(item => item?.role === "user").length > 1 ||
                    countResponsesModelTurns(parsed.input) > 0)
                  const url = input?.url ?? String(input)
                  const credential = headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? headers.get("x-api-key")
                  requestModel = String(parsed.model ?? "")
                  requestCredential = String(credential ?? "")
                  if (conversationLimits && credential) {
                    scope = turnLimitScope(url, credential, parsed.model)
                    if (modelTurnLimits) {
                      modelScope = turnLimitScope(url, credential, parsed.model, "model")
                    }
                  }
                  // 工具学习只认同源 POST /responses 且请求真的带 function/custom 工具；
                  // 作用域绑实际发出的分组 key，避免把拒绝记到别的渠道头上。
                  if (credential && credentialAllowed && !claudeRequest &&
                      isResponsesPost(input, init, baseUrl) &&
                      Array.isArray(parsed.tools) &&
                      parsed.tools.some(tool => tool?.type === "function" || tool?.type === "custom")) {
                    toolScope = cacheKey(baseUrl, credential, parsed.model)
                  }
                }
              } catch {}
              serialized = normalizeResponsesBody(originalText, await packingOptions())
              body = encode(serialized)
              replayable = true

              // 路由区分（限轮数侧）：发往限轮数供应商的长会话在上游调用前就
              // 零输出拦截成 502，让 magpie 路由组直接换到不限轮数成员；
              // 不再把长历史实际发过去吃 session_turn_limit_exceeded。
              // 判定口径：打包后仍超过有效预算（学习值优先预设），或原始历史
              // 模型动作已达预设上限量级。手动 historyPacking 关闭时也拦截，
              // 避免关掉打包后长会话直接撞限。不限轮数站点不进这里。
              if (turnLimitedSite && routeAwayLongSessions && replayable && !multipart) {
                try {
                  const packed = JSON.parse(serialized).input
                  const original = JSON.parse(originalText).input
                  if (Array.isArray(packed) && Array.isArray(original)) {
                    const limits = await packingOptions()
                    const packedModels = countResponsesModelTurns(packed)
                    // 转走门槛只认原始预设上限：学习预算是打包目标而非门槛，
                    // 打包后 90 条 ≤ 预设 105 就放行，真正的拒绝由重试路径处理。
                    const modelBudget = isTurnLimit(presetModelTurns) ? presetModelTurns : limits.maxModelTurns
                    // 只在打包后仍超门槛（或关掉打包且原文就超门槛）时拦截；
                    // 原文再长、但打包能压进门槛的长会话照常发送。
                    const overBudget = Number.isSafeInteger(modelBudget) && modelBudget >= 0 &&
                      packedModels > modelBudget
                    const userBudget = limits.maxTurns
                    const packedUsers = countUserInputs(packed, { includeToolResults: !limits.userInputOnly })
                    const overUserBudget = isTurnLimit(userBudget) && packedUsers > userBudget
                    if (overBudget || overUserBudget) {
                      const detail = overBudget
                        ? `已打包 ${packedModels} 个模型动作，仍超过上限 ${modelBudget}`
                        : `用户轮次 ${packedUsers}，超过上限 ${userBudget}`
                      return turnLimitRoutedAwayResponse(site.name, detail)
                    }
                  }
                } catch {}
              }
            }
            if (!claudeRequest) headers.set("user-agent", requestUserAgent(requestModel, headers.get("user-agent"), userAgent))
            // fetch 不会像 Authorization 一样自动从跨域重定向移除 x-api-key。
            const redirect = headers.has("x-api-key") ? "manual" : init?.redirect

            // ChatflowsAI 的滚动窗口：只在新用户输入出现时计数，工具续发不计。
            if (userTurnLimit && conversationLimits && replayable &&
                !headers.get("x-magpie-subagent") && !headers.get("x-magpie-parent-subagent")) {
              try {
                const history = JSON.parse(serialized).input
                const original = JSON.parse(originalText).input
                if (Array.isArray(history)) {
                  // 没有会话头时用打包前的首条用户输入做键，避免归档换掉首条后丢计数。
                  const keyed = Array.isArray(original) ? original : history
                  const sessionKey = userTurnSessionKey(headers, String(input?.url ?? input), keyed)
                  const gate = checkUserTurnWindow(sessionKey, history, userTurnLimit)
                  if (!gate.allowed) {
                    return sessionTurnLimitResponse(chatflowsTurnLimitMessage(userTurnLimit, gate.retryAfter))
                  }
                }
              } catch {}
            }

            // 上游路由死循环（loop detected）是节点池的瞬时故障，立即重发基本就能命中正常节点，
            // 所以不必等用户打开 upstreamRecovery，也不占用那 15 秒退避预算。
            const recoverable = replayable && credentialAllowed &&
              recoveryRequestAllowed(input, init, baseUrl, serialized)
            const canRecover = upstreamRecovery && recoverable
            const canRetryLoop = recoverable
            const recoverySignal = init?.signal ?? input?.signal
            const recoveryState = { attempts: 0, loopAttempts: 0, waitedMs: 0 }
            const recover = async (failure, response) => {
              const loop = recoveryKind(failure) === "loop"
              if (loop ? !canRetryLoop : !canRecover) return false
              recoverySignal?.throwIfAborted()
              const plan = recoveryPlan(failure, recoveryState, response?.headers.get("retry-after"))
              if (!plan) return false
              if (plan.loop) recoveryState.loopAttempts++
              else recoveryState.attempts++
              recoveryState.waitedMs += plan.delay
              if (response?.body) await response.body.cancel().catch(() => {})
              await waitForRecovery(plan.delay, recoverySignal)
              return true
            }
            let uaRetried = false
            let transportRetried = false
            let turnRetried = false
            let maxRetried = false
            let streamRetried = false
            let queueFullRetried = 0
            for (;;) {
              const sentHistory = scope ? JSON.parse(serialized).input : undefined
              const sentModels = countResponsesModelTurns(sentHistory)
              const rememberFeedback = async feedback => {
                if (!conversationLimits || !feedback) return
                if (feedback.metric === "user") return turnLimits.remember(scope, feedback.limit)
                if (!modelTurnLimits) return
                if (feedback.limit === undefined && sentModels === 0) return
                // A reported model count is a rejected count, not an exact ceiling. Back off conservatively.
                // rejectedAt 105 且首发已按预设打包到 90 时，min/2 仍为 45，
                // 第二轮必须真的用 45 打包才可能压到 mock 的 >10 阈值以下。
                const proposed = feedback.limit === undefined
                  ? Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2) : Math.max(0, feedback.limit - 5)
                await turnLimits.remember(modelScope, proposed, "model")
              }
              const attemptStarted = Date.now()
              let fetched
              try {
                if (canRecover) recoverySignal?.throwIfAborted()
                fetched = await fetch(input, { ...init, headers, body, redirect })
              } catch (error) {
                const failure = transportFailure(error)
                if (await recover(failure)) continue
                // upstreamRecovery 关着时也给连接级失败一次机会：响应头之前就断了，
                // 上游通常还没开始生成，重发不会重复计费；只补一次，不放大问题。
                if (failure && !transportRetried && replayable && credentialAllowed &&
                    recoveryRequestAllowed(input, init, baseUrl, serialized) && !recoverySignal?.aborted) {
                  transportRetried = true
                  await waitForRecovery(1200, recoverySignal)
                  continue
                }
                throw error
              }
              // ChatflowsAI 偶发 200 后中断。整段读完再交给 magpie：
              // 成功时一次放出完整流，失败时这里仍是零输出，magpie 才会换成员。
              // 星驰只对 max 档做同样的缓冲。
              const shouldBuffer = bufferStreams === true ||
                (bufferStreams === "max" && maxRequested)
              const buffered = shouldBuffer && isResponsesStreamRequest(input, fetched)
                ? await bufferStreamResponse(fetched)
                : null
              const canFallbackUa = !claudeRequest && !requiresCodexClient(requestModel) &&
                (fetched.status === 403 || buffered?.errorCode === "client_not_allowed") &&
                replayable && !uaRetried && headers.get("user-agent") !== DEFAULT_UA
              const peekForMax = maxRequested && !maxRetried
              let inspected
              if (buffered) {
                inspected = {
                  response: buffered.ok
                    ? bufferedReplyResponse(fetched, buffered)
                    : upstreamFailureResponse(streamFailureStatus(buffered.message), buffered.message),
                  feedback: buffered.feedback,
                  errorCode: buffered.errorCode,
                  errorText: buffered.errorText,
                  buffered: true,
                }
              } else {
                try {
                  inspected = scope || canFallbackUa || peekForMax || canRecover || canRetryLoop ? await inspectStreamTurnLimit(fetched,
                    (_limit, feedback) => rememberFeedback(feedback), {
                      peek: (historyPacking && !turnRetried && canPack) || canFallbackUa || peekForMax || canRecover || canRetryLoop,
                      recovery: canRecover || canRetryLoop,
                      onFailure: async failure => {
                        if (toolScope && failure && rejectsToolCalls(failure)) {
                          await rememberProbe(await probeCacheStore(magpieDir), toolScope, false)
                        }
                      },
                    })
                    : { response: fetched }
                } catch (error) {
                  // 仅预读阶段抛出的连接错误可恢复；此时还没有向客户端交付输出。
                  if (await recover(recoveryTransportFailure(error))) continue
                  throw error
                }
              }
              const res = inspected.response
              let feedback = inspected.feedback
              let clientNotAllowed = inspected.errorCode === "client_not_allowed" || isClientRejection(inspected.failure)
              let nonInteractiveClientRejected = isNonInteractiveClientRejection(inspected.failure)
              let incompleteError = false
              let errorText = String(inspected.errorText ?? "")
              let outputStarted = false
              let failure = inspected.failure
              if (!inspected.buffered && replayable && feedback === undefined &&
                  !res.headers.get("content-type")?.includes("text/event-stream") &&
                  (!res.ok || res.headers.get("content-type")?.includes("application/json"))) {
                let error
                if (canRecover) {
                  const errorTextBody = await readRecoveryText(res, recoverySignal)
                  if (errorTextBody === undefined) {
                    incompleteError = true
                  } else {
                    clientNotAllowed ||= isClientRejection(errorTextBody)
                    nonInteractiveClientRejected ||= isNonInteractiveClientRejection(errorTextBody)
                    try { error = JSON.parse(errorTextBody) } catch { error = null }
                    clientNotAllowed ||= isClientRejection(error)
                    nonInteractiveClientRejected ||= isNonInteractiveClientRejection(error)
                    if (error !== undefined && error?.status !== "completed" && error?.response?.status !== "completed") {
                      failure = recoveryFailure(error, res.ok ? undefined : "error")
                      if (failure || !res.ok) failure = { ...failure, status: failure?.status ?? res.status }
                    }
                  }
                } else {
                  const peek = await res.clone().text()
                  // 两种网关拒绝各重试一次；不重试配额、网络或普通上游失败。
                  clientNotAllowed ||= isClientRejection(peek)
                  nonInteractiveClientRejected ||= isNonInteractiveClientRejection(peek)
                  try { error = JSON.parse(peek) } catch {}
                  // 路由死循环在 upstreamRecovery 关闭时也要能识别出来。
                  failure = recoveryFailure(error, res.ok ? undefined : "error")
                  if (failure || !res.ok) failure = { ...failure, status: failure?.status ?? res.status }
                }
                if (!res.ok || error?.status !== "completed") feedback = parseTurnFeedback(error)
                errorText ||= String(error?.error?.message ?? error?.message ?? "").slice(0, 500)
                outputStarted = hasResponseOutput(error)
              }
              // 真实请求明确拒绝工具时记下来，下次刷新模型清单时生效（带 tag）。
              // 只认 toolScope（同源 POST 且真的带工具）、未输出且无轮次反馈的失败帧；
              // 不从成功正文（含 output_text）、非工具请求、其他接口或临时错误推断。
              if (toolScope && !outputStarted && !feedback && !fetched.redirected && res.status !== 200) {
                const learnFailure = failure ?? recoveryFailureFromText(errorText)
                if (learnFailure && rejectsToolCalls(learnFailure, res.status) &&
                    !/does not support tools with JSON mode|tool_choice|not supported by any configured account|parallel tool calls/i.test(String(learnFailure.message ?? ""))) {
                  await rememberProbe(await probeCacheStore(magpieDir), toolScope, false)
                }
              }
              // 缓冲流在零输出时中断：先在同一个账号上重试一次，别让 magpie
              // 把这次瞬时中断记成 502 并让账号休息。缓冲区里没有发出的内容，
              // 重试不会产生重复文本或重复工具调用。已经等了几分钟的长请求
              // 不再重试，避免把等待时间翻倍。
              const transientStream = buffered && !buffered.ok && fetched.ok && !buffered.tooLarge &&
                Date.now() - attemptStarted < 90_000 &&
                (buffered.ended === false ||
                  /interrupted|ECONNRESET|connection (?:lost|reset)|stream failed|socket/i.test(buffered.errorText))
              if (transientStream && !streamRetried) {
                streamRetried = true
                continue
              }
              // Sub2API 账号等待队列满（429 gateway_queue_full）：不是额度耗尽，
              // 等长请求释放槽位后在同账号重试几次，避免 Magpie 立刻把账号冷却。
              // 仅限尚未输出任何内容；重试用尽后原样返回 429 交给路由组。
              if (replayable && !outputStarted && !incompleteError &&
                  (res.status === 429 || fetched.status === 429) &&
                  queueFullRetried < QUEUE_FULL_RETRY_DELAYS.length &&
                  isGatewayQueueFullPause(errorText)) {
                const delay = QUEUE_FULL_RETRY_DELAYS[queueFullRetried++]
                if (res.body) await res.body.cancel().catch(() => {})
                await waitForRecovery(delay, recoverySignal)
                continue
              }
              if (canFallbackUa && clientNotAllowed && !nonInteractiveClientRejected && !outputStarted && !incompleteError) {
                uaRetried = true
                headers.set("user-agent", DEFAULT_UA)
                if (res.body) await res.body.cancel().catch(() => {})
                continue
              }
              // 上游明确说不支持 max：同一次请求降级 xhigh 再试一次。
              if (maxRequested && !maxRetried && !claudeRequest && !outputStarted && rejectsMaxEffort(errorText)) {
                maxRetried = true
                const limits = await packingOptions()
                serialized = normalizeResponsesBody(originalText, { ...limits, forceXhigh: true })
                body = encode(serialized)
                if (res.body) await res.body.cancel().catch(() => {})
                continue
              }
              // 滚动 1 小时的用户输入上限：历史重排不会解除，直接给出提示。
              if (userTurnLimit && isHourlyUserLimit(errorText, userTurnLimit)) {
                return sessionTurnLimitResponse(chatflowsTurnLimitMessage(userTurnLimit, userTurnLimit.windowMs))
              }
              if (scope && feedback !== undefined) {
                await rememberFeedback(feedback)
                // 路由区分（限轮数侧）：打包重试没有成功、或打包已关闭时，
                // 上游的轮次拒绝不原样抛 400——转成零输出 502，
                // 路由组会换到不限轮数成员，而不是把轮次错误打到当前会话上。
                if (turnLimitedSite && routeAwayLongSessions && !turnRetried && !outputStarted &&
                    !historyPacking) {
                  if (res.body) await res.body.cancel().catch(() => {})
                  return turnLimitRoutedAwayResponse(site.name, "上游已拒绝本次会话的轮次")
                }
                if (historyPacking && !turnRetried && !outputStarted) {
                  const limits = await packingOptions()
                  const retry = normalizeResponsesBody(originalText, limits)
                  const packed = JSON.parse(retry).input
                  const packedUsers = countUserInputs(packed, { includeToolResults: !limits.userInputOnly })
                  if (Array.isArray(packed) &&
                      (feedback.metric !== "model" || countResponsesModelTurns(packed) < sentModels ||
                        (retry !== serialized && countResponsesModelTurns(packed) <= (limits.maxModelTurns ?? Infinity))) &&
                      (!isTurnLimit(limits.maxTurns) || packedUsers <= limits.maxTurns)) {
                    turnRetried = true
                    serialized = retry
                    body = encode(retry)
                    if (res.body) await res.body.cancel().catch(() => {})
                    continue
                  }
                }
                // 打包重试已用完且仍被上游以轮次拒绝才转走；本轮打包确实
                // 减少了条目（relative to 原始历史）时保留原拒绝语义，让上层
                // 按已学习预算继续。无法安全打包（条目未减少）时才转 502。
                // 第二轮 sentModels 是第一次打包后的条目数（90），currentModels
                // 是第二次打包后的条目数（39）——都相对原始 105 已减少。
                // 是否转走以「相对原始历史条目数未减少」为准，并叠加用户轮次超限。
                if (turnLimitedSite && routeAwayLongSessions && !outputStarted) {
                  const limits = await packingOptions()
                  const currentModels = countResponsesModelTurns(JSON.parse(serialized).input)
                  const originalModels = countResponsesModelTurns(JSON.parse(originalText).input)
                  const overPreset = isTurnLimit(presetModelTurns) && currentModels > presetModelTurns
                  const stillOverUsers = isTurnLimit(limits.maxTurns) &&
                    countUserInputs(JSON.parse(serialized).input, { includeToolResults: !limits.userInputOnly }) > limits.maxTurns
                  const reduced = currentModels < originalModels
                  if (!historyPacking || overPreset || stillOverUsers || !reduced) {
                    if (res.body) await res.body.cancel().catch(() => {})
                    return turnLimitRoutedAwayResponse(site.name, "上游已拒绝本次会话的轮次，打包后仍无法继续")
                  }
                }
              }
              if ((canRecover || canRetryLoop) && feedback === undefined && !outputStarted && !incompleteError && failure &&
                  await recover({ ...failure, status: failure.status ?? res.status }, res)) continue
              return res
            }
          },
        }
      },
    },

    provider: {
      id: site.id,
      async models(provider, { auth } = {}) {
        const key = apiKeyOf(auth)
        if (!key) return fallbackModels(provider.models)
        const ua = pickUserAgent(null, userAgent)
        const token = String(panelTokenOf(auth) ?? "").trim()

        // 有面板会话：只用现有 key 列分组模型，刷新不向面板写入 key。
        // 模型 ID 保持上游原名，分组路由单独记在账号元数据里。
        if (token) {
          try {
            const { groups, groupKeys, keyGroups } = await collectGroupKeys(panelBase, token, ua, key)
            if (Object.keys(groupKeys).length) {
              const savedPrimary = Number(auth?.metadata?.primaryGroup ?? 0)
              const primary = savedPrimary && (!groupKeys[savedPrimary] || groupKeys[savedPrimary] === key)
                ? savedPrimary
                : keyGroups[key] ?? 0
              // 先把分组本身放进缓存并落盘：没有面板会话的账号只等这一份。
              groupCache = {
                groups: Object.fromEntries(
                  groups.map((g) => [String(g.id), { name: g.name, rate: g.rate, source: g.source }]),
                ),
                models: {},
                primary,
              }
              await groupStore.write(groupCache)
              const out = {}
              const toolProbes = []
              const modelGroup = new Map()

              // 有些分组从「专属余额」里扣钱，账号没有那笔余额就列了也是 503。
              // 渠道照列，但在名字里标出来，免得以为是自己配错了。
              const balances = await readPanelBalances(panelBase, token, ua)

              // 同样的倍率出现多次时，名字里带上分组名，免得看不出是哪条渠道。
              const rateSeen = new Map()
              for (const g of groups) {
                const label = rateLabel(g.rate)
                rateSeen.set(label, (rateSeen.get(label) ?? 0) + 1)
              }

              const orderedGroups = [...groups].sort((a, b) =>
                Number(groupUsable(b, balances)) - Number(groupUsable(a, balances)) ||
                Number(b.id === primary) - Number(a.id === primary))
              for (const g of orderedGroups) {
                const gkey = groupKeys[g.id]
                if (!gkey) continue
                const rows = await listModelsForKey(baseUrl, gkey, ua)
                for (const row of rows) {
                  const id = row?.id
                  if (!id || id.startsWith("gpt-image") || Object.hasOwn(out, id)) continue
                  const spec = MODELS[id] ?? CLAUDE_OPUS_MODELS[id]
                  const label = rateLabel(g.rate)
                  const entryId = id
                  const name =
                    `${modelDisplayName(id, row.display_name)} · ${label}` +
                    (rateSeen.get(label) > 1 && g.name ? `（${g.name}）` : "") +
                    (groupUsable(g, balances) ? "" : "（余额不足）")
                  const entry = wireEntry(
                    spec
                      ? modelEntry(spec, id)
                      : {
                          id,
                          name: row.display_name ?? id,
                          limit: liveModelLimit(id),
                          reasoning: false,
                          tool_call: true,
                          modalities: { input: ["text"] },
                        },
                    { apiId: entryId, name, rate: g.rate, baseUrl, reasoning: spec !== undefined },
                  )
                  out[entryId] = entry
                  toolProbes.push({ entry, key: gkey, group: g })
                  if (!modelGroup.has(id)) modelGroup.set(id, g.id)
                }
              }

              // 分组信息放进缓存：没有面板会话的账号靠它标出倍率。
              if (groupCache) {
                groupCache.models = Object.fromEntries(modelGroup)
                groupCache.primary = primary
              }
              await groupStore.write(groupCache)

              // 各分组可能连接不同上游，同名模型也必须用各自的 key 探测。
              // 没开主动探测时仍读取已有/运行时学到的缓存结果。
              await applyToolSupport(toolProbes, ua)

              const modelGroups = Object.fromEntries(modelGroup)
              groupRoutes.set(key, { groupKeys, modelGroups })
              await saveGroupKeys(input, auth, groupKeys, primary, modelGroups, providerId)
              return out
            }
          } catch {
            // 拿不到分组就退回原来那条路
          }
        }

        // 没有面板会话的账号：它只有一把 key，只能用自己那把 key 能服务的模型，
        // 但分组的名字和倍率是站点级的，从缓存里取，名字照样带倍率。
        const cache = groupCache ?? (await groupStore.read())
        let data
        try {
          const res = await fetch(`${baseUrl}/models`, {
            headers: { authorization: `Bearer ${key}`, "user-agent": ua },
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok) return fallbackModels(provider.models)
          const body = await res.json()
          if (!Array.isArray(body?.data)) return fallbackModels(provider.models)
          data = body.data
        } catch {
          return fallbackModels(provider.models)
        }

        const out = {}
        const toolProbes = []
        for (const row of data) {
          const id = row?.id
          if (!id || id.startsWith("gpt-image")) continue
          const spec = MODELS[id] ?? CLAUDE_OPUS_MODELS[id]
          const groupId = cache?.models?.[id] ?? cache?.primary
          const group = groupId ? cache?.groups?.[String(groupId)] : null
          const label = group ? rateLabel(group.rate) : ""
          const name = group
            ? `${modelDisplayName(id, row.display_name)} · ${label}`
            : modelDisplayName(id, row.display_name)
          const entry = wireEntry(
            spec
              ? modelEntry(spec, id)
              : {
                  id,
                  name: row.display_name ?? id,
                  limit: liveModelLimit(id),
                  reasoning: false,
                  tool_call: true,
                  modalities: { input: ["text"] },
                },
            { apiId: id, name, rate: group?.rate, baseUrl, reasoning: spec !== undefined },
          )
          out[id] = entry
          toolProbes.push({ entry, key, group })
        }

        // 逐个实测工具调用能力（缓存 6 小时）。探测失败就保持原值。
        // 探测是真请求，一次最多几个并发，别把网关打出限流。
        // 没开主动探测时仍读取已有/运行时学到的缓存结果。
        await applyToolSupport(toolProbes, ua)

        return out
      },
    },
  }
}

// 地址类选项只作用于星驰；新站点的账号不能被改道到旧地址。
function addressOptions(options, site) {
  if (site.id === "xingchi") return options
  const { baseUrl, panelBaseUrl, ...shared } = options ?? {}
  return shared
}

function turnLimitCacheFor(input) {
  const directory = String(input?.directory ?? input?.worktree ?? "").trim()
  return createTurnLimitCache(directory)
}

function withSiteMetadata(plugin, site) {
  const baseRefresh = plugin.auth.refresh
  return {
    ...plugin,
    auth: {
      ...plugin.auth,
      async refresh(auth) {
        const renewed = await baseRefresh(auth)
        if (!renewed.access) return renewed
        return {
          ...renewed,
          accountId: emailOf(auth),
          metadata: {
            ...(auth?.metadata ?? {}),
            site: site.id,
            panelToken: renewed.panelToken,
            refreshToken: renewed.refresh,
          },
        }
      },
    },
  }
}

async function singleSitePlugin(input, options, site) {
  return withSiteMetadata(
    await createSitePlugin(input, addressOptions(options, site), site, turnLimitCacheFor(input)),
    site,
  )
}

// 每个站点是独立供应商，登录、账号、额度、签到和模型 id 都各自分开：
//   magpie plugin login xingchi|chatflowsai|omniai
//   xingchi/gpt-5.6、chatflowsai/…、omniai/…
export const ChatflowsAIPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.chatflowsai)

export const OmniAIPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.omniai)

// Apifuli 只接入签到与常规供应商能力；不启用轮次学习和历史封装。
export const ApifuliPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.apifuli)

// Apikey Casa 与 Apifuli 同平台：有签到，不启用轮次学习和历史封装。
export const ApikeyCasaPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.apikeyCasa)

// 轻享AI（gogo.aiqingxiang.xyz）：新版 Sub2API 签到，不启用轮次学习和历史封装。
export const QingxiangPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.qingxiang)

// OpenMinds：每日领取（/custom/claim），23:59 自动领取；不启用轮次学习与历史封装。
export const OpenMindsPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.openminds)

// AGI（api.duduplus.cv）：没有签到，不启用轮次学习与历史封装。
export const AGIPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.agi)

// KEY RUO（api.keyruo.com）：没有签到，不启用轮次学习与历史封装。
export const KeyRuoPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.keyruo)

// JarvisAI（jarvisai.to）：福利签到，不启用轮次学习与历史封装。
export const JarvisAIPlugin = (input, options = {}) =>
  singleSitePlugin(input, options, SITES.jarvisai)

// 星驰供应商；旧版合并供应商保存的带 metadata.site 账号仍按原站点路由，
// 这些账号的凭据写回 xingchi，不迁移、不丢失。
export const XingchiPlugin = async (input, options = {}) => {
  const turnLimits = turnLimitCacheFor(input)
  const plugins = Object.fromEntries(Object.values(SITES).map(site => [
    site.id, createSitePlugin(input, addressOptions(options, site), site, turnLimits, "xingchi"),
  ]))
  const forAuth = auth => plugins[resolveSite(auth?.metadata?.site).id]
  const primary = plugins.xingchi
  const withAuth = async (getAuth, method) => {
    const auth = await getAuth()
    return forAuth(auth).auth[method](async () => auth)
  }
  return {
    ...primary,
    auth: {
      ...primary.auth,
      usage: getAuth => withAuth(getAuth, "usage"),
      checkin: getAuth => withAuth(getAuth, "checkin"),
      async refresh(auth) {
        const renewed = await forAuth(auth).auth.refresh(auth)
        if (!renewed.access || resolveSite(auth?.metadata?.site).id === "xingchi") return renewed
        return {
          ...renewed,
          accountId: emailOf(auth),
          metadata: { ...auth.metadata, panelToken: renewed.panelToken, refreshToken: renewed.refresh },
        }
      },
      async loader(getAuth) {
        const auth = await getAuth()
        const plugin = forAuth(auth)
        return plugin.auth.loader(async () => {
          const current = await getAuth()
          if (forAuth(current) !== plugin) throw new Error("账号站点已变更，请重新加载供应商")
          return current
        })
      },
    },
    provider: {
      ...primary.provider,
      models: (provider, context = {}) => forAuth(context.auth).provider.models(provider, context),
    },
  }
}
