import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import {
  chatView, childEnv, clipsView, createRunner, parseError, phaseOf, pidOf, planView, splitCommand, statusView, structuredOf,
} from '../lib/hs.js'
import { useTempDirs } from './temp-env.js'

// index.js 加载时会读状态文件、建缓存目录：先指到临时目录，再动态加载
await useTempDirs()
const { resolveConfig, sentBy } = await import('../lib/index.js')

const cardPlan = {
  run_id: 'r1', plan_hash: 'h1', confirmed: false, source: 'project_card', version: 2, notice: '改了开头',
  requirements: '整张卡摊成的文字', statistics: { shot_count: 3, total_words: 40 },
  settings: { basic: [{ label: '年代', value: '2026年' }], style: [{ label: '风格', value: '极简' }], requirements: '不要血腥' },
  scenes: [
    { id: 'A01', title: '开头', type: 'b-roll+mg', design: '档案照片', mg_description: '时间轴', shots: [{ script: '你好。', id: 's1' }, { script: '再见。', id: 's2', mg: true }] },
    { id: 'A02', title: '结尾', type: 'b-roll', design: '', shots: [{ script: '完。', id: 's3' }] },
  ],
  motions: [{ scene_id: 'A01', visual: '时间轴', intent: '推进', start_shot: 2, end_shot: 2 }],
  cost: { estimate: 120, plan_hash: 'h1', cost_plan_hash: 'h1', run_id: 'r1', awaiting_approval: true, is_latest: true,
    items: [{ type: 'mg', count: 1, list_point: 55, point: 55 }, { type: 'clip', count: 2, list_point: 10, point: 0, free_reason: 'member' }] },
}

test('规划书：全片编号、MG 标记、动画、设置与统计', () => {
  const p = planView(cardPlan)
  assert.equal(p.sceneCount, 2); assert.equal(p.shotCount, 3); assert.equal(p.totalWords, 40); assert.equal(p.version, 2)
  assert.deepEqual(p.scenes[0].shotList.map((x) => [x.no, x.mg]), [[1, false], [2, true]])
  assert.equal(p.scenes[1].shotList[0].no, 3)
  assert.equal(p.scenes[0].mgShots, 1); assert.equal(p.scenes[0].motions[0].from, 2); assert.equal(p.scenes[0].mg, '时间轴')
  assert.equal(p.requirements, '不要血腥', '卡片不重复整张卡的文字')
  assert.equal(p.style[0].value, '极简'); assert.equal(p.planHash, 'h1')
  assert.equal(planView({ ...cardPlan, source: 'tool_args' }).requirements, '整张卡摊成的文字')
})

test('状态：阶段、报价明细、提问、项目页地址', () => {
  const show = { pid: 1234567, name: 'n', state: 'PLAN_READY', reason: 'r', has_plan: true, production_started: false, project_url: 'https://www.example/video/1234567', clip_count: 0, clips_ready: 0, aspect_ratio: '9:16' }
  const st = statusView(show, cardPlan, 'https://pre.example.test/x')
  assert.equal(st.phase, 'awaiting_confirm'); assert.equal(st.url, 'https://pre.example.test/video/1234567'); assert.equal(st.aspectRatio, '9:16')
  assert.equal(st.cost.point, 120); assert.equal(st.cost.confirmed, false); assert.equal(st.cost.items[1].label, '会员免费'); assert.equal(st.cost.items[0].name, '动画')
  assert.equal(statusView(show, cardPlan, '').url, 'https://www.example/video/1234567')
  const paused = { ...show, state: 'PAUSED', pending_questions: [{ question: '选音色', options: ['甲', '乙'] }] }
  assert.equal(statusView(paused, cardPlan).phase, 'awaiting_confirm', '规划书已出未扣费的反问 = 等确认')
  assert.equal(statusView({ ...paused, has_plan: false }, null).phase, 'waiting_answer')
  assert.deepEqual(statusView(paused, null).ask.questions[0].options, ['甲', '乙'])
  assert.equal(phaseOf({ state: 'READY' }), 'done'); assert.equal(phaseOf({ state: 'UNSUPPORTED' }), 'failed'); assert.equal(phaseOf({ state: 'QUEUED' }), 'planning')
  assert.equal(phaseOf({ state: 'QUEUED', production_started: true }), 'producing', '成片后改动的这一轮')
  assert.equal(phaseOf({ state: 'PLANNING' }, { confirmed: true }), 'producing', '确认后花生还没开跑')
  assert.equal(phaseOf({ state: 'PLANNING', production_started: false }, { confirmed: false }), 'planning')
  assert.equal(phaseOf({ state: 'QUEUED', production_started: true, session: { id: 's' } }), 'planning', 'Flow 项目不按标准版的开工标记换成制作中')
  assert.equal(phaseOf({ state: 'PLANNING', production_started: true, session: { id: 's' } }), 'planning')
  const done = statusView({ ...show, state: 'READY', production_started: true }, { ...cardPlan, confirmed: true, cost: { ...cardPlan.cost, awaiting_approval: false } })
  assert.equal(done.cost.confirmed, true)
})

