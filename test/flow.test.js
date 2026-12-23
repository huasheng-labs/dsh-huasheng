import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildCsp, cspSources, handleFlow, injectCsp, templateOf, viewsView } from '../lib/flow.js'
import { delegatesCards, pointsIn, flowAnswersDecide, guardReason, createOneShot, parseCall } from '../lib/hs.js'
import { useTempDirs } from './temp-env.js'

await useTempDirs()
const { createPreCheck, overspent, OVERSPEND_NOTE } = await import('../lib/index.js')

test('卡片 CSP：只认源，带路径和关键字的丢掉；没声明的默认 none', () => {
  assert.deepEqual(cspSources(['https://*.hdslb.com', 'https://evil.com/x.hdslb.com', "'unsafe-eval'", 'https://a.b:8443', 'https://*.hdslb.com']), ['https://*.hdslb.com', 'https://a.b:8443'])
  const p = buildCsp({ resourceDomains: ['https://*.hdslb.com'] })
  assert.match(p, /^default-src 'none'; script-src 'unsafe-inline' https:\/\/\*\.hdslb\.com; .*img-src https:\/\/\*\.hdslb\.com data:; .*connect-src 'none'; frame-src 'none'; base-uri 'none'$/)
})

test('注入 CSP：放在 doctype 之后、脚本之前；去掉 meta refresh', () => {
  const out = injectCsp('<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=x"><script>1</script></head></html>', {})
  assert.ok(out.startsWith('<!DOCTYPE html><meta http-equiv="Content-Security-Policy"'))
  assert.ok(out.indexOf('Content-Security-Policy') < out.indexOf('<script>'))
  assert.ok(!/refresh/.test(out))
  assert.ok(injectCsp('<p>x</p>', {}).startsWith('<meta http-equiv="Content-Security-Policy"'), '没有 doctype 时放最前')
})

test('模板：读 text / blob，读不到报错；卡片列表只留 ui:// 的', () => {
  const t = templateOf({ result: { contents: [{ uri: 'ui://a', text: '<!doctype html><p>x</p>', _meta: { ui: { csp: { resourceDomains: ['https://*.hdslb.com'] } } } }] } })
  assert.match(t.html, /hdslb/)
  assert.match(templateOf({ result: { contents: [{ blob: Buffer.from('<p>b</p>').toString('base64') }] } }).html, /<p>b<\/p>/)
  assert.throws(() => templateOf({ error: { message: 'nope' } }), /nope/)
  assert.throws(() => templateOf({ result: { contents: [] } }))
  const v = viewsView({ views: [{ view_id: 'v1', resource_uri: 'ui://x/plan.html', tool: { name: 'show_plan', title: '规划书' }, input: { a: 1 }, result: { content: [] }, turn_id: 't1', opened_at: 5 }, { view_id: 'bad id', resource_uri: 'ui://x' }, { view_id: 'v2', resource_uri: 'https://x' }] })
  assert.deepEqual(v.map((x) => x.id), ['v1'])
  assert.equal(v[0].tool.title, '规划书')
})

function fakeRes() {
  return { code: 0, body: null }
}
const deps = (calls, out = {}) => ({
  runHs: async (args) => { calls.push(args); return out[args.slice(0, 2).join(' ')] ?? {} },
  sendJson: (res, code, body) => { res.code = code; res.body = body },
  readBody: async (req) => req.body,
  sameOrigin: (req) => req.ok !== false,
  pidOk: (p) => /^\d{6,20}$/.test(p),
})

