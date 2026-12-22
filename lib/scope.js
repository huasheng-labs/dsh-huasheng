// 生效的工作区：用户在插件设置页里选「所有工作区」或「只在选中的工作区」。
// 不生效的会话里：系统提示不加花生那段、hs 工具和插件自己的工具对 agent 隐藏、创作 skill 不列出、面板和状态条不显示。
// 会话属于哪个工作区：先看 dsh 工作区登记的会话列表，再按会话建立时的目录（header.cwd）落在哪个工作区里面判断。
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, sep } from 'node:path'

export const MODES = ['all', 'some']
const MAX_PATHS = 200
const PATH_MAX = 4096

/** workspaces.json → { mode, paths }；读不到或坏了按「所有工作区」 */
export function normalizeScope(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const paths = Array.isArray(r.paths)
    ? [...new Set(r.paths.filter((p) => typeof p === 'string' && p.length <= PATH_MAX && isAbsolute(p)))].slice(0, MAX_PATHS)
    : []
  return { mode: MODES.includes(r.mode) ? r.mode : 'all', paths }
}

/** dir 是不是 root 本身或在它里面 */
export function within(dir, root) {
  if (!dir || !root) return false
  if (dir === root) return true
  const base = root.endsWith(sep) ? root : root + sep
  return dir.startsWith(base)
}

/**
 * 设置的读写和判定。
 * workspaces()：dsh 的工作区列表（[{ id, path, title, sessionIds }]），拿不到时返回 []。
 * 改了设置调 onChange（重新隐藏 / 放出工具、刷新 skill 列表）。
 */
export function createScope(file, { workspaces = () => [], warn = (...a) => console.warn('[dsh-huasheng]', ...a) } = {}) {
  const listeners = new Set()
  let cached = null
  let seen = ''
  // 多个 dsh 进程共用这个文件：文件改过（mtime 或大小变了）就重读，别的进程保存的设置下一步就生效
  const stamp = () => { try { const st = statSync(file); return `${st.mtimeMs}:${st.size}` } catch { return 'none' } }
  function get() {
    const now = stamp()
    if (cached && now === seen) return cached
    seen = now
    let raw = null
    try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch { /* 没有或坏了：所有工作区 */ }
    const prev = cached
    cached = normalizeScope(raw)
    // 别的进程改了设置：这边也通知一遍（重新隐藏 / 放出工具、刷新 skill 列表），放到当前调用之后做
    if (prev && JSON.stringify(prev) !== JSON.stringify(cached)) {
      const next = cached
      queueMicrotask(() => { for (const f of listeners) { try { f(next) } catch (e) { warn('生效工作区变更通知失败', e?.message) } } })
    }
    return cached
  }
  function set(patch) {
    const next = normalizeScope({ ...get(), ...patch })
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
      renameSync(tmp, file)
    } catch (e) { warn('保存生效工作区失败', e?.message); throw e }
    cached = next
    seen = stamp()
    for (const f of listeners) { try { f(next) } catch (e) { warn('生效工作区变更通知失败', e?.message) } }
    return next
  }

  // realpath 缓存：判定在每个模型步骤都会跑
  const real = new Map()
  function canon(p) {
    if (typeof p !== 'string' || !p) return ''
    let v = real.get(p)
    if (v !== undefined) return v
    try { v = realpathSync(p) } catch { v = p }
    if (real.size > 500) real.clear()
    real.set(p, v)
    return v
  }

  /** 目录是否生效 */
  function dirAllowed(dir) {
    const s = get()
    if (s.mode === 'all') return true
    const d = canon(dir)
    if (!d) return false
    return s.paths.some((p) => within(d, canon(p)))
  }

  /** 会话所在的目录：dsh 工作区登记的优先，其次是会话建立时的目录 */
  function sessionDir(session) {
    if (!session) return ''
    const id = session.id
    let list = []
    try { list = workspaces() || [] } catch { list = [] }
    if (id) for (const w of list) if (Array.isArray(w.sessionIds) && w.sessionIds.includes(id)) return w.path
    return session.header?.cwd || session.meta?.cwd || ''
  }

  /** agent 所在会话是否生效；没有 agent（全局视图）算生效 */
  function agentAllowed(agent) {
    if (get().mode === 'all') return true
    if (!agent) return true
    return dirAllowed(sessionDir(agent.session))
  }

  /**
   * 面板用：会话 id 是否生效。session(sid) 给出活着的 agent 的会话；会话不在内存里时按 dsh 工作区登记查，
   * 两处都查不到时算生效（面板只是显示，工具和提示另有判定）
   */
  function sidAllowed(sid, session = () => undefined) {
    if (get().mode === 'all' || !sid) return true
    const live = session(sid)
    if (live) return dirAllowed(sessionDir(live))
    let list = []
    try { list = workspaces() || [] } catch { list = [] }
    const w = list.find((x) => Array.isArray(x.sessionIds) && x.sessionIds.includes(sid))
    return w ? dirAllowed(w.path) : true
  }

  return {
    get,
    set,
    dirAllowed,
    agentAllowed,
    sidAllowed,
    onChange(f) { listeners.add(f); return () => listeners.delete(f) },
    /** 设置页用：dsh 的工作区列表和每个是否选中 */
    view() {
      const s = get()
      let list = []
      try { list = workspaces() || [] } catch { list = [] }
      const known = new Set(list.map((w) => canon(w.path)))
      return {
        mode: s.mode,
        paths: s.paths,
        workspaces: list.map((w) => ({ path: w.path, title: w.title || w.path })),
        // 选过、但 dsh 里已经没有的工作区：设置页列出来让用户能去掉
        missing: s.paths.filter((p) => !known.has(canon(p))),
      }
    },
  }
}

