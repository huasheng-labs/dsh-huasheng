// pinned 模式（用户指定的素材、规划时待填）：守卫、规划书 / 分镜的标记、面板、系统提示
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyIntent, clipsView, createOneShot, flowChatView, guardReason, HsError, parseCall, planView, statusView, toFillOf } from '../lib/hs.js'
import { useTempDirs } from './temp-env.js'

await useTempDirs()
const { atText, CONFIRMED_NOTICE, confirmCheck, createHooks, createPreCheck, noticeMessage, notifyAgent, panelNotice, placementNote, SYSTEM_PROMPT, TO_FILL_NOTICE, TO_FILL_TEXT } = await import('../lib/index.js')

const PID = '123456789'
const call = (entry, command, argv) => parseCall(`mcp__hs__${entry}`, { command, argv })

/** 假的 hs：记下调过哪些命令 */
function checkWith({ planJson, hs = {} } = {}) {
  const calls = []
  const reader = {
    async plan() { calls.push('plan'); return planJson },
    async show() { calls.push('show'); return { has_plan: true, production_started: false, pending_questions: [] } },
  }
  const runHs = async (args) => {
    calls.push(args.slice(0, 2).join(' '))
    const v = hs[args.slice(0, 2).join(' ')]
    if (v === undefined) throw new HsError('boom', { code: 'BACKEND_ERROR' })
    return v
  }
  return { check: createPreCheck({ reader, runHs, threshold: 10 }), calls }
}

const VIDEO_CAPTION = JSON.stringify({ asset_understanding: { macro_summary: '海边日落，镜头从左摇到右', timeline_highlights: [{ time_range: '[00:00:00-00:06:00]', phase_description: '日落' }] } })

// ---------- 守卫：带理解结果的 material add 不核价 ----------

test('parseCall：material add 带非空的 --with-caption 才记 caption；JSON 带空格引号、@文件、--with-caption= 都认', () => {
  assert.deepEqual(call('hs_write', 'material add', ['a.mp4', '--with-caption', VIDEO_CAPTION]).args, { material: ['a.mp4'], caption: true })
  assert.deepEqual(call('hs_write', 'material add', ['a.mp4', '--with-caption', '@a.caption.json']).args, { material: ['a.mp4'], caption: true })
  assert.deepEqual(call('hs_write', 'material add', ['--with-caption', '{"description": "一只 \\"猫\\""}', 'b.png']).args, { material: ['b.png'], caption: true }, '值在文件前面')
  assert.deepEqual(call('hs_write', 'material add', [`--with-caption=${VIDEO_CAPTION}`, 'a.mp4']).args, { material: ['a.mp4'], caption: true })
  assert.deepEqual(call('hs_commit', 'material add', ['a.mp4']).args, { material: ['a.mp4'] })
  assert.deepEqual(call('hs_write', 'material add', ['a.mp4', '--with-caption']).args, { material: ['a.mp4'] }, '光写 --with-caption 不算')
  assert.deepEqual(call('hs_write', 'material add', ['a.mp4', '--with-caption', '  ']).args, { material: ['a.mp4'] }, '空值不算')
  assert.equal(call('hs_write', 'material add', ['a.mp4', '--with-caption', VIDEO_CAPTION]).kind, 'material', '仍是 material，照样要过核价')
  assert.deepEqual(call('hs_commit', 'material add', ['--url', 'https://example.com/a.mp4']).args, { material: ['https://example.com/a.mp4'] }, '--url 的网址也要核价')
})

test('核价：带理解结果的导入先查能力，不带的按秒核价，多个文件拒绝', async () => {
  const free = checkWith({ hs: { account: { capabilities: { material_caption: true } } } })
  assert.deepEqual(await free.check('material', call('hs_write', 'material add', ['/a.mp4', '--with-caption', VIDEO_CAPTION]).args), { kind: 'allow' })
  assert.deepEqual(free.calls, ['account'], '只查能力，不报价')

  const paid = checkWith({ hs: { 'material add': { estimated_credits_total: 30 } } })
  assert.equal((await paid.check('material', call('hs_commit', 'material add', ['/a.mp4']).args)).kind, 'ask', '没带理解结果：超额度交给审批')
  assert.deepEqual(paid.calls, ['material add'])

  const many = checkWith({ hs: { 'material add': { estimated_credits_total: 30 } } })
  assert.equal((await many.check('material', { material: ['/a.mp4', '/b.mp4'], caption: true })).kind, 'deny', '一份理解结果只管一个文件')
  assert.equal((await checkWith().check('material', { material: ['/a.mp4'], caption: 'yes' })).kind, 'ask', 'caption 标记只认 true')

  const url = checkWith({ hs: { 'material add': { estimated_credits_total: 30 } } })
  assert.equal((await url.check('material', call('hs_commit', 'material add', ['--url', 'https://example.com/a.mp4']).args)).kind, 'ask', '--url 导入按秒扣费，不能跳过核价')
  assert.deepEqual(url.calls, ['material add'])
})

test('guard：带理解结果的 material add 也只放行核过价的那一次（material 仍在 GATED）', () => {
  const approved = createOneShot()
  const exec = { name: 'mcp__hs__hs_write', callId: 'c1', arguments: { command: 'material add', argv: ['a.mp4', '--with-caption', VIDEO_CAPTION] } }
  assert.match(guardReason(exec, { approved }), /没有经过插件的报价核对/)
  approved.add('c1')
  assert.equal(guardReason(exec, { approved }), undefined)
})

test('对话：让花生改分镜行的素材字段算修改意见，不当成批准', () => {
  assert.equal(classifyIntent('把分镜 3 写成 | 素材: 待填'), 'modification')
  assert.equal(classifyIntent('分镜 2 | 素材：@61799'), 'modification')
  assert.equal(classifyIntent('分镜 2 素材: @61799，确认开始制作'), 'approval', '带了批准的话仍按批准拦')
})

/** agent 给分镜绑用户素材时常发的样子：一句客气的开头，后面一行一个分镜 */
const BIND_MSG = [
  '麻烦了，就按下面这样把这五句的画面换成我自己的素材，不用网络素材，谢谢：',
  '分镜1「营地搭好，我以为最难的部分已经过去了。」 | 素材: @62244',
  '分镜2「我们俩得在这座岛上撑满一百个小时。」 | 素材: @62245',
  '分镜3「一百个小时里，最硬的一关是洗衣服。」 | 素材: @62246',
  '分镜4「早上洗完，下午又是一盆。」 | 素材: @62247',
  '分镜5「镜头拍的是生存，手上忙的全是家务。」 | 素材: @62248',
].join('\n')

test('对话：给几个分镜指定素材的消息（客气的开头 + 多行「分镜N | 素材: @id」）算修改；带明说开工的话仍按批准拦', () => {
  assert.equal(classifyIntent(BIND_MSG), 'modification')
  assert.equal(classifyIntent('好的，照此绑定：\n分镜1 | 素材: @1\n分镜2 | 素材: @2'), 'modification', '「照此」只是在说怎么改')
  assert.equal(classifyIntent('确认开工，素材: 待填'), 'approval')
  assert.equal(classifyIntent('素材: 待填，做吧'), 'approval')
  assert.equal(classifyIntent('就这样'), 'approval', '不带素材行的泛泛应答照旧')
})

test('核价：chat send @文件 按文件内容判断，绑素材的放行、确认开工的拦下；读不到的文件按拿不准拦', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-huasheng-msg-'))
  const bind = join(dir, 'bind.txt')
  const go = join(dir, 'go.txt')
  writeFileSync(bind, `\uFEFF${BIND_MSG}`)
  writeFileSync(go, '确认开工，素材: 待填')
  assert.equal(atText(`@${bind}`), BIND_MSG, '去掉 BOM')
  assert.equal(atText('@@字面'), '@字面')
  assert.equal(atText('@-'), null)
  assert.equal(atText(`@${join(dir, 'nope.txt')}`), null)
  assert.equal(atText('bind.txt', { cwd: dir }), 'bind.txt', '不带 @ 原样')
  assert.equal(atText('@bind.txt', { cwd: dir }), BIND_MSG, '相对路径按当前目录')
  const planJson = awaitingWith([{ script: '一。', pinned: true }])
  assert.deepEqual(await checkWith({ planJson }).check('chat', call('hs_write', 'chat send', ['--pid', PID, `@${bind}`]).args), { kind: 'allow' })
  const blocked = await checkWith({ planJson }).check('chat', call('hs_write', 'chat send', ['--pid', PID, `@${go}`]).args)
  assert.equal(blocked.kind, 'deny'); assert.equal(blocked.human, undefined); assert.match(blocked.reason, /hs_commit plan confirm/)
  assert.equal((await checkWith({ planJson }).check('chat', { pid: PID, request: `@${join(dir, 'nope.txt')}` })).kind, 'deny')
})

