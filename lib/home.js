// 左侧栏「花生」首页的服务端：入口开关、常用设置（默认偏好 / 画幅 / 音色）、创作偏好的增删改。
// 偏好存在用户的花生账号里（和花生网页「创作偏好」是同一份），常用设置只存在本机。
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export const ASPECTS = ['16:9', '9:16']

/** home.json：{ enabled, preferenceId, aspect, voice }；读不到或坏了按默认值 */
export function normalizeHome(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const id = Number(r.preferenceId)
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
    preferenceId: Number.isSafeInteger(id) && id > 0 ? id : null,
    aspect: ASPECTS.includes(r.aspect) ? r.aspect : null,
    voice: typeof r.voice === 'string' && r.voice.trim() && r.voice.length <= 40 ? r.voice.trim() : null,
  }
}

export function createHomeSettings(file, { warn = (...a) => console.warn('[dsh-huasheng]', ...a) } = {}) {
  function get() {
    let raw = null
    try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch { /* 默认值 */ }
    return normalizeHome(raw)
  }
  function set(patch) {
    const next = normalizeHome({ ...get(), ...patch })
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
      renameSync(tmp, file)
    } catch (e) { warn('保存首页设置失败', e?.message); throw e }
    return next
  }
  return { get, set }
}

/** 系统提示里的一条：用户在首页设的默认值，建新视频时带上；没设过返回空串 */
export function defaultsLine(home, prefName = '') {
  const parts = []
  if (home.preferenceId) parts.push(`--preference-id ${home.preferenceId}${prefName ? `（创作偏好「${prefName}」）` : ''}`)
  if (home.aspect) parts.push(`--aspect ${home.aspect}`)
  if (home.voice) parts.push(`--voice ${home.voice}`)
  if (!parts.length) return ''
  return `- **用户在花生首页设的默认值**：hs_write project create 新建视频时带上 ${parts.join('、')}。用户这次另有要求时以用户说的为准；用户只说「用我的偏好」时就是这条。`
}

const PROJECT_MAX = 500
const PROJECT_RECENT = 6
const PROJECT_SNAPSHOT_MS = 7 * 24 * 60 * 60_000
const PROJECT_NAME_MAX = 40

