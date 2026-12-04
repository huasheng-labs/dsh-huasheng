import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIRM_REPLY, clipLabel, frameIndex, HsError, staleIndex, statusView } from '../lib/hs.js'
import { cacheKey, createMediaCache, isMediaType } from '../lib/media-cache.js'
import { useTempDirs } from './temp-env.js'

const dirs = await useTempDirs()
const {
  apply, attachmentName, confirmCheck, confirmOutcome, createExporter, createHooks, createMediaAllow, createReader, createStateStore, ESTIMATE_REUSE_MS, isBrowserSameOrigin, isDesktopProxied, isPanelRequest, panelEnv, resolveConfig,
  settledNote, shownPid, withNote,
} = await import('../lib/index.js')

const A = '111111111'
const B = '222222222'

// ---------- 状态文件（第 17 项） ----------

test('状态文件：两个进程各写各的键互不覆盖；坏文件先备份再从空开始', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hs-state-'))
  try {
    const file = join(dir, 'sessions.json')
    const p1 = createStateStore(file)
    const p2 = createStateStore(file)
    p1.set('sessions', 's1', { pid: A, resultKey: '', pids: [A] })
    p2.set('sessions', 's2', { pid: B, resultKey: '', pids: [B] })
    const disk = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(Object.keys(disk.sessions).sort(), ['s1', 's2'])
    assert.equal(p2.sessions.get('s1').pid, A, '写之前读回了别的进程的记录')
    assert.ok(!(await readdir(dir)).some((n) => n.endsWith('.tmp')), '临时文件改名后不留')

    await writeFile(file, '{坏的')
    const warns = []
    const p3 = createStateStore(file, { warn: (m) => warns.push(m) })
    assert.equal(p3.sessions.size, 0)
    assert.ok((await readdir(dir)).some((n) => n.startsWith('sessions.json.bad-')), '坏文件备份了')
    assert.match(warns[0], /读不了/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('状态文件：旧格式 { sid: pid } 和没有 pids 的记录照样读', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hs-state-'))
  try {
    const file = join(dir, 'sessions.json')
    await writeFile(file, JSON.stringify({ s1: A }))
    assert.deepEqual(createStateStore(file).sessions.get('s1'), { pid: A, resultKey: '', pids: [A] })
    await writeFile(file, JSON.stringify({ sessions: { s1: { pid: B, resultKey: 'k' } } }))
    assert.deepEqual(createStateStore(file).sessions.get('s1'), { pid: B, resultKey: 'k', pids: [B] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------- 会话多个项目（第 7 项） ----------

test('面板显示哪个项目：用户选的 > 等人确认的 > 最近操作的', () => {
  const entry = { pid: B, resultKey: '', pids: [B, A] }
  assert.equal(shownPid(entry, '', new Map()), B)
  assert.equal(shownPid(entry, '', new Map([[A, { at: 1 }]])), A, 'agent 去查了别的项目，待确认的那个仍在面板上')
  assert.equal(shownPid(entry, B, new Map([[A, { at: 1 }]])), B, '用户自己切过去')
  assert.equal(shownPid(entry, '333333333', new Map()), B, '不在这个会话里的项目不认')
  assert.equal(shownPid(null, A, new Map()), '')
})

// ---------- 别处确认后（第 8 项） ----------

test('等人确认的项目在别处确认了：读到状态时清掉，并给当时被拦下的会话留说明，附在下一次 hs 工具结果后', () => {
  const hooks = createHooks(null)
  hooks.askHuman('sess-a', A, 'h1', 600, 'over')
  hooks.settle(A, 'awaiting_confirm')
  assert.ok(hooks.pendingHuman.has(A), '还在等确认就不动')
  hooks.settle(A, 'producing')
  assert.ok(!hooks.pendingHuman.has(A))
  const notes = hooks.takeNotes('sess-a')
  assert.equal(notes.length, 1); assert.match(notes[0], /已经在别处确认.*hs_read wait/)
  assert.deepEqual(hooks.takeNotes('sess-a'), [], '只给一次')
  assert.match(settledNote(A, 'planning'), /不在等确认（现在：规划中）/)

  // 面板上确认的：面板自己通知 agent，不留说明
  hooks.askHuman('sess-a', B, 'h2', 600)
  hooks.confirmedHere(B)
  hooks.settle(B, 'producing')
  assert.deepEqual(hooks.takeNotes('sess-a'), [])

  // agent 自己读到项目开工了：记录作废，不另留说明
  hooks.askHuman('sess-a', A, 'h1', 600)
  hooks.observe({ name: 'mcp__hs__hs_read', arguments: { command: 'project show', pid: Number(A) }, agent: { session: { id: 'sess-a' } } },
    { isError: false, value: { structuredContent: { pid: A, state: 'PRODUCING' } } })
  assert.ok(!hooks.pendingHuman.has(A))
})

test('withNote：accept 加在内容后，block 加在反馈后，换了结构化值的留到下次', () => {
  const result = { content: [{ type: 'text', text: 'ok' }] }
  assert.deepEqual(withNote({ kind: 'accept' }, result, 'n').content, [{ type: 'text', text: 'ok' }, { type: 'text', text: 'n' }])
  assert.deepEqual(withNote({ kind: 'accept', content: [{ type: 'text', text: 'x' }] }, result, 'n').content.map((b) => b.text), ['x', 'n'])
  assert.deepEqual(withNote({ kind: 'block', feedback: [{ type: 'text', text: 'no' }] }, result, 'n').feedback.map((b) => b.text), ['no', 'n'])
  assert.equal(withNote({ kind: 'accept', value: {} }, result, 'n'), null)
})

// ---------- 规划书已出又有问题（第 9 项） ----------

test('新版标准版规划书已出又有待答问题：列出问题并给出确认时的答复；老规划书的批准题不另列', () => {
  const show = { pid: Number(A), state: 'PAUSED', has_plan: true, production_started: false, pending_questions: [{ question: '开头用哪张图？', options: ['甲', '乙'] }] }
  const cost = { estimate: 50, plan_hash: 'h1', cost_plan_hash: 'h1', awaiting_approval: true, is_latest: true }
  const card = { source: 'project_card', plan_hash: 'h1', scenes: [], cost }
  const st = statusView(show, card)
  assert.equal(st.phase, 'awaiting_confirm')
  assert.equal(st.confirmAnswers, CONFIRM_REPLY)
  assert.equal(st.ask.questions[0].question, '开头用哪张图？')
  assert.equal(statusView(show, { ...card, source: 'tool_args' }).confirmAnswers, '', 'V1：这道题就是批准本身')
  assert.equal(statusView({ ...show, pending_questions: [] }, card).confirmAnswers, '')
})

// ---------- 签名地址（第 10 项） ----------

test('媒体白名单：面板地址不带签名，换签名后同一个 k 指向新地址；整组替换；只记最近几个项目', () => {
  let t = 0
  const allow = createMediaAllow({ maxPids: 2, now: () => t })
  allow.put(A, 'preview', ['https://cdn.example/a.mp4?sig=1', '//cdn.example/b.jpg?sig=1', ''])
  const first = allow.get(A, keyOfUrl('https://cdn.example/a.mp4?sig=2'))
  assert.equal(first.url, 'https://cdn.example/a.mp4?sig=1')
  t = 5
  allow.put(A, 'preview', ['https://cdn.example/a.mp4?sig=2'])
  assert.deepEqual(allow.get(A, keyOfUrl('https://cdn.example/a.mp4')), { url: 'https://cdn.example/a.mp4?sig=2', group: 'preview', at: 5 })
  assert.equal(allow.get(A, keyOfUrl('https://cdn.example/b.jpg')), null, '这次没出现的地址不再放行')
  allow.put(A, 'export', ['https://cdn.example/full.mp4?sig=1'])
  assert.equal(allow.get(A, keyOfUrl('https://cdn.example/a.mp4')).group, 'preview', '整片不冲掉分镜')
  allow.put(B, 'preview', ['https://cdn.example/x.mp4'])
  allow.put('333333333', 'preview', ['https://cdn.example/y.mp4'])
  assert.equal(allow.size, 2)
  assert.equal(allow.get(A, keyOfUrl('https://cdn.example/a.mp4')), null, '最久没用的项目丢掉')
})
const keyOfUrl = (u) => cacheKey(u)

// ---------- 导出（第 6、21 项） ----------

test('导出：同一版不重复导出，改片后可以再导出；导出中、完成都通知时间线', async () => {
  const calls = []
  const runHs = async (args) => { calls.push(args.slice(0, 2).join(' ')); return args[1] === 'status' ? { progress: 100, url: 'https://cdn.example/full.mp4' } : { task_id: 't1' } }
  const urls = []
  const events = []
  const ex = createExporter({ runHs, sleep: async () => {}, onUrl: (pid, u) => urls.push(u), onEvent: (pid, job, phase) => events.push(phase) })
  await ex.start(A, 'r1')
  const v = ex.view(A, 'r1')
  assert.equal(v.url, 'https://cdn.example/full.mp4')
  assert.equal(v.current, true)
  assert.ok(v.id)
  assert.deepEqual(urls, ['https://cdn.example/full.mp4'])
  assert.deepEqual(events, ['start', 'done'])
  await ex.start(A, 'r1')
  assert.equal(calls.filter((c) => c === 'export --pid').length, 1, '同一版不重复导出')
  const old = ex.view(A, 'r2')
  assert.equal(old.current, false, '改过片：旧整片仍可下载，但不是现在这一版')
  assert.equal(old.url, 'https://cdn.example/full.mp4')
  await ex.start(A, 'r2')
  assert.equal(calls.filter((c) => c === 'export --pid').length, 2, '改片后可以重新导出')
  assert.notEqual(ex.view(A, 'r2').id, v.id, '每单一个 id，前端按它只自动下载一次')
  assert.equal(ex.view(B, 'r1'), null)
})

test('导出失败也通知时间线', async () => {
  const events = []
  const ex = createExporter({ runHs: async () => ({}), sleep: async () => {}, onEvent: (pid, job, phase) => events.push([phase, job.error]) })
  await ex.start(A, 'r1')
  assert.equal(events[0][0], 'start')
  assert.equal(events[1][0], 'fail')
  assert.match(events[1][1], /task_id/)
})

test('下载文件名：去掉路径符号，中文按 RFC 5987 编码', () => {
  const v = attachmentName('a/b:c?视频')
  assert.match(v, /^attachment; filename="video\.mp4"; filename\*=UTF-8''/)
  assert.equal(decodeURIComponent(v.split("UTF-8''")[1]), 'a b c 视频.mp4')
})

test('导出：整片地址过了有效期就当没导出过', async () => {
  let t = 0
  const ex = createExporter({ runHs: async (args) => (args[1] === 'status' ? { url: 'https://cdn.example/f.mp4' } : { task_id: 't' }), sleep: async () => {}, now: () => t })
  await ex.start(A, 'r1')
  t = 89 * 60_000
  assert.equal(ex.view(A, 'r1').url, 'https://cdn.example/f.mp4')
  t = 91 * 60_000
  assert.equal(ex.view(A, 'r1'), null)
})

test('导出轮询：偶尔出错不算失败，连续出错才算；插件重载后不再轮询', async () => {
  let n = 0
  const flaky = async (args) => {
    if (args[1] !== 'status') return { task_id: 't' }
    n += 1
    if (n === 1 || n === 2) throw new HsError('网络抖了一下')
    return n >= 4 ? { url: 'https://cdn.example/f.mp4' } : { progress: 40 }
  }
  const ex = createExporter({ runHs: flaky, sleep: async () => {} })
  await ex.start(A, 'r1')
  assert.equal(ex.view(A, 'r1').url, 'https://cdn.example/f.mp4')

  const broken = createExporter({ runHs: async (args) => { if (args[1] === 'status') throw new HsError('坏了'); return { task_id: 't' } }, sleep: async () => {}, maxErrors: 3 })
  await broken.start(A, 'r1')
  assert.match(broken.view(A, 'r1').error, /坏了/)

  let polls = 0
  const stopping = createExporter({ runHs: async (args) => { if (args[1] === 'status') { polls += 1; if (polls === 2) stopping.dispose(); return { progress: 10 } } return { task_id: 't' } }, sleep: async () => {} })
  await stopping.start(A, 'r1')
  assert.equal(polls, 2, 'dispose 之后不再轮询')
  assert.equal(stopping.view(A, 'r1'), null)
})

// ---------- 面板确认核价格（第 16 项） ----------

test('面板确认：规划书版本、报价版本、价格都要和人看到的一样', () => {
  const st = { phase: 'awaiting_confirm', working: false, plan: { planHash: 'h1' }, cost: { point: 600, awaiting: true, planHash: 'h1' } }
  assert.equal(confirmCheck(st, 'h1', 600), null)
  assert.match(confirmCheck(st, 'h1', 500).error, /价格已变为 600/)
  assert.equal(confirmCheck(st, 'h1', 500).stale, true)
  assert.match(confirmCheck(st, 'h0', 600).error, /规划书已更新/)
  assert.match(confirmCheck({ ...st, cost: null }, 'h1', 600).error, /读不到/)
  assert.match(confirmCheck({ ...st, cost: { ...st.cost, awaiting: false } }, 'h1', 600).error, /读不到/)
  assert.match(confirmCheck({ ...st, cost: { ...st.cost, planHash: 'h0' } }, 'h1', 600).error, /没同步/)
  assert.match(confirmCheck({ ...st, working: true }, 'h1', 600).error, /还在处理/)
  assert.match(confirmCheck({ ...st, phase: 'producing' }, 'h1', 600).error, /不能确认/)
})

// ---------- 分镜号对照（第 15 项） ----------

test('分镜号：加删拆合后旧对照作废并重读；老项目没读过对照也说「第 N 镜」', async () => {
  const bs = frameIndex({ clips: [{ idx: 1 }, { idx: 2 }], frames: [{ no: 1, clips: [1, 2] }] })
  assert.equal(clipLabel(2, bs), '分镜 1 第 2 句')
  assert.equal(clipLabel(2, staleIndex(bs)), '第 2 句', '作废后不冒充分镜号')
  const v1 = frameIndex({ clips: [{ idx: 1 }] })
  assert.equal(clipLabel(3, staleIndex(v1)), '第 3 镜')

  let lists = [
    { clips: [{ idx: 1 }, { idx: 2 }], frames: [{ no: 1, clips: [1] }, { no: 2, clips: [2] }] },
    { clips: [{ idx: 1 }, { idx: 2 }, { idx: 3 }], frames: [{ no: 1, clips: [1, 2] }, { no: 2, clips: [3] }] },
  ]
  const forgot = []
  const reader = { clips: async () => lists.shift(), forget: (pid, kinds) => forgot.push(kinds) }
  const hooks = createHooks(reader)
  const exec = (name, args) => ({ name, arguments: { pid: A, ...args }, agent: { session: { id: 'sess-f' } } })
  await hooks.ensureFrames(A)
  hooks.observe(exec('mcp__hs__hs_write', { command: 'clip split', argv: ['1', '--at', '1'] }), { isError: false, value: { content: [] } })
  assert.deepEqual(forgot, [['clips']])
  await hooks.ensureFrames(A)
  hooks.observe(exec('mcp__hs__hs_write', { command: 'clip pick', argv: ['2', '--candidate', '1'] }), { isError: false, value: { content: [] } })
  const actions = JSON.parse(await readFile(join(dirs.state, 'sessions.json'), 'utf8')).actions[A].map((x) => x.label)
  assert.deepEqual(actions, ['分镜 1 拆句', '换分镜 1 第 2 句素材'], '拆句前按旧对照，拆完按新对照')

  // 老项目：面板读过状态（知道不是按分镜的），对照还没读到时也说「第 N 镜」
  const h2 = createHooks(null)
  h2.kinds.set(B, false)
  h2.observe({ name: 'mcp__hs__hs_write', arguments: { command: 'clip pick', argv: ['4'], pid: Number(B) }, agent: { session: { id: 's' } } }, { isError: false, value: { content: [] } })
  const labels = JSON.parse(await readFile(join(dirs.state, 'sessions.json'), 'utf8')).actions[B].map((x) => x.label)
  assert.deepEqual(labels, ['换第 4 镜素材'])
})

// ---------- 媒体缓存（第 19 项） ----------

test('媒体缓存：网页、JSON 这类错误页不缓存；中途退出留下的 .part 过期后清掉', async () => {
  assert.equal(isMediaType('video/mp4'), true); assert.equal(isMediaType(''), true); assert.equal(isMediaType('application/octet-stream'), true)
  assert.equal(isMediaType('text/html; charset=utf-8'), false); assert.equal(isMediaType('application/json'), false)
  assert.equal(isMediaType('audio/mpeg'), true); assert.equal(isMediaType('audio/wav'), true); assert.equal(isMediaType('application/xml'), false)
  const dir = await mkdtemp(join(tmpdir(), 'hs-cache-'))
  try {
    const old = join(dir, 'x.mp4.999-1.part')
    await writeFile(old, 'half')
    await utimes(old, new Date(Date.now() - 2 * 3600_000), new Date(Date.now() - 2 * 3600_000))
    await writeFile(join(dir, 'y.mp4.999-2.part'), 'running')
    const fetchFn = async () => new Response('<html>denied</html>', { headers: { 'content-type': 'text/html' } })
    const cache = createMediaCache({ dir, fetchFn })
    const keys = cache.prefetch(['https://cdn.example/1.mp4'])
    let s
    for (let i = 0; i < 50; i++) { s = await cache.status(keys); if (s.failed) break; await new Promise((r) => setTimeout(r, 10)) }
    assert.deepEqual(s, { cached: 0, total: 1, failed: 1 })
    await cache.prune()
    const names = await readdir(dir)
    assert.ok(!names.includes('x.mp4.999-1.part'), '过期的 .part 清掉')
    assert.ok(names.includes('y.mp4.999-2.part'), '可能还在写的不动')
    assert.ok(!names.some((n) => n.endsWith('.mp4')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------- 路由（第 24 项） ----------

const fakeReq = (headers, addr = '127.0.0.1') => ({ headers, socket: { remoteAddress: addr } })
// 假的 ctx.connection：照 dsh-client-connection 的 admit，登录 cookie 对上给 browserPeer，/connect 换来的 API cookie 给别的 peer，其余 401
const COOKIE = 'dsh-auth-x=v1.good.sig'
const fakeConnection = () => {
  const browserPeer = { id: 'browser' }
  return {
    browserPeer,
    admit: (req) => req.headers.cookie === COOKIE ? { peer: browserPeer } : req.headers.cookie === 'dsh-auth-x=v2.api.sig' ? { peer: { id: 'api' } } : { rejection: 401 },
  }
}
// 浏览器里 dsh 页面发的：同源头加上浏览器自动带的登录 cookie
const okHeaders = { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'x-dsh-huasheng': 'confirm-by-human', cookie: COOKIE }

test('面板按钮的请求：本机、同源、浏览器头、自定义头、dsh 登录 cookie 都要对', () => {
  const conn = fakeConnection()
  assert.equal(isBrowserSameOrigin(fakeReq(okHeaders), conn), true)
  assert.equal(isBrowserSameOrigin(fakeReq(okHeaders, '10.0.0.2'), conn), false, '不是本机')
  assert.equal(isBrowserSameOrigin(fakeReq({ ...okHeaders, origin: 'http://evil.example' }), conn), false, '跨站')
  assert.equal(isBrowserSameOrigin(fakeReq({ ...okHeaders, 'sec-fetch-site': 'cross-site' }), conn), false)
  assert.equal(isBrowserSameOrigin(fakeReq({ ...okHeaders, 'x-dsh-huasheng': undefined }), conn), false, '缺自定义头')
  assert.equal(isBrowserSameOrigin(fakeReq(okHeaders), conn, 'export-by-human'), false, '确认的头不能拿去导出')
  assert.equal(isBrowserSameOrigin(fakeReq({ ...okHeaders, origin: undefined }), conn), false)
  // shell 里 curl 伪造 Origin / sec-fetch-* / 自定义头：没有 dsh 签的 cookie 就不收
  assert.equal(isBrowserSameOrigin(fakeReq({ ...okHeaders, cookie: undefined }), conn), false, '伪造头、没 cookie')
  assert.equal(isBrowserSameOrigin(fakeReq({ ...okHeaders, cookie: 'dsh-auth-x=v1.forged.sig' }), conn), false, '伪造 cookie')
  assert.equal(isBrowserSameOrigin(fakeReq({ ...okHeaders, cookie: 'dsh-auth-x=v2.api.sig' }), conn), false, 'API cookie 不算')
  assert.equal(isPanelRequest(fakeReq({ ...okHeaders, cookie: undefined }), conn), false)
  // 拿不到 connection 服务就不收
  assert.equal(isBrowserSameOrigin(fakeReq(okHeaders), undefined), false)
  assert.equal(isBrowserSameOrigin(fakeReq(okHeaders), { browserPeer: {}, admit: () => { throw new Error('x') } }), false)
})

// 桌面版主进程转发后插件收到的样子：没有 Origin、Sec-Fetch-Site，host 是本机 dsh，cookie 是主进程换上的
const desktopHeaders = { host: '127.0.0.1:1', cookie: COOKIE, 'content-type': 'application/json', 'x-dsh-huasheng': 'confirm-by-human' }

test('桌面版面板请求：只认 dsh 验过的登录 cookie 加自定义头', () => {
  const conn = fakeConnection()
  assert.equal(isDesktopProxied(fakeReq(desktopHeaders), conn), true)
  assert.equal(isPanelRequest(fakeReq(desktopHeaders), conn), true)
  assert.equal(isPanelRequest(fakeReq({ ...desktopHeaders, cookie: undefined }), conn), false, 'curl：没 cookie 没 Origin')
  assert.equal(isPanelRequest(fakeReq({ ...desktopHeaders, cookie: 'dsh-auth-x=v1.forged.sig' }), conn), false, 'cookie 不对')
  assert.equal(isPanelRequest(fakeReq({ ...desktopHeaders, cookie: 'dsh-auth-x=v2.api.sig' }), conn), false, 'API cookie 不算')
  assert.equal(isPanelRequest(fakeReq({ ...desktopHeaders, 'x-dsh-huasheng': undefined }), conn), false, '缺自定义头')
  assert.equal(isPanelRequest(fakeReq(desktopHeaders), conn, 'export-by-human'), false, '确认的头不能拿去导出')
  assert.equal(isPanelRequest(fakeReq(desktopHeaders, '10.0.0.2'), conn), false, '不是本机')
  assert.equal(isPanelRequest(fakeReq(desktopHeaders), undefined), false, '拿不到 dsh 的 connection 就不收')
  assert.equal(isPanelRequest(fakeReq(desktopHeaders), { browserPeer: {}, admit: () => { throw new Error('x') } }), false)
  assert.equal(isDesktopProxied(fakeReq({ ...desktopHeaders, origin: 'http://evil.example' }), conn), false, '带 Origin 的走浏览器规则')
  assert.equal(isPanelRequest(fakeReq({ ...desktopHeaders, origin: 'http://evil.example' }), conn), false)
  assert.equal(isDesktopProxied(fakeReq({ ...desktopHeaders, 'sec-fetch-site': 'cross-site' }), conn), false)
  // 浏览器规则同样要 dsh 验过的 cookie
  assert.equal(isPanelRequest(fakeReq(okHeaders), conn), true)
  assert.equal(isPanelRequest(fakeReq(okHeaders), undefined), false)
})

/** 接上假的 dsh：返回面板路由的 handler 和工具事件监听器 */
function mount(fixtures, extra = {}, config = {}, services = {}) {
  services = { connection: fakeConnection(), ...services }
  const fakeHs = fileURLToPath(new URL('./fixtures/fake-hs.mjs', import.meta.url))
  const listeners = {}
  let handler
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: () => {} } }
  const web = { get: () => ({ register: (r) => { handler = r.handler } }), effect: (f) => f() }
  const ctx = { inject: (deps, fn) => { if (deps[0] === 'tools') fn(t); if (deps[0] === 'webServer') fn(web) }, get: (name) => services[name] }
  apply(ctx, { hsCommand: [process.execPath, fakeHs], hsEnv: { FAKE_HS: fixtures, ...extra }, confirmThreshold: 10, registerMcp: false, ...config })
  return { listeners, handler: () => handler }
}
async function call(handler, method, path, body, headers = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = { method, url: path, headers: { host: '127.0.0.1:18790', ...headers }, socket: { remoteAddress: '127.0.0.1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
  let out = ''
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(b) { out = b || '' } }
  await handler(req, res)
  return { status: res.statusCode, body: out ? JSON.parse(out) : null }
}

test('接入：拦下等人确认后 agent 又查了别的项目，面板仍显示待确认的那个；别处确认后下一次 hs 工具结果附说明', async () => {
  const fixtures = join(dirs.state, 'fake-hs-panel.json')
  const log = join(dirs.state, 'fake-hs-panel.log')
  const planJson = { plan_hash: 'h1', source: 'project_card', scenes: [], cost: { estimate: 80, plan_hash: 'h1', cost_plan_hash: 'h1', awaiting_approval: true, is_latest: true } }
  await writeFile(fixtures, JSON.stringify({ 'project show': { pid: Number(A), name: '甲', state: 'PLAN_READY', has_plan: true, production_started: false, pending_questions: [] }, 'plan confirm --estimate': planJson }))
  const { listeners, handler } = mount(fixtures, { FAKE_HS_LOG: log })
  const exec = (name, args, callId) => ({ name, arguments: args, callId, agent: { session: { id: 'sess-p' } } })
  const d = await listeners['tools/pre-execute'](exec('mcp__hs__hs_commit', { command: 'plan confirm', pid: Number(A), request_id: 'p1' }, 'p1'), async () => ({ kind: 'allow' }))
  assert.equal(d.kind, 'deny')
  // 只读别的项目（project show <旧项目>）：面板的当前项目不换，也不加进切换列表
  listeners['tools/result'](exec('mcp__hs__hs_read', { command: 'project show', pid: Number(B) }, 'p2'), { isError: false, value: { structuredContent: { pid: B, state: 'PLANNING' } } })
  const saved = () => JSON.parse(readFileSync(join(dirs.state, 'sessions.json'), 'utf8')).sessions
  assert.equal(saved()['sess-p'].pid, A, '读别的项目不换面板')
  assert.deepEqual(saved()['sess-p'].pids, [A])
  // 读的是会话还没有项目时：照样记下
  listeners['tools/result'](exec('mcp__hs__hs_read', { command: 'project show', pid: Number(B) }, 'p2b'), { isError: false, value: { structuredContent: { pid: B, state: 'PLANNING' } } })
  listeners['tools/result']({ ...exec('mcp__hs__hs_read', { command: 'project show', pid: Number(B) }, 'p2c'), agent: { session: { id: 'sess-new' } } }, { isError: false, value: { structuredContent: { pid: B, state: 'PLANNING' } } })
  assert.equal(saved()['sess-new'].pid, B)
  // 建了新项目：换过去
  listeners['tools/result'](exec('mcp__hs__hs_write', { command: 'project create', argv: ['--script', '新稿'] }, 'p2d'), { isError: false, value: { structuredContent: { pid: B, state: 'PLANNING' } } })

  await writeFile(log, '')
  const r1 = await call(handler(), 'GET', '/__huasheng/session?sid=sess-p')
  assert.equal(r1.status, 200)
  assert.equal(r1.body.current, B)
  assert.equal(r1.body.pinnedFootage, false, 'pinnedFootage 默认关，随状态带给面板')
  assert.equal(r1.body.askedHuman, true)
  assert.deepEqual(r1.body.projects.map((p) => [p.pid, p.waiting]), [[B, false], [A, true]])
  assert.ok((await readFile(log, 'utf8')).includes(`"--pid","${A}"`), '读的是待确认的项目')

  // 用户在花生网页上确认了
  await writeFile(fixtures, JSON.stringify({ 'project show': { pid: Number(A), name: '甲', state: 'PRODUCING', has_plan: true, production_started: true, pending_questions: [] }, 'plan confirm --estimate': planJson }))
  await new Promise((r) => setTimeout(r, 2600)) // 等读缓存过期
  const r2 = await call(handler(), 'GET', '/__huasheng/session?sid=sess-p')
  assert.equal(r2.body.askedHuman, false)
  const e3 = exec('mcp__hs__hs_read', { command: 'project show', pid: Number(B) }, 'p3')
  const post = await listeners['tools/post-execute'](e3, { content: [{ type: 'text', text: 'PLANNING' }] }, async () => ({ kind: 'accept' }))
  assert.match(post.content.at(-1).text, /已经在别处确认/)
  const again = await listeners['tools/post-execute'](e3, { content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(again.content, undefined, '只附一次')
  const other = await listeners['tools/post-execute']({ ...e3, name: 'bash' }, { content: [] }, async () => ({ kind: 'accept' }))
  assert.deepEqual(other, { kind: 'accept' })

  // 用户在面板上切到另一个项目
  await writeFile(log, '')
  const r3 = await call(handler(), 'GET', `/__huasheng/session?sid=sess-p&pid=${B}`)
  assert.equal(r3.status, 200)
  assert.ok((await readFile(log, 'utf8')).includes(`"--pid","${B}"`))
})

test('接入：面板按项目自身能力，不用新项目能力或旧 profile 开关', async () => {
  const fixtures = join(dirs.state, 'fake-hs-pinned-flag.json')
  const pid = '123456789'
  const sid = 'sess-pinned-meta'
  const show = { pid: Number(pid), state: 'PLANNING', has_plan: false }
  await writeFile(fixtures, JSON.stringify({ account: { capabilities: { pinned_footage: true } }, 'project show': show }))
  const open = (config = {}) => {
    const app = mount(fixtures, {}, config)
    app.listeners['tools/result']({ name: 'mcp__hs__hs_write', arguments: { command: 'project create', argv: ['--script', '测试'] }, agent: { session: { id: sid } } },
      { isError: false, value: { structuredContent: show } })
    return call(app.handler(), 'GET', `/__huasheng/session?sid=${sid}`)
  }
  assert.equal((await open({ pinnedFootage: true })).body.pinnedFootage, false)
  await writeFile(fixtures, JSON.stringify({ account: { capabilities: { pinned_footage: false } }, 'project show': { ...show, pinned_footage: true } }))
  assert.equal((await open()).body.pinnedFootage, true)
})

test('接入：媒体地址只认白名单里的 k；面板确认要带价格', async () => {
  const fixtures = join(dirs.state, 'fake-hs-media.json')
  await writeFile(fixtures, JSON.stringify({
    'clip ls': { clips: [{ idx: 1, preview_url: 'https://cdn.example/p1.mp4?sig=1', cover: 'https://cdn.example/c1.jpg?sig=1', duration_s: 2 }] },
    'mg ls': { motions: [] },
    'project show': { pid: Number(A), state: 'PLAN_READY', has_plan: true, production_started: false, pending_questions: [] },
    'plan confirm --estimate': { plan_hash: 'h1', scenes: [], cost: { estimate: 80, plan_hash: 'h1', cost_plan_hash: 'h1', awaiting_approval: true, is_latest: true } },
  }))
  const { handler } = mount(fixtures)
  const pv = await call(handler(), 'GET', `/__huasheng/preview?pid=${A}`)
  assert.equal(pv.status, 200)
  const video = pv.body.clips[0].video
  assert.match(video, /^\/__huasheng\/media\?pid=111111111&k=[0-9a-f]{40}$/, '不带签名')
  assert.equal((await call(handler(), 'GET', `/__huasheng/media?pid=${A}&k=${'0'.repeat(40)}`)).status, 403)
  assert.equal((await call(handler(), 'GET', `/__huasheng/media?pid=${B}&${video.split('&')[1]}`)).status, 403, '别的项目不认')

  const r = await call(handler(), 'POST', '/__huasheng/confirm', { pid: A, planHash: 'h1' }, okHeaders)
  assert.equal(r.status, 400, '没带价格')
  const r2 = await call(handler(), 'POST', '/__huasheng/confirm', { pid: A, planHash: 'h1', point: 70 }, okHeaders)
  assert.equal(r2.status, 409); assert.match(r2.body.error, /价格已变为 80/)
})

test('接入：/preview 带出整片 BGM，地址走本机代理；hs 没给 bgm 时是 null', async () => {
  const fixtures = join(dirs.state, 'fake-hs-bgm.json')
  await writeFile(fixtures, JSON.stringify({
    'clip ls': { clips: [{ idx: 1, preview_url: 'https://cdn.example/p1.mp4?sig=1', duration_s: 2 }], bgm: { url: 'http://cdn.example/bgm.m4a', name: 'Horizon', volume: 18, start_s: 3, duration_s: 204, custom: false } },
    'mg ls': { motions: [] },
  }))
  const { handler } = mount(fixtures)
  const pv = await call(handler(), 'GET', `/__huasheng/preview?pid=${A}`)
  assert.equal(pv.status, 200)
  const { url, ...rest } = pv.body.bgm
  assert.deepEqual(rest, { name: 'Horizon', volume: 0.18, start: 3, duration: 204 })
  assert.equal(url, `/__huasheng/media?pid=${A}&k=${cacheKey('http://cdn.example/bgm.m4a')}`, '不露原地址')

  const old = join(dirs.state, 'fake-hs-nobgm.json')
  await writeFile(old, JSON.stringify({ 'clip ls': { clips: [{ idx: 1, preview_url: 'https://cdn.example/p1.mp4', duration_s: 2 }] }, 'mg ls': { motions: [] } }))
  assert.equal((await call(mount(old).handler(), 'GET', `/__huasheng/preview?pid=${A}`)).body.bgm, null)
})

test('接入：桌面版转发的确认、导出请求带有效 cookie 才过，curl 一样的请求 403；浏览器请求照旧', async () => {
  const fixtures = join(dirs.state, 'fake-hs-desktop.json')
  await writeFile(fixtures, JSON.stringify({}))
  const { handler } = mount(fixtures)
  const curl = { host: '127.0.0.1:1', 'content-type': 'application/json', 'x-dsh-huasheng': 'confirm-by-human' }
  const denied = await call(handler(), 'POST', '/__huasheng/confirm', { pid: A, planHash: 'h1', point: 80 }, curl)
  assert.equal(denied.status, 403); assert.match(denied.body.error, /确认只能由 dsh 页面上的按钮触发/)
  // 过了校验，到参数检查才停（没带 pid）
  assert.equal((await call(handler(), 'POST', '/__huasheng/confirm', {}, desktopHeaders)).status, 400)
  assert.equal((await call(handler(), 'POST', '/__huasheng/confirm', {}, okHeaders)).status, 400, '浏览器请求照旧')
  const exp = { ...desktopHeaders, 'x-dsh-huasheng': 'export-by-human' }
  assert.equal((await call(handler(), 'POST', '/__huasheng/export', {}, { ...exp, cookie: undefined })).status, 403)
  assert.equal((await call(handler(), 'POST', '/__huasheng/export', {}, exp)).status, 400)
  const home = { ...desktopHeaders, 'x-dsh-huasheng': 'home-by-human' }
  assert.equal((await call(handler(), 'POST', '/__huasheng/home/autopay', {}, { ...home, cookie: undefined })).status, 403)
  assert.notEqual((await call(handler(), 'POST', '/__huasheng/home/autopay', {}, home)).status, 403)
  const card = { ...desktopHeaders, 'x-dsh-huasheng': 'card-by-human' }
  assert.equal((await call(handler(), 'POST', '/__huasheng/flow/x', {}, { ...card, cookie: undefined })).status, 403)
  assert.notEqual((await call(handler(), 'POST', '/__huasheng/flow/x', {}, card)).status, 403)
  // 没有 connection 服务（老版本 dsh）：桌面形状一律不收
  assert.equal((await call(mount(fixtures, {}, {}, { connection: undefined }).handler(), 'POST', '/__huasheng/confirm', {}, desktopHeaders)).status, 403)
  assert.equal((await call(mount(fixtures, {}, {}, { connection: undefined }).handler(), 'POST', '/__huasheng/confirm', {}, okHeaders)).status, 403, '浏览器请求也一样')
  // curl 伪造浏览器的同源头但没有 cookie：403
  assert.equal((await call(handler(), 'POST', '/__huasheng/confirm', { pid: A, planHash: 'h1', point: 80 }, { ...okHeaders, cookie: undefined })).status, 403)
})

test('时间线：hs_write 超过 30 秒返回 job 时，做完的结果从 hs_job 对回原来的命令', async () => {
  const P = '333333333'
  const hooks = createHooks(null)
  const ag = { session: { id: 'sess-job' } }
  hooks.observe({ name: 'mcp__hs__hs_write', arguments: { command: 'clip edit', argv: ['3', '--text', '新的一句'], pid: Number(P), request_id: 'r' }, agent: ag },
    { isError: false, value: { structuredContent: { job_id: 'j1', status: 'running', command: 'clip edit' } } })
  const read = () => JSON.parse(readFileSync(join(dirs.state, 'sessions.json'), 'utf8')).actions?.[P] || []
  assert.equal(read().length, 0, '还在跑时不记')
  hooks.observe({ name: 'mcp__hs__hs_job', arguments: { job_id: 'j1', wait_s: 30 }, agent: ag }, { isError: false, value: { structuredContent: { job_id: 'j1', status: 'running' } } })
  assert.equal(read().length, 0)
  hooks.observe({ name: 'mcp__hs__hs_job', arguments: { job_id: 'j1' }, agent: ag }, { isError: false, value: { structuredContent: { job_id: 'j1', job_status: 'succeeded', status: 'succeeded', applied: true } } })
  assert.deepEqual(read().map((x) => x.label), ['第 3 句改口播：新的一句'])
})

// ---------- 少读 hs：同参合并、沿用报价、面板确认 ----------

/** 假的 runHs：记下每次调用，按 respond 决定结果（返回 Promise） */
function fakeRun(respond) {
  const calls = []
  const run = (args, opts) => { calls.push(args.join(' ')); return respond(args, opts) }
  return { run, calls }
}
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const tick = () => new Promise((r) => setImmediate(r))

test('读缓存：同一项正在读时一律等那一次，不论 TTL；读失败不留缓存；面板的读失败时 agent 这边自己再读', async () => {
  let t = 0
  const pending = []
  const agent = fakeRun(() => Promise.resolve({ by: 'agent' }))
  const panel = fakeRun(() => { const d = deferred(); pending.push(d); return d.promise })
  const reader = createReader(agent.run, panel.run, { now: () => t })

  const a = reader.panel.show(A, 100)
  t = 5000 // 远超 TTL，前一次还没读完
  const b = reader.panel.show(A, 100)
  const c = reader.panel.show(A, 0)
  assert.equal(panel.calls.length, 1, '读到一半时不再起新的')
  pending[0].resolve({ by: 'panel' })
  assert.deepEqual(await Promise.all([a, b, c]), [{ by: 'panel' }, { by: 'panel' }, { by: 'panel' }])
  await tick()
  await reader.panel.show(A, 100)
  assert.equal(panel.calls.length, 1, '读完后 TTL 从读完时算')
  t += 200
  const d = reader.panel.show(A, 100)
  assert.equal(panel.calls.length, 2, '过了 TTL 再读')

  // agent 这边搭上了面板的读，面板那次被限流：agent 用自己的 runHs 再读一次
  const e = reader.show(A, 0)
  pending[1].reject(new HsError('slow down', { code: 'RATE_LIMITED' }))
  await assert.rejects(d, /slow down/)
  assert.deepEqual(await e, { by: 'agent' })
  assert.deepEqual(agent.calls, [`project show --pid ${A}`])
  await tick()
  reader.panel.show(A, 100)
  assert.equal(panel.calls.length, 3, '失败的读不留在缓存里')
})

test('报价沿用：项目状态没变不重读报价；阶段或 run_id 变、agent 动过项目、超过沿用时间、ttl 0 时重读', async () => {
  let t = 0
  let show = { pid: Number(A), state: 'PLAN_READY', run_id: 'r1', has_plan: true, production_started: false, pending_questions: [] }
  const plan = (h) => ({ plan_hash: h, scenes: [], cost: { estimate: 80, plan_hash: h, cost_plan_hash: h, awaiting_approval: true, is_latest: true } })
  let hash = 'h1'
  const { run, calls } = fakeRun((args) => Promise.resolve(args[0] === 'project' ? { ...show } : plan(hash)))
  const reader = createReader(run, run, { now: () => t })
  const estimates = () => calls.filter((c) => c.includes('--estimate')).length
  const poll = async () => { t += 10_000; return reader.panel.status(A, '') }

  assert.equal((await poll()).plan.planHash, 'h1')
  await poll(); await poll()
  assert.equal(calls.filter((c) => c.startsWith('project show')).length, 3, '状态照常读')
  assert.equal(estimates(), 1, '报价只读一次')

  show = { ...show, run_id: 'r2' }; hash = 'h2'
  assert.equal((await poll()).plan.planHash, 'h2', '花生又跑了一轮：重读')
  assert.equal(estimates(), 2)

  // agent 直接改了规划书（hs_write）：hooks 让读缓存作废
  hash = 'h3'
  const hooks = createHooks(reader)
  hooks.observe({ name: 'mcp__hs__hs_write', arguments: { command: 'clip edit', argv: ['1', '--text', 'x'], pid: Number(A), request_id: 'q' }, agent: { session: { id: 'sess-est' } } }, { isError: false, value: { structuredContent: { ok: true } } })
  assert.equal((await poll()).plan.planHash, 'h3')
  assert.equal(estimates(), 3)
  // agent 读到的规划书不是面板沿用的那一版（比如花生网页上改了）：也重读
  hash = 'h4'
  hooks.observe({ name: 'mcp__hs__hs_read', arguments: { command: 'plan show', pid: Number(A) }, agent: { session: { id: 'sess-est' } } }, { isError: false, value: { structuredContent: { plan_hash: 'h4' } } })
  assert.equal((await poll()).plan.planHash, 'h4')
  assert.equal(estimates(), 4)
  hooks.observe({ name: 'mcp__hs__hs_read', arguments: { command: 'plan show', pid: Number(A) }, agent: { session: { id: 'sess-est' } } }, { isError: false, value: { structuredContent: { plan_hash: 'h4' } } })
  await poll()
  assert.equal(estimates(), 4, '同一版不重读')

  t += ESTIMATE_REUSE_MS
  await reader.panel.status(A, '')
  assert.equal(estimates(), 5, '兜底：太久没读就重读')
  await reader.status(A, '', 0)
  assert.equal(estimates(), 6, 'ttl 0（确认前核对）一律重读')
  assert.equal(reader.recent(A, 10_000).plan.plan_hash, 'h4')
  reader.forget(A)
  assert.equal(reader.recent(A, 10_000), null)
})

test('面板读 hs 的环境：在 hsEnv 上只多设 HS_RATE_LIMIT_WAIT（默认 5 秒），agent 的 MCP 服务不受影响', () => {
  const cfg = resolveConfig({ hsEnv: { HS_HOST: 'https://h' } })
  assert.deepEqual(panelEnv(cfg), { HS_HOST: 'https://h', HS_RATE_LIMIT_WAIT: '5' })
  assert.deepEqual(cfg.hsEnv, { HS_HOST: 'https://h' })
  assert.equal(panelEnv(resolveConfig({ panelRateLimitWaitS: 0 })).HS_RATE_LIMIT_WAIT, '0')
})

test('接入：面板确认前读状态慢时不发确认、回 pending；那次读在后台读完，再来时直接用，只确认一次；余额读得慢不挡确认', async () => {
  const fixtures = join(dirs.state, 'fake-hs-confirm.json')
  const log = join(dirs.state, 'fake-hs-confirm.log')
  const planJson = { plan_hash: 'h1', source: 'project_card', scenes: [], cost: { estimate: 80, plan_hash: 'h1', cost_plan_hash: 'h1', awaiting_approval: true, is_latest: true } }
  const show = { pid: Number(A), name: '甲', state: 'PLAN_READY', run_id: 'r1', has_plan: true, production_started: false, pending_questions: [] }
  await writeFile(fixtures, JSON.stringify({
    'project show': show,
    'plan confirm --estimate': { $delayMs: 1200, $value: planJson },
    'plan confirm': { estimated_credits: 80 },
    account: { $delayMs: 5000, $value: { balance: 500 } },
  }))
  await writeFile(log, '')
  const { handler } = mount(fixtures, { FAKE_HS_LOG: log }, { confirmReadWaitMs: 300 })
  const lines = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l).join(' '))
  const confirms = async () => (await lines()).filter((l) => l.startsWith('plan confirm --pid')).length
  const body = { pid: A, planHash: 'h1', point: 80 }

  const r1 = await call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders)
  assert.equal(r1.status, 503)
  assert.equal(r1.body.pending, true)
  assert.equal(await confirms(), 0, '还没确认')

  await new Promise((r) => setTimeout(r, 1500)) // 后台那次读完
  const t0 = Date.now()
  const [r2, r3] = await Promise.all([
    call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders),
    call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders),
  ])
  assert.equal(r2.status, 200)
  assert.equal(r2.body.phase, 'producing')
  assert.ok(Date.now() - t0 < 4000, '没等余额')
  assert.equal(r3.status, 409); assert.equal(r3.body.busy, true, '同时点两下：第二下等第一下')
  assert.equal((await lines()).filter((l) => l.includes('--estimate')).length, 1, '沿用了后台那次读')
  assert.equal(await confirms(), 1)

  const r4 = await call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders)
  assert.equal(r4.status, 200); assert.equal(r4.body.already, true)
  assert.equal(await confirms(), 1, '同一版不再发确认')
})

test('接入：agent 的 plan confirm 弹窗同意后放行一次；和面板确认共用登记，同一版只确认一次；失败时放开', async () => {
  const fixtures = join(dirs.state, 'fake-hs-agent-confirm.json')
  const log = join(dirs.state, 'fake-hs-agent-confirm.log')
  const planJson = { plan_hash: 'h1', version: 2, source: 'project_card', scenes: [], cost: { estimate: 80, plan_hash: 'h1', cost_plan_hash: 'h1', awaiting_approval: true, is_latest: true } }
  const show = { pid: Number(A), name: '甲', state: 'PLAN_READY', run_id: 'r1', has_plan: true, production_started: false, pending_questions: [] }
  await writeFile(fixtures, JSON.stringify({ 'project show': show, 'plan confirm --estimate': planJson, 'plan confirm': { estimated_credits: 80 } }))
  await writeFile(log, '')
  const asked = []
  const userQuestions = { async ask(req) { asked.push(req.questions[0]); return { answers: [{ id: req.questions[0].id, selected: ['开始制作'] }] } } }
  const { listeners, handler } = mount(fixtures, { FAKE_HS_LOG: log }, {}, { userQuestions })
  const exec = (callId, sid = 'sess-ac') => ({ name: 'mcp__hs__hs_commit', arguments: { command: 'plan confirm', pid: Number(A), request_id: callId }, callId, agent: { session: { id: sid } } })
  const confirmsSent = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l).join(' ')).filter((l) => l.startsWith('plan confirm --pid')).length
  const body = { pid: A, planHash: 'h1', point: 80 }

  // 第一次：用户在弹窗里拒绝 → 拦下
  userQuestions.ask = async (req) => { asked.push(req.questions[0]); return { answers: [{ id: req.questions[0].id, selected: ['先不做'] }] } }
  const no = await listeners['tools/pre-execute'](exec('n1'), async () => ({ kind: 'allow' }))
  assert.equal(no.kind, 'deny'); assert.match(no.reason, /用户选择先不做/)
  assert.match(asked[0].question, /第 2 版规划书.*报价 80 花生米/)

  // 同意 → 放行；工具结果回来前面板点确认：等着（busy），不发第二次
  userQuestions.ask = async (req) => { asked.push(req.questions[0]); return { answers: [{ id: req.questions[0].id, selected: ['开始制作'] }] } }
  const e1 = exec('a1')
  const yes = await listeners['tools/pre-execute'](e1, async () => ({ kind: 'allow' }))
  assert.equal(yes.kind, 'allow')
  const busy = await call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders)
  assert.equal(busy.status, 409); assert.equal(busy.body.busy, true)
  // 工具成功：附上说明；面板再点同一版直接算已确认，不发确认
  // hs 的写命令在等待时间内做完：同步返回 job_status: completed
  const post = await listeners['tools/post-execute'](e1, { isError: false, value: { content: [{ type: 'text', text: 'hs plan confirm finished.' }], structuredContent: { estimated_credits: 80, job_id: 'j0', job_status: 'completed', status: 'completed' } } }, async () => ({ kind: 'accept' }))
  assert.match(post.content.at(-1).text, /用户在弹窗里同意了开始制作.*hs_read wait/)
  listeners['tools/result'](e1, { isError: false, value: { structuredContent: { pid: A, state: 'PRODUCING' } } })
  const already = await call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders)
  assert.equal(already.status, 200); assert.equal(already.body.already, true)
  assert.equal(await confirmsSent(), 0, '插件自己没发确认（agent 那次由 MCP 服务发）')
  // agent 再调同一版：不再问
  const n = asked.length
  const dup = await listeners['tools/pre-execute'](exec('a2'), async () => ({ kind: 'allow' }))
  assert.equal(dup.kind, 'deny'); assert.match(dup.reason, /已经确认过/); assert.equal(asked.length, n)
  // 花生还报「待确认」：面板按制作中显示
  const st = await call(handler(), 'GET', '/__huasheng/session?sid=sess-ac')
  assert.equal(st.body.phase, 'producing'); assert.equal(st.body.cost.awaiting, false)

  // 另一个项目：agent 那次确认失败 → 放开，面板可以确认
  const fx2 = join(dirs.state, 'fake-hs-agent-confirm2.json')
  await writeFile(fx2, JSON.stringify({ 'project show': show, 'plan confirm --estimate': planJson, 'plan confirm': { estimated_credits: 80 } }))
  await writeFile(log, '')
  const m2 = mount(fx2, { FAKE_HS_LOG: log }, {}, { userQuestions })
  const e3 = exec('b1', 'sess-ac2')
  assert.equal((await m2.listeners['tools/pre-execute'](e3, async () => ({ kind: 'allow' }))).kind, 'allow')
  m2.listeners['tools/result'](e3, { isError: true, value: { content: [{ type: 'text', text: 'boom' }] } })
  const ok = await call(m2.handler(), 'POST', '/__huasheng/confirm', body, okHeaders)
  assert.equal(ok.status, 200); assert.equal(ok.body.already, undefined)
  assert.equal(await confirmsSent(), 1)
  // 面板确认过之后 agent 再调：不问、不确认
  const k = asked.length
  const after = await m2.listeners['tools/pre-execute'](exec('b2', 'sess-ac2'), async () => ({ kind: 'allow' }))
  assert.equal(after.kind, 'deny'); assert.match(after.reason, /已经确认过/); assert.equal(asked.length, k)
})

test('agent 确认的结果：hs 的 job 状态 completed（exit_code 为 0 或没带）才算确认了；老写法照认；cancelled、失败、非 0 不算', () => {
  const r = (sc, isError = false) => ({ isError, value: { content: [], structuredContent: sc } })
  assert.equal(confirmOutcome(r({ job_id: 'j', job_status: 'completed', status: 'completed' })), 'confirmed', '同步做完')
  assert.equal(confirmOutcome(r({ job_id: 'j', status: 'completed', exit_code: 0 })), 'confirmed', 'hs_job 读到做完')
  assert.equal(confirmOutcome(r({ job_id: 'j', status: 'completed', exit_code: 1 })), 'failed')
  assert.equal(confirmOutcome(r({ job_id: 'j', job_status: 'completed', status: 'producing' })), 'confirmed', '命令自己的 status 不盖过 job_status')
  for (const alias of ['succeeded', 'done']) assert.equal(confirmOutcome(r({ job_id: 'j', job_status: alias, status: alias })), 'confirmed', alias)
  assert.equal(confirmOutcome(r({ job_id: 'j', status: 'running' })), 'running')
  assert.equal(confirmOutcome(r({ job_id: 'j', status: 'stopping' })), 'running')
  assert.equal(confirmOutcome(r({ job_id: 'j', status: 'cancelled', exit_code: null })), 'failed', '停下不是 isError，也不算')
  assert.equal(confirmOutcome(r({ job_id: 'j', job_status: 'failed' })), 'failed')
  assert.equal(confirmOutcome(r({ code: 'COMMAND_FAILED', job_id: 'j', exit_code: 1 }, true)), 'failed')
  assert.equal(confirmOutcome(r({ estimated_credits: 80 })), 'confirmed', '不按 job 跑的结果只看 isError')
  assert.equal(confirmOutcome(null), 'failed')
})

test('接入：agent 的 plan confirm 超过等待时间变成 job：hs_job 读到 completed 才记成已确认', async () => {
  const fixtures = join(dirs.state, 'fake-hs-agent-job.json')
  const planJson = { plan_hash: 'h1', source: 'project_card', scenes: [], cost: { estimate: 80, plan_hash: 'h1', cost_plan_hash: 'h1', awaiting_approval: true, is_latest: true } }
  await writeFile(fixtures, JSON.stringify({ 'project show': { pid: Number(A), state: 'PLAN_READY', has_plan: true, production_started: false, pending_questions: [] }, 'plan confirm --estimate': planJson }))
  const userQuestions = { async ask(req) { return { answers: [{ id: req.questions[0].id, selected: ['开始制作'] }] } } }
  const { listeners, handler } = mount(fixtures, {}, {}, { userQuestions })
  const agent = { session: { id: 'sess-job' } }
  const e1 = { name: 'mcp__hs__hs_commit', arguments: { command: 'plan confirm', pid: Number(A), request_id: 'j1' }, callId: 'j1', agent }
  assert.equal((await listeners['tools/pre-execute'](e1, async () => ({ kind: 'allow' }))).kind, 'allow')
  listeners['tools/result'](e1, { isError: false, value: { content: [], structuredContent: { job_id: 'job-9', command: 'plan confirm', status: 'running', exit_code: null } } })
  const body = { pid: A, planHash: 'h1', point: 80 }
  assert.equal((await call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders)).body.busy, true, 'job 还在跑：面板等着')
  const job = (status, extra = {}, callId = 'q') => [{ name: 'mcp__hs__hs_job', arguments: { job_id: 'job-9' }, callId, agent }, { isError: false, value: { content: [], structuredContent: { job_id: 'job-9', status, ...extra } } }]
  listeners['tools/result'](...job('running', { exit_code: null }, 'q1'))
  assert.equal((await call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders)).body.busy, true)
  listeners['tools/result'](...job('completed', { job_status: 'completed', estimated_credits: 80 }, 'q2'))
  const r = await call(handler(), 'POST', '/__huasheng/confirm', body, okHeaders)
  assert.equal(r.status, 200); assert.equal(r.body.already, true, 'completed 算确认了')
})

test('面板读失败：限流、超时标 transient 不报错；登录过期这类照常报错', async () => {
  const fixtures = join(dirs.state, 'fake-hs-transient.json')
  await writeFile(fixtures, JSON.stringify({
    'clip ls': { error: { code: 'TIMEOUT', message: 'slow' } },
    'mg ls': { motions: [] },
    'chat history': { error: { code: 'BACKEND_ERROR', message: 'upstream 503', retryable: true } },
    'account': { error: { code: 'CREDENTIAL_EXPIRED', message: 'expired', retryable: false } },
  }))
  const { handler } = mount(fixtures)
  const pv = await call(handler(), 'GET', `/__huasheng/preview?pid=${A}`)
  assert.equal(pv.status, 502)
  assert.equal(pv.body.transient, true)
  const chat = await call(handler(), 'GET', `/__huasheng/chat?pid=${A}`)
  assert.equal(chat.body.transient, true, 'hs 标了 retryable 的也算')
  const bal = await call(handler(), 'GET', '/__huasheng/balance')
  assert.equal(bal.status, 502)
  assert.equal(bal.body.transient, undefined)
  assert.match(bal.body.error, /hs auth login/)
})

test('面板读失败：BAD_OUTPUT、中止、整理结果时的 Error 不标 transient 也不标 login，原文记进日志；登录问题标 login', async () => {
  const fixtures = join(dirs.state, 'fake-hs-odd.json')
  await writeFile(fixtures, JSON.stringify({
    'clip ls': { error: { code: 'BAD_OUTPUT', message: 'not json' } },
    'mg ls': { motions: [] },
    'chat history': { error: { code: 'NOT_LOGGED_IN', message: 'login first' } },
  }))
  const { handler } = mount(fixtures)
  const warns = []
  const warn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    const pv = await call(handler(), 'GET', `/__huasheng/preview?pid=${A}`)
    assert.equal(pv.body.transient, undefined)
    assert.equal(pv.body.login, undefined)
    assert.ok(warns.some((w) => /面板请求出错 \/preview .*BAD_OUTPUT/.test(w)), '记了错误码')
    const chat = await call(handler(), 'GET', `/__huasheng/chat?pid=${A}`)
    assert.equal(chat.body.login, true)
    assert.match(chat.body.error, /hs auth login/)
  } finally { console.warn = warn }
  // 中止、普通 Error 也记原文和类型
  const { errText } = await import('../lib/index.js')
  const abort = new Error('aborted'); abort.name = 'AbortError'; abort.code = 'ABORT_ERR'
  assert.equal(errText(abort), 'aborted（AbortError ABORT_ERR）')
  assert.equal(errText(new TypeError('x is undefined')), 'x is undefined（TypeError）')
  assert.equal(errText(new Error('aborted')), 'aborted')
  assert.equal(errText(new HsError('boom', { code: 'SPAWN' })), 'boom（SPAWN）')
})

