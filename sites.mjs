export const SITES = Object.freeze({
  xingchi: Object.freeze({
    id: "xingchi",
    name: "Xingchi",
    baseUrl: "https://api.xingchiapi.com/v1",
    panelSite: "https://xingchiapi.com",
    // 面板自带签到接口：/api/v1/user/checkin，令牌同面板会话。
    checkin: Object.freeze({ style: "panel" }),
    // 额度刷新时顺带补签，不依赖 magpie 的 pluginCheckins 默认值。
    autoCheckin: true,
    // 上游按会话限制模型回复轮数（实测 gpt-6.1-sol 分组为 100 轮）。
    // 打包时预留 5 轮余量，提前压缩历史。
    turnLimit: Object.freeze({ unit: "model", max: 100 }),
    // max 推理的长回复偶尔在正文之后被上游中断；只对这一档整段缓冲，
    // 让失败保持零输出，路由组才能安全换成员。普通档位继续边读边转发。
    bufferStreams: "max",
  }),
  chatflowsai: Object.freeze({
    id: "chatflowsai",
    name: "ChatflowsAI",
    baseUrl: "https://ai.chatflowsai.com/v1",
    panelSite: "https://ai.chatflowsai.com",
    // 自定义签到页 /checkin/ 的接口，挂在站点根下而不是 /api/v1。
    checkin: Object.freeze({
      style: "custom",
      statusPath: "/api/checkin/status",
      claimPath: "/api/checkin",
    }),
    // 有签到：额度刷新时顺带补签。
    autoCheckin: true,
    // 该站的回复流偶尔在 200 之后中断。先读完整段再交给 magpie，
    // 失败时保持零输出，路由组才能切到下一个供应商。
    bufferStreams: true,
    // 网关 /v1/usage 可能停用或只有 key 级读数；面板的 dashboard/stats
    // 是账号级 actual cost，计费卡片优先用它。
    panelUsageAuthoritative: true,
    // 取消对话轮次限制与历史压缩：不本地拒绝、不学习轮次、不改写历史。
    conversationLimits: false,
  }),
  omniai: Object.freeze({
    id: "omniai",
    name: "OmniAI",
    baseUrl: "https://sub.omniai.cc/v1",
    panelSite: "https://sub.omniai.cc",
    checkin: Object.freeze({
      style: "custom",
      statusPath: "/api/checkin/status",
      claimPath: "/api/checkin",
    }),
    // 上游按会话限制模型回复轮数：实测提示「当前会话模型已回复 100 轮，达到上限」。
    // 打包时由 repackQuantum 对齐留出余量，在触顶前提前压缩历史。
    turnLimit: Object.freeze({ unit: "model", max: 100 }),
    // 有签到：额度刷新时顺带补签。
    autoCheckin: true,
  }),
  apifuli: Object.freeze({
    id: "apifuli",
    name: "Apifuli",
    baseUrl: "https://apifuli.com/v1",
    panelSite: "https://apifuli.com",
    // 面板里的兑换/签到：GET 状态与历史、POST 领取，路径在 /api/v1 下。
    checkin: Object.freeze({
      style: "redeem",
      statusPath: "/redeem/checkin",
      claimPath: "/redeem/checkin",
    }),
    // 该站只适配签到和常规供应商能力，不做轮次学习与历史封装。
    conversationLimits: false,
    // 有签到：额度刷新时顺带补签。
    autoCheckin: true,
  }),
  apikeyCasa: Object.freeze({
    id: "apikey-casa",
    name: "Apikey Casa",
    baseUrl: "https://apikey.casa/v1",
    panelSite: "https://apikey.casa",
    // 与 Apifuli 同平台：GET/POST /api/v1/redeem/checkin。
    checkin: Object.freeze({
      style: "redeem",
      statusPath: "/redeem/checkin",
      claimPath: "/redeem/checkin",
    }),
    // 有签到，但不启用轮次学习与历史封装。
    conversationLimits: false,
    // magpie 的每日签到开关默认不含新供应商；这里在额度刷新时顺带补签。
    autoCheckin: true,
  }),
  qingxiang: Object.freeze({
    id: "qingxiang",
    name: "轻享AI",
    baseUrl: "https://gogo.aiqingxiang.xyz/v1",
    panelSite: "https://gogo.aiqingxiang.xyz",
    // 新版 Sub2API 签到接口：GET 状态，POST 领取，路径在 /api/v1 下。
    checkin: Object.freeze({
      style: "signin",
      statusPath: "/check-in/status",
      claimPath: "/check-in",
    }),
    // 只签到与常规供应商能力，不做轮次学习与历史封装。
    conversationLimits: false,
    // 面板 dashboard/stats 是账号级真实消耗，计费卡片以它为准。
    panelUsageAuthoritative: true,
    autoCheckin: true,
  }),
  openminds: Object.freeze({
    id: "openminds",
    name: "OpenMinds",
    baseUrl: "https://openminds.one/v1",
    panelSite: "https://openminds.one",
    // 每日领取页 /custom/claim 实际接口在 /claim/api 下：GET status 看
    // claimed_today/available，POST daily 领取到账；自动领取只在北京时间
    // 23:59 窗口内执行，避免白天把当天额度提前领空的误触发。
    checkin: Object.freeze({
      style: "claim",
      statusPath: "/claim/api/status",
      claimPath: "/claim/api/daily",
      claimAtBeijing: "23:59",
    }),
    // 有每日领取：额度刷新时在 23:59 窗口内顺带补领。
    autoCheckin: true,
    conversationLimits: false,
    panelUsageAuthoritative: true,
  }),
  agi: Object.freeze({
    id: "agi",
    name: "AGI",
    baseUrl: "https://api.duduplus.cv/v1",
    panelSite: "https://api.duduplus.cv",
    // 只有供应商、余额与计费，没有签到活动；不启用轮次学习与历史封装。
    conversationLimits: false,
    panelUsageAuthoritative: true,
  }),
  keyruo: Object.freeze({
    id: "keyruo",
    name: "KEY RUO",
    baseUrl: "https://api.keyruo.com/v1",
    panelSite: "https://api.keyruo.com",
    // 没有签到活动；上游按会话限制模型回复轮数（实测提示 105 轮）。
    // 这里把已知上限交给打包器，提前压缩历史，留出 5 轮余量。
    turnLimit: Object.freeze({ unit: "model", max: 105 }),
    panelUsageAuthoritative: true,
  }),
  jarvisai: Object.freeze({
    id: "jarvisai",
    name: "JarvisAI",
    baseUrl: "https://jarvisai.to/v1",
    panelSite: "https://jarvisai.to",
    // 签到在福利页 /perks/ 背后：GET /perks/api/status 的 checkin 子对象
    // （done/amount/streak/tomorrow/ladder），POST /perks/api/checkin 领取。
    checkin: Object.freeze({
      style: "perks",
      statusPath: "/perks/api/status",
      claimPath: "/perks/api/checkin",
    }),
    // 只签到与常规供应商能力，不做轮次学习与历史封装。
    conversationLimits: false,
    panelUsageAuthoritative: true,
    autoCheckin: true,
  }),
})

export function resolveSite(id = "xingchi") {
  if (typeof id !== "string" || !Object.hasOwn(SITES, id)) {
    throw new Error(`不支持的站点：${String(id)}`)
  }
  return SITES[id]
}

export function siteAccount(result, site) {
  if (result?.type !== "success" || site.id === "xingchi") return result
  return { ...result, metadata: { ...result.metadata, site: site.id } }
}
