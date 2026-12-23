// dsh-huasheng 服务端：把 hs（花生命令行）的 MCP 服务注册给 DSH agent，补 DSH 缺的部分：
// 关键节点的确认守卫、会话 → 项目映射、右侧花生面板用的本机路由。
// 和花生打交道的事（接口、登录、限流、续跑、导出）全在 hs 里；这里只调 `hs mcp serve` 和 `hs <命令> --json`。
import { existsSync, readFileSync, renameSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import {
  answersMayApprove, bgmView, subtitleView, chatView, classifyIntent, clipsView, framesView, frameIndex, motionsView, describeEdit, confirmDecision, createOneShot, createRunner, fastDecision,
  guardReason, GATED, HsError, parseCall, flowAnswersDecide, flowGoAhead, flowTextAsksSpend, mayApprove, planQuote, pidOf, pointOf, rawName, REASONS, spendLevel, splitCommand, staleIndex, statusView, structuredOf, childEnv, HS_CLIENT,
  STRUCTURAL_EDITS, toFillOf, delegatesCards, pointsIn, createVersionCheck, valuesOfArgv, installedHs, phaseOf,
} from './hs.js'
import { cacheKey, createMediaCache, typeOfUrl } from './media-cache.js'
import { mediaUrlProblem, safeLookup, safeMediaType } from './net.js'
import { createFilmStore, localizePlan, planUrls } from './film.js'
import { registerSkills } from './skills.js'
import { createScope, createToolMask, OUT_OF_SCOPE_REASON, readsServer, scopedToolName, stripServer } from './scope.js'
import { createHomeSettings, createProjects, createProjectScope, defaultsLine, handleHome } from './home.js'
import { createFlowCatalog, createOpenCards, handleFlow, onlyEditCards, openCardsOf } from './flow.js'
import { BILL_LIMIT, createAsker, createPaySettings, createQuotes, createReleaseGate, QUOTE_MODE, effectiveLimit, paidAfterRelease, PAYMENT_TOOL, paymentToolDef, paySettingReason, settingsLine } from './pay.js'

export const name = 'dsh-huasheng'
export const inject = []

const ROUTE = '/__huasheng'
/** MCP 服务名：工具名为 mcp__hs__hs_*（浏览器端按这个名字挂工具摘要，改这里要同步改 client.js） */
export const SERVER_NAME = 'hs'
const DEFAULT_THRESHOLD = 100
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

// ---------- 落盘状态 ----------
// 会话 → 花生项目（面板靠它找项目；resultKey 是「出了规划书 / 成片 / 待你确认」的标识，前端据此自动打开面板，每个 key 只弹一次）。
// 项目 → agent 存到工作区的成片路径；项目 → 成片后累计花费的基线；项目 → 本插件这边发出的消息指纹（面板据此标注消息来源）；项目 → agent 的直接编辑。
// DSH_HUASHENG_STATE_DIR 可改放别处（测试和隔离实例用）
const STATE_DIR = process.env.DSH_HUASHENG_STATE_DIR || `${homedir()}/.config/dsh-huasheng`
const STATE_FILE = `${STATE_DIR}/sessions.json`
/** 免问询支付设置（和 sessions.json 同目录） */
const SETTINGS_FILE = `${STATE_DIR}/settings.json`
const HOME_FILE = `${STATE_DIR}/home.json`
/** 生效的工作区（插件设置页里改） */
const SCOPE_FILE = `${STATE_DIR}/workspaces.json`
// baselines：项目 → 第一次看到已成片时的累计花费（成片后已花 = 累计 − 基线）
// flowEst：工作流项目 → 建项目时同意的预估（Flow 的 est_cost 上限）
// delegates：会话 → 用户有没有在对话里把制作中的确认交给 agent（{ on, at }）：规划书开工、工作流建项目和卡片、花生的开工问题
const MAPS = ['sessions', 'downloads', 'sent', 'actions', 'baselines', 'flowEst', 'delegates']
/** 工作流项目累计花费超过预估上限这么多倍才提示（非必要不打断：只管明显失控的） */
export const OVERSPEND_X = 2
/** 工作流超支：累计花费 total、建项目时的预估上限 est → 是否明显超支 */
/** 工作流整条的预估：每分钟成片的价 × 成片分钟数（不足 1 分钟按 1 分钟）。片长不知道就是 null，不判超支 */
export function flowBudget(perMin, durationS) {
  if (!(Number(perMin) > 0) || !(Number(durationS) > 0)) return null
  const minutes = Math.max(1, Number(durationS) / 60)
  return { est: Math.round(perMin * minutes), perMin: Number(perMin), minutes: Math.round(minutes * 10) / 10 }
}
export const overspent = (total, est) => Number.isFinite(total) && Number.isFinite(est) && est > 0 && total > OVERSPEND_X * est
/** 建项目前读到的 Flow 预估：flow id → { max, name }，建好项目后记到 flowEst */
const flowQuotes = new Map()
/** 一个会话最近操作过的项目，最多记这么多个 */
const SESSION_PROJECTS = 8

function sessionEntry(v) {
  if (typeof v === 'string') return { pid: v, resultKey: '', pids: [v] }
  if (!v || typeof v.pid !== 'string') return null
  const pids = [v.pid, ...(Array.isArray(v.pids) ? v.pids : [])].filter((x, i, a) => typeof x === 'string' && a.indexOf(x) === i).slice(0, SESSION_PROJECTS)
  return { pid: v.pid, resultKey: String(v.resultKey || ''), pids }
}

/** 两份列表合成一份：按 id（没有 id 的按整条内容）去重，保持先后，取最后 200 条 */
function mergeList(a, b) {
  const keyOf = (x) => (x && typeof x === 'object' && x.id ? `id:${x.id}` : JSON.stringify(x))
  // 同一个 id 留后写的那条，位置照第一次出现的
  const out = []
  const at = new Map()
  for (const x of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const k = keyOf(x)
    if (at.has(k)) out[at.get(k)] = x
    else { at.set(k, out.length); out.push(x) }
  }
  return out.slice(-200)
}
/** 值是列表的键：多个进程各自追加时合并，不整份覆盖 */
const LIST_MAPS = new Set(['sent', 'actions'])

/**
 * sessions.json 的读写。多个 dsh 进程共用一个文件：
 * - 读：文件改过（mtime 或大小变了）就重读，别的进程定的基线、交出的确认马上看得到；
 * - 写：先读回磁盘上的版本，只覆盖自己改过的键（列表类的键合并），再写临时文件、改名替换（不会写出半个文件）。
 * 读到坏文件时备份成 .bad-<时间> 再从空开始，并记 warn。
 */
export function createStateStore(file, { warn = (...a) => console.warn('[dsh-huasheng]', ...a) } = {}) {
  let maps = Object.fromEntries(MAPS.map((k) => [k, new Map()]))
  const dirty = Object.fromEntries(MAPS.map((k) => [k, new Set()]))
  let seen = ''
  const stamp = () => { try { const st = statSync(file); return `${st.mtimeMs}:${st.size}` } catch { return '' } }
  function readDisk() {
    let text
    try { text = readFileSync(file, 'utf8') } catch { return null }
    try {
      const raw = JSON.parse(text) || {}
      const legacy = !raw.sessions && !raw.downloads // 旧格式：{ sid: pid }
      const out = {}
      out.sessions = new Map()
      for (const [sid, v] of Object.entries(legacy ? raw : raw.sessions || {})) { const e = sessionEntry(v); if (e) out.sessions.set(sid, e) }
      for (const k of MAPS.slice(1)) out[k] = new Map(Object.entries(legacy ? {} : raw[k] || {}))
      return out
    } catch (e) {
      const bad = `${file}.bad-${Date.now()}`
      try { renameSync(file, bad) } catch { /* 别的进程已经挪走 */ }
      warn(`状态文件读不了，已备份到 ${bad}，从空记录开始`, e?.message)
      return null
    }
  }
  /** 磁盘上的版本并进内存：自己还没写出去的键不动 */
  function absorb(disk) {
    if (!disk) return
    for (const k of MAPS) for (const [key, v] of disk[k]) if (!dirty[k].has(key)) maps[k].set(key, v)
  }
  function refresh() {
    const now = stamp()
    if (!now || now === seen) return
    seen = now
    absorb(readDisk())
  }
  refresh()
  function save() {
    const disk = readDisk()
    absorb(disk)
    // 列表类的键：别的进程也在追加，和磁盘上的合并
    if (disk) for (const k of LIST_MAPS) for (const key of dirty[k]) if (disk[k].has(key)) maps[k].set(key, mergeList(disk[k].get(key), maps[k].get(key)))
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(MAPS.map((k) => [k, Object.fromEntries(maps[k])]))), { mode: 0o600 })
      renameSync(tmp, file)
      for (const k of MAPS) dirty[k].clear()
      seen = stamp()
    } catch (e) { warn('记录会话项目失败', e?.message) }
  }
  // 对外的每张表只读 get（读之前看一眼文件变没变）；写一律走 set
  const views = Object.fromEntries(MAPS.map((k) => [k, { get: (key) => { refresh(); return maps[k].get(key) }, has: (key) => { refresh(); return maps[k].has(key) }, get size() { refresh(); return maps[k].size } }]))
  return {
    ...views,
    get(name, key) { refresh(); return maps[name].get(key) },
    set(name, key, value) { refresh(); maps[name].set(key, value); dirty[name].add(key); save() },
  }
}
const state = createStateStore(STATE_FILE)

function rememberSession(sid, pid, resultKey = '') {
  if (!sid || !pid) return
  const prev = state.sessions.get(sid)
  const pids = [pid, ...((prev && prev.pids) || [])].filter((x, i, a) => a.indexOf(x) === i).slice(0, SESSION_PROJECTS)
  // 换到别的项目时沿用原来的 resultKey：前端按值记「弹过没有」，沿用不会重复弹
  const next = { pid, resultKey: resultKey || (prev ? prev.resultKey : ''), pids }
  if (prev && prev.pid === next.pid && prev.resultKey === next.resultKey && prev.pids.join() === pids.join()) return
  state.set('sessions', sid, next)
}

/** 用户的 agent 直接调 hs 编辑工具做的改动：不经过花生对话，花生历史里没有，面板时间线靠这里补上 */
function rememberAction(pid, entry) {
  const list = state.actions.get(pid) || []
  list.push(entry)
  state.set('actions', pid, list.slice(-200))
}
/** 按 id 改一条时间线记录（导出从「导出中」变成「已导出 / 失败」） */
function updateAction(pid, id, patch) {
  const list = state.actions.get(pid) || []
  const i = list.findIndex((x) => x.id === id)
  if (i < 0) return
  const next = list.slice()
  next[i] = { ...next[i], ...patch }
  state.set('actions', pid, next)
}

const textHash = (t) => createHash('sha1').update(String(t).trim()).digest('hex').slice(0, 16)
/** by: agent = DSH agent 经 hs 工具发的；panel = 用户在面板上点确认 */
function rememberSent(pid, entry) {
  const list = (state.sent.get(pid) || []).filter((x) => !(entry.h && x.h === entry.h))
  // 带上 id（同一句话的指纹）：多进程合并时同一句话只留最新的一条
  list.push(entry.h ? { ...entry, id: `h:${entry.h}` } : entry)
  state.set('sent', pid, list.slice(-200))
}
const APPROVAL = /^(确认.*开始制作|Approve.*start production.*)$/i
/** 面板上一轮对话是谁发的；不在记录里的是在花生网页等别处发的 */
export function sentBy(list, run) {
  if (run.first) return list.some((x) => x.h === 'first') ? 'agent' : ''
  const text = String(run.text || '').trim()
  if (!text) return ''
  if (APPROVAL.test(text)) {
    // 确认句 hs 和网页都发同一句：按时间找最近的一次确认动作
    const near = list.filter((x) => x.confirm && Math.abs(x.at - run.at) < 600).sort((a, b) => Math.abs(a.at - run.at) - Math.abs(b.at - run.at))[0]
    return near ? near.by : ''
  }
  const whole = list.find((x) => x.h === textHash(text))
  if (whole) return whole.by
  // 多题回答被 hs 拼成「问：…\n答：…」，逐个答案比对
  const parts = text.split('\n').filter((l) => l.startsWith('答：')).map((l) => textHash(l.slice(2)))
  if (parts.length && parts.every((h) => list.some((x) => x.h === h))) return list.find((x) => x.h === parts[0]).by
  return ''
}

// ---------- 成片媒体代理 ----------
// 分镜预览 / 导出地址的 CDN 拒带外站 Referer 与非浏览器 UA，而 <video> 不能设 referrerPolicy，面板的媒体走本机代理。
// 只代理该项目在 hs 输出里出现过的地址（按 pid 记），不是开放代理。
// 预览媒体本地缓存（~/.cache/dsh-huasheng/media，上限 1 GB，只缓存播放头附近，按最近访问淘汰）
const mediaCache = createMediaCache({ userAgent: BROWSER_UA })
const previewMedia = new Map() // pid → { clips, motions, bgm }（原始地址）
// pid → 最近一次读到的「clip 位置 → 分镜」对照（面板读分镜、agent 调 list_clips 时更新），时间线描述 agent 的直接编辑用
const frameIndexes = new Map()
function rememberFrames(pid, list) {
  const idx = frameIndex(list)
  if (idx) frameIndexes.set(pid, idx)
}

/**
 * 只缓存播放头附近：当前镜往前 1 镜、往后 PREFETCH_AHEAD 镜，加上和这段重叠的动画。
 * 换到别处（seek）时重排，旧的排队项丢掉，正在下的继续下完。
 */
const PREFETCH_AHEAD = 4
const playheads = new Map() // pid → 播放器最近报的分镜位置；重读分镜时从这里续着缓存，不重排回第 1 镜
function prefetchAround(pid, clipNo) {
  const media = previewMedia.get(pid)
  if (!media) return
  const lo = clipNo - 1
  const hi = clipNo + PREFETCH_AHEAD
  const order = []
  for (const c of [...media.clips].sort((a, b) => a.no - b.no)) {
    if (c.no < lo || c.no > hi || !c.video) continue
    order.push(c.video)
    for (const m of media.motions) if (m.from <= c.no && m.to >= c.no && !order.includes(m.video)) order.push(m.video)
  }
  // 当前镜和它的动画排最前，再往后，最后才是前一镜
  order.sort((a, b) => rank(media, a, clipNo) - rank(media, b, clipNo))
  // 整片 BGM 一首几 MB，整段都要用：排在当前镜后面，缓存过就跳过
  if (media.bgm && media.bgm.url) order.splice(1, 0, media.bgm.url)
  mediaCache.prefetch(order, { replace: true })
}
function rank(media, url, clipNo) {
  const c = media.clips.find((x) => x.video === url)
  const no = c ? c.no : (media.motions.find((m) => m.video === url) || {}).from || clipNo
  const d = no - clipNo
  return d >= 0 ? d : PREFETCH_AHEAD + 1 - d
}

/**
 * 工作流简版预览的缓存窗口：音轨都排上（配音、音效、背景乐都不大），画面只排播放头所在的段和下一段，再往后一段。
 * 地址按主机 + 路径识别，改版后地址没变的段直接用本地已有的，不重新下载
 */
const FILM_AHEAD = 2
export function filmPrefetchOrder(plan, at = 0) {
  if (!plan || !plan.supported) return []
  const end = (s) => s.at + (s.to - s.from)
  const dist = (s) => (end(s) <= at ? Infinity : Math.max(0, s.at - at))
  const audio = plan.audio.filter((s) => end(s) > at).sort((a, b) => dist(a) - dist(b)).map((s) => s.src)
  const cur = plan.video.findIndex((s) => end(s) > at)
  const video = cur < 0 ? [] : plan.video.slice(cur, cur + 1 + FILM_AHEAD).map((s) => s.src)
  return [...new Set([...audio, ...video])]
}

const absUrl = (u) => (u && u.startsWith('//') ? `https:${u}` : u)
const keyOf = (u) => { try { return cacheKey(absUrl(u)) } catch { return '' } }

/**
 * 面板能经本机代理读的媒体地址。按 pid 分组（preview = 分镜和动画，export = 整片），每次重读整组替换。
 * 面板拿到的地址只带 k（主机 + 路径的摘要），不带签名：CDN 签名约 2 小时过期，换签名后面板的地址不变、
 * 播放不被打断，代理总是用最近一次读到的签名地址。只记最近 maxPids 个项目。
 */
export function createMediaAllow({ maxPids = 20, now = Date.now } = {}) {
  const byPid = new Map() // pid → Map(group → { at, urls: Map(k → url) })
  return {
    put(pid, group, urls) {
      const groups = byPid.get(pid) || new Map()
      const m = new Map()
      for (const u of urls) { const k = u && keyOf(u); if (k) m.set(k, absUrl(u)) }
      groups.set(group, { at: now(), urls: m })
      byPid.delete(pid)
      byPid.set(pid, groups)
      while (byPid.size > maxPids) byPid.delete(byPid.keys().next().value)
    },
    /** → { url, group, at } 或 null */
    get(pid, k) {
      for (const [group, g] of byPid.get(pid) || []) if (g.urls.has(k)) return { url: g.urls.get(k), group, at: g.at }
      return null
    },
    get size() { return byPid.size },
  }
}
const mediaAllow = createMediaAllow()
/** 签名地址读到多久以后，代理前先重读一次分镜换新签名 */
const SIGN_REFRESH_MS = 60 * 60_000
const mediaPath = (pid, u) => (u && keyOf(u) ? `${ROUTE}/media?pid=${pid}&k=${keyOf(u)}` : '')

/** 下载文件名：项目名去掉路径和控制字符，中文用 RFC 5987 的 filename* */
export function attachmentName(title) {
  const base = String(title).replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'huasheng'
  return `attachment; filename="video.mp4"; filename*=UTF-8''${encodeURIComponent(`${base}.mp4`)}`
}

/** 代理回给浏览器时都带上：不让浏览器按内容猜类型，万一不是媒体也不能执行脚本 */
function safeHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('content-security-policy', "sandbox; default-src 'none'")
}

/** net：地址检查和解析（测试里换成放行本机，好起本地的假 CDN） */
export function proxyMedia(req, res, target, depth = 0, net = { check: mediaUrlProblem, lookup: safeLookup }) {
  const fail = (status, error) => { if (!res.headersSent) sendJson(res, status, { error }); else res.destroy() }
  const bad = net.check(target)
  if (bad) return fail(502, `媒体地址取不了：${bad}`)
  const u = new URL(target)
  const send = u.protocol === 'http:' ? httpRequest : httpsRequest
  let up
  try {
    up = send(u, {
      method: 'GET',
      lookup: net.lookup,
      headers: { 'user-agent': BROWSER_UA, ...(req.headers.range ? { range: req.headers.range } : {}) },
    }, (r) => {
      try {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
          r.resume()
          if (depth >= 3) return fail(502, '媒体地址重定向太多次')
          let next
          try { next = new URL(r.headers.location, target).toString() } catch { return fail(502, '媒体地址重定向到了无效地址') }
          return proxyMedia(req, res, next, depth + 1, net)
        }
        // 只把视频、音频和非 SVG 图片交给浏览器；CDN 回的 octet-stream 按地址的扩展名定类型
        const raw = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
        // 回给浏览器的是规整后的那一个类型（上游写 "video/mp4, text/html" 时浏览器可能按后一个解析）
        const type = safeMediaType(raw) ? raw : (!raw || raw === 'application/octet-stream' || raw === 'binary/octet-stream') ? typeOfUrl(target) : ''
        if (r.statusCode < 400 && !type) { r.resume(); return fail(502, `不是媒体文件：${raw || '未知类型'}`) }
        res.statusCode = r.statusCode
        if (type) res.setHeader('content-type', type)
        for (const k of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) if (r.headers[k]) res.setHeader(k, r.headers[k])
        res.setHeader('cache-control', 'private, max-age=3600')
        safeHeaders(res)
        pipeline(r, res).catch(() => res.destroy())
      } catch (e) { r.resume(); fail(502, `代理媒体出错：${e.message}`) }
    })
  } catch (e) { return fail(502, `媒体地址取不了：${e.message}`) }
  res.on('close', () => up.destroy())
  up.on('error', (e) => fail(502, e.message))
  up.end()
}

// ---------- 读 hs（短缓存 + 同参合并） ----------
/** 报价沿用多久：项目状态没变（见 estimateSig）时这段时间内不重读报价；兜底用户在花生网页上直接改了规划书（开工前） */
export const ESTIMATE_REUSE_MS = 60_000

/**
 * 什么时候要重读报价：规划书只会在花生跑一轮（run_id、阶段变）、提问变、开工时变；
 * agent 直接改规划书时 hooks 调 touch() 作废。project show 不带 plan_hash，只能用这些字段近似
 */
export function estimateSig(show) {
  return [show?.state, show?.run_id, show?.pending_batch_id, show?.has_plan, show?.production_started].map((x) => String(x ?? '')).join('|')
}

