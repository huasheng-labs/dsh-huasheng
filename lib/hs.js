// 调 hs（花生命令行）的一层：子进程跑 `hs <命令> --json`，把输出整理成右侧花生面板要的形状。
// 这里不碰花生接口本身，接口、登录、限流、续跑都在 hs 里。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/**
 * 告诉 hs 是谁在用它：新版 hs 把它写进请求 UA 末尾（client=dsh），统计业务量时分得出 DSH 来的请求。
 * 旧版 hs 不认这个变量，忽略即可。配置的 hsEnv 可以覆盖。
 */
export const HS_CLIENT = 'dsh-huasheng'

/** 子进程环境：去掉 DSH 自己的变量和看起来像密钥的变量（与 dsh-mcp-client 的 stdio 清洗一致），再叠上配置的 hsEnv */
export function childEnv(hsEnv = {}, base = process.env) {
  const env = {}
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || k.startsWith('DSH_')) continue
    // hs 自己的变量（HS_COOKIE、HS_CREDENTIALS_FILE 等）是给 hs 的，照传；其余看起来像密钥的不传
    if (!k.startsWith('HS_') && (/KEY|PASSWORD|PASSWD|_PASS$|SECRET|TOKEN|CREDENTIAL|COOKIE|_AUTH$|^AUTH_/i.test(k) || /^(DATABASE|REDIS|MONGO\w*|AMQP)_URL$/i.test(k))) continue
    env[k] = v
  }
  for (const [k, v] of Object.entries(hsEnv || {})) if (v !== undefined && v !== null) env[k] = String(v)
  return env
}

/**
 * hsCommand 可以是字符串或数组。字符串按空白切开（如 "bun run /path/main.ts"），
 * 带空格的路径用引号括起来（如 "\"C:\\Program Files\\hs\\hs.exe\""）
 */
export function splitCommand(cmd) {
  const parts = Array.isArray(cmd) ? cmd.map(String) : [...String(cmd || 'hs').trim().matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
  return { command: parts[0] || 'hs', prefix: parts.slice(1) }
}

/** hs 的 npm 包（0.7.0 起由 @superlcr/hs 改名而来） */
export const HS_PACKAGE = '@huasheng-labs/hs'
/** @huasheng-labs/hs 按平台分的二进制包（和它的启动脚本 bin/hs.js 一致） */
const HS_BINARY_PACKAGES = {
  'darwin arm64': '@huasheng-labs/hs-darwin-arm64',
  'darwin x64': '@huasheng-labs/hs-darwin-x64',
  'linux x64': '@huasheng-labs/hs-linux-x64',
  'win32 x64': '@huasheng-labs/hs-windows-x64',
  'win32 arm64': '@huasheng-labs/hs-windows-x64',
}

/**
 * 随插件装进来的 hs 二进制（依赖 @huasheng-labs/hs，二进制在它按平台的可选依赖里）：返回可执行文件的绝对路径，找不到返回空串。
 * 直接起二进制、不经 npm 生成的 hs.cmd / node 启动脚本：Windows 上 spawn 起得来，超时也能直接结束它
 */
export function bundledHs({ platform = process.platform, arch = process.arch, from = import.meta.url, exists = existsSync } = {}) {
  const pkg = HS_BINARY_PACKAGES[`${platform} ${arch}`]
  if (!pkg) return ''
  const file = platform === 'win32' ? 'hs.exe' : 'hs'
  const tries = []
  try {
    const req = createRequire(from)
    // 二进制包是 @huasheng-labs/hs 的可选依赖：pnpm 把它放在 @huasheng-labs/hs 自己的 node_modules 旁边，从那里找
    try { tries.push(createRequire(req.resolve(`${HS_PACKAGE}/package.json`)).resolve(`${pkg}/package.json`)) } catch { /* 没装或不在这里 */ }
    try { tries.push(req.resolve(`${pkg}/package.json`)) } catch { /* 没装 */ }
  } catch { /* 找不到 */ }
  for (const p of tries) {
    const bin = join(dirname(p), 'bin', file)
    if (exists(bin)) return bin
  }
  return ''
}

/**
 * hs 安装脚本装的 hs：$HS_INSTALL_DIR，否则 $HS_HOME/bin（默认 ~/.hs/bin）。返回绝对路径，没有返回空串。
 * 桌面版 dsh 从图形界面启动时 PATH 里常常没有 ~/.local/bin，所以直接找安装目录。
 */
export function installedHs({ platform = process.platform, env = process.env, home = homedir(), exists = existsSync } = {}) {
  const file = platform === 'win32' ? 'hs.exe' : 'hs'
  const abs = (p) => typeof p === 'string' && p.trim() !== '' && (platform === 'win32' ? /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(p) : p.startsWith('/'))
  const dirs = []
  if (abs(env.HS_INSTALL_DIR)) dirs.push(env.HS_INSTALL_DIR)
  if (abs(env.HS_HOME)) dirs.push(join(env.HS_HOME, 'bin'))
  if (home) dirs.push(join(home, '.hs', 'bin'))
  for (const d of dirs) {
    const bin = join(d, file)
    if (exists(bin)) return bin
  }
  return ''
}

export class HsError extends Error {
  constructor(message, { code, exitCode, retryable } = {}) {
    super(message)
    this.name = 'HsError'
    this.code = code
    this.exitCode = exitCode
    /** hs 说这次失败重试可能就好（限流、网络、服务端暂时出错） */
    this.retryable = retryable === true
  }
}

/** 一条 `hs ... --json`：成功返回解析后的 stdout；失败抛 HsError（取 stderr 里 hs 的 {error:{code,message}}） */
/** 同时最多跑几个 hs 子进程（所有 runner 合计）；多的排队 */
const MAX_HS_PROCS = 6
/** 子进程输出最多收多少，超过就杀掉 */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024
/** 发 SIGTERM 后多久还没退就 SIGKILL */
const KILL_GRACE_MS = 5000
let running = 0
const waiting = []
function slot() {
  if (running < MAX_HS_PROCS) { running += 1; return Promise.resolve() }
  return new Promise((r) => waiting.push(r))
}
function release() {
  const next = waiting.shift()
  if (next) next()
  else running -= 1
}

export function createRunner({ hsCommand = 'hs', hsEnv = {}, cwd, spawnFn = spawn } = {}) {
  const { command, prefix } = splitCommand(hsCommand)
  const env = childEnv({ HS_CLIENT, ...hsEnv })
  return async function runHs(args, { timeoutMs = 60_000, signal, onTiming } = {}) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted')
    const queued = performance.now()
    await slot()
    const started = performance.now()
    try { return await runOne(args, timeoutMs, signal) } finally {
      release()
      onTiming?.({ queueMs: started - queued, runMs: performance.now() - started })
    }
  }
  function runOne(args, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      // 单独一个进程组：超时时连 wrapper 脚本起的子进程一起结束
      const detached = process.platform !== 'win32'
      const child = spawnFn(command, [...prefix, ...args, '--json'], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], detached })
      const out = []
      const err = []
      let size = 0
      let done = false
      let killTimer = null
      let stopped = false
      // 只停一次；SIGTERM 之后不管首进程退没退，到点都向整个进程组发 SIGKILL（组里忽略 SIGTERM 的子进程也要结束；组已经没了会报 ESRCH，忽略）
      const stop = () => {
        if (stopped) return
        stopped = true
        const kill = (sig) => { try { if (detached && child.pid) process.kill(-child.pid, sig); else child.kill(sig) } catch { try { child.kill(sig) } catch {} } }
        kill('SIGTERM')
        killTimer = setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS)
        killTimer.unref?.()
      }
      const finish = (fn) => { if (!done) { done = true; clearTimeout(timer); fn() } }
      const timer = setTimeout(() => {
        stop()
        console.warn(`[dsh-huasheng] hs ${args.slice(0, 2).join(' ')} 超过 ${Math.round(timeoutMs / 1000)} 秒，已中止`)
        finish(() => reject(new HsError(`hs ${args[0]} 超时`, { code: 'TIMEOUT' })))
      }, timeoutMs)
      signal?.addEventListener('abort', () => { stop(); finish(() => reject(signal.reason ?? new Error('aborted'))) }, { once: true })
      const collect = (list) => (c) => {
        size += c.length
        if (size > MAX_OUTPUT_BYTES) { stop(); finish(() => reject(new HsError(`hs ${args[0]} 输出太大`, { code: 'BAD_OUTPUT' }))); return }
        list.push(c)
      }
      child.stdout.on('data', collect(out))
      child.stderr.on('data', collect(err))

      child.on('error', (e) => finish(() => reject(new HsError(`启动 hs 失败：${e.message}`, { code: 'SPAWN' }))))
      const started = Date.now()
      child.on('close', (code) => finish(() => {
        const ms = Date.now() - started
        // 慢调用留个记录，方便查「面板读状态偶尔十几秒」这类问题（只记命令名和耗时，不记参数里的内容）
        if (ms > 5000) console.warn(`[dsh-huasheng] hs ${args.slice(0, 2).join(' ')} 用了 ${(ms / 1000).toFixed(1)} 秒`)
        const stdout = Buffer.concat(out).toString('utf8').trim()
        if (code === 0) {
          try { resolve(stdout ? JSON.parse(stdout) : null) } catch { reject(new HsError(`hs ${args[0]} 输出不是 JSON`, { code: 'BAD_OUTPUT', exitCode: code })) }
          return
        }
        reject(parseError(Buffer.concat(err).toString('utf8'), code))
      }))
    })
  }
}

/** stderr 里可能先有几行事件（hs.export_started 等），取最后一个带 error 的 JSON 对象 */
export function parseError(stderr, exitCode) {
  const text = String(stderr || '')
  const candidates = []
  for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) candidates.push(i)
  for (const i of candidates) {
    try {
      const v = JSON.parse(text.slice(i))
      if (v && v.error) return new HsError(String(v.error.message || v.error.code || 'hs 出错'), { code: v.error.code, exitCode, retryable: v.error.retryable })
    } catch { /* 不是从这里开始的完整 JSON */ }
  }
  const line = text.split('\n').map((l) => l.trim()).filter(Boolean).pop() || `hs 退出码 ${exitCode}`
  return new HsError(line.slice(0, 300), { exitCode })
}