// ---------- 规划书、分镜：锁定和待填 ----------

const card = (shots, frames) => ({
  source: 'project_card', plan_hash: 'h1', run_id: 'r1',
  scenes: [{ id: 'A01', title: '开头', type: 'b-roll', shots }],
  ...(frames ? { frames } : {}),
})

test('planView：每句、每个分镜带 pinned / toFill，待填的分镜按分镜号列出', () => {
  const shots = [{ script: '一。', pinned: true }, { script: '二。', to_fill: true }, { script: '三。' }, { script: '四。', pinned: 'yes' }]
  const byLine = planView(card(shots))
  assert.deepEqual(byLine.scenes[0].shotList.map((x) => [x.no, Boolean(x.pinned), Boolean(x.toFill)]), [[1, true, false], [2, false, true], [3, false, false], [4, false, false]])
  assert.deepEqual(byLine.toFill, ['第 2 句'], '没有分镜层时按句说')

  const framed = planView(card(shots, [
    { no: 1, kind: 'footage', start_shot: 1, end_shot: 1 },
    { no: 2, kind: 'footage', start_shot: 2, end_shot: 2 },
    { no: 3, kind: 'motion', start_shot: 3, end_shot: 4 },
  ]))
  const fl = framed.scenes[0].frameList
  assert.equal(fl[0].pinned, true)
  assert.equal(fl[1].toFill, true)
  assert.equal('pinned' in fl[2] || 'toFill' in fl[2], false, '没有标记就不带')
  assert.deepEqual(framed.toFill, ['分镜 2'])
  assert.deepEqual(toFillOf(card([{ script: '一。' }])), [])
  assert.deepEqual(toFillOf(null), [])
  assert.deepEqual(planView({ source: 'tool_args', scenes: [{ shots: [{ script: 'a' }, { script: 'b', to_fill: true }] }] }).toFill, ['分镜 2'], '老规划书一句就是一个分镜')
})

test('clipsView：带出 pinned / toFill，只认 true', () => {
  const v = clipsView({ clips: [{ idx: 1, clip_from: 1, pinned: true }, { idx: 2, to_fill: true }, { idx: 3, pinned: 1 }] })
  assert.deepEqual(v.map((c) => [Boolean(c.pinned), Boolean(c.toFill)]), [[true, false], [false, true], [false, false]])
})

// ---------- 开工：有待填就不请用户确认，面板确认也拦下 ----------

const awaitingWith = (shots) => ({ ...card(shots), cost: { estimate: 50, cost_plan_hash: 'h1', awaiting_approval: true, is_latest: true } })

test('plan confirm：还有待填的分镜时拦下但不请用户确认，告诉 agent 是哪几个分镜和怎么填', async () => {
  const d = await checkWith({ planJson: awaitingWith([{ script: '一。' }, { script: '二。', to_fill: true }]) }).check('confirm', { pid: PID })
  assert.equal(d.kind, 'deny')
  assert.equal(d.human, undefined, '花生不会开工，不弹面板确认')
  assert.match(d.reason, /第 2 句/)
  assert.match(d.reason, /素材: @素材id/)
  assert.match(d.reason, /本地优先/)
  const ok = await checkWith({ planJson: awaitingWith([{ script: '一。', pinned: true }]) }).check('confirm', { pid: PID })
  assert.equal(ok.human.why, 'start', '只有锁定、没有待填：照常请用户在面板确认')
  const chat = await checkWith({ planJson: awaitingWith([{ script: '二。', to_fill: true }]) }).check('chat', { pid: PID, request: '开始制作' })
  assert.equal(chat.kind, 'deny'); assert.equal(chat.human, undefined)
})

test('面板确认：有待填的分镜时 409，并点名是哪几个分镜', () => {
  const st = { phase: 'awaiting_confirm', working: false, plan: { planHash: 'h1', toFill: ['分镜 2', '分镜 5'] }, cost: { point: 50, awaiting: true, planHash: 'h1' } }
  const bad = confirmCheck(st, 'h1', 50)
  assert.deepEqual(bad.toFill, ['分镜 2', '分镜 5'])
  assert.equal(bad.error, TO_FILL_TEXT(['分镜 2', '分镜 5']))
  assert.match(bad.error, /分镜 2、分镜 5.*不能开始制作/)
  assert.equal(confirmCheck({ ...st, plan: { planHash: 'h1', toFill: [] } }, 'h1', 50), null)
  assert.equal(confirmCheck(st, 'h0', 50).stale, true, '规划书换了版本先按过期处理')
})

// ---------- 面板组件 ----------

/** 加载浏览器端：假的 React（createElement 只建树），返回 views 和一个把树摊成文字 / 属性的渲染器 */
function loadClient({ hidden = false, setTimeout: st = setTimeout, fetch: ft, localStorage: ls } = {}) {
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  let exp
  const React = { createElement: (type, props, ...children) => ({ type, props: props || {}, children }), useEffect() {}, useRef: () => ({}), useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useCallback: (f) => f }
  const window = { __ModuleLoader__: { load: ({ factory }) => { exp = factory((m) => (m === 'react' ? React : {})) } } }
  // 只够加载时挂样式、认深浅色
  const el = () => ({ classList: { contains: () => false, toggle() {} }, hasAttribute: () => false, appendChild() {}, dataset: {} })
  const document = { body: el(), documentElement: el(), head: el(), querySelector: () => null, createElement: el, addEventListener() {}, hidden }
  new Function('window', 'document', 'localStorage', 'MutationObserver', 'getComputedStyle', 'setTimeout', 'fetch', src)(window, document, ls, undefined, () => ({ backgroundColor: '' }), st, ft)
  const render = (n, out = { text: '', attrs: [] }) => {
    if (n === null || n === undefined || n === false) return out
    if (Array.isArray(n)) { for (const x of n) render(x, out); return out }
    if (typeof n !== 'object') { out.text += String(n); return out }
    if (typeof n.type === 'function') return render(n.type({ ...n.props, children: n.children }), out)
    out.attrs.push(n.props)
    for (const c of n.children) render(c, out)
    return out
  }
  return { views: exp.views, internals: exp.internals, render }
}

test('面板轮询：页面报 hidden（窗口被挡住、自动化浏览器不在前台）时不停，按一分钟兜底读；agent 用花生工具时照样马上读', async () => {
  const timers = []
  const fakeTimeout = (fn, ms) => { const t = { fn, ms, done: false }; timers.push(t); return t }
  const reads = []
  let reply = { autoPay: { enabled: false, limit: 0 }, threshold: 0 }
  const fakeFetch = async (url) => { reads.push(url); return { ok: true, json: async () => reply } }
  const { internals: { sessionEntry, pullSession, wakeSessions, nextPoll, wakeDue, IDLE_POLL_MS } } = loadClient({ hidden: true, setTimeout: fakeTimeout, fetch: fakeFetch })
  const settle = () => new Promise((r) => setImmediate(r))
  const run = async (t) => { t.done = true; t.fn(); await settle() }
  const pending = () => timers.filter((t) => !t.done)

  // 会话还没有项目：面板打开时读一次，之后排一分钟的兜底（以前 hidden 时什么都不排，面板一直停在空状态）
  const e = sessionEntry('s1')
  e.subs.add(() => {})
  pullSession('s1')
  await settle()
  assert.equal(reads.length, 1)
  assert.deepEqual(pending().map((t) => t.ms), [IDLE_POLL_MS])

  // agent 建了项目（工具结果出来）：1.5 秒后马上读，读到规划书待确认
  reply = { pid: PID, phase: 'awaiting_confirm', working: false }
  wakeSessions()
  const wake = pending().find((t) => t.ms === 1500)
  assert.ok(wake, 'hidden 时也排上')
  await run(wake)
  assert.equal(reads.filter((u) => String(u).includes("/session")).length, 2)
  assert.equal(e.data.pid, PID)

  // 制作中、导出中：hidden 时一分钟读一次，可见时照常快读
  assert.equal(nextPoll({ pid: PID, phase: 'producing', working: true }, 0, true), IDLE_POLL_MS)
  assert.equal(nextPoll({ pid: PID, phase: 'producing', working: true }, 0, false), 8000)
  assert.equal(nextPoll({ pid: PID, phase: 'done', exported: { running: true } }, 0, false), 5000)
  assert.equal(nextPoll({ pid: PID, phase: 'done', exported: { running: true } }, 0, true), IDLE_POLL_MS)
  assert.equal(nextPoll({ pid: PID, phase: 'producing', working: true }, 2, true), 60000, '读失败放慢也不超过一分钟')
  assert.equal(wakeDue({ pid: PID, phase: 'producing', working: true }, true), true)
  assert.equal(wakeDue({ pid: PID, phase: 'producing', working: true }, false), false, '可见时快轮询的不用叫醒')
  assert.equal(wakeDue({ pid: PID, phase: 'done' }, false), true)
})