/**
 * runHs：agent 这边的读（守卫核价、分镜对照、账单）；panelHs：面板自己的读（限流时等得短，不占 agent 的窗口）。
 * 两者共用一份缓存：同一个 key 正在读时一律等那一次，不论 TTL；面板发起的读失败了，agent 这边再用自己的 runHs 读一次
 */
export function createReader(runHs, panelHs = runHs, { now = Date.now } = {}) {
  const cache = new Map()
  const estimates = new Map() // pid → { sig, at, show, plan }：上一次读到的报价和当时的项目状态
  // pid → 第几代：forget 一次加一。forget 之前发出、之后才读完的结果不记进 estimates（确认后不能再沿用确认前的状态）
  const gens = new Map()
  const gen = (pid) => gens.get(pid) || 0
  // 读缓存定期清掉早就过期的项（翻页游标、换过的项目会一直留着）
  let swept = now()
  const sweep = () => {
    if (now() - swept < 60_000) return
    swept = now()
    for (const [k, e] of cache) if (!e.pending && now() - e.at > 10 * 60_000) cache.delete(k)
  }
  function cached(key, ttlMs, fn, panel) {
    sweep()
    const hit = cache.get(key)
    if (hit && (hit.pending || now() - hit.at < ttlMs)) {
      // 面板的读等得短：agent 这边搭车搭到它失败时，自己重读一次（不进缓存，免得再搭上下一次面板的读）
      if (hit.panel && !panel) return hit.promise.catch(() => fn(runHs))
      return hit.promise
    }
    const entry = { at: now(), pending: true, panel: Boolean(panel), promise: null }
    entry.promise = fn(panel ? panelHs : runHs)
    cache.set(key, entry)
    entry.promise.then(() => { entry.pending = false; entry.at = now() }, () => { if (cache.get(key) === entry) cache.delete(key) })
    return entry.promise
  }
  /** kinds 不给时清掉这个项目的全部读缓存；给了只清这几类（如 ['clips', 'mg']） */
  const forget = (pid, kinds) => {
    for (const k of cache.keys()) if (k.includes(`:${pid}`) && (!kinds || kinds.includes(k.split(':')[0]))) cache.delete(k)
    if (!kinds || kinds.includes('plan')) { estimates.delete(pid); gens.set(pid, gen(pid) + 1) }
  }
  function make(panel) {
    const run = (args, opts) => (r) => r(args, opts)
    return {
      forget,
      /** agent 动了这个项目（直接编辑、发消息、确认）：下次读状态时重读 project show 和报价 */
      touch: (pid) => forget(pid, ['show', 'plan']),
      show: (pid, ttl = 2500, opts) => cached(`show:${pid}`, ttl, run(['project', 'show', '--pid', pid], opts), panel),
      plan(pid, ttl = 2500, opts) {
        const g = gen(pid)
        const p = cached(`plan:${pid}`, ttl, run(['plan', 'confirm', '--estimate', '--pid', pid], opts), panel)
        // 别处（守卫核价）读到的新报价也记下，面板接着沿用
        p.then((v) => { const e = estimates.get(pid); if (e && e.plan !== v && gen(pid) === g) estimates.set(pid, { ...e, plan: v, at: now() }) }, () => {})
        return p
      },
      clips: (pid) => cached(`clips:${pid}`, 5000, run(['clip', 'ls', '--pid', pid]), panel),
      motions: (pid) => cached(`mg:${pid}`, 5000, run(['mg', 'ls', '--pid', pid]), panel),
      history: (pid, before) => cached(`hist:${pid}:${before || ''}`, 2500, run(['chat', 'history', '--pid', pid, '--limit', '10', ...(before ? ['--before', before] : [])]), panel),
      account: () => cached('account:', 5000, run(['account']), panel),
      // 站点能力（指定素材、带理解结果导入）：hs 0.7.0 起在 account 的 capabilities 字段里
      capabilities: () => cached('capabilities:', 30_000, async (r) => {
        try { return (await r(['account'], { timeoutMs: 4000 }))?.capabilities ?? null } catch { return null }
      }, panel),
      /** 这个项目的扣费记录（hs 只扫最近 500 条账单）；20 秒缓存，只在成片后用 */
      bill: (pid) => cached(`bill:${pid}`, 20_000, run(['account', 'bill', '--pid', pid, '--type', 'out', '--limit', String(BILL_LIMIT)], { timeoutMs: READ_TIMEOUT_MS }), panel),
      /** 最近 maxAgeMs 内读到的状态和报价（面板确认时沿用）；没有就是 null */
      recent(pid, maxAgeMs) {
        const e = estimates.get(pid)
        return e && e.plan && now() - e.at < maxAgeMs ? { show: e.show, plan: e.plan, at: e.at } : null
      },
      /**
       * ttl = 0：都重读（同一项读到一半时等那一次）。
       * 其余：project show 按 ttl 缓存；报价只在项目状态变了、agent 动过项目或超过 ESTIMATE_REUSE_MS 时重读
       */
      async status(pid, siteBase, ttl, opts) {
        const g = gen(pid)
        const show = await this.show(pid, ttl, opts)
        let plan = null
        if (show.has_plan) {
          const sig = estimateSig(show)
          const last = estimates.get(pid)
          // 开工后规划书只会随新一轮（run_id 变）变，不用按时间兜底
          const fresh = show.production_started === true || now() - last?.at < ESTIMATE_REUSE_MS
          if (ttl !== 0 && last && last.plan && last.sig === sig && fresh) plan = last.plan
          else {
            try {
              plan = await this.plan(pid, ttl, opts)
              if (gen(pid) === g) estimates.set(pid, { sig, at: now(), show, plan })
            } catch (e) { if (!(e instanceof HsError && e.code === 'NO_PLAN')) throw e }
          }
        }
        return statusView(show, plan, siteBase)
      },
    }
  }
  const agent = make(false)
  agent.panel = make(true)
  return agent
}

/** hs 错误码 → 面板上给用户看的中文（面板上不出现英文错误码和英文原文） */
const PANEL_ERRORS = {
  RATE_LIMITED: '花生这会儿请求太多，稍后再试',
  TIMEOUT: '花生响应太慢，稍后再试',
  DEADLINE_EXCEEDED: '花生处理超时，稍后再试',
  NO_CREDENTIAL: '还没登录花生：在对话里让 agent 登录花生（hs_login，会打开浏览器），或在终端运行 hs auth login，登录后再试',
  CREDENTIAL_EXPIRED: '花生登录已过期：在对话里让 agent 重新登录花生（hs_login，会打开浏览器），或在终端运行 hs auth login',
  NOT_LOGGED_IN: '还没登录花生：在对话里让 agent 登录花生（hs_login，会打开浏览器），或在终端运行 hs auth login，登录后再试',
}
export const PANEL_ERROR_FALLBACK = '花生暂时出错了，稍后再试'
/** 会自己好的失败：限流、超时，以及 hs 标了可重试的。面板读到这类失败不显示，留着上次的内容按时重读 */
const TRANSIENT_CODES = new Set(['RATE_LIMITED', 'TIMEOUT', 'DEADLINE_EXCEEDED'])
export function transientError(e) {
  return e instanceof HsError && (TRANSIENT_CODES.has(e.code) || e.retryable === true)
}
/** 要用户自己处理的失败：没登录、登录过期。面板上只有这类读失败马上标红 */
const LOGIN_CODES = new Set(['NO_CREDENTIAL', 'CREDENTIAL_EXPIRED', 'NOT_LOGGED_IN'])
export function loginError(e) {
  return Boolean(e && typeof e === 'object' && LOGIN_CODES.has(e.code))
}
/** 面板用的错误说明：认识的错误码换成中文；其余只在原文是中文时照用（不带错误码），否则用通用说法 */
export function panelError(e) {
  const code = e && typeof e === 'object' ? e.code : undefined
  if (code && PANEL_ERRORS[code]) return PANEL_ERRORS[code]
  const msg = e instanceof Error ? e.message : String(e ?? '')
  return /[\u4e00-\u9fff]/.test(msg) ? msg.slice(0, 200) : PANEL_ERROR_FALLBACK
}

/** 本机日志里的错误原文：带上错误码；不是 hs 的错误（中止、整理结果时抛的）也带上类型和 code，下次好查 */
export const errText = (e) => {
  if (e instanceof HsError) return `${e.message}${e.code ? `（${e.code}）` : ''}`
  if (!(e instanceof Error)) return String(e)
  const tag = [e.name && e.name !== 'Error' ? e.name : '', e.code ? String(e.code) : ''].filter(Boolean).join(' ')
  return `${e.message || '(没有说明)'}${tag ? `（${tag}）` : ''}`
}

// ---------- MCP、守卫、观察 ----------

/** 用 DSH 自带的 dsh-mcp-client 在本插件生命周期内挂上 `hs mcp serve` */
function registerMcp(ctx, cfg) {
  const { command, prefix } = splitCommand(cfg.hsCommand)
  ctx.inject(['loader'], async (c) => {
    const loader = c.get ? c.get('loader') : c.loader
    let mod
    try {
      mod = await loader.import('@deepseek-ai/dsh-mcp-client')
    } catch (e) {
      console.warn('[dsh-huasheng] 找不到 @deepseek-ai/dsh-mcp-client，花生工具不可用；可以设 registerMcp: false，在 profile 的 cordis.patch.yml 里手动加一行：- id: mcp-hs，name: @deepseek-ai/dsh-mcp-client，config: { serverName: hs, transport: stdio, command: hs, args: [mcp, serve] }', e?.message)
      return
    }
    c.plugin(mod, {
      transport: 'stdio',
      serverName: SERVER_NAME,
      command,
      args: [...prefix, 'mcp', 'serve'],
      env: Object.fromEntries(Object.entries({ HS_CLIENT, ...cfg.hsEnv }).map(([k, v]) => [k, String(v)])),
      cwd: cfg.cwd,
      toolCallTimeoutMs: cfg.toolCallTimeoutMs,
      failOnStartupError: false,
    })
  })
}

function sidOf(exec) {
  return String(exec?.agent?.session?.id || '')
}

/**
 * hs 的 `<message|@file>`：和 hs 一样，「@路径」读那个文件的原文，「@@」开头是字面的「@…」。
 * 读不到（文件不在、太大、@- 标准输入）返回 null，调用方按拿不准处理
 */