test('卡片路由：只收面板的 POST；rpc 只放行读方法；call 带 call_id 转给 hs；消息带来源卡片和上下文', async () => {
  const calls = []
  const d = deps(calls, { 'host call': { status: 'done', result: { content: [{ type: 'text', text: 'ok' }] } } })
  let res = fakeRes()
  await handleFlow({ method: 'POST', ok: false, body: {} }, res, '/flow/views', d)
  assert.equal(res.code, 403)
  res = fakeRes()
  await handleFlow({ method: 'POST', body: { pid: '123456789', view: 'v1', method: 'tools/call' } }, res, '/flow/rpc', d)
  assert.equal(res.code, 400, 'tools/call 不能走 rpc')
  res = fakeRes()
  await handleFlow({ method: 'POST', body: { pid: '123456789', view: 'v1', name: 'get_state', arguments: { a: 1 }, callId: 'c1' } }, res, '/flow/call', d)
  assert.equal(res.body.status, 'done')
  assert.deepEqual(calls.at(-1), ['host', 'call', '--pid', '123456789', '--view', 'v1', '--name', 'get_state', '--args', '{"a":1}', '--call-id', 'c1', '--wait-s', '20'])
  res = fakeRes()
  await handleFlow({ method: 'POST', body: { pid: '123456789', view: 'v1', text: '规划书改完了', contexts: [{ view_id: 'v1', structured_content: { x: 1 } }, { view_id: 'bad id' }] } }, res, '/flow/message', d)
  assert.deepEqual(calls.at(-1), ['chat', 'send', '规划书改完了', '--pid', '123456789', '--source-view', 'v1', '--app-context', '{"view_id":"v1","structured_content":{"x":1}}'])
  res = fakeRes()
  await handleFlow({ method: 'POST', body: { pid: '123456789', answers: ['1'] } }, res, '/flow/answer', d)
  assert.deepEqual(calls.at(-1), ['chat', 'answer', '1', '--pid', '123456789'])
  res = fakeRes()
  await handleFlow({ method: 'POST', body: { pid: '123456789', answers: ['--raw'] } }, res, '/flow/answer', d)
  assert.equal(res.code, 400, '回答不能被当成开关')
})

test('守卫：agent 点卡片要先过核对，不能冒充卡片发消息', () => {
  const approved = createOneShot()
  const c = (entry, command, argv) => ({ name: `mcp__hs__${entry}`, callId: 'x', arguments: { command, argv, pid: 123456789 } })
  const card = c('hs_commit', 'host call', ['--view', 'v1', '--name', 'save_plan'])
  assert.deepEqual(parseCall(card.name, card.arguments).args, { pid: '123456789', view: 'v1', name: 'save_plan' })
  assert.equal(parseCall(card.name, card.arguments).kind, 'card')
  assert.match(guardReason(card, { approved }), /./, '没经过 pre-execute 核对的不放行')
  approved.add('x')
  assert.equal(guardReason(card, { approved }), undefined)
  assert.match(guardReason(c('hs_write', 'chat send', ['好了', '--source-view', 'v1']), { approved }), /只能是用户在右侧花生面板的卡片上点的.*hs_commit host call/)
  assert.equal(guardReason(c('hs_read', 'host views', []), { approved }), undefined)
  assert.equal(parseCall('mcp__hs__hs_write', { command: 'project create', argv: ['--flow', '49', '--script', 'x'] }).kind, 'flowCreate')
})

test('Flow 的提问：花钱、确认类交给用户，修改意见和与花钱无关的照常答', () => {
  const price = [{ question: '这条片子预计消耗 300 花生米，开始做吗？', options: ['开始', '再想想'] }]
  assert.equal(flowAnswersDecide(price, ['1']), true)
  assert.equal(flowAnswersDecide(price, ['把开头改短']), false)
  assert.equal(flowAnswersDecide([{ question: '这条片子要横屏还是竖屏？', options: ['横屏', '竖屏'] }], ['1']), false)
  assert.equal(flowAnswersDecide([], ['好的']), true, '读不到问题时按会花钱处理')
})

const PID = '123456789'
const fakes = (show, hs = {}) => ({
  reader: { async show() { return show }, async plan() { throw new Error('no plan') } },
  runHs: async (args) => { const v = hs[args.slice(0, 2).join(' ')]; if (v === undefined) throw new Error('no fixture'); return v },
})