test('导出失败：限流、超时记成 transient；自动预览带 auto', async () => {
  const runHs = async () => { throw new HsError('slow', { code: 'RATE_LIMITED' }) }
  const ex = createExporter({ runHs, sleep: async () => {} })
  await ex.start(A, 'r1', { auto: true })
  const v = ex.view(A, 'r1')
  assert.equal(v.transient, true)
  assert.equal(v.auto, true)
  const real = createExporter({ runHs: async () => ({}), sleep: async () => {} })
  await real.start(A, 'r1')
  assert.equal(real.view(A, 'r1').transient, false)
  assert.equal(real.view(A, 'r1').auto, false)
})

test('面板前端：读失败（不论是不是 transient）前几次不显示，连续几分钟读不到才给一行灰字；只有登录问题马上标红', () => {
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  const body = src.slice(src.indexOf('    const PERSIST_FAILS'), src.indexOf('    function useReadFail'))
  const make = new Function('zhErr', `${body}\nreturn { failTracker, STILL_TRYING }`)
  const { failTracker, STILL_TRYING } = make((m) => m)
  const t = failTracker()
  const slow = { transient: true, message: '花生响应太慢' }
  assert.equal(t.fail(slow, 0), null)
  assert.equal(t.fail(slow, 60_000), null)
  assert.equal(t.fail(slow, 120_000), null, '三次但不到三分钟')
  assert.deepEqual(t.fail(slow, 180_000), { text: STILL_TRYING, calm: true })
  t.ok()
  assert.equal(t.fail(slow, 200_000), null, '读到过一次就重新计')
  // 服务端没标 transient 的一次性失败（BAD_OUTPUT、中止、上游 5xx、整理结果时抛的 Error）：也不显示，同样连续几分钟才给灰字
  const odd = { message: '花生暂时出错了，稍后再试' }
  t.ok()
  assert.equal(t.fail(odd, 0), null, '不标红')
  assert.equal(t.fail({ transient: true, message: 'x' }, 90_000), null, '和 transient 的一起计')
  assert.equal(t.fail(odd, 120_000), null)
  assert.deepEqual(t.fail(odd, 180_000), { text: STILL_TRYING, calm: true }, '一直读不到：灰字，不标红')
  t.ok()
  assert.deepEqual(t.fail({ login: true, message: '花生登录已过期' }, 0), { text: '花生登录已过期', calm: false }, '登录问题马上标红')
  assert.equal(t.fail(odd, 1000), null, '登录好了以后的一次失败照样不显示')
  // 状态行：灰字不带「状态刷新失败：」，红字带
  const line = new Function('h', `${src.slice(src.indexOf('    const failLine'), src.indexOf('    /**', src.indexOf('    const failLine')))}\nreturn failLine`)((type, props, ...children) => ({ type, props, children }))
  assert.deepEqual(line({ text: STILL_TRYING, calm: true }, '状态刷新失败：').props.className, 'hs-muted')
  assert.deepEqual(line({ text: STILL_TRYING, calm: true }, '状态刷新失败：').children, [STILL_TRYING])
  assert.equal(line({ text: '花生登录已过期', calm: false }, '状态刷新失败：').props.className, 'hs-err')
  // 读失败后照常重读：只有没登录的不自动重读
  for (const retry of ['if (!e.login && !running) {', 'if (!e.login) timer = setTimeout', 'prefFail(e)\n          if (!e.login) setTimeout']) assert.ok(src.includes(retry), retry)
  // 每个面板读失败的地方都经这一套，不再直接标红
  for (const old of ['`分镜读取失败：${err}`', '`对话读取失败：${err}`', '`状态刷新失败：${err}`', '`读不到偏好：${prefErr}`']) assert.ok(!src.includes(old), old)
})