test('对话：正序、首轮文稿与要求、提问、每轮花费', () => {
  const t = chatView({ runs: [
    { run_id: 'r2', created_at: 2, first_run: false, message: '改一下', replies: [], questions: [{ question: '行吗', options: ['行'] }], finished: true, user_cost: 7 },
    { run_id: 'r1', created_at: 1, first_run: true, message: '', brief: { script: '文稿', preference: '要求', project_type: '智能匹配素材', voice: '清朗青年' }, replies: ['好'], questions: [], plan_version: 1, finished: true, user_cost: 0 },
  ] })
  assert.deepEqual(t.map((x) => x.runId), ['r1', 'r2'])
  assert.equal(t[0].script, '文稿'); assert.equal(t[0].preference, '要求'); assert.equal(t[0].voice, '清朗青年'); assert.equal(t[0].planVersion, 1)
  assert.equal(t[1].text, '改一下'); assert.equal(t[1].asks[0].options[0], '行'); assert.equal(t[1].cost, 7)
})

test('分镜预览：用渲染好的预览地址', () => {
  const c = clipsView({ clips: [{ idx: 1, content: '一\n二', preview_url: 'https://cdn/p1.mp4', video_url: 'https://cdn/v1.mp4', cover: 'c', duration_s: 5.3 }, { idx: 2, video_url: 'https://cdn/v2.mp4' }] })
  assert.deepEqual(c.map((x) => [x.no, x.video, x.rendered]), [[1, 'https://cdn/p1.mp4', true], [2, 'https://cdn/v2.mp4', false]])
  assert.equal(c[0].text, '一二')
})

test('整片 BGM：clip ls 的 bgm 换成 0～1 的音量；旧版 hs 没给、项目没有 BGM、地址不对都是 null', async () => {
  const { bgmView } = await import('../lib/hs.js')
  assert.deepEqual(bgmView({ bgm: { url: 'http://cdn.example/b.m4a', name: 'Horizon', volume: 18, start_s: 12, duration_s: 204, custom: false } }),
    { url: 'http://cdn.example/b.m4a', name: 'Horizon', volume: 0.18, start: 12, duration: 204 })
  assert.equal(bgmView({ clips: [] }), null, '旧版 hs')
  assert.equal(bgmView({ bgm: null }), null, '没有 BGM')
  assert.equal(bgmView({ bgm: { url: 'javascript:alert(1)', volume: 18 } }), null)
  assert.equal(bgmView({ bgm: { url: 'https://cdn.example/b.m4a', volume: 250 } }).volume, 1)
  assert.equal(bgmView({ bgm: { url: 'https://cdn.example/b.m4a', volume: 18, start_s: 300, duration_s: 204 } }).start, 0, '起播点越界从曲首起')
})

test('分镜层：clip ls 的 frames、每句的 frame_no；老项目没有', async () => {
  const { framesView, motionsView } = await import('../lib/hs.js')
  const list = { clips: [{ idx: 1, frame_no: 1 }, { idx: 2, frame_no: 2 }, { idx: 3, frame_no: 2 }],
    frames: [{ no: 1, kind: 'footage', clips: [1] }, { no: 2, kind: 'motion', clips: [2, 3], motion_id: 200008, layout: '时间轴' }] }
  assert.deepEqual(clipsView(list).map((c) => [c.no, c.frame]), [[1, 1], [2, 2], [3, 2]])
  assert.deepEqual(framesView(list), [{ no: 1, kind: 'footage', clips: [1] }, { no: 2, kind: 'motion', clips: [2, 3], motionId: '200008', layout: '时间轴' }])
  assert.equal(framesView({ clips: [{ idx: 1 }] }), null)
  assert.equal(clipsView({ clips: [{ idx: 1 }] })[0].frame, undefined)
  const m = motionsView({ motions: [{ id: 200008, start_clip: 2, end_clip: 3, visible: true, state: 2, url: 'https://x/m.mp4', mode: 'full_frame', frame_no: 2 }] })
  assert.deepEqual(m.map((x) => [x.mode, x.frame]), [['full', 2]])
})

