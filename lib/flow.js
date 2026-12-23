// Flow（花生 Pro 工作流）项目：卡片宿主的服务端。
// Flow 在制作中会打开 MCP Apps 卡片（规划书、选图卡、审片卡…），卡片是一段 HTML，放进面板的隔离 iframe 运行。
// 卡片的请求（读模板、调它自己服务端的工具、给 Flow 发消息）都经插件服务端交给 hs 转发到花生云端：
//   hs host views / host rpc / host call / chat send --source-view。凭据只在 hs 里。
// 做法和花生网页的卡片宿主一致，这里只做能正确工作的最小集合。

/** 只接受源（scheme + host + 可选端口）；带路径的丢掉，防止 `https://evil.com/x.hdslb.com` 这类条目把白名单变成任意外发 */
const SOURCE_PATTERN = /^(https?|wss?):\/\/(\*\.)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:\d{1,5})?\/?$/

export function cspSources(list) {
  const out = []
  for (const s of Array.isArray(list) ? list : []) {
    if (typeof s !== 'string') continue
    const t = s.trim()
    if (SOURCE_PATTERN.test(t) && !out.includes(t)) out.push(t)
  }
  return out
}

/** 模板 `_meta.ui.csp` → 卡片的 CSP（与花生网页 viewCsp.ts 相同） */
export function buildCsp(csp) {
  const resource = cspSources(csp?.resourceDomains)
  const connect = cspSources(csp?.connectDomains)
  const frame = cspSources(csp?.frameDomains)
  const baseUri = cspSources(csp?.baseUriDomains)
  const d = (name, list, fallback = "'none'") => `${name} ${list.length ? list.join(' ') : fallback}`
  return [
    "default-src 'none'",
    d('script-src', ["'unsafe-inline'", ...resource]),
    d('style-src', ["'unsafe-inline'", ...resource]),
    d('img-src', [...resource, 'data:']),
    d('media-src', [...resource, 'data:']),
    d('font-src', [...resource, 'data:']),
    d('connect-src', connect),
    d('frame-src', frame),
    d('base-uri', baseUri),
  ].join('; ')
}

// 卡片按深色设计（规范要求不写背景、由宿主给底色）：声明深色配色、透明背景，底色由面板的卡片容器给
const HOST_BASE_STYLE = '<meta name="color-scheme" content="dark"><style>:root{color-scheme:dark}html,body{background:transparent}</style>'

