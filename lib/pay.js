// 免问询支付：用户给 agent 的花钱额度。一个设置两处用：
// - 单次报价（确认规划书、AI 生成视频、换音色、开优先、导入素材）不超过额度时 agent 直接做；
// - 成片后的修改按用量事后扣，没有事前报价：按项目累计「成片后已花」，达到额度就当场问用户。
// 关掉免问询支付时额度按 0 算：花钱的步骤都先问。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { SHELL_TOOLS, shellText } from './hs.js'

export const PAYMENT_TOOL = 'huasheng_payment_settings'
/** 设置里允许的最大额度（防手滑多打几个 0） */
export const MAX_LIMIT = 1_000_000

const intOk = (v) => Number.isInteger(v) && v >= 0 && v <= MAX_LIMIT

/** 磁盘上的设置 → { enabled, limit, chosen }；缺字段或值不对用默认值 */
export function normalizeSettings(raw, defaultLimit) {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
    limit: intOk(r.limit) ? r.limit : Math.min(Math.max(0, Math.floor(Number(defaultLimit) || 0)), MAX_LIMIT),
    chosen: r.chosen === true,
  }
}

/** 生效额度：关掉免问询支付时为 0 */
export const effectiveLimit = (s) => (s && s.enabled ? s.limit : 0)

/**
 * settings.json 的读写。每次 get 都读磁盘（文件很小；多个 dsh 进程共用，改了马上生效），
 * 写临时文件再改名替换。读不到或坏文件按默认值。
 */
export function createPaySettings(file, { defaultLimit = 100, warn = (...a) => console.warn('[dsh-huasheng]', ...a) } = {}) {
  function get() {
    let raw = null
    try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch { /* 没有或坏了：默认值 */ }
    return normalizeSettings(raw, defaultLimit)
  }
  function set(patch) {
    const next = normalizeSettings({ ...get(), ...patch }, defaultLimit)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
      renameSync(tmp, file)
    } catch (e) { warn('保存免问询支付设置失败', e?.message); throw e }
    return next
  }
  return { get, set, effective: () => effectiveLimit(get()) }
}

/** 一句话说明当前设置（系统提示、面板、工具结果共用） */
export function settingsLine(s) {
  return s.enabled ? `免问询支付已开启，额度 ${s.limit} 花生米` : '免问询支付已关闭，花钱的步骤都先问用户'
}

/** 读项目账单时最多取多少条（hs account bill --limit 的上限） */
export const BILL_LIMIT = 200

/**
 * `hs account bill --pid --type out --json` → 这个项目累计花了多少（records[].amount 为负）；读不出返回 null。
 * 条数到了上限说明可能还有更早的记录没读到，算不准，也按读不出处理
 */
export function billSpent(json, max = BILL_LIMIT) {
  if (!json || !Array.isArray(json.records)) return null
  if (json.records.length >= max) return null
  let sum = 0
  for (const r of json.records) {
    const a = Number(r && r.amount)
    if (!Number.isFinite(a)) return null
    if (a < 0) sum -= a
  }
  return Math.round(sum * 100) / 100
}

/** 成片后会按用量扣费的动作 → 一句说明；不扣费返回空串（kind / a 见 hs.js 的 parseCall） */
export function paidAfterRelease(kind, a = {}) {
  switch (kind) {
    // 只是把分镜绑到用户自己的素材（「素材: @id」）：花生不用重新检索
    case 'chat': return /素材\s*[:：]\s*@\s*[\w-]+/.test(String(a.request || '')) ? '让花生把分镜换成用户自己的素材' : '让花生改视频'
    case 'answer': return '回答花生的问题（花生会接着改）'
    // 删句不扣费；改口播、加句、拆合、重做、重新配音都要重新配音或找画面
    case 'clip': return a.action === 'remove' ? '' : `编辑第 ${a.clip ?? '?'} 句（${a.action || '编辑'}）`
    // 换成用户自己的文件（clip pick --file）不扣费；从候选里挑照常算
    case 'footage': return a.file === true ? '' : `换第 ${a.clip ?? '?'} 句的素材`
    case 'video': return `AI 生成第 ${a.clip ?? '?'} 句的视频`
    case 'motion': return a.action === 'add' ? `给第 ${a.clip ?? '?'} 句加动画` : a.action === 'edit' ? `改动画 ${a.animation || ''}`.trim() : ''
    // 工作流成片后的卡片（审片、修改这类）：点了花生会按卡片接着改，按用量扣
    case 'card': return '替用户点工作流的卡片（花生会按卡片接着做）'
    case 'style': return a.setting === 'voice' && a.preview !== true ? '整片换音色' : ''
    default: return ''
  }
}

