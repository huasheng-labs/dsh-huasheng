// 插件替面板去取的媒体地址（分镜预览、工作流时间线、导出）：只取 http / https，不连本机和链路本地地址。
// 工作流时间线的地址来自工作流作者，不能让它借 dsh 去请求本机服务或云主机的元数据地址。
// 局域网网段（10.x、192.168.x 等）不拦：有的部署的 CDN 解析到局域网地址。
import { lookup as dnsLookup } from 'node:dns'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'

/** 不许连的地址：本机、未指定、链路本地（含云元数据 169.254.169.254）、IPv4 映射到这些的 IPv6 */
/** IPv6 里嵌着的 IPv4（::ffff:7f00:1、::ffff:127.0.0.1、::127.0.0.1 这类）还原成点分写法；不是就返回空串 */
function embeddedV4(a) {
  const m = /^::(?:ffff:)?(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(a)
  if (!m) return ''
  if (m[1]) return isIP(m[1]) === 4 ? m[1] : ''
  const hi = parseInt(m[2], 16)
  const lo = parseInt(m[3], 16)
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.')
}

export function blockedAddress(address) {
  const a = String(address || '').toLowerCase().replace(/^\[|\]$/g, '')
  const v4 = isIP(a) === 6 ? embeddedV4(a) || a : a
  if (isIP(v4) === 4) {
    const [p, q] = v4.split('.').map(Number)
    return p === 127 || p === 0 || (p === 169 && q === 254)
  }
  if (isIP(a) === 6) return a === '::1' || a === '::' || /^fe[89ab]/.test(a)
  return false
}

/** 地址本身能不能取：http / https，主机名不是 localhost、不是被拦的字面 IP。不能取返回原因，能取返回空串 */
export function mediaUrlProblem(raw) {
  let u
  try { u = new URL(String(raw)) } catch { return '地址格式不对' }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `不支持的协议 ${u.protocol}`
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return '不连本机地址'
  if (blockedAddress(host)) return '不连本机或链路本地地址'
  return ''
}

/** 给 http(s).request 用的 lookup：解析出被拦的地址就报错（每一跳重定向都会再解析一次） */
export function safeLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback
  const opts = typeof options === 'function' ? {} : (options || {})
  dnsLookup(hostname, opts, (err, address, family) => {
    if (err) return cb(err)
    const list = Array.isArray(address) ? address : [{ address, family }]
    const bad = list.find((x) => blockedAddress(x.address))
    if (bad) return cb(Object.assign(new Error(`不连本机或链路本地地址（${hostname} → ${bad.address}）`), { code: 'EBLOCKED' }))
    return cb(null, address, family)
  })
}

/** fetch 之前先解析一次主机名，解析出被拦的地址就不取。返回原因，能取返回空串 */
export async function resolvedProblem(raw) {
  const bad = mediaUrlProblem(raw)
  if (bad) return bad
  const host = new URL(String(raw)).hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return ''
  return new Promise((resolve) => {
    dnsLookup(host, { all: true }, (err, list) => {
      if (err) return resolve('')
      const hit = (list || []).find((x) => blockedAddress(x.address))
      resolve(hit ? `不连本机或链路本地地址（${host} → ${hit.address}）` : '')
    })
  })
}

/** 回给浏览器的媒体类型：只放视频、音频和非 SVG 图片，其余（网页、脚本、SVG）一律不当媒体 */
export function safeMediaType(type) {
  const t = String(type || '').split(';')[0].trim().toLowerCase()
  if (t.startsWith('video/') || t.startsWith('audio/')) return true
  return t.startsWith('image/') && !t.includes('svg')
}

/**
 * 只取一跳、连接时用 safeLookup 解析的 fetch（不自动跟重定向）：先查后连之间 DNS 换了地址也连不到本机。
 * 返回和 fetch 一样用得上的那几样：status、headers.get、body（web 流）
 */
export function safeFetch(url, { headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(String(url))
    const send = u.protocol === 'http:' ? httpRequest : u.protocol === 'https:' ? httpsRequest : null
    if (!send) { reject(new Error(`不支持的协议 ${u.protocol}`)); return }
    const req = send(u, { method: 'GET', headers, lookup: safeLookup, signal }, (r) => {
      const h = r.headers
      resolve({
        status: r.statusCode || 0,
        headers: { get: (k) => { const v = h[String(k).toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(', ') : String(v) } },
        body: Readable.toWeb(r),
      })
    })
    req.on('error', reject)
    req.end()
  })
}