/** 把 CSP 和基础外观插到 doctype 之后、任何脚本之前；去掉 meta refresh（会在导航守卫生效前跳走） */
export function injectCsp(html, csp) {
  const policy = buildCsp(csp).replace(/"/g, '&quot;')
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">${HOST_BASE_STYLE}`
  const cleaned = String(html || '').replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, '')
  const head = /^(?:﻿)?(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(cleaned)
  const at = head ? head[0].length : 0
  return cleaned.slice(0, at) + meta + cleaned.slice(at)
}

/** 卡片能经 rpc 透传的 MCP 方法（tools/call 走 host call：发起 + 轮询，扣费的工具也在里面） */
export const RPC_METHODS = new Set(['ping', 'resources/list', 'resources/templates/list', 'resources/read', 'tools/list'])

const VIEW_ID = /^[A-Za-z0-9_-]{1,64}$/
const TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/
const CALL_ID = /^[A-Za-z0-9_-]{1,64}$/
export const viewIdOk = (v) => typeof v === 'string' && VIEW_ID.test(v)

/** 作者没给卡片起标题时，按工具名猜一个中文名（不露出 review_plan 这类英文工具名） */
export function cardTitle(tool) {
  const t = String(tool?.title || '').trim()
  if (t && !/^[a-z0-9_.:-]+$/i.test(t)) return t
  const n = String(tool?.name || t).toLowerCase()
  if (/plan|blueprint|storyboard|slate/.test(n)) return '规划书'
  if (/review|qc/.test(n)) return '审片'
  if (/bgm|music|song|lyric/.test(n)) return '选曲'
  if (/voice/.test(n)) return '选音色'
  if (/style|look/.test(n)) return '画风'
  if (/pick|select|choose|asset/.test(n)) return '选图'
  if (/deliver|export/.test(n)) return '交付'
  if (/welcome|brief/.test(n)) return '填写需求'
  return '卡片'
}

/**
 * 这张卡片是不是成片后的审片 / 修改 / 交付卡片（可选，不填花生也能收尾）。hs 给的卡片元数据里没有类别，只能按作者起的工具名、标题、模板地址认。
 * 卡片的常见形态：审片类叫 show_*_review「审片意见」、show_review「展示样片」（ui://…/review.html）；
 * 要用户操作才能往下走的是 review_*_plan / show_plan 规划书、故事版，*_pick_card「确认配图」，show_assets「展示设定卡」，show_slate / update_slate 场记板。
 * review_ 前缀两类都有（规划书卡片叫 review_*_plan），所以先认要操作的：名字或标题像规划、选图、设定、场记的一律不算审片卡；
 * 再认审片类；都不像的按要操作处理（宁可多请用户看一眼，不把要确认的卡片藏起来）
 */
const ACTION_TITLE = /规划|计划|方案|故事版|分镜|设定|选图|配图|场记/
const ACTION_NAME = /plan|pick|asset|slate|story/i
const EDIT_TITLE = /审片|样片|成片|交付|修改|意见/
const EDIT_NAME = /review|deliver|feedback|final/i
export function isEditCard(tool, uri = '') {
  const title = String(tool?.title || '')
  const name = String(tool?.name || '')
  const u = String(uri || '')
  if (ACTION_TITLE.test(title) || ACTION_NAME.test(name) || ACTION_TITLE.test(name)) return false
  return EDIT_TITLE.test(title) || EDIT_NAME.test(name) || EDIT_NAME.test(u)
}

/** `hs host views` → 面板要的卡片列表：只留渲染要用的字段，按打开先后 */
export function viewsView(json) {
  const list = Array.isArray(json?.views) ? json.views : []
  return list.filter((v) => v && viewIdOk(v.view_id) && typeof v.resource_uri === 'string' && v.resource_uri.startsWith('ui://')).map((v) => ({
    id: v.view_id,
    uri: v.resource_uri,
    toolCallId: String(v.tool_call_id || ''),
    tool: { name: String(v.tool?.name || ''), title: cardTitle(v.tool) },
    // 审片 / 修改 / 交付卡片：面板不展示，修改由 agent 转告花生
    edit: isEditCard(v.tool, v.resource_uri),
    locale: v.locale === 'en-US' ? 'en-US' : 'zh-CN',
    turnId: String(v.turn_id || ''),
    at: Number(v.opened_at) || 0,
    input: v.input && typeof v.input === 'object' ? v.input : null,
    result: v.result && typeof v.result === 'object' ? v.result : null,
    cancelled: v.cancelled ? { reason: String(v.cancelled.reason || '') } : null,
  }))
}

/** `hs host views` + project show 的 open_views → 开着的卡片 [{ id, title, edit }]（按 open_views 的顺序；host views 里没有的按要操作处理） */
export function openCardsOf(json, openViews) {
  const byId = new Map(viewsView(json).map((v) => [v.id, v]))
  return (Array.isArray(openViews) ? openViews : []).map(String).map((id) => {
    const v = byId.get(id)
    return { id, title: v ? v.tool.title : '', edit: v ? v.edit : false }
  })
}
/** 开着的卡片都是审片 / 修改 / 交付卡片：花生不是在等用户确认，成片好了、等用户说要不要改 */
export const onlyEditCards = (cards) => Array.isArray(cards) && cards.length > 0 && cards.every((c) => c.edit)

/**
 * 面板状态用的「开着的是哪些卡片」：host views 要读 5 秒左右，按项目和开着的卡片 id 缓存，id 变了才重读；同一次读到一半的共用。
 * 读失败返回 null（面板照原来的说法）
 */
export function createOpenCards(runHs, { warn = () => {} } = {}) {
  const cache = new Map() // pid → { key, cards }
  const inflight = new Map() // `${pid}|${key}` → Promise
  return async function openCards(pid, openViews) {
    const ids = (Array.isArray(openViews) ? openViews : []).map(String)
    if (!ids.length) return []
    const key = [...ids].sort().join(',')
    const hit = cache.get(pid)
    if (hit && hit.key === key) return hit.cards
    const k = `${pid}|${key}`
    if (!inflight.has(k)) {
      inflight.set(k, runHs(['host', 'views', '--pid', String(pid)]).then((json) => {
        const cards = openCardsOf(json, ids)
        cache.set(pid, { key, cards })
        if (cache.size > 50) cache.delete(cache.keys().next().value)
        return cards
      }, (e) => { warn(`读卡片列表失败（项目 ${pid}）`, e); return null }).finally(() => inflight.delete(k)))
    }
    return inflight.get(k)
  }
}

/** resources/read 的结果 → { html, csp, title }；读不到 HTML 时抛错 */
export function templateOf(rpcResponse) {
  if (rpcResponse?.error) throw new Error(String(rpcResponse.error.message || '读卡片模板失败'))
  const c = rpcResponse?.result?.contents?.[0]
  if (!c) throw new Error('卡片模板是空的')
  let html = typeof c.text === 'string' ? c.text : ''
  if (!html && typeof c.blob === 'string') html = Buffer.from(c.blob, 'base64').toString('utf8')
  if (!html) throw new Error('卡片模板不是 HTML')
  const ui = (c._meta && c._meta.ui) || {}
  return { html: injectCsp(html, ui.csp), prefersBorder: ui.prefersBorder !== false }
}

/**
 * 卡片相关路由，挂在 /__huasheng/flow/* 下。全部只接受面板发起的请求（sameOrigin 校验，带 x-dsh-huasheng: card-by-human）。
 * deps: { runHs, sendJson, readBody, sameOrigin, pidOk, onSent(pid, viewId) }
 * 返回 true 表示处理了。
 */
export async function handleFlow(req, res, sub, deps) {
  const { runHs, sendJson, readBody, sameOrigin, pidOk } = deps
  if (!sub.startsWith('/flow/')) return false
  if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return true }
  if (!sameOrigin(req)) { sendJson(res, 403, { error: '卡片的请求只能来自 dsh 页面上的花生面板' }); return true }
  const b = await readBody(req, 512 * 1024)
  const pid = String(b.pid || '')
  if (!pidOk(pid)) { sendJson(res, 400, { error: 'bad pid' }); return true }
  if (sub === '/flow/views') {
    const json = await runHs(['host', 'views', '--pid', pid])
    sendJson(res, 200, { views: viewsView(json), awaitingInput: json?.awaiting_input === true, lastTurnId: String(json?.last_turn_id || '') })
    return true
  }
  if (sub === '/flow/reply') {
    // 用户在面板上回复花生停在对话里的那句话（报价、问开始吗）：照常作为一条消息发给花生
    const text = String(b.text || '').trim()
    if (!text || text.length > 4000 || text.startsWith('--')) { sendJson(res, 400, { error: '回复是空的或格式不对' }); return true }
    // about：面板说明这是在回哪一句（花生最后那句话），去重按它和回复一起算：花生又问了一句时同样的回复照常发
    const about = String(b.about || '').slice(0, 200)
    const r = await sendOnce(`${pid}|reply|${about}|${text}`, () => runHs(['chat', 'send', literal(text), '--pid', pid], { timeoutMs: 60_000 }), res, sendJson)
    if (r === null) return true
    if (deps.onSent) deps.onSent(pid, '', text)
    sendJson(res, 200, { ok: true, outcome: String(r?.outcome || '') })
    return true
  }
  if (sub === '/flow/answer') {
    // 用户在面板上回答 Flow 的提问（报价、确认开工这类 agent 不替用户答的）
    const answers = (Array.isArray(b.answers) ? b.answers : []).map((a) => String(a).trim()).filter(Boolean).slice(0, 20)
    if (!answers.length || answers.some((a) => a.length > 4000 || a.startsWith('--'))) { sendJson(res, 400, { error: '回答是空的或格式不对' }); return true }
    const about = String(b.about || '').slice(0, 200)
    const r = await sendOnce(`${pid}|answer|${about}|${answers.join('\n')}`, () => runHs(['chat', 'answer', ...answers.map(literal), '--pid', pid], { timeoutMs: 60_000 }), res, sendJson)
    if (r === null) return true
    if (deps.onSent) deps.onSent(pid, '', answers.join('；'))
    sendJson(res, 200, { ok: true, task: String(r?.task || '') })
    return true
  }
  const view = String(b.view || '')
  if (!viewIdOk(view)) { sendJson(res, 400, { error: 'bad view' }); return true }
  if (sub === '/flow/template') {
    const uri = String(b.uri || '')
    if (!uri.startsWith('ui://')) { sendJson(res, 400, { error: 'bad uri' }); return true }
    let r
    try {
      r = await runHs(['host', 'rpc', '--pid', pid, '--view', view, '--body', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } })])
    } catch (e) {
      // Flow 的沙箱空闲回收后，之前打开的卡片就没了（花生网页上也显示「已失效」）；新一轮打开的卡片才能操作
      if (e && e.code === 'VIEW_NOT_FOUND') { sendJson(res, 410, { error: '已失效', expired: true }); return true }
      throw e
    }
    sendJson(res, 200, templateOf(r))
    return true
  }
  if (sub === '/flow/rpc') {
    const method = String(b.method || '')
    if (!RPC_METHODS.has(method)) { sendJson(res, 400, { error: `卡片不能经这里调 ${method}` }); return true }
    const r = await runHs(['host', 'rpc', '--pid', pid, '--view', view, '--body', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: b.params && typeof b.params === 'object' ? b.params : {} })])
    sendJson(res, 200, r?.error ? { error: r.error } : { result: r?.result ?? {} })
    return true
  }
  if (sub === '/flow/call') {
    const name = String(b.name || '')
    const callId = String(b.callId || '')
    if (!TOOL_NAME.test(name) || !CALL_ID.test(callId)) { sendJson(res, 400, { error: 'bad call' }); return true }
    const args = b.arguments && typeof b.arguments === 'object' && !Array.isArray(b.arguments) ? b.arguments : {}
    // 一次最多等 20 秒（浏览器到 dsh 的请求别挂太久）；还在跑就让面板带同一个 call_id 再来
    const r = await runHs(['host', 'call', '--pid', pid, '--view', view, '--name', name, '--args', JSON.stringify(args), '--call-id', callId, '--wait-s', '20'], { timeoutMs: 60_000 })
    sendJson(res, 200, { status: r?.status === 'done' ? 'done' : 'running', result: r?.result ?? null, progress: r?.progress ?? null })
    return true
  }
  if (sub === '/flow/message') {
    const text = String(b.text || '').trim()
    if (!text || text.length > 20_000) { sendJson(res, 400, { error: '消息是空的或太长' }); return true }
    const contexts = (Array.isArray(b.contexts) ? b.contexts : []).filter((c) => c && viewIdOk(c.view_id)).slice(0, 10)
    if (text.startsWith('--')) { sendJson(res, 400, { error: '消息不能以 -- 开头' }); return true }
    // 同一张卡片一分钟内发同样的话只发一次：用户点了没看到反应又点一次、同一张卡片挂了两份时，花生不会多排一轮
    const key = `${pid}|${view}|${text}`
    const last = sentRecently.get(key)
    if (last && Date.now() - last < DUP_MS) { sendJson(res, 200, { ok: true, outcome: 'duplicate' }); return true }
    sentRecently.set(key, Date.now())
    if (sentRecently.size > 200) sentRecently.delete(sentRecently.keys().next().value)
    const argv = ['chat', 'send', literal(text), '--pid', pid, '--source-view', view]
    for (const c of contexts) argv.push('--app-context', JSON.stringify({ view_id: c.view_id, ...(c.content ? { content: c.content } : {}), ...(c.structured_content ? { structured_content: c.structured_content } : {}) }))
    let r
    try { r = await runHs(argv, { timeoutMs: 60_000 }) } catch (e) { sentRecently.delete(key); throw e }
    if (deps.onSent) deps.onSent(pid, view, text)
    sendJson(res, 200, { ok: true, outcome: String(r?.outcome || '') })
    return true
  }
  sendJson(res, 404, { error: 'not found' })
  return true
}

