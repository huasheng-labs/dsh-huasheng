import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  answersMayApprove, classifyIntent, confirmDecision, createOneShot, fastDecision, GATED, guardReason, HsError, parseCall, planQuote, pointOf, rawName, resolveAnswer, shellHsWrite,
} from '../lib/hs.js'
import { useTempDirs } from './temp-env.js'

const dirs = await useTempDirs()
const { apply, createConfirms, createPreCheck, SYSTEM_PROMPT } = await import('../lib/index.js')

const PID = '123456789'
const T = 10
const plan = (cost, extra = {}) => ({ run_id: 'r1', plan_hash: 'h1', scenes: [], ...extra, cost })
const awaiting = (estimate) => plan({ estimate, plan_hash: 'h1', cost_plan_hash: 'h1', run_id: 'r1', awaiting_approval: true, is_latest: true })
const charged = plan({ estimate: 30, plan_hash: 'h1', run_id: 'r1', awaiting_approval: false, is_latest: true })
const stale = plan({ estimate: 3, run_id: 'r1', awaiting_approval: false, is_latest: false })
const noPlanErr = () => new HsError('There is no storyboard yet', { code: 'NO_PLAN' })

/** 假的 reader / runHs：plan 可以是规划书 JSON、Error、或函数 */
function fakes({ planJson = awaiting(5), show = { has_plan: true, production_started: false, pending_questions: [] }, hs = {} } = {}) {
  const calls = []
  const reader = {
    async plan() { calls.push('plan'); const v = typeof planJson === 'function' ? planJson() : planJson; if (v instanceof Error) throw v; return v },
    async show() { calls.push('show'); if (show instanceof Error) throw show; return show },
  }
  const runHs = async (args) => {
    calls.push(args.slice(0, 2).join(' '))
    const v = hs[args.slice(0, 2).join(' ')] ?? hs[args[0]]
    if (v === undefined || v instanceof Error) throw v || new HsError('boom', { code: 'BACKEND_ERROR' })
    return v
  }
  return { reader, runHs, calls }
}
const checkWith = (opts) => { const f = fakes(opts); return { check: createPreCheck({ reader: f.reader, runHs: f.runHs, threshold: T }), calls: f.calls } }

// ---------- 报价读法 ----------

test('报价：缺失、非数字、为负一律读不到，不当 0', () => {
  assert.equal(pointOf(0), 0); assert.equal(pointOf(12.5), 12.5); assert.equal(pointOf('8'), 8)
  for (const v of [undefined, null, '', 'abc', -1, NaN, Infinity, {}, '1e3']) assert.equal(pointOf(v), null, String(v))
  assert.equal(planQuote(awaiting(undefined)).kind, 'unknown')
  assert.equal(planQuote(awaiting(-5)).kind, 'unknown')
  assert.equal(planQuote(awaiting('很多')).kind, 'unknown')
  assert.equal(planQuote(null).kind, 'unknown')
  assert.equal(planQuote(plan(undefined)).kind, 'unknown')
})

test('报价：只有最新一版且 awaiting_approval=false 才算已扣费；不是最新、版本对不上按读不到', () => {
  assert.deepEqual(planQuote(charged), { kind: 'charged' })
  assert.equal(planQuote(stale).kind, 'unknown')
  assert.match(planQuote(stale).why, /不是最新/)
  assert.equal(planQuote(plan({ estimate: 3, awaiting_approval: false })).kind, 'unknown', 'is_latest 缺失')
  assert.equal(planQuote(plan({ estimate: 3, is_latest: true })).kind, 'unknown', 'awaiting_approval 缺失')
  assert.equal(planQuote(plan({ estimate: 3, is_latest: true, awaiting_approval: true, cost_plan_hash: 'h0' })).kind, 'unknown', '报价对的是旧一版')
  assert.deepEqual(planQuote(awaiting(7)), { kind: 'awaiting', point: 7, planHash: 'h1' })
})

test('确认判定：开工一律交给人（报价多少都一样），读不到也交给人；扣过费的放行', () => {
  assert.equal(confirmDecision({ kind: 'awaiting', point: 10 }, 10).allow, false, '额度内也要人确认开工')
  assert.equal(confirmDecision({ kind: 'awaiting', point: 0 }, 10).why, 'start')
  const over = confirmDecision({ kind: 'awaiting', point: 11 }, 10)
  assert.equal(over.allow, false); assert.equal(over.human, true); assert.equal(over.why, 'start')
  assert.match(over.reason, /开始制作要用户本人确认.*11 花生米.*右侧花生面板.*不要用 plan confirm、答题或对话.*修改意见/)
  const unk = confirmDecision({ kind: 'unknown', why: '报价不是最新一版' }, 10)
  assert.equal(unk.allow, false); assert.equal(unk.why, 'unknown'); assert.match(unk.reason, /读不准.*不是最新一版/)
  assert.equal(confirmDecision(null, 10).allow, false)
  assert.equal(confirmDecision({ kind: 'charged' }, 10).allow, true)
})

// ---------- confirm_plan ----------

test('confirm_plan：额度内 / 超额度都交给人 / 读不到 / 不是最新 / 已扣费 / 还没有规划书 / 缺 pid', async () => {
  const inLimit = await checkWith({ planJson: awaiting(10) }).check('confirm', { pid: PID })
  assert.equal(inLimit.kind, 'deny', '额度内也交给人'); assert.equal(inLimit.human.why, 'start')
  const over = await checkWith({ planJson: awaiting(80) }).check('confirm', { pid: PID })
  assert.equal(over.kind, 'deny'); assert.deepEqual(over.human, { pid: PID, planHash: 'h1', point: 80, why: 'start' })
  const failed = checkWith({ planJson: new HsError('timeout', { code: 'TIMEOUT' }) })
  const r = await failed.check('confirm', { pid: PID })
  assert.equal(r.kind, 'deny'); assert.equal(r.human.why, 'unknown'); assert.match(r.reason, /读报价失败/)
  assert.equal(failed.calls.filter((c) => c === 'plan').length, 2, '读失败重试一次')
  const st = await checkWith({ planJson: stale }).check('confirm', { pid: PID })
  assert.equal(st.kind, 'deny'); assert.match(st.reason, /不是最新/)
  assert.deepEqual(await checkWith({ planJson: charged }).check('confirm', { pid: PID }), { kind: 'allow' })
  const np = await checkWith({ planJson: noPlanErr() }).check('confirm', { pid: PID })
  assert.equal(np.kind, 'deny'); assert.equal(np.human, undefined); assert.match(np.reason, /还没有规划书.*hs_read wait.*hs_commit plan confirm/)
  const nopid = await checkWith().check('confirm', {})
  assert.equal(nopid.kind, 'deny'); assert.match(nopid.reason, /pid/)
})

// ---------- agent 调 plan confirm：弹窗请用户批准 ----------

/** 带弹窗和确认登记的核价；answer 是弹窗的结果（或函数） */
function confirmWith({ answer = { kind: 'yes' }, planJson = awaiting(5), withAsk = true, delegated = () => false } = {}) {
  const f = fakes({ planJson })
  const asks = []
  const confirms = createConfirms()
  const ask = withAsk ? async (q) => { asks.push(q); return typeof answer === 'function' ? answer(q) : answer } : null
  return { check: createPreCheck({ reader: f.reader, runHs: f.runHs, threshold: T, ask, confirms, delegated }), asks, confirms, calls: f.calls }
}