test('规划书按分镜：动画分镜列出它的几句；版本写成「第 N 版」', () => {
  const p = planView({ ...cardPlan, frames: [
    { no: 1, scene_id: 'A01', kind: 'footage', start_shot: 1, end_shot: 1 },
    { no: 2, scene_id: 'A01', kind: 'motion', start_shot: 2, end_shot: 2, layout: '时间轴', intent: '推进' },
    { no: 3, scene_id: 'A02', kind: 'ai', start_shot: 3, end_shot: 3 },
  ] })
  assert.equal(p.frameCount, 3)
  assert.deepEqual(p.scenes[0].frameList, [
    { no: 1, kind: 'footage', layout: '', intent: '', lines: ['你好。'] },
    { no: 2, kind: 'motion', layout: '时间轴', intent: '推进', lines: ['再见。'] },
  ])
  assert.equal(p.scenes[1].frameList[0].kind, 'footage')
  // 分镜对不上句子（缺一段）就退回逐句
  assert.equal(planView({ ...cardPlan, frames: [{ no: 1, kind: 'footage', start_shot: 2, end_shot: 2 }] }).frameCount, 0)
  assert.equal(planView(cardPlan).frameCount, 0)
  const show = { pid: 1234567, state: 'PRODUCING', clip_count: 3, clips_ready: 1 }
  assert.equal(statusView(show, { ...cardPlan, frames: [{ no: 1, kind: 'motion', start_shot: 1, end_shot: 3 }] }).sentences, true)
  assert.equal(statusView(show, cardPlan).sentences, false)
})

test('配置：阈值默认 100，负数退回默认', () => {
  assert.equal(resolveConfig({}).confirmThreshold, 100)
  assert.equal(resolveConfig({ confirmThreshold: 10 }).confirmThreshold, 10)
  assert.equal(resolveConfig({ confirmThreshold: -1 }).confirmThreshold, 100)
})

test('项目号：取参数或结构化结果', () => {
  assert.equal(pidOf({ pid: 123456789012345 }, null), '123456789012345')
  assert.equal(pidOf({}, { content: [{ type: 'text', text: 'PLANNING' }, { type: 'text', text: '{"pid":123456789,"state":"PLANNING"}' }] }), '123456789')
  assert.equal(pidOf({}, { structuredContent: { pid: 987654321 } }), '987654321')
  assert.equal(structuredOf({ content: [{ type: 'text', text: 'x' }] }), null)
  assert.equal(structuredOf({ content: [{ type: 'text', text: 'Video started.\n{"pid":42,"state":"PLANNING"}' }] }).state, 'PLANNING', 'DSH 把说明和 JSON 合成一个文本块')
})

test('消息来源：首轮、原话、多题回答、确认按时间', () => {
  const list = [{ h: 'first', by: 'agent', at: 1 }, { confirm: true, by: 'panel', at: 1000 }]
  assert.equal(sentBy(list, { first: true, text: '' }), 'agent')
  assert.equal(sentBy(list, { first: false, text: '确认，开始制作', at: 1010 }), 'panel')
  assert.equal(sentBy(list, { first: false, text: '确认，开始制作', at: 5000 }), '')
  assert.equal(sentBy(list, { first: false, text: '在网页上发的', at: 2 }), '')
})

test('子进程：命令拆分、环境清洗、错误取 stderr 里的 hs 错误', async () => {
  assert.deepEqual(splitCommand('bun run /x/main.ts'), { command: 'bun', prefix: ['run', '/x/main.ts'] })
  assert.deepEqual(splitCommand(['hs']), { command: 'hs', prefix: [] })
  const env = childEnv({ HS_HOST: 'https://h' }, { PATH: '/bin', BEATS_API_KEY: 'k', DSH_X: '1', MY_TOKEN: 't' })
  assert.deepEqual(env, { PATH: '/bin', HS_HOST: 'https://h' })
  const e = parseError('{"event":"hs.export_started"}\n{"error":{"code":"NO_PLAN","message":"no plan"}}', 3)
  assert.equal(e.code, 'NO_PLAN'); assert.equal(e.message, 'no plan')

  const calls = []
  const fakeSpawn = (cmd, args) => {
    calls.push([cmd, args])
    const child = new EventEmitter()
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {}
    setImmediate(() => {
      if (args.includes('bad')) { child.stderr.end('{"error":{"code":"X","message":"m"}}'); child.stdout.end(); setImmediate(() => child.emit('close', 2)) }
      else { child.stdout.end('{"ok":1}'); child.stderr.end(); setImmediate(() => child.emit('close', 0)) }
    })
    return child
  }
  const run = createRunner({ hsCommand: 'bun run main.ts', spawnFn: fakeSpawn })
  assert.deepEqual(await run(['project', 'show', '--pid', '1']), { ok: 1 })
  assert.deepEqual(calls[0], ['bun', ['run', 'main.ts', 'project', 'show', '--pid', '1', '--json']])
  await assert.rejects(run(['bad']), (err) => err.code === 'X')
})