// ---------- hs 输出 → 面板形状 ----------

const SCENE_TYPE = { 'b-roll': '素材', 'b-roll+mg': '素材 + 动画', mg: '动画', motion: '动画' }
const COST_NAMES = { clip: '素材分镜', mg: '动画', tts: '配音', vertical_frame: '竖版画框', fast_pass: '快速通道' }
const FREE_LABEL = { limited_time: '限时免费', member: '会员免费' }
const kv = (list) => (Array.isArray(list) ? list : []).map((x) => ({ label: String(x.label), value: String(x.value) }))

/** `hs plan show --json` → 面板的完整规划书（文案不截断） */
export function planView(p) {
  if (!p || !Array.isArray(p.scenes)) return null
  const motions = Array.isArray(p.motions) ? p.motions : []
  let shotNo = 0
  const scenes = p.scenes.map((s, i) => {
    const shots = Array.isArray(s.shots) ? s.shots : []
    const shotList = shots.map((sh) => ({ no: ++shotNo, script: String(sh.script || '').trim(), mg: sh.mg === true, ...pinMarks(sh) }))
    return {
      no: i + 1,
      title: String(s.title || s.id || `场景${i + 1}`),
      type: String(s.type || ''),
      typeLabel: SCENE_TYPE[s.type] || String(s.type || ''),
      shots: shots.length,
      mgShots: shotList.filter((x) => x.mg).length,
      script: shotList.map((x) => x.script).join(''),
      shotList,
      design: s.design ? String(s.design).trim() : '',
      motions: motions.filter((m) => m.scene_id === s.id).map((m) => ({
        visual: String(m.visual || ''), intent: String(m.intent || ''),
        from: Number(m.start_shot) || 0, to: Number(m.end_shot) || Number(m.start_shot) || 0,
      })),
      ...(s.mg_description ? { mg: String(s.mg_description) } : {}),
    }
  })
  const card = p.source === 'project_card'
  const stats = p.statistics || {}
  const frames = planFrames(p, scenes)
  // pinned 模式：还在「素材: 待填」的分镜（按分镜号说；没有分镜层的卡片按句、老规划书一句就是一个分镜）
  const toFill = frames ? frames.filter((f) => f.toFill).map((f) => `分镜 ${f.no}`)
    : scenes.flatMap((s) => s.shotList.filter((x) => x.toFill).map((x) => (card ? `第 ${x.no} 句` : `分镜 ${x.no}`)))
  return {
    source: String(p.source || ''),
    version: Number(p.version) || 0,
    planHash: String(p.plan_hash || ''),
    runId: String(p.run_id || ''),
    confirmed: p.confirmed === true,
    notice: p.notice ? String(p.notice) : '',
    sceneCount: scenes.length,
    shotCount: Number(stats.shot_count) || shotNo,
    totalWords: Number(stats.total_words) || 0,
    motionCount: motions.length,
    settings: kv(p.settings?.basic),
    style: kv(p.settings?.style),
    // 老规划书（tool_args）的需求正文是 agent 写的成片需求文档；卡片的 requirements 是卡片摊成的文字，面板已逐项展示，不重复
    requirements: card ? String(p.settings?.requirements || '') : String(p.requirements || ''),
    // 新版标准版：分镜数（网页上的「分镜N」）；没有分镜层的规划书为 0，shotCount 就是分镜数
    frameCount: frames ? frames.length : 0,
    toFill,
    scenes: frames ? scenes.map((s, i) => ({ ...s, frameList: frames.filter((f) => f.scene === p.scenes[i].id).map(({ scene, ...f }) => f) })) : scenes,
  }
}

/** pinned 模式的两个分镜标记（hs 只在为真时带出）：pinned = 绑了用户指定的素材，花生不会换；to_fill = 规划时的「素材: 待填」 */
const pinMarks = (x) => ({ ...(x && x.pinned === true ? { pinned: true } : {}), ...(x && x.to_fill === true ? { toFill: true } : {}) })

/**
 * 规划书卡片的分镜层（hs plan show 的 frames）→ 每个分镜带它那几句。
 * 卡片里的 shots 是句子；frames 才是网页上的「分镜N」：素材分镜一句，动画分镜是动画盖住的连续几句。
 * 分镜要按顺序盖满全部句子，否则返回 null，面板退回逐句列。
 */
function planFrames(p, scenes) {
  if (!Array.isArray(p.frames) || !p.frames.length) return null
  const lines = scenes.flatMap((s, i) => s.shotList.map((x) => ({ scene: p.scenes[i].id, no: x.no, script: x.script, pinned: x.pinned, toFill: x.toFill })))
  let next = 1
  const out = []
  for (const f of p.frames) {
    const a = Number(f.start_shot) || 0
    const b = Number(f.end_shot) || a
    if (a !== next || b < a || b > lines.length) return null
    const own = lines.slice(a - 1, b)
    out.push({
      no: Number(f.no) || out.length + 1,
      scene: own[0].scene,
      kind: f.kind === 'motion' ? 'motion' : 'footage',
      layout: f.kind === 'motion' ? String(f.layout || '') : '',
      intent: f.kind === 'motion' ? String(f.intent || '') : '',
      lines: own.map((x) => x.script),
      // 锁定要整个分镜的句子都锁定；有一句待填，这个分镜就待填
      ...(own.every((x) => x.pinned) ? { pinned: true } : {}),
      ...(own.some((x) => x.toFill) ? { toFill: true } : {}),
    })
    next = b + 1
  }
  return next === lines.length + 1 ? out : null
}

/** hs 规划书 JSON 里还在「素材: 待填」的分镜（面板和守卫的说法一致）；读不出时为空 */
export const toFillOf = (p) => (planView(p)?.toFill || [])

/** `plan show --cost` 的 cost → 面板价格 */
export function costView(c, plan) {
  if (!c) return null
  return {
    point: Number(c.estimate) || 0,
    confirmed: (c.awaiting_approval === false && c.is_latest !== false) || plan?.confirmed === true,
    awaiting: c.awaiting_approval === true,
    planHash: String(c.cost_plan_hash || c.plan_hash || ''),
    items: (Array.isArray(c.items) ? c.items : []).map((x) => ({
      name: COST_NAMES[x.type] || String(x.type),
      count: Number(x.count) || 0,
      listPoint: Number(x.list_point) || 0,
      point: Number(x.point) || 0,
      ...(FREE_LABEL[x.free_reason] ? { label: FREE_LABEL[x.free_reason] } : {}),
      ...(x.voice ? { voice: String(x.voice) } : {}),
    })),
  }
}

/** 新版标准版确认时，hs 给每道待答问题的回答（照抄花生网页） */
export const CONFIRM_REPLY = '确认当前创作规划方案，开始制作'

/** hs 状态 → 面板阶段 */
export function phaseOf(show, cost) {
  switch (show?.state) {
    case 'QUEUED':
    case 'PLANNING':
      // 确认后到花生开跑之间、成片后改动的这一轮，hs 也报 QUEUED / PLANNING；已开工或已付费就算制作中。
      // Flow 项目（带 session）的 production_started 只表示成片已有内容，照 hs 的状态显示
      if (show.session) return 'planning'
      return show.production_started === true || cost?.confirmed ? 'producing' : 'planning'
    case 'PAUSED':
      // 规划书已出、还没扣费，这一问就是「要不要照此制作」：和 PLAN_READY 一样等确认
      return show.has_plan && !show.production_started && cost?.awaiting ? 'awaiting_confirm' : 'waiting_answer'
    case 'PLAN_READY': return 'awaiting_confirm'
    case 'PRODUCING': return 'producing'
    case 'READY': return 'done'
    default: return 'failed'
  }
}

const runStartOf = (show) => {
  const tasks = Array.isArray(show?.session?.tasks) ? show.session.tasks : []
  const at = tasks.filter((t) => t && t.status === 'running').map((t) => Number(t.started_at) || 0).filter((x) => x > 0)
  return at.length ? Math.min(...at) : 0
}