test('agent 确认：额度内也每次弹窗；同意后放行一次并登记正在确认，弹窗写版本、报价、扣花生米', async () => {
  const { check, asks, confirms } = confirmWith({ planJson: { ...awaiting(5), version: 3 } })
  const d = await check('confirm', { pid: PID })
  assert.deepEqual(d, { kind: 'allow', confirm: { pid: PID, planHash: 'h1', point: 5 } })
  assert.equal(asks.length, 1, '报价 5 在免问询额度 10 内也问')
  assert.equal(asks[0].header, '开始制作')
  assert.match(asks[0].question, /第 3 版规划书.*报价 5 花生米/)
  assert.match(asks[0].detail, /开始制作并扣花生米/)
  assert.equal(asks[0].yes.label, '开始制作')
  assert.equal(confirms.busy(PID).by, 'agent')
  // 这一次还没跑完：再调不再问，直接拦
  const again = await check('confirm', { pid: PID })
  assert.equal(again.kind, 'deny'); assert.match(again.reason, /正在确认/); assert.equal(asks.length, 1)
  // 确认过了（面板或 agent）：同一版不再问、不再确认
  confirms.release(PID); confirms.mark(PID, 'h1', 'panel')
  const done = await check('confirm', { pid: PID })
  assert.equal(done.kind, 'deny'); assert.match(done.reason, /已经确认过/); assert.equal(asks.length, 1)
})

test('agent 确认：用户拒绝或关掉弹窗就拦下，叫 agent 停下问要改什么', async () => {
  const no = confirmWith({ answer: { kind: 'no', custom: '开头再改改' } })
  const d = await no.check('confirm', { pid: PID })
  assert.equal(d.kind, 'deny'); assert.equal(d.human, undefined)
  assert.match(d.reason, /用户选择先不做.*5 花生米.*没有扣花生米.*开头再改改.*停下来问用户想改什么/)
  assert.equal(no.confirms.busy(PID), null, '没占住')
  const cancel = await confirmWith({ answer: { kind: 'cancel' } }).check('confirm', { pid: PID })
  assert.equal(cancel.kind, 'deny'); assert.match(cancel.reason, /关掉了.*停下来问用户想改什么/)
})

test('agent 确认：没法弹窗、没有弹窗服务、读不准报价时退回请用户在面板确认', async () => {
  for (const c of [confirmWith({ answer: { kind: 'unavailable' } }), confirmWith({ withAsk: false })]) {
    const d = await c.check('confirm', { pid: PID })
    assert.equal(d.kind, 'deny'); assert.deepEqual(d.human, { pid: PID, planHash: 'h1', point: 5, why: 'start' })
    assert.match(d.reason, /已在右侧花生面板请用户确认/)
  }
  const unk = confirmWith({ planJson: stale })
  const d = await unk.check('confirm', { pid: PID })
  assert.equal(d.kind, 'deny'); assert.equal(d.human.why, 'unknown'); assert.equal(unk.asks.length, 0)
})

test('agent 确认：还有待填的分镜时先拦下，不问用户', async () => {
  const planJson = { ...awaiting(5), scenes: [{ id: 'A01', title: '开头', shots: [{ script: '一。', to_fill: true }] }] }
  const c = confirmWith({ planJson })
  const d = await c.check('confirm', { pid: PID })
  assert.equal(d.kind, 'deny'); assert.equal(d.human, undefined); assert.match(d.reason, /待填用户素材的分镜/)
  assert.equal(c.asks.length, 0)
})

test('agent 确认：问用户期间面板上确认了、规划书或报价变了，都不放行', async () => {
  let c
  c = confirmWith({ answer: () => { c.confirms.mark(PID, 'h1', 'panel'); return { kind: 'yes' } } })
  const panelFirst = await c.check('confirm', { pid: PID })
  assert.equal(panelFirst.kind, 'deny'); assert.match(panelFirst.reason, /已经确认过/)
  assert.equal(c.confirms.busy(PID), null)
  let n = 0
  const changed = confirmWith({ planJson: () => (++n === 1 ? awaiting(5) : { ...awaiting(5), plan_hash: 'h2', cost: { ...awaiting(5).cost, plan_hash: 'h2', cost_plan_hash: 'h2' } }) })
  const d = await changed.check('confirm', { pid: PID })
  assert.equal(d.kind, 'deny'); assert.match(d.reason, /规划书已经更新.*重新询问/)
  let m = 0
  const repriced = confirmWith({ planJson: () => awaiting(++m === 1 ? 5 : 9) })
  const r = await repriced.check('confirm', { pid: PID })
  assert.equal(r.kind, 'deny'); assert.match(r.reason, /报价已变为 9 花生米/)
})

test('agent 确认：对话、答题里的「确认」「开始制作」改走 plan confirm，不弹窗', async () => {
  const show = { has_plan: true, production_started: false, pending_questions: [] }
  const f = fakes({ planJson: awaiting(5), show })
  const asks = []
  const check = createPreCheck({ reader: f.reader, runHs: f.runHs, threshold: T, ask: async (q) => { asks.push(q); return { kind: 'yes' } }, confirms: createConfirms() })
  const chat = await check('chat', { pid: PID, request: '确认，开始制作' })
  assert.equal(chat.kind, 'deny'); assert.equal(chat.human, undefined)
  assert.match(chat.reason, /不要用 chat send、chat answer.*hs_commit plan confirm.*弹窗请用户批准价格/)
  const q = { ...show, pending_questions: [{ question: '是否确认开始制作？', options: ['确认', '修改'] }] }
  const f2 = fakes({ planJson: awaiting(5), show: q })
  const answer = await createPreCheck({ reader: f2.reader, runHs: f2.runHs, threshold: T, ask: async () => ({ kind: 'yes' }) })('answer', { pid: PID, answers: ['1'] })
  assert.equal(answer.kind, 'deny'); assert.match(answer.reason, /hs_commit plan confirm/)
  assert.equal(asks.length, 0)
})

// ---------- 批准语义 ----------

test('批准语义：中英文常见说法判为批准', () => {
  for (const t of ['确认', '确认，开始制作', '开始制作吧', '可以开始了', '就这样做', '做吧', '没问题就做', '开始生成', '同意', '就按这个来', '好的', '可以', 'OK', '嗯嗯！', '没问题',
    'Approve', 'I approve the storyboard', 'go ahead', 'Start production', 'LGTM', 'looks good, proceed', "let's go", '开头改一下，然后开始制作', '能不能开始制作？']) {
    assert.equal(classifyIntent(t), 'approval', t)
  }
})

test('批准语义：修改意见、明说先别开始、提问不误伤', () => {
  for (const t of ['把第二段改短一点', '开头换成航拍画面', '不要动画', '语速再快一点', '删掉第三句', '标题改成「秋天」', 'make it livelier', 'replace the opening shot', 'use a warmer voice']) {
    assert.equal(classifyIntent(t), 'modification', t)
  }
  for (const t of ['先别开始制作，我再想想', '不要确认', "don't start yet", 'do not approve']) assert.equal(classifyIntent(t), 'hold', t)
  for (const t of ['这个价格为什么这么高', '大概要多久出片？']) assert.equal(classifyIntent(t), 'question', t)
  for (const t of ['', '   ', '嗯……那个', '秋天的感觉']) assert.equal(classifyIntent(t), 'unclear', JSON.stringify(t))
})

