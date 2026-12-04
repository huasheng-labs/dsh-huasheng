// Flow 工作台的服务端：给 Flow 作者看「这个 Flow 现在是什么流程」和「以前每一次跑得怎么样」。
// 数据都从 hs 读：hs flow dev 每一轮结束时把这一轮记下来（输入、耗时、花生米、工具调用和失败、打开的卡片、成片快照、
// 当时的代码提交和模型配置），这里用 hs flow runs / run / inspect / graph 读出来交给面板。插件不自己记、不自己算钱。
// 流程图由 agent 读 hs flow inspect 画出来、用 hs flow graph --save 存下（见 skills/huasheng-flow-chart）。
import { createHash } from 'node:crypto'

/** 工作台要的 hs 命令；hs 太旧（没有这些命令）时面板提示升级 */
export const WORKBENCH_COMMANDS = ['flow runs', 'flow run', 'flow inspect', 'flow graph']

/** hs 报「没有这个命令」：说成要新版 hs */
export function oldHs(e) {
  const m = String(e?.message || e || '')
  return /No such command|Unknown command|not a command|未知命令/i.test(m)
}

/** 工作台里的媒体按「轮次」分组登记：用一个由轮次号算出的数字当分组键（媒体代理只认数字键） */
export function mediaKey(turnId) {
  return '9' + BigInt('0x' + createHash('sha256').update(String(turnId)).digest('hex').slice(0, 12)).toString().padStart(15, '0').slice(0, 15)
}

/** 快照里所有画面和声音的地址（交给媒体代理放行） */
export function snapshotUrls(snapshot) {
  const out = []
  const visit = (v) => {
    if (!v || typeof v !== 'object') return
    if (Array.isArray(v)) { v.forEach(visit); return }
    for (const [k, x] of Object.entries(v)) {
      if (k === 'src' && typeof x === 'string' && /^https?:\/\//.test(x)) out.push(x)
      else visit(x)
    }
  }
  visit(snapshot?.timeline ?? snapshot)
  return [...new Set(out)]
}

const DIR_MAX = 4096

/** 只收本机绝对路径（hs 自己再核对是不是 Flow 目录） */
export function dirOk(dir) {
  return typeof dir === 'string' && dir.length > 1 && dir.length <= DIR_MAX && (dir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(dir)) && !/[\0\r\n]/.test(dir)
}

/** 轮次号：和 hs 的格式一样 */
export const turnOk = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{4,80}$/.test(id)

/**
 * 路由：/workbench/flows、/runs、/run、/inspect、/graph。全部只读；画流程图交给 agent。
 * ctx：{ runHs, sendJson, mediaAllow, mediaPath, errText }
 */
export async function handleWorkbench(req, res, sub, ctx) {
  const { runHs, sendJson, mediaAllow, mediaPath, errText } = ctx
  if (req.method !== 'GET' || !sub.startsWith('/workbench/')) return false
  const url = new URL(req.url, 'http://local')
  const dir = url.searchParams.get('dir') || ''
  const fail = (e) => {
    if (oldHs(e)) return sendJson(res, 200, { error: '现在用的 hs 还没有工作台要的命令，请升级 hs 后重启 dsh。', oldHs: true })
    return sendJson(res, 200, { error: errText(e) })
  }
  const name = sub.slice('/workbench/'.length)
  try {
    if (name === 'flows') {
      const j = await runHs(['flow', 'runs', '--all'], { timeoutMs: 30_000 })
      return sendJson(res, 200, { flows: Array.isArray(j?.flows) ? j.flows : [] })
    }
    if (!dirOk(dir)) return sendJson(res, 400, { error: '要给 Flow 目录的绝对路径' })
    if (name === 'runs') return sendJson(res, 200, await runHs(['flow', 'runs', '--dir', dir], { timeoutMs: 30_000 }))
    if (name === 'inspect') return sendJson(res, 200, await runHs(['flow', 'inspect', '--dir', dir], { timeoutMs: 30_000 }))
    if (name === 'graph') return sendJson(res, 200, await runHs(['flow', 'graph', '--dir', dir], { timeoutMs: 30_000 }))
    if (name === 'compare') {
      const a = url.searchParams.get('a') || '', b = url.searchParams.get('b') || ''
      if (!turnOk(a) || !turnOk(b)) return sendJson(res, 400, { error: 'bad id' })
      const [ja, jb] = await Promise.all([a, b].map((id) => runHs(['flow', 'run', id, '--dir', dir], { timeoutMs: 30_000 })))
      const brief = (j) => ({ turn: j.turn, session: j.session, source_hash: j.source?.hash })
      return sendJson(res, 200, { a: brief(ja), b: brief(jb), diff: configDiff(ja, jb) })
    }
    if (name === 'run') {
      const id = url.searchParams.get('id') || ''
      if (!turnOk(id)) return sendJson(res, 400, { error: 'bad id' })
      const j = await runHs(['flow', 'run', id, '--dir', dir], { timeoutMs: 30_000 })
      // 快照里的画面经本机代理给面板放：按这一轮登记一组，地址换成代理地址
      const key = mediaKey(id)
      const urls = snapshotUrls(j?.snapshot)
      mediaAllow.put(key, 'workbench', urls)
      const local = {}
      for (const u of urls) { const p = mediaPath(key, u); if (p) local[u] = p }
      return sendJson(res, 200, { ...j, media: local })
    }
  } catch (e) { return fail(e) }
  return false
}

// ---------------------------------------------------------------- 给面板的纯逻辑（也给测试用）

/** 一轮的开销一行字 */
export function costLine(turn) {
  const p = turn?.points || {}
  const s = Number.isFinite(turn?.duration_ms) ? `${Math.round(turn.duration_ms / 1000)} 秒` : ''
  const pts = Number.isFinite(p.spent) ? `${p.spent} 花生米` : '花生米没读到'
  return [s, pts].filter(Boolean).join(' · ')
}

/** 两轮的配置差在哪：代码、未提交改动、模型、提示词文件 */
export function configDiff(a, b) {
  const out = []
  const sa = a?.session?.source || {}, sb = b?.session?.source || {}
  if (sa.commit !== sb.commit) out.push({ what: '代码提交', a: (sa.commit || '—').slice(0, 10), b: (sb.commit || '—').slice(0, 10) })
  if (Boolean(sa.dirty) !== Boolean(sb.dirty)) out.push({ what: '未提交的改动', a: sa.dirty ? '有' : '没有', b: sb.dirty ? '有' : '没有' })
  const ma = JSON.stringify(a?.session?.model ?? null), mb = JSON.stringify(b?.session?.model ?? null)
  if (ma !== mb) out.push({ what: '模型', a: ma, b: mb })
  const fa = a?.source?.files || {}, fb = b?.source?.files || {}
  for (const f of [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort()) {
    if (f.startsWith('src/')) continue
    if (fa[f] !== fb[f]) out.push({ what: f, a: f in fa ? `${fa[f].length} 字` : '没有', b: f in fb ? `${fb[f].length} 字` : '没有', file: true })
  }
  return out
}