export function atText(raw, { cwd = '', max = 256 * 1024 } = {}) {
  const s = String(raw ?? '')
  if (!s.startsWith('@')) return s
  if (s.startsWith('@@')) return s.slice(1)
  const spec = s.slice(1).trim()
  if (!spec || spec === '-') return null
  // 相对路径按这次调用的 cwd 解析（和 hs 一样）；没给 cwd 时读的不一定是 hs 读的那个，按拿不准
  if (!isAbsolute(spec) && !(cwd && isAbsolute(cwd))) return null
  try {
    const file = resolve(cwd || '/', spec)
    const st = statSync(file)
    if (!st.isFile() || st.size > max) return null
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch { return null }
}

const READ_TIMEOUT_MS = 30_000
const ASK_TAIL = { zh: '允许这一次吗？', en: 'Allow it this once?' }

/**
 * 花钱前的核价（tools/pre-execute 里跑，读 hs，可能慢）。返回：
 * - { kind: 'allow' }
 * - { kind: 'deny', reason, human? }：human = { pid, planHash, point, why }，要在面板请用户确认规划书
 * - { kind: 'ask', reason, displayReason }：交给 dsh 的审批，用户在对话里点「允许一次」才执行
 * - { kind: 'allow', confirm: { pid, planHash, point } }：agent 的 plan confirm，用户在弹窗里同意了；confirms 里已登记「正在确认」，
 *   工具结果回来时由调用方（registerGuards）收尾
 * 开始制作（plan confirm）每次都弹窗问用户（ask），和免问询额度无关；没法弹窗时退回请用户在面板确认。
 * 成片后会按用量扣费的调用，单次核价通过后再过成片后累计上限（gate；达到额度时在这里问用户）。
 * threshold 是生效额度（数字或每次调用时读的函数）。reader / runHs / gate 可替换，便于测试。
 */
export function createPreCheck({ reader, runHs, threshold: limitOf, gate, ask = null, confirms = null, delegated = () => false }) {
  const warn = (what, e) => console.warn(`[dsh-huasheng] ${what}`, errText(e))
  let threshold = 0
  const readLimit = () => (typeof limitOf === 'function' ? limitOf() : limitOf)
  async function readPlan(pid) {
    // 读报价偶尔会慢（实测有超过 60 秒的），读两次
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return { plan: await reader.plan(pid, 0, { timeoutMs: READ_TIMEOUT_MS }) } } catch (e) {
        if (e instanceof HsError && e.code === 'NO_PLAN') return { noPlan: true }
        warn(`读报价失败（项目 ${pid}，第 ${attempt + 1} 次）`, e)
      }
    }
    return { failed: true }
  }
  async function readShow(pid) {
    try { return await reader.show(pid, 0, { timeoutMs: READ_TIMEOUT_MS }) } catch (e) { warn(`读项目状态失败（项目 ${pid}）`, e); return null }
  }
  async function readJson(args) {
    try { return await runHs(args, { timeoutMs: READ_TIMEOUT_MS }) } catch (e) { warn(`hs ${args.slice(0, 2).join(' ')} 读报价失败`, e); return null }
  }
  const deny = (reason, human) => ({ kind: 'deny', reason, ...(human ? { human } : {}) })
  /**
   * 用户在这个对话里把确认交给了 agent，而且这一笔不超过免问询额度（point 为 null 表示这类确认没有单笔价格）：agent 可以直接做。
   * 超过额度、读不到价格时照常问用户
   */
  const byAgent = (exec, point, { needPoint = true } = {}) => {
    if (!delegated(sidOf(exec))) return false
    if (point === null || point === undefined) return !needPoint
    return threshold > 0 && Number(point) <= threshold
  }
  /** 非规划书的花费：阈值内放行，超阈值或读不到交给 dsh 审批 */
  function spend(label, point, extra = '') {
    const level = spendLevel(point, threshold)
    // 带上报价：成片后先报价时要把价格交给 agent
    if (level === 'ok') return { kind: 'allow', point: pointOf(point) }
    const zh = level === 'over'
      ? `${label}约 ${pointOf(point)} 花生米，${threshold > 0 ? `超过免问询额度 ${threshold}` : '免问询支付已关闭'}。${extra}${ASK_TAIL.zh}`
      : `${label}，暂时读不到报价。${extra}${ASK_TAIL.zh}`
    const en = level === 'over'
      ? `Huasheng: this costs about ${pointOf(point)} credits, above the auto-pay limit of ${threshold}. ${ASK_TAIL.en}`
      : `Huasheng: the price of this paid step could not be read. ${ASK_TAIL.en}`
    return { kind: 'ask', reason: zh, displayReason: { en, zh, 'zh-CN': zh } }
  }
  /** 这次调用会批准规划书时：规划书在等批准就拦，让 agent 改用 plan confirm（插件弹窗请用户批准价格）；否则放行 */
  async function planApproval(pid, show, what, hint = '') {
    // 还没有规划书、或已经开始制作（规划书扣过费）：这次不是在批准规划书
    if (show && (!show.has_plan || show.production_started)) return { kind: 'allow' }
    const r = await readPlan(pid)
    if (r.noPlan) return { kind: 'allow' }
    const quote = r.failed ? { kind: 'unknown', why: '读报价失败' } : planQuote(r.plan)
    const d = confirmDecision(quote, threshold, what)
    if (d.allow) return { kind: 'allow' }
    const fill = toFillOf(r.plan)
    if (fill.length) return deny(REASONS.toFill(fill))
    return deny(REASONS.useConfirm(quote.point ?? null, what) + hint)
  }
  /**
   * agent 调 plan confirm：报价 → 弹窗请用户批准（每次都问）→ 同意后再核对一次规划书没变、登记「正在确认」后放行。
   * 读不准报价、没法弹窗时退回老做法：拦下，请用户在面板确认
   */
  async function agentConfirm(pid, exec) {
    const r = await readPlan(pid)
    if (r.noPlan) return deny(REASONS.noPlan)
    const planHash = String(r.plan?.plan_hash || '')
    if (confirms && confirms.done(pid, planHash)) return deny(REASONS.confirmedAlready)
    const quote = r.failed ? { kind: 'unknown', why: '读报价失败' } : planQuote(r.plan)
    const d = confirmDecision(quote, threshold)
    if (d.allow) return { kind: 'allow' }
    // 还有待填的分镜：花生会拒绝开工，不必问用户，让 agent 先填上
    const fill = toFillOf(r.plan)
    if (fill.length) return deny(REASONS.toFill(fill))
    const panel = () => deny(d.reason, { pid, planHash, point: quote.point ?? null, why: d.why })
    // 用户把确认交给了 agent、报价不超过免问询额度：不问，直接开工，结果后附一句让 agent 告诉用户
    if (quote.kind === 'awaiting' && byAgent(exec, quote.point)) {
      if (confirms && confirms.busy(pid)) return deny(REASONS.confirmBusy)
      if (confirms && !confirms.claim(pid, 'agent')) return deny(REASONS.confirmBusy)
      const v = Number(r.plan?.version) || 0
      // 说明等确认成功后再附（settleConfirm），确认失败就不说「已替你确认」
      return { kind: 'allow', confirm: { pid, planHash, point: quote.point, byAgent: `确认了${v ? `第 ${v} 版` : ''}规划书，约 ${quote.point} 花生米，花生开始制作` } }
    }
    if (quote.kind !== 'awaiting' || typeof ask !== 'function') return panel()
    if (confirms && confirms.busy(pid)) return deny(REASONS.confirmBusy)
    const version = Number(r.plan?.version) || 0
    const which = `${version ? `第 ${version} 版` : ''}规划书`
    // 开着 pinned 时，在询问里写清用了几个用户自己的素材：用户说「全用我的」而规划书还没绑素材时，一眼能看出来
    let footage = ''
    if (r.plan?.pinned_footage === true) {
      const shots = (r.plan?.scenes || []).flatMap((sc) => sc?.shots || [])
      const mine = shots.filter((x) => x && x.pinned === true).length
      if (shots.length) footage = mine ? `其中 ${mine} 个分镜用你的素材，${shots.length - mine} 个用花生找的画面。` : `这版规划书没有指定你的素材，${shots.length} 个分镜都用花生找的画面。`
    }
    const a = await ask({
      id: 'huasheng-plan-confirm',
      header: '开始制作',
      question: `按${which}开始制作？报价 ${quote.point} 花生米。${footage}`,
      detail: '开始制作并扣花生米。开工之后的花费照免问询支付的设置处理。也可以先在右侧花生面板看规划书，再在那里点确认。',
      yes: { label: '开始制作', description: '开始制作并扣花生米' },
      no: { label: '先不做', description: '不开工，agent 停下来问你要改什么' },
    }, exec)
    if (a.kind === 'unavailable') return panel()
    if (a.kind !== 'yes') {
      const head = a.kind === 'cancel' ? `用户关掉了是否开始制作的询问（${which}，${quote.point} 花生米），` : `用户选择先不做（${which}，${quote.point} 花生米），`
      return deny(REASONS.declined(head, a.custom))
    }
    // 问用户的这段时间里：面板上可能已经确认了，规划书或报价也可能变了
    if (confirms && confirms.done(pid, planHash)) return deny(REASONS.confirmedAlready)
    const again = await readPlan(pid)
    const q2 = again.plan ? planQuote(again.plan) : null
    if (!again.plan || String(again.plan.plan_hash || '') !== planHash) return deny(REASONS.planChanged(again.plan ? '规划书已经更新' : '读不到最新的规划书'))
    if (!q2 || q2.kind !== 'awaiting' || q2.point !== quote.point) return deny(REASONS.planChanged(q2 && q2.kind === 'awaiting' ? `报价已变为 ${q2.point} 花生米` : '读不准最新的报价'))
    if (toFillOf(again.plan).length) return deny(REASONS.toFill(toFillOf(again.plan)))
    if (confirms && !confirms.claim(pid, 'agent')) return deny(REASONS.confirmBusy)
    return { kind: 'allow', confirm: { pid, planHash, point: quote.point } }
  }
  async function materials(refs, caption = false, extraArgs = [], cwd = '') {
    if (caption) {
      if (refs?.length !== 1) return deny('带理解结果的素材每次只能导入一个文件，这次没有上传。')
      const caps = (await readJson(['account']))?.capabilities
      if (caps?.material_caption === true) return { kind: 'allow' }
      return deny('当前花生没有确认支持带理解结果的素材导入，这次没有上传。要普通导入，请先去掉 --with-caption 重新报价。')
    }
    // 纯数字是素材库里已有的素材 id：已经导入、分析过，再用不扣费（hs material price 对它报 ALREADY_IN_LIBRARY），不用核价
    const raw = (Array.isArray(refs) ? refs : []).map(String).map((x) => x.trim()).filter((x) => x && !/^\d+$/.test(x))
    if (!raw.length) return { kind: 'allow' }
    // 相对路径按这次调用的 cwd 找（和 hs 一样）；没给 cwd 时插件找到的不一定是 hs 用的那个文件，按读不到报价处理
    const isUrl = (x) => /^https?:\/\//i.test(x)
    if (raw.some((x) => !isUrl(x) && !isAbsolute(x)) && !(cwd && isAbsolute(cwd))) return spend('导入素材（视频按秒扣花生米）', null)
    const list = raw.map((x) => (isUrl(x) || isAbsolute(x) ? x : resolve(cwd, x)))
    const r = await readJson(['material', 'add', ...list, ...(Array.isArray(extraArgs) ? extraArgs.map(String) : []), '--estimate'])
    const point = r && r.estimated_credits_partial !== true ? r.estimated_credits_total : null
    return spend('导入素材（视频按秒扣花生米）', point)
  }
  return async function check(raw, args = {}, exec = {}) {
    const a = args && typeof args === 'object' ? args : {}
    threshold = readLimit()
    const { point: quoted, ...d } = await single(raw, a, exec)
    // 只有 AI 生成视频、换音色的报价就是这次修改的价格（对话带附件时读到的是导入素材的价格，不算）
    const point = raw === 'video' || raw === 'style' ? quoted : undefined
    // 放行的要过成片后累计。对话带附件超额交给 dsh 审批时，审批只问附件的价，用户点了允许以后这次改片也会扣费：也要过累计。
    // AI 生成视频、换音色的审批问的就是这次修改本身的价，不再叠一层询问
    const viaAsk = d.kind === 'ask' && (raw === 'chat' || raw === 'answer')
    const what = (d.kind === 'allow' || viaAsk) && gate ? paidAfterRelease(raw, a) : ''
    if (!what) return d
    const pid = pidOf(a, null)
    if (!pid) return deny(REASONS.noPid)
    // 同一个操作：同一会话、同一项目、同一动作和参数、同一价格
    const key = [sidOf(exec), pid, raw, JSON.stringify(a), point ?? ''].join('|')
    const g = await gate.check(pid, what, exec, { key, point: point ?? null, holdKey: exec?.callId ? `${sidOf(exec)}:${exec.callId}` : '' })
    return d.kind === 'ask' && g.kind === 'allow' ? { ...d, ...(g.note ? { note: g.note } : {}) } : g
  }
  /** 单次核价 */
  async function single(raw, a, exec = {}) {
    const pid = pidOf(a, null)
    switch (raw) {
      case 'confirm':
        if (!pid) return deny(REASONS.noPid)
        return agentConfirm(pid, exec)
      case 'answer': {
        if (!pid) return deny(REASONS.noPid)
        if (a.video_generation !== undefined) {
          const v = await readJson(['video', 'generate', '--pid', pid, '--spec', JSON.stringify(a.video_generation), '--estimate'])
          const d = spend('AI 生成视频（答花生的视频表单）', v ? v.estimated_credits : null)
          if (d.kind !== 'allow') return d
        }
        const answers = Array.isArray(a.answers) ? a.answers : []
        if (!answers.length) return { kind: 'allow' }
        const show = await readShow(pid)
        // Flow：花钱、开工的问题交给用户在面板上答
        if (show && show.session) {
          if (!flowAnswersDecide(show.pending_questions || [], answers)) return { kind: 'allow' }
          // 交给 agent 时：问题里报的价不超过额度（没报价的开工问题也算）就替用户答
          const asked = (show.pending_questions || []).map((q) => `${q?.question || ''} ${(q?.options || []).join(' ')}`).join(' ')
          const pt = pointsIn(asked)
          if (byAgent(exec, pt, { needPoint: false })) return { kind: 'allow', note: DELEGATED_NOTE(`回答了花生的开工问题${pt !== null ? `（约 ${pt} 花生米）` : ''}`) }
          return deny(REASONS.flowAsk, { pid, planHash: '', point: null, why: 'flow' })
        }
        if (show && !answersMayApprove(show.pending_questions || [], answers)) return { kind: 'allow' }
        return planApproval(pid, show, '这次回答会批准的规划书')
      }
      case 'chat': {
        if (!pid) return deny(REASONS.noPid)
        // 消息常写在文件里（chat send @/path/msg.txt）：按文件内容判断；读不到按拿不准
        const text = atText(a.request, { cwd: a.cwd })
        const intent = text === null ? 'unclear' : classifyIntent(text)
        if (intent === 'approval' || intent === 'unclear') {
          const show = await readShow(pid)
          if (show && show.session) {
            // 花生还在跑时排队发的消息要等花生停下才送达，可能正落在它报价问「开始吗」上：像开工的话先不发
            const queued = a.delivery === 'queue' || a.delivery === 'auto'
            if (queued && show.state !== 'PAUSED' && (text === null || flowGoAhead(text))) return deny(REASONS.flowQueued)
            // Flow：在等用户确认卡片（停在 PAUSED，最后一轮开着卡片）时，替用户说「确认 / 继续制作」等于替用户点卡片
            const waiting = show.state === 'PAUSED' && Array.isArray(show.open_views) && show.open_views.length > 0
            if (waiting && (text === null || flowGoAhead(text))) {
              // 开着的只有审片 / 修改 / 交付卡片：面板不展示这类卡片，用户的修改（或「没有修改」）就由 agent 转告花生，照常发。读不到卡片列表时照拦
              const views = await readJson(['host', 'views', '--pid', pid])
              if (views && onlyEditCards(openCardsOf(views, show.open_views))) return { kind: 'allow' }
              // 交给 agent 时：替用户在对话里确认卡片（更推荐用 host call 点卡片）
              if (byAgent(exec, null, { needPoint: false })) return { kind: 'allow', note: DELEGATED_NOTE('在对话里替用户确认了花生的卡片') }
              return deny(REASONS.flowCard, { pid, planHash: '', point: null, why: 'flow' })
            }
            // 工作流在对话里报了价、问开始吗：替用户回「开始」等于替用户花钱，请用户在面板上回
            const textAsk = show.state === 'PAUSED' && show.awaiting_input === true && !(Array.isArray(show.open_views) && show.open_views.length) && flowTextAsksSpend(show.last_message)
            if (textAsk && (text === null || flowGoAhead(text))) {
              // agent 可以替用户开工，但每次都先弹窗请用户批准（带上花生的报价原话），和免问询额度无关
              const quote = String(show.last_message || '').replace(/\s+/g, ' ').trim()
              const said = quote.length > 300 ? `${quote.slice(0, 300)}…` : quote
              // 交给 agent 时：花生报的价不超过免问询额度就直接回「开始」；读不出价格、超过额度照常问
              const pt = pointsIn(quote)
              if (byAgent(exec, pt)) return { kind: 'allow', note: DELEGATED_NOTE(`按花生的报价（约 ${pt} 花生米）让它开始制作`) }
              if (typeof ask === 'function') {
                const r = await ask({
                  id: 'huasheng-pro-start',
                  header: '开工确认',
                  question: '让花生按它的报价开始制作吗？',
                  detail: `花生说：「${said}」开始后按实际用量扣花生米。`,
                  yes: { label: '开始制作', description: '把「开始」发给花生' },
                  no: { label: '先不开始', description: '不发，agent 停下来等你' },
                }, exec)
                if (r.kind === 'yes') return { kind: 'allow' }
                if (r.kind !== 'unavailable') {
                  const why = r.kind === 'cancel' ? '用户关掉了开工确认' : `用户选择先不开始${r.custom ? `，并说：「${String(r.custom).slice(0, 200)}」` : ''}`
                  return deny(`${why}，这条消息没有发出，也没有扣花生米。停下来用一两句话告诉用户，等用户决定；不要换别的说法重试。用户也可以在右侧花生面板回复花生。`)
                }
              }
              return { kind: 'ask', reason: `开工确认：花生说「${said}」，让它按这个报价开始制作吗？`, displayReason: { en: 'Huasheng: start production at the quoted price?', zh: `开工确认：花生说「${said}」，让它按这个报价开始制作吗？`, 'zh-CN': `开工确认：花生说「${said}」，让它按这个报价开始制作吗？` } }
            }
            return { kind: 'allow' }
          }
        }
        if (mayApprove(intent)) {
          const d = await planApproval(pid, await readShow(pid), '这条消息会批准的规划书', REASONS.chatHint)
          if (d.kind !== 'allow') return d
        }
        // 工作流的附件作为消息附件上传，不进素材库、不扣费（hs 的 flow-use 说明）：不核价
        if ((a.attachments || []).some((x) => !/^\d+$/.test(String(x).trim()))) {
          const show = await readShow(pid)
          if (show && show.session) return { kind: 'allow' }
        }
        return materials(a.attachments, false, [], a.cwd)
      }
      case 'chatQueue': {
        if (!pid) return deny(REASONS.noPid)
        const text = atText(a.request, { cwd: a.cwd })
        if (text !== null && !flowGoAhead(text) && classifyIntent(text) !== 'approval') return { kind: 'allow' }
        const show = await readShow(pid)
        if (show && !show.session && !mayApprove(text === null ? 'unclear' : classifyIntent(text))) return { kind: 'allow' }
        return deny(REASONS.flowQueued)
      }
      case 'video': {
        if (!pid) return deny(REASONS.noPid)
        const args2 = ['video', 'generate', '--pid', pid, ...(a.clip !== undefined ? ['--clip', String(a.clip)] : []), '--spec', JSON.stringify(a.video_generation ?? {}), '--estimate']
        const v = await readJson(args2)
        return spend(`AI 生成分镜视频（第 ${a.clip ?? '?'} 句）`, v ? v.estimated_credits : null)
      }
      case 'style': {
        if (a.setting !== 'voice' || a.preview === true) return { kind: 'allow' }
        if (!pid) return deny(REASONS.noPid)
        const v = await readJson(['style', 'voice', String(a.value ?? ''), '--estimate', '--pid', pid])
        return spend(`整片换音色为「${String(a.value ?? '').slice(0, 20)}」（全部重新配音）`, v ? v.credits : null)
      }
      case 'fast': {
        if (!pid) return deny(REASONS.noPid)
        const d = fastDecision(await readJson(['fast', '--pid', pid]))
        if (d.allow) return { kind: 'allow' }
        const zh = d.why === 'irreversible'
          ? `项目在排队，现在开优先处理是单向升级，执行时扣${d.point !== null ? `约 ${d.point} ` : ''}花生米，撤不回。${ASK_TAIL.zh}`
          : `读不出项目现在的阶段，开优先处理可能扣花生米且撤不回。${ASK_TAIL.zh}`
        const en = `Huasheng: enabling priority now may charge credits and cannot be undone. ${ASK_TAIL.en}`
        return { kind: 'ask', reason: zh, displayReason: { en, zh, 'zh-CN': zh } }
      }
      case 'create':
        return materials(a.material, false, [], a.cwd)
      case 'material':
        return materials(a.material, a.caption === true, a.estimateArgs, a.cwd)
      case 'card': {
        // agent 点工作流的卡片：只有用户在这个对话里说过「你替我定」才放行。预算在建项目时已经同意过，放行不再弹窗
        if (!delegated(sidOf(exec))) return deny(REASONS.cardUser)
        const tool = String(a.name || '').slice(0, 60)
        return { kind: 'allow', note: DELEGATED_NOTE(`点了花生的卡片${tool ? `（${tool}）` : ''}`, '说清你选了什么') }
      }
      case 'flowCreate': {
        // 用 Flow 建项目：建好就开始扣费，整条按 Flow 自己的流程花。开工一律问用户
        const id = String(a.flow || '')
        const f = /^\d{1,12}$/.test(id) ? await readJson(['flow', 'show', id]) : null
        const info = f && (f.info || f)
        const est = info && info.est_cost && typeof info.est_cost === 'object' ? info.est_cost : null
        const min = est ? pointOf(est.min) : null
        const max = est ? pointOf(est.max) : null
        const title = info && info.name ? String(info.name).slice(0, 30) : '这个工作流'
        const per = min !== null && max !== null ? `每分钟成片约 ${min}～${max} 花生米` : '预估花费读不到'
        if (max !== null) flowQuotes.set(id, { max, name: info && info.name ? String(info.name).slice(0, 30) : '' })
        const later = threshold > 0 ? `成片后你让 agent 改的，累计到免问询额度 ${threshold} 花生米时再问你` : '成片后你让 agent 改的，每次都会先问你'
        // 交给 agent 时：每分钟成片的预估上限不超过免问询额度就直接建（整条花费看片长，超支时面板提示）
        if (byAgent(exec, max)) return { kind: 'allow', note: DELEGATED_NOTE(`用「${title}」建了项目（${per}，整条花费看片长）`) }
        // 优先用带标题的提问卡片（dsh 的工具审批卡只有一行字、不换行）：标题说清这是预算确认
        if (typeof ask === 'function') {
          const r = await ask({
            id: 'huasheng-pro-budget',
            header: '开工预算',
            question: `用「${title}」做这条视频？${per}。`,
            detail: `建好项目就开始扣花生米，按实际用量计费，整条花费看片长；制作中不再单独问你，${later}。花生自己审片后决定重做的部分也按用量扣，有的工作流会反复重做、超出预估；花费超过预估两倍时右侧面板会提示，可以叫花生停下。`,
            yes: { label: '按这个预算开工', description: '建项目，花生开始制作并扣花生米' },
            no: { label: '先不做', description: '不建项目，agent 停下来等你' },
          }, exec)
          if (r.kind === 'yes') return { kind: 'allow' }
          if (r.kind !== 'unavailable') {
            const why = r.kind === 'cancel' ? '用户关掉了预算确认' : `用户选择先不做${r.custom ? `，并说：「${String(r.custom).slice(0, 200)}」` : ''}`
            return deny(`${why}，这次没有建项目，也没有扣花生米。停下来用一两句话告诉用户，等用户决定；不要换别的做法重试。`)
          }
        }
        // 没法弹提问卡片时交给 dsh 的审批：一行字，重点放前面
        const zh = `预算确认：「${title}」${per}，建好项目就开始扣费，制作中不再单独问你。允许开工吗？`
        const en = `Huasheng budget: "${title}" costs about ${min ?? '?'}–${max ?? '?'} credits per minute of video and starts charging when the project is created. Allow?`
        return { kind: 'ask', reason: zh, displayReason: { en, zh, 'zh-CN': zh } }
      }
      default:
        return { kind: 'allow' }
    }
  }
}

/** 存在 sessions.json 里的「成片后累计花费」基线 */
export const baselineStore = {
  get(pid) { const v = state.baselines.get(pid); return v && Number.isFinite(v.spent) ? v.spent : undefined },
  set(pid, spent) { state.set('baselines', pid, { spent, at: Date.now() }) },
}

/**
 * 规划书确认的登记，面板和 agent 两条路共用：同一个项目同时只走一条（busy），同一版不确认两次（done）。
 * busy 超过 ttlMs 自动作废（放行后工具没真跑、结果没回来时不会一直占着）
 */
export function createConfirms({ ttlMs = 10 * 60_000, holdMs = 5 * 60_000, now = Date.now } = {}) {
  const busy = new Map() // pid → { by, at }
  const done = new Map() // pid → { planHash, by, at }
  const busyOf = (pid) => {
    const b = busy.get(pid)
    if (b && now() - b.at > ttlMs) { busy.delete(pid); return null }
    return b || null
  }
  return {
    busy: busyOf,
    /** 占住这个项目；已经有一条在确认返回 false */
    claim(pid, by) { if (busyOf(pid)) return false; busy.set(pid, { by, at: now() }); return true },
    release(pid) { busy.delete(pid) },
    done(pid, planHash) { const d = done.get(pid); return Boolean(d && planHash && d.planHash === planHash) },
    mark(pid, planHash, by) { done.set(pid, { planHash, by, at: now() }) },
    /** 刚确认过（holdMs 内）的那一版：面板读状态时用，花生还没来得及改状态的读不显示成「待确认」 */
    recent(pid) { const d = done.get(pid); return d && now() - d.at < holdMs ? d : null },
  }
}

/** hs 的 job 状态里算「做完了」的：completed（hs 的 JobStatus）；succeeded / done 是老写法，照样认 */
const JOB_DONE = new Set(['completed', 'succeeded', 'done'])
/**
 * hs_commit plan confirm（或跟进它的 hs_job）的结果 → running（还在跑，job 里接着等）/ confirmed / failed。
 * hs 的写命令都按 job 跑：在等待时间内做完的同步返回 job_status: completed；没做完返回 status: running + job_id；
 * 失败是 isError；被停下（cancelled）不是 isError，只有 status: cancelled。带 exit_code 时要是 0。
 * 没有 job 字段的结果（不按 job 跑的 hs）只看 isError
 */
export function confirmOutcome(result) {
  if (!result || result.isError) return 'failed'
  const sc = structuredOf(result.value) || {}
  const state = sc.job_status ?? (sc.job_id !== undefined ? sc.status : undefined)
  if (state === 'running' || state === 'stopping') return 'running'
  if (sc.exit_code !== undefined && sc.exit_code !== null && sc.exit_code !== 0) return 'failed'
  if (state === undefined) return sc.status === 'cancelled' || sc.status === 'failed' ? 'failed' : 'confirmed'
  return JOB_DONE.has(state) ? 'confirmed' : 'failed'
}

/** agent 在弹窗里得到同意、确认成功后附在工具结果后的说明 */
export const AGENT_CONFIRMED_NOTE = (pid) => `[花生插件] 用户在弹窗里同意了开始制作，项目 ${pid} 的规划书已确认并付费，花生开始制作。用 hs_read wait 跟进；成片后按用户之前的要求处理，用户没要成片文件就不用导出。`

