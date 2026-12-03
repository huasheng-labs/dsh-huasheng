// 预览媒体的本地缓存：只缓存播放头附近的分镜和 MG 动画（窗口由调用方决定），播放直接读本地文件。
// 为什么要：CDN 实测 0.5～2 MB/s，只比分镜视频的码率高一点；面板里同时挂着十来个 <video>，
// 还会撞上浏览器对同一主机 6 个连接的上限，播着播着就卡。
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink, utimes } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { resolvedProblem, safeFetch } from './net.js'
import { pipeline } from 'node:stream/promises'

// DSH_HUASHENG_CACHE_DIR 可改放别处（测试和隔离实例用）
// 建缓存时才读环境变量：测试先 import 再指到临时目录也不会碰真实的 ~/.cache
const defaultDir = () => join(process.env.DSH_HUASHENG_CACHE_DIR || join(homedir(), '.cache', 'dsh-huasheng'), 'media')
const DEFAULT_MAX_BYTES = 1024 ** 3

/** 临时文件这么久没动就当是中途退出的残留 */
const PART_STALE_MS = 60 * 60_000

/** 能缓存的响应类型：视频 / 音频 / 图片 / 二进制流，或没给类型；网页、文本、JSON 不要 */
export function isMediaType(type) {
  const t = String(type || '').split(';')[0].trim().toLowerCase()
  return !t || t.startsWith('video/') || t.startsWith('audio/') || t.startsWith('image/') || t === 'application/octet-stream' || t === 'binary/octet-stream'
}

const TYPES = { webm: 'video/webm', mov: 'video/quicktime', m4a: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }
/** 本地文件回给浏览器时的类型：按原地址的扩展名，认不出的当 mp4（分镜预览、导出都是 mp4） */
export function typeOfUrl(url) {
  try { return TYPES[(/\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname) || [])[1]?.toLowerCase()] || 'video/mp4' } catch { return 'video/mp4' }
}

/** 同一个文件每次拿到的签名参数都不一样，按主机 + 路径识别 */
export function cacheKey(url) {
  const u = new URL(url)
  return createHash('sha1').update(`${u.host}${u.pathname}`).digest('hex')
}

/** 解析 Range: bytes=a-b，返回 [start, end]（含）；不合法返回 null */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!m || (!m[1] && !m[2])) return null
  let start, end
  if (!m[1]) { start = Math.max(0, size - Number(m[2])); end = size - 1 } else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1 }
  return start <= end && start < size ? [start, end] : null
}

/** 单个文件最多下多大、最多下多久：超过就放弃（面板照常走代理） */
const FILE_MAX_BYTES = 2 * 1024 ** 3
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000