/** `project show` + `plan show --cost` → 面板状态 */
export function statusView(show, planJson, siteBase) {
  const plan = planView(planJson)
  const cost = costView(planJson?.cost, plan)
  const phase = phaseOf(show, cost)
  const qs = Array.isArray(show?.pending_questions) ? show.pending_questions : []
  return {
    pid: String(show.pid),
    name: String(show.name || ''),
    state: String(show.state || ''),
    phase,
    working: show.state === 'QUEUED' || show.state === 'PLANNING' || show.state === 'PRODUCING',
    stateMessage: String(show.reason || ''),
    etaS: Number(show.eta_s) || 0,
    aspectRatio: String(show.aspect_ratio || ''),
    clipCount: Number(show.clip_count) || 0,
    // 新版标准版的 clip 是一句口播，不是一个分镜：进度、计数要说「句」
    sentences: Boolean(plan && plan.frameCount),
    clipsReady: Number(show.clips_ready) || 0,
    // 最近一轮的 run_id：成片后换素材、改配音这类修改不改变分镜数，只能靠「又跑了一轮」察觉
    runId: String(show.run_id || ''),
    plan,
    cost,
    pinnedFootage: show.pinned_footage === true,
    ask: qs.length ? { questions: qs.map((q) => ({ question: String(q.question || ''), options: (q.options || []).map(String) })) } : null,
    // 新版标准版：规划书已出又有待答问题时，确认会把每道题都答成 CONFIRM_REPLY（和花生网页一致），面板要把题列出来。
    // 老规划书的批准本身就是那道待答问题，不另列
    confirmAnswers: phase === 'awaiting_confirm' && plan && plan.source === 'project_card' && qs.length ? CONFIRM_REPLY : '',
    error: phase === 'failed' ? String(show.reason || '') : null,
    url: projectUrl(show, siteBase),
    // Flow（Pro 工作流）项目：没有规划书和分镜，制作中会打开卡片；面板换成卡片视图
    flow: Boolean(show.session && typeof show.session === 'object'),
    openViews: Array.isArray(show.open_views) ? show.open_views.map(String) : [],
    // 工作流停在一句话上等用户回（比如在对话里报了价、问「开始吗」），没有卡片也没有选择题
    // 工作流已经出了一版成片、但花生最后一句说还在收尾（重出、重烤、等视频出来再审片）：别当成做完了
    stillWorking: show.state === 'READY' && Boolean(show.session) && /正在|重出|重烤|重做|等[^。]{0,12}(出来|出齐|好了)|稍等|马上|接着(改|做)|复核|复审/.test(String(show.last_message || '')),
    // 工作流的会话在跑（这一轮在回复，或后台任务还在做）：状态可能还是 READY / PAUSED，面板照样显示「在做」
    flowRunning: Boolean(show.session && typeof show.session === 'object' && (show.session.state === 'running' || show.session.active_turn_id)),
    // 花生停下来等用户（卡片、提问、一句话）
    awaitingInput: show.awaiting_input === true,
    // 这一段制作从什么时候开始（毫秒）：工作流取还在跑的后台任务里最早的 started_at；拿不到为 0，面板用自己第一次看到的时间
    runStartedAt: runStartOf(show),
    awaitingText: show.awaiting_input === true && !(Array.isArray(show.open_views) && show.open_views.length) && !qs.length ? String(show.last_message || '') : '',
  }
}

/** 项目页地址：配置了站点（如 hsEnv.HS_HOST）就用它，否则用 hs 给的 project_url */
export function projectUrl(show, siteBase) {
  if (siteBase) {
    try { return `${new URL(siteBase).origin}/video/${show.pid}` } catch { /* 用 hs 的 */ }
  }
  return String(show.project_url || '')
}

/** `chat history --json` 的 runs → 面板「与花生的对话」（正序，老的在上） */
export function chatView(hist) {
  // Flow 项目的历史是会话事件（entries）：按 run_id 拼成一轮一轮
  if (Array.isArray(hist?.entries) && !Array.isArray(hist?.runs)) return flowChatView(hist.entries)
  const runs = Array.isArray(hist?.runs) ? hist.runs : []
  return runs.slice().reverse().map((r) => ({
    runId: String(r.run_id || ''),
    at: Number(r.created_at) || 0,
    first: r.first_run === true,
    text: String(r.message || ''),
    ...(r.brief ? {
      script: String(r.brief.script || ''),
      preference: String(r.brief.preference || ''),
      projectType: String(r.brief.project_type || ''),
      voice: String(r.brief.voice || ''),
    } : {}),
    replies: (r.replies || []).map(String),
    asks: (r.questions || []).map((q) => ({ question: String(q.question || ''), options: (q.options || []).map(String) })),
    planVersion: Number(r.plan_version) || 0,
    error: r.error ? String(r.error) : null,
    ended: r.finished === true,
    cost: Number(r.user_cost) || 0,
  }))
}

/** Flow 会话事件 → 和标准版同样形状的对话（用户这轮说了什么、Flow 回了什么、问了什么），老的在前 */
export function flowChatView(entries) {
  const runs = []
  const byId = new Map()
  for (const e of entries) {
    const id = String(e?.run_id || '')
    if (!id) continue
    let r = byId.get(id)
    if (!r) {
      r = { runId: id, at: 0, first: false, text: '', replies: [], asks: [], planVersion: 0, error: null, ended: false, cost: 0 }
      byId.set(id, r)
      runs.push(r)
    }
    const text = String(e.text || '')
    // 平台发起的轮次（后台任务回报、交接）的输入是 hs 的英文说明，不是谁说的话：不显示成一条消息
    if (e.event === 'turn.started') { r.origin = String(e.origin || ''); r.text = r.origin === 'user' || r.origin === 'queue' || !r.origin ? text : '' }
    else if (e.event === 'assistant.text' && text.trim()) r.replies.push(text)
    else if (e.event === 'ask.opened') {
      for (const q of Array.isArray(e.questions) ? e.questions : []) r.asks.push({ question: String(q.question || ''), options: (q.options || []).map(String) })
    } else if (e.event === 'view.open') r.replies.push('（在右侧打开了一张卡片）')
    else if (e.event === 'turn.ended') { r.ended = true; if (e.status === 'error') r.error = text || '本轮出错' }
  }
  // 平台发起的轮次（后台任务通知、交接）不是谁说的话，不单独成一轮
  const out = runs.filter((r) => r.text || r.replies.length || r.asks.length)
  const first = out.find((r) => r.text)
  if (first) first.first = true
  return out
}

/** `clip ls --json` → 分镜预览（每个 clip 一段已渲染的预览，带配音；字幕不在片段里，按 cues 另叠；新版标准版的 clip 是一句，frame 是它所在的分镜号） */
export function clipsView(list) {
  const clips = Array.isArray(list?.clips) ? list.clips : []
  return clips.map((c) => ({
    no: Number(c.idx) || 0,
    ...(Number(c.frame_no) > 0 ? { frame: Number(c.frame_no) } : {}),
    video: String(c.preview_url || c.video_url || ''),
    rendered: Boolean(c.preview_url),
    cover: String(c.cover || ''),
    text: String(c.content || '').replace(/\s+/g, ''),
    duration: Number(c.duration_s) || 0,
    health: String(c.health || ''),
    // 用户自己的素材：1 = 用户换上的本地素材，3 = 花生从用户素材里选的
    ...(Number(c.clip_from) === 1 || Number(c.clip_from) === 3 ? { own: true } : {}),
    ...pinMarks(c),
    // 这一句的字幕（时间从这一句开头算）：合成片段里没有字幕，面板按它叠字
    cues: parseSrt(c.srt),
  }))
}

function srtSeconds(raw) {
  const m = String(raw || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/)
  if (!m) return NaN
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) + Number(m[4].padEnd(3, '0')) / 1000
}

/** SRT 文本 → [{ start, end, text }]（秒）。解析不了的条目跳过 */
export function parseSrt(raw) {
  const cues = []
  for (const block of String(raw || '').replace(/\r/g, '').trim().split(/\n\s*\n/)) {
    const lines = block.split('\n')
    const at = lines.findIndex((x) => x.includes('-->'))
    if (at < 0) continue
    const [a, b] = lines[at].split('-->')
    const start = srtSeconds(a)
    const end = srtSeconds(b)
    const text = lines.slice(at + 1).join('\n').trim()
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && text) cues.push({ start, end, text })
  }
  return cues
}

const HEX = /^#[0-9a-f]{6}$/i
/**
 * `clip ls --json` 的 subtitle → 预览叠字用的开关和样式。
 * 旧版 hs 没有这个字段：按默认的白字黑边、开着显示（和 hs 的默认一致）。
 * 描边粗细不用：导出固定用同一档描边，项目里存的值也不统一。
 */
export function subtitleView(list) {
  const s = list && typeof list.subtitle === 'object' && list.subtitle ? list.subtitle : {}
  const size = Number(s.size)
  return {
    on: s.on !== false,
    size: size > 0 ? size : 42,
    color: HEX.test(String(s.color || '')) ? s.color : '#FFFFFF',
    outline: HEX.test(String(s.outline_color || '')) ? s.outline_color : '#000000',
  }
}

/**
 * `clip ls --json` 的 bgm → 预览跟播的整片 BGM（旧版 hs 没有这个字段、项目没有 BGM 时返回 null）。
 * 口径跟导出一致（hs 那边照抄的导出规则）：从整片 0 秒放到结尾，从曲子的 start 秒起播，循环也从 start 秒起；
 * volume 是 0～1（导出按 bgm_volume / 100 混，配音另按 voice_volume / 100）。
 */