function registerGuards(ctx, cfg, reader, runHs, hooks, pay, confirms, scope = null) {
  /** hs 工具调用里的 --out：落在会话工作目录外时返回拒绝说明 */
  function outReason(exec) {
    if (!rawName(exec?.name)) return ''
    const outs = valuesOfArgv(exec.arguments?.argv, 'out')
    for (const o of outs) { const why = outsideWorkspace(o, exec); if (why) return why }
    return ''
  }
  /** 导出 --out 落在会话工作目录外时返回拒绝说明；读不出工作目录时不拦（交给 hs） */
  function outsideWorkspace(out, exec) {
    const session = exec?.agent?.session
    let root = ''
    try { const wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined; if (wd && session) root = wd.get(session) } catch { root = '' }
    root = root || session?.header?.cwd || ''
    const base = typeof exec?.arguments?.cwd === 'string' && isAbsolute(exec.arguments.cwd) ? exec.arguments.cwd : root
    if (!root || (!isAbsolute(String(out)) && !base)) return ''
    const target = resolve(base || root, String(out))
    const rel = relative(resolve(root), target)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return ''
    return `只能写到当前工作区里（${root}），这次的 --out 是 ${target}，这次调用没有发出。换成工作区里的路径再调。`
  }
  // pre-execute 核过价的调用；guard 用掉即删。要等人在 dsh 审批框里点允许的调用可能挂很久，过期放宽到 6 小时
  const approved = createOneShot({ ttlMs: 6 * 3600_000 })
  const check = createPreCheck({ reader, runHs, threshold: pay.settings.effective, gate: pay.gate, ask: pay.ask, confirms, delegated: (sid) => Boolean(sid && state.delegates.get(sid)?.on) })
  // 用户在对话里说「你替我定」/「我自己选」：记下这个会话的卡片交给谁。只看用户本人打的字
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || event.type !== 'user/message' || !session?.id) return
        const m = event.data || {}
        if (m.source && m.source.kind && m.source.kind !== 'user') return
        // 子 agent 会话里的「用户消息」是父 agent 写的任务，不是用户本人的话
        if (session.header?.origin === 'subagent' || session.header?.parentSession || session.meta?.origin === 'subagent') return
        const text = (Array.isArray(m.content) ? m.content : []).filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        const on = delegatesCards(text)
        if (on === null || Boolean(state.delegates.get(session.id)?.on) === on) return
        state.set('delegates', session.id, { on, at: Date.now() })
        console.log(`[dsh-huasheng] 会话 ${session.id.replace(/^session-/, '').slice(0, 8)} 的确认${on ? '交给 agent' : '收回给用户'}`)
      } catch (e) { console.warn('[dsh-huasheng] 读用户消息失败', e?.message) }
    })
  }
  const keyOf = (exec) => `${sidOf(exec)}:${exec.callId}`
  // pre-execute 放行时要附的说明，等结果出来、确认调用成功了才交给 hooks
  const callNotes = new Map()
  // agent 的 plan confirm 用户同意后放行的调用：调用键 → { pid, planHash, point }；结果是 job 时改按 job_id 记，等 hs_job 的结果
  const agentConfirms = new Map()
  const confirmJobs = new Map()
  /** agent 的确认有了结果：确认成了就和面板确认一样记账（同一版不再确认、清掉等人确认、读缓存作废），否则只放开占用 */
  function settleConfirm(exec, result) {
    let c = agentConfirms.get(keyOf(exec))
    let jid = ''
    if (c) agentConfirms.delete(keyOf(exec))
    else {
      if (parseCall(exec.name, exec.arguments)?.entry !== 'hs_job') return
      jid = String(exec.arguments?.job_id || '')
      c = confirmJobs.get(jid)
      if (!c) return
    }
    const out = confirmOutcome(result)
    if (out === 'running') {
      const sc = structuredOf(result.value) || {}
      if (!jid && sc.job_id) confirmJobs.set(String(sc.job_id), c)
      else if (!jid) confirms.release(c.pid) // 说在跑却没给 job_id：跟不了，放开
      return
    }
    if (jid) confirmJobs.delete(jid)
    confirms.release(c.pid)
    reader.forget(c.pid)
    if (out !== 'confirmed') return
    confirms.mark(c.pid, c.planHash, 'agent')
    hooks.confirmedHere(c.pid)
    hooks.putNotes(sidOf(exec), [c.byAgent ? DELEGATED_NOTE(c.byAgent) : AGENT_CONFIRMED_NOTE(c.pid)])
    console.log(`[dsh-huasheng] ${c.byAgent ? "用户把确认交给了 agent，agent" : "用户在弹窗里同意，agent"} 确认了项目 ${c.pid}（预估 ${c.point} 米）`)
  }

  ctx.inject(['tools'], (t) => {
    // 插件自己的工具：agent 只读免问询支付设置；改只由用户在首页改
    if (typeof t.tools.register === 'function') t.effect(() => t.tools.register(paymentToolDef({ settings: pay.settings })), `dsh-huasheng: ${PAYMENT_TOOL}`)
    t.on('tools/pre-execute', async (exec, next) => {
      // 按命令名读成动作类别；一律交给人的在最终 guard 里拒
      const call = parseCall(exec.name, exec.arguments)
      const kind = call && !call.human ? call.kind : ''
      // 直接编辑前先备好「clip 位置 → 分镜」对照，时间线才能把这次编辑写对分镜号
      if (kind && CLIP_EDITS.has(kind) && call.args?.clip !== undefined) await hooks.ensureFrames(pidOf(call.args, null))
      // 写本机文件的参数（export、clip srt 的 --out）由 hs 写、不受 dsh 的沙箱约束：只许写进会话的工作目录
      { const why = outReason(exec); if (why) return { kind: 'deny', reason: why } }
      if (!kind || !GATED.has(kind)) return next()
      // 一次性放行按调用 id 记；没有 id 的扣费调用认不出是哪一次，不放
      if (!exec.callId) return { kind: 'deny', reason: '这次调用没有调用 id，插件没法核对是哪一次，没有发出。重新调用一次即可。' }
      let d
      try { d = await check(kind, call.args, exec) } catch (e) {
        console.warn('[dsh-huasheng] 核价出错', errText(e))
        d = { kind: 'deny', reason: '核对报价时出错，这次调用没有发出。等半分钟再调一次；仍不行就停下，告诉用户请他在右侧花生面板或花生网页上操作。' }
      }
      if (d.kind === 'deny') {
        if (d.human) hooks.askHuman(sidOf(exec), d.human.pid, d.human.planHash, d.human.point, d.human.why)
        return { kind: 'deny', reason: d.reason }
      }
      // 免问询额度内直接放行时附的说明（花了多少、替用户确认了什么）：这次调用真的成功了才附上（见 post-execute）
      if (d.note) callNotes.set(keyOf(exec), d.note)
      // 交给 dsh 的审批：用户点「允许一次」才执行，拒绝或审批不可用时 dsh 自己拒绝。用户点允许后最终守卫要认得这次调用
      if (d.kind === 'ask') { approved.add(keyOf(exec)); return { kind: 'ask', reason: d.reason, displayReason: d.displayReason } }
      if (d.confirm) agentConfirms.set(keyOf(exec), d.confirm)
      const out = await next()
      if (out && out.kind === 'deny') {
        // 后面的监听器拦下了：工具不会跑，放开占用、不留放行记录
        callNotes.delete(keyOf(exec))
        if (pay.gate && typeof pay.gate.release === 'function') pay.gate.release(keyOf(exec))
        if (d.confirm) { agentConfirms.delete(keyOf(exec)); confirms.release(d.confirm.pid) }
        return out
      }
      approved.add(keyOf(exec))
      return out
    })
    // 单调的最终拒绝：别的 pre-execute 监听器提前放行也越不过它
    // agent 改免问询支付（工具、命令行、写文件）直接拒绝，不交给人审批
    // 不生效的工作区：花生工具一律拒绝（正常情况下这些工具已经对 agent 隐藏，这里兜底）
    t.effect(() => t.tools.guard((exec) => (scope && (scopedToolName(exec.name, [PAYMENT_TOOL]) || readsServer(exec, SERVER_NAME)) && !scope.agentAllowed(exec.agent) ? OUT_OF_SCOPE_REASON : undefined)
      ?? (outReason(exec) || undefined)
      ?? paySettingReason(exec, { settingsFile: SETTINGS_FILE })
      ?? guardReason(exec, { approved, hsCommand: cfg.hsCommand, serverName: SERVER_NAME, key: keyOf(exec) })), 'dsh-huasheng: guard')
    // 守卫拦下、等人确认的项目后来在别处确认了（花生网页、另一个会话）：在 agent 下一次调 hs 工具的结果后面附上说明
    t.on('tools/post-execute', async (exec, result, next) => {
      const d = await next()
      if (!rawName(exec.name)) return d
      const own = callNotes.get(keyOf(exec))
      callNotes.delete(keyOf(exec))
      if (own && result && !result.isError) hooks.putNotes(sidOf(exec), [own])
      settleConfirm(exec, result)
      const placement = await hooks.placementNote(exec, result).catch(() => '')
      if (placement) hooks.putNotes(sidOf(exec), [placement])
      const notes = hooks.takeNotes(sidOf(exec))
      if (!notes.length) return d
      const out = withNote(d, result, notes.join('\n'))
      if (!out) hooks.putNotes(sidOf(exec), notes)
      return out || d
    })
    t.on('tools/result', (exec, result) => {
      // 用户拒绝了审批、调用被中止：放行记录和附注作废
      approved.take(keyOf(exec)); callNotes.delete(keyOf(exec))
      // 成片后的修改结果回来了：不再算在途，账单缓存作废（下一次检查读到这次的花费）
      if (pay.gate && typeof pay.gate.release === 'function') pay.gate.release(keyOf(exec))
      try { const pid = rawName(exec.name) ? pidOf(exec.arguments, null) : ''; if (pid) reader.forget(pid, ['bill']) } catch { /* 读缓存作废失败不影响 */ }
      try { if (rawName(exec.name)) settleConfirm(exec, result) } catch (e) { console.warn('[dsh-huasheng] 记录确认结果失败', e?.message) }
      try { hooks.observe(exec, result) } catch (e) { console.warn('[dsh-huasheng] 记录花生调用失败', e?.message) }
    })
  })
}

/** 工作流超支时附给 agent 的说明：不停工，汇报时顺带说一句 */
export const OVERSPEND_NOTE = (pid, total, est, perMin, minutes, done = false) => `[花生插件] 项目 ${pid} 已花 ${total} 花生米，超过建项目时的预估（${perMin && minutes ? `每分钟约 ${perMin}，按成片 ${minutes} 分钟算` : ''}约 ${est}）${OVERSPEND_X} 倍多${done ? '。视频已经做好，不用叫停：下次汇报时顺带用一句话告诉用户一共花了多少、超出预估。' : '，可能是花生在反复重做。不用停下来问用户：下次汇报时顺带用一句话告诉用户已花多少、超出预估，右侧面板可以点「叫花生停下」；用户说停就停。'}`

/** agent 替用户做了确认后附在工具结果后的说明：一句话告诉用户，不等回复 */
export const DELEGATED_NOTE = (did, extra = '') => `[花生插件] 用户在这个对话里把确认交给了你，你刚替用户${did}。在这次回复里用一句话告诉用户（${extra ? `${extra}，` : ''}比如「已替你确认，约 N 花生米，花生开始制作」），不用等他回复，接着用 hs_read wait 跟进；用户说不对就停下按他说的改。`

/** 带 clip 参数、时间线要写分镜号的直接编辑工具 */
const CLIP_EDITS = new Set(['clip', 'footage', 'video'])

/**
 * 给 tools/post-execute 的决定附一段文字：accept 加在内容后面，block 加在反馈后面。
 * 换了结构化值（value）的决定不能再改内容，返回 null，留到下一次。
 */
export function withNote(decision, result, text) {
  const block = { type: 'text', text }
  if (decision.kind === 'block') return { ...decision, feedback: [...(decision.feedback || []), block] }
  if (decision.kind !== 'accept' || decision.value !== undefined) return null
  return { ...decision, content: [...(decision.content || result?.content || []), block] }
}

/** 首次引导：用户还没表态过免问询支付时加这一条 */
const ONBOARD = (s) => `- **首次引导**：用户还没设置过免问询支付。第一次替用户用花生做视频、交给花生之前，用一两句话告诉用户：「开始制作前都会弹窗请你批准价格（也可以在右侧面板点确认）；开工之后的花费默认开启免问询支付，额度 ${s.limit} 花生米：生成视频、换音色这类单次报价不超过 ${s.limit}、成片后累计修改不超过 ${s.limit} 时我会直接做，超过会先问你；想关掉或改额度，在左侧栏「花生AI」首页改。」说完按现在的设置继续，不要追问，也不要替用户设置。`

/**
 * 用户素材的做法：能力由 hs 从后端读取。
 * 否则照普通导入：报价、导入、等分析完再建项目，成片后按 clip_from / video_uuid 核对
 */
const PINNED_FOOTAGE = `- 用户要用自己的素材时，建项目前先用 hs_read account（不带 pid；如果要用 --locale 建项目，这里带同一个 --locale）看结果里的 capabilities，判断新版花生标准工作流是否能用；已有项目看 hs_read project show 的 pinned_footage。只有对应结果的 pinned_footage 为 true 才默认用下面的指定做法；项目建好后按 project show 的结果再确认。没有这个字段、读失败或用户只想让花生自己挑，都走上面的普通素材流程。
- **指定用户素材**：分镜指定了素材后，花生从这个文件的第 0 秒起播，播满分镜时长，不会自己挑片段。
  1. 先问清哪些画面用用户的、配哪段口播。规划前比一下素材总时长和目标片长：不够时直说，并说哪几个分镜会用素材库画面或动画，让用户选。
  2. 上传前在本地按分镜切段（比如 ffmpeg；先确认本机有这类工具，不要假设）：一个分镜一个文件，从你要的那一刻开始，长度不短于分镜（分镜时长看规划书或 clip ls）。同一个文件不要绑给几个分镜，要用同一条素材就切成不同的段。画幅和成片不一致会有黑边，比分镜短会循环播放；遇到这类情况或素材不够，先告诉用户再继续。
  3. 按切出的那一段照实写理解结果（不是整条原片），一次一个文件用 hs_write material add（不带 pid），argv 为 [<文件>, "--with-caption", <JSON 或 @JSON 文件>]。只有 hs_read account 的 capabilities.material_caption 明确为 true 才能这样导入；否则用普通导入，先报价，再按支付规则执行。下面每个键都要带，macro_summary / description 不能为空。视频：{"asset_understanding":{"video_identity":{"primary_category":"","identity_description":""},"macro_summary":"画面里有什么","vibe_and_style":"","global_routing_tags":{"core_entities":[],"core_events_or_memes":[],"core_landmarks_or_objects":[]},"timeline_highlights":[{"time_range":"[00:00:00-00:06:00]","phase_description":""}]}}；图片：{"description":"画面里有什么","basic_attributes":{},"entity_recognition":{}}。返回的 file_id 就是素材 id；带理解结果的导入被拒时，不会自动改用普通导入；要改用普通导入，先去掉 --with-caption 重新报价。
  4. 选放法：看 hs_read plan confirm --estimate 的 cost.items 里 type 为 clip 的那一项。free_reason 是 member（会员检索免费）时直接「成片后替换」：照常请用户确认，成片后再把目标分镜改成 \`| 素材: @素材id\`。不是会员时先问用户一次：「规划时占位」省下这些分镜的检索费（每个约 5 花生米），但要等素材备好才开工；「成片后替换」出片快，但要替换的分镜也付检索费。用户说过「省钱」（占位）或「快点」（替换）就不用问。占位：规划书出来后先把目标分镜改成 \`| 素材: 待填\`，素材导入后改成 \`| 素材: @素材id\`，再请用户确认。选定后用一句话告诉用户用了哪种、为什么。
  5. 分镜行由花生改，用 hs_write chat send，pid 参数放项目号，argv 为 ["--attach", <素材id>, "把分镜 N 的素材改成 | 素材: @<素材id>"]。要带 --attach：花生只认这次对话附过的素材和建项目时 --material 圈选的素材。占位时不用 --attach，说改成 \`| 素材: 待填\`。
  6. 规划书的版本说明（「第 N 版：…分镜X 指定素材…」）只列这一版改了什么，不是全部绑定，不要据此推断哪些分镜绑了素材：核对绑定看 hs_read plan show 的 scenes[].shots[].pinned（hs 给出 scenes[].shots[].material 时也看它）。一次绑几个分镜时尽量放在同一条 chat send 里、写全这几个分镜行；一条消息最多 8 个 --attach，超过就分几条发，每条写全它涉及的分镜行。
  7. 还有待填的分镜时花生不会开工：插件会拦下确认并说是哪几个分镜。把这些分镜填上 @素材id，或改回交给花生检索（\`云端\`，圈选了本地素材的项目也可以 \`本地优先\`），再请用户确认。规划书已确认后花生才说还有待填时，同样用第 5 步的 chat send 让花生补上。
- 花生标准工作流用了用户素材时，成片后用 hs_read clip ls 逐个分镜核对（其他工作流的项目不能用 clip ls，照花生的说法转告）：clip_from 是 1（本地素材）或 3（本地召回）且 video_uuid 是那条素材的 id 才算用户素材，0 是素材库画面；指定过的分镜要 clip_from 为 1 且 video_uuid 对得上你绑的那段（带了 pinned: true 说明花生锁定了它，没带不算没换上）；时长和你答应用户的一致；没有两个分镜放同一段画面。对不上的照实告诉用户。没查过这几项不要说「核对过」，也不要凭印象说「全部用了你的素材」。花生改一轮后可能换回素材库画面，改完再核对一次。
`
const PLAIN_FOOTAGE = `- 用户要用自己的素材（工作区里的视频、图片）时：先用 hs_read material add <文件> --estimate（不带 pid）报价并告诉用户（导入视频按秒扣花生米），再用 hs_commit material add <文件> 导入，然后用 hs_read material ls 等它们都变成 ready（视频分析要几分钟，分几次查），之后才 hs_write project create，用 --material 带上素材 id（没分析完的素材花生用不上）。
- 花生标准工作流用了用户素材时，成片后用 hs_read clip ls 逐个分镜核对（其他工作流的项目不能用 clip ls，照花生的说法转告）：clip_from 是 1（本地素材）或 3（本地召回）且 video_uuid 是用户那条素材的 id 才算用户素材，0 是素材库画面。照实说哪几个分镜是、哪几个不是。没查过不要说「核对过」，也不要凭印象说「全部用了你的素材」。花生改一轮后可能换回素材库画面，改完再核对一次。
`

/** 系统提示随免问询支付设置变化：每次组装时读当前设置 */

/** 花生标准工作流和工作流列表 skill 的名字和正文 */
export const FLOWS_SKILL = 'huasheng-flows'
/** 每一行后面接上作者写的「要给什么」（guide(id)，读不到的不写） */
export const flowsSkill = (lines, guide = () => '') => (lines && lines.length ? `# 现在上架的做视频方式

花生标准工作流和作者做好的工作流摆在同一级，按用户要的效果、怎么花钱、能改到什么程度来挑。技能市场的公开列表，每小时更新。括号里的 flow 编号只在调命令时用，不要对用户说；对用户直接说工作流名字，不加「Pro」之类的分类前缀。每分钟的预估照写，不要替用户按片长折算整条（短片有固定开销）。「要给什么」是作者写的说明（截短），要看全文或这里没写时用 hs_read flow show <编号> 读它的 guide_text；作者没写时按成段口播稿交。

- 花生标准工作流（不是 flow，没有编号；建项目不带 --flow）：按口播稿配素材画面和动画；先出规划书和报价，用户批准价格后才开工扣费；成片后能逐句改口播、换某一镜的素材、加改动画、换音色；一般更便宜、更快。没有每分钟的固定价。只有会员才有 0 花生米的情况：会员做纯素材口播、用会员免费音色、不开加速且没有其他计费项时，首次成片 0 花生米；非会员没有这一条，不要对非会员说「0 花生米」或「免费」；动画另计，以规划书出来后的报价为准。

${lines.map((l) => { const id = (/（flow (\d+)）/.exec(l) || [])[1]; const g = id ? guide(id) : ''; return g ? `${l}\n  要给什么：${g}` : l }).join('\n')}
` : '')
/** 还没读到列表时 huasheng-flows 的正文：skill 一直列出，免得 agent 按系统提示去加载时找不到 */
export const FLOWS_PENDING = `# 现在上架的做视频方式

插件还没读到列表（刚启动，或读失败了）。花生标准工作流始终可选：不是 flow，没有编号，建项目不带 --flow，先出规划书和报价、批准后才开工。其他工作流用 hs_read flow ls 查，再用 hs_read flow show <编号> 看某个工作流要用户准备什么（guide_text）和每分钟的预估花费。对用户直接说工作流名字，不加「Pro」之类的分类前缀，不说 flow 编号。
`

/** hs 没装或太旧时的系统提示：只说明现状，让 agent 告诉用户怎么装 / 升级 */
export const HS_UNAVAILABLE_PROMPT = (problem) => `## 花生（hs）现在用不了
dsh-huasheng 插件已启用，但花生命令行 hs 不可用：${problem}
用户要用花生做视频时，把这件事和装 / 升级的方法照实告诉用户，不要用别的工具或命令行替代花生，也不要自己去装或升级 hs。`