test('核价：用 Flow 建项目一律弹审批并报预估；Flow 在等卡片时替用户说确认被拦，修改照常', async () => {
  const f = fakes(null, { 'flow show': { info: { name: '知识百大工作流', est_cost: { min: 300, max: 400 } } } })
  const check = createPreCheck({ reader: f.reader, runHs: f.runHs, threshold: 1000 })
  const d = await check('flowCreate', { flow: '49' })
  assert.equal(d.kind, 'ask', '预估在额度内也要问')
  assert.match(d.reason, /^预算确认：「知识百大工作流」每分钟成片约 300～400 花生米，建好项目就开始扣费/)
  // 有提问卡片时：带标题问一次，选开工放行，选先不做拦下
  const asked = []
  const withAsk = (kind) => createPreCheck({ reader: f.reader, runHs: f.runHs, threshold: 1000, ask: async (q) => { asked.push(q); return { kind } } })
  assert.deepEqual(await withAsk('yes')('flowCreate', { flow: '49' }), { kind: 'allow' })
  assert.equal(asked[0].header, '开工预算')
  assert.match(asked[0].question, /用「知识百大工作流」做这条视频？每分钟成片约 300～400 花生米/)
  assert.match(asked[0].detail, /建好项目就开始扣花生米.*制作中不再单独问你.*成片后你让 agent 改的，累计到免问询额度 1000.*花生自己审片后决定重做的部分也按用量扣/)
  assert.match(asked[0].detail, /花费超过预估两倍时右侧面板会提示，可以叫花生停下/)
  const no = await withAsk('no')('flowCreate', { flow: '49' })
  assert.equal(no.kind, 'deny'); assert.match(no.reason, /用户选择先不做.*没有建项目/)
  assert.equal((await withAsk('unavailable')('flowCreate', { flow: '49' })).kind, 'ask', '弹不了提问卡片时退回 dsh 审批')

  const waiting = { session: { state: 'idle' }, state: 'PAUSED', open_views: ['v1'], pending_questions: [] }
  const c2 = createPreCheck({ reader: fakes(waiting).reader, runHs: async () => ({}), threshold: 100 })
  const blocked = await c2('chat', { pid: PID, request: '规划书没问题，继续制作' })
  assert.equal(blocked.kind, 'deny'); assert.match(blocked.reason, /卡片上点/)
  assert.deepEqual(await c2('chat', { pid: PID, request: '把第三镜换成夜景' }), { kind: 'allow' })
  const ask = { ...waiting, open_views: [], pending_questions: [{ question: '预计 3000 积分，开始吗？', options: ['开始', '算了'] }] }
  const c3 = createPreCheck({ reader: fakes(ask).reader, runHs: async () => ({}), threshold: 100 })
  const a = await c3('answer', { pid: PID, answers: ['1'] })
  assert.equal(a.kind, 'deny'); assert.equal(a.human.why, 'flow')
})

test('Flow 继续制作的说法', async () => {
  const { flowGoAhead } = await import('../lib/hs.js')
  for (const t of ['规划书没问题，继续制作', '确认', 'go ahead', '就这样吧']) assert.equal(flowGoAhead(t), true, t)
  for (const t of ['把开头改短一点再继续', '先别继续', '为什么要继续？', '秋天的感觉']) assert.equal(flowGoAhead(t), false, t)
})

test('Flow 的对话：会话事件按轮拼起来', async () => {
  const { chatView } = await import('../lib/hs.js')
  const runs = chatView({ pid: 1, entries: [
    { run_id: '', event: 'worker.status', text: 'x' },
    { run_id: 'a', event: 'turn.started', text: '稿子', origin: 'user' },
    { run_id: 'a', event: 'ask.opened', questions: [{ question: '横屏还是竖屏？', options: ['横屏', '竖屏'] }] },
    { run_id: 'a', event: 'turn.ended', status: 'paused' },
    { run_id: 'b', event: 'turn.started', text: '横屏', origin: 'user' },
    { run_id: 'b', event: 'view.open', text: '' },
    { run_id: 'b', event: 'assistant.text', text: '配图好了' },
    { run_id: 'c', event: 'turn.started', text: '', origin: 'task_notification' },
  ] })
  assert.deepEqual(runs.map((r) => [r.text, r.replies, r.asks.length]), [['稿子', [], 1], ['横屏', ['（在右侧打开了一张卡片）', '配图好了'], 0]])
})