export function createMediaCache({ dir = defaultDir(), maxBytes = DEFAULT_MAX_BYTES, userAgent, concurrency = 2, fetchFn = safeFetch, checkUrl = resolvedProblem, fileMaxBytes = FILE_MAX_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  const queue = []
  const queued = new Set()
  const done = new Set()
  const failed = new Map()
  let active = 0
  let seq = 0
  const dirReady = mkdir(dir, { recursive: true, mode: 0o700 })

  const fileOf = (key) => join(dir, `${key}.mp4`)

  async function has(key) {
    if (done.has(key)) return true
    try { await stat(fileOf(key)); done.add(key); return true } catch { return false }
  }

  /** 取地址：每一跳重定向都先查地址能不能连（不连本机、链路本地），整体限时 */
  // 正在下的：插件卸下时一起中止
  const inflight = new Set()
  async function fetchHops(url, signal) {
    let target = url
    for (let hop = 0; hop < 4; hop++) {
      const bad = await checkUrl(target)
      if (bad) throw new Error(bad)
      const r = await fetchFn(target, { headers: userAgent ? { 'user-agent': userAgent } : {}, redirect: 'manual', signal })
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        r.body?.cancel?.().catch(() => {})
        target = new URL(r.headers.get('location'), target).toString()
        continue
      }
      return r
    }
    throw new Error('重定向太多次')
  }

  async function download(url, key) {
    // 每次下载用自己的临时文件：多个 dsh 进程共用缓存目录时不会写进同一个 .part
    const tmp = `${fileOf(key)}.${process.pid}-${(seq += 1)}.part`
    // 整个下载（含读正文）一个中止信号：超时或插件卸下都停
    const ac = new AbortController()
    inflight.add(ac)
    try { await downloadWith(url, key, tmp, AbortSignal.any([AbortSignal.timeout(timeoutMs), ac.signal])) } finally { inflight.delete(ac) }
  }
  async function downloadWith(url, key, tmp, signal) {
    const r = await fetchHops(url, signal)
    if (r.status !== 200 || !r.body) { r.body?.cancel?.().catch(() => {}); throw new Error(`HTTP ${r.status}`) }
    const declared = Number(r.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > fileMaxBytes) { r.body.cancel().catch(() => {}); throw new Error(`文件太大：${declared} 字节`) }
    // CDN 出错时可能回 200 的网页或 JSON，不当视频缓存
    const type = String(r.headers.get('content-type') || '').toLowerCase()
    if (!isMediaType(type)) { r.body.cancel().catch(() => {}); throw new Error(`不是媒体文件：${type}`) }
    try {
      let got = 0
      const cap = new Transform({ transform(chunk, _enc, cb) { got += chunk.length; cb(got > fileMaxBytes ? new Error('文件太大') : null, chunk) } })
      await pipeline(Readable.fromWeb(r.body), cap, createWriteStream(tmp, { mode: 0o600 }), { signal })
      await rename(tmp, fileOf(key))
    } catch (e) {
      await unlink(tmp).catch(() => {})
      throw e
    }
    done.add(key)
  }

  function pump() {
    while (active < concurrency && queue.length) {
      const { url, key } = queue.shift()
      active += 1
      ready
        .then(async () => { if (!(await has(key))) await download(url, key) })
        .catch((e) => { failed.set(key, String(e?.message || e)) })
        .finally(() => { active -= 1; queued.delete(key); if (!queue.length && !active) prune().catch(() => {}); pump() })
    }
  }

  /** 按给定顺序排进下载队列（已缓存的跳过）。replace=true 时先丢掉还没开始的排队项。返回这批的 key */
  function prefetch(urls, { replace = false } = {}) {
    if (replace) { for (const q of queue) queued.delete(q.key); queue.length = 0 }
    const keys = []
    for (const url of urls) {
      if (!url) continue
      let key
      try { key = cacheKey(url) } catch { continue }
      keys.push(key)
      if (done.has(key) || queued.has(key)) continue
      failed.delete(key)
      queued.add(key)
      queue.push({ url, key })
    }
    pump()
    return keys
  }

  async function status(keys) {
    let ok = 0
    for (const k of keys) if (await has(k)) ok += 1
    return { cached: ok, total: keys.length, failed: keys.filter((k) => failed.has(k)).length }
  }

  /** 本地有就从本地回（支持 Range），返回 true；没有返回 false，调用方去代理 */
  async function serve(req, res, url) {
    let key
    try { key = cacheKey(url) } catch { return false }
    if (!(await has(key))) return false
    const file = fileOf(key)
    let size
    try { size = (await stat(file)).size } catch { done.delete(key); return false }
    utimes(file, new Date(), new Date()).catch(() => {})
    res.setHeader('content-type', typeOfUrl(url))
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('accept-ranges', 'bytes')
    res.setHeader('cache-control', 'private, max-age=3600')
    const range = req.headers.range ? parseRange(req.headers.range, size) : null
    if (req.headers.range && !range) { res.statusCode = 416; res.setHeader('content-range', `bytes */${size}`); res.end(); return true }
    const [start, end] = range || [0, size - 1]
    res.statusCode = range ? 206 : 200
    if (range) res.setHeader('content-range', `bytes ${start}-${end}/${size}`)
    res.setHeader('content-length', String(end - start + 1))
    if (req.method === 'HEAD') { res.end(); return true }
    await pipeline(createReadStream(file, { start, end }), res).catch(() => res.destroy())
    return true
  }

  /** 超过上限时按最近访问时间删旧文件；顺手清掉进程中途退出留下的临时文件 */
  async function prune() {
    await dirReady
    const all = await readdir(dir)
    for (const n of all.filter((x) => x.endsWith('.part'))) {
      try { if (Date.now() - (await stat(join(dir, n))).mtimeMs > PART_STALE_MS) await unlink(join(dir, n)) } catch {}
    }
    const names = all.filter((n) => n.endsWith('.mp4'))
    const files = []
    for (const n of names) { try { const s = await stat(join(dir, n)); files.push({ n, size: s.size, at: s.mtimeMs }) } catch {} }
    let total = files.reduce((a, f) => a + f.size, 0)
    files.sort((a, b) => a.at - b.at)
    for (const f of files) {
      if (total <= maxBytes) break
      await unlink(join(dir, f.n)).catch(() => {})
      done.delete(f.n.slice(0, -4))
      total -= f.size
    }
  }

  // 启动时先清一次超限的旧文件；下载不必等它
  // 缓存目录建不出来（磁盘只读、路径被文件占了）：不缓存，面板照常走代理，不能让 dsh 因为这个退出
  const ready = dirReady.then(() => { prune().catch(() => {}) }, (e) => { console.warn('[dsh-huasheng] 媒体缓存目录建不出来，不缓存', e?.message); throw e })
  ready.catch(() => {})
  /** 插件卸下时：丢掉排队的、中止正在下的。之后再 prefetch 照常能用（同一个缓存可能被重载后的插件接着用） */
  function stop() {
    for (const q of queue) queued.delete(q.key)
    queue.length = 0
    for (const ac of inflight) ac.abort()
  }
  return { prefetch, status, serve, prune, dir, stop }
}