test('motionsView: 一律用 mp4，只取可见且已成片的', async () => {
  const { motionsView } = await import('../lib/hs.js')
  const out = motionsView({ motions: [
    { id: 1, mode: 'overlay', start_clip: 2, end_clip: 3, visible: true, state: 2, url: 'https://x/a.mp4', overlay_url: 'https://x/a.webm', cover: 'https://x/a.png' },
    { id: 2, mode: 'full_frame', start_clip: 4, end_clip: 6, visible: true, state: 2, url: 'https://x/b.mp4', overlay_url: 'https://x/b.webm' },
    { id: 3, mode: 'overlay', start_clip: 7, end_clip: 7, visible: false, state: 2, overlay_url: 'https://x/c.webm' },
    { id: 4, mode: 'overlay', start_clip: 8, end_clip: 8, visible: true, state: 1, overlay_url: 'https://x/d.webm' },
  ] })
  assert.deepEqual(out, [
    { id: '1', mode: 'overlay', from: 2, to: 3, video: 'https://x/a.mp4', cover: 'https://x/a.png' },
    { id: '2', mode: 'full', from: 4, to: 6, video: 'https://x/b.mp4', cover: '' },
  ])
})

test('describeEdit: 直接编辑工具写成一句话，读和对话类返回空', async () => {
  const { describeEdit, frameIndex } = await import('../lib/hs.js')
  const v1 = frameIndex({ clips: [{ idx: 1 }, { idx: 2 }, { idx: 3 }] })
  assert.equal(describeEdit('footage', { clip: 1 }, v1), '换第 1 镜素材')
  assert.equal(describeEdit('clip', { clip: 3, action: 'edit', text: '新口播' }, v1), '第 3 镜改口播：新口播')
  assert.equal(describeEdit('clip', { clip: 3, action: 'remove' }, v1), '第 3 镜删分镜')
  // 新版标准版：clip 位置是句子，换算成网页上的分镜号；动画分镜里的句子说第几句
  const bs = frameIndex({ clips: [{ idx: 1 }, { idx: 2 }, { idx: 3 }], frames: [{ no: 1, clips: [1] }, { no: 2, clips: [2, 3] }] })
  assert.equal(describeEdit('footage', { clip: 1 }, bs), '换分镜 1 素材')
  assert.equal(describeEdit('clip', { clip: 3, action: 'edit', text: '新口播' }, bs), '分镜 2 第 2 句改口播：新口播')
  assert.equal(describeEdit('clip', { clip: 2, action: 'split' }, bs), '分镜 2 第 1 句拆句')
  // MCP list_clips 的结果（shots / shot）同样认
  const mcp = frameIndex({ clips: [{ clip: 1, shot: 1 }, { clip: 2, shot: 2 }], shots: [{ shot: 1, clips: [1] }, { shot: 2, clips: [2] }] })
  assert.equal(describeEdit('video', { clip: 2 }, mcp), '分镜 2 AI 生成视频')
  // 没有对照时不冒充分镜号
  assert.equal(describeEdit('footage', { clip: 4 }), '换第 4 句素材')
  assert.equal(describeEdit('motion', { action: 'hide', animation: '200003' }), '隐藏动画 200003')
  assert.equal(describeEdit('style', { setting: 'voice', value: 'x', preview: true }), '')
  assert.equal(describeEdit('clips', {}), '')
  assert.equal(describeEdit('chat', { request: '改' }), '')
})

test('clipsView：用户自己的素材（clip_from 1/3）标 own', async () => {
  const { clipsView } = await import('../lib/hs.js')
  const v = clipsView({ clips: [{ idx: 1, clip_from: 1 }, { idx: 2, clip_from: 0 }, { idx: 3, clip_from: 3 }] })
  assert.deepEqual(v.map((c) => Boolean(c.own)), [true, false, true])
})