export const SYSTEM_PROMPT = (s, home = null, flows = []) => {
  const dl = home ? defaultsLine(home, home.prefName || '') : ''
  const threshold = effectiveLimit(s)
  return `## 花生（视频制作）
用户要做视频时，用 hs 的 MCP 工具委托花生（工具名 mcp__${SERVER_NAME}__hs_read / hs_write / hs_commit / hs_help / hs_job，上面有 hs 的流程说明）。命令写在 command 里、其余参数写在 argv 里；项目号只放在 pid 参数里，不要再在 argv 里写 --pid（两处都写 hs 会拒绝），不针对某个视频的命令（material add、material ls、account、flow ls、pref ls、voice ls 等）不带 pid。不知道某条命令的参数时先 hs_help 查，不要自己编参数。下面的规则和 hs 说明冲突时以下面为准。
- **入口按命令和参数定，和扣不扣费无关**：hs_commit 只用于 plan confirm（不带 argv）、video generate、style voice <音色>（不带 --preview）、fast on、host call、不带 --with-caption 的 material add，以及这几种带参数的：带 --video-generation 的 chat answer、--attach 是本地文件或网址的 chat send、带 --fast 或（不带 --flow 时）--material 是本地文件或网址的 project create。其余写操作走 hs_write：chat send、chat answer、project create（含 --flow，--material / --attach 只是素材库里已有素材的数字 id 时也是）、带 --with-caption 且能力已确认的 material add、clip 和 mg 的编辑，哪怕成片后它们会按用量扣花生米。用错了 hs 会拒绝并说该用哪个，照它说的换。
- **只用这些 MCP 工具操作花生**，批量任务（做多条视频等）也逐个用工具调。不要在 shell 里运行 hs 命令行的写操作（make、plan confirm、publish、project rm、material add/rm、pref rm、fast on、chat send、chat answer、video generate、style voice 等）：会绕过确认规则，插件会拦下。
- 在这里没有卡片：规划书、价格、制作进度、分镜预览和与花生的完整对话都显示在用户界面的**右侧花生面板**里，用户能看到全部内容。不要调 hs_open_workbench、hs_preview_timeline、hs_choose_footage 这类打开卡片的工具。
- 选题和写稿：用户要做视频但还没定题目或角度时，先加载 huasheng-topic skill，和用户讨论选题、角度和时长；用户没给成稿时，加载 huasheng-script skill，在对话里写出初稿给用户看，改到用户满意再作为成段口播交给花生。用户说「直接做」才跳过给用户看稿。动画个数和位置只在用户提了要求时写进需求，其余交给花生规划。
- 回复用户要简短：一两句话说结论和你的判断（是否符合用户意图、有没有要改的），不要逐场景复述规划书、文案或分镜，需要细看时让用户看右侧花生面板。你自己写的初稿不受这条限制，要完整贴给用户看。对用户说「素材画面」「动画」，不说 b-roll、clip、MG 这类内部说法。
- 免问询支付：现在${settingsLine(s).replace('免问询支付', '')}。开关和额度只由用户本人在左侧栏「花生AI」首页（插件设置）改，你不能改（会被拦下）；用户想改时请他去那里改。
- **把确认交给你**：用户在这个对话里说过「你替我定」「全程不要我确认」「不用问我」这类话，制作中的确认就由你替用户做：花生标准工作流开工（hs_commit plan confirm）、其他工作流建项目、工作流的卡片和开工问题、花生在对话里报价问「开始吗」。插件按用户的原话判断，你不能自己认定；单笔不超过免问询额度时直接放行，超过额度或读不到价格照常弹窗问用户。每替用户确认一次，在同一条回复里用一句话告诉用户做了什么、大概多少花生米，不用等他回复，接着跟进。用户又说「我自己来确认」，就回到下面的默认做法。面板上不显示「已交给你」这件事：用户问起时，告诉他是因为他说过哪句话，说「我自己来确认」就收回。删除、投稿这类撤不回的操作不管有没有交给你都由用户本人做。
- 开始制作（批准规划书）默认每次都要用户本人批准价格，和报价多少、免问询额度无关；免问询额度只管开工之后的花费。规划书写好后（hs_read wait 到 PLAN_READY），用 hs_read plan confirm --estimate 读报价，用一两句话说规划书是否符合用户要求和报价，然后直接调 hs_commit plan confirm（不带 argv，不要自己加参数）：dsh 会弹窗请用户批准这个价格，用户也可以改在右侧花生面板点确认。不要先在对话里问用户「开始吗」，弹窗就是这个问题。用户拒绝了就停下，问用户想改什么。不要用 chat answer、chat send（「确认」「开始制作」之类）或命令行去批准，会被拦下。插件说已在面板请用户确认时（弹不了窗、读不准报价），请用户去面板点确认，然后停下等；用户在面板确认后插件会自动发来通知：不要问用户确认了没有，收到通知再用 hs_read wait 跟进。
- 其他花钱的步骤（hs_commit 的 video generate、style voice、不带 --with-caption 的 material add）：${threshold > 0 ? `不超过 ${threshold} 花生米插件直接放行，不用先问用户（这条盖过 hs 说明里「hs_commit 前要用户同意」）；超过或读不到报价时` : '有花费时'}会弹出审批请用户决定，用户拒绝就停下告诉用户，不要换个命令重试。开优先处理（hs_commit fast on）：确认规划书之前切换不花钱、直接放行；项目已经在排队时开优先是撤不回的升级，不管多少钱都会弹窗问用户。
- **花生标准工作流的提问由你来答**：右侧面板只把花生标准工作流的问题列出来，没有回答按钮，所以不要叫用户「去面板点一下」。用 hs_write chat answer 替用户答（带 --video-generation 时是 hs_commit chat answer）。花生给了选项时答选项编号或选项原文，几个问题按顺序一题一个答案；要用自己的话答加 --raw。用户说过的要求照着答；花生问「要不要按这个价改 / 开始换吗」，而这正是用户刚提的修改，就直接答「要」，在同一条回复里用一句话告诉用户改什么、大概多少花生米。花费由插件按免问询额度把关：额度内直接发出，超过额度插件会弹窗问用户，你不用另外再问。只有花生问的是用户没提过、拿不准的选择（比如只换一部分还是全换，用户没说），才在对话里问用户一句。
- 成片后的修改（chat send 让花生改、chat answer、clip edit / add / split / merge / dub / retry、clip pick --candidate 换素材、mg add / edit、video generate、style voice）按用量扣花生米，多数事先没有报价。${QUOTE_MODE === 'ask'
    ? '每个这类修改第一次调用时插件会拦下一次并给出价格（免问询额度内也一样）：先用一句话告诉用户要改什么、大概花多少，问用户要不要改，用户同意后用同样的参数再调一次。'
    : '免问询额度内插件直接放行，并在工具结果后附上价格：每做一个这类修改，都在同一条回复里用一句话告诉用户改了什么、大概花了多少花生米。'}clip pick --file 换上用户自己的文件不扣费。另外插件按项目累计成片后的花费，${threshold > 0 ? `达到 ${threshold} 花生米` : '每次修改前'}会弹窗问用户是否继续；用户选停下或你收到拦截说明时，停下告诉用户已花多少，不要换命令重试。删句（clip rm）、隐藏或显示动画（mg hide / show）、撤销（history undo）不扣费。
- 用 chat send 让花生重新找画面（如「换回网上的画面」「换个素材」）时花生会重新检索素材，每个分镜约 5 花生米，插件和 hs 都读不到这笔的报价：${QUOTE_MODE === 'ask' ? '发之前先告诉用户涉及几个分镜、约多少花生米，用户同意再发' : '在同一条回复里告诉用户涉及几个分镜、约多少花生米'}。
- 已经和用户说定的东西（语速、慢放倍数、音色、时长等）要改之前，先告诉用户改什么、为什么，问用户同意再改；不要自己换成别的值。
- 编号：花生的视频由「分镜」组成，一个分镜是一句或连续几句口播共用的一个画面（动画分镜可以盖住几句）。hs_read clip ls 的 frames 里 no 是分镜号，clips 是这个分镜包含的句子位置。跟花生说话、向用户转述时按分镜号说（和花生网页一致）；clip 命令的第一个参数、所有命令（chat send、mg add、video generate 等）的 --clip 参数都是句子位置（clips 里的 idx），不是分镜号。两套编号不要混用。
${PLAIN_FOOTAGE}${PINNED_FOOTAGE}- 汇报花了多少花生米时以实际扣费为准（hs_read account bill，pid 参数放项目号；或面板上的数），导入素材的解析费也算在内。
- 成片之前（还在规划书阶段）没有可以直接编辑的句子：改口播、换素材、加删句子一律用 hs_write chat send 告诉花生，不要用 clip、mg 这类编辑命令。成片之后，小改动才用编辑命令。
- 投稿（在花生网页上）、删除项目 / 素材 / 偏好 / 动画一律由用户本人操作，插件会拦下，不要尝试。
- hs 的结果里带 update（有新版本）时，告诉用户有新版本、请他在终端运行 hs upgrade 后重启 dsh；不要自己调 hs_commit upgrade，插件会拦下。
- **对用户的说法**：可选的做法摆在同一级：花生标准工作流，和知识百大、手绘科普这类工作流。对用户直接说名字——「花生标准工作流」「知识百大工作流」——不加「Pro」之类的分类前缀，不说 Flow，不说编号。不管选哪种，干活的都是「花生」：说「让花生改」「花生在等你在卡片上确认」「花生提了问题」，不说「让 Flow 改」「Flow 在等你」。下面写的 Flow、flow 是 hs 命令里的叫法，只在调命令时用。
- **花生标准工作流和其他工作流的差别**要如实告诉用户（按各自的特点讲，不按分类讲）：
  - 花生标准工作流：花生按稿子配素材画面和动画；先出规划书和报价，用户批准价格（弹窗或面板上）才开工扣费；成片后能逐句改口播、换某一镜的素材、加改动画、换音色，成片后的修改按用量扣花生米。一般更便宜、更快。
  - 其他工作流：每个是作者做好的一套成型风格（知识区百大、手绘科普、3D 讲解、MV 等），风格更强、更有辨识度，但每个工作流只做自己那一类。没有花生标准工作流那种开工前的统一报价：建好项目就开始扣花生米，列表里的预估是每做 1 分钟成片的花费和耗时。很多工作流有自己的规划书或确认卡片（比如知识百大工作流会出可以改的规划书），在面板上请用户确认后再往下做，各个工作流的步骤不一样；成片后只能用文字让花生改，不能像花生标准工作流那样逐句编辑；耗时一般更长。
- **花生标准工作流的价格**：不要报每分钟多少花生米或「免费」这类说法来概括所有项目。只有会员才有 0 花生米的情况：会员做纯素材口播、用会员免费音色、不开加速且没有其他计费项时，首次成片 0 花生米；非会员没有这一条，不要对非会员说「0 花生米」或「免费」；动画另计，素材导入和成片后修改也可能收费。告诉用户花生标准工作流先出规划书和报价、批准后才扣费，具体多少以规划书报价（hs_read plan confirm --estimate）为准。
- **选哪种**：先加载 ${FLOWS_SKILL} skill 看现在上架的工作流（花生标准工作流也在里面；其余是编号、每分钟花费、要给什么）。用户点名了花生标准工作流或某个工作流，就照用户说的做（点名工作流时也要从列表里取编号、说清每分钟的预计花费）。用户没说时，在选题定下、动笔写稿之前（用户已经给了成稿就在交给花生之前）用提问工具问一次：选项是「花生标准工作流」，加上最多 3 个题材、画幅都对得上的工作流（选项名直接写名字，不加前缀；没有对得上的就只说花生标准工作流、不问）；每个选项写清适合什么、怎么花钱、能控制到什么程度：花生标准工作流写「先出规划书和报价、批准后才扣费，成片后能逐句改」（价格以规划书报价为准，不报每分钟数），其他工作流照列表写每分钟成片的预计花费和耗时（照列表写每分钟的数，不要替用户按片长折算整条：短片有固定开销，按比例折算会算少）。不要替用户选，也不要说哪个「热门」「推荐」。
- 用户选了某个工作流（不是花生标准工作流）：先 hs_read flow show <id> 读它的 guide_text（作者写的「要给什么」），按它准备材料：要口播稿就照常写稿给用户看，要一句话想法、录音或素材就按它说的准备；再用 hs_write project create --flow <id> --script "..." 建项目（会弹窗请用户确认：建好就开始扣费）；工作流要用户的录音、视频、图片时，用 --material <文件> 带上（工作流的附件直接交给工作流，不进素材库、不扣导入费）。建好以后再发文件用 chat send --attach <文件>（hs_commit）。guide_text 是空的就按成段口播稿交。这类项目的规划书、选图等确认步骤由工作流在面板的卡片上出（每个工作流不一样），不走花生标准工作流的命令（上面确认规划书和指定用户素材的做法也不适用）：不要对它用 plan、clip、mg、style、fast、video 这些命令；要改什么用 hs_write chat send 告诉花生。花生停下提了问题（hs_read project show 里有 pending_questions）时用 hs_write chat answer 答，没有待答问题时用 chat send。
- **接手已有项目**：用户消息里带着项目号（「打开花生项目《…》（项目 123）…」或「接着《…》（项目 123）继续改」）时，这个项目已经存在：先用 hs_read project show（pid 参数放项目号）看状态，右侧面板会自动打开这个项目。用户只是说「打开 / 我看看 / 继续做」时，用一句话告诉他现在到哪一步（已出片 / 还在做 / 规划书待确认），让他看右侧面板；不要改任何东西，不要自己审片，也不要追着问要改什么。用户接着说了要改什么，再按他说的改；不要 hs_write project create，不要重新出规划书，也不要 hs_commit plan confirm（除非 hs 显示规划书正在等确认）。修改按成片后计费，插件照常守额度。
- 现在上架的工作流${flows.length ? `有 ${flows.length} 个` : ''}（花生标准工作流也在 ${FLOWS_SKILL} 里）：要选哪种、用户问有哪些工作流或点名了某个工作流时，先加载 ${FLOWS_SKILL} skill 看列表，不要凭记忆说。
- 说花费一律用「花生米」，不说「积分」。
- hs 返回 RATE_LIMITED、TIMEOUT 或 DEADLINE_EXCEEDED 时，等一会儿安静地重试，不用告诉用户；一直失败或影响到结果时才说。
- 工作流项目制作中会在右侧花生面板打开卡片（规划书、选图、审片等），卡片默认由用户本人在面板上点；只有用户在这个对话里说过「你替我定」「不用问我」这类话，你才替他处理卡片（见下一条；这条盖过 hs 说明里「不要替用户点卡片、答卡片」），不要替用户说「确认」「继续制作」越过卡片。用 hs_read wait 跟进；返回 awaiting_input 或 open_views 不为空，就是花生在等用户（审片、修改、交付这类成片后的卡片不管在哪个阶段面板都不展示，不算在等用户确认：花生开了这类卡片或在成片后问要不要改，就告诉用户成片好了、问他要不要改，不要请用户去面板填卡片；用户说了要改什么，用 hs_write chat send 原样转告花生；用户说不用改或把卡片交给你，就用 hs_write chat send 回「没有修改」，花生才会收尾。READY 时先看花生最后一句话：它说还在重出、重烤、等视频出来再审片，就告诉用户「还在收尾」，几分钟后再 hs_read wait，不要说已经做完；它在等用户对样片表态，就把它说的转告用户，用户说了怎么办再用 chat send 告诉花生），停下用一两句话告诉用户去面板看卡片。花生的问题和卡片都已经显示在面板上：要用户回答的，用一句话请他去面板，不要再用提问工具在对话里问一遍。用户在卡片上提交（确认规划书、确认配图等）或在面板上回答花生的问题后，插件会告诉你（你在跑时附在下一次 hs 调用的结果后面，空闲时是一条「[花生面板]」开头的通知），那时再用 hs_read wait 跟进，不用等用户来问；你已经在跟进这个项目，就只回一句或继续等，不用重复汇报。花生提的问题涉及花费、开工或确认时请用户在面板上答。花生在对话里报价、问「开始吗」时，先把报价告诉用户；用户说要开始，你再用 chat send 回「开始」，插件会弹窗请用户批准（用户也可以在面板上直接回复）。用户没把卡片交给你时，卡片上的确认（规划书、选图等）只能用户自己点：用一句话请他去面板，或告诉他说一声「你替我定」就由你来，然后停下，不要反复 wait 干等；横竖屏、风格这类用户已经说过要求的问题可以照用户的话替他答。
- **替用户处理卡片**（只在用户说过「你替我定」「不用问我」后；用户又说「我自己选」就停止，插件会按用户的原话放行或拦下）：
  1. hs_read host views（pid 参数放项目号，下同）读卡片：取最后一轮（turn_id 等于 last_turn_id）、没取消的那张，input / result 里是卡片的数据（候选、默认选中、规划书内容）。
  2. hs_read host rpc --view <view_id> --body '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' 看卡片有哪些工具、参数怎么填；工具说明和卡片数据里写了要传什么，照着填。
  3. 按用户在对话里说过的要求选；没说的用花生推荐或默认选中的。然后 hs_commit host call --view <view_id> --name <工具> --args '<JSON>'；返回 status 为 running 时用 --call-id 同一个 id 再调一次等结果。
  4. 点完用一句话告诉用户选了什么（比如「配图按花生推荐的选了：西兰花 #2、芦笋 #3」），不用等他回复，接着 hs_read wait 跟进；他不满意再改。读不懂卡片、调用失败两次，就请用户去面板点，然后停下。
- 用户要成片文件时，用 hs_write export --out <当前工作区里的绝对路径>。
- 按用户要求交付后就停下汇报。不要自己审片再去改分镜、换素材或让花生重做（成片后的修改按用量扣花生米），用户提出再改。${dl ? `\n${dl}` : ''}${s.chosen ? '' : `\n${ONBOARD(s)}`}`
}

function registerPrompt(ctx, settings, home, catalog, scope = null, hsVer = null) {
  ctx.inject(['systemPrompt'], (c) => {
    const sp = c.systemPrompt
    c.effect(() => sp.section({
      name: 'dsh-huasheng',
      order: typeof sp.getSectionOrder === 'function' ? sp.getSectionOrder('MCP_SERVERS') : undefined,
      interpolate: false,
      // 不生效的工作区里给空串：dsh 拼提示时去掉空段
      text: (a) => {
        if (scope && !scope.agentAllowed(a && a.agent)) return ''
        // hs 没装或太旧：花生工具用不了，只留一句，让 agent 照实告诉用户
        const bad = hsVer ? hsVer.get().problem : ''
        if (bad) return HS_UNAVAILABLE_PROMPT(bad)
        return SYSTEM_PROMPT(settings.get(), home ? home.prompt() : null, catalog ? catalog.lines() : [])
      },
    }), 'dsh-huasheng: prompt')
    // hs 的 MCP 服务自己也往系统提示里挂说明（mcp:hs）和资源服务名单：不生效的会话里一并去掉
    if (scope && typeof c.on === 'function') c.on('system-prompt/assemble', async (assembly, context, next) => {
      const out = await next()
      return scope.agentAllowed(context && context.agent) ? out : stripServer(out, SERVER_NAME)
    }, { global: true })
  })
}

/** 对不生效工作区里的 agent 隐藏花生工具；工具列表、agent、设置变了都重新核 */
function registerToolMask(ctx, scope) {
  ctx.inject(['tools'], (t) => {
    if (typeof t.tools.definitions !== 'function') return
    const names = () => t.tools.definitions().map((d) => d && d.name).filter((n) => scopedToolName(n, [PAYMENT_TOOL])).sort()
    const agents = () => {
      const reg = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      return reg && typeof reg.list === 'function' ? reg.list() : []
    }
    const mask = createToolMask({ scope, names, agents })
    t.on('agent/created', ({ agent }) => { mask.sync(agent) })
    t.on('agent/disposed', ({ agent }) => { mask.forget(agent) })
    t.on('tools/change', () => mask.later())
    t.effect(() => scope.onChange(() => mask.syncAll()), 'dsh-huasheng: workspace scope')
    t.effect(() => () => mask.disposeAll(), 'dsh-huasheng: tool mask cleanup')
    mask.later()
  })
}

/** 工具结果的第一句，给时间线做说明 */
function resultText(result) {
  const v = result && result.value
  const blocks = Array.isArray(v?.content) ? v.content : []
  const t = blocks.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
  const line = t.split('\n').map((x) => x.trim()).find((x) => x && !x.startsWith('{') && !x.startsWith('[')) || ''
  return line.slice(0, 120)
}

const PHASE_ZH = { planning: '规划中', waiting_answer: '等回答', awaiting_confirm: '待确认', producing: '制作中', done: '已成片', failed: '出错' }

/** 守卫拦下的项目不再等确认时，给拦下时那个会话的 agent 的说明 */
export function settledNote(pid, phase) {
  if (phase === 'producing' || phase === 'done') {
    return `[花生面板] 项目 ${pid} 的规划书已经在别处确认（花生网页或另一个会话），花生${phase === 'done' ? '已成片' : '在制作'}。之前拦下的确认不用再做；用 hs_read wait 跟进，按用户之前的要求处理。`
  }
  return `[花生面板] 项目 ${pid} 已经不在等确认（现在：${PHASE_ZH[phase] || phase}），之前拦下的确认作废。要继续时重新看规划书和报价。`
}

const FRAMES_TIMEOUT_MS = 8000

/** 分镜行里指定用户素材的写法：「素材: 待填」（规划时占位）或「素材: @素材id」 */
const PLACEMENT = /素材\s*[:：]\s*(待填|@\s*[\w-]+)/
const PLACE_MODES = {
  hold: '「规划时占位」（先写待填，素材备好再开工；省下这些分镜的检索费）',
  replace: '「成片后替换」（先出片，再换成用户素材；出片快，换的分镜也付检索费）',
}
/** agent 第一次给分镜指定用户素材（swap：成片后第一次把分镜换成用户素材）后附在工具结果后的说明 */
export function placementNote(pid, mode, swap = false) {
  const what = swap ? '成片后第一次把分镜换成了用户素材' : '第一次给分镜指定了用户素材'
  return `[花生插件] 你${pid ? `在项目 ${pid} ` : ''}${what}，用的是${PLACE_MODES[mode] || PLACE_MODES.hold}。在这次回复里用一句话告诉用户用了哪种放法、为什么（比如会员检索免费、用户说过要省钱或要快）；已经跟用户说过就不用再说。`
}
/** chat send 带着附件点名分镜（--clip 或 @素材id）：成片后这是换成用户素材 */
const SWAP_REF = /@\s*[\w-]+/

/**
 * 观察 hs 工具的调用结果：记会话 → 项目、面板自动打开标识、成片保存位置、消息来源、等人确认的项目。
 * reader 用来补读「clip 位置 → 分镜」对照（可替换，便于测试）。
 */