/**
 * 面板、卡片替用户发出的文字原样当文字发：hs 把 @ 开头的消息当成「读这个本机文件」，
 * 卡片（工作流作者写的页面）发一句 @/某个本机文件 就能把文件内容发出去。前面再加一个 @，hs 读作字面的 @
 */
export const literal = (text) => (String(text).startsWith('@') ? `@${text}` : String(text))

/** 卡片发给花生的话：`pid|view|text` → 发出时间（去重用） */
const sentRecently = new Map()
const DUP_MS = 60_000

/**
 * 面板替用户发的回复、回答：一分钟内同样的话只发一次（点了没看到反应又点一次，花生不会多收一条「开始」）。
 * 超时、结果不确定时不当失败（可能已经发到了），回 504 让面板说「结果不确定」；明确失败时放开，可以重发。
 * 已经发过或结果不确定时自己回了响应，返回 null
 */
async function sendOnce(key, run, res, sendJson) {
  const last = sentRecently.get(key)
  if (last && Date.now() - last < DUP_MS) { sendJson(res, 200, { ok: true, outcome: 'duplicate' }); return null }
  sentRecently.set(key, Date.now())
  if (sentRecently.size > 200) sentRecently.delete(sentRecently.keys().next().value)
  try { return await run() } catch (e) {
    if (e && (e.code === 'TIMEOUT' || e.code === 'WRITE_OUTCOME_UNKNOWN')) { sendJson(res, 504, { error: '结果还不确定，可能已经发给花生了，稍后看面板状态，别重复发', unknown: true }); return null }
    sentRecently.delete(key)
    throw e
  }
}