test('Flow 目录：一行写题材、用途、每分钟花费耗时和画幅；系统提示带上，读不到时说怎么查', async () => {
  const { flowLine, createFlowCatalog } = await import('../lib/flow.js')
  const { SYSTEM_PROMPT } = await import('../lib/index.js')
  const line = flowLine({ plugin_id: 82, name: '从夯到拉', summary: '上传口播稿或口播音频，说到哪档就砸进哪档', tags: [{ name: '科技数码' }, { name: '影视' }], est_cost: { min: 100, max: 300 }, est_duration: { min: 5, max: 10 } }, ['16:9', '9:16'])
  assert.equal(line, '- 从夯到拉（flow 82）——题材 科技数码、影视；上传口播稿或口播音频，说到哪档就砸进哪档；每做 1 分钟成片约 100～300 花生米、5～10 分钟；画幅 16:9 / 9:16')
  const cat = createFlowCatalog(async (args) => (args[1] === 'ls' ? { list: [{ plugin_id: 1, name: 'A', visible: true }, { plugin_id: 2, name: 'B', visible: false }] } : { info: { aspect_ratios: ['16:9'] } }), { warn: () => {} })
  await cat.refresh()
  assert.deepEqual(cat.lines(), ['- A（flow 1）——作者没填预估；画幅 16:9'])
  const s = { enabled: true, limit: 100, chosen: true }
  const p = SYSTEM_PROMPT(s, null, cat.lines())
  assert.match(p, /现在上架的工作流有 1 个.*先加载 huasheng-flows skill/)
  assert.doesNotMatch(p, /A（flow 1）/, '列表不再常驻系统提示')
  const { flowsSkill } = await import('../lib/index.js')
  assert.match(flowsSkill(cat.lines()), /# 现在上架的做视频方式[\s\S]*- A（flow 1）/)
  assert.equal(flowsSkill([]), '')
  assert.match(SYSTEM_PROMPT(s, null, []), /现在上架的工作流.*先加载 huasheng-flows skill/)
  assert.match(SYSTEM_PROMPT(s), /用户没说时.*动笔写稿之前.*问一次.*最多 3 个/)
})

test('工作流在对话里报价、问开始吗：替用户回「开始」被拦，改什么照常发；面板回复走 /flow/reply', async () => {
  const quote = { session: { state: 'idle' }, state: 'PAUSED', awaiting_input: true, open_views: [], pending_questions: [], last_message: '预计 2750～6150 花生米，回复「开始」就开工' }
  const c = createPreCheck({ reader: fakes(quote).reader, runHs: async () => ({}), threshold: 100 })
  const d = await c('chat', { pid: PID, request: '开始' })
  assert.equal(d.kind, 'ask', '弹不了提问卡片时交给 dsh 审批'); assert.match(d.reason, /开工确认：花生说「预计 2750～6150 花生米/)
  const asked = []
  const withAsk = (kind) => createPreCheck({ reader: fakes(quote).reader, runHs: async () => ({}), threshold: 100000, ask: async (q) => { asked.push(q); return { kind } } })
  assert.deepEqual(await withAsk('yes')('chat', { pid: PID, request: '开始' }), { kind: 'allow' }, '用户同意才发，额度再高也要问')
  assert.equal(asked[0].header, '开工确认'); assert.match(asked[0].detail, /花生说：「预计 2750～6150 花生米/)
  const no = await withAsk('no')('chat', { pid: PID, request: '开始' })
  assert.equal(no.kind, 'deny'); assert.match(no.reason, /用户选择先不开始.*没有发出/)
  assert.deepEqual(await c('chat', { pid: PID, request: '把背景乐换成钢琴' }), { kind: 'allow' })
  const plain = { ...quote, last_message: '片子做好了，想改哪里告诉我' }
  assert.deepEqual(await createPreCheck({ reader: fakes(plain).reader, runHs: async () => ({}), threshold: 100 })('chat', { pid: PID, request: '好的' }), { kind: 'allow' })
  const calls = []
  const res = { code: 0 }
  await handleFlow({ method: 'POST', body: { pid: PID, text: '开始' } }, res, '/flow/reply', deps(calls))
  assert.deepEqual(calls.at(-1), ['chat', 'send', '开始', '--pid', PID])
})

test('卡片标题：作者没起名时按工具名猜中文名，不露出英文工具名', async () => {
  const { cardTitle } = await import('../lib/flow.js')
  assert.equal(cardTitle({ name: 'review_plan' }), '规划书')
  assert.equal(cardTitle({ name: 'review_plan', title: 'review_plan' }), '规划书')
  assert.equal(cardTitle({ name: 'show_bgm_card' }), '选曲')
  assert.equal(cardTitle({ name: 'demo_pick_card', title: '确认配图' }), '确认配图')
  assert.equal(cardTitle({ name: 'x_y' }), '卡片')
})

test('工作流：成片了但花生最后一句说还在收尾，标成 stillWorking，不当做完', async () => {
  const { statusView } = await import('../lib/hs.js')
  const base = { pid: 1, state: 'READY', session: { state: 'idle' }, awaiting_input: true, open_views: ['v1'] }
  assert.equal(statusView({ ...base, last_message: '8 镜的关键帧都重出了，视频正在重烤。等这批量出来我会逐条审片' }, null, '').stillWorking, true)
  assert.equal(statusView({ ...base, last_message: '成片已经导出，可以看了' }, null, '').stillWorking, false)
  assert.equal(statusView({ ...base, session: undefined, last_message: '正在重烤' }, null, '').stillWorking, false, '标准版不管')
})

test('工作流超支：累计花费超过预估上限两倍才算，读不到预估不算', () => {
  assert.equal(overspent(800, 400), false, '正好两倍不提示')
  assert.equal(overspent(801, 400), true)
  assert.equal(overspent(6423, 7000), false)
  assert.equal(overspent(900, 0), false)
  assert.equal(overspent(900, undefined), false)
  assert.match(OVERSPEND_NOTE('1', 900, 400), /已花 900 花生米，超过建项目时的预估（约 400）2 倍多.*不用停下来问用户.*叫花生停下/)
})

test('卡片交给谁：用户说「你替我定」交给 agent，「我自己选」收回，插件通知不算', () => {
  for (const t of ['开工，不用审批了，全程你来推进', '不用审批', '后面都你来处理', '接下来你来推进', '别问了，直接做', '都交给你了', '全程不要我确认，用pro的百大知识工作流', '不用我确认', '你替我定', '卡片你帮我选吧', '你定就行', '不用问我了', '我刚才已经看过方案了，不要再问我', '你看着办', '都听你的']) assert.equal(delegatesCards(t), true, t)
  for (const t of ['我自己选', '卡片我自己来点', '别替我选', '我自己来确认', '还是先问我', '花钱的要问我', '每次都问一下我']) assert.equal(delegatesCards(t), false, t)
  for (const t of ['不要问我']) assert.equal(delegatesCards(t), true, t)
  for (const t of ['开工', '茄子落哪档', '[花生面板自动通知，不是用户输入] 不用问我', '']) assert.equal(delegatesCards(t), null, t)
})

test('核价：agent 点卡片只在用户交给它时放行，放行附一句「告诉用户选了什么」', async () => {
  const f = fakes(null)
  const exec = { agent: { session: { id: 's1' } } }
  const no = createPreCheck({ reader: f.reader, runHs: f.runHs, threshold: 100 })
  const d = await no('card', { pid: PID, view: 'v1', name: 'confirm_images' }, exec)
  assert.equal(d.kind, 'deny'); assert.match(d.reason, /你替我定.*不要反复 wait/)
  const yes = createPreCheck({ reader: f.reader, runHs: f.runHs, threshold: 100, delegated: (sid) => sid === 's1' })
  const ok = await yes('card', { pid: PID, view: 'v1', name: 'confirm_images' }, exec)
  assert.equal(ok.kind, 'allow'); assert.match(ok.note, /confirm_images.*一句话告诉用户.*说清你选了什么/)
})

test('卡片发给花生的话：同一张卡片一分钟内同样的话只发一次', async () => {
  const calls = []
  const d = deps(calls)
  const body = { pid: '123456780', view: 'vdup1', text: '规划书看过了，确认按这版制作。' }
  const res1 = fakeRes(); await handleFlow({ method: 'POST', body }, res1, '/flow/message', d)
  const res2 = fakeRes(); await handleFlow({ method: 'POST', body }, res2, '/flow/message', d)
  assert.equal(calls.filter((a) => a[0] === 'chat').length, 1)
  assert.equal(res2.body.outcome, 'duplicate')
  const res3 = fakeRes(); await handleFlow({ method: 'POST', body: { ...body, text: '改一下第三幕' } }, res3, '/flow/message', d)
  assert.equal(calls.filter((a) => a[0] === 'chat').length, 2)
})

// 线上工作流的卡片（hs host views 读到的工具名、标题、模板地址）
const PRO_CARDS = {
  edit: [
    [{ name: 'show_demo_review', title: '审片意见' }, 'ui://demo-flow/review.html'],
    [{ name: 'show_review', title: '展示样片' }, 'ui://hymer-gen-story-video/review.html'],
  ],
  action: [
    [{ name: 'review_demo_plan', title: '创作规划书' }, 'ui://demo-flow/plan.html'],
    [{ name: 'review_plan' }, 'ui://talking-head-recut/plan-card.html'],
    [{ name: 'show_plan', title: '展示规划书' }, 'ui://hymer-gen-story-video/plan.html'],
    [{ name: 'show_plan', title: '展示故事版' }, 'ui://hymer-gen-story-video/story.html'],
    [{ name: 'demo_pick_card', title: '确认配图' }, 'ui://demo-pick/pick.html'],
    [{ name: 'show_assets', title: '展示设定卡' }, 'ui://hymer-gen-story-video/assets.html'],
    [{ name: 'show_slate', title: '展示场记板' }, 'ui://hymer-gen-story-video/slate.html'],
    [{ name: 'update_slate', title: '更新场记板' }, 'ui://hymer-gen-story-video/slate.html'],
  ],
}

test('卡片分类：审片 / 修改 / 交付卡片算 edit；规划书（review_*_plan 也是）、选图、设定、场记板算要操作；认不出的按要操作', async () => {
  const { isEditCard } = await import('../lib/flow.js')
  for (const [tool, uri] of PRO_CARDS.edit) assert.equal(isEditCard(tool, uri), true, tool.name)
  for (const [tool, uri] of PRO_CARDS.action) assert.equal(isEditCard(tool, uri), false, `${tool.name} ${tool.title || ''}`)
  assert.equal(isEditCard({ name: 'deliver_card' }, 'ui://x/a.html'), true, '交付')
  assert.equal(isEditCard({ name: 'x_card', title: '选择画风' }, 'ui://x/a.html'), false, '认不出的按要操作')
  const v = viewsView({ views: [
    { view_id: 'vp', resource_uri: 'ui://demo-flow/plan.html', tool: { name: 'review_demo_plan', title: '创作规划书' } },
    { view_id: 'vr', resource_uri: 'ui://demo-flow/review.html', tool: { name: 'show_demo_review', title: '审片意见' } },
  ] })
  assert.deepEqual(v.map((x) => [x.id, x.edit]), [['vp', false], ['vr', true]])
})

test('开着的卡片：按 open_views 取标题和类别；只剩审片卡才算 reviewOnly；host views 按开着的 id 缓存', async () => {
  const { openCardsOf, onlyEditCards, createOpenCards } = await import('../lib/flow.js')
  const json = { views: [
    { view_id: 'vp', resource_uri: 'ui://demo-flow/plan.html', tool: { name: 'review_demo_plan', title: '创作规划书' } },
    { view_id: 'vr', resource_uri: 'ui://demo-flow/review.html', tool: { name: 'show_demo_review', title: '审片意见' } },
  ] }
  assert.deepEqual(openCardsOf(json, ['vr']), [{ id: 'vr', title: '审片意见', edit: true }])
  assert.equal(onlyEditCards(openCardsOf(json, ['vr'])), true)
  assert.equal(onlyEditCards(openCardsOf(json, ['vp', 'vr'])), false)
  assert.equal(onlyEditCards(openCardsOf(json, ['vx'])), false, 'host views 里没有的按要操作')
  assert.equal(onlyEditCards([]), false)
  let reads = 0
  const open = createOpenCards(async () => { reads += 1; return json })
  assert.deepEqual(await open('1', ['vr']), [{ id: 'vr', title: '审片意见', edit: true }])
  await open('1', ['vr'])
  assert.equal(reads, 1, '开着的卡片没变不重读')
  await open('1', ['vp', 'vr'])
  assert.equal(reads, 2, '变了才重读')
  assert.deepEqual(await open('1', []), [])
  assert.equal(await createOpenCards(async () => { throw new Error('x') })('1', ['vr']), null, '读失败返回 null')
})

test('守卫：花生停在审片卡上时，agent 用 chat send 转告修改或「没有修改」照常发；停在规划书卡片上替用户说确认照拦', async () => {
  const views = { views: [
    { view_id: 'vp', resource_uri: 'ui://demo-flow/plan.html', tool: { name: 'review_demo_plan', title: '创作规划书' } },
    { view_id: 'vr', resource_uri: 'ui://demo-flow/review.html', tool: { name: 'show_demo_review', title: '审片意见' } },
  ] }
  const show = (open) => ({ session: { state: 'idle' }, state: 'PAUSED', awaiting_input: true, open_views: open, pending_questions: [] })
  const review = fakes(show(['vr']), { 'host views': views })
  const c = createPreCheck({ reader: review.reader, runHs: review.runHs, threshold: 100 })
  for (const t of ['没有修改', '没有修改，可以交付', '可以了，就这样', '第 30 秒的字幕改成红色']) assert.deepEqual(await c('chat', { pid: PID, request: t }), { kind: 'allow' }, t)
  const plan = fakes(show(['vp']), { 'host views': views })
  const d = await createPreCheck({ reader: plan.reader, runHs: plan.runHs, threshold: 100 })('chat', { pid: PID, request: '可以了，就这样' })
  assert.equal(d.kind, 'deny'); assert.match(d.reason, /卡片上点/)
  const unread = fakes(show(['vr']))
  assert.equal((await createPreCheck({ reader: unread.reader, runHs: unread.runHs, threshold: 100 })('chat', { pid: PID, request: '确认' })).kind, 'deny', '读不到卡片列表时照拦')
})

test('系统提示：审片、修改卡片任何阶段都不算在等用户确认，修改和「没有修改」都由 agent 用 chat send 转告花生', async () => {
  const { SYSTEM_PROMPT } = await import('../lib/index.js')
  const p = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true }, null, [])
  assert.match(p, /审片、修改、交付这类成片后的卡片不管在哪个阶段面板都不展示，不算在等用户确认/)
  assert.match(p, /告诉用户成片好了、问他要不要改.*用户说了要改什么，用 hs_write chat send 原样转告花生.*用户说不用改或把卡片交给你，就用 hs_write chat send 回「没有修改」/)
})