export function createHooks(reader) {
  const pendingHuman = new Map() // pid → { planHash, point, why, at, sids }：守卫拦下、等用户在面板确认
  const notes = new Map() // sid → [说明]：等下一次 hs 工具调用时附给 agent
  const readySeen = new Map() // pid → agent 读到已成片时的 run_id
  const kinds = new Map() // pid → 是否新版标准版（按分镜）；对照还没读到时，老项目也能说「第 N 镜」
  const refreshing = new Map()
  const jobs = new Map() // job_id → 当初那次 hs_write / hs_commit 调用（parseCall 的结果）
  const placed = new Set() // 已经提醒过「告诉用户放法」的项目
  const putNotes = (sid, list) => { if (sid && list.length) notes.set(sid, [...(notes.get(sid) || []), ...list]) }
  /** 重读分镜对照（同一项目同时只读一次）；失败不抛 */
  function refreshFrames(pid) {
    if (!pid || !reader) return Promise.resolve()
    if (refreshing.has(pid)) return refreshing.get(pid)
    const p = reader.clips(pid).then((list) => rememberFrames(pid, list), (e) => console.warn('[dsh-huasheng] 读分镜对照失败', errText(e)))
      .finally(() => refreshing.delete(pid))
    refreshing.set(pid, p)
    return p
  }
  const indexOf = (pid) => frameIndexes.get(pid) || (kinds.get(pid) === false ? { sentences: false } : null)
  return {
    pendingHuman,
    kinds,
    putNotes,
    takeNotes(sid) { const list = notes.get(sid) || []; notes.delete(sid); return list },
    /** 这条说明还挂着没送出：摘掉并返回 true（改用通知送）；已经附在工具结果里送出了返回 false */
    dropNote(sid, text) {
      const list = notes.get(sid) || []
      const i = list.indexOf(text)
      if (i < 0) return false
      list.splice(i, 1)
      if (list.length) notes.set(sid, list); else notes.delete(sid)
      return true
    },
    /** agent 自己读到过这个项目的这一轮已成片（run_id；读不到 run_id 记空串） */
    sawReady(pid, runId) { const r = readySeen.get(pid); return r !== undefined && (r === String(runId || '') || (!r && !runId)) },
    /** why: over = 报价超阈值；unknown = 读不准报价 */
    askHuman(sid, pid, planHash, point, why = 'over') {
      const prev = pendingHuman.get(pid)
      const sids = new Set(prev ? prev.sids : [])
      if (sid) sids.add(sid)
      pendingHuman.set(pid, { planHash, point, why, at: Date.now(), sids })
      rememberSession(sid, pid, `confirm:${pid}:${planHash || Date.now()}`)
    },
    /** 读到项目状态时调：等人确认的项目已经不在等确认，就清掉，并给当时被拦下的会话留一条说明 */
    settle(pid, phase) {
      const wait = pendingHuman.get(pid)
      if (!wait || phase === 'awaiting_confirm') return
      pendingHuman.delete(pid)
      for (const sid of wait.sids) putNotes(sid, [settledNote(pid, phase)])
    },
    /** 面板上确认的：面板会直接通知 agent，不再留说明 */
    confirmedHere(pid) { pendingHuman.delete(pid) },
    /** 编辑前：还没有对照（或对照因加删拆合作废了）就读一次，最多等 FRAMES_TIMEOUT_MS */
    async ensureFrames(pid) {
      if (!pid || (frameIndexes.get(pid) && !frameIndexes.get(pid).stale)) return
      await Promise.race([refreshFrames(pid), new Promise((r) => setTimeout(r, FRAMES_TIMEOUT_MS).unref?.())])
    },
    observe(exec, result) {
      let call = parseCall(exec.name, exec.arguments)
      if (!call || call.human) return
      const value = result && !result.isError ? result.value : null
      const sc = structuredOf(value) || {}
      // hs_write / hs_commit 超过约 30 秒没做完时返回一个 job，做完的结果从 hs_job 读到：按 job_id 对回当初那次调用
      if (call.entry === 'hs_job') {
        const jid = String(exec.arguments?.job_id || '')
        call = jobs.get(jid)
        if (!call) return
        if (sc.status === 'running' || sc.status === 'stopping') return
        jobs.delete(jid)
      } else if ((call.entry === 'hs_write' || call.entry === 'hs_commit') && !result.isError && sc.job_id && (sc.status === 'running' || sc.status === 'stopping')) {
        jobs.set(String(sc.job_id), call)
        if (jobs.size > 200) jobs.delete(jobs.keys().next().value)
        return
      }
      const kind = call.kind
      const args = call.args || {}
      // 导入素材按用量扣（视频按秒）：时间线记一条实际花费。素材库操作没有项目号，记到这个会话当前的项目上
      const spent = pointOf(sc.estimated_credits_total)
      if (!result.isError && spent > 0 && (kind === 'create' || kind === 'material' || kind === 'chat')) {
        const target = pidOf(args, value) || state.sessions.get(sidOf(exec))?.pid
        if (target) rememberAction(target, { at: Math.floor(Date.now() / 1000), kind: 'material', spent, label: `导入素材，这次按用量扣费约 ${spent} 花生米`, ok: true, note: '' })
      }
      const pid = pidOf(args, value)
      if (!pid) return
      // agent 改了项目，或读到的规划书不是面板沿用的那一版：面板下次读状态时重读报价
      if (reader && typeof reader.touch === 'function' && !result.isError) {
        const known = typeof reader.recent === 'function' ? reader.recent(pid, Infinity) : null
        if (call.entry === 'hs_write' || call.entry === 'hs_commit' || (sc.plan_hash && known && String(known.plan?.plan_hash || '') !== String(sc.plan_hash))) reader.touch(pid)
      }
      if (!result.isError) {
        const now = Math.floor(Date.now() / 1000)
        if (kind === 'create' || kind === 'flowCreate') rememberSent(pid, { h: 'first', by: 'agent', at: now })
        const q = kind === 'flowCreate' ? flowQuotes.get(String(args.flow || '')) : null
        if (q) state.set('flowEst', pid, { flow: String(args.flow), max: q.max, at: Date.now() })
        else if (kind === 'chat' && args.request) rememberSent(pid, { h: textHash(atText(args.request, { cwd: args.cwd }) ?? args.request), by: 'agent', at: now })
        else if (kind === 'answer') {
          for (const x of args.answers || []) if (typeof x === 'string' && x.trim()) rememberSent(pid, { h: textHash(x), by: 'agent', at: now })
        } else if (kind === 'confirm') rememberSent(pid, { confirm: true, by: 'agent', at: now })
      }
      // agent 自己读到项目已经开工：等人确认的记录作废（agent 看得到状态，不另留说明）
      if (pendingHuman.has(pid) && (sc.state === 'PRODUCING' || sc.state === 'READY')) pendingHuman.delete(pid)
      // agent 自己读到已成片（还在收尾的不算）：面板之后不再发「已成片」通知
      if (!result.isError && sc.state === 'READY' && !(sc.session && /正在|重出|重烤|重做|稍等|马上/.test(String(sc.last_message || '')))) readySeen.set(pid, String(sc.run_id || ''))
      if (!result.isError && kind === 'clips') rememberFrames(pid, sc)
      {
        const label = describeEdit(kind, args, indexOf(pid))
        if (label) {
          const text = resultText(result)
          if (result.isError) console.warn(`[dsh-huasheng] 直接操作没成功（${label}）：${text}`)
          rememberAction(pid, { at: Math.floor(Date.now() / 1000), label, ok: !result.isError, note: text })
        }
      }
      // 加删拆合改变了句子位置：旧对照作废，后台重读
      if (!result.isError && kind === 'clip' && STRUCTURAL_EDITS.has(args.action)) {
        const idx = frameIndexes.get(pid)
        if (idx) frameIndexes.set(pid, staleIndex(idx))
        if (reader) { reader.forget(pid, ['clips']); refreshFrames(pid) }
      }
      if (!result.isError && kind === 'export') {
        const saved = sc.saved_to || sc.saving_to
        if (typeof saved === 'string' && saved) state.set('downloads', pid, { path: saved, at: Date.now() })
      }
      let key = ''
      if (sc.state === 'PLAN_READY') key = `plan:${pid}:${sc.plan_hash || textHash(sc.plan_requirements || '')}`
      else if (sc.state === 'READY') key = `done:${pid}:${sc.run_id || ''}`
      // 开始制作后也弹一次面板，用户能看着进度。每个项目只弹一次（成片后的修改、工作流的后续几轮不再弹）
      else if (sc.state === 'PRODUCING' || (kind === 'confirm' && !result.isError)) key = `producing:${pid}`
      else if (kind === 'export' && (sc.saved_to || sc.url)) key = `done:${pid}:export`
      // 面板的当前项目只在 agent 建项目、改项目时换；读别的项目（project show <旧项目>）不换。
      // 会话还没有项目时，读到的项目照样记下（接着做以前的项目）
      const cur = state.sessions.get(sidOf(exec))
      if (call.entry === 'hs_write' || call.entry === 'hs_commit' || !cur || cur.pid === pid) rememberSession(sidOf(exec), pid, key)
    },
    /**
     * agent 第一次在一个项目里把分镜写成「素材: 待填」或「素材: @素材id」时，给这次工具结果附的说明：
     * 让 agent 用一句话告诉用户选了哪种放法、为什么。每个项目只附一次；仅在项目自身支持 pinned 时提醒
     */
    async placementNote(exec, result) {
      const call = parseCall(exec.name, exec.arguments)
      if (!call || call.human || result?.isError) return ''
      const pid = pidOf(call.args, result)
      const key = pid
      // 成片后替换：clip pick --file，或 chat send 带附件点名分镜。每个项目一次，规划时提醒过占位也再说一次
      const a = call.args || {}
      const swapCall = (call.kind === 'footage' && a.file === true)
        || (call.kind === 'chat' && a.attachments?.length > 0 && (a.clip !== undefined || SWAP_REF.test(String(atText(a.request, { cwd: a.cwd }) || ''))))
      const m = ['chat', 'create'].includes(call.kind) && PLACEMENT.exec(String(atText(a.request || a.script || '', { cwd: a.cwd }) || ''))
      const mightReplace = swapCall && !placed.has(`${pid}|swap`)
      if (!pid || !reader || (!mightReplace && (!m || placed.has(key)))) return ''
      const show = await reader.show(pid, 2500).catch(() => null)
      if (show?.pinned_footage !== true) return ''
      const started = show.production_started === true
      if (mightReplace && (call.kind === 'footage' || started)) {
        placed.add(`${pid}|swap`); placed.add(key)
        return placementNote(pid, 'replace', true)
      }
      if (!m) return ''
      if (placed.has(key)) return ''
      placed.add(key)
      const after = m[1] !== '待填' && call.kind === 'chat' && started
      if (after) placed.add(`${pid}|swap`)
      return placementNote(pid, after ? 'replace' : 'hold')
    },
  }
}

// ---------- 面板路由 ----------

function sendJson(res, code, value) {
  const body = JSON.stringify(value)
  res.statusCode = code
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.end(body)
}