test('答题：序号和字母换成选项原文；问题像审批时只放行修改 / 先别开始', () => {
  const q = [{ question: '规划书已经写好，是否确认开始制作？', options: ['确认，开始制作', '我还要修改'] }]
  assert.equal(resolveAnswer('1', q[0].options), '确认，开始制作')
  assert.equal(resolveAnswer('B', q[0].options), '我还要修改')
  assert.equal(answersMayApprove(q, ['1']), true)
  assert.equal(answersMayApprove(q, ['A']), true)
  assert.equal(answersMayApprove(q, ['2']), false, '选「我还要修改」')
  assert.equal(answersMayApprove(q, ['把开头改短']), false)
  assert.equal(answersMayApprove(q, ['先别开始']), false)
  assert.equal(answersMayApprove(q, ['秋天的感觉']), true, '审批题下拿不准的回答当批准')
  const voice = [{ question: '选哪个音色？', options: ['甲', '乙'] }]
  assert.equal(answersMayApprove(voice, ['甲']), false)
  assert.equal(answersMayApprove(voice, ['好的']), true, '回答本身是批准语义')
  assert.equal(answersMayApprove([], ['甲']), true, '读不到问题时按可能是审批')
})

test('answer_question：规划书超阈值时批准回答被拦、请人确认；阈值内、非审批题、修改回答放行', async () => {
  const q = { has_plan: true, production_started: false, pending_questions: [{ question: '是否确认当前规划方案并开始制作？', options: ['确认，开始制作', '修改'] }] }
  const blocked = await checkWith({ planJson: awaiting(80), show: q }).check('answer', { pid: PID, answers: ['1'] })
  assert.equal(blocked.kind, 'deny'); assert.equal(blocked.human, undefined, '不再请人去面板'); assert.match(blocked.reason, /这次回答会批准的规划书报价 80 花生米.*不要用 chat send、chat answer.*hs_commit plan confirm/)
  assert.equal((await checkWith({ planJson: awaiting(5), show: q }).check('answer', { pid: PID, answers: ['1'] })).kind, 'deny', '额度内答题批准也交给人')
  const mod = checkWith({ planJson: awaiting(80), show: q })
  assert.deepEqual(await mod.check('answer', { pid: PID, answers: ['修改：开头换成航拍'] }), { kind: 'allow' })
  assert.ok(!mod.calls.includes('plan'), '修改回答不用读报价')
  const voice = { ...q, pending_questions: [{ question: '选哪个音色？', options: ['甲', '乙'] }] }
  assert.deepEqual(await checkWith({ planJson: awaiting(80), show: voice }).check('answer', { pid: PID, answers: ['甲'] }), { kind: 'allow' })
  // 读不到项目状态：按可能是审批处理，再看报价
  const noShow = await checkWith({ planJson: awaiting(80), show: new Error('x') }).check('answer', { pid: PID, answers: ['甲'] })
  assert.equal(noShow.kind, 'deny')
  // 报价读不到：拦
  const unk = await checkWith({ planJson: new Error('x'), show: q }).check('answer', { pid: PID, answers: ['确认'] })
  assert.equal(unk.kind, 'deny'); assert.match(unk.reason, /hs_commit plan confirm/)
  // 已扣费 / 已在制作：不是在批准规划书
  assert.deepEqual(await checkWith({ planJson: charged, show: q }).check('answer', { pid: PID, answers: ['确认'] }), { kind: 'allow' })
  assert.deepEqual(await checkWith({ planJson: awaiting(80), show: { ...q, production_started: true } }).check('answer', { pid: PID, answers: ['确认'] }), { kind: 'allow' })
})

test('answer_question 带 video_generation：先报价，超阈值或读不到交给审批', async () => {
  const vg = { prompt: 'p', model: 'm', resolution: '720p', ratio: '16:9', duration: 5 }
  const show = { has_plan: true, production_started: true, pending_questions: [{ question: '视频生成', options: [] }] }
  assert.deepEqual(await checkWith({ show, hs: { 'video generate': { estimated_credits: 8 } } }).check('answer', { pid: PID, video_generation: vg }), { kind: 'allow' })
  const over = await checkWith({ show, hs: { 'video generate': { estimated_credits: 60 } } }).check('answer', { pid: PID, video_generation: vg })
  assert.equal(over.kind, 'ask'); assert.match(over.displayReason.zh, /约 60 花生米.*超过.*10/)
  const unk = await checkWith({ show, hs: {} }).check('answer', { pid: PID, video_generation: vg })
  assert.equal(unk.kind, 'ask'); assert.match(unk.reason, /读不到报价/)
})

test('ask_agent：批准语义 / 拿不准超阈值时拦；修改意见不读报价直接放行；阈值内放行', async () => {
  const show = { has_plan: true, production_started: false, pending_questions: [] }
  for (const request of ['开始制作', '确认，就这样做', 'go ahead', '好的', '秋天的感觉']) {
    const r = await checkWith({ planJson: awaiting(80), show }).check('chat', { pid: PID, request })
    assert.equal(r.kind, 'deny', request); assert.equal(r.human, undefined); assert.match(r.reason, /这条消息会批准的规划书.*hs_commit plan confirm.*只写要改什么/)
  }
  const mod = checkWith({ planJson: awaiting(80), show })
  assert.deepEqual(await mod.check('chat', { pid: PID, request: '把开头改得更有冲击力' }), { kind: 'allow' })
  assert.deepEqual(mod.calls, [], '修改意见不读 hs')
  assert.equal((await checkWith({ planJson: awaiting(10), show }).check('chat', { pid: PID, request: '开始制作' })).kind, 'deny', '额度内对话批准也交给人')
  assert.deepEqual(await checkWith({ planJson: noPlanErr(), show: { has_plan: false } }).check('chat', { pid: PID, request: '做吧' }), { kind: 'allow' })
  const unk = await checkWith({ planJson: stale, show }).check('chat', { pid: PID, request: '确认' })
  assert.equal(unk.kind, 'deny'); assert.match(unk.reason, /hs_commit plan confirm/)
})

test('素材导入按秒扣：有报价按阈值守，部分读不到交给审批', async () => {
  assert.deepEqual(await checkWith({ hs: { 'material add': { estimated_credits_total: 3 } } }).check('material', { action: 'add', material: ['/a.mp4'] }), { kind: 'allow' })
  assert.equal((await checkWith({ hs: { 'material add': { estimated_credits_total: 30 } } }).check('create', { script: 'x', material: ['/a.mp4'] })).kind, 'ask')
  assert.equal((await checkWith({ hs: { 'material add': { estimated_credits_total: 0, estimated_credits_partial: true } } }).check('material', { material: ['https://x/a.mp4'] })).kind, 'ask')
  const none = checkWith()
  assert.deepEqual(await none.check('create', { script: 'x' }), { kind: 'allow' })
  assert.deepEqual(await none.check('material', { material: ['61799'] }), { kind: 'allow' }, '素材库里已有的 id 不用核价')
  assert.deepEqual(none.calls, [])
  const att = await checkWith({ hs: { 'material add': { estimated_credits_total: 50 } } }).check('chat', { pid: PID, request: '用这段素材做开头', attachments: ['/a.mp4'] })
  assert.equal(att.kind, 'ask')
})