test('报价里的花生米数：取最大的', () => {
  assert.equal(pointsIn('这条片子预计消耗 300 花生米，开始做吗？'), 300)
  assert.equal(pointsIn('大约 180～240 花生米'), 240)
  assert.equal(pointsIn('每分钟 120 米，共 3 分钟'), 120)
  assert.equal(pointsIn('先跑配音，大约 3 分钟'), null)
})

test('把确认交给 agent：额度内的开工、建项目、开工问题、对话报价直接放行并附说明；超额照常问；没交出去照常', async () => {
  const sid = 's-deleg'
  const exec = { agent: { session: { id: sid } } }
  const hs = {
    'flow show': { info: { name: '知识百大工作流', est_cost: { min: 300, max: 400 } } },
    'host views': { views: [{ view_id: 'v1', resource_uri: 'ui://demo-flow/plan.html', tool: { name: 'review_demo_plan', title: '创作规划书' } }] },
  }
  const mk = (threshold, on = true, show = null) => createPreCheck({ reader: fakes(show).reader, runHs: fakes(show, hs).runHs, threshold, delegated: (s) => on && s === sid, ask: async () => { throw new Error('不该弹窗') } })
  // 工作流建项目：每分钟上限 400 ≤ 500 直接建
  const c = await mk(500)('flowCreate', { flow: '49' }, exec)
  assert.equal(c.kind, 'allow'); assert.match(c.note, /交给了你.*用「知识百大工作流」建了项目/)
  // 超过额度：照常问（这里 ask 会抛错 → 走 dsh 审批）
  const over = await createPreCheck({ reader: fakes(null).reader, runHs: fakes(null, hs).runHs, threshold: 300, delegated: () => true })('flowCreate', { flow: '49' }, exec)
  assert.equal(over.kind, 'ask')
  // 工作流在对话里报价问开始吗
  const quoting = { session: { state: 'idle' }, state: 'PAUSED', awaiting_input: true, open_views: [], pending_questions: [], last_message: '这条片子预计消耗 300 花生米，开始做吗？' }
  const q = await mk(500, true, quoting)('chat', { pid: PID, request: '开始' }, exec)
  assert.equal(q.kind, 'allow'); assert.match(q.note, /约 300 花生米/)
  // 工作流卡片在等、agent 在对话里说确认
  const waiting = { session: { state: 'idle' }, state: 'PAUSED', open_views: ['v1'], pending_questions: [] }
  const w = await mk(500, true, waiting)('chat', { pid: PID, request: '规划书没问题，继续制作' }, exec)
  assert.equal(w.kind, 'allow')
  const w2 = await mk(500, false, waiting)('chat', { pid: PID, request: '规划书没问题，继续制作' }, exec)
  assert.equal(w2.kind, 'deny', '没交出去照常拦')
  // 开工问题
  const asking = { session: { state: 'idle' }, state: 'PAUSED', open_views: [], pending_questions: [{ question: '预计 200 花生米，开始制作吗？', options: ['开始', '再想想'] }] }
  const an = await mk(500, true, asking)('answer', { pid: PID, answers: ['1'] }, exec)
  assert.equal(an.kind, 'allow'); assert.match(an.note, /回答了花生的开工问题（约 200 花生米）/)
  const anOver = await mk(100, true, asking)('answer', { pid: PID, answers: ['1'] }, exec)
  assert.equal(anOver.kind, 'deny', '超过额度请用户在面板答')
})

