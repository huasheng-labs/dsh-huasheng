// Flow 工作台：服务端路由（全经 hs、只读）、快照媒体登记、两轮的配置对比、面板取帧
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { configDiff, costLine, dirOk, handleWorkbench, mediaKey, oldHs, preflight, snapshotUrls, turnOk } from '../lib/workbench.js'

const DIR = '/work/demo-flow'
const snapshot = {
  revision: 3,
  timeline: {
    composition: { size: [1080, 1920], duration: 6 },
    timelines: [
      { name: 'media', nodes: [{ type: 'placeholder', duration: 2 }, { type: 'video', src: 'https://i0.hdslb.com/a.mp4', duration: 4, size: [984, 680], position: [540, 740] }] },
      { name: 'main', nodes: [{ type: 'video', src: 'https://i0.hdslb.com/h1.webm', duration: 2 }, { type: 'video', src: 'https://i0.hdslb.com/h2.webm', duration: 4 }] },
      { name: 'voice', nodes: [{ type: 'audio', src: 'https://i0.hdslb.com/v.mp3', duration: 6 }] },
    ],
  },
}

function fakeRes() {
  const r = { status: 0, body: null }
  return { r, send: (_res, status, body) => { r.status = status; r.body = body } }
}

function route(path, runHs) {
  const { r, send } = fakeRes()
  const puts = []
  const ctx = {
    runHs, sendJson: send, errText: (e) => `err: ${e.message}`,
    mediaAllow: { put: (pid, group, urls) => puts.push({ pid, group, urls }) },
    mediaPath: (pid, u) => `/__huasheng/media?pid=${pid}&k=${u.length}`,
  }
  return handleWorkbench({ method: 'GET', url: `/__huasheng${path}` }, {}, path.split('?')[0], ctx).then((done) => ({ done, ...r, puts }))
}

test('只收绝对路径和合法的轮次号', () => {
  assert.equal(dirOk('/a/b'), true)
  assert.equal(dirOk('C:\\a'), true)
  assert.equal(dirOk('rel/x'), false)
  assert.equal(dirOk('/a\nb'), false)
  assert.equal(turnOk('turn_abc1'), true)
  assert.equal(turnOk('../x'), false)
})

test('媒体分组键是媒体代理认的数字串，同一轮总是同一个', () => {
  const k = mediaKey('turn_abc1')
  assert.match(k, /^\d{16}$/)
  assert.equal(k, mediaKey('turn_abc1'))
  assert.notEqual(k, mediaKey('turn_abc2'))
})

test('快照里的地址都登记，相对路径不登记', () => {
  const urls = snapshotUrls({ timeline: { timelines: [{ nodes: [{ src: 'https://x/a.mp4' }, { src: 'clips/1.html' }, { src: 'https://x/a.mp4' }] }] } })
  assert.deepEqual(urls, ['https://x/a.mp4'])
})

test('列表、详情都经 hs 读；详情把快照的地址登记给代理', async () => {
  const calls = []
  const runHs = async (args) => {
    calls.push(args.join(' '))
    if (args[1] === 'runs' && args[2] !== '--all') return { turn: { turn_id: args[2] }, snapshot }
    return { flows: [{ directory: DIR, turns: 2 }] }
  }
  const list = await route('/workbench/flows', runHs)
  assert.deepEqual(list.body, { flows: [{ directory: DIR, turns: 2 }] })
  const detail = await route(`/workbench/run?dir=${encodeURIComponent(DIR)}&id=turn_abc1`, runHs)
  assert.deepEqual(calls, ['flow runs --all', `flow runs turn_abc1 --dir ${DIR}`])
  assert.equal(detail.puts[0].pid, mediaKey('turn_abc1'))
  assert.equal(detail.puts[0].urls.length, 4)
  assert.equal(Object.keys(detail.body.media).length, 4)
})

test('相对路径、坏轮次号直接拒，不调 hs', async () => {
  let called = false
  const runHs = async () => { called = true; return {} }
  assert.equal((await route('/workbench/runs?dir=rel', runHs)).status, 400)
  assert.equal((await route(`/workbench/run?dir=${DIR}&id=../x`, runHs)).status, 400)
  assert.equal(called, false)
})

test('hs 太旧：说要升级，不报一串英文', async () => {
  const res = await route('/workbench/flows', async () => { throw new Error('No such command: hs flow runs.') })
  assert.equal(res.body.oldHs, true)
  assert.match(res.body.error, /升级 hs/)
  assert.equal(oldHs(new Error('timeout')), false)
})

test('不是工作台的路由不接', async () => {
  assert.equal((await route('/home', async () => ({}))).done, false)
})