test('开始制作后弹一次面板：PRODUCING 或 plan confirm 成功时记 producing:<pid>，同一项目后面几轮不换 key', async () => {
  const fixtures = join(dirs.state, 'fake-hs-produce.json')
  await writeFile(fixtures, JSON.stringify({}))
  const { listeners } = mount(fixtures, {})
  const exec = (name, args, callId) => ({ name, arguments: args, callId, agent: { session: { id: 'sess-prod' } } })
  const saved = () => JSON.parse(readFileSync(join(dirs.state, 'sessions.json'), 'utf8')).sessions['sess-prod']
  listeners['tools/result'](exec('mcp__hs__hs_write', { command: 'project create', argv: ['--script', '稿'] }, 'q1'), { isError: false, value: { structuredContent: { pid: A, state: 'PLANNING' } } })
  assert.equal(saved().resultKey, '')
  listeners['tools/result'](exec('mcp__hs__hs_read', { command: 'wait', pid: Number(A) }, 'q2'), { isError: false, value: { structuredContent: { pid: A, state: 'PRODUCING', run_id: 'r1' } } })
  assert.equal(saved().resultKey, `producing:${A}`)
  listeners['tools/result'](exec('mcp__hs__hs_read', { command: 'wait', pid: Number(A) }, 'q3'), { isError: false, value: { structuredContent: { pid: A, state: 'PRODUCING', run_id: 'r2' } } })
  assert.equal(saved().resultKey, `producing:${A}`, '后面几轮还是同一个 key，不会重复弹')
  listeners['tools/result'](exec('mcp__hs__hs_commit', { command: 'plan confirm', pid: Number(B) }, 'q4'), { isError: false, value: { structuredContent: { pid: B, job_status: 'completed' } } })
  assert.equal(saved().resultKey, `producing:${B}`, 'agent 确认成功也弹')
})