test('工作流目录：读完通知一次（让 dsh 重读 skill 列表）；停下后剩下的不读；huasheng-flows 没读到列表时也有正文', async () => {
  const { createFlowCatalog } = await import('../lib/flow.js')
  const { flowsSkill, FLOWS_PENDING } = await import('../lib/index.js')
  const calls = []
  let cat
  const runHs = async (args) => {
    calls.push(args.join(' '))
    if (args[1] === 'ls') return { list: [{ plugin_id: 1, name: 'A' }, { plugin_id: 2, name: 'B' }] }
    if (args[2] === '1') cat.stop()
    return { info: { aspect_ratios: ['16:9'], guide_text: '上传一段口播稿' } }
  }
  cat = createFlowCatalog(runHs, { warn: () => {} })
  let changed = 0
  cat.onChange(() => { changed += 1 })
  await cat.refresh()
  assert.deepEqual(calls, ['flow ls', 'flow show 1'], '停下后不再读 flow show 2')
  assert.equal(changed, 0, '没读完不算变了')
  const cat2 = createFlowCatalog(async (args) => (args[1] === 'ls' ? { list: [{ plugin_id: 7, name: 'C' }] } : { info: { guide_text: '要一段录音' } }), { warn: () => {} })
  let n = 0
  cat2.onChange(() => { n += 1 })
  await cat2.refresh()
  await cat2.refresh()
  assert.equal(n, 1, '列表没变不再通知')
  assert.match(flowsSkill(cat2.lines(), cat2.guide), /- C（flow 7）[\s\S]*要给什么：要一段录音/)
  assert.match(FLOWS_PENDING, /hs_read flow ls/)
})