test('generate_clip_video：先报价，阈值内放行，超阈值或读不到交给审批', async () => {
  const a = { pid: PID, clip: 2, video_generation: { prompt: 'p', model: 'm', resolution: '720p', ratio: '16:9', duration: 5 } }
  assert.deepEqual(await checkWith({ hs: { 'video generate': { estimated_credits: 10 } } }).check('video', a), { kind: 'allow' })
  assert.equal((await checkWith({ hs: { 'video generate': { estimated_credits: 11 } } }).check('video', a)).kind, 'ask')
  assert.equal((await checkWith({ hs: { 'video generate': { estimated_credits: 'n/a' } } }).check('video', a)).kind, 'ask')
  assert.equal((await checkWith({ hs: {} }).check('video', a)).kind, 'ask')
})

test('style：只有真换音色要报价；预览、别的设置不读 hs', async () => {
  const free = checkWith()
  for (const a of [{ pid: PID, setting: 'voice', value: '甲', preview: true }, { pid: PID, setting: 'speed', value: '1.2' }, { pid: PID, setting: 'subtitle', value: 'off' }]) {
    assert.deepEqual(await free.check('style', a), { kind: 'allow' })
  }
  assert.deepEqual(free.calls, [])
  const voice = { pid: PID, setting: 'voice', value: '甲' }
  assert.deepEqual(await checkWith({ hs: { 'style voice': { credits: 0, cost_only: true } } }).check('style', voice), { kind: 'allow' })
  assert.equal((await checkWith({ hs: { 'style voice': { credits: 40, cost_only: true } } }).check('style', voice)).kind, 'ask')
  assert.equal((await checkWith({ hs: {} }).check('style', voice)).kind, 'ask')
})

test('enable_fast_mode：规划态可撤的切换放行；排队中升级（撤不回）或读不出阶段交给审批', async () => {
  assert.deepEqual(fastDecision({ is_fast: false, backend_state: 0, reversible: true }), { allow: true })
  assert.deepEqual(fastDecision({ is_fast: true, backend_state: -1 }), { allow: true })
  assert.deepEqual(fastDecision({ is_fast: false, backend_state: -1, upgrade_point: 20, reversible: false }), { allow: false, why: 'irreversible', point: 20 })
  assert.equal(fastDecision({ is_fast: false, backend_state: 0, reversible: false }).allow, false)
  assert.equal(fastDecision(null).allow, false)
  assert.deepEqual(await checkWith({ hs: { fast: { is_fast: false, backend_state: 0, reversible: true } } }).check('fast', { pid: PID }), { kind: 'allow' })
  const q = await checkWith({ hs: { fast: { is_fast: false, backend_state: -1, upgrade_point: 3, reversible: false } } }).check('fast', { pid: PID })
  assert.equal(q.kind, 'ask'); assert.match(q.displayReason.zh, /排队.*约 3 花生米.*撤不回/)
  assert.equal((await checkWith({ hs: {} }).check('fast', { pid: PID })).kind, 'ask')
})

// ---------- guard ----------

const call = (entry, command, argv = [], pid = Number(PID), callId = `c-${entry}-${command}`) => ({ name: `mcp__hs__${entry}`, callId, arguments: { command, argv, ...(pid ? { pid } : {}) } })

test('工具名：任意 serverName 下的 hs 入口都认；旧版 huasheng_* 认作 legacy；别的工具不认', () => {
  assert.equal(rawName('mcp__hs__hs_commit'), 'hs_commit')
  assert.equal(rawName('mcp__my_hs__hs_read'), 'hs_read')
  assert.equal(rawName('mcp__hs__huasheng_confirm_plan'), 'legacy')
  assert.equal(rawName('mcp____hs_read'), '', '服务名不能为空')
  assert.equal(rawName('mcp__other__tts'), '')
  assert.equal(rawName('bash'), '')
  assert.equal(rawName(undefined), '')
})

test('guard：旧版 hs 的工具一律拦下，请用户升级', () => {
  const approved = createOneShot()
  for (const n of ['huasheng_confirm_plan', 'huasheng_get_project', 'huasheng_cli_run']) {
    assert.match(guardReason({ name: `mcp__hs__${n}`, callId: 'c', arguments: {} }, { approved }), /只支持 hs 0\.7\.0 以上/, n)
  }
})

test('guard：只读入口和卡片入口放行', () => {
  const approved = createOneShot()
  for (const e of ['hs_read', 'hs_help', 'hs_job', 'hs_login', 'hs_version', 'hs_app_plan']) {
    assert.equal(guardReason(call(e, 'plan show'), { approved }), undefined, e)
  }
})

test('parseCall：按命令名读成动作和参数', () => {
  const r = (entry, command, argv, pid) => { const x = parseCall(`mcp__hs__${entry}`, { command, argv, pid }); return [x.kind, x.args] }
  assert.deepEqual(r('hs_commit', 'plan confirm', [], 1), ['confirm', { pid: '1' }])
  assert.deepEqual(r('hs_commit', 'plan confirm', ['--estimate'], 1), ['', { pid: '1' }], '--estimate 只是报价')
  assert.deepEqual(r('hs_write', 'chat send', ['开始', '制作'], 1), ['chat', { pid: '1', request: '开始 制作', attachments: [] }])
  assert.deepEqual(r('hs_commit', 'chat send', ['换素材', '--attach', 'a.mp4'], 1), ['chat', { pid: '1', request: '换素材', attachments: ['a.mp4'] }])
  assert.deepEqual(r('hs_write', 'chat answer', ['1'], 1), ['answer', { pid: '1', answers: ['1'] }])
  assert.deepEqual(r('hs_commit', 'chat answer', ['--video-generation', '{"model":"m"}'], 1), ['answer', { pid: '1', answers: [], video_generation: { model: 'm' } }])
  assert.deepEqual(r('hs_commit', 'video generate', ['--clip', '3', '--spec={"a":1}'], 1), ['video', { pid: '1', clip: '3', video_generation: { a: 1 } }])
  assert.deepEqual(r('hs_commit', 'style', ['voice', '花知微'], 1), ['style', { pid: '1', setting: 'voice', value: '花知微' }])
  assert.deepEqual(r('hs_commit', 'style', ['voice', '花知微', '--preview'], 1), ['style', { pid: '1', setting: 'voice', value: '花知微', preview: true }])
  assert.deepEqual(r('hs_commit', 'style', ['voice'], 1), ['', { pid: '1' }], '只看设置')
  assert.deepEqual(r('hs_commit', 'fast on', [], 1), ['fast', { pid: '1' }])
  assert.deepEqual(r('hs_commit', 'project create', ['--script', 'x', '--material', 'a.mp4,12']), ['create', { material: ['a.mp4', '12'], script: 'x', preference: '' }])
  assert.deepEqual(r('hs_commit', 'material add', ['a.mp4', 'b.png']), ['material', { material: ['a.mp4', 'b.png'] }])
  assert.deepEqual(r('hs_write', 'clip edit', ['2', '--text', '新的话'], 1), ['clip', { pid: '1', action: 'edit', clip: '2', text: '新的话' }])
  assert.deepEqual(r('hs_write', 'clip rm', ['2'], 1), ['clip', { pid: '1', action: 'remove', clip: '2', text: '' }])
  assert.deepEqual(r('hs_write', 'clip pick', ['4', '--candidate', '2'], 1), ['footage', { pid: '1', clip: '4' }])
  assert.deepEqual(r('hs_write', 'mg add', ['--clip', '5', '做个对比'], 1), ['motion', { pid: '1', action: 'add', clip: '5', text: '做个对比' }])
  assert.deepEqual(r('hs_write', 'mg hide', ['200003'], 1), ['motion', { pid: '1', action: 'hide', animation: '200003', text: '' }])
  assert.deepEqual(r('hs_write', 'history undo', [], 1), ['history', { pid: '1', action: 'undo', version: '' }])
  assert.deepEqual(r('hs_write', 'publish', [], 1), ['', { pid: '1' }], '不带 --submit 只是准备投稿')
  assert.deepEqual(r('hs_read', 'clip ls', [], 1), ['clips', { pid: '1' }])
  assert.equal(r('hs_write', 'chat send', ['--pid', '7', 'x'])[1].pid, '7', 'argv 里的 --pid 也认')
  assert.equal(r('hs_read', 'project show', ['288'])[1].pid, '288', 'project show 的位置参数是项目号')
})