// ---------- Pro 已上架 Flow 的目录：给 agent 推荐用 ----------

const range = (r, unit) => {
  const lo = Number(r?.min)
  const hi = Number(r?.max)
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= 0) return ''
  return lo === hi ? `${hi}${unit}` : `${lo}～${hi}${unit}`
}
const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** `hs flow ls` 的一条（加上 flow show 读到的画幅）→ 给 agent 的一行 */
export function flowLine(f, ratios = []) {
  const tags = (Array.isArray(f?.tags) ? f.tags : []).map((t) => t && oneLine(t.name, 12).replace(/[*#`]/g, '')).filter(Boolean).slice(0, 3).join('、')
  const cost = range(f?.est_cost, ' 花生米')
  const dur = range(f?.est_duration, ' 分钟')
  const parts = [
    tags ? `题材 ${tags}` : '',
    // 简介只留开头一小段（全部工作流的这一段每一步都在系统提示里）；细节让 agent 用 flow show 读。对用户不说 MG
    oneLine(String(f?.summary || '').replace(/MG\s*动画/g, '动画').replace(/\bMG\b/g, '动画'), 80),
    cost || dur ? `每做 1 分钟成片约${cost ? ` ${cost}` : ''}${dur ? `、${dur}` : ''}` : '作者没填预估',
    ratios.length ? `画幅 ${ratios.slice(0, 4).map((r) => oneLine(String(r), 12).replace(/[*#`]/g, '')).join(' / ')}` : '',
  ].filter(Boolean)
  // 名字和标签来自工作流作者，原样进系统提示：压成一行、截短，不让它看起来像一条规则
  const id = /^\d{1,12}$/.test(String(f?.plugin_id ?? '')) ? String(f.plugin_id) : '?'
  return `- ${oneLine(f?.name, 30).replace(/[*#`]/g, '')}（flow ${id}）——${parts.join('；')}`
}

// 首页只使用公开市场列表。保留服务端顺序；不把作者的指令或账号字段带给客户端。
function flowCard(f) {
  return {
    id: String(f.plugin_id),
    name: oneLine(f.name, 80),
    summary: oneLine(String(f.summary || '').replace(/MG\s*动画/g, '动画').replace(/\bMG\b/g, '动画'), 180),
    tags: (Array.isArray(f.tags) ? f.tags : []).map((t) => oneLine(t?.name, 20)).filter(Boolean).slice(0, 5),
    cost: range(f.est_cost, ''),
    duration: range(f.est_duration, ''),
    ratios: Array.isArray(f.aspect_ratios) ? f.aspect_ratios.map(String) : [],
    cover: /^https?:\/\//i.test(String(f.cover_url || '')) ? String(f.cover_url) : '',
  }
}

/** 启动和首页共用一次列表请求。旧版 hs 可能缺少画幅和输入说明，仅在后台为 skill 补读。 */
export function createFlowCatalog(runHs, { everyMs = 3600_000, warn = (...a) => console.warn('[dsh-huasheng]', ...a) } = {}) {
  let lines = []
  let items = []
  let guides = new Map()
  let at = 0
  let listing = null
  let refreshing = null
  let timer = null
  let stopped = false
  const listeners = new Set()
  async function loadList() {
    const ls = await runHs(['flow', 'ls'], { timeoutMs: 12_000 })
    if (stopped) return []
    if (!Array.isArray(ls?.list)) throw new Error('工作流目录格式异常')
    const list = ls.list.filter((f) => f?.visible !== false && /^[1-9]\d{0,11}$/.test(String(f?.plugin_id)) && f.name)
    items = list.map(flowCard)
    at = Date.now()
    return list
  }
  async function updateSkill(list) {
    const out = []
    const g = new Map()
    for (const f of list) {
      if (stopped) return
      let info = f
      if (!Array.isArray(f.aspect_ratios) || typeof f.guide_text !== 'string') {
        try {
          const s = await runHs(['flow', 'show', String(f.plugin_id)], { timeoutMs: 30_000 })
          info = s?.info || s
        } catch { /* 列表已有的字段仍然可用 */ }
      }
      const ratios = Array.isArray(info?.aspect_ratios) ? info.aspect_ratios : f.aspect_ratios
      const guide = oneLine(info?.guide_text ?? f.guide_text, 160).replace(/[*#`]/g, '')
      if (guide) g.set(String(f.plugin_id), guide)
      out.push(flowLine(f, Array.isArray(ratios) ? ratios.map(String) : []))
    }
    if (stopped) return
    const changed = out.join('\n') !== lines.join('\n') || [...g].some(([id, text]) => guides.get(id) !== text) || g.size !== guides.size
    lines = out
    guides = g
    if (changed) for (const fn of listeners) { try { fn() } catch { /* 通知失败不影响 */ } }
  }
  function refresh() {
    if (stopped) return Promise.resolve()
    if (refreshing) return refreshing
    listing = loadList()
    refreshing = listing.then(updateSkill).catch((e) => {
      warn('读 Flow 列表失败，沿用上一次', e?.message || String(e))
    }).finally(() => { refreshing = listing = null })
    return refreshing
  }
  return {
    lines: () => lines,
    async home() {
      if (!at && !stopped) {
        refresh()
        try { await listing } catch { /* 用 updatedAt 区分失败和空目录 */ }
      }
      return { flows: items, updatedAt: at }
    },
    guide: (id) => guides.get(String(id)) || '',
    at: () => at,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    refresh,
    start() {
      if (timer) return
      refresh()
      timer = setInterval(refresh, everyMs)
      if (timer.unref) timer.unref()
    },
    stop() { stopped = true; if (timer) clearInterval(timer); timer = null },
  }
}