export function bgmView(list) {
  const b = list && list.bgm
  if (!b || typeof b !== 'object') return null
  const url = String(b.url || '')
  if (!/^(https?:)?\/\//i.test(url)) return null
  const vol = Number(b.volume)
  const duration = Math.max(0, Number(b.duration_s) || 0)
  const start = Math.max(0, Number(b.start_s) || 0)
  return {
    url,
    name: String(b.name || ''),
    volume: Number.isFinite(vol) ? Math.max(0, Math.min(1, vol / 100)) : 0.3,
    start: duration && start >= duration ? 0 : start,
    duration,
  }
}

/**
 * `clip ls --json` 的 frames → 分镜层（新版标准版才有，老项目返回 null）。
 * 分镜是一句或几句共用的一个画面：素材分镜一句，动画分镜是一个动画盖住的连续几句。clips 是句子位置（从 1 起）。
 */
export function framesView(list) {
  const frames = Array.isArray(list?.frames) ? list.frames : null
  if (!frames) return null
  return frames.map((f) => ({
    no: Number(f.no) || 0,
    kind: f.kind === 'motion' ? 'motion' : 'footage',
    clips: (Array.isArray(f.clips) ? f.clips : []).map(Number).filter((n) => n > 0),
    ...(f.motion_id !== undefined ? { motionId: String(f.motion_id) } : {}),
    ...(f.layout ? { layout: String(f.layout) } : {}),
  })).filter((f) => f.no > 0 && f.clips.length)
}

/**
 * `mg ls --json` → MG 动画层。分镜预览不含动画，播放器按这里盖上去。
 * 一律用 mp4（`url`）：实测 overlay 的 webm 也是整帧不透明、自带背景，和 mp4 画面一样，
 * 而 webm 解码起播更慢，动画会比画面晚出现。动画从 start_clip 开头起、覆盖到 end_clip 结尾（clip 位置从 1 起）。
 * 只取可见、已成片的。新版标准版的动画就是一个分镜的画面（mode=full_frame），frame 是它的分镜号。
 */
export function motionsView(list) {
  const ms = Array.isArray(list?.motions) ? list.motions : []
  return ms
    .filter((m) => m && m.visible !== false && Number(m.state) === 2)
    .map((m) => ({
      id: String(m.id ?? ''),
      mode: m.mode === 'full_frame' ? 'full' : 'overlay',
      from: Number(m.start_clip) || 0,
      to: Number(m.end_clip) || Number(m.start_clip) || 0,
      ...(Number(m.frame_no) > 0 ? { frame: Number(m.frame_no) } : {}),
      video: String(m.url || m.overlay_url || ''),
      cover: String(m.cover || ''),
    }))
    .filter((m) => m.from > 0 && m.video)
}

/**
 * 编辑前最近一次读到的「clip 位置 → 分镜」对照（来自 `clip ls --json` 或 MCP list_clips 的结果）。
 * 新版标准版返回 { sentences: true, of: Map(clip 位置 → { frame, k, n }) }（k 是分镜里的第几句，n 是这个分镜共几句）；
 * 老项目返回 { sentences: false }；读不出返回 null。
 */
export function frameIndex(list) {
  if (!list || !Array.isArray(list.clips)) return null
  const frames = Array.isArray(list.frames) ? list.frames.map((f) => ({ no: Number(f.no), clips: (f.clips || []).map(Number) }))
    : Array.isArray(list.shots) ? list.shots.map((f) => ({ no: Number(f.shot), clips: (f.clips || []).map(Number) })) : null
  if (!frames) return { sentences: false }
  const of = new Map()
  for (const f of frames) f.clips.forEach((c, i) => of.set(c, { frame: f.no, k: i + 1, n: f.clips.length }))
  return { sentences: true, of }
}

/**
 * 编辑工具的 clip 参数 → 时间线上的说法。hs 的 clip 位置是一个 clip：老项目一个 clip 就是一个分镜（「第 N 镜」）；
 * 新版标准版一个 clip 是一句，网页上只有分镜号，所以换算成「分镜 N」（分镜有几句时加「第 k 句」）。
 * index 是编辑前最近一次的对照（frameIndex）；没有对照时说「第 N 句」，不冒充分镜号。
 */
export function clipLabel(clip, index) {
  if (!clip) return ''
  const n = Number(clip)
  if (index && index.sentences === false) return `第 ${n} 镜`
  const at = index && !index.stale && index.of && index.of.get(n)
  if (!at) return `第 ${n} 句`
  return at.n > 1 ? `分镜 ${at.frame} 第 ${at.k} 句` : `分镜 ${at.frame} `
}

/** 会改变句子位置的编辑：做完后旧的「clip 位置 → 分镜」对照作废 */
export const STRUCTURAL_EDITS = new Set(['add', 'remove', 'split', 'merge'])

/** 对照作废但项目类型（分镜 / 老项目）还算数：老项目照样说「第 N 镜」，新版标准版说「第 N 句」直到重新读到对照 */
export function staleIndex(index) {
  if (!index) return null
  return index.sentences === false ? index : { sentences: true, stale: true }
}

/** 直接操作 → 时间线上的一句人话；不是编辑类的返回空串（读、对话、确认、导出各有别处记录）。index 见 clipLabel */
export function describeEdit(kind, a = {}, index = null) {
  const clip = clipLabel(a.clip, index)
  // 新版标准版里 clip 的增删拆合是句子级的操作（分镜由几句组成，网页上不叫「加分镜」）
  const sentence = !index || index.sentences !== false
  const words = (t) => (typeof t === 'string' && t.trim() ? `：${t.trim().slice(0, 40)}${t.trim().length > 40 ? '…' : ''}` : '')
  switch (kind) {
    case 'footage': return `换${clip}素材`
    case 'clip': {
      const what = (sentence
        ? { edit: '改口播', add: '加一句', split: '拆句', merge: '合并句子', retry: '重做', dub: '重新配音', remove: '删句' }
        : { edit: '改口播', add: '加分镜', split: '拆分镜', merge: '合并分镜', retry: '重做', dub: '重新配音', remove: '删分镜' })[a.action] || '编辑'
      return `${a.action === 'add' ? '' : clip}${what}${words(a.text)}`
    }
    case 'style': return a.preview ? '' : `改设置 ${a.setting || ''}${a.value ? ` → ${String(a.value).slice(0, 30)}` : ''}`
    case 'motion': return a.action === 'add' ? `给${clip}加动画${words(a.text)}` : `${{ edit: '改', hide: '隐藏', show: '显示' }[a.action] || ''}动画 ${a.animation || ''}${words(a.text)}`.trim()
    case 'video': return `${clip}AI 生成视频`
    case 'history': return { goto: `回到版本 ${a.version || ''}`.trim(), undo: '撤销上一步', redo: '重做上一步' }[a.action] || ''
    case 'run': return a.action === 'cancel' ? '中止花生当前的任务' : a.action === 'retry' ? '让花生重试' : ''
    case 'fast': return '开启优先处理'
    case 'fastOff': return '关闭优先处理'
    default: return ''
  }
}

// ---------- MCP 工具名与守卫 ----------
// 守卫的判定都是这里的纯函数；读 hs、拦截、请人确认在 index.js。
// 原则：能扣费的调用，拿不准就拦（fail-closed），并告诉 agent 下一步怎么做。

/** dsh-mcp-client 给 MCP 工具起的名字：mcp__<serverName>__<原名> */
export const publicName = (serverName, raw) => `mcp__${serverName}__${raw}`

/**
 * hs 的 MCP 工具名 → 入口名（hs_read / hs_write / hs_commit / hs_help / hs_job …）。
 * 任何 serverName 下的都认：用户自己在 settings 里用别的名字再挂一份 hs，守卫照样生效。
 * 0.7.0 之前的 hs（工具名 huasheng_*）返回 'legacy'，一律拒绝；不是 hs 工具返回空串。
 */
export function rawName(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return ''
  if (name.indexOf('__huasheng_', 5) > 5) return 'legacy'
  const j = name.indexOf('__hs_', 5)
  return j > 5 ? name.slice(j + 2) : ''
}

// ---------- hs 的通用入口 ----------
// hs（0.7.0 起）的视频工具是三个入口：hs_read / hs_write / hs_commit，参数 {command（规范命令名）, pid, argv}。
// hs 按 riskOf(command, flags) 只让一个入口接受一次调用，走错入口什么都不执行。
// 守卫按命令名判定：parseCall 把一次调用读成 { kind, args }，kind 是插件自己的动作类别，
// 核价、交人、成片后额度、时间线都按 kind 处理。

export const LEGACY = '这个 hs 版本太旧（工具名是 huasheng_*），dsh-huasheng 只支持 hs 0.7.0 以上，已拦下。请告诉用户升级 hs（hs upgrade 或重新安装），升级后重启 dsh 再试。'

/** 只读、或 DSH 用不上的入口：放行（hs_app_* 是卡片专用，hs 对没有界面的客户端自己会拒） */
export const HS_FREE_ENTRIES = new Set(['hs_read', 'hs_help', 'hs_job', 'hs_login', 'hs_version'])

const CARD_ONLY_TEXT = '以卡片的名义发消息（--source-view、--app-context）只能是用户在右侧花生面板的卡片上点的，已拦下。用户在对话里说过让你替他定时，按「替用户处理卡片」那几步用 hs_commit host call 点卡片；没说过就告诉用户卡片在面板里等他操作；用户说了要怎么改，就用 chat send（不带这两个参数）把要求告诉花生。'
const CARD_ONLY = CARD_ONLY_TEXT
const HUMAN_TAIL = '必须由用户本人操作。已拦下：请告诉用户要做什么，由用户自己在花生网页上操作，不要再调。'
/** 一律交给人的命令（撤不回、对外公开、改 hs 自己、和做视频无关） */
export const HUMAN_COMMANDS = {
  'project rm': `删除项目立即生效、无法恢复，${HUMAN_TAIL}`,
  'material rm': `删除素材立即生效、无法恢复，${HUMAN_TAIL}`,
  'pref rm': `删除偏好立即生效、无法恢复，${HUMAN_TAIL}`,
  'mg rm': `删除动画后不能在页面上切回，${HUMAN_TAIL}要只是不想看到它，可以用 mg hide 隐藏（可以再显示）。`,
  publish: '投稿会把视频公开发布到 B 站，不可撤销，必须由用户本人操作。已拦下：请告诉用户成片已就绪，由用户自己在花生网页上投稿。不要再调。',
  'flow rm': `删除工作流立即生效、无法恢复，${HUMAN_TAIL}`,
  'flow publish': `发布工作流会对外公开，${HUMAN_TAIL}`,
  'flow edit': `改已发布工作流的信息会进审核、对外公开，${HUMAN_TAIL}`,
  'flow shell': '在工作流容器里执行脚本可能改动文件、访问网络，和做视频无关，必须由用户本人操作。已拦下：如果用户确实要开发工作流，请他自己在终端里操作。',
  upgrade: '升级 hs 会替换本机的 hs 程序，必须由用户本人在终端里操作。已拦下，不要再调。',
  // Flow 卡片的工具（保存规划书、确认开工、换图、重做…）只由用户在面板的卡片上点，agent 不替用户点
  make: '一步做完整片会直接扣费开工，开工必须由用户批准价格。已拦下：改用 hs_write project create 建项目，花生写好规划书后用 hs_read plan confirm --estimate 读报价，再调 hs_commit plan confirm（dsh 会弹窗请用户批准）。',
}

/** 不带值的开关（其余 --x 后面跟一个值）；和 hs contract.ts 的 BOOLEAN 一致 */
const BOOL_FLAGS = new Set(('again all check live ai_mark cancel captions clear estimate fast h help json no_ai_mark no_browser no_color no_wait oldest ' +
  'manager mine resume no_install no_open verbose preview raw remove steer submit timeline undo uploads version watermark').split(' '))

/** argv → { flags（下划线键，重复的值收成数组）, pos（位置参数） } */
export function parseArgv(argv) {
  const list = Array.isArray(argv) ? argv.map(String) : []
  const flags = {}
  const pos = []
  const put = (k, v) => { flags[k] = flags[k] === undefined ? v : [].concat(flags[k], v) }
  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (!a.startsWith('--') || a === '--') { pos.push(a); continue }
    const eq = a.indexOf('=')
    const key = (eq > 0 ? a.slice(2, eq) : a.slice(2)).replace(/-/g, '_')
    if (eq > 0) put(key, a.slice(eq + 1))
    else if (i + 1 >= list.length || list[i + 1].startsWith('--')) put(key, true)
    // 和 hs（cli/args.ts）一样：开关后面紧跟字面的 true / false 时把它当成值（--estimate false 是「不报价、照常执行」）
    else if (BOOL_FLAGS.has(key)) { if (list[i + 1] === 'true' || list[i + 1] === 'false') put(key, list[++i]); else put(key, true) }
    else put(key, list[++i])
  }
  return { flags, pos }
}
const given = (flags, k) => flags[k] !== undefined && flags[k] !== false && flags[k] !== 'false'
/**
 * 开关是否打开，和 hs 一致：重复写时取最后一个（hs 的 parseArgs 后写的覆盖先写的、开关重复不报错），
 * 只认 true 和 "true"（--estimate=1、--estimate=yes 在 hs 里都是关）
 */