test('hs 子进程带上 HS_CLIENT，配置的 hsEnv 可以覆盖', async () => {
  const seen = []
  const fakeSpawn = (cmd, args, opts) => {
    seen.push(opts.env.HS_CLIENT)
    const child = new EventEmitter()
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {}
    setImmediate(() => { child.stdout.emit('data', Buffer.from('{}')); child.emit('close', 0) })
    return child
  }
  await createRunner({ spawnFn: fakeSpawn })(['account'])
  await createRunner({ spawnFn: fakeSpawn, hsEnv: { HS_CLIENT: 'mine' } })(['account'])
  assert.deepEqual(seen, ['dsh-huasheng', 'mine'])
})

test('hs 版本：0.7.1 以上能用，旧版和没装说清楚怎么办，dev 和读不出不拦', async () => {
  const { hsVersionStatus, createVersionCheck, parseVersion, MIN_HS, HsError } = await import('../lib/hs.js')
  assert.equal(MIN_HS, '0.7.1')
  assert.deepEqual(parseVersion('v0.7.1-rc.2'), [0, 7, 1])
  assert.equal(parseVersion('dev'), null)
  assert.equal(hsVersionStatus({ version: '0.7.1' }).state, 'ok')
  assert.equal(hsVersionStatus({ version: '0.7.0' }).state, 'old', '0.7.0 分不出预览版（还是 film show、view ls、capabilities）和正式版，从 0.7.1 起算')
  assert.equal(hsVersionStatus({ version: '1.0.0' }).state, 'ok')
  const old = hsVersionStatus({ version: '0.6.2' })
  assert.equal(old.state, 'old')
  assert.match(old.problem, /0\.6\.2.*0\.7\.1 以上.*hs upgrade/)
  assert.deepEqual(hsVersionStatus({ version: 'dev' }), { state: 'unknown', version: 'dev', problem: '' })
  const missing = hsVersionStatus(null, new HsError('启动 hs 失败：spawn hs ENOENT', { code: 'SPAWN' }), 'hs')
  assert.equal(missing.state, 'missing')
  assert.match(missing.problem, /没找到花生命令行 hs.*npm install -g @huasheng-labs\/hs.*hs auth login/)
  assert.equal(hsVersionStatus(null, new HsError('超时', { code: 'TIMEOUT' })).state, 'unknown', '一时读不出不拦')

  const warns = []
  const calls = []
  const check = createVersionCheck(async (args) => { calls.push(args); return { version: '0.6.2' } }, { warn: (m) => warns.push(m) })
  assert.equal(check.get().state, 'checking')
  await check.start()
  await check.start()
  assert.equal(calls.length, 1, '只查一次')
  assert.deepEqual(calls[0], ['--version'])
  assert.equal(check.get().state, 'old')
  assert.equal(warns.length, 1)
})

test('子进程环境：HS_ 开头的照传，常见的密钥变量不传', () => {
  const env = childEnv({}, { PATH: '/bin', HS_COOKIE: 'c', HS_CREDENTIALS_FILE: '/x', GITHUB_AUTH: 'a', AWS_CREDENTIAL_FILE: 'f', DATABASE_URL: 'postgres://u:p@h/db', MY_PASS: 'p', HOME: '/h' })
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'HS_COOKIE', 'HS_CREDENTIALS_FILE', 'PATH'])
})

test('hs 子进程：输出太大时中止；同时跑的子进程有上限', async () => {
  const { EventEmitter: EE } = await import('node:events')
  const { PassThrough: PT } = await import('node:stream')
  const kids = []
  const spawnFn = () => {
    const c = new EE(); c.stdout = new PT(); c.stderr = new PT(); c.kill = () => { setImmediate(() => c.emit('close', null)) }; c.pid = undefined
    kids.push(c); return c
  }
  const run = createRunner({ hsCommand: 'hs', spawnFn })
  const big = run(['project', 'show'])
  await new Promise((r) => setImmediate(r))
  kids[0].stdout.write(Buffer.alloc(33 * 1024 * 1024))
  await assert.rejects(big, /输出太大/)
  // 上限 6：第 7 个要等前面的结束才起
  const many = Array.from({ length: 7 }, () => run(['project', 'show']))
  await new Promise((r) => setImmediate(r))
  assert.equal(kids.length - 1, 6)
  const first = kids[1]; first.stdout.end('{}'); first.emit('close', 0)
  await many[0]
  await new Promise((r) => setImmediate(r))
  assert.equal(kids.length - 1, 7)
  for (const c of kids.slice(2)) { c.stdout.end('{}'); c.emit('close', 0) }
  await Promise.all(many)
})