test('花生标准工作流不报每分钟固定价：以规划书报价为准；skill 里也这么写', async () => {
  const { SYSTEM_PROMPT, flowsSkill } = await import('../lib/index.js')
  const p = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true }, null, [])
  assert.match(p, /花生标准工作流的价格\*\*：不要报每分钟多少花生米或「免费」这类说法/)
  assert.match(p, /以规划书报价（hs_read plan confirm --estimate）为准/)
  assert.doesNotMatch(p, /60～70|110～120|首次成片多数项目免费/)
  const skill = flowsSkill(['- A（flow 1）——x'])
  assert.match(skill, /没有每分钟的固定价.*以规划书出来后的报价为准/)
  assert.doesNotMatch(skill, /60～70|110～120/)
  // 0 花生米只给会员：系统提示、skill 和首页卡片都要说清楚
  for (const text of [p, skill]) {
    assert.match(text, /只有会员才有 0 花生米的情况/)
    assert.match(text, /不要对非会员说「0 花生米」或「免费」/)
  }
  const { readFileSync } = await import('node:fs')
  const card = /name: '花生标准工作流',[\s\S]*?summary: '([^']*)'/.exec(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'))
  assert.ok(card && card[1].startsWith('仅限会员'), '首页卡片的 0 花生米要标明仅限会员')
})