const on = (flags, k) => { const v = [].concat(flags[k]).at(-1); return v === true || v === 'true' }
const valuesOf = (flags, k) => (flags[k] === undefined || typeof flags[k] === 'boolean' ? [] : [].concat(flags[k]).map(String))
const firstOf = (flags, k) => valuesOf(flags, k)[0]
const jsonOr = (s) => { try { return JSON.parse(s) } catch { return s } }
/** `material add --with-caption <json|@file>` 带了理解结果（非空的值；光写 --with-caption 不算） */
const captionOf = (flags) => { const v = firstOf(flags, 'with_caption'); return typeof v === 'string' && v.trim() !== '' }
const splitIds = (list) => list.flatMap((m) => m.split(',')).map((m) => m.trim()).filter(Boolean)

/**
 * 要先经过插件核价（tools/pre-execute）的动作。最终的 guard 只放行核过的那一次调用：
 * 别的 pre-execute 监听器提前放行、跳过了核价，也越不过去。
 */
export const GATED = new Set(['confirm', 'chat', 'chatQueue', 'answer', 'video', 'style', 'fast', 'create', 'flowCreate', 'material', 'clip', 'footage', 'motion', 'card'])

/**
 * 用户在对话里有没有把工作流卡片交给 agent 定：true = 交给 agent（「你替我定」「不用问我」），false = 收回（「我自己选」），null = 没提。
 * 只看用户本人打的字；插件发的通知（以「[」开头）不算
 */
/** 一段话里报的花生米数，取最大的（「约 180 花生米」「180-240 米」）；没有返回 null */
export function pointsIn(text) {
  const nums = [...String(text || '').matchAll(/(\d+(?:\.\d+)?)\s*(?:[-～~到至]\s*(\d+(?:\.\d+)?)\s*)?(?:个)?(?:花生米|米\b|米[，。,.\s、）)]|米$)/g)]
    .flatMap((m) => [Number(m[1]), m[2] ? Number(m[2]) : NaN]).filter((x) => Number.isFinite(x))
  return nums.length ? Math.max(...nums) : null
}

export function delegatesCards(text) {
  const t = String(text || '').replace(/\s+/g, '')
  if (!t || t.startsWith('[')) return null
  // 收回：我自己来、先问我、每次都问我、别替我…
  if (/我(自己|亲自)(来)?(选|定|点|确认|决定|看|审批|批|拍板)|(别|不要|不用)(你)?替我(选|定|点|确认|决定)|卡片我(自己)?(来)?(点|选|定)|先问(一下)?我|(每次|都|还是)(要|得)?(先)?问(一下)?我|(?<![不别])(要|得)问我|需要我(来)?确认/.test(t)) return false
  // 交给 agent：你替我定、不用问我、不用审批了、全程你来推进、都交给你…
  if (/(你|agent)(来|就)?(替|帮)我(定|选|决定|拿主意|点|确认|审批|批)|你(来|自己|直接)?(定|选|决定)(吧|就行|就好)|你看着(办|选|定)|(不用|不要|无需|别|免)(再)?(问我|问了|审批|批准|请示|过问|找我|等我|让我确认)|(全程|都|一律)?(不用|不要|无需|别)(让)?我(来)?(确认|操心|管|拍板|批|审批)|都听你的|随你(定|选)?|(全权|全部|全都|都)交给你|(全程|全部)托管|确认(都|全)?交给你|(全程|后面|之后|接下来|剩下的|后续)(都|全)?(由)?你(来)?(推进|做|处理|搞定|负责|安排|决定|定|操作|拍板|弄)|你(全权|全程)(推进|处理|决定|负责|搞定)?/.test(t)) return true
  return null
}

const CLIP_ACTIONS = { 'clip edit': 'edit', 'clip add': 'add', 'clip split': 'split', 'clip merge': 'merge', 'clip retry': 'retry', 'clip dub': 'dub', 'clip rm': 'remove' }
const MOTION_ACTIONS = { 'mg add': 'add', 'mg edit': 'edit', 'mg hide': 'hide', 'mg show': 'show' }
const HISTORY_ACTIONS = { 'history goto': 'goto', 'history undo': 'undo', 'history redo': 'redo' }

/**
 * 一次 hs 工具调用 → { entry, command, kind, args } 或 { human }。
 * kind 为空串表示守卫不管（只读、撤得回又不扣费）。args 是插件关心的参数（pid、口播、clip 号…）。
 * 一律交给人：HUMAN_COMMANDS、旧版 hs、hs_commit 里不认识的命令、不认识的入口。
 */
export function parseCall(name, input = {}) {
  const entry = rawName(name)
  if (!entry) return null
  if (entry === 'legacy') return { entry, human: LEGACY }
  const a = input && typeof input === 'object' ? input : {}
  const command = typeof a.command === 'string' ? a.command.trim().replace(/\s+/g, ' ') : ''
  const { flags, pos } = parseArgv(a.argv)
  const pidRaw = a.pid ?? firstOf(flags, 'pid') ?? (command === 'project show' || command === 'project rm' ? pos[0] : undefined)
  const base = pidRaw !== undefined ? { pid: String(pidRaw) } : {}
  const out = (kind, args = {}) => ({ entry, command, kind, args: { ...base, ...args } })
  if (HS_FREE_ENTRIES.has(entry) || entry.startsWith('hs_app_')) {
    if (entry !== 'hs_read') return out('')
    // 只读命令：时间线要认出读分镜、读项目状态
    if (command === 'clip ls') return out('clips')
    return out('')
  }
  if (entry !== 'hs_write' && entry !== 'hs_commit') return { entry, command, human: `没见过的花生工具 ${entry}，${HUMAN_TAIL}` }
  if (HUMAN_COMMANDS[command]) {
    // publish 不带 --submit 只是准备投稿（hs 判成 write）
    if (command === 'publish' && !given(flags, 'submit')) return out('')
    return { entry, command, human: HUMAN_COMMANDS[command] }
  }
  // 带 --estimate 的只是报价（hs 判成 read，走不进写入口；这里兜一下）
  if (on(flags, 'estimate')) return out('')
  switch (command) {
    case 'plan confirm': return out('confirm')
    case 'chat send':
      // 以卡片的名义发消息只能是用户在卡片上点的（面板转发），agent 不能冒充
      if (given(flags, 'source_view') || given(flags, 'app_context')) return { entry, command, human: CARD_ONLY }
      return out('chat', { request: pos.join(' '), attachments: valuesOf(flags, 'attach'), ...(typeof a.cwd === 'string' && a.cwd ? { cwd: a.cwd } : {}), ...(given(flags, 'clip') ? { clip: firstOf(flags, 'clip') } : {}), ...(given(flags, 'delivery') || given(flags, 'mode') ? { delivery: firstOf(flags, 'delivery') ?? firstOf(flags, 'mode') } : {}) })
    case 'chat answer': return out('answer', { answers: pos, ...(given(flags, 'video_generation') ? { video_generation: jsonOr(firstOf(flags, 'video_generation')) } : {}) })
    case 'video generate': return out('video', { clip: firstOf(flags, 'clip'), video_generation: jsonOr(firstOf(flags, 'spec') ?? '{}') })
    case 'style': return pos.length >= 2
      ? out('style', { setting: pos[0], value: pos.slice(1).join(' '), ...(on(flags, 'preview') ? { preview: true } : {}) })
      : out('')
    case 'fast on': return out('fast')
    case 'fast off': return out('fastOff')
    case 'project create':
      if (given(flags, 'flow')) return out('flowCreate', { flow: firstOf(flags, 'flow') ?? '' })
      return out('create', { material: splitIds(valuesOf(flags, 'material')), script: firstOf(flags, 'script') || '', preference: firstOf(flags, 'preference') || '', ...(typeof a.cwd === 'string' && a.cwd ? { cwd: a.cwd } : {}) })
    case 'material add': {
      // 这几个参数会改变报价（--again 重新导入照收解析费），核价时原样带上
      const est = [...(on(flags, 'again') ? ['--again'] : []), ...(firstOf(flags, 'duration') ? ['--duration', firstOf(flags, 'duration')] : []), ...(firstOf(flags, 'name') ? ['--name', firstOf(flags, 'name')] : [])]
      return out('material', { material: [...splitIds(pos), ...valuesOf(flags, 'url')], ...(captionOf(flags) ? { caption: true } : {}), ...(est.length ? { estimateArgs: est } : {}), ...(typeof a.cwd === 'string' && a.cwd ? { cwd: a.cwd } : {}) })
    }
    // --file 换上用户自己的素材：hs 0.7.0 说明这一步不扣费（上传后等花生处理）
    case 'clip pick': return out('footage', { clip: pos[0] ?? firstOf(flags, 'clip'), ...(given(flags, 'file') ? { file: true } : {}) })
    case 'export': return out('export', { out: firstOf(flags, 'out') || '' })
    case 'chat retry': return out('run', { action: 'retry' })
    case 'task stop': return out('run', { action: 'cancel', task: pos[0] || '' })
    case 'host call': return out('card', { view: firstOf(flags, 'view') || '', name: firstOf(flags, 'name') || '' })
    // 改写排队中的消息：等花生停下才送达，可能正好落在「开始吗」上，按消息核
    case 'chat queue': return given(flags, 'text') || given(flags, 'steer')
      ? out('chatQueue', { request: firstOf(flags, 'text') ?? '', ...(typeof a.cwd === 'string' && a.cwd ? { cwd: a.cwd } : {}) })
      : out('')
  }
  if (CLIP_ACTIONS[command]) return out('clip', { action: CLIP_ACTIONS[command], clip: pos[0] ?? firstOf(flags, 'clip'), text: firstOf(flags, 'text') || '' })
  if (MOTION_ACTIONS[command]) {
    const action = MOTION_ACTIONS[command]
    return out('motion', { action, ...(action === 'add' ? { clip: firstOf(flags, 'clip') } : { animation: pos[0] || '' }), text: action === 'add' ? pos.join(' ') : pos.slice(1).join(' ') })
  }
  if (HISTORY_ACTIONS[command]) return out('history', { action: HISTORY_ACTIONS[command], version: pos[0] || '' })
  // hs_commit 里没认出来的命令（hs 新加的、写法不对的）默认交给人；hs_write 里其余的都撤得回、不扣费
  if (entry === 'hs_commit') return { entry, command, human: `hs ${command || '（没写命令）'} 会扣费、公开或删除，插件不认识这条命令，${HUMAN_TAIL}` }
  return out('')
}