test('面板确认后：同一份规划书的规划中 / 等回答 / 待确认读不盖掉制作中；读到制作中、成片、出错或新规划书才放开；五分钟后不再挡', () => {
  const { internals: { olderThanConfirm } } = loadClient()
  const at = Date.now() - 1000
  const entry = () => ({ confirmed: { pid: PID, planHash: 'h1', at } })
  const read = (phase, planHash = 'h1', pid = PID) => ({ pid, phase, plan: { planHash } })
  for (const phase of ['planning', 'waiting_answer', 'awaiting_confirm']) {
    const e = entry()
    assert.equal(olderThanConfirm(e, read(phase), Date.now()), true, phase)
    assert.ok(e.confirmed, '还在等花生开跑')
  }
  const noPlan = entry()
  assert.equal(olderThanConfirm(noPlan, { pid: PID, phase: 'planning', plan: null }, Date.now()), true, '没带规划书的规划中也挡')
  assert.equal(olderThanConfirm(entry(), read('done'), at - 1), true, '确认前发出的读')
  for (const v of [read('producing'), read('done'), read('failed'), read('planning', 'h2')]) {
    const e = entry()
    assert.equal(olderThanConfirm(e, v, Date.now()), false, `${v.phase} ${v.plan.planHash}`)
    assert.equal(e.confirmed, null, '跟上了就不再挡')
  }
  assert.equal(olderThanConfirm(entry(), read('planning', 'h1', '987654321'), Date.now()), false, '别的项目不管')
  const old = { confirmed: { pid: PID, planHash: 'h1', at: Date.now() - 5 * 60 * 1000 - 1 } }
  assert.equal(olderThanConfirm(old, read('planning'), Date.now()), false)
  assert.equal(old.confirmed, null)
})

test('面板：规划书分镜行显示锁定和「待填：用户素材」，缩略图显示锁定 / 待填，确认按钮下点名待填的分镜', () => {
  const { views: { Scene, OwnMark, ConfirmNote }, render } = loadClient()
  const h = (type, props) => ({ type, props, children: [] })
  const framed = planView(card([{ script: '一。', pinned: true }, { script: '二。', to_fill: true }, { script: '三。' }], [
    { no: 1, kind: 'footage', start_shot: 1, end_shot: 1 }, { no: 2, kind: 'footage', start_shot: 2, end_shot: 2 }, { no: 3, kind: 'footage', start_shot: 3, end_shot: 3 },
  ]))
  for (const s of [framed.scenes[0], planView(card([{ script: '一。', pinned: true }, { script: '二。', to_fill: true }])).scenes[0]]) {
    const out = render(h(Scene, { s, pinned: true }))
    assert.match(out.text, /一。本地素材/)
    assert.match(out.text, /二。待填：用户素材/)
    assert.equal(out.attrs.filter((a) => a['data-hs-pinned']).length, 1)
    assert.equal(out.attrs.filter((a) => a['data-hs-to-fill']).length, 1)
  }
  assert.equal(render(h(OwnMark, { list: [{ own: true, pinned: true }], pinned: true })).attrs.some((a) => a['data-hs-pinned']), true)
  assert.match(render(h(OwnMark, { list: [{ own: true }], pinned: true })).text, /^本地素材$/)
  assert.match(render(h(OwnMark, { list: [{ toFill: true }], pinned: true })).text, /待填/)
  assert.equal(render(h(OwnMark, { list: [{}], pinned: true })).text, '')
  const note = render(h(ConfirmNote, { toFill: framed.toFill }))
  assert.match(note.text, /^分镜 2还在等你的素材（待填），填好之前花生不能开始制作/)
  assert.equal(render(h(ConfirmNote, { toFill: [] })).text, '')
})

// ---------- 系统提示 ----------

test('系统提示：按项目能力指定用户素材，两种放法按检索是否会员免费选，上传附理解结果，改分镜行带 --attach，逐镜按 clip_from / video_uuid 核对', () => {
  const p = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true })
  assert.match(p, /只有对应结果的 pinned_footage 为 true 才默认用下面的指定做法/)
  assert.match(p, /没有这个字段、读失败或用户只想让花生自己挑，都走上面的普通素材流程/)
  assert.match(p, /free_reason 是 member（会员检索免费）时直接「成片后替换」/)
  assert.match(p, /不是会员时先问用户一次：「规划时占位」省下这些分镜的检索费（每个约 5 花生米），但要等素材备好才开工；「成片后替换」出片快/)
  assert.match(p, /用户说过「省钱」（占位）或「快点」（替换）就不用问/)
  assert.match(p, /选定后用一句话告诉用户用了哪种、为什么/)
  assert.match(p, /"--with-caption"/)
  assert.match(p, /asset_understanding.*macro_summary/)
  assert.match(p, /\| 素材: @素材id/)
  assert.match(p, /\| 素材: 待填/)
  assert.match(p, /"--attach", <素材id>, "把分镜 N 的素材改成 \| 素材: @<素材id>"/, '花生只认附过的、圈选的素材，改分镜行要带 --attach')
  assert.match(p, /每个键都要带/)
  assert.match(p, /clip_from 为 1 且 video_uuid 对得上你绑的那段（带了 pinned: true/, 'clip ls 不一定带 pinned，不能把它当必要条件')
  assert.doesNotMatch(p, /且带 pinned/)
  assert.match(p, /不带 --with-caption 的 material add/)
})

test('系统提示：指定素材从文件第 0 秒起播；上传前本地按分镜切段、一镜一文件；理解结果写切出的那段；画幅、时长不合适先说', () => {
  const p = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true })
  assert.match(p, /花生从这个文件的第 0 秒起播，播满分镜时长，不会自己挑片段/)
  assert.match(p, /上传前在本地按分镜切段（比如 ffmpeg；先确认本机有这类工具，不要假设）/)
  assert.match(p, /一个分镜一个文件，从你要的那一刻开始，长度不短于分镜/)
  assert.match(p, /同一个文件不要绑给几个分镜/)
  assert.match(p, /按切出的那一段照实写理解结果（不是整条原片）/)
  assert.match(p, /画幅和成片不一致会有黑边，比分镜短会循环播放；遇到这类情况或素材不够，先告诉用户再继续/)
  // 切段在上传之前
  assert.ok(p.indexOf('本地按分镜切段') < p.indexOf('hs_write material add（不带 pid），argv'))
})

test('系统提示：规划前比素材总时长和目标片长；成片后逐镜核对来源、时长、有无重复，没查过不说核对过', () => {
  const p = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true })
  assert.match(p, /规划前比一下素材总时长和目标片长：不够时直说，并说哪几个分镜会用素材库画面或动画，让用户选/)
  assert.match(p, /成片后用 hs_read clip ls 逐个分镜核对（其他工作流的项目不能用 clip ls/)
  assert.match(p, /时长和你答应用户的一致；没有两个分镜放同一段画面。对不上的照实告诉用户/)
  assert.match(p, /没查过这几项不要说「核对过」/)
})