/** 名字来自 hs 输出：压成一行、按字符数截短 */
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const httpUrl = (s) => (/^https?:\/\//i.test(String(s ?? '')) ? String(s) : '')

/** `hs project ls --json` → 首页「我的项目」：只留卡片要用的字段，口播稿丢掉 */
export function projectsView(json, { max = PROJECT_MAX } = {}) {
  const list = Array.isArray(json?.projects) ? json.projects : []
  return list.map((p) => {
    const pid = Number(p?.pid)
    if (!Number.isSafeInteger(pid) || pid <= 0) return null
    const created = Number(p.created_at)
    const progress = Number(p.progress)
    return {
      pid,
      name: [...oneLine(p.name)].slice(0, PROJECT_NAME_MAX).join(''),
      created_at: Number.isFinite(created) ? created : 0,
      progress: Number.isFinite(progress) ? progress : 0,
      cover: httpUrl(p.cover),
      cover_media_id: typeof p.cover_media_id === 'string' ? p.cover_media_id : '',
      url: httpUrl(p.url),
    }
  }).filter(Boolean).sort((a, b) => b.created_at - a.created_at).slice(0, max)
}

/** `auth status` 只认落盘凭据；调用方发现显式会话（或无法验证）时不给缓存分区。 */
export function createProjectScope({ runHs, environment }) {
  let inflight
  return () => {
    if (environment === null) return Promise.resolve('')
    inflight ??= runHs(['auth', 'status'], { timeoutMs: 2000 }).then((status) => {
      const mid = Number(status?.mid)
      return Number.isSafeInteger(mid) && mid > 0
        ? createHash('sha256').update(JSON.stringify([environment, mid])).digest('hex')
        : ''
    }).catch(() => '').finally(() => { inflight = null })
    return inflight
  }
}

/** 最近项目和全部项目各自合并请求；只有最近 6 条写快照，进程重启后也能先显示。 */
export function createProjects({ runHs, getScope, snapshotFile, ttlMs = 60_000, now = Date.now, warn = (...a) => console.warn('[dsh-huasheng]', ...a) }) {
  const hits = new Map()
  const inflight = new Map()
  let activeScope = ''
  let snapshot = null
  let snapshotLoaded = false
  function readSnapshot(scope) {
    if (!snapshotLoaded) {
      snapshotLoaded = true
      try { if (snapshotFile) snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8')) } catch {}
    }
    if (snapshot?.scope !== scope || snapshot.version !== 1 || !(now() - snapshot.at < PROJECT_SNAPSHOT_MS) || !Array.isArray(snapshot.data?.projects)) return null
    return snapshot.data
  }
  function saveSnapshot(scope, data) {
    snapshotLoaded = true
    snapshot = { version: 1, at: now(), scope, data }
    if (!snapshotFile) return
    const tmp = `${snapshotFile}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(snapshotFile), { recursive: true, mode: 0o700 })
      writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 })
      renameSync(tmp, snapshotFile)
    } catch {
      try { rmSync(tmp, { force: true }) } catch {}
      warn('保存最近项目快照失败')
    }
  }
  function forgetScope(scope) {
    for (const max of [PROJECT_RECENT, PROJECT_MAX]) hits.delete(`${scope}:${max}`)
    if (readSnapshot(scope)) {
      snapshot = null
      try { if (snapshotFile) rmSync(snapshotFile, { force: true }) } catch { warn('清除最近项目快照失败') }
    }
  }
  async function get({ all = false, refresh = false, expectedScope = null } = {}) {
    const scope = await getScope()
    if (activeScope !== scope) { hits.clear(); activeScope = scope }
    if (expectedScope !== null && expectedScope !== scope) {
      return { scope: null, error: '花生登录已变化，请关闭并刷新我的项目' }
    }
    const max = all ? PROJECT_MAX : PROJECT_RECENT
    const key = `${scope}:${max}`
    if (scope && !refresh) {
      const hit = hits.get(key)
      if (hit && now() - hit.at < ttlMs) return { ...hit.data, scope, source: 'memory' }
      const saved = !all && readSnapshot(scope)
      if (saved) return { ...saved, scope, source: 'snapshot', stale: true }
    }
    if (scope && inflight.has(key)) return inflight.get(key)
    const reading = (async () => {
      let timing
      try {
        const json = await runHs(['project', 'ls', '--limit', String(max)], { onTiming: (t) => { timing = t } })
        // 列表执行期间可能有人换号。旧请求的结果不进新账号，也不能回填旧快照。
        if (scope && (await getScope() !== scope || activeScope !== scope)) {
          return { scope: null, error: '花生登录已变化，请刷新项目列表', timing }
        }
        const projects = projectsView(json, { max })
        const data = { total: Number(json?.total) || projects.length, projects }
        if (scope) {
          hits.set(key, { at: now(), data })
          if (!all) {
            saveSnapshot(scope, data)
            if (refresh) hits.delete(`${scope}:${PROJECT_MAX}`)
          }
        }
        return { ...data, scope, source: 'hs', timing }
      } catch (e) {
        warn('读项目列表失败', e?.code || 'error')
        const current = scope ? await getScope() : ''
        const login = ['NO_CREDENTIAL', 'CREDENTIAL_EXPIRED', 'AUTH_REQUIRED', 'BAD_CREDENTIAL', 'NOT_LOGGED_IN'].includes(e?.code)
        if (login && scope) forgetScope(scope)
        return { scope: login || current !== scope ? null : scope, error: login ? '请先登录花生，再刷新项目列表' : '读不到项目列表', timing }
      } finally {
        if (scope) inflight.delete(key)
      }
    })()
    if (scope) inflight.set(key, reading)
    return reading
  }
  return { get }
}

const NAME_MAX = 64
const CONTENT_MAX = 4096
const len = (s) => [...s].length

/** 偏好表单校验：返回错误说明，通过返回空串（和 hs / 花生服务端的限制一致，按字符数） */
export function prefError(name, content) {
  const n = String(name ?? '').trim()
  const c = String(content ?? '').trim()
  if (!n) return '偏好要有名字'
  if (!c) return '偏好内容不能为空'
  if (len(n) > NAME_MAX) return `名字最多 ${NAME_MAX} 个字`
  if (len(c) > CONTENT_MAX) return `内容最多 ${CONTENT_MAX} 个字`
  return ''
}

export const voicesView = (json) => (Array.isArray(json?.voices) ? json.voices : [])
  .filter((v) => v && !v.offline && v.desc)
  .map((v) => ({ name: String(v.desc), style: String(v.style || ''), preview: typeof v.preview_url === 'string' ? v.preview_url : '', isDefault: v.is_default === true }))

export const prefsView = (json) => (Array.isArray(json?.preferences) ? json.preferences : [])
  .map((p) => ({ id: Number(p.id), name: String(p.name ?? ''), content: String(p.content ?? '') }))
  .filter((p) => Number.isSafeInteger(p.id) && p.id > 0)

/** 余额和会员：`hs account --json` → { balance, vip, expireDays } */
export function accountView(a) {
  if (!a || typeof a !== 'object') return null
  const m = a.membership && typeof a.membership === 'object' ? a.membership : {}
  const vip = m.is_vip === true || m.vip === true || Number(m.level) > 0 ? String(m.name || m.title || '会员') : ''
  return { balance: Number(a.balance) || 0, vip, expireDays: Number.isFinite(Number(a.next_expire_days)) ? Number(a.next_expire_days) : null }
}

/**
 * /__huasheng/home/* 路由。返回 true 表示处理了。
 * deps: { home, pay, runHs, reader, sendJson, readBody, sameOrigin(req) }
 */
export async function handleHome(req, res, sub, deps) {
  const { home, pay, runHs, reader, sendJson, readBody, sameOrigin, onPrefs = () => {} } = deps
  const write = req.method === 'POST'
  if (write && !sameOrigin(req)) { sendJson(res, 403, { error: '只能由 dsh 页面上的按钮触发' }); return true }
  if (req.method === 'GET' && sub === '/home') {
    const hsProblem = deps.hsProblem ? deps.hsProblem() : ''
    const caps = hsProblem ? null : await reader?.capabilities?.()
    // hs：插件设置区里展示用的是哪个 hs、什么版本
    sendJson(res, 200, { ...home.get(), autoPay: pay.get(), pinnedFootage: caps?.pinned_footage === true, site: deps.site || '', hsProblem, hs: deps.hsInfo ? deps.hsInfo() : null })
    return true
  }
  if (req.method === 'GET' && sub === '/home/prefs') {
    const preferences = prefsView(await runHs(['pref', 'ls']))
    onPrefs(preferences)
    sendJson(res, 200, { preferences })
    return true
  }
  if (req.method === 'GET' && sub === '/home/voices') {
    sendJson(res, 200, { voices: voicesView(await runHs(['voice', 'ls'])) })
    return true
  }
  if (req.method === 'GET' && sub === '/home/project' && deps.projectMeta) {
    // 首页卡片补状态和封面：列表接口里 flow 项目的 progress 和 cover 都不准，只能按 pid 读一次
    const params = new URL(req.url, 'http://local').searchParams
    const pid = params.get('pid') || ''
    if (!/^\d{1,18}$/.test(pid)) { sendJson(res, 400, { error: 'bad pid' }); return true }
    try {
      sendJson(res, 200, await deps.projectMeta(pid, params.get('scope') || ''))
    } catch {
      sendJson(res, 200, { pid, phase: '', flow: false, cover: '' })
    }
    return true
  }
  if (req.method === 'GET' && sub === '/home/projects' && deps.projects) {
    const start = performance.now()
    const query = new URL(req.url || '/home/projects', 'http://local').searchParams
    try {
      const all = query.get('all') === '1'
      const { timing, source, ...data } = await deps.projects.get({
        all, refresh: query.get('refresh') === '1', expectedScope: all ? query.get('scope') : null,
      })
      const metrics = [`projects;dur=${(performance.now() - start).toFixed(1)}${source ? `;desc="${source}"` : ''}`]
      if (timing) metrics.push(`hs_queue;dur=${timing.queueMs.toFixed(1)}`, `hs_run;dur=${timing.runMs.toFixed(1)}`)
      res.setHeader?.('Server-Timing', metrics.join(', '))
      sendJson(res, 200, { total: 0, projects: [], ...data })
    } catch {
      sendJson(res, 200, { total: 0, projects: [], scope: null, error: '读不到项目列表' })
    }
    return true
  }
  if (req.method === 'GET' && sub === '/home/account') {
    sendJson(res, 200, accountView(await reader.account()) || {})
    return true
  }
  if (write && sub === '/home/settings') {
    const b = await readBody(req)
    const patch = {}
    for (const k of ['enabled', 'preferenceId', 'aspect', 'voice']) if (k in b) patch[k] = b[k]
    sendJson(res, 200, home.set(patch))
    return true
  }
  // 生效的工作区（插件设置页）：读 dsh 的工作区列表和当前选择；改只认 dsh 页面上的操作
  if (req.method === 'GET' && sub === '/home/scope' && deps.scope) {
    sendJson(res, 200, deps.scope.view())
    return true
  }
  if (write && sub === '/home/scope' && deps.scope) {
    const b = await readBody(req)
    if (b.mode !== 'all' && b.mode !== 'some') { sendJson(res, 400, { error: 'mode 只能是 all 或 some' }); return true }
    if (b.mode === 'some' && !(Array.isArray(b.paths) && b.paths.every((p) => typeof p === 'string'))) { sendJson(res, 400, { error: 'paths 要是路径列表' }); return true }
    const next = deps.scope.set(b.mode === 'some' ? { mode: 'some', paths: b.paths } : { mode: 'all' })
    sendJson(res, 200, { ...deps.scope.view(), mode: next.mode, paths: next.paths })
    return true
  }
  if (write && sub === '/home/autopay') {
    const b = await readBody(req)
    const limit = Number(b.limit)
    if (typeof b.enabled !== 'boolean' || !Number.isInteger(limit) || limit < 0) { sendJson(res, 400, { error: '额度要是不小于 0 的整数' }); return true }
    sendJson(res, 200, pay.set({ enabled: b.enabled, limit, chosen: true }))
    return true
  }
  if (write && sub === '/home/pref') {
    const b = await readBody(req)
    const bad = prefError(b.name, b.content)
    if (bad) { sendJson(res, 400, { error: bad }); return true }
    const name = String(b.name).trim()
    const content = String(b.content).trim()
    const id = Number(b.id)
    const r = Number.isSafeInteger(id) && id > 0
      ? await runHs(['pref', 'edit', String(id), '--name', name, '--content', content])
      : await runHs(['pref', 'add', name, content])
    sendJson(res, 200, { id: Number(r?.id) || id || null })
    return true
  }
  if (write && sub === '/home/pref/rm') {
    const b = await readBody(req)
    const id = Number(b.id)
    if (!Number.isSafeInteger(id) || id <= 0) { sendJson(res, 400, { error: 'bad id' }); return true }
    await runHs(['pref', 'rm', String(id)])
    if (home.get().preferenceId === id) home.set({ preferenceId: null })
    sendJson(res, 200, { ok: true })
    return true
  }
  return false
}