/** argv 里某个参数的全部值（--out x、--out=x 都认） */
export function valuesOfArgv(argv, key) {
  const { flags } = parseArgv(argv)
  return valuesOf(flags, key)
}

/** 报价金额：非负的有限数字（或纯数字字符串）；缺失、非数字、为负一律读不到（null），不当 0 */
export function pointOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) return Number(v)
  return null
}

/** 金额相对免问询额度：ok（自动放行）/ over（超额度）/ unknown（读不到） */
export function spendLevel(point, threshold) {
  const p = pointOf(point)
  if (p === null) return 'unknown'
  return p > threshold ? 'over' : 'ok'
}

/**
 * `hs plan show --cost --json` → 这份规划书的付费状态：
 * - charged：最新一版已确认扣费（awaiting_approval=false 且 is_latest=true），再批准不会再扣
 * - awaiting：最新一版在等批准，point 是报价
 * - unknown：读不准（没有报价、不是最新一版、报价对不上规划书、金额读不出）
 * hs 的 awaiting_approval = is_latest && 未扣费，所以 false 不一定是「扣过了」，要和 is_latest 一起看。
 */
export function planQuote(p) {
  const c = p && p.cost
  const unknown = (why) => ({ kind: 'unknown', why })
  if (!c || typeof c !== 'object') return unknown('没有报价')
  if (c.is_latest !== true) return unknown('报价不是最新一版')
  const ph = String(p.plan_hash || '')
  const cph = String(c.cost_plan_hash || '')
  if (ph && cph && ph !== cph) return unknown('报价还没同步到最新一版规划书')
  if (c.awaiting_approval === false) return { kind: 'charged' }
  if (c.awaiting_approval !== true) return unknown('读不出是否已确认')
  const point = pointOf(c.estimate)
  if (point === null) return unknown('报价金额读不出')
  return { kind: 'awaiting', point, planHash: ph || String(c.plan_hash || '') }
}

const TAIL = '不要用 plan confirm、答题或对话去批准它，也不要在命令行里调 hs；用一两句话告诉用户去右侧花生面板看规划书和价格。确认前还想改，可以继续用修改意见改规划书（不收费）。用户确认后会通知你，再跟进进度。'

export const REASONS = {
  noPid: '缺少项目号 pid，这次调用没有发出。先用 hs_read 的 project ls 找到项目号，再在 pid 参数里带上它调用。',
  noPlan: '还没有规划书，这次确认没有发出。先用 hs_read wait 等花生写好规划书（PLAN_READY），再调 hs_commit plan confirm（不带别的参数，dsh 会弹窗请用户批准）。',
  start: (point, what = '这份规划书') => `开始制作要用户本人确认：${what}报价 ${point} 花生米，已在右侧花生面板请用户确认。${TAIL}`,
  over: (point, threshold, what = '这份规划书') => `${what}报价 ${point} 花生米，${threshold > 0 ? `超过免问询额度 ${threshold}` : '免问询支付已关闭'}，已在右侧花生面板请用户确认。${TAIL}`,
  unknown: (why, what = '这份规划书') => `暂时读不准${what}的报价（${why}），这次批准没有发出，已在右侧花生面板请用户确认。${TAIL}`,
  flowAsk: '花生这个问题关系到花费或开始制作，要用户本人决定，已在右侧花生面板请用户回答。不要替用户回答，用一两句话告诉用户去面板看花生的问题和卡片；用户在对话里明确说了选哪个，也请他在面板上点。',
  flowReply: '花生在等用户本人回复（报价或是否开工这类要用户拍板的事），已在右侧花生面板请用户回复，这条消息没有发出。不要替用户说「开始」「确认」；用一两句话告诉用户去面板看花生的话并在那里回复。只写要改什么可以照常发。',
  cardUser: '用户没有在对话里把卡片交给你定，工作流的卡片留给用户本人在右侧花生面板上点，这次没有执行。用一句话告诉用户卡片在面板上等他（可以顺带说：他想让你替他定，在对话里说一声「你替我定」就行），然后停下，不要反复 wait 等用户点。',
  flowQueued: '工作流还在制作时排队发的消息，要等花生停下才送达，可能正好落在它报价问「开始吗」或等卡片确认的时候，像开工或确认的话会替用户花钱，这条消息没有发出。等 hs_read wait 返回、看清花生在等什么再发；只写要改什么的消息可以照常排队。',
  flowCard: '花生在等用户在卡片上确认（规划书、选图等），开始制作、继续花费要用户本人在右侧花生面板的卡片上点，这条消息没有发出。只写要改什么（不要带「确认」「继续制作」这类话）可以照常发。用户在对话里说过让你替他定，就按系统提示用 hs_commit host call 点卡片；没说过就用一两句话请用户去面板操作。',
  chatHint: '如果这条其实是修改意见，只写要改什么（不要带「确认」「开始制作」这类话）再发。',
  /** 对话 / 答题会批准在等确认的规划书：改走 plan confirm，由插件弹窗请用户批准价格 */
  useConfirm: (point, what = '这份规划书') => `${what}${point !== null && point !== undefined ? `报价 ${point} 花生米，` : ''}在等用户批准开始制作，这次没有发出。不要用 chat send、chat answer（「确认」「开始制作」之类）去批准：要开始制作就调 hs_commit plan confirm，插件会弹窗请用户批准价格（用户也可以在右侧花生面板点确认）。`,
  /** agent 调 plan confirm、用户在弹窗里没同意 */
  declined: (head, custom = '') => `${head}这次没有开始制作，也没有扣花生米。${custom ? `用户的回复：「${String(custom).slice(0, 200)}」。` : ''}停下来问用户想改什么；不要换别的命令重试，也不要用对话或答题去批准。用户之后说要开始时再调 hs_commit plan confirm（会重新询问），也可以请用户在右侧花生面板点确认。`,
  confirmedAlready: '这一版规划书已经确认过（在右侧花生面板或之前的调用里），这次没有再确认。不要重复确认，用 hs_read wait 跟进制作进度。',
  confirmBusy: '这份规划书正在确认（右侧花生面板上或另一次调用），这次没有发出。不要重复确认，等一会用 hs_read wait 看进度。',
  planChanged: (why) => `用户同意时${why}，这次没有确认。用 hs_read plan confirm --estimate 读最新的规划书和报价，用一两句话告诉用户，再调 hs_commit plan confirm（会重新询问用户）。`,
  toFill: (shots) => `规划书里还有待填用户素材的分镜（${shots.join('、')}），这样花生不会开工，这次没有请用户确认。先导入素材，用 hs_write chat send --attach <素材id> 让花生把这些分镜的素材改成 \`| 素材: @素材id\`，或改回交给花生检索（\`云端\` / \`本地优先\`）；规划书更新后再调 hs_commit plan confirm（会弹窗请用户批准），或请用户在右侧花生面板确认。`,
  unchecked: '这次调用没有经过插件的报价核对，已拦下。换一个 request_id 再调一次；仍被拦就停下，告诉用户请他在右侧花生面板或花生网页上操作。',
  shell: (cmd, server) => `不要在命令行里运行 hs 的写操作（这次是「${cmd}」），已拦下。操作花生只用 mcp__${server}__hs_read / hs_write / hs_commit，批量任务也逐个用工具调；花钱的步骤插件会核对报价，超过免问询额度会请用户确认。`,
}

/**
 * 确认规划书的判定：{ allow: true } 放行；否则 { allow: false, human, reason }，human 表示要在面板请用户确认。
 * what 是拒绝文字里的主语，答题 / 对话批准时换成「这条回答会批准的规划书」之类。
 */