/** 名字是不是要按工作区隐藏的工具：任何 MCP 服务名下的 hs_*、旧版 huasheng_*，和插件自己的工具 */
export function scopedToolName(name, own = []) {
  if (typeof name !== 'string') return false
  if (own.includes(name)) return true
  return /^mcp__.+?__(hs_|huasheng_)/.test(name)
}

/**
 * 对不生效会话的 agent 隐藏花生工具（agent.ctx.tools.restrict）。
 * hs 的 MCP 工具是异步挂上的、可能重连重挂：工具列表一变就重新核一遍；restrict 自己也会触发 tools/change，
 * 按「要隐藏的名字」比较，没变就不动，不会来回触发。
 */
export function createToolMask({ scope, names, agents, warn = (...a) => console.warn('[dsh-huasheng]', ...a) }) {
  const state = new Map() // agent → { key, dispose }
  let queued = false
  // 插件卸下后不再加隐藏：撤隐藏时 dsh 会同步发 tools/change，那时排上的这次同步不能再把隐藏加回去
  let disposed = false
  function sync(agent) {
    if (disposed || !agent || !agent.ctx) return
    const want = scope.agentAllowed(agent) ? [] : names()
    const key = want.join('\n')
    const cur = state.get(agent)
    if (cur && cur.key === key) return
    if (cur && cur.dispose) { try { cur.dispose() } catch { /* agent 已经释放 */ } }
    let dispose = null
    if (want.length) {
      try { dispose = agent.ctx.tools.restrict({ deny: want }) } catch (e) {
        // 隐藏不了时最终守卫照样拒绝调用
        warn('按工作区隐藏花生工具失败', e?.message)
        state.set(agent, { key: '', dispose: null })
        return
      }
    }
    state.set(agent, { key, dispose })
  }
  function syncAll() {
    let list = []
    try { list = agents() || [] } catch { list = [] }
    for (const a of list) sync(a)
  }
  /** 合并成一次、放到当前调用栈之后跑（restrict 会同步触发 tools/change） */
  function later() {
    if (disposed || queued) return
    queued = true
    queueMicrotask(() => { queued = false; syncAll() })
  }
  return {
    sync,
    syncAll,
    later,
    forget(agent) { state.delete(agent) },
    /** 插件卸下、重载时撤掉加过的隐藏（限制挂在 agent 上，不撤会一直留着） */
    disposeAll() { disposed = true; for (const s of state.values()) { try { s.dispose && s.dispose() } catch { /* agent 已经释放 */ } } state.clear() },
    /** 测试用 */
    hidden(agent) { const s = state.get(agent); return s && s.key ? s.key.split('\n') : [] },
  }
}

/** 最终守卫：不生效会话里调到花生工具时的拒绝说明 */
export const OUT_OF_SCOPE_REASON = '花生在这个工作区没有启用（用户在 dsh 插件设置里只给部分工作区开了花生）。不要再调花生工具，告诉用户：要在这里用花生，请到左侧栏「插件」→ @huasheng-labs/dsh-huasheng 的设置里把这个工作区加上。'

/**
 * 不生效的会话里，从拼好的系统提示里去掉 hs MCP 服务自带的说明（dsh 的 mcp-client 按 `mcp:<服务名>` 挂的段），
 * 并把它从「MCP resource servers」那一句的服务名单里去掉（只剩 hs 时整段去掉）。
 */
export function stripServer(assembly, server) {
  if (!assembly || !Array.isArray(assembly.sections)) return assembly
  const sections = []
  for (const sec of assembly.sections) {
    if (!sec || sec.name === `mcp:${server}`) continue
    if (sec.name === 'mcp-resource-servers' && typeof sec.text === 'string') {
      const m = sec.text.match(/(\[[^\]]*\])\.?\s*$/)
      let names = null
      try { names = m ? JSON.parse(m[1]) : null } catch { names = null }
      if (Array.isArray(names) && names.includes(server)) {
        const rest = names.filter((x) => x !== server)
        if (!rest.length) continue
        sections.push({ ...sec, text: sec.text.slice(0, m.index) + JSON.stringify(rest) + '.' })
        continue
      }
    }
    sections.push(sec)
  }
  return { ...assembly, sections }
}

/** dsh 的 MCP 资源工具读的是不是这个服务 */
export const RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
export function readsServer(exec, server) {
  if (!exec || !RESOURCE_TOOLS.has(exec.name)) return false
  const a = exec.arguments
  return Boolean(a && typeof a === 'object' && a.server === server)
}