/**
 * 用 dsh 的 user-questions 问用户一道单选题。getService() 取 ctx.userQuestions（可能没有）。
 * 返回 { kind: 'yes' } / { kind: 'no', custom? }（选了别的或打了字）/ { kind: 'cancel' }（关掉了） / { kind: 'unavailable' }（没法问）
 */
export function createAsker(getService) {
  return async function ask({ id, header, question, detail, yes, no }, exec = {}) {
    const svc = getService()
    if (!svc || typeof svc.ask !== 'function') return { kind: 'unavailable' }
    try {
      const r = await svc.ask({
        questions: [{ id, header, question, ...(detail ? { detail } : {}), options: [yes, no] }],
        agent: exec.agent,
        signal: exec.signal,
      })
      const item = (Array.isArray(r?.answers) ? r.answers : []).find((x) => x && x.id === id)
      const picked = item && Array.isArray(item.selected) && item.selected.length === 1 ? item.selected[0] : ''
      if (picked === yes.label && item.custom === undefined) return { kind: 'yes' }
      return { kind: 'no', ...(item && typeof item.custom === 'string' && item.custom ? { custom: item.custom } : {}) }
    } catch (e) {
      // 用户关掉弹窗（ASK_CANCELLED）、等太久超时（ASK_TIMED_OUT，dsh 0.2 起）、这轮被中止（ASK_ABORTED）：都当用户没同意
      if (e && ['ASK_CANCELLED', 'ASK_TIMED_OUT', 'ASK_ABORTED'].includes(e.code)) return { kind: 'cancel' }
      console.warn('[dsh-huasheng] 弹出询问失败', e?.message)
      return { kind: 'unavailable' }
    }
  }
}

const CUSTOM = (r) => (r.custom ? `用户的回复：「${String(r.custom).slice(0, 200)}」。` : '')

/** 成片后要花生重新检索素材时，每个分镜大约扣多少（花生事先不给这类修改报价，这是规划书里素材分镜检索费的常见单价） */
export const RESEARCH_EACH = 5
/** 成片后先报价：拦下一次后，agent 带着同样的参数再调多久之内放行 */
export const QUOTE_TTL_MS = 15 * 60_000

/**
 * 成片后先报价的记录：同一个操作（会话 + 项目 + 动作 + 参数 + 价格）第一次来时记下并拦，
 * QUOTE_TTL_MS 内再来一次放行并删掉（之后同样的操作又要先报价）。只记在内存里。
 */
export function createQuotes({ ttlMs = QUOTE_TTL_MS, now = Date.now } = {}) {
  const m = new Map()
  const sweep = () => { const t = now(); for (const [k, at] of m) if (t - at > ttlMs) m.delete(k) }
  return {
    /** 已经报过价（在有效期内）返回 true 并删掉；没报过记下、返回 false */
    pass(key) {
      sweep()
      if (m.has(key)) { m.delete(key); return true }
      m.set(key, now())
      return false
    },
    get size() { return m.size },
  }
}

/** QUOTE_MODE = 'state' 时附在放行的那次工具结果后的说明 */
export function spentNote(what, point) {
  const own = /用户自己的素材/.test(String(what))
  const price = point !== null && point !== undefined ? `约 ${point} 花生米` : own ? '按用量扣花生米（换成用户自己的素材不用重新检索）' : `按用量扣花生米（要花生重新检索素材的分镜每个约 ${RESEARCH_EACH} 花生米）`
  return `[花生插件] 成片后的这次修改（${what}）在免问询额度内，已经发出，${price}。在这次回复里用一句话告诉用户改了什么、大概花了多少花生米。`
}

