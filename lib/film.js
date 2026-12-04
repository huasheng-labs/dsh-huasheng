// 工作流成片的简版预览：读 `hs project show --timeline` 的时间线（Mighty 的 MTProject），判断面板能不能直接放，
// 能放就生成一份播放清单（画面段、音轨段、章节），面板用 <video> / <audio> 按时间线对齐播放，不用导出。
// 放不了的写法（多条画面轨、变速、裁剪、坐标缩放、字幕轨、prefab……）返回 { supported: false, reason }，由调用方退回导出。
//
// 时间线的约定：同一条轨的节点首尾相接；轨与轨叠放；时间都是秒。
// 节点的 duration 是素材长度，start / end 是素材里的裁剪点，占时间线 (end - start) / speed；
// 没写 end 用 duration；loop 从 start 播到素材末尾再从 start 重来，直到填满占位。
import { HsError } from './hs.js'
import { mediaUrlProblem } from './net.js'

const EPS = 1e-3
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null)
const r3 = (x) => Math.round(x * 1000) / 1000
const same2 = (v, a, b) => Array.isArray(v) && v.length === 2 && Math.abs(v[0] - a) < 0.5 && Math.abs(v[1] - b) < 0.5

const VISUAL = new Set(['video', 'image'])
const FITS = { fit: 'contain', fill: 'cover', stretch: 'fill' }

/** 不支持的写法：带一句给日志 / 面板看的中文原因（不带地址） */
class Unsupported extends Error {}
const no = (reason) => { throw new Unsupported(reason) }

/** 一个节点在时间线上占多久（秒）；算不出来（没写 end 也没写 duration）返回 null */
export function spanOf(n) {
  const start = num(n.start) ?? 0
  const end = num(n.end) ?? num(n.duration)
  if (end === null) return null
  return Math.max(0, end - start)
}

function checkSpeed(v, what) {
  if (v !== undefined && v !== null && num(v) !== 1) no(`${what}变速（speed ${v}）`)
}

function checkTransform(n, what) {
  if (num(n.rotation) && n.rotation !== 0) no(`${what}有旋转`)
  if (n.scale !== undefined && n.scale !== null && !(n.scale === 1 || same2(n.scale, 1, 1))) no(`${what}有缩放`)
}