test('guard：删除、投稿、发布 Flow、升级、一步成片、没见过的 commit 命令和入口一律交给人', () => {
  const approved = createOneShot()
  for (const [entry, command, argv] of [
    ['hs_commit', 'project rm', []], ['hs_commit', 'material rm', ['1']], ['hs_commit', 'pref rm', ['1']], ['hs_commit', 'mg rm', ['1']],
    ['hs_commit', 'publish', ['--submit']], ['hs_commit', 'flow publish', []], ['hs_commit', 'flow edit', ['1']], ['hs_commit', 'flow rm', ['1']],
    ['hs_commit', 'upgrade', []], ['hs_commit', 'make', ['--script', 'x']], ['hs_write', 'flow shell', ['s1']], ['hs_commit', 'something new', []], ['hs_unknown', 'x', []],
  ]) {
    assert.match(guardReason(call(entry, command, argv), { approved }), /用户本人|右侧花生面板确认|用户批准价格/, `${entry} ${command}`)
  }
})

test('guard：要核价的命令只放行核过价的那一次，用后即删；不扣费的写直接放行；过期清理', () => {
  let t = 0
  const approved = createOneShot({ ttlMs: 1000, now: () => t })
  for (const [entry, command, argv] of [['hs_commit', 'plan confirm', []], ['hs_write', 'chat send', ['x']], ['hs_write', 'chat answer', ['1']], ['hs_commit', 'video generate', ['--clip', '1']],
    ['hs_commit', 'style', ['voice', '甲']], ['hs_commit', 'fast on', []], ['hs_write', 'project create', ['--script', 'x']], ['hs_commit', 'material add', ['a.mp4']],
    ['hs_write', 'clip edit', ['2']], ['hs_write', 'clip pick', ['2']], ['hs_write', 'mg edit', ['1', '大一点']]]) {
    const exec = call(entry, command, argv)
    assert.match(guardReason(exec, { approved }), /没有经过插件的报价核对/, command)
    approved.add(exec.callId)
    assert.equal(guardReason(exec, { approved }), undefined, command)
    assert.match(guardReason(exec, { approved }), /没有经过/, `${command}：用过一次就失效`)
  }
  for (const [command, argv] of [['history undo', []], ['export', []], ['task stop', ['run:1']], ['fast off', []]]) {
    assert.equal(guardReason(call('hs_write', command, argv), { approved }), undefined, command)
  }
  approved.add('old'); t = 2000; approved.add('new')
  assert.equal(approved.size, 1, '过期的被清掉')
  assert.equal(approved.take('old'), false)
})

test('shell 兜底：hs 写命令被拦，含常见绕法和旧写法；只读命令不误拦', () => {
  const hit = ['hs make --script x', 'hs  plan confirm --pid 1', '/path/to/hs make', 'npx @superlcr/hs publish --pid 1', 'npx -y @superlcr/hs@0.6.0 plan confirm', 'npx @huasheng-labs/hs publish --pid 1', 'npx -y @huasheng-labs/hs@0.7.1 plan confirm', 'hs host call --pid 1 --view v1 --name confirm_plan', '$HOME/.hs/bin/hs host call --pid 1 --view v1 --name n',
    'cd /tmp && hs plan confirm --pid 1', 'HS_HOST=x hs fast on --pid 1', 'hs --json plan confirm', 'hs --pid 1 chat send 开始制作', 'hs chat answer --pid 1 1',
    'hs project rm 1', 'hs material rm 3', 'hs material add a.mp4', 'hs pref rm 2', 'hs video generate --pid 1 --clip 2', 'hs settings voice 甲 --pid 1', 'hs style voice 甲 --pid 1',
    'hs mg rm 3', 'hs flow edit 9', 'hs upgrade', 'hs project create --script a', 'hs clip retry --pid 1 --clip 2', 'hs flow publish', 'hs flow shell ab12cd34',
    'bash -c "hs make --script x"', 'for p in 1 2; do hs plan confirm --pid $p; done', '~/bin/hs publish']
  for (const c of hit) assert.ok(shellHsWrite(c), c)
  const miss = ['hs project show --pid 1', 'hs plan show --pid 1', 'hs account --json', 'hs chat history', 'hs settings voice', 'hs style voice', 'hs upgrade --check', 'hs history ls', 'hs flow ls', 'make test', 'echo hs', 'git commit -m "plan confirm"', 'ls ths make']
  for (const c of miss) assert.equal(shellHsWrite(c), '', c)
  // 配置的 hsCommand（wrapper 脚本）也认
  assert.ok(shellHsWrite('/opt/x/hs-wrapper.sh plan confirm --pid 1', '/opt/x/hs-wrapper.sh'))
  assert.ok(shellHsWrite('hs-wrapper.sh make', '/opt/x/hs-wrapper.sh'))
  assert.ok(shellHsWrite('bun run /src/cli/main.ts publish', 'bun run /src/cli/main.ts'))
  const approved = createOneShot()
  assert.match(guardReason({ name: 'bash', callId: 'b', arguments: { command: 'hs plan confirm --pid 1' } }, { approved, serverName: 'hs' }), /不要在命令行里运行 hs 的写操作.*plan confirm.*mcp__hs__hs_read/)
  assert.match(guardReason({ name: 'pwsh', callId: 'b', arguments: { command: 'hs make' } }, { approved }), /命令行/)
  assert.equal(guardReason({ name: 'bash', callId: 'b', arguments: { command: 'hs project show --pid 1' } }, { approved }), undefined)
})

// ---------- 接上 dsh：pre-execute → guard、请人确认 ----------