const isLoopback = (addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'

/** dsh 自己验过的浏览器登录 cookie（ctx.connection.admit，和 /api 同一套 Host 校验和签名 cookie）；拿不到 connection 一律不认 */
function admitsBrowser(req, connection) {
  if (!connection || typeof connection.admit !== 'function' || !connection.browserPeer) return false
  try {
    const admission = connection.admit(req)
    return Boolean(admission) && admission.peer === connection.browserPeer
  } catch { return false }
}

/**
 * 面板按钮的请求必须来自本机浏览器里的 dsh 页面：同源 Origin、浏览器自动加的 Sec-Fetch-Site、
 * 自定义头（跨站要预检），还要带 dsh 的浏览器登录 cookie（和桌面版一样由 dsh 验）。
 * 请求来源校验和 DSH 登录态校验不能代替本机进程的权限隔离。
 */
export function isBrowserSameOrigin(req, connection, marker = 'confirm-by-human') {
  const host = req.headers.host
  const origin = req.headers.origin
  if (!isLoopback(req.socket.remoteAddress) || typeof host !== 'string' || typeof origin !== 'string') return false
  try { if (new URL(origin).host !== host) return false } catch { return false }
  if (req.headers['sec-fetch-site'] !== 'same-origin' || req.headers['sec-fetch-mode'] !== 'cors' || req.headers['x-dsh-huasheng'] !== marker) return false
  return typeof req.headers.cookie === 'string' && admitsBrowser(req, connection)
}

/**
 * dsh 桌面版（Electron）的面板请求：页面在 dsh-app://app/，主进程用 Node fetch 转给本机 dsh，
 * 删掉 Origin、Sec-Fetch-Site、Cookie，换上 dsh 的登录 cookie。所以这里不看 Origin，
 * 改由 dsh 自己验 cookie（ctx.connection.admit，和 /api 同一套 Host 校验和签名 cookie），
 * 而且必须是浏览器登录 cookie（共享的 browserPeer），不收 /connect 换来的 API cookie。
 * 带 Origin 或 Sec-Fetch-Site 的请求不走这条，按浏览器规则判。
 * 这条路径与浏览器路径一样，信任由 DSH 验证的浏览器登录态。
 */
export function isDesktopProxied(req, connection, marker = 'confirm-by-human') {
  const h = req.headers
  if (!isLoopback(req.socket.remoteAddress) || h['x-dsh-huasheng'] !== marker) return false
  if (h.origin !== undefined || h['sec-fetch-site'] !== undefined || typeof h.cookie !== 'string') return false
  return admitsBrowser(req, connection)
}

/** 面板按钮的请求：浏览器同源，或桌面版主进程转发且带有效的 dsh 登录 cookie */
/** Host 头是不是本机地址（任意端口）：挡 DNS rebinding，恶意网页的域名解析到 127.0.0.1 时 Host 是它自己的域名 */
export function loopbackHost(host) {
  if (typeof host !== 'string' || !host) return false
  let name
  try { name = new URL(`http://${host}`).hostname } catch { return false }
  return name === 'localhost' || name === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(name)
}

/**
 * 所有 /__huasheng 路由的第一道：本机、本机 Host，并按 dsh 自己的规则（和 /api 一样的 Host / Origin 校验和浏览器登录 cookie）验。
 * 拿不到 dsh 的连接服务（旧版 dsh、测试）时只看前两条。返回拒绝的状态码，放行返回 0
 */
export function routeRejection(req, connection) {
  if (!isLoopback(req.socket?.remoteAddress)) return 403
  if (connection && typeof connection.requestRejection === 'function') {
    try { return connection.requestRejection(req) || 0 } catch { return 403 }
  }
  if (!loopbackHost(req.headers?.host)) return 403
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return 403
  return 0
}

export function isPanelRequest(req, connection, marker = 'confirm-by-human') {
  return isBrowserSameOrigin(req, connection, marker) || isDesktopProxied(req, connection, marker)
}

async function readBody(req, limit = 16 * 1024) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new Error('body too large')
    chunks.push(c)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

/** 花生网页的地址：配置了 siteUrl 用它，否则用正式站（hs 的默认站点） */
export function siteOrigin(siteUrl) {
  try { return siteUrl ? new URL(siteUrl).origin : 'https://www.huasheng.cn' } catch { return 'https://www.huasheng.cn' }
}

const pidOk = (pid) => typeof pid === 'string' && /^\d{6,20}$/.test(pid)

/** 导出的整片地址多久内还能直接播（CDN 签名约 2 小时过期） */
const EXPORT_TTL_MS = 90 * 60_000

/**
 * 面板「导出整片」：用户手动存一次档。hs export --no-wait 后轮询进度，导出好了浏览器下载到本地。
 * 导出不影响编辑：面板照常按分镜预览，用户可以接着改。每个项目记最近一单，带导出时那一轮的 runId：
 * current = 导出的就是现在这一版（同一版不重复导出，再点就是再下载一次）。
 * onEvent(pid, job, 'start' | 'done' | 'fail') 用来在时间线记一笔。
 */
export function createExporter({ runHs, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, intervalMs = 3000, maxPolls = 600, maxErrors = 5, onUrl = () => {}, onEvent = () => {} }) {
  const jobs = new Map() // pid → { id, runId, taskId, progress, url, error, running, at }
  let disposed = false
  let seq = 0
  const fresh = (job, runId) => job && job.url && job.runId === runId && now() - job.at < EXPORT_TTL_MS
  async function start(pid, runId = '', { auto = false } = {}) {
    const cur = jobs.get(pid)
    if (cur && (cur.running || fresh(cur, runId))) return cur
    const job = { id: `${now().toString(36)}${(seq += 1).toString(36)}`, runId, taskId: '', progress: 0, url: '', error: '', running: true, at: now(), auto }
    jobs.set(pid, job)
    onEvent(pid, job, 'start')
    try {
      const t = await runHs(['export', '--pid', pid, '--no-wait'], { timeoutMs: 120_000 })
      job.taskId = String(t?.task_id || '')
      if (!job.taskId) throw new HsError('导出没返回 task_id')
      let errors = 0
      for (let i = 0; i < maxPolls && !job.url && !disposed; i++) {
        await sleep(intervalMs)
        if (disposed) break
        let st
        try { st = await runHs(['export', 'status', '--pid', pid, '--task', job.taskId]); errors = 0 } catch (e) {
          if (++errors >= maxErrors) throw e
          continue
        }
        job.progress = Number(st?.progress) || job.progress
        if (st?.url) { job.url = String(st.url); job.progress = 100 }
      }
      if (disposed && !job.url) { jobs.delete(pid); return job }
      if (!job.url) throw new HsError('导出超时')
      onUrl(pid, job.url)
    } catch (e) {
      job.error = panelError(e)
      job.transient = transientError(e)
      console.warn('[dsh-huasheng] 导出失败', errText(e))
    } finally {
      job.running = false
      job.at = now()
    }
    onEvent(pid, job, job.url ? 'done' : 'fail')
    return job
  }
  /** 面板看到的导出状态：没有、导出中、可下载、失败。地址过了有效期就不给 */
  function view(pid, runId = '') {
    const job = jobs.get(pid)
    if (!job) return null
    const current = job.runId === runId
    const auto = job.auto === true
    if (job.running) return { id: job.id, running: true, progress: job.progress, error: '', url: '', current, auto }
    const url = job.url && now() - job.at < EXPORT_TTL_MS ? job.url : ''
    if (job.url && !url) return null
    return { id: job.id, running: false, progress: job.progress, error: job.error, url, current, auto, transient: job.transient === true }
  }
  return { start, view, dispose() { disposed = true }, jobs }
}

/** 会话里这次面板要显示哪个项目：用户在面板上选的 > 等人确认的（最近拦下的） > 最近操作的 */
export function shownPid(entry, pick, pendingHuman) {
  if (!entry) return ''
  if (pick && entry.pids.includes(pick)) return pick
  let best = ''
  let at = -1
  for (const p of entry.pids) { const w = pendingHuman.get(p); if (w && w.at > at) { best = p; at = w.at } }
  return best || entry.pid
}

/** 工作流项目这一轮的标识：变了就重读时间线 */
const filmSig = (st) => `${st.runId}|${st.phase}|${st.working}`

/** 已经告诉过 agent 超支的工作流项目（面板读状态时用；放在模块级，registerRoutes 里要用） */
const overNoted = new Set()

function registerRoutes(ctx, cfg, runHs, reader, hooks, pay, homeState, confirms, panelHs = runHs, scope = null, hsVer = null, catalog = null) {
  const hsProblem = () => (hsVer ? hsVer.get().problem : '')
  const hsInfo = () => {
    const v = hsVer ? hsVer.get() : { state: 'unknown', version: '' }
    return { state: v.state, version: v.version || '', command: Array.isArray(cfg.hsCommand) ? cfg.hsCommand.join(' ') : String(cfg.hsCommand) }
  }
  // auth status 查的是落盘账号；显式 Cookie 可能属于另一个账号，这时跳过项目缓存。
  const hsEnv = childEnv(panelEnv(cfg))
  const hsPrefix = splitCommand(cfg.hsCommand).prefix
  const projectScope = createProjectScope({
    runHs: panelHs,
    environment: hsEnv.HS_COOKIE || hsPrefix.some((arg) => /^--cookie(?:=|$)/.test(arg)) ? null
      : [cfg.siteUrl, cfg.hsCommand, cfg.cwd, hsEnv.HS_HOME, hsEnv.HS_CREDENTIALS_FILE, hsEnv.HS_HOST, hsEnv.HS_ENV, hsEnv.HS_LANE, hsEnv.HS_HEADERS],
  })
  const projects = createProjects({ runHs: panelHs, getScope: projectScope, snapshotFile: `${STATE_DIR}/recent-projects.json` })
  // 面板自己的读走 reader.panel（限流时只等几秒就报错）；确认、导出这类写和确认前的核对走 runHs
  const preader = reader.panel || reader
  // 工作流成片的时间线：面板的简版预览用。读到一次就登记白名单（整组替换：改版后去掉的地址不再放行）
  const films = createFilmStore({ runHs: panelHs, onPlan: (pid, plan) => mediaAllow.put(pid, 'film', planUrls(plan)) })
  // 工作流开着的卡片是哪几张、是不是只剩审片卡：面板顶上和状态条照这个说「轮到你了」还是「成片好了」
  const openCards = createOpenCards(panelHs, { warn: (what, e) => console.warn(`[dsh-huasheng] ${what}`, errText(e)) })
  const filmView = (pid, plan) => (plan.supported ? localizePlan(plan, (u) => mediaPath(pid, u)) : { supported: false, reason: plan.reason, version: plan.version ?? null })
  const exporter = createExporter({
    runHs,
    onUrl: (pid, url) => mediaAllow.put(pid, 'export', [url]),
    // 时间线记一笔「你导出了整片」：相当于手动存档，导出好了浏览器自动下载
    onEvent: (pid, job, phase) => {
      // 工作流成片后自动生成的预览不是用户存档，不进时间线
      if (job.auto) return
      if (phase === 'start') rememberAction(pid, { id: `export:${job.id}`, kind: 'export', by: 'user', at: Math.floor(job.at / 1000), label: '导出整片', ok: true, status: 'running' })
      else updateAction(pid, `export:${job.id}`, { status: phase === 'done' ? 'done' : 'failed', note: job.error || '', transient: job.transient === true })
    },
  })
  if (typeof ctx.effect === 'function') ctx.effect(() => () => exporter.dispose(), 'dsh-huasheng: export jobs')
  if (typeof ctx.effect === 'function') ctx.effect(() => () => mediaCache.stop(), 'dsh-huasheng: media cache')
  const names = new Map() // pid → 项目名（面板切换项目时显示）
  const autoPreviewed = new Map() // pid → { runId, tries }：工作流这一轮成片自动导出预览试过几次
  const agents = () => (typeof ctx.get === 'function' ? ctx.get('agents') : undefined)
  const connection = () => (typeof ctx.get === 'function' ? ctx.get('connection') : undefined)

  // 签名重读失败（登录过期、被限流）后一分钟内不再重读，先用旧地址代理：播放时一秒好几个 Range 请求，不能每个都去读 hs
  const refreshFails = new Map()
  const refreshFailed = (key) => { refreshFails.set(key, Date.now()); if (refreshFails.size > 200) refreshFails.delete(refreshFails.keys().next().value) }
  const refreshFailedRecently = (key) => Date.now() - (refreshFails.get(key) || 0) < 60_000
  // 同一件事正在做时，后来的请求等同一个结果
  const inflight = new Map()
  const once = (key, fn) => {
    if (inflight.has(key)) return inflight.get(key)
    const p = Promise.resolve().then(fn).finally(() => inflight.delete(key))
    inflight.set(key, p)
    return p
  }

  /** 读分镜和动画：更新代理白名单、缓存队列、分镜对照 */
  async function loadPreview(pid) {
    const [clipList, mgList] = await Promise.all([preader.clips(pid), preader.motions(pid).catch(() => null)])
    const clips = clipsView(clipList)
    const motions = motionsView(mgList)
    const bgm = bgmView(clipList)
    const subtitle = subtitleView(clipList)
    rememberFrames(pid, clipList)
    mediaAllow.put(pid, 'preview', [...clips.flatMap((c) => [c.video, c.cover]), ...motions.flatMap((m) => [m.video, m.cover]), ...(bgm ? [bgm.url] : [])])
    previewMedia.set(pid, { clips, motions, bgm, subtitle })
    return { clipList, clips, motions, bgm, subtitle }
  }

  // 首页卡片：project ls 只给 progress，flow 项目的状态和封面都不准。按 pid 读一次状态：
  // 成片时间线有封面就用它，标准版用第一个分镜的封面；5 分钟缓存，读不到就空着（卡片保持占位）。
  const projectMetaCache = new Map()
  const PROJECT_META_TTL = 5 * 60_000
  async function projectMeta(pid, expectedScope) {
    const key = String(pid)
    const scope = await projectScope()
    const data = { pid: key, phase: '', flow: false, cover: '' }
    if (scope !== expectedScope) return data
    const cacheKey = scope ? `${scope}:${key}` : ''
    const hit = cacheKey && projectMetaCache.get(cacheKey)
    if (hit && Date.now() - hit.at < PROJECT_META_TTL) return hit.data
    try {
      const show = await preader.show(key)
      data.flow = Boolean(show && show.session)
      data.phase = phaseOf(show, null)
      if (data.flow) {
        try {
          const plan = await films.get(key)
          if (plan && plan.supported && plan.cover) data.cover = plan.cover
        } catch { /* 没有时间线封面就空着 */ }
      } else if (Number(show?.clip_count) > 0) {
        try {
          const { clips } = await loadPreview(key)
          const c = clips.find((x) => x.cover)
          if (c) data.cover = c.cover
        } catch { /* 分镜读不到就空着 */ }
      }
    } catch { /* 状态读不到：卡片不写状态 */ }
    if (cacheKey && await projectScope() !== scope) return { pid: key, phase: '', flow: false, cover: '' }
    if (cacheKey && (data.phase || data.cover)) projectMetaCache.set(cacheKey, { at: Date.now(), data })
    while (projectMetaCache.size > 24) projectMetaCache.delete(projectMetaCache.keys().next().value)
    return data
  }

  ctx.inject(['webServer'], (web) => {
    const webServer = web.reflect ? web.reflect.get('webServer') : web.get('webServer')
    web.effect(() => webServer.register({
      kind: 'prefix',
      path: ROUTE, // 前缀路由不带末尾斜杠
      async handler(req, res) {
        const rejected = routeRejection(req, connection())
        if (rejected) return sendJson(res, rejected, { error: '只接受本机 dsh 页面的访问' })
        const url = new URL(req.url, 'http://local')
        const sub = url.pathname.slice(ROUTE.length)
        try {
          if (req.method === 'GET' && sub === '/home/film-surf.webp') {
            const cover = await readFile(new URL('./film-surf.webp', import.meta.url))
            res.setHeader('content-type', 'image/webp')
            res.setHeader('cache-control', 'private, max-age=86400')
            return res.end(cover)
          }
          if (req.method === 'GET' && sub === '/home/flows') {
            return sendJson(res, 200, await catalog.home())
          }
          if (sub === '/home' || sub.startsWith('/home/')) {
            const done = await handleHome(req, res, sub, {
              home: homeState.settings, pay: pay.settings, scope, hsProblem, hsInfo, runHs, reader: preader, projects, projectMeta, sendJson, readBody, site: siteOrigin(cfg.siteUrl),
              sameOrigin: (r) => isPanelRequest(r, connection(), 'home-by-human'),
              onPrefs: (list) => { homeState.prefNames.clear(); for (const p of list) homeState.prefNames.set(p.id, p.name) },
            })
            if (done) return
          }
          if (sub.startsWith('/flow/')) {
            const done = await handleFlow(req, res, sub, {
              runHs, sendJson, readBody, pidOk,
              sameOrigin: (r) => isPanelRequest(r, connection(), 'card-by-human'),
              // 卡片 / 面板上替用户发的消息、回答：记下来，时间线和「谁发的」判断要用；读缓存作废
              onSent: (pid, view, text) => { reader.forget(pid); rememberSent(pid, { h: textHash(text), by: 'panel', at: Math.floor(Date.now() / 1000) }) },
            })
            if (done) return
          }
          if (req.method === 'GET' && sub === '/session') {
            const sid = url.searchParams.get('sid') || ''
            // 这个会话的工作区没启用花生：面板说明一句，状态条不显示
            if (scope && !scope.sidAllowed(sid, (id) => { const a = agents(); return a && typeof a.get === 'function' ? a.get(id)?.session : undefined })) return sendJson(res, 200, { off: true })
            const entry = state.sessions.get(sid)
            const autoPay = pay.settings.get()
            // 还没有项目：只给设置，面板空状态显示
            if (!entry) return sendJson(res, 200, { autoPay, threshold: effectiveLimit(autoPay), pinnedFootage: false, hsProblem: hsProblem() })
            const pid = shownPid(entry, url.searchParams.get('pid') || '', hooks.pendingHuman)
            const st = heldAfterConfirm(await preader.status(pid, cfg.siteUrl), confirms.recent(pid))
            if (st.name) names.set(pid, st.name)
            if (st.plan) hooks.kinds.set(pid, st.plan.source === 'project_card')
            hooks.settle(pid, st.phase)
            const dl = state.downloads.get(pid)
            let ex = exporter.view(pid, st.runId)
            // 工作流的成片：时间线在简版预览能放的范围里，面板直接按时间线播，不导出。
            // 放不了（多条画面轨、变速、裁剪、字幕轨等）或读不到时间线时，每一轮成片自动导出一次当预览（导出按渲染时长计费），之后用户点重新导出。
            // 读时间线是一时的失败（限流、超时）：这次先不决定，下次读状态时再读，免得白白导出。
            // 自动预览因为限流、超时没导出成：面板不报错，下次读状态时再试，最多 AUTO_PREVIEW_TRIES 次
            let film = st.flow ? films.peek(pid) : null
            const tried = autoPreviewed.get(pid)
            const triedThis = tried && tried.runId === st.runId ? tried.tries : 0
            const retryAuto = ex && ex.current && ex.auto && ex.transient && !ex.running && !ex.url && triedThis < AUTO_PREVIEW_TRIES
            if (st.flow && st.phase === 'done' && st.runId && (triedThis === 0 || retryAuto) && !(ex && (ex.running || (ex.current && !retryAuto)))) {
              let readErr = null
              try { film = await films.get(pid, { sig: filmSig(st) }) } catch (e) { readErr = e }
              if (!transientError(readErr) && (readErr || !film.supported)) {
                if (!triedThis) console.log(`[dsh-huasheng] 项目 ${pid} 用导出当预览：${readErr ? `读不到时间线（${readErr.code || 'error'}）` : film.reason}`)
                autoPreviewed.set(pid, { runId: st.runId, tries: triedThis + 1 })
                exporter.start(pid, st.runId, { auto: true })
                ex = exporter.view(pid, st.runId)
              }
            }
            const wait = hooks.pendingHuman.get(pid)
            const cards = st.flow && st.openViews.length ? await openCards(pid, st.openViews) : null
            // 成片后才读账单：本项目已花 / 成片后已花 / 额度
            const show = await preader.show(pid).catch(() => null)
            // 工作流出了一版成片但花生还在收尾（重出、重烤）时还算首次制作：这时不定「成片后」的基线
            const spend = show && show.production_started ? await pay.gate.view(pid, show.state === 'READY' && !st.stillWorking) : null
            // 工作流超支：累计花费超过建项目时预估上限的 OVERSPEND_X 倍。不弹窗不停工：面板一行提示 + 「叫花生停下」，
            // agent 下一次调 hs 时附一句，让它汇报时顺带告诉用户（每个项目只附一次）
            // 工作流的预估是「每分钟成片」的价：按成片时长折算成整条的预估再比。还不知道片长（没读到成片时间线）就不判，
            // 免得拿每分钟的价去比整条的花费、误报超支。不足 1 分钟按 1 分钟算（短片有固定开销）
            const est = st.flow ? state.flowEst.get(pid) : null
            const filmNow = st.flow ? (film || films.peek(pid)) : null
            const b = est ? flowBudget(est.max, filmNow && filmNow.supported ? filmNow.duration : null) : null
            if (spend && b && overspent(spend.total, b.est)) {
              const budget = b.est
              spend.over = b
              if (!overNoted.has(pid)) {
                overNoted.add(pid)
                hooks.putNotes(url.searchParams.get('sid') || '', [OVERSPEND_NOTE(pid, spend.total, budget, est.max, spend.over.minutes, show.state === 'READY' && !st.stillWorking)])
              }
            }
            return sendJson(res, 200, {
              ...st,
              resultKey: entry.resultKey,
              current: entry.pid,
              projects: entry.pids.length > 1 ? entry.pids.map((p) => ({ pid: p, name: names.get(p) || '', waiting: hooks.pendingHuman.has(p) })) : null,
              threshold: effectiveLimit(autoPay),
              autoPay,
              spend,
              // 花生标准工作流成片后又改一轮：状态和首次制作一样是 PRODUCING，靠「见过成片」（成片后花费的基线已定）区分
              revising: !st.flow && st.phase === 'producing' && baselineStore.get(pid) !== undefined,
              // 工作流成片后又改一轮：面板照旧放上一版成片，不把之前的规划书等卡片翻出来
              seenDone: Boolean(st.flow) && baselineStore.get(pid) !== undefined,
              // 开着的卡片（标题、是不是审片卡）；只剩审片 / 修改 / 交付卡片时 reviewOnly：花生不是在等确认，是成片好了等用户说要不要改
              openCards: cards,
              reviewOnly: onlyEditCards(cards),
              askedHuman: Boolean(wait),
              askWhy: wait ? wait.why || 'over' : '',
              download: dl && existsSync(dl.path) ? { path: dl.path } : null,
              exported: ex ? { ...ex, url: mediaPath(pid, ex.url) } : null,
              // 工作流：最近一次读到的时间线能不能直接放（播放清单另走 /film）
              film: film ? { supported: film.supported, reason: film.supported ? '' : film.reason, version: film.version ?? null } : null,
            })
          }
          if (req.method === 'GET' && sub === '/preview') {
            const pid = url.searchParams.get('pid') || ''
            if (!pidOk(pid)) return sendJson(res, 400, { error: 'bad pid' })
            const { clipList, clips, motions, bgm, subtitle } = await loadPreview(pid)
            // 新版标准版的分镜层：一个分镜一张缩略图（动画分镜用动画封面，素材分镜用它那句的素材封面）
            const frames = framesView(clipList)
            prefetchAround(pid, playheads.get(pid) || 1)
            return sendJson(res, 200, {
              clips: clips.map((c) => ({ ...c, video: mediaPath(pid, c.video), cover: mediaPath(pid, c.cover) })),
              motions: motions.map((m) => ({ ...m, video: mediaPath(pid, m.video), cover: mediaPath(pid, m.cover) })),
              frames: frames ? frames.map((f) => {
                const m = f.motionId ? motions.find((x) => x.id === f.motionId) : null
                const first = clips.find((c) => c.no === f.clips[0])
                return { ...f, cover: mediaPath(pid, (m && m.cover) || (first && first.cover) || '') }
              }) : null,
              // 整片 BGM（导出会混进去的那首）：面板另起一个 <audio> 跟着预览的总时间线放
              bgm: bgm && mediaPath(pid, bgm.url) ? { ...bgm, url: mediaPath(pid, bgm.url) } : null,
              // 字幕开关和样式：合成片段不带字幕，面板按每句的 cues 叠字
              subtitle,
            })
          }
          if (req.method === 'GET' && sub === '/film') {
            // 工作流成片的播放清单（简版预览）。rev 是面板看到的这一轮（run_id 等），变了就重读时间线
            const pid = url.searchParams.get('pid') || ''
            const rev = (url.searchParams.get('rev') || '').slice(0, 200)
            if (!pidOk(pid)) return sendJson(res, 400, { error: 'bad pid' })
            let plan
            try { plan = await films.get(pid, { sig: rev || undefined }) } catch (e) {
              // 标准版项目没有时间线；旧版 hs 没有 film 命令
              if (e instanceof HsError && (e.code === 'FLOW_PROJECT_ONLY' || e.code === 'USAGE' || e.code === 'UNKNOWN_COMMAND')) return sendJson(res, 200, { supported: false, reason: '读不到时间线' })
              throw e
            }
            if (plan.supported) mediaCache.prefetch(filmPrefetchOrder(plan, Number(url.searchParams.get('at')) || 0), { replace: true })
            return sendJson(res, 200, filmView(pid, plan))
          }
          if (req.method === 'GET' && sub === '/media') {
            const pid = url.searchParams.get('pid') || ''
            const k = url.searchParams.get('k') || ''
            if (!pidOk(pid) || !/^[0-9a-f]{40}$/.test(k)) return sendJson(res, 403, { error: 'not allowed' })
            let hit = mediaAllow.get(pid, k)
            if (!hit) return sendJson(res, 403, { error: 'not allowed' })
            // dl=1：面板「下载整片」，让浏览器存成文件而不是播放
            if (url.searchParams.get('dl') === '1') res.setHeader('content-disposition', attachmentName(names.get(pid) || `花生-${pid}`))
            if (await mediaCache.serve(req, res, hit.url)) return
            // 时间线里的签名地址快过期了：先重读一次时间线换新签名再代理（地址按主机 + 路径识别，面板的地址不变）
            if (hit.group === 'film' && films.expiring(pid) && !refreshFailedRecently(`film:${pid}`)) {
              await once(`film:${pid}`, () => films.get(pid, { force: true })).catch((e) => { refreshFailed(`film:${pid}`); console.warn('[dsh-huasheng] 重读时间线失败', errText(e)) })
              hit = mediaAllow.get(pid, k)
              if (!hit) return sendJson(res, 404, { error: 'gone' })
            }
            // 签名快过期了：先重读一次分镜换新签名再代理
            if (hit.group === 'preview' && Date.now() - hit.at > SIGN_REFRESH_MS && !refreshFailedRecently(`preview:${pid}`)) {
              // 面板一次会发十几个媒体请求：同一个项目只重读一次，其余的等这一次
              await once(`preview:${pid}`, () => { reader.forget(pid, ['clips', 'mg']); return loadPreview(pid) }).catch((e) => { refreshFailed(`preview:${pid}`); console.warn('[dsh-huasheng] 重读分镜失败', errText(e)) })
              hit = mediaAllow.get(pid, k)
              if (!hit) return sendJson(res, 404, { error: 'gone' })
            }
            return proxyMedia(req, res, hit.url)
          }
          if (req.method === 'POST' && sub === '/prefetch') {
            // 播放器换到第 N 镜（顺播或 seek）时调：把这一镜附近的分镜和动画排到下载队列最前
            if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return sendJson(res, 415, { error: 'content-type 要是 application/json' })
            const body = await readBody(req)
            const pid = String(body.pid || '')
            if (!pidOk(pid)) return sendJson(res, 400, { error: 'bad pid' })
            // 工作流简版预览：按播放头的秒数排
            if (body.film) {
              const plan = films.peek(pid)
              if (plan && plan.supported) mediaCache.prefetch(filmPrefetchOrder(plan, Math.max(0, Number(body.at) || 0)), { replace: true })
              return sendJson(res, 200, { ok: true })
            }
            const no = Number(body.clip) || 1
            playheads.set(pid, no)
            prefetchAround(pid, no)
            return sendJson(res, 200, { ok: true })
          }
          if (req.method === 'GET' && sub === '/chat') {
            const pid = url.searchParams.get('pid') || ''
            const before = url.searchParams.get('before') || ''
            if (!pidOk(pid) || (before && !/^[\w-]{1,64}$/.test(before))) return sendJson(res, 400, { error: 'bad request' })
            const hist = await preader.history(pid, before)
            const list = state.sent.get(pid) || []
            const runs = chatView(hist).map((r) => ({ ...r, by: sentBy(list, r) }))
            // 只给这一页对话时间范围内的直接操作；第一页（最新）给到现在
            const lo = before && runs.length ? runs[0].at : 0
            const hi = before && runs.length ? runs[runs.length - 1].at + 1 : Infinity
            // 失败的直接操作不进时间线：没改动项目，agent 已经换别的办法；原因留在本机日志
            const actions = (state.actions.get(pid) || []).filter((x) => x.ok !== false && (before ? x.at >= lo && x.at < hi : x.at >= (hist.older_before && runs.length ? runs[0].at : 0)))
            return sendJson(res, 200, { runs, actions, hasMore: Boolean(hist.older_before) })
          }
          if (req.method === 'POST' && sub === '/export') {
            // 导出不扣费但要几分钟，只由面板按钮触发
            if (!isPanelRequest(req, connection(), 'export-by-human')) return sendJson(res, 403, { error: '导出只能由 dsh 页面上的按钮触发' })
            const pid = String((await readBody(req)).pid || '')
            if (!pidOk(pid)) return sendJson(res, 400, { error: 'bad request' })
            const st = await preader.status(pid, cfg.siteUrl, 0)
            if (st.phase !== 'done') return sendJson(res, 409, { error: `还没成片，不能导出：${st.phase}` })
            exporter.start(pid, st.runId)
            return sendJson(res, 200, { ok: true })
          }
          if (req.method === 'GET' && sub === '/balance') {
            const a = await preader.account()
            // 读不到余额字段时报错，不当成 0（0 会让面板说「余额不足」）
            const point = Number(a?.balance)
            if (!a || a.balance === undefined || a.balance === null || !Number.isFinite(point)) return sendJson(res, 502, { error: '暂时读不到余额', transient: true })
            return sendJson(res, 200, { point })
          }
          if (req.method === 'POST' && sub === '/notice') {
            // 面板发给 agent 的通知（卡片提交、已成片、叫花生停下）：收起成一行，agent 在跑时附在下一次 hs 结果后
            if (!isPanelRequest(req, connection(), 'notice-by-human')) return sendJson(res, 403, { error: '通知只能由 dsh 页面发出' })
            const body = await readBody(req)
            const sid = typeof body.sid === 'string' ? body.sid.slice(0, 200) : ''
            if (!pidOk(String(body.pid || '')) || !sid) return sendJson(res, 400, { error: 'bad request' })
            const n = panelNotice(body, { sawReady: hooks.sawReady, delegated: () => Boolean(state.delegates.get(sid)?.on) })
            if (!n) return sendJson(res, 400, { error: 'bad kind' })
            if (n.skip) return sendJson(res, 200, { ok: true, skipped: true })
            return sendJson(res, 200, { ok: true, notified: notifyAgent(agents(), sid, n.text, n.summary, { hooks, urgent: n.urgent }) })
          }
          if (req.method === 'POST' && sub === '/confirm') {
            if (!isPanelRequest(req, connection())) return sendJson(res, 403, { error: '确认只能由 dsh 页面上的按钮触发' })
            const body = await readBody(req)
            const pid = String(body.pid || '')
            const planHash = String(body.planHash || '')
            const point = pointOf(body.point)
            const sid = typeof body.sid === 'string' ? body.sid.slice(0, 200) : ''
            if (!pidOk(pid) || !planHash || point === null) return sendJson(res, 400, { error: 'bad request' })
            // 同一版已经确认过（面板上，或 agent 调 plan confirm 时用户在弹窗里同意了）：不再发确认
            if (confirms.done(pid, planHash)) return sendJson(res, 200, { ok: true, phase: 'producing', already: true, notified: true })
            // 另一次确认还在跑（面板上点了两下，或 agent 那边用户刚同意）
            if (!confirms.claim(pid, 'panel')) return sendJson(res, 409, { error: '正在确认，请稍候', busy: true })
            try {
              // 最近 10 秒内读到的就是人看到的这一版规划书：直接核对；否则重读（同一项读到一半时等那一次）
              let st = null
              const last = reader.recent(pid, CONFIRM_REUSE_MS)
              if (last) {
                const v = statusView(last.show, last.plan, cfg.siteUrl)
                if (v.plan && v.plan.planHash === planHash) st = v
              }
              if (!st) {
                try { st = await within(reader.status(pid, cfg.siteUrl, 0), cfg.confirmReadWaitMs) } catch (e) {
                  if (!(e instanceof HsError && SLOW_CODES.has(e.code))) throw e
                  st = TIMED_OUT
                }
                // 读得慢：还没发确认，让面板保持「确认中」稍后再来；那次读在后台接着跑，读完下次直接用
                if (st === TIMED_OUT) return sendJson(res, 503, { error: '读取最新状态较慢，还没开始确认，正在重试', pending: true })
              }
              const bad = confirmCheck(st, planHash, point)
              if (bad && bad.toFill) return sendJson(res, 409, { ...bad, notified: notifyAgent(agents(), sid, TO_FILL_NOTICE(pid, bad.error), '花生面板：还有待填的分镜，没能开始制作', { hooks }) })
              if (bad) return sendJson(res, 409, bad)
              // 余额只用来记一笔，不挡确认
              let before = null
              preader.account().then((a) => { before = Number(a?.balance) || 0 }, () => {})
              // hs 确认时自己再读一次报价；读价到这里之间价格又变的空档 hs 没法锁，只能尽量缩短
              let r
              try { r = await runHs(['plan', 'confirm', '--pid', pid], { timeoutMs: CONFIRM_TIMEOUT_MS }) } catch (e) {
                reader.forget(pid)
                // 花生拒绝开工（还有待填的分镜）：照实告诉面板，面板再转告 agent
                if (e instanceof HsError && /footage_to_fill/i.test(String(e.code || ''))) {
                  const error = /[\u4e00-\u9fff]/.test(e.message) ? e.message : '还有分镜在等你的素材（待填），填好之前花生不能开始制作。让 agent 把素材填上，或改回交给花生检索。'
                  return sendJson(res, 409, { error, code: 'footage_to_fill', notified: notifyAgent(agents(), sid, TO_FILL_NOTICE(pid, error), '花生面板：还有待填的分镜，没能开始制作', { hooks }) })
                }
                // 被限流拒了：确认没发出去，面板稍后再来
                if (e instanceof HsError && e.code === 'RATE_LIMITED') return sendJson(res, 503, { error: '花生这会儿请求太多，还没开始确认，正在重试', pending: true })
                // 发出去了但不知道结果：面板重读状态再说，不自动重发
                if (e instanceof HsError && (e.code === 'TIMEOUT' || e.code === 'WRITE_OUTCOME_UNKNOWN')) return sendJson(res, 504, { error: panelError(e), unknown: true })
                throw e
              }
              confirms.mark(pid, planHash, 'panel')
              reader.forget(pid)
              hooks.confirmedHere(pid)
              rememberSent(pid, { confirm: true, by: 'panel', at: Math.floor(Date.now() / 1000) })
              console.log(`[dsh-huasheng] 用户在花生面板上确认了项目 ${pid}（预估 ${r?.estimated_credits ?? st.cost.point} 米）`)
              const notified = notifyAgent(agents(), sid, CONFIRMED_NOTICE(pid), `花生面板：用户已确认项目 ${pid}，开始制作`, { hooks })
              return sendJson(res, 200, { ok: true, phase: 'producing', point: r?.estimated_credits ?? st.cost.point, balanceBefore: before, notified })
            } finally {
              confirms.release(pid)
            }
          }
          return sendJson(res, 404, { error: 'not found' })
        } catch (error) {
          const transient = transientError(error)
          const login = loginError(error)
          // 不是限流、超时的失败都记原文（错误码 + 说明），包括中止和整理结果时抛的普通 Error
          if (!transient) console.warn('[dsh-huasheng] 面板请求出错', sub, errText(error))
          // transient：限流、超时这类会自己好的失败；login：没登录、登录过期，面板上读失败时只有这类马上标红
          return sendJson(res, error instanceof HsError ? 502 : 500, { error: panelError(error), ...(transient ? { transient: true } : {}), ...(login ? { login: true } : {}) })
        }
      },
    }), 'dsh-huasheng: routes')
  })
}

// ---------- 面板给 agent 的通知 ----------
// 用 dsh 的插件通知（来源 dsh-huasheng、form: notice）送进会话：对话里显示成一行插件通知，不显示成用户说的话。
// 拿不到 agents 服务（旧版 dsh）时返回 false，面板退回用 conversation.send 发一条注明「面板自动发送」的消息

const deepFreeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v); return Object.freeze(o) }
/** 一条插件通知消息（dsh 的 UserMessage 形状，来源不是 user） */
export function noticeMessage(text, summary) {
  return deepFreeze({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'dsh-huasheng', form: 'notice', summary } })
}
/** 把通知送给会话 sid 的 agent（排一轮跟进，agent 空闲时会被唤醒）；送不到返回 false */
export function notifyAgent(agents, sid, text, summary, { hooks = null, urgent = false } = {}) {
  const agent = sid && agents && typeof agents.get === 'function' ? agents.get(sid) : undefined
  if (!agent || typeof agent.followup !== 'function') return false
  try {
    if (agent.status === 'running') {
      // 用户要 agent 马上做的（叫花生停下）：插进 agent 最近的一步
      if (urgent && typeof agent.steer === 'function') { agent.steer(noticeMessage(text, summary)); return true }
      // agent 正在跑：不另发消息，附在它下一次 hs 调用的结果后面（它多半正在 hs_read wait 跟这个项目）。
      // 这一轮没再调 hs 就结束了：说明还挂着，等它空闲后补一条收起的通知叫醒它
      if (hooks && typeof agent.whenIdle === 'function') {
        hooks.putNotes(sid, [text])
        agent.whenIdle().then(() => {
          if (hooks.dropNote(sid, text)) agent.followup(noticeMessage(text, summary))
        }).catch((e) => console.warn('[dsh-huasheng] 补发通知失败', e?.message))
        return true
      }
    }
    agent.followup(noticeMessage(text, summary))
    return true
  } catch (e) { console.warn('[dsh-huasheng] 通知 agent 失败', e?.message); return false }
}