test('首页和启动共用目录，只查一次列表；保留市场顺序、封面和画幅，空说明不补查', async () => {
  const { createFlowCatalog } = await import('../lib/flow.js')
  const calls = []
  const cat = createFlowCatalog(async (args) => {
    calls.push(args.join(' '))
    return { list: [
      { plugin_id: 99, name: '新上架', aspect_ratios: [], guide_text: '', cover_url: 'https://example.org/a.jpg' },
      { plugin_id: 49, name: '已下架', visible: false },
      { plugin_id: 12, name: '横屏', aspect_ratios: ['16:9'], guide_text: '要录音' },
    ] }
  })
  const startup = cat.refresh()
  const [a, b] = await Promise.all([cat.home(), cat.home()])
  await startup
  assert.deepEqual(calls, ['flow ls'])
  assert.deepEqual(a.flows.map((x) => x.id), ['99', '12'])
  assert.equal(a.flows[0].cover, 'https://example.org/a.jpg')
  assert.deepEqual(a.flows[1].ratios, ['16:9'])
  assert.equal(cat.guide('12'), '要录音')
  assert.deepEqual(a, b)
})

test('旧版 hs 的详情即使一直未返回，首页也能拿到列表；失败可重试，刷新失败保留上次成功结果', async () => {
  const { createFlowCatalog } = await import('../lib/flow.js')
  let reads = 0
  let release
  const detail = new Promise((resolve) => { release = resolve })
  const cat = createFlowCatalog(async (args) => {
    if (args[1] === 'show') return detail
    if (++reads !== 2) throw new Error('offline')
    return { list: [{ plugin_id: 7, name: '口播' }] }
  }, { warn() {} })
  await cat.refresh()
  assert.equal(cat.at(), 0)
  const refresh = cat.refresh()
  const first = await cat.home()
  assert.equal(first.flows[0].name, '口播')
  assert.equal(cat.guide('7'), '')
  release({ info: { guide_text: '请贴稿子' } })
  await refresh
  assert.equal(cat.guide('7'), '请贴稿子')
  await cat.refresh()
  assert.deepEqual(await cat.home(), first)
  assert.equal(reads, 3)
})