/** 画面节点要铺满画布：尺寸等于画布、按锚点算的左上角在 (0, 0)；不裁剪、不透明、不变速 */
function checkVisual(n, canvas, i) {
  const what = `第 ${i + 1} 段画面`
  checkSpeed(n.speed, what)
  checkTransform(n, what)
  if (n.crop) no(`${what}有裁剪（crop）`)
  if (n.opacity !== undefined && n.opacity !== null && num(n.opacity) !== 1) no(`${what}有透明度`)
  const [w, h] = canvas
  const size = n.size === undefined || n.size === null ? [w, h] : n.size
  if (!same2(size, w, h)) no(`${what}没有铺满画布（尺寸 ${JSON.stringify(n.size)}）`)
  const anchor = n.anchor === undefined || n.anchor === null ? [0.5, 0.5] : n.anchor
  if (!Array.isArray(anchor) || anchor.length !== 2) no(`${what}的锚点读不懂`)
  const pos = n.position === undefined || n.position === null ? [0, 0] : n.position
  if (!same2(pos, anchor[0] * w, anchor[1] * h)) no(`${what}有位移（position ${JSON.stringify(n.position)}）`)
  if (n.fit !== undefined && n.fit !== null && !FITS[n.fit]) no(`${what}的 fit 读不懂`)
  if (n.background && !/^#000000(ff)?$/i.test(String(n.background))) no(`${what}带背景（${String(n.background).slice(0, 20)}）`)
  if (n.withAudio === true && num(n.volume) !== 0) no(`${what}用了视频自带的声音`)
  if (n.loop === true && n.type === 'video') no(`${what}循环播放`)
}

function checkAudio(n, what) {
  checkSpeed(n.speed, what)
  const v = n.volume
  if (v !== undefined && v !== null && (num(v) === null || v < 0)) no(`${what}的音量读不懂`)
}

/** presentation.chapter.chapters：数字（秒）或 { start|at|time, title|name } */
function chaptersOf(p) {
  const list = obj(p?.chapter)?.chapters
  if (!Array.isArray(list)) return []
  const out = []
  for (const c of list) {
    const at = num(c) ?? num(c?.start) ?? num(c?.at) ?? num(c?.time)
    if (at === null) continue
    const title = typeof c === 'object' && c ? String(c.title || c.name || '').trim() : ''
    out.push({ at: r3(at), title })
  }
  return out.sort((a, b) => a.at - b.at)
}

function cuesOf(p) {
  const list = obj(p?.scripts)?.cues
  if (!Array.isArray(list)) return []
  return list.map((c) => ({ start: num(c?.start), end: num(c?.end), text: String(c?.text || '') })).filter((c) => c.start !== null && c.end !== null && c.text)
    .map((c) => ({ start: r3(c.start), end: r3(c.end), text: c.text }))
}

/**
 * MT 时间线 → 播放清单（地址还是原样的，调用方再换成本机代理地址）。
 * → { supported: true, duration, size, background, video, audio, segments, chapters, cues, cover } 或 { supported: false, reason }
 *   video: [{ src, at, from, to, kind: 'video' | 'image', fit }]　at 是时间线上的起点，from / to 是素材里的起止（秒）
 *   audio: [{ src, at, from, to, volume, loop, track }]
 *   segments: 画面段（按时间线顺序）[{ no, at, dur, title }]，title 是这一段起点上的章节标题，没有就空
 */
export function filmPlan(timeline, presentation = null) {
  try {
    return plan(timeline, presentation)
  } catch (e) {
    if (e instanceof Unsupported) return { supported: false, reason: e.message }
    throw e
  }
}

function plan(timeline, presentation) {
  const t = obj(timeline)
  if (!t) no('还没有时间线')
  const comp = obj(t.composition) || {}
  checkSpeed(comp.speed, '整片')
  // MT 没写画布尺寸时按 1920×1080 判断铺满；播放清单里给 null，面板再按视频本身、项目画面比例定横竖屏
  const authored = Array.isArray(comp.size) && comp.size.length === 2 && comp.size.every((x) => num(x) > 0) ? comp.size.map(Number) : null
  const size = authored || [1920, 1080]
  if (Array.isArray(t.subtitles) && t.subtitles.length) no('有字幕轨（subtitles）')
  const tracks = Array.isArray(t.timelines) ? t.timelines : []
  const compVol = num(comp.volume) ?? 1
  const video = []
  const audio = []
  let visualTracks = 0
  let end = 0
  tracks.forEach((track, ti) => {
    const tr = obj(track) || {}
    const name = `第 ${ti + 1} 条轨${tr.name ? `（${String(tr.name).slice(0, 20)}）` : ''}`
    checkSpeed(tr.speed, name)
    checkTransform(tr, name)
    if (tr.position && !same2(tr.position, 0, 0)) no(`${name}有位移`)
    const nodes = Array.isArray(tr.nodes) ? tr.nodes : []
    const types = new Set(nodes.map((n) => obj(n)?.type))
    types.delete('placeholder')
    const isVisual = [...types].some((x) => VISUAL.has(x))
    for (const x of types) {
      if (x === 'prefab') no(`${name}用了 prefab`)
      if (!VISUAL.has(x) && x !== 'audio') no(`${name}有简版放不了的节点（${String(x).slice(0, 20)}）`)
    }
    if (isVisual && types.has('audio')) no(`${name}画面和声音混在一条轨上`)
    if (isVisual && ++visualTracks > 1) no('有不止一条画面轨（画面叠加）')
    const trVol = num(tr.volume) ?? 1
    let at = num(tr.start) ?? 0
    const cap = num(tr.duration) !== null ? at + tr.duration : Infinity
    nodes.forEach((raw, ni) => {
      const n = obj(raw) || {}
      const span = spanOf(n)
      const what = `${name}第 ${ni + 1} 个节点`
      if (span === null) no(`${what}没写时长`)
      const from = num(n.start) ?? 0
      const len = Math.max(0, Math.min(span, cap - at))
      if (n.type !== 'placeholder' && len > EPS) {
        if (typeof n.src !== 'string' || !n.src) no(`${what}没有素材地址`)
        // 地址来自工作流作者：只放 http / https、不连本机的地址
        const bad = mediaUrlProblem(n.src)
        if (bad) no(`${what}的素材地址不能用（${bad}）`)
        if (VISUAL.has(n.type)) {
          checkVisual(n, size, video.length)
          video.push({ src: n.src, at: r3(at), from: r3(n.type === 'image' ? 0 : from), to: r3((n.type === 'image' ? 0 : from) + len), kind: n.type, fit: FITS[n.fit || 'fit'] })
        } else {
          checkAudio(n, what)
          const vol = Math.max(0, Math.min(1, compVol * trVol * (num(n.volume) ?? 1)))
          audio.push({ src: n.src, at: r3(at), from: r3(from), to: r3(from + len), volume: r3(vol), loop: n.loop === true, track: ti })
        }
      }
      at += span
      end = Math.max(end, Math.min(at, cap))
    })
  })
  if (!visualTracks || !video.length) no('没有画面')
  const duration = r3(num(comp.duration) ?? end)
  if (!(duration > 0)) no('时长为 0')
  // 超出整片时长的部分不放
  const clip = (list) => list.filter((s) => s.at < duration - EPS).map((s) => (s.at + (s.to - s.from) > duration ? { ...s, to: r3(s.from + duration - s.at) } : s))
  const vids = clip(video)
  const auds = clip(audio).filter((s) => s.volume > 0)
  const chapters = chaptersOf(presentation).filter((c) => c.at < duration)
  const cues = cuesOf(presentation)
  const segments = vids.map((s, i) => {
    const ch = chapters.find((c) => c.title && Math.abs(c.at - s.at) < 0.5)
    // 工作流的章节一般只有时间、没有标题：用这一段里第一句台词当说明（字幕一句常被切成几小条，接到够一句话为止）
    const end = s.at + (s.to - s.from)
    const inSeg = cues.filter((c) => c.start >= s.at - 0.3 && c.start < end - 0.3)
    let said = ''
    for (const c of inSeg) {
      said += (said && !/[，。！？、；：,.!?]$/.test(said) ? '，' : '') + c.text.trim()
      if (said.length >= 14 || /[。！？!?]$/.test(c.text.trim())) break
    }
    return { no: i + 1, at: s.at, dur: r3(s.to - s.from), title: ch ? ch.title : '', said: said.slice(0, 40) }
  })
  const cover = typeof obj(presentation?.cover)?.url === 'string' && !mediaUrlProblem(presentation.cover.url) ? presentation.cover.url : ''
  return {
    supported: true,
    duration,
    size: authored,
    background: typeof comp.background === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(comp.background) ? comp.background : '#000000',
    video: vids,
    audio: auds,
    segments,
    chapters,
    cues,
    cover,
  }
}

/** 播放清单里所有媒体地址（登记白名单、排缓存用） */
export function planUrls(p) {
  if (!p || !p.supported) return []
  return [...new Set([...p.video.map((s) => s.src), ...p.audio.map((s) => s.src), p.cover].filter(Boolean))]
}

/** 把播放清单里的地址换成面板能读的本机地址（toLocal 换不了的返回空串，那一段就不放） */
export function localizePlan(p, toLocal) {
  if (!p || !p.supported) return p
  const map = (list) => list.map((s) => ({ ...s, src: toLocal(s.src) })).filter((s) => s.src)
  return { ...p, video: map(p.video), audio: map(p.audio), cover: p.cover ? toLocal(p.cover) : '' }
}

/** 签名地址提前这么久换新的 */
export const FILM_REFRESH_BEFORE_MS = 30 * 60_000
/** 没有别的理由时，多久重读一次时间线（兜底：用户在花生网页上直接改了） */
export const FILM_MAX_AGE_MS = 5 * 60_000

/** 秒或毫秒 → 毫秒（hs 给毫秒；兼容后端原样的秒） */
export const toMs = (v) => { const n = num(v); return n === null || n <= 0 ? null : n < 1e12 ? Math.round(n * 1000) : Math.round(n) }

/**
 * 每个项目最近一次读到的时间线，按 version 缓存播放清单。什么时候重读 `hs project show --timeline`：
 * 项目这一轮变了（sig 变：run_id、阶段）、签名地址离过期不到 30 分钟、距上次读超过 FILM_MAX_AGE_MS，或者 force。
 * 同一个项目正在读时一律等那一次。每读到一次调 onPlan(pid, plan, version)（登记白名单、排缓存）。
 */
export function createFilmStore({ runHs, now = Date.now, onPlan = () => {}, maxAgeMs = FILM_MAX_AGE_MS, refreshBeforeMs = FILM_REFRESH_BEFORE_MS }) {
  const byPid = new Map() // pid → { sig, at, version, plan, mediaExpiresAt, pending }
  const stale = (e, sig) => {
    if (!e || !e.at) return true
    if (sig !== undefined && sig !== e.sig) return true
    if (e.mediaExpiresAt && now() > e.mediaExpiresAt - refreshBeforeMs) return true
    return now() - e.at > maxAgeMs
  }
  async function read(pid, sig) {
    const film = await runHs(['project', 'show', '--pid', pid, '--timeline'])
    if (!film || typeof film !== 'object') throw new HsError('project show --timeline 没有返回时间线', { code: 'BAD_OUTPUT' })
    const version = film.version ?? null
    const exp = [toMs(film.media_expires_at), toMs(film.expires_at)].filter(Boolean)
    const mediaExpiresAt = exp.length ? Math.min(...exp) : null
    // 每次都重算：便宜，签名地址换了也一并换进去
    const plan = { ...filmPlan(film.timeline, film.presentation), version }
    const next = { sig, at: now(), version, revision: film.revision ?? null, plan, mediaExpiresAt, pending: null }
    byPid.set(pid, next)
    onPlan(pid, plan, version)
    return next
  }
  return {
    /** 读这个项目的播放清单（必要时重读）。读失败抛 HsError */
    async get(pid, { sig, force = false } = {}) {
      const e = byPid.get(pid)
      if (e && e.pending) return (await e.pending).plan
      if (!force && !stale(e, sig)) return e.plan
      const holder = e || { sig, at: 0 }
      const p = read(pid, sig ?? holder.sig)
      holder.pending = p
      byPid.set(pid, holder)
      try { return (await p).plan } catch (err) { holder.pending = null; if (!holder.at) byPid.delete(pid); throw err }
    },
    /** 最近一次读到的（不读）；没有就是 null */
    peek: (pid) => byPid.get(pid)?.plan || null,
    /** 签名地址是不是快过期了（代理前用） */
    expiring: (pid) => { const e = byPid.get(pid); return Boolean(e && e.mediaExpiresAt && now() > e.mediaExpiresAt - refreshBeforeMs) },
    forget: (pid) => byPid.delete(pid),
  }
}