/** 成片后第一次做这个操作时的拒绝说明：价格、先告诉用户并问、同意后同样参数再调 */
export function quoteReason(what, point, ttlMs = QUOTE_TTL_MS) {
  const price = point !== null && point !== undefined
    ? `约 ${point} 花生米`
    : `按用量扣花生米，事先读不到报价：要花生重新检索素材的分镜每个约 ${RESEARCH_EACH} 花生米，重新配音、动画、AI 生成视频另算`
  return `成片后的这次修改（${what}）${price}。用户还不知道这笔花费，这次没有发出。先用一句话告诉用户要改什么、大概花多少花生米，问用户要不要改，然后停下等用户回答；用户同意后用同样的参数再调一次（${Math.round(ttlMs / 60_000)} 分钟内有效），就会发出。用户不同意就不改，不要换别的命令绕开。`
}

/**
 * 成片后累计上限。baselines: { get(pid), set(pid, spent) } 记每个项目「第一次看到已成片时的累计花费」B，
 * 成片后已花 = 累计 − B。达到生效额度（关掉免问询时为 0）就问用户；读不到花费时也问。
 * 返回 pre-execute 的决定：{ kind: 'allow' } 或 { kind: 'deny', reason }。
 */
/**
 * 成片后、累计没到免问询额度时怎么处理一次花钱的修改（改这一个值就能切换）：
 * - 'ask'：先拦一次，把价格交给 agent，用户同意后同样参数再调才放行
 * - 'state'（默认）：直接放行，在这次工具结果后附上价格，让 agent 在同一条回复里告诉用户花了多少
 * 累计达到额度后两种都弹窗问用户
 */
export const QUOTE_MODE = 'state'