test('接入：对话批准被拦、改走 plan confirm；没法弹窗时确认退回面板；成片后的修改走额度；shell 写命令被拦', async () => {
  const fixtures = join(dirs.state, 'fake-hs.json')
  await writeFile(fixtures, JSON.stringify({
    'project show': { pid: Number(PID), state: 'PLAN_READY', has_plan: true, production_started: false, pending_questions: [] },
    'plan confirm --estimate': awaiting(80),
  }))
  const fakeHs = fileURLToPath(new URL('./fixtures/fake-hs.mjs', import.meta.url))
  const listeners = {}
  let guard
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: (g) => { guard = g } } }
  const ctx = { inject: (deps, fn) => { if (deps[0] === 'tools') fn(t) } }
  apply(ctx, { hsCommand: [process.execPath, fakeHs], hsEnv: { FAKE_HS: fixtures }, confirmThreshold: T, registerMcp: false })
  const exec = (name, args, callId) => ({ name, arguments: args, callId, agent: { session: { id: 'sess-1' } } })
  const allowNext = async () => ({ kind: 'allow' })

  const e1 = exec('mcp__whatever__hs_write', { command: 'chat send', argv: ['直接开始制作'], pid: Number(PID), request_id: 'r1' }, 'c1')
  const d1 = await listeners['tools/pre-execute'](e1, allowNext)
  assert.equal(d1.kind, 'deny'); assert.match(d1.reason, /80 花生米.*改用|80 花生米.*hs_commit plan confirm/)
  assert.match(guard(e1), /没有经过/, 'guard 也不放行')

  await writeFile(fixtures, JSON.stringify({ 'project show': { pid: Number(PID), has_plan: true, production_started: false }, 'plan confirm --estimate': awaiting(9) }))
  const e2 = exec('mcp__hs__hs_commit', { command: 'plan confirm', pid: Number(PID), request_id: 'r2' }, 'c2')
  const d2 = await listeners['tools/pre-execute'](e2, allowNext)
  assert.equal(d2.kind, 'deny', '没法弹窗：退回请人在面板确认'); assert.match(d2.reason, /开始制作要用户本人确认/)
  const sessions = JSON.parse(await readFile(join(dirs.state, 'sessions.json'), 'utf8'))
  assert.match(sessions.sessions['sess-1'].resultKey, /^confirm:123456789:h1/, '面板请人确认')
  assert.match(guard(e2), /没有经过/)

  const e3 = exec('mcp__hs__hs_write', { command: 'chat send', argv: ['把第3镜换成夜景'], pid: Number(PID), request_id: 'r3' }, 'c3')
  assert.equal((await listeners['tools/pre-execute'](e3, allowNext)).kind, 'allow', '修改意见放行')
  assert.equal(guard(e3), undefined, '核过价的那一次 guard 放行')

  assert.match(guard(exec('bash', { command: 'hs plan confirm --pid 123456789' }, 'c4')), /命令行/)
})

test('建项目只带素材库 id：已导入过、不扣费，不核价直接放行；带本地文件仍核价', async () => {
  const { check, calls } = checkWith({ hs: { 'material add': { estimated_credits_total: 3 } } })
  assert.equal((await check('create', { material: ['61799', '61800'] })).kind, 'allow')
  assert.equal(calls.filter((c) => c === 'material add').length, 0)
  assert.equal((await check('create', { material: ['61799', '/x/a.mp4'] })).kind, 'allow')
  assert.equal(calls.filter((c) => c === 'material add').length, 1)
})

test('一次性放行：等人审批很久（超过 10 分钟）后仍认得这次核过价的调用', () => {
  let t = 0
  const o = createOneShot({ ttlMs: 6 * 3600_000, now: () => t })
  o.add('k')
  t = 18 * 60_000
  assert.equal(o.take('k'), true)
})

// ---------- pinnedFootage 开关：默认关 ----------

/** 接上假的 dsh：返回 pre-execute 监听器和系统提示 */
function mountGuard(fixtures, config = {}) {
  const fakeHs = fileURLToPath(new URL('./fixtures/fake-hs.mjs', import.meta.url))
  const listeners = {}
  let prompt
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: () => {} } }
  const sp = { systemPrompt: { section: (s) => { prompt = s.text } }, effect: (f) => f() }
  const ctx = { inject: (deps, fn) => { if (deps[0] === 'tools') fn(t); if (deps[0] === 'systemPrompt') fn(sp) } }
  apply(ctx, { hsCommand: [process.execPath, fakeHs], hsEnv: { FAKE_HS: fixtures }, confirmThreshold: T, registerMcp: false, ...config })
  return { listeners, prompt: () => prompt() }
}

test('带 --with-caption 的导入以 hs 实时能力为准，旧 profile 开关不能放行', async () => {
  const fixtures = join(dirs.state, 'fake-hs-pinned-capability.json')
  const exec = (callId) => ({ name: 'mcp__hs__hs_write', callId, arguments: { command: 'material add', argv: ['/a.mp4', '--with-caption', '{"description":"猫"}'] }, agent: { session: { id: 'sess-sw' } } })
  const next = async () => ({ kind: 'allow' })
  await writeFile(fixtures, JSON.stringify({ 'material add --estimate': { estimated_credits_total: 30 } }))
  const app = mountGuard(fixtures, { pinnedFootage: true })
  const denied = await app.listeners['tools/pre-execute'](exec('s1'), next)
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /去掉 --with-caption 重新报价/)
  await writeFile(fixtures, JSON.stringify({ account: { capabilities: { pinned_footage: false, material_caption: true } } }))
  assert.equal((await app.listeners['tools/pre-execute'](exec('s2'), next)).kind, 'allow')
  assert.match(app.prompt(), /只有对应结果的 pinned_footage 为 true/)
  assert.match(app.prompt(), /capabilities\.material_caption 明确为 true/)
})

test('agent 确认：开着 pinned 时询问里写几个分镜用用户素材；没绑素材时明说都用花生找的画面；没开 pinned 不写', async () => {
  const shots = (n, mine) => [{ shots: Array.from({ length: n }, (_, i) => (i < mine ? { pinned: true, material: String(100 + i) } : {})) }]
  const none = confirmWith({ planJson: { ...awaiting(5), pinned_footage: true, scenes: shots(4, 0) } })
  await none.check('confirm', { pid: PID })
  assert.match(none.asks[0].question, /没有指定你的素材，4 个分镜都用花生找的画面/)
  const some = confirmWith({ planJson: { ...awaiting(5), pinned_footage: true, scenes: shots(5, 3) } })
  await some.check('confirm', { pid: PID })
  assert.match(some.asks[0].question, /其中 3 个分镜用你的素材，2 个用花生找的画面/)
  const off = confirmWith({ planJson: { ...awaiting(5), scenes: shots(4, 0) } })
  await off.check('confirm', { pid: PID })
  assert.doesNotMatch(off.asks[0].question, /素材/)
})

test('agent 确认：用户把确认交给 agent 时额度内不弹窗直接开工（确认成功后再附说明）；超额照常弹窗', async () => {
  const exec = { agent: { session: { id: 's1' } } }
  const { check, asks, confirms } = confirmWith({ planJson: { ...awaiting(5), version: 2 }, delegated: (sid) => sid === 's1' })
  const d = await check('confirm', { pid: PID }, exec)
  assert.equal(d.kind, 'allow'); assert.equal(asks.length, 0, '额度内不问')
  assert.equal(d.note, undefined, '确认成功前不附「已替你确认」')
  assert.match(d.confirm.byAgent, /第 2 版规划书，约 5 花生米/)
  assert.ok(confirms.busy(PID), '登记了正在确认')
  const over = confirmWith({ planJson: awaiting(T + 1), delegated: () => true })
  await over.check('confirm', { pid: PID }, exec)
  assert.equal(over.asks.length, 1, '超过额度照常问')
})

