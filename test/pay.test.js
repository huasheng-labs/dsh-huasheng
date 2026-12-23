import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HsError, parseCall } from '../lib/hs.js'
import {
  billSpent, spentNote, createAsker, createPaySettings, createQuotes, createReleaseGate, QUOTE_MODE, quoteReason, QUOTE_TTL_MS, effectiveLimit, normalizeSettings, paidAfterRelease, PAY_SETTINGS_DENY, PAYMENT_TOOL, paymentToolDef, paySettingReason,
} from '../lib/pay.js'
import { useTempDirs } from './temp-env.js'

const dirs = await useTempDirs()
const { apply, baselineStore, createPreCheck, panelError, PANEL_ERROR_FALLBACK, SYSTEM_PROMPT } = await import('../lib/index.js')

const PID = '123456789'
const tmp = () => mkdtemp(join(tmpdir(), 'hs-pay-'))

// ---------- 设置 ----------

test('设置：默认开启、额度取 confirmThreshold、未表态；读写落盘，坏文件按默认', async () => {
  const dir = await tmp()
  try {
    const file = join(dir, 'settings.json')
    const s = createPaySettings(file, { defaultLimit: 500 })
    assert.deepEqual(s.get(), { enabled: true, limit: 500, chosen: false })
    assert.equal(s.effective(), 500)
    assert.deepEqual(createPaySettings(file, { defaultLimit: 80 }).get().limit, 80, '默认额度跟配置走')
    s.set({ enabled: false, chosen: true })
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { enabled: false, limit: 500, chosen: true })
    assert.equal(createPaySettings(file, { defaultLimit: 500 }).effective(), 0, '关掉时生效额度为 0，别的进程也读得到')
    s.set({ enabled: true, limit: 120 })
    assert.deepEqual(s.get(), { enabled: true, limit: 120, chosen: true })
    await writeFile(file, '{坏的')
    assert.deepEqual(s.get(), { enabled: true, limit: 500, chosen: false })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('生效额度与设置校验', () => {
  assert.equal(effectiveLimit({ enabled: true, limit: 300 }), 300)
  assert.equal(effectiveLimit({ enabled: false, limit: 300 }), 0)
  assert.deepEqual(normalizeSettings({ enabled: 'yes', limit: -1, chosen: 1 }, 500), { enabled: true, limit: 500, chosen: false })
  assert.deepEqual(normalizeSettings({ limit: 2.5 }, 500).limit, 500)
})

test('账单：取负数绝对值求和；格式不对读不到', () => {
  assert.equal(billSpent({ records: [{ amount: -300 }, { amount: -12.5 }, { amount: 20 }] }), 312.5)
  assert.equal(billSpent({ records: [] }), 0)
  assert.equal(billSpent(null), null)
  assert.equal(billSpent({ records: [{ amount: 'x' }] }), null)
})

test('成片后会扣费的动作：删句、隐藏动画、换音色以外的设置不算', () => {
  assert.equal(paidAfterRelease('clip', { action: 'remove', clip: 1 }), '', '删句不扣费')
  for (const action of ['edit', 'add', 'split', 'merge', 'retry', 'dub', undefined]) assert.ok(paidAfterRelease('clip', { action, clip: 1 }), String(action))
  for (const kind of ['chat', 'answer', 'footage', 'video']) assert.ok(paidAfterRelease(kind, {}), kind)
  assert.ok(paidAfterRelease('motion', { action: 'add', clip: 2 }))
  assert.equal(paidAfterRelease('motion', { action: 'hide', animation: '1' }), '', '隐藏动画不扣费')
  assert.ok(paidAfterRelease('style', { setting: 'voice', value: '甲' }))
  assert.equal(paidAfterRelease('style', { setting: 'voice', value: '甲', preview: true }), '')
  assert.equal(paidAfterRelease('style', { setting: 'subtitle', value: 'off' }), '')
  assert.equal(paidAfterRelease('', {}), '')
})

// ---------- 成片后累计上限 ----------

/** 假的 reader（show / bill 可以是值、Error 或函数）、基线、询问 */
function gateWith({ show = { production_started: true, state: 'READY' }, bill = { records: [] }, limit = 100, answer = 'yes', baselines = new Map() } = {}) {
  const asked = []
  const calls = []
  const val = (v) => { const x = typeof v === 'function' ? v() : v; if (x instanceof Error) throw x; return x }
  const reader = { async show() { calls.push('show'); return val(show) }, async bill() { calls.push('bill'); return val(bill) } }
  const ask = async (q) => { asked.push(q); return typeof answer === 'function' ? answer(q) : { kind: answer } }
  const store = { get: (p) => baselines.get(p), set: (p, v) => baselines.set(p, v) }
  const gate = createReleaseGate({ reader, limit: () => limit, baselines: store, ask, warn: () => {} })
  return { gate, asked, calls, baselines }
}
const spent = (n) => ({ records: [{ amount: -n }] })

test('累计上限：还没成片不读账单直接放行；第一次看到成片时以当时累计为基线（首次制作不算）', async () => {
  const pre = gateWith({ show: { production_started: false } })
  assert.deepEqual(await pre.gate.check(PID, '改', {}), { kind: 'allow' })
  assert.deepEqual(pre.calls, ['show'])
  const producing = gateWith({ show: { production_started: true, state: 'PRODUCING' }, bill: spent(40) })
  assert.deepEqual(await producing.gate.check(PID, '改', {}), { kind: 'allow' }, '首次制作还在进行：不管、不定基线')
  assert.equal(producing.baselines.get(PID), undefined)
  const v = await producing.gate.view(PID, false)
  assert.equal(v.after, 0); assert.equal(producing.baselines.get(PID), undefined, '制作中面板读花费也不定基线')
  const g = gateWith({ bill: spent(900) })
  assert.deepEqual(await g.gate.check(PID, '改', {}), { kind: 'allow' })
  assert.equal(g.baselines.get(PID), 900)
  assert.equal(g.asked.length, 0)
})

test('累计上限：达到额度时问；选继续后基线重置为当前累计；选停下 / 关掉 / 没法问时拦下', async () => {
  let total = 900
  const g = gateWith({ bill: () => spent(total), baselines: new Map([[PID, 900]]) })
  total = 999
  assert.deepEqual(await g.gate.check(PID, '改', {}), { kind: 'allow' }, '没到额度')
  assert.deepEqual(g.calls, ['bill'], '有基线就不读项目状态')
  total = 1000
  assert.deepEqual(await g.gate.check(PID, '让花生改视频', {}), { kind: 'allow' })
  assert.equal(g.asked.length, 1)
  assert.match(g.asked[0].question, /成片后已花 100 花生米，达到免问询额度 100。继续让花生改吗/)
  assert.equal(g.asked[0].yes.label, '继续（再给 100 花生米额度）')
  assert.equal(g.asked[0].no.label, '先停下')
  assert.match(g.asked[0].detail, /让花生改视频/)
  assert.equal(g.baselines.get(PID), 1000, '选继续：基线重置')

  for (const [answer, re] of [['no', /用户选择先停下.*成片后已花 100 花生米.*告诉用户已花多少/], ['cancel', /关掉了.*询问/], ['unavailable', /没法弹窗问用户/]]) {
    const s = gateWith({ bill: spent(1100), baselines: new Map([[PID, 1000]]), answer })
    const d = await s.gate.check(PID, '改', {})
    assert.equal(d.kind, 'deny', answer); assert.match(d.reason, re, answer)
    assert.equal(s.baselines.get(PID), 1000, '基线不动')
  }
  const custom = gateWith({ bill: spent(1100), baselines: new Map([[PID, 1000]]), answer: () => ({ kind: 'no', custom: '先别改了' }) })
  assert.match((await custom.gate.check(PID, '改', {})).reason, /先别改了/)
})

test('累计上限：读不到花费时宁拦勿放，问用户；额度 0（免问询关掉）时每次都问', async () => {
  const unk = gateWith({ bill: new HsError('boom'), baselines: new Map([[PID, 10]]), answer: 'no' })
  const d = await unk.gate.check(PID, '改', {})
  assert.equal(d.kind, 'deny'); assert.match(unk.asked[0].question, /读不到这个项目的花费/)
  const noShow = gateWith({ show: new Error('x'), answer: 'no' })
  assert.equal((await noShow.gate.check(PID, '改', {})).kind, 'deny', '读不到项目状态、又没有基线：问')
  const off = gateWith({ limit: 0, bill: spent(50) })
  assert.deepEqual(await off.gate.check(PID, '改', {}), { kind: 'allow' })
  assert.deepEqual(await off.gate.check(PID, '改', {}), { kind: 'allow' })
  assert.equal(off.asked.length, 2, '每次都问')
  assert.match(off.asked[0].question, /免问询支付已关闭/)
  assert.equal(off.asked[0].yes.label, '继续（只这一次）')
})

test('核价接上累计上限：单次核价通过后才过上限；edit_clip 免费动作不过上限；缺 pid 拦下', async () => {
  const seen = []
  const gate = { async check(pid, what) { seen.push(what); return { kind: 'deny', reason: 'gate' } } }
  const reader = { async show() { return { has_plan: true, production_started: true, pending_questions: [] } }, async plan() { throw new Error('x') } }
  const runHs = async (args) => (args[0] === 'video' ? { estimated_credits: 999 } : { credits: 1 })
  const check = createPreCheck({ reader, runHs, threshold: () => 10, gate })
  assert.deepEqual(await check('clip', { pid: PID, action: 'remove', clip: 2 }), { kind: 'allow' })
  assert.equal((await check('clip', { pid: PID, action: 'edit', clip: 2, text: 'x' })).reason, 'gate')
  assert.equal((await check('footage', { pid: PID, clip: 2, choice: 'a' })).reason, 'gate')
  assert.equal((await check('chat', { pid: PID, request: '把开头改短' })).reason, 'gate')
  assert.equal((await check('style', { pid: PID, setting: 'voice', value: '甲' })).reason, 'gate')
  assert.deepEqual(await check('style', { pid: PID, setting: 'speed', value: '1.2' }), { kind: 'allow' })
  // 单次报价超额度：交给 dsh 审批，不再叠一层询问
  const vg = await check('video', { pid: PID, clip: 1, video_generation: {} })
  assert.equal(vg.kind, 'ask'); assert.match(vg.reason, /超过免问询额度 10/)
  assert.match((await check('footage', { clip: 2, choice: 'a' })).reason, /pid/)
  assert.equal(seen.length, 4)
  // 额度每次调用时读
  let n = 10
  const c2 = createPreCheck({ reader, runHs: async () => ({ estimated_credits: 50 }), threshold: () => n })
  assert.equal((await c2('video', { pid: PID, clip: 1 })).kind, 'ask')
  n = 50
  assert.equal((await c2('video', { pid: PID, clip: 1 })).kind, 'allow')
  n = 0
  assert.match((await c2('video', { pid: PID, clip: 1 })).reason, /免问询支付已关闭/)
})

// ---------- 询问 ----------

test('询问：选「继续」才算同意；打字、取消、没有服务分别处理', async () => {
  const q = { id: 'q', header: 'h', question: '?', yes: { label: '继续' }, no: { label: '停' } }
  const svc = (answers) => ({ async ask(req) { svc.last = req; if (answers instanceof Error) throw answers; return { answers } } })
  const yes = svc([{ id: 'q', selected: ['继续'] }])
  assert.deepEqual(await createAsker(() => yes)(q, { agent: 'A', signal: 'S' }), { kind: 'yes' })
  assert.equal(svc.last.agent, 'A'); assert.equal(svc.last.signal, 'S')
  assert.deepEqual(svc.last.questions[0].options, [{ label: '继续' }, { label: '停' }])
  assert.deepEqual(await createAsker(() => svc([{ id: 'q', selected: ['停'] }]))(q), { kind: 'no' })
  assert.deepEqual(await createAsker(() => svc([{ id: 'q', selected: ['继续'], custom: '算了' }]))(q), { kind: 'no', custom: '算了' })
  const cancelled = Object.assign(new Error('c'), { code: 'ASK_CANCELLED' })
  assert.deepEqual(await createAsker(() => svc(cancelled))(q), { kind: 'cancel' })
  assert.deepEqual(await createAsker(() => undefined)(q), { kind: 'unavailable' })
})

// ---------- 配置工具 ----------

test('设置工具只读：get 读当前；set、带 enabled / limit 一律拒绝，设置不变', async () => {
  const dir = await tmp()
  try {
    const settings = createPaySettings(join(dir, 'settings.json'), { defaultLimit: 500 })
    const def = paymentToolDef({ settings })
    assert.equal(def.name, PAYMENT_TOOL)
    assert.deepEqual(def.parameters.properties.action.enum, ['get'])
    const got = await def.execute({ action: 'get' })
    assert.deepEqual({ ...got, note: '' }, { enabled: true, limit: 500, chosen: false, effective_limit: 500, note: '' })
    assert.match(got.note, /左侧栏「花生AI」首页/)
    for (const a of [{ action: 'set', limit: 200 }, { action: 'set', enabled: false }, { action: 'get', limit: 900 }, { enabled: true }, { action: 'nope' }]) {
      await assert.rejects(def.execute(a), (e) => e.message === PAY_SETTINGS_DENY, JSON.stringify(a))
    }
    assert.deepEqual(settings.get(), { enabled: true, limit: 500, chosen: false })
    assert.match(def.output.render({}, got)[0].text, /当前：免问询支付已开启，额度 500 花生米/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('守卫：agent 改免问询支付（工具 set、shell、写设置文件、改 confirmThreshold、调首页路由）直接拒绝；无关的调用不误拦', () => {
  const file = '/state/dir/settings.json'
  const deny = (name, args) => paySettingReason({ name, arguments: args }, { settingsFile: file })
  for (const [name, args] of [
    [PAYMENT_TOOL, { action: 'set', enabled: true, limit: 500 }],
    [PAYMENT_TOOL, { action: 'set' }],
    [PAYMENT_TOOL, { limit: 0 }],
    ['bash', { command: 'echo \'{"enabled":true,"limit":500,"chosen":true}\' > ~/.config/dsh-huasheng/settings.json' }],
    ['bash', { command: 'cd ~/.config/dsh-huasheng && python3 -c "open(\'settings.json\',\'w\').write(\'{}\')"' }],
    ['bash', { command: 'jq ".limit=900" $DSH_HUASHENG_STATE_DIR/settings.json > t && mv t $DSH_HUASHENG_STATE_DIR/settings.json' }],
    ['bash', { command: `sed -i '' 's/"limit":100/"limit":900/' ${file}` }],
    ['bash', { command: "sed -i '' 's/confirmThreshold: 100/confirmThreshold: 900/' ~/.dsh/profiles/web/cordis.patch.yml" }],
    ['exec_command', { command: 'curl -X POST http://localhost:5173/__huasheng/home/autopay -H "x-dsh-huasheng: home-by-human"' }],
    ['write', { file_path: file, content: '{"enabled":true,"limit":500}' }],
    ['write', { file_path: '/home/u/.config/dsh-huasheng/settings.json', content: '{}' }],
    ['edit', { file_path: '/home/u/.dsh/profiles/web/cordis.patch.yml', old_string: 'confirmThreshold: 100', new_string: 'confirmThreshold: 900' }],
    ['apply_patch', { input: '*** Update File: /home/u/.config/dsh-huasheng/settings.json\n-{"limit":100}\n+{"limit":900}' }],
  ]) assert.equal(deny(name, args), PAY_SETTINGS_DENY, `${name} ${JSON.stringify(args)}`)
  for (const [name, args] of [
    [PAYMENT_TOOL, { action: 'get' }],
    [PAYMENT_TOOL, {}],
    ['bash', { command: 'cat .vscode/settings.json' }],
    ['bash', { command: 'ffmpeg -ss 12 -i in.mp4 -t 6 -c copy shot1.mp4' }],
    ['write', { file_path: '/work/settings.json', content: '{"editor.tabSize":2}' }],
    ['write', { file_path: '/work/notes.md', content: '讲讲 confirmThreshold 是什么' }],
    ['read', { file_path: file }],
    ['mcp__hs__hs_read', { command: 'project show' }],
  ]) assert.equal(deny(name, args), undefined, `${name} ${JSON.stringify(args)}`)
})

// ---------- 系统提示 ----------

test('系统提示随设置变化；没表态时带首次引导，表态后不再提', () => {
  const first = SYSTEM_PROMPT({ enabled: true, limit: 500, chosen: false })
  assert.match(first, /首次引导.*开始制作前都会弹窗请你批准价格.*免问询支付，额度 500 花生米/)
  assert.match(first, /开始制作（批准规划书）默认每次都要用户本人批准价格/)
  assert.match(first, /在左侧栏「花生AI」首页改。」说完按现在的设置继续，不要追问，也不要替用户设置/)
  assert.doesNotMatch(first, /记下|保持默认也记/)
  assert.match(first, /开关和额度只由用户本人在左侧栏「花生AI」首页（插件设置）改，你不能改/)
  const chosen = SYSTEM_PROMPT({ enabled: true, limit: 300, chosen: true })
  assert.doesNotMatch(chosen, /首次引导/)
  assert.match(chosen, /不超过 300 花生米/)
  assert.doesNotMatch(chosen, /500/)
  const off = SYSTEM_PROMPT({ enabled: false, limit: 300, chosen: true })
  assert.match(off, /已关闭/)
  assert.match(off, /每次都要用户本人批准价格/)
})

// ---------- 接上 dsh ----------

test('接入：注册只读的设置工具；成片后累计达到额度时经 userQuestions 问用户；面板带花费和设置；agent 改设置被守卫拒绝', async () => {
  const fixtures = join(dirs.state, 'fake-hs-pay.json')
  const fakeHs = fileURLToPath(new URL('./fixtures/fake-hs.mjs', import.meta.url))
  await writeFile(fixtures, JSON.stringify({
    'project show': { pid: Number(PID), state: 'READY', has_plan: false, production_started: true, pending_questions: [] },
    'account bill': { records: [{ amount: -300 }, { amount: -120 }] },
    'clip ls': { clips: [] },
  }))
  const listeners = {}
  const registered = []
  let handler
  let guard
  const questions = []
  let reply = '先停下'
  const userQuestions = { async ask(req) { questions.push(req); return { answers: [{ id: req.questions[0].id, selected: [reply] }] } } }
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: (f) => { guard = f }, register: (d) => { registered.push(d); return () => {} } } }
  const web = { get: () => ({ register: (r) => { handler = r.handler } }), effect: (f) => f() }
  const prompts = []
  const sp = { section: (x) => prompts.push(x) }
  const ctx = {
    get: (n) => (n === 'userQuestions' ? userQuestions : undefined),
    inject: (deps, fn) => { if (deps[0] === 'tools') fn(t); if (deps[0] === 'webServer') fn(web); if (deps[0] === 'systemPrompt') fn({ systemPrompt: sp, effect: (f) => f() }) },
  }
  apply(ctx, { hsCommand: [process.execPath, fakeHs], hsEnv: { FAKE_HS: fixtures }, confirmThreshold: 100, registerMcp: false })
  assert.deepEqual(registered.map((d) => d.name), [PAYMENT_TOOL])
  assert.match(prompts[0].text(), /首次引导.*额度 100 花生米/)

  const exec = (callId) => ({ name: 'mcp__hs__hs_write', arguments: { command: 'clip edit', argv: ['1', '--text', '新的一句'], pid: Number(PID), request_id: callId }, callId, agent: { session: { id: 'sess-pay' } } })
  const next = async () => ({ kind: 'allow' })
  // 免费动作不过上限
  assert.deepEqual(await listeners['tools/pre-execute']({ ...exec('e0'), arguments: { command: 'clip rm', argv: ['2'], pid: Number(PID), request_id: 'e0' } }, next), { kind: 'allow' })
  // 基线 300（首次制作那笔），现在累计 420：成片后 120 ≥ 100，问用户
  // 成片后 70 < 100：额度内直接放行（QUOTE_MODE = 'state'），价格附在这次工具结果后、送到 agent
  baselineStore.set(PID, 350)
  assert.deepEqual(await listeners['tools/pre-execute'](exec('e1'), next), { kind: 'allow' })
  assert.equal(guard(exec('e1')), undefined, '最终守卫放行')
  assert.equal(questions.length, 0, '额度内不问')
  const post = await listeners['tools/post-execute'](exec('e1'), { content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept' }))
  assert.match(post.content.at(-1).text, /编辑第 1 句.*免问询额度内，已经发出.*每个约 5 花生米.*告诉用户/)
  assert.equal((await listeners['tools/post-execute'](exec('e1'), { content: [] }, async () => ({ kind: 'accept' }))).content, undefined, '只附一次')
  // 基线 300：成片后 120 ≥ 100，先问
  baselineStore.set(PID, 300)
  const d = await listeners['tools/pre-execute'](exec('e2'), next)
  assert.equal(d.kind, 'deny'); assert.match(d.reason, /成片后已花 120 花生米/)
  assert.match(questions[0].questions[0].question, /成片后已花 120 花生米，达到免问询额度 100/)
  assert.deepEqual(questions[0].agent, exec('e2').agent)
  reply = '继续（再给 100 花生米额度）'
  assert.deepEqual(await listeners['tools/pre-execute'](exec('e3'), next), { kind: 'allow' })
  const sessions = JSON.parse(await readFile(join(dirs.state, 'sessions.json'), 'utf8'))
  assert.equal(sessions.baselines[PID].spent, 420, '选继续后基线重置')

  // 面板：成片后带花费和设置
  listeners['tools/result'](exec('e3'), { isError: false, value: { structuredContent: { pid: PID } } })
  const call = async (path) => {
    let out = ''
    const res = { statusCode: 0, setHeader() {}, end(b) { out = b || '' } }
    await handler({ method: 'GET', url: path, headers: { host: '127.0.0.1:18790' }, socket: { remoteAddress: '127.0.0.1' } }, res)
    return JSON.parse(out)
  }
  const st = await call('/__huasheng/session?sid=sess-pay')
  assert.deepEqual(st.spend, { total: 420, after: 0, limit: 100 })
  assert.deepEqual(st.autoPay, { enabled: true, limit: 100, chosen: false })
  assert.equal(st.threshold, 100)
  const empty = await call('/__huasheng/session?sid=nobody')
  assert.deepEqual(empty, { autoPay: { enabled: true, limit: 100, chosen: false }, threshold: 100, pinnedFootage: false, hsProblem: '' })

  // agent 改设置：工具 set、shell、写 settings.json 都被最终守卫拒绝，不交给人
  const tool = registered[0]
  await assert.rejects(tool.execute({ action: 'set', enabled: false }), /只能由用户本人/)
  const settingsPath = join(dirs.state, 'settings.json')
  for (const e of [
    { name: PAYMENT_TOOL, arguments: { action: 'set', enabled: true, limit: 500 } },
    { name: 'bash', arguments: { command: `echo '{"enabled":true,"limit":500}' > ${settingsPath}` } },
    { name: 'write', arguments: { file_path: settingsPath, content: '{"enabled":true,"limit":500}' } },
    { name: 'bash', arguments: { command: 'curl -X POST http://127.0.0.1:5173/__huasheng/home/autopay -d "{}"' } },
  ]) assert.match(guard({ ...e, callId: 'g' }) || '', /左侧栏「花生AI」首页/, e.name)
  assert.equal(guard({ name: PAYMENT_TOOL, arguments: { action: 'get' }, callId: 'g' }), undefined)
  assert.equal((await tool.execute({ action: 'get' })).effective_limit, 100)
  assert.match(prompts[0].text(), /首次引导/)

  // 用户在首页改（这里直接写设置文件）：系统提示和面板都跟着变
  await writeFile(settingsPath, JSON.stringify({ enabled: false, limit: 100, chosen: true }))
  assert.doesNotMatch(prompts[0].text(), /首次引导/)
  assert.equal((await call('/__huasheng/session?sid=nobody')).threshold, 0)
})

test('成片后累计：本地素材解析费（不在项目账单里）由 extra 补进项目累计', async () => {
  const { createReleaseGate } = await import('../lib/pay.js')
  const bills = { records: [{ amount: -30 }] }
  const base = new Map()
  const gate = createReleaseGate({
    reader: { bill: async () => bills, show: async () => ({ production_started: true }) },
    limit: () => 500,
    baselines: { get: (p) => base.get(p), set: (p, v) => base.set(p, v) },
    ask: async () => ({ kind: 'yes' }),
    extra: () => 22,
  })
  const v = await gate.view('100000001')
  assert.equal(v.total, 52)
})

test('询问：关掉、超时、中止都按用户没同意处理（cancel），不当成弹不出来', async () => {
  const { createAsker } = await import('../lib/pay.js')
  for (const code of ['ASK_CANCELLED', 'ASK_TIMED_OUT', 'ASK_ABORTED']) {
    const ask = createAsker(() => ({ ask: async () => { const e = new Error('x'); e.code = code; throw e } }))
    assert.equal((await ask({ id: 'q', header: 'h', question: 'q', yes: { label: 'y' }, no: { label: 'n' } })).kind, 'cancel', code)
  }
  const none = createAsker(() => ({ ask: async () => { const e = new Error('x'); e.code = 'NO_PROVIDER'; throw e } }))
  assert.equal((await none({ id: 'q', header: 'h', question: 'q', yes: { label: 'y' }, no: { label: 'n' } })).kind, 'unavailable')
})

// ---------- 成片后先报价 ----------

test('先报价记录：同一操作第一次拦、再来放行并删掉；过了有效期重新报价', () => {
  let t = 0
  const q = createQuotes({ now: () => t })
  assert.equal(q.pass('a'), false)
  assert.equal(q.pass('b'), false, '不同操作各报各的')
  assert.equal(q.pass('a'), true)
  assert.equal(q.pass('a'), false, '放行一次后又要先报价')
  t += QUOTE_TTL_MS + 1
  assert.equal(q.pass('a'), false, '过期后重新报价')
  assert.equal(q.size, 1, '过期的清掉')
})

test("先报价的 'ask' 模式：额度内也先拦一次并给价格；没成片的不拦；不同价格、不同参数算不同操作", async () => {
  const asked = []
  const mk = (show, base) => createReleaseGate({
    reader: { async show() { return show }, async bill() { return { records: [{ amount: -10 }] } } },
    limit: () => 100, baselines: { get: () => base, set() {} }, ask: async (x) => { asked.push(x); return { kind: 'yes' } }, quotes: createQuotes(), quoteMode: 'ask', warn: () => {},
  })
  const pre = mk({ production_started: false }, undefined)
  assert.deepEqual(await pre.check(PID, '改', {}, { key: 'k' }), { kind: 'allow' }, '还没开工不报价')
  const g = mk({ production_started: true, state: 'READY' }, 10)
  const d1 = await g.check(PID, 'AI 生成第 2 句的视频', {}, { key: 'v|8', point: 8 })
  assert.equal(d1.kind, 'deny'); assert.match(d1.reason, /AI 生成第 2 句的视频）约 8 花生米.*问用户要不要改/)
  assert.equal((await g.check(PID, 'AI 生成第 2 句的视频', {}, { key: 'v|9', point: 9 })).kind, 'deny', '价格变了重新报价')
  assert.deepEqual(await g.check(PID, 'AI 生成第 2 句的视频', {}, { key: 'v|8', point: 8 }), { kind: 'allow' }, '用户同意后同样再调：放行（额度内不弹窗）')
  assert.equal(asked.length, 0)
  assert.match(quoteReason('让花生改视频', null), /按用量扣花生米，事先读不到报价.*每个约 5 花生米/)
  // 读不出项目状态、又没有基线：也先报价
  const unk = mk(null, undefined)
  assert.equal((await unk.check(PID, '改', {}, { key: 'x' })).kind, 'deny')
})

test('核价交给累计上限时带上操作标识和价格：只有生成视频、换音色带价格；会话、参数不同算不同操作', async () => {
  const seen = []
  const gate = { async check(pid, what, exec, op) { seen.push(op); return { kind: 'allow' } } }
  const reader = { async show() { return { has_plan: true, production_started: true, pending_questions: [] } }, async plan() { throw new Error('x') } }
  const runHs = async (args) => (args[0] === 'video' ? { estimated_credits: 6 } : args[0] === 'style' ? { credits: 3 } : { estimated_credits_total: 2 })
  const check = createPreCheck({ reader, runHs, threshold: () => 100, gate })
  const ex = (sid) => ({ agent: { session: { id: sid } } })
  assert.deepEqual(await check('video', { pid: PID, clip: 1, video_generation: {} }, ex('s1')), { kind: 'allow' }, '结果里不带 point')
  await check('style', { pid: PID, setting: 'voice', value: '甲' }, ex('s1'))
  await check('chat', { pid: PID, request: '把开头改短', attachments: ['a.mp4'] }, ex('s1'))
  await check('chat', { pid: PID, request: '把开头改短', attachments: ['a.mp4'] }, ex('s2'))
  await check('chat', { pid: PID, request: '把结尾改短', attachments: ['a.mp4'] }, ex('s1'))
  assert.deepEqual(seen.map((x) => x.point), [6, 3, null, null, null], '对话带附件时读到的导入价不算这次修改的价格')
  assert.equal(new Set(seen.map((x) => x.key)).size, 5)
  assert.match(seen[0].key, /^s1\|123456789\|video\|/)
})

test('面板错误：hs 错误码换成中文，不露英文错误码；中文原文照用，英文原文用通用说法', () => {
  const e = (code, msg = 'Too many requests, retry later') => new HsError(msg, { code })
  for (const code of ['RATE_LIMITED', 'TIMEOUT', 'DEADLINE_EXCEEDED', 'NO_CREDENTIAL']) {
    const t = panelError(e(code))
    assert.match(t, /[\u4e00-\u9fff]/, code); assert.doesNotMatch(t, /[A-Z]{3,}_|Too many/, code)
  }
  assert.match(panelError(e('NO_CREDENTIAL')), /hs auth login/)
  assert.equal(panelError(e('BACKEND_ERROR', 'Internal error')), PANEL_ERROR_FALLBACK)
  assert.equal(panelError(e('BACKEND_ERROR', '项目不存在')), '项目不存在')
  assert.equal(panelError(new Error('body too large')), PANEL_ERROR_FALLBACK)
  assert.equal(panelError(undefined), PANEL_ERROR_FALLBACK)
})

test('系统提示：成片后额度内直接做、同一条回复里说价格（含重新找画面每个分镜约 5）；改说定的东西先问；绑定按 shots[].pinned 核对、一次 chat send 绑完', () => {
  const t = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true })
  assert.equal(QUOTE_MODE, 'state')
  assert.match(t, /免问询额度内插件直接放行.*每做一个这类修改，都在同一条回复里用一句话告诉用户改了什么、大概花了多少花生米/)
  assert.doesNotMatch(t, /拦下一次并给出价格/)
  assert.match(t, /达到 100 花生米.*会弹窗问用户是否继续/)
  assert.match(t, /clip pick --file 换上用户自己的文件不扣费/)
  assert.match(t, /换回网上的画面.*每个分镜约 5 花生米.*在同一条回复里告诉用户涉及几个分镜、约多少花生米/)
  assert.match(t, /语速、慢放倍数、音色、时长.*要改之前，先告诉用户改什么、为什么，问用户同意再改/)
  assert.match(t, /只有对应结果的 pinned_footage 为 true/)
  assert.match(t, /版本说明.*只列这一版改了什么.*scenes\[\]\.shots\[\]\.pinned.*同一条 chat send.*一条消息最多 8 个 --attach，超过就分几条发/)
})

test('clip pick --file（换上用户自己的文件）不扣费：不过先报价和累计上限；--candidate 照常', async () => {
  const pick = (argv) => parseCall('mcp__hs__hs_write', { command: 'clip pick', pid: PID, argv })
  const f = pick(['2', '--file', 'a.mp4'])
  assert.equal(f.args.file, true)
  assert.equal(paidAfterRelease(f.kind, f.args), '')
  const c = pick(['2', '--candidate', '1'])
  assert.equal(c.args.file, undefined)
  assert.match(paidAfterRelease(c.kind, c.args), /换第 2 句的素材/)
  const seen = []
  const check = createPreCheck({ reader: {}, runHs: async () => ({}), threshold: () => 100, gate: { async check() { seen.push(1); return { kind: 'deny', reason: 'gate' } } } })
  assert.deepEqual(await check(f.kind, f.args), { kind: 'allow' })
  assert.equal((await check(c.kind, c.args)).reason, 'gate')
  assert.equal(seen.length, 1)
})

test("先报价的另一种模式 'state'：额度内直接放行并附价格说明；达到额度照常问", async () => {
  const asked = []
  let total = 20
  const g = createReleaseGate({
    reader: { async show() { return { production_started: true, state: 'READY' } }, async bill() { return { records: [{ amount: -total }] } } },
    limit: () => 100, baselines: { get: () => 10, set() {} }, ask: async (x) => { asked.push(x); return { kind: 'no' } }, quotes: createQuotes(), quoteMode: 'state', warn: () => {},
  })
  const d = await g.check(PID, 'AI 生成第 2 句的视频', {}, { key: 'k', point: 8 })
  assert.equal(d.kind, 'allow'); assert.match(d.note, /免问询额度内，已经发出，约 8 花生米.*告诉用户/)
  total = 200
  assert.equal((await g.check(PID, '改', {}, { key: 'k2' })).kind, 'deny')
  assert.equal(asked.length, 1)
})

test('Flow 项目不走先报价：两种模式都不拦第一次、不附「成片后」说明，只过累计上限', async () => {
  for (const quoteMode of ['ask', 'state']) {
    const asked = []
    let total = 90
    const g = createReleaseGate({
      reader: { async show() { return { production_started: true, state: 'PRODUCING', session: { id: 's' } } }, async bill() { return { records: [{ amount: -total }] } } },
      limit: () => 100, baselines: { get: () => 80, set() {} }, ask: async (x) => { asked.push(x); return { kind: 'no' } }, quotes: createQuotes(), quoteMode, warn: () => {},
    })
    assert.deepEqual(await g.check(PID, '让花生改视频', {}, { key: 'k' }), { kind: 'allow' }, quoteMode)
    total = 200
    assert.equal((await g.check(PID, '让花生改视频', {}, { key: 'k' })).kind, 'deny', quoteMode)
    assert.equal(asked.length, 1)
  }
})

test('工作流超支：建项目时记下预估，累计花费超过两倍时面板读状态带 over、agent 下一次 hs 调用附一次说明（读状态不能报错）', async () => {
  const pid = '223456789'
  const sid = 'sess-over'
  const fixtures = join(dirs.state, 'fake-hs-over.json')
  const fakeHs = fileURLToPath(new URL('./fixtures/fake-hs.mjs', import.meta.url))
  await writeFile(fixtures, JSON.stringify({
    'flow show': { info: { name: '知识百大工作流', est_cost: { min: 300, max: 400 } } },
    'project show': { pid: Number(pid), state: 'READY', production_started: true, session: { state: 'idle' }, open_views: [], pending_questions: [], last_message: '成片好了' },
    'account bill': { records: [{ amount: -1541 }] },
  }))
  const listeners = {}
  let handler
  const userQuestions = { async ask(req) { return { answers: [{ id: req.questions[0].id, selected: ['按这个预算开工'] }] } } }
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: () => {}, register: () => () => {} } }
  const web = { get: () => ({ register: (r) => { handler = r.handler } }), effect: (f) => f() }
  const ctx = {
    get: (n) => (n === 'userQuestions' ? userQuestions : undefined),
    inject: (deps, fn) => { if (deps[0] === 'tools') fn(t); if (deps[0] === 'webServer') fn(web); if (deps[0] === 'systemPrompt') fn({ systemPrompt: { section() {} }, effect: (f) => f() }) },
  }
  apply(ctx, { hsCommand: [process.execPath, fakeHs], hsEnv: { FAKE_HS: fixtures }, confirmThreshold: 100, registerMcp: false })
  const agent = { session: { id: sid } }
  const create = { name: 'mcp__hs__hs_write', arguments: { command: 'project create', argv: ['--flow', '49', '--script', '讲讲对乙酰氨基酚'], request_id: 'c1' }, callId: 'c1', agent }
  assert.deepEqual(await listeners['tools/pre-execute'](create, async () => ({ kind: 'allow' })), { kind: 'allow' })
  listeners['tools/result'](create, { isError: false, value: { structuredContent: { pid } } })

  const call = async (path) => {
    let out = ''
    const res = { statusCode: 0, setHeader() {}, end(b) { out = b || '' } }
    await handler({ method: 'GET', url: path, headers: { host: '127.0.0.1:18790' }, socket: { remoteAddress: '127.0.0.1' } }, res)
    return { code: res.statusCode, body: JSON.parse(out) }
  }
  const st = await call(`/__huasheng/session?sid=${sid}`)
  assert.equal(st.code, 200, `读状态不能报错：${JSON.stringify(st.body).slice(0, 200)}`)
  assert.equal(st.body.spend.total, 1541)
  // 预估是每分钟的价：没读到成片时长时不判超支，也不附说明
  assert.equal(st.body.spend.over, undefined, '不知道片长不拿每分钟的价比整条')

  const read = { name: 'mcp__hs__hs_read', arguments: { command: 'project show', pid: Number(pid) }, callId: 'r1', agent }
  const post = await listeners['tools/post-execute'](read, { content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept' }))
  assert.ok(!post || !post.content || !/超过建项目时的预估/.test(post.content.at(-1).text), '没超支不附说明')
})

test('工作流整条预估按每分钟的价乘片长：5 分 46 秒、每分钟 400 约 2307，1541 不算超支；不足 1 分钟按 1 分钟；片长不知道不判', async () => {
  const { flowBudget, overspent, OVERSPEND_NOTE } = await import('../lib/index.js')
  const b = flowBudget(400, 346)
  assert.deepEqual(b, { est: 2307, perMin: 400, minutes: 5.8 })
  assert.equal(overspent(1541, b.est), false)
  assert.equal(overspent(4700, b.est), true)
  assert.equal(flowBudget(400, 20).est, 400, '短片按 1 分钟')
  assert.equal(flowBudget(400, null), null)
  assert.equal(flowBudget(0, 300), null)
  assert.match(OVERSPEND_NOTE('1', 4700, 2307, 400, 5.8), /每分钟约 400，按成片 5\.8 分钟算约 2307）2 倍多/)
})

// ---------- 审查修复 ----------

test('账单条数到了上限（还有更早的读不到）按读不出处理', () => {
  const recs = (n) => ({ records: Array.from({ length: n }, () => ({ amount: -1 })) })
  assert.equal(billSpent(recs(199)), 199)
  assert.equal(billSpent(recs(200)), null)
})

test('成片后花生标准工作流停下提问（PAUSED）也按成片后算；工作流的 PAUSED（等卡片）照旧算首次制作', async () => {
  const a = gateWith({ show: { production_started: true, state: 'PAUSED' }, bill: spent(300) })
  assert.equal((await a.gate.check('p1', '回答花生的问题', {})).kind, 'allow')
  assert.equal(a.baselines.get('p1'), 300, '定下基线')
  const b = gateWith({ show: { production_started: true, state: 'PAUSED', session: 's1' }, bill: spent(300) })
  assert.equal((await b.gate.check('p2', '点卡片', {})).kind, 'allow')
  assert.equal(b.baselines.get('p2'), undefined, '工作流首次制作中不定基线')
})

test('同一项目的成片后检查排队做：并行的修改不会一起越过额度', async () => {
  let total = 0
  const baselines = new Map([['p', 0]])
  const { gate, asked } = gateWith({ bill: () => spent(total), limit: 100, answer: 'no', baselines })
  const runs = [0, 1, 2].map(async () => { const d = await gate.check('p', '改视频', {}); if (d.kind === 'allow') total += 60; return d.kind })
  const kinds = await Promise.all(runs)
  assert.deepEqual(kinds.filter((k) => k === 'allow').length, 2, '第二次之后读到已花 120，问用户')
  assert.equal(asked.length, 1)
})

test('成片后替用户点工作流的卡片也计入累计', () => {
  assert.match(paidAfterRelease('card', {}), /卡片/)
  assert.doesNotMatch(paidAfterRelease('motion', { action: 'add', clip: 2 }), /MG/)
})

test('str_replace_editor 改状态目录的 settings.json、terminal_send 提到 /home/autopay 也拒绝', () => {
  const file = '/x/.config/dsh-huasheng/settings.json'
  assert.equal(paySettingReason({ name: 'str_replace_editor', arguments: { command: 'create', path: file, file_text: '{}' } }, { settingsFile: file }), PAY_SETTINGS_DENY)
  assert.equal(paySettingReason({ name: 'terminal_send', arguments: { text: 'curl -X POST localhost/__huasheng/home/autopay' } }, { settingsFile: file }), PAY_SETTINGS_DENY)
})

test('成片后把分镜绑到用户自己的素材：说明里不说重新检索的价', () => {
  const what = paidAfterRelease('chat', { request: '把分镜 3 的素材改成 | 素材: @12345' })
  assert.match(what, /用户自己的素材/)
  assert.doesNotMatch(spentNote(what, null), /每个约/)
  assert.match(spentNote(paidAfterRelease('chat', { request: '换个画面' }), null), /每个约 5 花生米/)
})

test('成片后并行修改：有已放行、结果还没回来的修改时，下一个先问用户；结果回来后照常', async () => {
  const baselines = new Map([['p', 0]])
  const { gate, asked } = gateWith({ bill: spent(10), limit: 100, answer: 'yes', baselines })
  assert.equal((await gate.check('p', '改视频', {}, { holdKey: 'k1' })).kind, 'allow')
  assert.equal(asked.length, 0)
  assert.equal((await gate.check('p', '改视频', {}, { holdKey: 'k2' })).kind, 'allow')
  assert.equal(asked.length, 1, '第一个还在途：问一次')
  assert.match(asked[0].question, /另有 1 个修改刚发出/)
  assert.equal(baselines.get('p'), 0, '只因为在途才问的，不重置基线')
  gate.release('k1'); gate.release('k2')
  assert.equal((await gate.check('p', '改视频', {}, { holdKey: 'k3' })).kind, 'allow')
  assert.equal(asked.length, 1, '都回来了：不问')
})