test('两轮的配置差：代码、未提交改动、模型、提示词文件（源码不比）', () => {
  const a = { session: { source: { commit: 'aaaaaaaaaaaa', dirty: false }, model: { name: 'm', thinking: { type: 'disabled' } } }, source: { files: { 'agents/main.md': 'one', 'src/x.ts': '' } } }
  const b = { session: { source: { commit: 'bbbbbbbbbbbb', dirty: true }, model: { name: 'm', thinking: { type: 'adaptive' } } }, source: { files: { 'agents/main.md': 'two!', 'src/x.ts': '' } } }
  const d = configDiff(a, b)
  assert.deepEqual(d.map((x) => x.what), ['代码提交', '未提交的改动', '模型', 'agents/main.md'])
  assert.deepEqual(configDiff(a, a), [])
})

test('开销一行字：读不到余额时照实说', () => {
  assert.equal(costLine({ duration_ms: 12400, points: { spent: 3 } }), '12 秒 · 3 花生米')
  assert.equal(costLine({ duration_ms: 1000, points: {} }), '1 秒 · 花生米没读到')
})

function loadClient() {
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  let exp
  const React = { createElement: (type, props, ...children) => ({ type, props: props || {}, children }), useEffect() {}, useRef: () => ({}), useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useCallback: (f) => f }
  const window = { __ModuleLoader__: { load: ({ factory }) => { exp = factory((m) => (m === 'react' ? React : {})) } } }
  const el = () => ({ classList: { contains: () => false, toggle() {} }, hasAttribute: () => false, appendChild() {}, dataset: {} })
  const document = { body: el(), documentElement: el(), head: el(), querySelector: () => null, createElement: el, addEventListener() {} }
  new Function('window', 'document', 'localStorage', 'MutationObserver', 'getComputedStyle', src)(window, document, undefined, undefined, () => ({ backgroundColor: '' }))
  return exp
}

test('面板取帧：按最上面一条有画面的轨分段，各轨在那个时间点的画面叠起来', () => {
  const { internals: { snapshotFrames } } = loadClient()
  const media = Object.fromEntries(snapshotUrls(snapshot).map((u) => [u, `/p/${u.split('/').pop()}`]))
  const { frames, size } = snapshotFrames(snapshot, media)
  assert.deepEqual(size, [1080, 1920])
  assert.equal(frames.length, 2)
  // 第一段：下面的素材轨是占位，只有 html 一层
  assert.deepEqual(frames[0].layers.map((l) => l.src), ['/p/h1.webm'])
  // 第二段：素材视频在下，html 在上；素材按它的位置和大小放
  assert.deepEqual(frames[1].layers.map((l) => l.src), ['/p/a.mp4', '/p/h2.webm'])
  const m = frames[1].layers[0]
  assert.ok(Math.abs(m.x - 48 / 1080) < 1e-9 && Math.abs(m.y - 400 / 1920) < 1e-9)
  assert.ok(m.off > 0 && m.off < 4)
  // 没登记的地址不画
  assert.equal(snapshotFrames(snapshot, {}).frames.length, 0)
})

test('提交前检查：机审会拒的算不通过，没用这份代码跑过、有工具失败的提醒', () => {
  const inspect = { source: { hash: 'h1', commit: 'abcdef1234567', branch: 'main', dirty: false } }
  const turn = (o) => ({ turn_id: 't' + Math.random(), source_hash: 'h1', status: 'completed', points: { spent: 200 }, snapshot: { duration: 70 }, tools: { errors: 0, error_messages: [] }, ...o })
  const runs = (turns) => ({ projects: [{ key: 'p', turns }] })
  const lv = (r, id) => r.checks.find((c) => c.id === id)?.level

  const okr = preflight({ inspect, runs: runs([turn()]), pack: { files: ['a'], findings: [] } })
  assert.equal(okr.level, 'ok')
  assert.equal(lv(okr, 'cost'), 'ok')
  assert.ok(okr.checks.some((c) => c.level === 'todo'))

  const bad = preflight({ inspect, runs: runs([]), pack: { findings: [{ level: 'error', message: 'sandbox_invalid' }] } })
  assert.equal(bad.level, 'fail')
  assert.equal(lv(bad, 'pack'), 'fail')
  assert.equal(lv(bad, 'ran'), 'warn')

  const old = preflight({ inspect, runs: runs([turn({ source_hash: 'h0' })]), pack: { findings: [] } })
  assert.equal(lv(old, 'ran'), 'warn')
  assert.equal(old.checks.find((c) => c.id === 'errors'), undefined)

  const red = preflight({ inspect: { source: { ...inspect.source, dirty: true } }, runs: runs([turn({ tools: { errors: 1, error_messages: [{ tool: 'mcp__plugin_x_flow__save_news', message: 'boom' }] } })]), pack: { findings: [] } })
  assert.equal(lv(red, 'errors'), 'warn')
  assert.equal(lv(red, 'code'), 'warn')
  assert.match(red.checks.find((c) => c.id === 'errors').items[0], /flow\/save_news：boom/)

  const busy = preflight({ inspect, runs: runs([turn()]), packError: { code: 'FLOW_BUSY', message: 'held' } })
  assert.equal(lv(busy, 'pack'), 'warn')
})