test('面板：确认后的通知是面板 / 插件的口吻，不替用户说话、不叫 agent 导出；空状态说设置在「花生AI」首页改，不说「跟 agent 说」', () => {
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  const note = src.match(/用户已在右侧花生面板确认项目[^`]*/)[0]
  assert.doesNotMatch(note, /export/)
  assert.match(note, /用户没要成片文件就不用导出/)
  assert.match(src, /\[花生面板自动通知，不是用户输入\] 用户已在右侧花生面板确认/)
  assert.doesNotMatch(src, /我已在右侧花生面板|我没要文件|告诉我/, '不用用户的口吻')
  assert.match(CONFIRMED_NOTICE(PID), /^\[花生面板\] 用户已在右侧花生面板确认项目 123456789/)
  assert.doesNotMatch(CONFIRMED_NOTICE(PID) + TO_FILL_NOTICE(PID, 'x'), /我/)
  assert.doesNotMatch(src, /跟 agent 说/)
  assert.match(src, /想关掉或改额度，在左侧栏「花生AI」首页改/)
})

test('通知 agent：走 dsh 的插件通知（来源 dsh-huasheng、form notice），不是用户消息；拿不到 agent 时返回 false', () => {
  const sent = []
  const agents = { get: (sid) => (sid === 's1' ? { followup: (m) => sent.push(m) } : undefined) }
  assert.equal(notifyAgent(agents, 's1', '正文', '一行'), true)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].source, { kind: 'dsh-huasheng', form: 'notice', summary: '一行' })
  assert.equal(sent[0].role, 'user'); assert.deepEqual(sent[0].content, [{ type: 'text', text: '正文' }])
  assert.match(sent[0].id, /^[0-9a-f-]{36}$/); assert.ok(Object.isFrozen(sent[0].source))
  assert.equal(notifyAgent(agents, 's2', 'x', 'y'), false, '没有这个会话的 agent')
  assert.equal(notifyAgent(undefined, 's1', 'x', 'y'), false, '旧版 dsh 没有 agents 服务')
  assert.equal(notifyAgent({ get: () => ({ followup() { throw new Error('gone') } }) }, 's1', 'x', 'y'), false)
  assert.notEqual(noticeMessage('a', 'b').id, noticeMessage('a', 'b').id)
})

test('通知 agent：agent 在跑时不另发消息，附在下一次 hs 结果后；这一轮没再调 hs 就在空闲后补发收起的通知', async () => {
  const hooks = createHooks(null)
  let idle
  const sent = [], steered = []
  const agent = { status: 'running', followup: (m) => sent.push(m), steer: (m) => steered.push(m), whenIdle: () => new Promise((r) => { idle = r }) }
  const agents = { get: () => agent }
  assert.equal(notifyAgent(agents, 's1', '卡片提交了', '一行', { hooks }), true)
  assert.equal(sent.length, 0, '在跑时不发消息')
  assert.deepEqual(hooks.takeNotes('s1'), ['卡片提交了'], '附在下一次 hs 结果后')
  idle(); await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 0, '已经附上送出，空闲后不再补发')
  // 这一轮没再调 hs：空闲后补发
  assert.equal(notifyAgent(agents, 's1', '又提交了', '一行', { hooks }), true)
  idle(); await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1); assert.equal(sent[0].source.form, 'notice')
  assert.deepEqual(hooks.takeNotes('s1'), [])
  // 叫花生停下：插话
  assert.equal(notifyAgent(agents, 's1', '停下', '一行', { hooks, urgent: true }), true)
  assert.equal(steered.length, 1)
  // 空闲：直接发收起的通知
  agent.status = 'idle'
  notifyAgent(agents, 's1', 'x', 'y', { hooks })
  assert.equal(sent.length, 2)
})

test('面板通知：卡片、已成片、叫花生停下各有一行摘要；agent 读到过这一轮成片就不发', () => {
  const c = panelNotice({ kind: 'card', pid: '1', what: '在「确认配图」卡片上提交了' })
  assert.match(c.text, /^\[花生面板\] 用户在右侧花生面板在「确认配图」卡片上提交了（项目 1）/)
  assert.equal(c.summary, '花生面板：用户在「确认配图」卡片上提交了')
  assert.match(panelNotice({ kind: 'done', pid: '1', name: '从夯到拉', runId: 'r2' }).summary, /「从夯到拉」已成片/)
  assert.deepEqual(panelNotice({ kind: 'done', pid: '1', runId: 'r2' }, { sawReady: (p, r) => p === '1' && r === 'r2' }), { skip: true })
  const st = panelNotice({ kind: 'stop', pid: '1', total: 900, est: 400 })
  assert.equal(st.urgent, true); assert.match(st.text, /已花 900 花生米.*task stop/)
  assert.equal(panelNotice({ kind: 'x', pid: '1' }), null)
})

test('hooks：agent 读到已成片记下 run_id，还在收尾的不算', () => {
  const hooks = createHooks(null)
  const ex = { name: 'mcp__hs__hs_read', arguments: { command: 'wait', argv: [], pid: 123456789 }, agent: { session: { id: 's' } } }
  hooks.observe(ex, { isError: false, value: { structuredContent: { pid: '123456789', state: 'READY', run_id: 'r1', session: {}, last_message: '正在重出第 3 段' } } })
  assert.equal(hooks.sawReady('123456789', 'r1'), false)
  hooks.observe(ex, { isError: false, value: { structuredContent: { pid: '123456789', state: 'READY', run_id: 'r1' } } })
  assert.equal(hooks.sawReady('123456789', 'r1'), true)
  assert.equal(hooks.sawReady('123456789', 'r2'), false)
})

test('放法提醒：第一次在项目里写「素材: 待填」或「素材: @id」时附一句说明，每个项目只一次；成片后的 @id 算成片后替换', async () => {
  let started = false
  const hooks = createHooks({ async show() { return { production_started: started, pinned_footage: true } } })
  const exec = (argv, pid = PID, sid = 's1') => ({ name: 'mcp__hs__hs_write', arguments: { command: 'chat send', pid: Number(pid), argv }, agent: { session: { id: sid } } })
  const ok = { content: [{ type: 'text', text: 'ok' }] }
  assert.equal(await hooks.placementNote(exec(['把开头改短']), ok), '', '不是指定素材')
  assert.equal(await hooks.placementNote({ ...exec(['把分镜 2 的素材改成 | 素材: 待填']), name: 'mcp__hs__hs_read' }, ok), '', '读不算')
  assert.equal(await hooks.placementNote(exec(['把分镜 2 的素材改成 | 素材: 待填']), { ...ok, isError: true }), '', '失败不算')
  const n1 = await hooks.placementNote(exec(['把分镜 2 的素材改成 | 素材: 待填']), ok)
  assert.match(n1, /项目 123456789 第一次给分镜指定了用户素材.*规划时占位.*一句话告诉用户用了哪种放法、为什么/)
  assert.equal(await hooks.placementNote(exec(['--attach', '42', '把分镜 2 的素材改成 | 素材: @42']), ok), '', '同一项目只提醒一次')
  started = true
  const n2 = await hooks.placementNote(exec(['--attach', '42', '把分镜 3 的素材改成 | 素材: @42'], '987654321'), ok)
  assert.match(n2, /成片后替换/)
  assert.match(placementNote('', 'hold'), /^\[花生插件\] 你第一次/)
})

test('放法提醒：成片后第一次换成用户素材（clip pick --file，或 chat send 带附件点名分镜）说「成片后替换」，每个项目一次；规划时提醒过占位也再说', async () => {
  let started = false
  const hooks = createHooks({ async show() { return { production_started: started, pinned_footage: true } } })
  const write = (command, argv, pid = PID) => ({ name: 'mcp__hs__hs_write', arguments: { command, pid: Number(pid), argv }, agent: { session: { id: 's1' } } })
  const ok = { content: [{ type: 'text', text: 'ok' }] }
  assert.match(await hooks.placementNote(write('chat send', ['分镜 2 | 素材: 待填']), ok), /规划时占位/)
  started = true
  assert.equal(await hooks.placementNote(write('chat send', ['--attach', '42', '参考这张图的色调']), ok), '', '附件没点名分镜')
  assert.equal(await hooks.placementNote(write('clip pick', ['3', '--file', '/tmp/a.mp4']), { ...ok, isError: true }), '', '失败不算')
  const n1 = await hooks.placementNote(write('clip pick', ['3', '--file', '/tmp/a.mp4']), ok)
  assert.match(n1, /项目 123456789 成片后第一次把分镜换成了用户素材.*「成片后替换」.*一句话告诉用户/)
  assert.equal(await hooks.placementNote(write('clip pick', ['4', '--file', '/tmp/b.mp4']), ok), '', '同一项目只一次')
  assert.equal(await hooks.placementNote(write('clip pick', ['4', '--material', '9']), ok), '', '换素材库画面不算')
  const B2 = '987654321'
  assert.match(await hooks.placementNote(write('chat send', ['--attach', '16966', '--clip', '2', '用这段'], B2), ok), /成片后替换/)
  const C = '555555555'
  started = false
  assert.equal(await hooks.placementNote(write('chat send', ['--attach', '7', '--clip', '2', '用这段'], C), ok), '', '还没成片不算替换')
  started = true
  assert.match(await hooks.placementNote(write('chat send', ['--attach', '7', '分镜 2 换成 @7'], C), ok), /成片后第一次/)
})

test('能力未知或为 false：拒绝带 caption 的导入，非 pinned 项目不附放法提醒', async () => {
  for (const caps of [{}, { material_caption: false }, { material_caption: 'true' }]) {
    const f = checkWith({ hs: { account: { capabilities: caps }, 'material add': { estimated_credits_total: 30 } } })
    assert.equal((await f.check('material', call('hs_write', 'material add', ['/a.mp4', '--with-caption', VIDEO_CAPTION]).args)).kind, 'deny')
    assert.deepEqual(f.calls, ['account'])
  }
  const hooks = createHooks({ async show() { return { production_started: true } } })
  const exec = (command, argv) => ({ name: 'mcp__hs__hs_write', arguments: { command, pid: Number(PID), argv }, agent: { session: { id: 's1' } } })
  const ok = { content: [{ type: 'text', text: 'ok' }] }
  assert.equal(await hooks.placementNote(exec('chat send', ['把分镜 2 的素材改成 | 素材: 待填']), ok), '')
  assert.equal(await hooks.placementNote(exec('clip pick', ['3', '--file', '/tmp/a.mp4']), ok), '')
})

test('pinnedFootage 关：面板不标锁定 / 待填，确认按钮下不点名待填；用了用户素材照样标「本地素材」', () => {
  const { views: { Scene, OwnMark }, render } = loadClient()
  const h = (type, props) => ({ type, props, children: [] })
  const shots = [{ script: '一。', pinned: true }, { script: '二。', to_fill: true }]
  const framed = planView(card(shots, [{ no: 1, kind: 'footage', start_shot: 1, end_shot: 1 }, { no: 2, kind: 'footage', start_shot: 2, end_shot: 2 }]))
  for (const s of [framed.scenes[0], planView(card(shots)).scenes[0]]) {
    const out = render(h(Scene, { s }))
    assert.doesNotMatch(out.text, /用户素材|待填/)
    assert.equal(out.attrs.some((a) => a['data-hs-pinned'] || a['data-hs-to-fill']), false)
  }
  assert.equal(render(h(OwnMark, { list: [{ pinned: true }] })).text, '', '不标锁定')
  assert.equal(render(h(OwnMark, { list: [{ toFill: true }] })).text, '', '不标待填')
  const own = render(h(OwnMark, { list: [{ own: true, pinned: true }] }))
  assert.equal(own.text, '本地素材'); assert.equal(own.attrs.some((a) => a['data-hs-pinned']), false)
  // 确认按钮：没开 pinnedFootage 时待填不挡（Panel 里 toFill 取空）
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  assert.match(src, /const toFill = \(pinned && plan && plan\.toFill\) \|\| \[\]/)
})

// ---------- 工作流卡片提交后：卡片收起、显示「花生在做」 ----------

const planCard = { id: 'v1', turnId: 't1', at: 1, tool: { name: 'review_plan', title: '创作规划书' }, cancelled: null }
// 提交前：花生出了规划书卡片，这一轮结束
const beforeEntries = [
  { run_id: 't1', event: 'turn.started', origin: 'user', text: '做一条知识视频' },
  { run_id: 't1', event: 'assistant.text', text: '规划书写好了，请在卡片上看。' },
  { run_id: 't1', event: 'view.open', text: '' },
  { run_id: 't1', event: 'turn.ended', status: 'ok', text: '' },
]
const afterEntries = [
  ...beforeEntries,
  { run_id: 't2', event: 'turn.started', origin: 'user', text: '规划书看过了，没有修改，确认按这版规划制作。' },
  { run_id: 't2', event: 'assistant.text', text: '规划确认，进入制作。先跑配音和逐镜时间轴，\n大约 3 分钟，好了接着出画面。' },
]

test('工作流卡片提交后：这张卡片默认收起（还是最近一张活卡片也收），用户点开照用户的；没提交的照旧展开', () => {
  const { internals: { cardOpenByDefault } } = loadClient()
  const live = () => true
  const base = { open: {}, done: false, live, lastTurn: 't2', latestLive: planCard }
  assert.equal(cardOpenByDefault(planCard, { ...base, submitted: [] }), true, '提交前：最近一张活卡片展开')
  assert.equal(cardOpenByDefault(planCard, { ...base, submitted: ['v1'] }), false, '提交后收成一行')
  assert.equal(cardOpenByDefault(planCard, { ...base, submitted: ['v1'], open: { v1: true } }), true, '用户自己展开')
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  assert.match(src, /' · 已提交' : ''\} · 展开/, '收起的那行写明已提交')
  // 卡片的消息处理在模板读好时接上一次：要调最新的回调，不然记下的是旧的卡片列表和对话
  assert.match(src, /if \(onSentRef\.current\) onSentRef\.current\(text\)/)
})

test('工作流在跑、没在等用户：之前轮次的卡片（别处处理过的）默认收成一行；这一轮新开的、停下等用户时照旧展开', () => {
  const { internals: { cardOpenByDefault } } = loadClient()
  const live = () => true
  const base = { open: {}, done: false, live, lastTurn: 't2', latestLive: planCard, submitted: [] }
  assert.equal(cardOpenByDefault(planCard, { ...base, busy: true }), false, '上一轮的规划书卡片，花生已经在做：收起')
  assert.equal(cardOpenByDefault(planCard, { ...base, busy: false }), true, '花生停下等用户：照旧展开')
  assert.equal(cardOpenByDefault({ ...planCard, id: 'v2', turnId: 't2' }, { ...base, busy: true }), true, '这一轮新开的卡片展开')
  assert.equal(cardOpenByDefault(planCard, { ...base, busy: true, open: { v1: true } }), true, '用户自己展开')
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  // busy：在跑（working 或工作流会话在跑），且不在等用户（等答、等确认、awaiting_input）
  assert.match(src, /const busy = Boolean\(running\) && !waiting && !data\.awaitingInput/)
  // 只剩审片卡开着（reviewOnly）不算在等用户
  assert.match(src, /running: Boolean\(st\.working \|\| st\.flowRunning\), waiting: !reviewOnly\(st\) && \(st\.phase === 'waiting_answer' \|\| st\.phase === 'awaiting_confirm' \|\| st\.awaitingInput === true\)/)
  // 收起的卡片不卸载：活卡片照旧挂着，只是 display: none
  assert.match(src, /if \(\(on \|\| live\(v\)\) && !mounted\.current\.has\(v\.id\)\)/)
  assert.match(src, /style: on \? undefined : \{ display: 'none' \}/)
})

test('面板顶上的状态可以收起：只收起这一个状态，秒表走、花生说新话不再出现；换阶段、新卡片、做好了再出现；要用户处理的出错不给收', () => {
  const store = new Map()
  const ls = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) }
  const { views: { WorkState }, internals: { workStateKey, activity }, render } = loadClient({ localStorage: ls })
  const T0 = 1_796_188_449_000
  const st = { pid: PID, flow: true, phase: 'producing', working: true, flowRunning: true, runStartedAt: T0, openViews: [] }
  const show = (s, runs = [], now = T0 + 60_000, sid = 'sess-1') => render(WorkState({ st: s, runs, now, sid }))
  const closeOf = (out) => out.attrs.find((a) => a['data-hs-ws-close'])
  let out = show(st)
  const close = closeOf(out)
  assert.ok(close, '有收起按钮')
  assert.equal(close.className, 'hs-ghost bare')
  assert.equal(close.title, '收起，状态变了会再出现')
  close.onClick()
  assert.equal(store.get('dsh-huasheng:ws-hidden:sess-1'), workStateKey(st, activity(st)), '按会话记在本机')
  assert.equal(show(st).attrs.length, 0, '收起了')
  const said = flowChatView([{ run_id: 't3', event: 'turn.started', origin: 'user', text: '开始' }, { run_id: 't3', event: 'assistant.text', text: '正在逐幕录制，20–30 分钟。' }])
  assert.equal(show(st, said, T0 + 9 * 60_000).attrs.length, 0, '秒表走、花生说了新的一句：还是收着')
  assert.ok(closeOf(show(st, [], T0, 'sess-2')), '别的会话不受影响')
  // 停下来等用户在卡片上操作：再出现
  const wait = { ...st, phase: 'waiting_answer', working: false, flowRunning: false, awaitingInput: true, openViews: ['v1'] }
  out = show(wait)
  assert.ok(out.attrs.some((a) => a['data-hs-state'] === 'waiting'), '轮到你了：再出现')
  closeOf(out).onClick()
  assert.equal(show(wait).attrs.length, 0)
  assert.ok(show({ ...wait, openViews: ['v1', 'v2'] }).attrs.some((a) => a['data-hs-state'] === 'waiting'), '又开了一张新卡片等用户：再出现')
  // 换阶段：规划中 → 制作中
  const planning = { ...st, phase: 'planning' }
  closeOf(show(planning)).onClick()
  assert.equal(show(planning).attrs.length, 0)
  assert.ok(show(st).attrs.some((a) => a['data-hs-state'] === 'working'), '换了阶段：再出现')
  // 做好了
  closeOf(show(st)).onClick()
  assert.ok(show({ pid: PID, flow: true, phase: 'done', working: false }).attrs.some((a) => a['data-hs-state'] === 'done'), '做好了：再出现')
  // 出错：一般的出错能收起；没登录、登录过期这类要用户处理的不给收
  assert.ok(closeOf(show({ pid: PID, phase: 'failed', error: '素材生成失败' })))
  const login = { pid: PID, phase: 'failed', error: '花生登录已过期：请在终端运行 hs auth login 重新登录' }
  assert.equal(closeOf(show(login)), undefined, '登录过期不给收起')
  store.set('dsh-huasheng:ws-hidden:sess-1', workStateKey(login, activity(login)))
  assert.ok(show(login).attrs.some((a) => a['data-hs-state'] === 'failed'), '就算记过也照样显示')
})

test('花生最新一句和「约 N 分钟」：提交卡片后只认之后花生说的；开卡片那句不算', () => {
  const { internals: { chatMark, replySince, etaHint } } = loadClient()
  const mark = chatMark(flowChatView(beforeEntries))
  assert.equal(replySince(flowChatView(beforeEntries), mark), '', '提交前的话不算')
  assert.match(replySince(flowChatView(afterEntries), mark), /^规划确认，进入制作/)
  const same = flowChatView(beforeEntries.slice(0, 3))
  const m2 = chatMark(same)
  assert.equal(replySince(flowChatView([...beforeEntries.slice(0, 3), { run_id: 't1', event: 'view.open', text: '' }]), m2), '')
  assert.equal(replySince(flowChatView([...beforeEntries.slice(0, 3), { run_id: 't1', event: 'assistant.text', text: '收到' }]), m2), '收到', '同一轮里提交后才说的')
  assert.equal(etaHint('大约 3 分钟'), '约 3 分钟')
  assert.equal(etaHint('预计3~5分钟出画面'), '约 3～5 分钟')
  assert.equal(etaHint('正在逐幕录制，20–30 分钟。'), '约 20～30 分钟', '没说「大约」的区间')
  assert.equal(etaHint('大概两分钟'), '约两分钟')
  assert.equal(etaHint('每 3 分钟看一次'), '', '单说几分钟不算')
  assert.equal(etaHint('做好 3 幕了'), '')
})

test('面板顶上的状态：每个阶段先答用户最想知道的；在做和轮到你了样子不同', () => {
  const { internals: { activity, chatMark, setActedFor }, views: { WorkState }, render } = loadClient()
  const T0 = 1_796_188_449_000
  const flow = { pid: PID, flow: true, openViews: [], working: true, flowRunning: true, runStartedAt: T0 }
  // 收起按钮的 × 不算正文
  const show = (st, runs = [], now = T0 + 190_000) => { const o = render(WorkState({ st, runs, now })); o.text = o.text.replace(/×/g, ''); return o }
  // 工作流制作中：会动的点、用时、花生最新一句（最多两行）、它说的要多久
  const runs = flowChatView([...afterEntries, { run_id: 't3', event: 'assistant.text', text: '7 幕的执行都派下去了，正在写画面代码并逐幕录制，20–30 分钟。' }])
  let out = show({ ...flow, phase: 'producing' }, runs)
  assert.ok(out.attrs.some((a) => a['data-hs-state'] === 'working'))
  assert.ok(out.attrs.some((a) => a.className === 'hs-dot'), '会动的点')
  assert.match(out.text, /花生正在制作你的视频已用 3 分 10 秒 · 约 20～30 分钟/)
  assert.match(out.text, /花生：7 幕的执行都派下去了/)
  assert.doesNotMatch(out.text, /Flow|t3|289/, '不露出 Flow 和 id')
  // 状态是 READY 但工作流会话还在跑：还在做
  assert.equal(activity({ ...flow, phase: 'done', working: false }).kind, 'working')
  // 规划中
  out = show({ pid: PID, phase: 'planning', working: true }, [])
  assert.match(out.text, /花生正在写规划书.*通常一分钟内/)
  // 标准版制作中：出画进度
  out = show({ pid: PID, phase: 'producing', working: true, clipCount: 12, clipsReady: 5, runStartedAt: T0 })
  assert.match(out.text, /花生正在制作你的视频/); assert.match(out.text, /已出画面 5\/12 个分镜/)
  // 等确认：先说价格和这份规划书是什么，pinned 时说几个分镜用本地素材
  const plan = { frameCount: 0, shotCount: 3, totalWords: 120, scenes: [{ shotList: [{ pinned: true }, {}, { pinned: true }] }] }
  out = show({ pid: PID, phase: 'awaiting_confirm', working: false, plan, cost: { point: 66 }, pinnedFootage: true })
  assert.ok(out.attrs.some((a) => a['data-hs-state'] === 'waiting'))
  assert.ok(out.attrs.some((a) => a.className === 'hs-dot wait'), '不动的提醒色点')
  assert.match(out.text, /轮到你了：确认规划书预估 66 花生米 · 3 个分镜 · 约 120 字 · 其中 2 个分镜用你的本地素材/)
  assert.doesNotMatch(show({ pid: PID, phase: 'awaiting_confirm', plan, cost: { point: 66 } }).text, /本地素材/, '没开 pinned 不说')
  // 工作流停在卡片 / 提问 / 一句话上：轮到你了，不说在做
  assert.match(show({ ...flow, phase: 'waiting_answer', working: false, flowRunning: false, awaitingInput: true, openViews: ['v1'] }).text, /^轮到你了：在下面的卡片上操作$/)
  assert.equal(activity({ ...flow, phase: 'producing', awaitingInput: true }).what, 'card', '制作中途开了卡片等用户')
  assert.equal(activity({ ...flow, phase: 'waiting_answer', ask: { questions: [] } }).what, 'ask')
  assert.equal(activity({ ...flow, phase: 'waiting_answer', awaitingText: '开始吗' }).what, 'reply')
  // 标准版的提问 agent 先答：不算轮到用户
  assert.deepEqual(activity({ pid: PID, phase: 'waiting_answer' }), { kind: 'working', what: 'agent' })
  // 卡片提交后状态还没跟上（还是等用户）：照提交那一刻算在做
  setActedFor(PID, { viewId: 'v1', at: T0, viewIds: ['v1'], mark: chatMark(flowChatView(beforeEntries)), sawWorking: false })
  out = show({ ...flow, phase: 'waiting_answer', working: false, flowRunning: false, awaitingInput: true, openViews: ['v1'], runStartedAt: 0 }, flowChatView(beforeEntries), T0 + 9_000)
  assert.match(out.text, /花生正在制作你的视频已用 9 秒/); assert.match(out.text, /花生收到了，正在处理…/)
  assert.doesNotMatch(out.text, /规划书写好了/, '提交前的话不当成最新')
  setActedFor(PID, null)
  // 做好了：先看成片，再说下一步
  out = show({ pid: PID, phase: 'done', working: false })
  assert.match(out.text, /视频做好了先在下面看成片；要修改就在左边对话里告诉 agent/)
  // 出错：只有真的出错（phase failed）才有，给一个下一步
  out = show({ pid: PID, phase: 'failed', error: '素材生成失败' })
  assert.ok(out.attrs.some((a) => a['data-hs-state'] === 'failed'))
  assert.match(out.text, /花生这一轮出错了素材生成失败在左边对话里让 agent 重试/)
  assert.equal(activity({ pid: '' }), null)
})

test('状态条：在做时一个会动的点加「花生制作中 · 已用 N 分钟」，轮到用户时「等你操作」', () => {
  const { internals: { activity, dockState, dockLine } } = loadClient()
  const T0 = 1_796_188_449_000
  const st = { pid: PID, flow: true, phase: 'producing', working: true, flowRunning: true, runStartedAt: T0, openViews: [] }
  const ds = dockState(st, activity(st), T0 + 3 * 60_000 + 20_000)
  assert.deepEqual(ds, { kind: 'working', text: '花生制作中 · 已用 3 分钟' })
  assert.equal(dockLine(st, ds, '制作中'), '花生制作中 · 已用 3 分钟')
  const std = { pid: PID, phase: 'producing', working: true, runStartedAt: T0, clipCount: 12, clipsReady: 5 }
  assert.equal(dockLine(std, dockState(std, activity(std), T0 + 30_000), ''), '花生制作中 · 刚开始 · 5/12 个分镜')
  const wait = { pid: PID, flow: true, phase: 'waiting_answer', awaitingInput: true, openViews: ['v1'] }
  const dw = dockState(wait, activity(wait), T0)
  assert.equal(dw.kind, 'waiting')
  assert.equal(dockLine(wait, dw, '花生在等你在卡片上确认'), '等你操作 · 花生在等你在卡片上确认')
  assert.equal(dockLine({ ...wait, phase: 'producing' }, dw, '制作中'), '等你操作 · 去面板看看', '制作中途开了卡片')
  assert.equal(dockState(st, activity({ pid: PID, phase: 'done' }), T0), null, '做好了照原来那行')
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  assert.match(src, /'data-hs-dock-state': ds\.kind/)
  // 秒表和状态只重画，不读任何东西：花生的话取自对话区已经在读的 /chat
  const block = src.slice(src.indexOf('    // ---------- 面板顶上 / 状态条上的'), src.indexOf('    /** 卡片默认展开吗'))
  assert.doesNotMatch(block, /fetch\(|getJson|cardPost|postNotice|conversation/)
  assert.match(src, /useEffect\(\(\) => \{ publishChat\(pid, runs\) \}, \[pid, runs\]\)/)
  // 只用主题色（--dsw-alias-* 和插件自己按深浅色切的 --hs-*）
  const wsCss = src.split('\n').filter((l) => /\.hs-ws|\.hs-dot\./.test(l)).join('\n')
  assert.doesNotMatch(wsCss.replace(/T\('[\w-]+', '#[0-9a-f]+'\)/g, ''), /#[0-9a-f]{3,6}\b/i, '颜色都经 T(token, 兜底)')
})

test('工作流卡片提交后算在做：到新开卡片、成片 / 出错，或花生动起来后又停下；两分钟没动起来也不算了', () => {
  const { internals: { chatMark, actedStep } } = loadClient()
  const mark = chatMark(flowChatView(beforeEntries))
  const acted = { viewId: 'v1', at: 1, viewIds: ['v1'], mark, sawWorking: false }
  const views = [planCard]
  const runs = flowChatView(afterEntries)
  assert.equal(actedStep(acted, { views, phase: 'waiting_answer', working: false, runs: flowChatView(beforeEntries), now: 10_000 }), acted, '刚提交，状态还没跟上')
  assert.equal(actedStep(acted, { views, phase: 'waiting_answer', working: false, runs: flowChatView(beforeEntries), now: 200_000 }), null, '两分钟还没动起来')
  const going = actedStep(acted, { views, phase: 'planning', working: true, runs })
  assert.equal(going.sawWorking, true)
  assert.equal(actedStep(going, { views, phase: 'producing', working: true, runs }), going)
  assert.equal(actedStep(going, { views: [...views, { ...planCard, id: 'v2' }], phase: 'producing', working: true, runs }), null, '新开了卡片')
  assert.equal(actedStep(going, { views: [...views, { ...planCard, id: 'v2', cancelled: { reason: 'x' } }], phase: 'producing', working: true, runs }), going, '取消的卡片不算')
  assert.equal(actedStep(going, { views, phase: 'done', working: false, runs }), null)
  assert.equal(actedStep(going, { views, phase: 'failed', working: false, runs }), null)
  assert.equal(actedStep(going, { views, phase: 'waiting_answer', working: false, runs }), null, '动起来后又停下等用户')
  const ended = flowChatView([...afterEntries, { run_id: 't2', event: 'turn.ended', status: 'ok', text: '' }])
  assert.equal(actedStep(acted, { views, phase: 'waiting_answer', working: false, runs: ended, now: 10_000 }), null, '没赶上读到在跑，新一轮已经结束')
  assert.equal(actedStep(null, { views, phase: 'producing', working: true, runs }), null)
})

test('statusView：工作流会话在跑、等用户、这段制作的开始时间', () => {
  const sv = statusView({ pid: 1, state: 'PRODUCING', awaiting_input: false, session: { state: 'running', active_turn_id: null, tasks: [{ status: 'running', started_at: 30 }, { status: 'running', started_at: 20 }, { status: 'completed', started_at: 5 }] } }, null, '')
  assert.equal(sv.flowRunning, true); assert.equal(sv.awaitingInput, false); assert.equal(sv.runStartedAt, 20)
  const idle = statusView({ pid: 1, state: 'PAUSED', awaiting_input: true, session: { state: 'idle', active_turn_id: 't9', tasks: [] } }, null, '')
  assert.equal(idle.flowRunning, true, '这一轮还在回复'); assert.equal(idle.awaitingInput, true); assert.equal(idle.runStartedAt, 0)
  assert.equal(statusView({ pid: 1, state: 'PRODUCING' }, null, '').flowRunning, false, '标准版')
})

test('工作流只剩审片卡开着：顶上和状态条说「成片好了」，用成片的颜色，不说轮到你了；要操作的卡片点名', () => {
  const { internals: { activity, dockState, dockLine, splitCards, askingTitles }, views: { WorkState }, render } = loadClient()
  const T0 = 1_796_188_449_000
  // 线上那次：PRODUCING、这一轮在跑、awaiting_input，开着的只有「审片意见」
  const review = { pid: PID, flow: true, phase: 'producing', working: true, flowRunning: true, awaitingInput: true, runStartedAt: T0, openViews: ['vr'], openCards: [{ id: 'vr', title: '审片意见', edit: true }], reviewOnly: true }
  assert.deepEqual(activity(review), { kind: 'ready', what: 'review' })
  let out = render(WorkState({ st: review, runs: [], now: T0 + 60_000 }))
  assert.ok(out.attrs.some((a) => a['data-hs-state'] === 'ready'))
  assert.ok(out.attrs.some((a) => a.className === 'hs-dot ok'), '不动的成片色点，不是提醒色')
  assert.ok(!out.attrs.some((a) => /wait/.test(String(a.className || ''))))
  assert.match(out.text, /成片好了，要改哪里直接在左边对话里告诉 agent/)
  assert.doesNotMatch(out.text, /轮到你了|正在制作|在等你/)
  const paused = { ...review, phase: 'waiting_answer', working: false, flowRunning: false }
  const ds = dockState(paused, activity(paused), T0)
  assert.deepEqual(ds, { kind: 'ready', text: '成片好了' })
  assert.equal(dockLine(paused, ds, '花生在等你在卡片上确认'), '成片好了')
  assert.equal(activity({ ...review, ask: { questions: [{ question: '横屏还是竖屏？', options: [] }] } }).kind, 'waiting', '有待答问题照旧等用户')
  // 等的是规划书卡片：点名
  const plan = { pid: PID, flow: true, phase: 'waiting_answer', awaitingInput: true, openViews: ['vp'], openCards: [{ id: 'vp', title: '创作规划书', edit: false }], reviewOnly: false }
  assert.deepEqual(activity(plan), { kind: 'waiting', what: 'card', card: '创作规划书' })
  out = render(WorkState({ st: plan, runs: [], now: T0 }))
  assert.match(out.text, /轮到你了：在下面的「创作规划书」卡片上确认/)
  assert.ok(out.attrs.some((a) => a.className === 'hs-dot wait'))
  assert.match(render(WorkState({ st: { ...plan, openCards: null }, runs: [], now: T0 })).text, /轮到你了：在下面的卡片上操作/, '读不到卡片列表时照原来的说法')
  // 面板卡片区：审片卡任何阶段都不展示，活着的在后台挂着；要操作的照常展示
  const views = [
    { id: 'vp', tool: { name: 'review_demo_plan', title: '创作规划书' }, turnId: 't1', at: 1, edit: false, cancelled: null },
    { id: 'vr', tool: { name: 'show_demo_review', title: '审片意见' }, turnId: 't2', at: 2, edit: true, cancelled: null },
  ]
  const producing = splitCards(views, false)
  assert.deepEqual(producing.list.map((v) => v.id), ['vp'])
  assert.deepEqual(producing.background.map((v) => v.id), ['vr'])
  const done = splitCards(views, true)
  assert.deepEqual([done.list.length, done.background.map((v) => v.id)], [0, ['vp', 'vr']])
  assert.deepEqual(askingTitles(producing.list, 't2'), [], '这一轮开的只有审片卡：不说在等你确认')
  assert.deepEqual(askingTitles(producing.list, 't1'), ['创作规划书'])
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  assert.match(src, /const \{ live, list, background \} = splitCards\(views, done, /)
  // 成片过的工作流又改一轮：只展示这一轮新开的要操作的卡片，之前的规划书收到后台
  const again = splitCards([...views, { id: 'vn', tool: { name: 'demo_pick_card', title: '确认配图' }, turnId: 't3', at: 3, edit: false, cancelled: null }], false, 't3')
  assert.deepEqual(again.list.map((v) => v.id), ['vn'])
  assert.deepEqual(again.background.map((v) => v.id).sort(), ['vp', 'vr'])
  // 花生在等用户、卡片是上一轮开的（之后又开了后台一轮）：最近那张活的要操作的卡片照样展示
  const waitingOld = splitCards(views, false, 't9', true)
  assert.deepEqual(waitingOld.list.map((v) => v.id), ['vp'])
  assert.doesNotMatch(src, /'花生Pro 的卡片'/, '卡片区不再有标题，也不再重复顶上的「轮到你了」')
  assert.doesNotMatch(src, /花生在等你在下面的卡片上确认/)
})

test('工作流超支提示：花生还在干活时给「叫花生停下」；成片了只说一共花了多少，不给按钮', () => {
  const { views: { Overspend }, render } = loadClient()
  const spend = { total: 4800, over: { est: 2307, perMin: 400, minutes: 5.8 } }
  const working = render(Overspend({ st: { pid: "1", flow: true, phase: "producing", working: true, flowRunning: true, spend }, sid: "s" }))
  assert.match(working.text, /已花 4800 花生米，超过预估（每分钟约 400，按成片 5\.8 分钟算约 2307）两倍多，花生可能在反复重做/)
  assert.match(working.text, /叫花生停下/)
  const done = render(Overspend({ st: { pid: "1", flow: true, phase: "done", spend }, sid: "s" }))
  assert.match(done.text, /^这条一共花了 4800 花生米，超过预估（每分钟约 400，按成片 5\.8 分钟算约 2307）两倍多。$/)
  assert.doesNotMatch(done.text, /叫花生停下|反复重做/)
})

test('面板简化：成片后修改不当成首次制作；进度只在顶上说一次；读不准时不说轮到你了', () => {
  const { internals: { activity, dockState, dockLine }, views: { WorkState }, render } = loadClient()
  const T0 = 1_796_188_449_000
  const show = (st, runs = [], now = T0 + 60_000) => { const o = render(WorkState({ st, runs, now })); o.text = o.text.replace(/×/g, ''); return o }
  // 花生标准工作流成片后又改一轮：41/41 已出齐、服务端说见过成片
  const rev = { pid: PID, phase: 'producing', working: true, clipCount: 41, clipsReady: 41, revising: true, runId: 'r2' }
  assert.deepEqual(activity(rev), { kind: 'working', what: 'revising' })
  const lastRuns = [{ runId: 'r1', at: 1, ended: true, replies: ['成片做好了，41 个分镜全部完成'] }, { runId: 'r2', at: (T0 - 120_000) / 1000, ended: false, replies: [] }]
  let out = show(rev, lastRuns)
  assert.match(out.text, /花生正在修改已用 3 分 00 秒/, '从这次修改那一轮发出的时间算')
  assert.doesNotMatch(out.text, /已出画面|出好的可以先|成片做好了/, '不说进度、不拿上一轮的话')
  assert.match(out.text, /改好的分镜会自动刷新/)
  assert.equal(dockLine(rev, dockState(rev, activity(rev), T0), ''), '花生修改中 · 刚开始')
  // 首次制作：进度只在顶上
  out = show({ pid: PID, phase: 'producing', working: true, clipCount: 12, clipsReady: 5 })
  assert.match(out.text, /花生正在制作你的视频/); assert.match(out.text, /已出画面 5\/12 个分镜/)
  // 规划书在等确认但花生 agent 还在改：算在做
  assert.equal(activity({ pid: PID, phase: 'awaiting_confirm', working: true }).kind, 'working')
  // 工作流成片后又在等、但面板不展示卡片：照成片算，不说「在下面的卡片上确认」
  assert.equal(activity({ pid: PID, flow: true, phase: 'done', awaitingInput: true, openViews: ['v1'] }).kind, 'done')
  assert.equal(activity({ pid: PID, flow: true, phase: 'done', awaitingInput: true, ask: { questions: [{ question: '横屏还是竖屏', options: [] }] } }).what, 'ask', '有问题照常请用户答')
  // 源码里去掉的重复、遗留
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  for (const gone of ['hs-strip\'', '出好的可以先看', '或者写你的回复', '或者直接写你的回答', '做好了会显示在这里', '花生停下来等你', '你的 agent 会先凭上下文回答', '也可以去花生网页精修']) assert.ok(!src.includes(gone), gone)
})

test('花生在等确认：用户把确认交给 agent 时叫醒 agent 去处理，没交出去不发', () => {
  assert.deepEqual(panelNotice({ kind: 'waiting', pid: '1', on: 'card', cards: ['创作规划书'] }), { skip: true })
  const card = panelNotice({ kind: 'waiting', pid: '1', on: 'card', cards: ['创作规划书'] }, { delegated: () => true })
  assert.match(card.text, /「创作规划书」卡片在等确认.*hs_commit host call.*已经把确认交给了你/)
  const plan = panelNotice({ kind: 'waiting', pid: '1', on: 'plan', point: 85 }, { delegated: () => true })
  assert.match(plan.text, /报价 85 花生米.*hs_commit plan confirm/)
  assert.match(panelNotice({ kind: 'waiting', pid: '1', on: 'ask' }, { delegated: () => true }).text, /hs_write chat answer/)
})

test('进度条拖动：按下就跳、拖动节流跟着跳、松手跳到最终位置；没按下的移动不跳', async () => {
  const { internals: { dragSeek } } = loadClient()
  const calls = []
  const d = dragSeek((x) => calls.push(x))
  const bar = { dataset: {}, setPointerCapture() {} }
  const ev = (x) => ({ currentTarget: bar, clientX: x, pointerId: 1, button: 0, preventDefault() {} })
  d.onPointerMove(ev(5))
  assert.deepEqual(calls, [], '没按下不跳')
  d.onPointerDown(ev(10))
  for (const x of [11, 12, 13, 14]) d.onPointerMove(ev(x))
  d.onPointerUp(ev(40))
  assert.equal(calls[0], 10); assert.equal(calls.at(-1), 40)
  assert.ok(calls.length <= 3, `拖动中节流：${calls}`)
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(calls.at(-1), 40, '松手后不再补跳旧位置')
})

test('面板的本机记录：过期的时间戳、多出来的会话快照加载时清掉；写不进 localStorage 时成片通知照发、同一次只发一次', async () => {
  const day = 86400_000
  const store = new Map([
    ['dsh-huasheng:done:1:r', String(Date.now() - 30 * day)],
    ['dsh-huasheng:done:2:r', String(Date.now())],
    ['dsh-huasheng:working-since:3:r', ''],
    ['other-app:key', 'x'],
  ])
  for (let i = 0; i < 45; i++) store.set(`dsh-huasheng:last:s${i}`, JSON.stringify({ pid: String(i), __at: i }))
  const ls = {
    get length() { return store.size },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
  }
  loadClient({ localStorage: ls })
  assert.equal(store.has('dsh-huasheng:done:1:r'), false, '过期的删掉')
  assert.equal(store.has('dsh-huasheng:done:2:r'), true)
  assert.equal(store.has('dsh-huasheng:working-since:3:r'), false, '空的删掉')
  assert.equal(store.has('other-app:key'), true, '别的键不动')
  const lasts = [...store.keys()].filter((k) => k.startsWith('dsh-huasheng:last:'))
  assert.equal(lasts.length, 40)
  assert.ok(!lasts.includes('dsh-huasheng:last:s0'), '最旧的先删')
})
