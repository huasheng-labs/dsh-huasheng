// Flow 工作台的服务端：给 Flow 作者看「这个 Flow 现在是什么流程」和「以前每一次跑得怎么样」。
// 数据都从 hs 读：hs flow dev 每一轮结束时把这一轮记下来（输入、耗时、花生米、工具调用和失败、打开的卡片、成片快照、
// 当时的代码提交和模型配置），这里用 hs flow runs / inspect 读出来交给面板。插件不自己记、不自己算钱。
// 流程图由 agent 读 hs flow inspect 画出来、用 hs flow inspect --save-graph 存下（见 skills/huasheng-flow-chart）。
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 工作台要的 hs 命令；hs 太旧（没有这些命令）时面板提示升级 */
export const WORKBENCH_COMMANDS = ['flow runs', 'flow inspect']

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
 * 路由：/workbench/flows、/runs、/run、/compare、/inspect（带流程图）、/check（提交前检查）。全部只读；画流程图交给 agent。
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
    if (name === 'compare') {
      const a = url.searchParams.get('a') || '', b = url.searchParams.get('b') || ''
      if (!turnOk(a) || !turnOk(b)) return sendJson(res, 400, { error: 'bad id' })
      const [ja, jb] = await Promise.all([a, b].map((id) => runHs(['flow', 'runs', id, '--dir', dir], { timeoutMs: 30_000 })))
      const brief = (j) => ({ turn: j.turn, session: j.session, source_hash: j.source?.hash })
      return sendJson(res, 200, { a: brief(ja), b: brief(jb), diff: configDiff(ja, jb) })
    }
    if (name === 'check') {
      // 提交前检查：本机打一次包（不上传）看机审会不会拒，再对照运行记录看这份代码跑过没有、用户会不会看到失败
      const [inspect, runs] = await Promise.all([
        runHs(['flow', 'inspect', '--dir', dir], { timeoutMs: 30_000 }),
        runHs(['flow', 'runs', '--dir', dir], { timeoutMs: 30_000 }),
      ])
      const tmp = mkdtempSync(join(tmpdir(), 'hs-check-'))
      let pack, packError
      try { pack = await runHs(['flow', 'pack', '--dir', dir, '--out', join(tmp, 'check.zip')], { timeoutMs: 300_000 }) }
      catch (e) { packError = { message: errText(e), code: e?.code } }
      finally { rmSync(tmp, { recursive: true, force: true }) }
      return sendJson(res, 200, preflight({ inspect, runs, pack, packError }))
    }
    if (name === 'run') {
      const id = url.searchParams.get('id') || ''
      if (!turnOk(id)) return sendJson(res, 400, { error: 'bad id' })
      const j = await runHs(['flow', 'runs', id, '--dir', dir], { timeoutMs: 30_000 })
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

/**
 * 提交前检查的结论：每项 { id, label, level: ok|warn|fail|todo, detail, items? }。
 * fail 是机审一定会拒的；warn 是能发但多半有问题的；todo 是要作者自己去看一眼的（工具判断不了）。
 */
export function preflight({ inspect, runs, pack, packError }) {
  const out = []
  // 1. 打包：机审拒的就是这里报 error 的
  if (packError) {
    const busy = packError.code === 'FLOW_BUSY'
    out.push({ id: 'pack', label: '打包', level: busy ? 'warn' : 'fail', detail: busy ? '有 hs flow dev 正在用这个目录，先停掉 dev 再检查。' : packError.message })
  } else {
    const fs = Array.isArray(pack?.findings) ? pack.findings : []
    const errs = fs.filter((f) => f.level === 'error'), warns = fs.filter((f) => f.level !== 'error')
    out.push({ id: 'pack', label: '打包', level: errs.length ? 'fail' : warns.length ? 'warn' : 'ok',
      detail: errs.length ? `${errs.length} 个错误，机审会拒` : warns.length ? `能打包，有 ${warns.length} 条提醒` : `能打包，${Array.isArray(pack?.files) ? pack.files.length : 0} 个文件`,
      items: fs.map((f) => `${f.level === 'error' ? '错误' : '提醒'}：${f.message}`) })
  }
  // 2. 代码：发布的是目录里现在的文件，未提交的改动也会一起发出去
  const src = inspect?.source || {}
  if (src.commit) out.push({ id: 'code', label: '代码', level: src.dirty ? 'warn' : 'ok', detail: src.dirty ? `有未提交的改动（基于 ${src.commit.slice(0, 10)}${src.branch ? `，分支 ${src.branch}` : ''}）：发出去的会和提交记录对不上` : `${src.commit.slice(0, 10)}${src.branch ? `，分支 ${src.branch}` : ''}，没有未提交的改动` })
  else out.push({ id: 'code', label: '代码', level: 'warn', detail: '这个目录不在 git 里：发出去的版本以后对不上是哪份代码' })
  // 3. 这份代码跑过没有：按代码指纹找运行记录
  const hash = src.hash
  const turns = (runs?.projects || []).flatMap((p) => p.turns || [])
  const mine = hash ? turns.filter((t) => t.source_hash === hash) : []
  const made = mine.filter((t) => Number(t.snapshot?.duration) > 0)
  if (!mine.length) out.push({ id: 'ran', label: '用这份代码跑过', level: 'warn', detail: turns.length ? '运行记录里没有用现在这份代码跑的轮次：改完以后还没在 hs flow dev 里试过' : '还没有运行记录：先用 hs flow dev 跑一期' })
  else out.push({ id: 'ran', label: '用这份代码跑过', level: made.length ? 'ok' : 'warn', detail: made.length ? `${mine.length} 轮，其中 ${made.length} 轮出了片（最长 ${Math.max(...made.map((t) => t.snapshot.duration)).toFixed(0)} 秒）` : `${mine.length} 轮，都没出片：至少完整做完一期再发` })
  // 4. 用户会看到的失败：工具报错在对话里显示成红色
  const errs = mine.flatMap((t) => (t.tools?.error_messages || []).map((e) => ({ ...e, turn: t.turn_id })))
  if (mine.length) out.push({ id: 'errors', label: '用户会看到的失败', level: errs.length ? 'warn' : 'ok',
    detail: errs.length ? `这份代码跑的 ${mine.length} 轮里有 ${errs.length} 次工具失败，用户会在对话里看到红色的失败` : '这份代码跑的轮次里没有工具失败',
    items: errs.slice(0, 8).map((e) => `${String(e.tool || '').replace(/^mcp__plugin_[^_]+(?:_[^_]+)*?_([a-z0-9-]+)__/, '$1/')}：${String(e.message || '').slice(0, 160)}`) })
  // 5. 花费：给定价和详情页上写的数字做参考
  const spent = made.map((t) => Number(t.points?.spent)).filter(Number.isFinite)
  if (spent.length) out.push({ id: 'cost', label: '一期花多少', level: 'ok', detail: `出片的轮次平均 ${Math.round(spent.reduce((a, b) => a + b, 0) / spent.length)} 花生米（${spent.length} 轮，按余额差算）` })
  // 6. 工具判断不了的：作者自己看一眼
  for (const [id, label] of [
    ['display', '展示信息：名称、简介、封面、示例视频、画幅都填好，改展示信息时整套一起交'],
    ['description', '详情页（DESCRIPTION.md）写的能做什么、花多少、做不了什么，和现在的代码一致'],
    ['tryout', '发布后先用自己的账号在网站上新建一个项目，从头到尾做一期'],
  ]) out.push({ id, label, level: 'todo', detail: '' })
  const worst = out.some((x) => x.level === 'fail') ? 'fail' : out.some((x) => x.level === 'warn') ? 'warn' : 'ok'
  return { level: worst, checks: out, source: { hash, commit: src.commit || null } }
}