/**
 * 开始制作（批准规划书）一律由用户本人在面板上确认，和报价多少无关：免问询额度只管开工后的花费。
 * 已经扣过费的（再批准不会再扣）放行；其余都交给用户，why 说明原因：price（读到报价）/ unknown（读不准）。
 */
export function confirmDecision(quote, threshold, what) {
  if (quote && quote.kind === 'charged') return { allow: true }
  if (!quote || quote.kind === 'unknown') return { allow: false, human: true, why: 'unknown', reason: REASONS.unknown(quote?.why || '读报价失败', what) }
  return { allow: false, human: true, why: 'start', reason: REASONS.start(quote.point, what) }
}

// ---------- 批准语义识别 ----------
// 对话和答题能不能批准规划书，由花生沙箱里的模型判断，插件看不到它怎么判；这里用关键词近似，宁可多拦。
// 只在「规划书在等批准、报价超阈值或读不到」时才用得上，阈值内照常放行。
// 局限：
// - 关键词识别：换个说法（「冲」「整吧」、方言、别的语言）可能漏判；带「确认」二字的修改意见（「确认一下数据」）会误判为批准。
// - 否定只认紧挨着的「先别 / 不要 / don't + 开始 / 确认」，隔得远的否定（「开始制作这事先放放」）仍判为批准。
// - 「拿不准」（不像批准、也看不出在改什么或在提问）一律当批准处理。
// - 给分镜指定素材（「分镜N | 素材: @id」「素材: 待填」）的消息只在带明说开工的词（确认、开工、做吧…）时算批准，「就按下面这样」「照此」不算。
// 误判为批准的后果是这条消息被拦、请用户在面板确认；漏判的后果是可能绕过阈值，所以规则偏向多拦。

/** 紧挨着动作词的否定：「先别开始」「不要确认」「don't start」，先从文本里去掉再判 */
const NEGATED = /(先别|先不要?|别|不要|不用|暂时?不要?|暂不|还不要?|不急着?|don'?t|do not|not yet|hold off(?: on)?|wait before)\s*(马上|立即|立刻|急着|直接|就)?\s*(确认|开始|制作|生成|动手|开工|approv\w*|start\w*|proceed\w*|go ahead|produc\w*)/gi
/** 明确的批准 / 开始说法 */
const APPROVE = /确认|开始制作|开始生成|开始做|开始吧|可以开始|开工|动手吧?|就这样做|就这么做|就按这个|按这个做|照这个做|照此|就用这个|就用这版|做吧|制作吧|生成吧|没问题就做|直接做|直接制作|直接生成|直接开始|批准|同意|审核通过|执行吧|出片吧|\bapprov|\bgo ahead\b|\bstart\b|\bproceed\b|\bconfirm|\blgtm\b|\bship it\b|\bdo it\b|\blet'?s go\b|\bgo for it\b|\bsounds good\b|\blooks good\b/i
/** 明说开始 / 批准的词：给分镜指定素材的消息里有这些才按批准算（「就按下面这样换」「照此绑定」这类只是在说怎么改） */
const START = /确认|开始制作|开始生成|开始做|开始吧|可以开始|开工|动手吧?|批准|同意|审核通过|出片|做吧|制作吧|生成吧|执行吧|没问题就做|直接做|直接制作|直接生成|直接开始|\bdo it\b|\bship it\b|\blet'?s go\b|\bgo for it\b|\bapprov|\bgo ahead\b|\bstart\b|\bproceed\b|\bconfirm/i
/** 给分镜指定素材或留待填：「分镜2 | 素材: @62244」「素材：待填」 */
const FOOTAGE_LINE = /素材\s*[:：]\s*(?:@\s*[\w-]+|待填)/
/** 只有一两句泛泛应答（去掉标点后很短）时也当批准：沙箱可能按「同意」理解 */
const GENERIC = /^(好|好的|好啊|好吧|可以|可以的|可以了|行|行吧|嗯|嗯嗯|对|是的|满意|很好|不错|挺好|完美|没问题|就这样|就这样吧|继续|下一步|ok|okay|yes|yep|sure|fine|good|great|perfect)+$/i
/** 修改意见的标记 */
const MODIFY = /素材\s*[:：]|改|换|删|加|增|减|调|缩短|拉长|延长|替换|去掉|去除|不要|别用|重写|重做|更[一-龥]|少一?点|多一?点|太[长短快慢多少]|用|放|配上|做成|风格|画面|字幕|配音|音色|节奏|语速|开头|结尾|标题|\bchange\b|\breplace\b|\bremove\b|\badd\b|\bshorten\b|\blonger\b|\bshorter\b|\binstead\b|\brewrite\b|\bfix\b|\bswap\b|\bdrop\b|\bmake it\b|\buse\b/i
/** 提问 */
const QUESTION = /[?？]\s*$|吗[。.!！]?\s*$|为什么|怎么|多少|是不是|能不能|\bwhy\b|\bhow\b|\bwhat\b/i

/**
 * 一条消息 / 回答的意图：
 * approval（批准或开始） / hold（明说先别开始） / modification（修改意见） / question（提问） / unclear（拿不准）
 */
export function classifyIntent(text) {
  const s = String(text ?? '').trim()
  if (!s) return 'unclear'
  const stripped = s.replace(NEGATED, ' ')
  if (FOOTAGE_LINE.test(stripped) && !START.test(stripped)) return 'modification'
  if (APPROVE.test(stripped)) return 'approval'
  const bare = stripped.replace(/[\s\p{P}\p{S}]/gu, '')
  if (bare && bare.length <= 12 && GENERIC.test(bare)) return 'approval'
  if (stripped !== s) return 'hold'
  if (MODIFY.test(s)) return 'modification'
  if (QUESTION.test(s)) return 'question'
  return 'unclear'
}

/** 对话消息要不要按「可能批准规划书」处理：批准和拿不准都要 */
export const mayApprove = (intent) => intent === 'approval' || intent === 'unclear'

/** 待答问题像不像规划书审批 */
/** Flow 的提问像不像在问「花这些钱、开始做吗」：Flow 没有规划书报价，花钱的确认常常就是一道选择题 */
const FLOW_SPEND_QUESTION = /花生米|积分|报价|费用|价格|消耗|预估|开工|开始做|开始制作|开拍|出片|确认|继续|满意|可以吗|没问题|approv|cost|credit|price|start/i
/**
 * Flow 项目上 agent 的这批回答会不会替用户拍板花钱或开工：问题像花钱 / 确认，回答又不是修改意见或明说先别做，就算会。
 * questions 是 hs 的 pending_questions（读不到时传 []，按会处理）
 */
/** 对 Flow 说的这句话像不像「照此继续、开始做」（Flow 停在卡片上时，说这句等于替用户点了卡片上的确认） */
const FLOW_GO = /^\s*(开始|开工|开拍|开做|出片)[。！!]?\s*$|继续制作|继续做|继续吧|接着做|往下做|开始制作|开始做|开工|没问题|确认|就这样|可以了|按这个|照这个|\bgo ahead\b|\bcontinue\b|\bproceed\b|\blooks good\b/i
/** 工作流停在一句话上等用户时，这句话像不像在等用户拍板花钱 / 开工（报价、问开始吗） */
export const flowTextAsksSpend = (t) => FLOW_SPEND_QUESTION.test(String(t || ''))
export function flowGoAhead(text) {
  const intent = classifyIntent(text)
  if (intent === 'approval') return true
  return intent !== 'modification' && intent !== 'hold' && intent !== 'question' && FLOW_GO.test(String(text || ''))
}

export function flowAnswersDecide(questions, answers) {
  const qs = Array.isArray(questions) ? questions : []
  const list = Array.isArray(answers) ? answers : []
  if (!list.length) return false
  const spendQ = !qs.length || qs.some((q) => FLOW_SPEND_QUESTION.test(`${q?.question || ''} ${(q?.options || []).join(' ')}`))
  if (!spendQ) return false
  const intents = list.map((x, i) => classifyIntent(resolveAnswer(x, qs[i]?.options || [])))
  return intents.some((x) => x !== 'modification' && x !== 'hold' && x !== 'question')
}

const APPROVAL_QUESTION = /规划书|规划方案|创作规划|方案|开始制作|开始生成|确认|批准|storyboard|approv|start production|\bplan\b/i

/** 回答里的序号（1）、字母（A）换成对应选项原文，按选项判断意图 */
export function resolveAnswer(answer, options = []) {
  const s = String(answer ?? '').trim()
  let m = /^(\d{1,2})[.、)）]?$/.exec(s)
  if (m && options[Number(m[1]) - 1] !== undefined) return String(options[Number(m[1]) - 1])
  m = /^([A-Za-z])[.、)）]?$/.exec(s)
  if (m && options[m[1].toUpperCase().charCodeAt(0) - 65] !== undefined) return String(options[m[1].toUpperCase().charCodeAt(0) - 65])
  return s
}

/**
 * 一批回答会不会批准规划书：任一回答是批准语义，或问题像规划书审批、而回答不全是修改意见 / 明说先别开始，就算会。
 * questions 是 hs 的 pending_questions（读不到时传 []）。
 */
export function answersMayApprove(questions, answers) {
  const qs = Array.isArray(questions) ? questions : []
  const list = Array.isArray(answers) ? answers : []
  const approvalQ = qs.some((q) => APPROVAL_QUESTION.test(`${q?.question || ''} ${(q?.options || []).join(' ')}`))
  const intents = list.map((a, i) => classifyIntent(resolveAnswer(a, qs[i]?.options || [])))
  if (intents.includes('approval')) return true
  if (!intents.length) return true
  // 问题读不到时也按「可能是审批」处理
  if (approvalQ || !qs.length) return intents.some((x) => x !== 'modification' && x !== 'hold')
  return false
}

/**
 * `hs fast --pid --json` → 开优先处理的判定：allow（已经是优先 / 规划阶段可撤的切换）或 human（排队中升级：执行时扣费、撤不回；或读不出阶段）。
 * hs 的判据：backend_state=-1 是排队中，此时升级单向、执行时扣 upgrade_point；reversible=true 是确认前的规划态切换，确认时用新报价（确认本身另有守卫）。
 */