test('系统提示和 hs 0.7.0 的入口对得上：chat answer 走 hs_write，升级 hs 交给用户', () => {
  const p = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true })
  assert.match(p, /用 hs_write chat answer 替用户答（带 --video-generation 时是 hs_commit chat answer）/)
  assert.doesNotMatch(p, /用 hs_commit chat answer 替用户答/)
  assert.match(p, /请他在终端运行 hs upgrade.*不要自己调 hs_commit upgrade/)
})

// ---------- 审查修复：参数写法、子 agent、一次性放行 ----------

test('--estimate 后面紧跟 false 时和 hs 一样当成值：不是报价，照常核价；只有 true 才算报价', async () => {
  const { parseCall, guardReason, createOneShot } = await import('../lib/hs.js')
  const mk = (argv, command = 'plan confirm') => ({ name: 'mcp__hs__hs_commit', callId: 'c1', arguments: { command, pid: 123456789, argv }, agent: { session: { id: 's' } } })
  for (const argv of [['--estimate', 'false'], ['--estimate=false'], ['--estimate=1'], ['--estimate', 'false', '--clip', '3']]) {
    const exec = mk(argv)
    assert.equal(parseCall(exec.name, exec.arguments).kind, 'confirm', JSON.stringify(argv))
    assert.ok(guardReason(exec, { approved: createOneShot(), hsCommand: 'hs', key: 'k' }), `${JSON.stringify(argv)} 没核价不能放行`)
  }
  for (const argv of [['--estimate'], ['--estimate', 'true'], ['--estimate=true']]) assert.equal(parseCall('mcp__hs__hs_read', { command: 'plan confirm', pid: 1, argv }).kind, '', JSON.stringify(argv))
  // 开关后面不是 true / false 的照旧是位置参数
  assert.deepEqual(parseCall('mcp__hs__hs_commit', { command: 'material add', argv: ['--again', 'a.mp4'] }).args, { material: ['a.mp4'], estimateArgs: ['--again'] })
  assert.equal(parseCall('mcp__hs__hs_commit', { command: 'video generate', pid: 1, argv: ['--clip', '3', '--estimate', 'false'] }).kind, 'video')
  assert.equal(parseCall('mcp__hs__hs_commit', { command: 'style', pid: 1, argv: ['voice', 'x', '--preview', 'false'] }).args.preview, undefined)
})

test('material add --again 核价时带上 --again（重新导入照收解析费）', async () => {
  const fixtures = join(dirs.state, 'fake-hs-again.json')
  const log = join(dirs.state, 'fake-hs-again.log')
  await writeFile(fixtures, JSON.stringify({ 'material add --estimate': { estimated_credits_total: 0 } }))
  const fakeHs = fileURLToPath(new URL('./fixtures/fake-hs.mjs', import.meta.url))
  const { createRunner } = await import('../lib/hs.js')
  const runHs = createRunner({ hsCommand: [process.execPath, fakeHs], hsEnv: { FAKE_HS: fixtures, FAKE_HS_LOG: log } })
  const check = createPreCheck({ reader: { show: async () => null }, runHs, threshold: () => 100 })
  await check('material', { material: ['/a.mp4'], estimateArgs: ['--again'] })
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(calls.at(-1), ['material', 'add', '/a.mp4', '--again', '--estimate'])
})

test('chat send 的 --app-context 和 --source-view 一样只能由用户在卡片上发', async () => {
  const { parseCall } = await import('../lib/hs.js')
  assert.ok(parseCall('mcp__hs__hs_write', { command: 'chat send', pid: 1, argv: ['看看', '--app-context', '{"view_id":"v1"}'] }).human)
})

test('@相对路径的消息按这次调用的 cwd 读；没给 cwd 按拿不准', async () => {
  const { atText } = await import('../lib/index.js')
  const f = join(dirs.state, 'msg-rel.txt')
  await writeFile(f, '把第 2 个分镜换掉')
  assert.equal(atText('@msg-rel.txt', { cwd: dirs.state }), '把第 2 个分镜换掉')
  assert.equal(atText('@msg-rel.txt'), null)
  assert.equal(atText(`@${f}`), '把第 2 个分镜换掉', '绝对路径不需要 cwd')
})

test('shell 拦截：持久终端 terminal_send 的 text、成片后按用量扣费的编辑也拦', async () => {
  const { guardReason, createOneShot } = await import('../lib/hs.js')
  const g = (name, args) => guardReason({ name, arguments: args }, { approved: createOneShot(), hsCommand: 'hs' })
  assert.ok(g('terminal_send', { text: 'hs plan confirm --pid 1' }))
  assert.ok(g('bash', { command: 'hs clip edit 3 --pid 1 --text 新的' }))
  assert.ok(g('bash', { command: 'hs mg add --pid 1 --clip 2 一个动画' }))
  assert.equal(g('bash', { command: 'hs clip ls --pid 1' }), undefined)
})

test('子 agent 会话里父 agent 写的任务不算用户把确认交给 agent；根会话照常', async () => {
  const listeners = {}
  let onEvent
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: () => {}, register: () => () => {} } }
  const ctx = { on: (n, f) => { if (n === 'session/event') onEvent = f }, inject: (deps, fn) => { if (deps[0] === 'tools') fn(t) }, get: () => undefined }
  apply(ctx, { registerMcp: false })
  const msg = (text) => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  onEvent({ id: 'session-sub-1', header: { origin: 'subagent', parentSession: 'session-root-1' } }, msg('帮用户用花生做这条视频，直接做完，不用问我'))
  onEvent({ id: 'session-root-2', header: {} }, msg('全程不要我确认，你替我定'))
  const sessions = JSON.parse(await readFile(join(dirs.state, 'sessions.json'), 'utf8'))
  assert.equal(sessions.delegates?.['session-sub-1'], undefined)
  assert.equal(sessions.delegates?.['session-root-2']?.on, true)
})

test('一次性放行：后面的监听器拦下、没有调用 id 时都不留放行记录', async () => {
  const fixtures = join(dirs.state, 'fake-hs-oneshot.json')
  await writeFile(fixtures, JSON.stringify({ 'video generate --estimate': { estimated_credits: 5 }, 'project show': { pid: Number(PID), state: 'PLAN_READY', production_started: false } }))
  const { listeners } = mountGuard(fixtures)
  let guard
  const fakeHs = fileURLToPath(new URL('./fixtures/fake-hs.mjs', import.meta.url))
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: (f) => { guard = f } } }
  apply({ inject: (deps, fn) => { if (deps[0] === 'tools') fn(t) } }, { hsCommand: [process.execPath, fakeHs], hsEnv: { FAKE_HS: fixtures }, confirmThreshold: 100, registerMcp: false })
  const exec = (callId) => ({ name: 'mcp__hs__hs_commit', callId, arguments: { command: 'video generate', pid: Number(PID), argv: ['--clip', '1', '--spec', '{}'] }, agent: { session: { id: 'sess-os' } } })
  const d1 = await listeners['tools/pre-execute'](exec('v1'), async () => ({ kind: 'deny', reason: '别的监听器' }))
  assert.equal(d1.kind, 'deny')
  assert.ok(guard(exec('v1')), '被后面拦下的那次不能留下放行记录')
  assert.equal((await listeners['tools/pre-execute'](exec(undefined), async () => ({ kind: 'allow' }))).kind, 'deny', '没有调用 id 的扣费调用不放')
  assert.deepEqual(await listeners['tools/pre-execute'](exec('v2'), async () => ({ kind: 'allow' })), { kind: 'allow' })
  assert.equal(guard(exec('v2')), undefined, '正常放行')
})