export function createReleaseGate({ reader, limit, baselines, ask, extra = () => 0, quotes = null, quoteMode = QUOTE_MODE, warn = (...a) => console.warn('[dsh-huasheng]', ...a) }) {
  // 账单按项目只记花生侧的扣费；本地素材解析费记在「不属于任何项目」名下，由 extra(pid) 补上插件记下的那部分
  async function total(pid) {
    let t
    try { t = billSpent(await reader.bill(pid)) } catch (e) { warn(`读项目花费失败（项目 ${pid}）`, e?.message || String(e)); return null }
    return t === null ? null : Math.round((t + (Number(extra(pid)) || 0)) * 100) / 100
  }
  /**
   * 当前「本项目已花 / 成片后已花」：面板用。ready = 项目已成片（READY）。
   * 基线只在成片后才定：制作中首次制作的费用还在陆续入账，那时定基线会把它算成「成片后」
   */
  async function view(pid, ready = true) {
    const t = await total(pid)
    if (t === null) return null
    let b = baselines.get(pid)
    if (b === undefined) {
      if (!ready) return { total: t, after: 0, limit: limit() }
      b = t; baselines.set(pid, t)
    }
    return { total: t, after: Math.max(0, Math.round((t - b) * 100) / 100), limit: limit() }
  }
  /**
   * op = { key, point }：这次操作的标识和单次报价（读不到为 null）。
   * 配了 quotes 时，成片后（或读不出是否成片）每个操作第一次来先拦一次、把价格交给 agent 告诉用户，
   * 免问询额度内也一样；同一操作再来才过累计上限
   */
  // 同一个项目的检查排队做：并行的几个修改各自读到「还没到额度」会一起越过上限
  const queues = new Map()
  // 已放行、结果还没回来（花费还没入账）的成片后修改：pid → Set(调用键)。有这样的修改时，下一个先问用户
  const pending = new Map()
  const hold = (pid, key) => { if (!key) return; if (!pending.has(pid)) pending.set(pid, new Set()); pending.get(pid).add(key) }
  /** 调用结果回来了（或没发出去）：不再算在途 */
  function release(key) {
    for (const [pid, set] of pending) if (set.delete(key) && !set.size) pending.delete(pid)
  }
  function check(pid, what, exec, op = {}) {
    const prev = queues.get(pid) || Promise.resolve()
    const run = prev.catch(() => {}).then(() => checkOne(pid, what, exec, op))
    const tail = run.catch(() => {})
    queues.set(pid, tail)
    tail.then(() => { if (queues.get(pid) === tail) queues.delete(pid) })
    return run
  }
  async function checkOne(pid, what, exec, op = {}) {
    let base = baselines.get(pid)
    let started = base !== undefined // 有基线就是成片后见过的项目（Flow 项目建好就有基线）
    let show
    const readShow = async () => {
      if (show === undefined) {
        show = null
        try { show = await reader.show(pid, 2500) } catch (e) { warn(`读项目状态失败（项目 ${pid}）`, e?.message || String(e)) }
      }
      return show
    }
    if (!started) {
      await readShow()
      // 还没开工，或首次制作还在进行（费用算首次制作，不算成片后）：不管。
      // 花生标准工作流开工后停下提问（PAUSED）只会是成片后又改一轮：首次制作不会停下提问，这时就算成片后
      const releasedPause = show && show.production_started && show.state === 'PAUSED' && !show.session
      if (show && !releasedPause && (!show.production_started || show.state !== 'READY')) return { kind: 'allow' }
      started = Boolean(show)
    }
    // 先报价只管标准版成片后的修改；Flow 项目整条按建项目时同意的预估花，只过累计上限
    const quoting = Boolean(quotes) && !(await readShow())?.session
    if (quoting && quoteMode === 'ask' && !quotes.pass(op.key || `${pid}|${what}`)) return { kind: 'deny', reason: quoteReason(what, op.point ?? null) }
    const t = await total(pid)
    if (t !== null && base === undefined && started) { base = t; baselines.set(pid, t) }
    const n = limit()
    const after = t !== null && base !== undefined ? Math.max(0, Math.round((t - base) * 100) / 100) : null
    const inflight = pending.get(pid)?.size || 0
    if (after !== null && after < n && !inflight) {
      hold(pid, op.holdKey)
      return quoting && quoteMode === 'state' ? { kind: 'allow', note: spentNote(what, op.point ?? null) } : { kind: 'allow' }
    }
    const question = after === null
      ? `暂时读不到这个项目的花费，可能已达到免问询额度 ${n} 花生米。继续让花生改吗？`
      : inflight && after < n
        ? `这个项目成片后已花 ${after} 花生米（免问询额度 ${n}），另有 ${inflight} 个修改刚发出、花费还没算进来。再让花生改这一个吗？`
        : n > 0
        ? `这个项目成片后已花 ${after} 花生米，达到免问询额度 ${n}。继续让花生改吗？`
        : `免问询支付已关闭。这个项目成片后已花 ${after} 花生米，继续让花生改吗？`
    const yes = { label: n > 0 ? `继续（再给 ${n} 花生米额度）` : '继续（只这一次）', description: '这次修改照常发给花生，按用量扣花生米' }
    const no = { label: '先停下', description: '不发这次修改，agent 停下来等你' }
    const r = await ask({ id: 'huasheng-release-spend', header: '花生米', question, detail: `这次：${what}。成片后的修改按用量扣花生米，事先没有报价。`, yes, no }, exec)
    if (r.kind === 'yes') {
      // 只因为有在途的修改才问的：额度没到，不重置基线
      if (t !== null && !(inflight && after !== null && after < n)) baselines.set(pid, t)
      hold(pid, op.holdKey)
      return { kind: 'allow' }
    }
    const spent = after === null ? '读不到这个项目成片后花了多少' : `这个项目成片后已花 ${after} 花生米`
    const head = r.kind === 'unavailable'
      ? `${spent}，${n > 0 ? `达到免问询额度 ${n}` : '免问询支付已关闭'}，又没法弹窗问用户，这次修改没有发出。`
      : r.kind === 'cancel' ? `用户关掉了是否继续花花生米的询问，这次修改没有发出。${spent}。`
        : `用户选择先停下，这次修改没有发出。${spent}。${CUSTOM(r)}`
    return { kind: 'deny', reason: `${head}停下，用一两句话告诉用户已花多少，等用户决定；不要换别的工具重试。用户要继续时再调一次，会重新询问。` }
  }
  return { check, view, release }
}

/** agent 想改免问询支付时的拒绝说明（守卫和工具共用） */
export const PAY_SETTINGS_DENY = '免问询支付的开关和额度只能由用户本人在界面上改，agent 不能改（插件工具、命令行、改文件都会被拦下），这次没有执行。用户想改时，请他在左侧栏「花生AI」首页（插件设置）里改；改之前按现在的设置继续。'

/**
 * dsh 工具 huasheng_payment_settings：只读。开关和额度只由用户在「花生AI」首页改（/home/autopay，要浏览器同源请求），
 * agent 带了 set 或 enabled / limit 一律拒绝；守卫里另有一道（paySettingReason）。
 */