export function fastDecision(f) {
  if (!f || typeof f !== 'object') return { allow: false, why: 'unknown' }
  if (f.is_fast === true) return { allow: true }
  if (Number(f.backend_state) === -1) return { allow: false, why: 'irreversible', point: pointOf(f.upgrade_point) }
  if (f.reversible === true) return { allow: true }
  return { allow: false, why: 'unknown' }
}

// ---------- shell 兜底 ----------
// 基于命令文本识别常见的直接调用，用于减少误操作。
// 这个检查不提供本机权限隔离，也不限制花生账号在插件之外的操作。

/** hs 的写命令（扣费、确认、发布、删除、开优先、发消息/答题、生成视频、换音色、导入素材） */
const HS_WRITE = [
  'make', 'publish', 'project\\s+create', 'clip\\s+retry', 'flow\\s+(?:publish|archive|shell)', 'plan\\s+confirm', 'project\\s+(?:rm|delete|del|remove)', 'material\\s+(?:rm|rmdir|add|del|delete|remove)',
  'pref(?:erences?)?\\s+(?:rm|delete|del|remove)', 'fast\\s+on', 'chat\\s+(?:send|answer|retry)', 'video\\s+generate',
  'settings\\s+voice\\s+(?!-)\\S',
  // 0.7.0 的新写法：settings 改名 style；删动画、Flow 改信息 / 删除、升级 hs
  'style\\s+voice\\s+(?!-)\\S', 'host\\s+call', 'mg\\s+(?:rm|delete|remove)', 'flow\\s+(?:edit|rm|delete|remove)', 'upgrade(?!\\s+--check)(?=\\s|$)',
  // 成片后按用量扣费的编辑（hs_write），以及改写排队中消息
  'clip\\s+(?:edit|add|split|merge|dub|pick)', 'mg\\s+(?:add|edit)', 'chat\\s+queue',
]
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 命令里有没有 hs 的写操作：返回匹配到的那段命令，没有返回空串。
 * 认 `hs`、任意路径下的 `.../hs`、`npx/bunx @huasheng-labs/hs`（旧名 @superlcr/hs 也认），以及配置里 hsCommand 的程序（如 wrapper 脚本的绝对路径）。
 * 中间可以夹全局参数（`hs --json plan confirm`）；只读命令（`hs project show`、`hs plan show`）不拦。
 */
export function shellHsWrite(command, hsCommand) {
  const text = String(command ?? '')
  if (!text) return ''
  const progs = ['(?:npx|bunx|pnpm\\s+dlx)\\s+(?:-y\\s+|--yes\\s+)?@(?:huasheng-labs|superlcr)/hs(?:@[\\w.-]+)?', '(?:[\\w.~${}/-]*/)?hs']
  const extra = Array.isArray(hsCommand) ? hsCommand.join(' ') : String(hsCommand || '').trim()
  if (extra && extra !== 'hs') {
    progs.push(reEsc(extra).replace(/\s+/g, '\\s+'))
    // 单个程序（wrapper 脚本）时也认不带路径的写法；「bun run main.ts」这类不取 bun，免得误拦 bun 自己的命令
    const base = /\s/.test(extra) ? '' : extra.split('/').pop()
    if (base && base !== 'hs') progs.push(`(?:[\\w.~\${}/-]*/)?${reEsc(base)}`)
  }
  const re = new RegExp(`(?:^|[\\s;&|(\`'"])((?:${progs.join('|')})(?:\\s+-{1,2}[\\w-]+(?:(?:=|\\s+)(?!-)\\S+)?)*\\s+(?:${HS_WRITE.join('|')}))`, 'i')
  const m = re.exec(text)
  return m ? m[1].replace(/\s+/g, ' ').trim() : ''
}

/** DSH 的 shell 类工具：bash / pwsh（含常驻版）的参数是 command；持久终端 terminal_send 的参数是 text */
export const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell', 'exec_command', 'terminal_send'])
/** shell 类工具这次要跑的命令文本 */
export const shellText = (exec) => { const a = exec?.arguments || {}; return typeof a.command === 'string' ? a.command : typeof a.text === 'string' ? a.text : '' }

/**
 * 最终 guard 的判定（同步、单调，只能拒绝）：返回拒绝说明，放行返回 undefined。
 * - shell 工具里跑 hs 写命令：拒绝
 * - 交给人的命令、旧版 hs：一律拒绝
 * - GATED：只放行 pre-execute 核过价的那一次调用（用掉即删）
 */
export function guardReason(exec, { approved, hsCommand, serverName = 'hs', key = exec?.callId }) {
  const call = parseCall(exec?.name, exec?.arguments)
  if (!call) {
    if (SHELL_TOOLS.has(exec?.name)) {
      const m = shellHsWrite(shellText(exec), hsCommand)
      if (m) return REASONS.shell(m, serverName)
    }
    return undefined
  }
  if (call.human) return call.human
  if (GATED.has(call.kind) && !approved.take(key)) return REASONS.unchecked
  return undefined
}

/** 一次性放行记录：pre-execute 核过价放进来，guard 用掉即删；过期的顺手清掉 */
export function createOneShot({ ttlMs = 10 * 60_000, now = Date.now } = {}) {
  const m = new Map()
  const sweep = () => { const t = now(); for (const [k, at] of m) if (t - at > ttlMs) m.delete(k) }
  return {
    add(k) { sweep(); m.set(k, now()) },
    take(k) { sweep(); const ok = m.has(k); m.delete(k); return ok },
    get size() { return m.size },
  }
}

/** 从 MCP 工具调用的参数或结果里取项目号 */
export function pidOf(args, value) {
  const fromArgs = args && (typeof args.pid === 'number' || typeof args.pid === 'string') ? String(args.pid) : ''
  if (/^\d{6,20}$/.test(fromArgs)) return fromArgs
  const sc = structuredOf(value)
  const v = sc && (sc.pid ?? sc.project?.pid)
  return v !== undefined && /^\d{6,20}$/.test(String(v)) ? String(v) : ''
}

/** MCP 结果的 structuredContent；没有时退回内容里第一个能解析的 JSON 文本块 */
export function structuredOf(value) {
  if (!value || typeof value !== 'object') return null
  if (value.structuredContent && typeof value.structuredContent === 'object') return value.structuredContent
  for (const b of Array.isArray(value.content) ? value.content : []) {
    const t = b && b.type === 'text' && typeof b.text === 'string' ? b.text.trim() : ''
    // 文本块可能是「一行说明 + JSON」合在一起
    const starts = t.startsWith('{') ? [0] : []
    for (let i = t.indexOf('\n{'); i >= 0; i = t.indexOf('\n{', i + 1)) starts.push(i + 1)
    for (const i of starts) { try { return JSON.parse(t.slice(i)) } catch { /* 下一个 */ } }
  }
  return null
}

// ---------- hs 版本 ----------
// 插件要 hs 0.7.1 以上（三个入口 hs_read / hs_write / hs_commit；卡片是 host views/rpc/call、成片时间线是 project show --timeline、能力在 account 里）。
// 正式版 0.7.0 已经是这套命令，但之前的预览版也报 0.7.0、用的还是 film show / view ls / capabilities，只看版本号分不开，
// 所以从 0.7.1 起算：正式版 0.7.0 的用户升级一次，预览版不会带着旧命令跑起来。
// 启动时跑一次 `hs --version --json`：没装、太旧时在面板、首页和系统提示里说清楚怎么装 / 升级。
// 源码直接跑的 hs 报 "dev"，读不出版本号时不拦（按能用处理）。

export const MIN_HS = '0.7.1'

/** "0.7.0" / "v0.7.0-rc.1" → [0, 7, 0]；读不出返回 null */
export function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** a < b */
export function olderThan(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i]
  return false
}

/**
 * `hs --version --json` 的结果（或启动失败的错误）→ { state, version, problem }。
 * state：ok / old（低于 MIN_HS）/ missing（起不来）/ unknown（版本号读不出，按能用处理）。
 * problem：给用户看的一句话（ok / unknown 时为空）。
 */
export function hsVersionStatus(json, error = null, hsCommand = 'hs') {
  if (error) {
    const missing = error.code === 'SPAWN' || /ENOENT|not found|找不到/i.test(String(error.message || ''))
    if (missing) return { state: 'missing', version: '', problem: `没找到花生命令行 hs（配置的命令是 ${hsCommand}）。dsh-huasheng 要 hs ${MIN_HS} 以上：在终端运行 npm install -g @huasheng-labs/hs 安装，再运行 hs auth login 登录，然后重启 dsh。` }
    return { state: 'unknown', version: '', problem: '' }
  }
  const version = String((json && json.version) || '')
  const v = parseVersion(version)
  if (!v) return { state: 'unknown', version, problem: '' }
  if (olderThan(v, parseVersion(MIN_HS))) return { state: 'old', version, problem: `本机的 hs 是 ${version}，dsh-huasheng 要 ${MIN_HS} 以上。在终端运行 hs upgrade 升级，然后重启 dsh。` }
  return { state: 'ok', version, problem: '' }
}

/** 启动时查一次 hs 版本；get() 在查完之前返回 { state: 'checking' } */
export function createVersionCheck(runHs, { hsCommand = 'hs', warn = (...a) => console.warn('[dsh-huasheng]', ...a) } = {}) {
  let status = { state: 'checking', version: '', problem: '' }
  let started = null
  function start() {
    if (started) return started
    started = runHs(['--version'], { timeoutMs: 20_000 }).then(
      (j) => hsVersionStatus(j, null, hsCommand),
      (e) => hsVersionStatus(null, e, hsCommand),
    ).then((s) => {
      status = s
      if (s.problem) warn(s.problem)
      return s
    })
    return started
  }
  return { start, get: () => status }
}