test('hsCommand 字符串：带引号的路径不被空格切开', () => {
  assert.deepEqual(splitCommand('"C:\\Program Files\\hs\\hs.exe" --json'), { command: 'C:\\Program Files\\hs\\hs.exe', prefix: ['--json'] })
  assert.deepEqual(splitCommand("bun run '/a b/main.ts'"), { command: 'bun', prefix: ['run', '/a b/main.ts'] })
  assert.deepEqual(splitCommand(['/x y/hs']), { command: '/x y/hs', prefix: [] })
})

test('随插件装的 hs：按平台找到二进制；不支持的平台、没装时返回空串', async () => {
  const { bundledHs } = await import('../lib/hs.js')
  assert.equal(bundledHs({ platform: 'linux', arch: 'arm64' }), '', '没有 Linux arm64 的二进制包')
  assert.equal(bundledHs({ platform: 'darwin', arch: 'arm64', exists: () => false }), '')
  const { mkdtemp, mkdir, writeFile: wf } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { realpathSync } = await import('node:fs')
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'hs-bundled-')))
  const pkgDir = join(root, 'node_modules', '@huasheng-labs', 'hs-windows-x64')
  await mkdir(join(pkgDir, 'bin'), { recursive: true })
  await wf(join(pkgDir, 'package.json'), '{"name":"@huasheng-labs/hs-windows-x64","version":"0.7.1"}')
  await wf(join(pkgDir, 'bin', 'hs.exe'), '')
  const from = new URL(`file://${join(root, 'index.js')}`).href
  assert.equal(bundledHs({ platform: 'win32', arch: 'x64', from }), join(pkgDir, 'bin', 'hs.exe'))
})

test('安装脚本装的 hs：先 HS_INSTALL_DIR，再 HS_HOME/bin，最后 ~/.hs/bin；相对路径不认，都没有返回空串', async () => {
  const { installedHs } = await import('../lib/hs.js')
  const { join } = await import('node:path')
  const seen = []
  const none = (p) => { seen.push(p); return false }
  assert.equal(installedHs({ platform: 'darwin', env: { HS_INSTALL_DIR: '/opt/hs', HS_HOME: '/data/hs' }, home: '/Users/u', exists: none }), '')
  assert.deepEqual(seen, [join('/opt/hs', 'hs'), join('/data/hs', 'bin', 'hs'), join('/Users/u', '.hs', 'bin', 'hs')])
  assert.equal(installedHs({ platform: 'darwin', env: {}, home: '/Users/u', exists: (p) => p === join('/Users/u', '.hs', 'bin', 'hs') }), join('/Users/u', '.hs', 'bin', 'hs'))
  seen.length = 0
  installedHs({ platform: 'darwin', env: { HS_INSTALL_DIR: 'rel/dir', HS_HOME: '~/.hs' }, home: '/Users/u', exists: none })
  assert.deepEqual(seen, [join('/Users/u', '.hs', 'bin', 'hs')], '相对路径的 HS_INSTALL_DIR / HS_HOME 不认')
  seen.length = 0
  installedHs({ platform: 'win32', env: { HS_HOME: 'C:\\Users\\u\\hs' }, home: 'C:\\Users\\u', exists: none })
  assert.ok(seen[0].endsWith('hs.exe') && seen[0].startsWith('C:\\Users\\u\\hs'), 'Windows 找 hs.exe，认盘符开头的绝对路径')
})

test('没配 hsCommand 时，插件配置 hsEnv 里的 HS_HOME 也用来找安装脚本装的 hs', async (t) => {
  const { bundledHs } = await import('../lib/hs.js')
  if (bundledHs()) return t.skip('本机装了随插件的 hs，它排在前面')
  const { resolveConfig } = await import('../lib/index.js')
  const { mkdtemp, mkdir, writeFile: wf } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const root = await mkdtemp(join(tmpdir(), 'hs-home-'))
  const bin = join(root, 'bin', process.platform === 'win32' ? 'hs.exe' : 'hs')
  await mkdir(join(root, 'bin'), { recursive: true })
  await wf(bin, '')
  assert.deepEqual(resolveConfig({ hsEnv: { HS_HOME: root } }).hsCommand, [bin])
  assert.equal(resolveConfig({ hsCommand: '/x/hs', hsEnv: { HS_HOME: root } }).hsCommand, '/x/hs', '配了 hsCommand 就用它')
})