test('状态文件：别的进程写的基线读时就能看到；两个进程往同一项目的时间线各追加一条都留下', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hs-state2-'))
  try {
    const file = join(dir, 'sessions.json')
    const a = createStateStore(file)
    const b = createStateStore(file)
    a.set('baselines', '123456789', { spent: 100, at: 1 })
    assert.equal(b.baselines.get('123456789')?.spent, 100, 'B 不用写盘也读到 A 定的基线')
    a.set('actions', '123456789', [{ id: 'a1' }])
    b.set('actions', '123456789', [...(b.actions.get('123456789') || []), { id: 'b1' }])
    const c = createStateStore(file)
    assert.deepEqual(c.actions.get('123456789').map((x) => x.id), ['a1', 'b1'])
    // 两个进程都在旧版本上追加：合并，不互相冲掉
    const d = createStateStore(file)
    const e = createStateStore(file)
    const base = d.actions.get('123456789')
    d.set('actions', '123456789', [...base, { id: 'd1' }])
    e.set('actions', '123456789', [...base, { id: 'e1' }])
    assert.deepEqual(createStateStore(file).actions.get('123456789').map((x) => x.id), ['a1', 'b1', 'd1', 'e1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('媒体代理：只回视频音频和图片、带 nosniff；重定向到坏地址、非 http 不崩；本机地址不连', async () => {
  const { proxyMedia } = await import('../lib/index.js')
  const { createServer, request } = await import('node:http')
  const { lookup } = await import('node:dns')
  let reply = (res) => { res.setHeader('content-type', 'text/html'); res.end('<script>x</script>') }
  const cdn = createServer((req, res) => reply(res, req))
  await new Promise((r) => cdn.listen(0, '127.0.0.1', r))
  const up = `http://127.0.0.1:${cdn.address().port}/a.mp4`
  const open = { check: () => '', lookup }
  const front = createServer((req, res) => proxyMedia(req, res, req.url === '/strict' ? up : up, 0, req.url === '/strict' ? undefined : open))
  await new Promise((r) => front.listen(0, '127.0.0.1', r))
  const get = (path = '/') => new Promise((resolve) => request(`http://127.0.0.1:${front.address().port}${path}`, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => resolve({ s: r.statusCode, h: r.headers, b })) }).end())
  try {
    assert.equal((await get()).s, 502, '网页不当媒体回')
    reply = (res) => { res.setHeader('content-type', 'video/mp4'); res.end('v') }
    const ok = await get()
    assert.equal(ok.s, 200); assert.equal(ok.h['x-content-type-options'], 'nosniff'); assert.match(ok.h['content-security-policy'], /sandbox/)
    reply = (res) => { res.setHeader('content-type', 'application/octet-stream'); res.end('v') }
    assert.equal((await get()).h['content-type'], 'video/mp4', 'octet-stream 按扩展名定类型')
    for (const loc of ['ftp://example.com/x', 'http://[bad']) {
      reply = (res) => { res.statusCode = 302; res.setHeader('location', loc); res.end() }
      assert.equal((await get()).s, 502, loc)
    }
    assert.equal((await get('/strict')).s, 502, '默认规则不连 127.0.0.1')
  } finally { cdn.close(); front.close() }
})