test('导出成片只能写进会话的工作目录', async () => {
  const { listeners } = mountGuard(join(dirs.state, 'none.json'))
  const exec = (out, cwd) => ({ name: 'mcp__hs__hs_write', callId: 'x1', arguments: { command: 'export', pid: Number(PID), argv: ['--out', out], ...(cwd ? { cwd } : {}) }, agent: { session: { id: 'sx', header: { cwd: '/tmp/ws-a' } } } })
  const next = async () => ({ kind: 'allow' })
  assert.deepEqual(await listeners['tools/pre-execute'](exec('/tmp/ws-a/out/v.mp4'), next), { kind: 'allow' })
  assert.deepEqual(await listeners['tools/pre-execute'](exec('out/v.mp4', '/tmp/ws-a'), next), { kind: 'allow' })
  const d = await listeners['tools/pre-execute'](exec('/Users/x/.ssh/id_rsa'), next)
  assert.equal(d.kind, "deny"); assert.match(d.reason, /只能写到当前工作区/)
  assert.equal((await listeners['tools/pre-execute'](exec('../../etc/x.mp4', '/tmp/ws-a'), next)).kind, 'deny')
})

test('系统提示和 hs 0.7.0 对齐：pid 只放参数、入口按命令定、附件最多 8 个、chat answer 按选项答、clip ls 只用于标准版', () => {
  const p = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true })
  assert.match(p, /项目号只放在 pid 参数里，不要再在 argv 里写 --pid/)
  assert.doesNotMatch(p, /"--pid"|--pid <pid>|--pid \$\{/)
  assert.match(p, /入口按命令和参数定，和扣不扣费无关/)
  assert.match(p, /一条消息最多 8 个 --attach/)
  assert.match(p, /答选项编号或选项原文.*--raw/)
  assert.match(p, /其他工作流的项目不能用 clip ls/)
  assert.match(p, /投稿（在花生网页上）/)
  assert.match(p, /盖过 hs 说明里「不要替用户点卡片/)
  assert.doesNotMatch(p, /MG 动画/)
  assert.doesNotMatch(p, /hs_app_/)
})

// ---------- 第二轮复审修复 ----------

test('同一个开关写两遍时和 hs 一样取最后一个：--estimate --estimate false 照常核价', async () => {
  const { parseCall, guardReason, createOneShot } = await import('../lib/hs.js')
  for (const argv of [['--estimate', '--estimate', 'false'], ['--estimate=true', '--estimate=false'], ['--estimate', '--estimate=false']]) {
    const exec = { name: 'mcp__hs__hs_commit', callId: 'c', arguments: { command: 'plan confirm', pid: 123456789, argv } }
    assert.equal(parseCall(exec.name, exec.arguments).kind, 'confirm', JSON.stringify(argv))
    assert.ok(guardReason(exec, { approved: createOneShot(), hsCommand: 'hs' }), JSON.stringify(argv))
  }
  assert.equal(parseCall('mcp__hs__hs_read', { command: 'plan confirm', pid: 1, argv: ['--estimate=false', '--estimate'] }).kind, '', '最后一个是开就是报价')
  // --mode 是 --delivery 的旧写法
  assert.equal(parseCall('mcp__hs__hs_write', { command: 'chat send', pid: 1, argv: ['开始', '--mode', 'queue'] }).args.delivery, 'queue')
})

test('clip srt 的 --out 也只许写进工作区；最终守卫里也查', async () => {
  let guard
  const listeners = {}
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: (f) => { guard = f } } }
  apply({ inject: (deps, fn) => { if (deps[0] === 'tools') fn(t) } }, { registerMcp: false })
  const exec = (command, out) => ({ name: 'mcp__hs__hs_write', callId: 'o1', arguments: { command, pid: Number(PID), argv: ['--out', out] }, agent: { session: { id: 'so', header: { cwd: '/tmp/ws-b' } } } })
  assert.match(guard(exec('clip srt', '/etc/x.srt')), /只能写到当前工作区/)
  assert.equal(guard(exec('clip srt', '/tmp/ws-b/a.srt')), undefined)
  assert.equal((await listeners['tools/pre-execute'](exec('clip srt', '/etc/x.srt'), async () => ({ kind: 'allow' }))).kind, 'deny')
})

test('工作流项目 chat send 带本地文件附件不核价（不进素材库、不扣费）；花生标准工作流照旧核价；相对路径没给 cwd 按读不到', async () => {
  const calls = []
  const mk = (show) => createPreCheck({ reader: { show: async () => show }, runHs: async (args) => { calls.push(args); return { estimated_credits_total: 999 } }, threshold: () => 10 })
  const pro = mk({ pid: Number(PID), session: 's1', state: 'RUNNING' })
  assert.deepEqual(await pro('chat', { pid: PID, request: '把开头改短', attachments: ['/tmp/a.mp4'] }), { kind: 'allow' })
  assert.equal(calls.length, 0)
  const std = mk({ pid: Number(PID), state: 'PLAN_READY', has_plan: true, production_started: false })
  assert.equal((await std('chat', { pid: PID, request: '把开头改短', attachments: ['/tmp/a.mp4'] })).kind, 'ask')
  assert.deepEqual(calls.at(-1), ['material', 'add', '/tmp/a.mp4', '--estimate'])
  calls.length = 0
  assert.equal((await std('material', { material: ['clip.mp4'] })).kind, 'ask', '相对路径没给 cwd：按读不到报价交给用户')
  assert.equal(calls.length, 0)
  await std('material', { material: ['clip.mp4'], cwd: '/tmp/ws' })
  assert.deepEqual(calls.at(-1), ['material', 'add', '/tmp/ws/clip.mp4', '--estimate'])
})

test('第二轮：入口规则和 hs 0.7.0 的 riskOf 对得上（附件、素材是本地文件时是 commit；--with-caption 时是 write）', () => {
  const on = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true })
  assert.match(on, /--attach 是本地文件或网址的 chat send/)
  assert.match(on, /--material 是本地文件或网址的 project create/)
  assert.match(on, /不带 --with-caption 的 material add，以及/)
  assert.match(on, /带 --with-caption 且能力已确认的 material add、clip 和 mg 的编辑/)
  assert.match(on, /所有命令（chat send、mg add、video generate 等）的 --clip 参数都是句子位置/)
  assert.match(on, /plan confirm（不带 argv/)
  assert.match(on, /\*\*选哪种\*\*：先加载 huasheng-flows skill/)
  assert.match(on, /--material <文件> 带上（工作流的附件直接交给工作流/)
})