const clipText = (t, n) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n)}…` : x }
/**
 * 面板发给 agent 的几种通知：{ text, summary（对话里收起时的一行）, urgent }；
 * skip 为 true 时不用发（agent 已经知道了）
 */
export function panelNotice(body, { sawReady = () => false, delegated = () => false } = {}) {
  const pid = String(body.pid || '')
  switch (body.kind) {
    case 'waiting': {
      // 只在用户把确认交给了 agent 时叫醒它；没交出去就等用户自己点，不打扰 agent
      if (!delegated()) return { skip: true }
      const cards = (Array.isArray(body.cards) ? body.cards : []).map((c) => clipText(c, 20)).filter(Boolean)
      const what = body.on === 'plan' ? `规划书在等确认${pointOf(body.point) !== null ? `（报价 ${pointOf(body.point)} 花生米）` : ''}，用 hs_commit plan confirm 替用户确认`
        : body.on === 'ask' ? '花生提了问题，用 hs_write chat answer 替用户答'
          : body.on === 'text' ? '花生在对话里等回复（比如报价问开始吗），按规则用 hs_write chat send 替用户回'
            : `花生开着${cards.length ? `「${cards.join('」「')}」` : ''}卡片在等确认，按「替用户处理卡片」那几步用 hs_commit host call 替用户点`
      return { text: `[花生面板] 项目 ${pid}：${what}。用户在这个对话里已经把确认交给了你；超过免问询额度插件会弹窗问用户。做完用一句话告诉用户你替他做了什么，然后用 hs_read wait 接着跟进。`, summary: `花生面板：花生在等确认，交给 agent 处理` }
    }
    case 'card': {
      const what = clipText(body.what, 400)
      return { text: `[花生面板] 用户在右侧花生面板${what}（项目 ${pid}）。用 hs_read wait 跟进：花生开始制作就等它做完再汇报；它又出卡片或提问，照规则处理（要用户操作的就停下请用户去面板）。用户没要成片文件就不用导出。`, summary: `花生面板：用户${clipText(body.what, 40)}` }
    }
    case 'done': {
      if (sawReady(pid, body.runId)) return { skip: true }
      const name = clipText(body.name, 40)
      return { text: `[花生面板] 项目 ${pid}${name ? `「${name}」` : ''}已经成片${body.flow ? '（工作流项目，成片预览会自动出现在右侧花生面板）' : ''}。用一两句话告诉用户做好了、去面板看；你已经汇报过就不用再说。用户没要成片文件就不用导出，也不要自己审片再去改。`, summary: `花生面板：${name ? `「${name}」` : `项目 ${pid} `}已成片` }
    }
    case 'stop': {
      const total = pointOf(body.total), est = pointOf(body.est)
      return { urgent: true, text: `[花生面板] 用户在右侧花生面板点了「叫花生停下」：项目 ${pid} 已花 ${total ?? '?'} 花生米，超过预估（约 ${est ?? '?'}）两倍多。马上停下花生（以下命令 pid 参数都放 ${pid}）：hs_read task ls 看在跑的回复和后台任务，用 hs_write task stop <task> 停掉正在进行的回复，hs_write task stop --all 停掉后台任务。停完用一两句话告诉用户已停、一共花了多少，之后等用户决定，不要再让花生接着做。`, summary: '花生面板：用户叫花生停下' }
    }
    default: return null
  }
}
/** 面板确认成功后给 agent 的通知（插件的口吻，不替用户说话） */
export const CONFIRMED_NOTICE = (pid) => `[花生面板] 用户已在右侧花生面板确认项目 ${pid} 的规划书并付费，花生开始制作。用 hs_read wait 跟进；成片后按用户之前的要求处理，用户没要成片文件就不用导出。`
/** 面板确认因为还有待填分镜被拒时给 agent 的通知 */
export const TO_FILL_NOTICE = (pid, why) => `[花生面板] 用户在右侧花生面板点了确认，但项目 ${pid} 没能开始制作：${why}。把待填的分镜填上素材（或改回交给花生检索），规划书更新后用 hs_read plan confirm --estimate 读报价，再调 hs_commit plan confirm（dsh 会弹窗请用户批准）。`

/** 确认后花生还没来得及改状态时还会报的阶段 */
const CONFIRM_STALE_PHASES = new Set(['planning', 'waiting_answer', 'awaiting_confirm'])
/**
 * 刚确认过的那一版（面板或 agent 确认，held = confirms.recent）：同一份规划书还读到「待确认」这类旧阶段时按制作中显示，
 * 状态条和面板不再请用户确认。换了规划书、读到制作中以后照实显示
 */
export function heldAfterConfirm(st, held) {
  if (!held || !st || !CONFIRM_STALE_PHASES.has(st.phase)) return st
  if (st.plan && st.plan.planHash && st.plan.planHash !== held.planHash) return st
  return { ...st, phase: 'producing', state: 'PRODUCING', working: true, ...(st.cost ? { cost: { ...st.cost, confirmed: true, awaiting: false } } : {}) }
}

/** 面板确认：沿用多久以内读到的状态和报价 */
const CONFIRM_REUSE_MS = 10_000
/** plan confirm 本身最多等多久（hs 会在里面排队等限流窗口） */
const CONFIRM_TIMEOUT_MS = 10 * 60_000
/** 工作流成片后的自动预览：限流、超时没导出成时最多试几次 */
const AUTO_PREVIEW_TRIES = 3
/** 读得慢、被限流：这类错误让面板稍后重试，不算确认失败 */
const SLOW_CODES = new Set(['TIMEOUT', 'RATE_LIMITED'])
const TIMED_OUT = Symbol('timed out')
/** 最多等 ms；到点返回 TIMED_OUT，p 照常在后台跑完 */
function within(p, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(TIMED_OUT), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}

/** 有待填分镜时面板确认按钮下的说明，也是确认被拒时的错误文字 */
export const TO_FILL_TEXT = (shots) => `${shots.join('、')}还在等你的素材（待填），填好之前花生不能开始制作。让 agent 把素材填上，或改回交给花生检索。`

/**
 * 面板确认前的核对：人看到的那一版就是最新一版、报价对的就是这一版、价格和人看到的一样。
 * 通过返回 null，否则返回 409 的内容（stale = 面板要刷新后再让人看）。
 */
export function confirmCheck(st, planHash, point) {
  if (st.working) return { error: '花生 agent 还在处理，稍后再确认' }
  if (st.phase !== 'awaiting_confirm' || !st.plan) return { error: `当前阶段不能确认：${st.phase}` }
  if (st.plan.planHash !== planHash) return { error: '规划书已更新，请看最新一版后再确认', stale: true }
  if (!st.cost || !st.cost.awaiting) return { error: '暂时读不到这一版的价格，请稍后再确认', stale: true }
  if (st.cost.planHash && st.cost.planHash !== planHash) return { error: '价格还没同步到这一版，请稍后刷新', stale: true }
  if (st.cost.point !== point) return { error: `价格已变为 ${st.cost.point} 花生米，请看最新价格后再确认`, stale: true }
  if (st.plan.toFill && st.plan.toFill.length) return { error: TO_FILL_TEXT(st.plan.toFill), toFill: st.plan.toFill }
  return null
}

export function resolveConfig(config = {}) {
  const hsEnv = config.hsEnv && typeof config.hsEnv === 'object' ? config.hsEnv : {}
  const t = Number(config.confirmThreshold)
  return {
    // 没配 hsCommand：先找 hs 安装脚本装的（HS_INSTALL_DIR、HS_HOME/bin、~/.hs/bin；hsEnv 里设的也算），再用 PATH 上的 hs
    hsCommand: config.hsCommand || (() => { const b = installedHs({ env: { ...process.env, ...hsEnv } }); return b ? [b] : 'hs' })(),
    hsEnv,
    confirmThreshold: Number.isFinite(t) && t >= 0 ? t : DEFAULT_THRESHOLD,
    toolCallTimeoutMs: Number(config.toolCallTimeoutMs) > 0 ? Number(config.toolCallTimeoutMs) : 120_000,
    registerMcp: config.registerMcp !== false,
    cwd: config.cwd || process.cwd(),
    siteUrl: config.siteUrl || hsEnv.HS_HOST || '',
    /** 面板确认前读状态最多等多久，超过就让面板稍后重试（读在后台继续） */
    confirmReadWaitMs: Number(config.confirmReadWaitMs) > 0 ? Number(config.confirmReadWaitMs) : 20_000,
    /** 面板自己的读在 hs 里最多等多久的限流窗口（秒，HS_RATE_LIMIT_WAIT）；agent 的 MCP 服务不受影响 */
    panelRateLimitWaitS: config.panelRateLimitWaitS != null && Number(config.panelRateLimitWaitS) >= 0 ? Number(config.panelRateLimitWaitS) : PANEL_RATE_LIMIT_WAIT_S,
  }
}

/** 面板读 hs 时限流窗口最多等几秒：被限流就尽快报错、下次再读，不和 agent 抢同一个窗口 */
const PANEL_RATE_LIMIT_WAIT_S = 5
/** 面板读 hs 的环境：在 hsEnv 上只多设 HS_RATE_LIMIT_WAIT */
export function panelEnv(cfg) {
  return { ...cfg.hsEnv, HS_RATE_LIMIT_WAIT: String(cfg.panelRateLimitWaitS) }
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  const runHs = createRunner({ hsCommand: cfg.hsCommand, hsEnv: cfg.hsEnv, cwd: cfg.cwd })
  const panelHs = createRunner({ hsCommand: cfg.hsCommand, hsEnv: panelEnv(cfg), cwd: cfg.cwd })
  const reader = createReader(runHs, panelHs)
  const hooks = createHooks(reader)
  const settings = createPaySettings(SETTINGS_FILE, { defaultLimit: cfg.confirmThreshold })
  // 左侧栏花生首页的设置；默认偏好的名字缓存一份写进系统提示（偏好列表在首页打开时刷新）
  const homeSettings = createHomeSettings(HOME_FILE)
  // 生效的工作区：工作区列表从 dsh 的工作区服务读（用时再取）
  const scope = createScope(SCOPE_FILE, {
    workspaces: () => {
      const reg = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      return reg && typeof reg.list === 'function' ? reg.list() : []
    },
  })
  const prefNames = new Map()
  const homeState = { settings: homeSettings, prefNames, prompt: () => { const h = homeSettings.get(); return { ...h, prefName: prefNames.get(h.preferenceId) || '' } } }
  // dsh 的 user-questions（弹窗问用户）：用时再取，没有就当没法问
  const ask = createAsker(() => (typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined))
  // 素材解析费不在项目账单里：按时间线上记下的导入素材花费补进项目累计
  const extra = (pid) => (state.actions.get(pid) || []).reduce((n, x) => n + (x.kind === 'material' && x.ok !== false ? Number(x.spent) || 0 : 0), 0)
  // 成片后每个花钱的修改先拦一次报价（免问询额度内也一样），agent 告诉用户后同样参数再调才放行
  const gate = createReleaseGate({ reader, limit: settings.effective, baselines: baselineStore, ask, extra, quotes: createQuotes() })
  const pay = { settings, ask, gate }
  // hs 版本：启动时查一次（只在真接 hs 时；测试里 registerMcp=false）
  const hsVer = createVersionCheck(runHs, { hsCommand: Array.isArray(cfg.hsCommand) ? cfg.hsCommand.join(' ') : String(cfg.hsCommand) })
  if (cfg.registerMcp) hsVer.start()
  if (cfg.registerMcp) registerMcp(ctx, cfg)
  // 规划书确认的登记：面板按钮和 agent 的 plan confirm 共用
  const confirms = createConfirms()
  registerGuards(ctx, cfg, reader, runHs, hooks, pay, confirms, scope)
  // Pro 已上架 Flow 的目录：只在真接 hs 时读（测试里 registerMcp=false）
  const catalog = createFlowCatalog(runHs)
  if (cfg.registerMcp) {
    if (typeof ctx.effect === 'function') ctx.effect(() => { catalog.start(); return () => catalog.stop() }, 'dsh-huasheng: flow catalog')
    else catalog.start()
  }
  registerPrompt(ctx, settings, homeState, catalog, scope, hsVer)
  registerToolMask(ctx, scope)
  registerRoutes(ctx, cfg, runHs, reader, hooks, pay, homeState, confirms, panelHs, scope, hsVer, catalog)
  // 工作流列表做成按需加载的 skill：八十多个工作流的介绍不再每一步都放在系统提示里
  registerSkills(ctx, undefined, scope, [{ name: FLOWS_SKILL, description: '现在上架的做视频方式：花生标准工作流和全部工作流（名字、flow 编号、题材、简介、每做 1 分钟成片的预估花费和耗时、画幅）。要选哪种、用户问有哪些工作流或要推荐时先加载。', content: () => flowsSkill(catalog.lines(), catalog.guide) || FLOWS_PENDING, onChange: (fn) => catalog.onChange(fn) }])
}

// 测试用
export { childEnv }