test('路由第一道：本机 Host 才放；有 dsh 连接服务时按它判', async () => {
  const { routeRejection, loopbackHost } = await import('../lib/index.js')
  const req = (host, extra = {}) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { host, ...extra } })
  assert.equal(routeRejection(req('127.0.0.1:18790')), 0)
  assert.equal(routeRejection(req('localhost:5173')), 0)
  assert.equal(routeRejection(req('evil.example:18790')), 403, 'DNS rebinding')
  assert.equal(routeRejection(req('127.0.0.1:18790', { 'sec-fetch-site': 'cross-site' })), 403)
  assert.equal(routeRejection({ socket: { remoteAddress: '10.0.0.2' }, headers: { host: '127.0.0.1' } }), 403)
  assert.equal(routeRejection(req('127.0.0.1:1'), { requestRejection: () => 401 }), 401)
  assert.equal(routeRejection(req('evil.example'), { requestRejection: () => undefined }), 0, '交给 dsh 判')
  assert.equal(loopbackHost('[::1]:80'), true)
})

test('第二轮：IPv6 里嵌 IPv4 的本机、元数据地址也拦；safeFetch 连接时解析出本机地址就失败', async () => {
  const { mediaUrlProblem, safeFetch } = await import('../lib/net.js')
  for (const u of ['http://[::ffff:127.0.0.1]/a', 'http://[::ffff:7f00:1]/a', 'http://[::ffff:a9fe:a9fe]/a', 'http://[::ffff:0:0]/', 'http://[::127.0.0.1]/']) assert.ok(mediaUrlProblem(u), u)
  assert.equal(mediaUrlProblem('http://[::ffff:808:808]/a'), '', '公网地址照放')
  assert.equal(mediaUrlProblem('http://10.1.2.3/a.mp4'), '', '局域网照放')
  await assert.rejects(safeFetch('http://localhost:9/a.mp4'), /本机|EBLOCKED|ECONNREFUSED/)
})

test('第二轮：卡片和面板发的 @ 开头的文字按字面发，不让 hs 读本机文件', async () => {
  const { literal } = await import('../lib/flow.js')
  assert.equal(literal('@/Users/x/.hs/credentials.json'), '@@/Users/x/.hs/credentials.json')
  assert.equal(literal('开始'), '开始')
})