export function paymentToolDef({ settings }) {
  const valueSchema = {
    type: 'object',
    properties: {
      enabled: { type: 'boolean' },
      limit: { type: 'integer' },
      chosen: { type: 'boolean' },
      effective_limit: { type: 'integer' },
      note: { type: 'string' },
    },
    required: ['enabled', 'limit', 'chosen', 'effective_limit', 'note'],
    additionalProperties: false,
  }
  return {
    name: PAYMENT_TOOL,
    description:
      '读取花生的「免问询支付」设置（只读）：开启时，单次报价不超过额度、成片后累计修改不超过额度的花费由 agent 直接做，超过先问用户；关闭时花钱的步骤都先问用户。' +
      ' 开关和额度只能由用户本人在左侧栏「花生AI」首页改，agent 不能改。',
    parameters: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['get'], description: 'get 读当前设置' } },
      additionalProperties: false,
    },
    output: {
      schema: valueSchema,
      render: (_args, v) => [{ type: 'text', text: `当前：${settingsLine(v)}。${v.note}` }],
    },
    async execute(args) {
      if (paySettingReason({ name: PAYMENT_TOOL, arguments: args })) throw new Error(PAY_SETTINGS_DENY)
      const s = settings.get()
      return { enabled: s.enabled, limit: s.limit, chosen: s.chosen, effective_limit: effectiveLimit(s), note: '开关和额度只能由用户在左侧栏「花生AI」首页改。' }
    },
  }
}

// ---------- 守卫：agent 不能改免问询支付 ----------
// 能改到它的地方：本插件的工具（set）、状态目录的 settings.json、首页的 /home/autopay 路由、配置里的 confirmThreshold（默认额度）。
// 命令行和文件修改检查用于减少误操作，不能代替本机文件权限。

const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'multi_edit', 'apply_patch', 'str_replace_editor'])
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 文本里是不是碰到了免问询支付的存放处：settings.json（状态目录下）、/home/autopay 路由、confirmThreshold */
function touchesPay(text, settingsFile) {
  if (/confirmThreshold|home\/autopay/i.test(text)) return true
  if (!/settings\.json/i.test(text)) return false
  const dir = String(settingsFile || '').replace(/[\\/]settings\.json$/i, '')
  return /dsh-huasheng|DSH_HUASHENG_STATE_DIR/i.test(text) || (dir.length > 1 && new RegExp(reEsc(dir)).test(text))
}

const strings = (v, out = []) => {
  if (typeof v === 'string') out.push(v)
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out)
  return out
}

/**
 * 最终守卫里的一道：agent 想改免问询支付就拒绝（不交给人审批），返回拒绝说明；无关的调用返回 undefined。
 * - huasheng_payment_settings：只放行不带 enabled / limit 的 get
 * - shell：命令里提到 settings.json（状态目录下）、/home/autopay、confirmThreshold
 * - 写文件：写的是 settings.json（状态目录下）；或改 yml / json 配置时内容提到 confirmThreshold
 */
export function paySettingReason(exec, { settingsFile = '' } = {}) {
  const name = exec?.name
  const a = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  if (name === PAYMENT_TOOL) {
    const readOnly = (a.action === undefined || a.action === 'get') && a.enabled === undefined && a.limit === undefined
    return readOnly ? undefined : PAY_SETTINGS_DENY
  }
  if (SHELL_TOOLS.has(name)) return touchesPay(shellText(exec), settingsFile) ? PAY_SETTINGS_DENY : undefined
  if (FILE_WRITE_TOOLS.has(name)) {
    const path = String(a.file_path ?? a.path ?? '')
    const all = strings(a).join('\n')
    if (/settings\.json$/i.test(path) && touchesPay(path, settingsFile)) return PAY_SETTINGS_DENY
    if (settingsFile && path && path === settingsFile) return PAY_SETTINGS_DENY
    if (!path && touchesPay(all, settingsFile)) return PAY_SETTINGS_DENY // apply_patch 这类：路径在补丁文本里
    if (/\.(ya?ml|json)$/i.test(path) && /confirmThreshold/i.test(all)) return PAY_SETTINGS_DENY
  }
  return undefined
}
