import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { accountView, createProjects, createProjectScope, defaultsLine, handleHome, normalizeHome, prefError, prefsView, projectsView, voicesView } from '../lib/home.js'
import { useTempDirs } from './temp-env.js'

// 后面会动态加载 index.js（加载时读状态文件、建缓存目录）：先指到临时目录
const dirs = await useTempDirs()

test('首页设置：坏值回默认，入口默认开', () => {
  assert.deepEqual(normalizeHome(null), { enabled: true, preferenceId: null, aspect: null, voice: null })
  assert.deepEqual(normalizeHome({ enabled: false, preferenceId: '12', aspect: '4:3', voice: '  花知微 ' }), { enabled: false, preferenceId: 12, aspect: null, voice: '花知微' })
  assert.equal(normalizeHome({ preferenceId: -1 }).preferenceId, null)
})

test('系统提示里的默认值：没设过不写，设了逐项列出', () => {
  assert.equal(defaultsLine(normalizeHome({})), '')
  const line = defaultsLine(normalizeHome({ preferenceId: 9, aspect: '9:16', voice: '花知微' }), '电竞人物解说')
  assert.match(line, /project create.*--preference-id 9（创作偏好「电竞人物解说」）/)
  assert.match(line, /--aspect 9:16/)
  assert.match(line, /--voice 花知微/)
  assert.match(line, /以用户说的为准/)
})

test('偏好校验：名字和内容必填，按字符数限长', () => {
  assert.equal(prefError('a', 'b'), '')
  assert.match(prefError(' ', 'b'), /名字/)
  assert.match(prefError('a', ''), /内容/)
  assert.match(prefError('字'.repeat(65), 'b'), /64/)
  assert.equal(prefError('字'.repeat(64), 'b'), '')
})

test('hs 输出转成首页数据', () => {
  assert.deepEqual(prefsView({ preferences: [{ id: 1, name: 'n', content: 'c' }, { id: 0 }] }), [{ id: 1, name: 'n', content: 'c' }])
  assert.deepEqual(voicesView({ voices: [{ desc: '花知微', style: '温柔', preview_url: 'u' }, { desc: 'x', offline: true }] }), [{ name: '花知微', style: '温柔', preview: 'u', isDefault: false }])
  assert.deepEqual(accountView({ balance: 5, membership: { is_vip: false }, next_expire_days: 11 }), { balance: 5, vip: '', expireDays: 11 })
})

test('花生网页地址：配了 siteUrl 用它的 origin，否则正式站', async () => {
  const { siteOrigin } = await import('../lib/index.js')
  assert.equal(siteOrigin(''), 'https://www.huasheng.cn')
  assert.equal(siteOrigin('https://pre.example.com/x/y'), 'https://pre.example.com')
  assert.equal(siteOrigin('bad url'), 'https://www.huasheng.cn')
})

test('项目列表：丢掉口播稿，只留卡片字段，按时间倒序，名字截短，只留 http(s)', () => {
  const out = projectsView({ projects: [
    { pid: 1, name: '旧项目', script: '稿'.repeat(200), created_at: 10, progress: 100, cover: '', url: 'https://a/1' },
    { pid: 2, name: '新\n名字', script: '稿', created_at: 20, progress: 0, cover: 'javascript:alert(1)', url: 'ftp://x', cover_media_id: 'm1' },
    { pid: 0, name: '坏项目' },
    { pid: '3', name: '字'.repeat(50), created_at: 30, progress: 5, cover: 'https://img/x', url: 'http://b' },
  ] })
  assert.deepEqual(out.map((p) => p.pid), [3, 2, 1])
  assert.equal(out[0].name.length, 40)
  assert.equal(out[0].progress, 5)
  assert.equal(out[1].name, '新 名字')
  assert.equal(out[1].cover, '')
  assert.equal(out[1].url, '')
  assert.equal(out[1].cover_media_id, 'm1')
  assert.equal(out[2].progress, 100)
  assert.equal('script' in out[2], false)
  assert.equal(projectsView({ projects: [{ pid: 1, name: 'a', created_at: 1 }] }, { max: 0 }).length, 0)
})

test('项目列表：默认只读 6 条、60 秒命中内存，过期先给快照；手动刷新跳过缓存', async () => {
  let t = 0
  const calls = []
  const runHs = async (args) => {
    calls.push(args)
    return { total: 10, projects: Array.from({ length: 10 }, (_, i) => ({ pid: i + 1, created_at: i })) }
  }
  const cache = createProjects({ runHs, getScope: async () => 'account', ttlMs: 100, now: () => t })
  const first = await cache.get()
  assert.deepEqual(first.projects.map((p) => p.pid), [10, 9, 8, 7, 6, 5])
  assert.equal(first.total, 10)
  assert.equal((await cache.get()).source, 'memory')
  t = 200
  assert.equal((await cache.get()).stale, true)
  assert.deepEqual(calls, [['project', 'ls', '--limit', '6']])
  assert.equal((await cache.get({ refresh: true })).source, 'hs')
  assert.equal((await cache.get({ all: true })).projects.length, 10)
  assert.deepEqual(calls.map((args) => args.at(-1)), ['6', '6', '500'])
})

test('项目列表并发合并；登录错误清空，普通失败不缓存', async () => {
  const getScope = async () => 'account'
  let n = 0
  let release
  const gate = new Promise((r) => { release = r })
  const slow = createProjects({ getScope, runHs: async () => { n += 1; await gate; return { projects: [] } } })
  const both = Promise.all([slow.get(), slow.get()])
  release()
  await both
  assert.equal(n, 1, '并发合并且只读一次')

  let fails = 0
  const bad = createProjects({ getScope, runHs: async () => { fails += 1; throw new Error('hs down') }, warn: () => {} })
  assert.equal((await bad.get()).scope, 'account')
  assert.match((await bad.get()).error, /读不到项目列表/)
  assert.equal(fails, 2, '失败不缓存')

  const login = createProjects({ getScope, runHs: async () => { throw Object.assign(new Error(), { code: 'NOT_LOGGED_IN' }) }, warn: () => {} })
  assert.equal((await login.get()).scope, null)
})

test('重启可读快照；其他账号、其他环境或不可验证的身份读不到旧快照', async () => {
  let mid = 1
  let n = 0
  const snapshotFile = join(dirs.state, 'recent-projects.json')
  const mount = (environment) => createProjects({
    snapshotFile,
    getScope: createProjectScope({ environment, runHs: async () => ({ mid }) }),
    runHs: async () => ({ projects: [{ pid: ++n, script: '不应持久化的口播稿' }] }),
  })
  const first = await mount('prod').get()
  const warm = await mount('prod').get()
  assert.equal(warm.source, 'snapshot')
  assert.equal(warm.stale, true)
  assert.equal(warm.projects[0].pid, first.projects[0].pid)
  assert.doesNotMatch(await readFile(snapshotFile, 'utf8'), /不应持久化的口播稿/)
  if (process.platform !== 'win32') assert.equal((await stat(snapshotFile)).mode & 0o777, 0o600)
  assert.equal((await mount(null).get()).source, 'hs')
  mid = 2
  const otherAccount = await mount('prod').get()
  assert.notEqual(otherAccount.scope, first.scope)
  assert.equal(otherAccount.source, 'hs')
  const otherEnv = await mount('pre').get()
  assert.notEqual(otherEnv.scope, otherAccount.scope)
  assert.equal(otherEnv.source, 'hs')
})

test('列表读取途中换号不回填快照，也不用旧账号打开全部项目', async () => {
  let identity = 'a'
  let calls = 0
  const paths = createProjects({
    getScope: async () => identity,
    runHs: async () => { calls += 1; identity = 'b'; return { projects: [{ pid: 1 }] } },
  })
  const interrupted = await paths.get()
  assert.equal(interrupted.scope, null)
  assert.equal(interrupted.projects, undefined)
  const all = await paths.get({ all: true, expectedScope: 'a' })
  assert.equal(all.scope, null)
  assert.equal(calls, 1, '不为旧账号的弹窗再发远端请求')
  assert.equal((await paths.get()).source, 'hs')
})

test('/home/projects：读到了回数据，读不到回 200 和一句说明', async () => {
  const calls = []
  const sendJson = (res, code, body) => calls.push([code, body])
  let options; let serverTiming
  const projects = { get: async (opts) => {
    options = opts
    return { total: 3, projects: [{ pid: 1, name: 'a', created_at: 1 }], timing: { queueMs: 4, runMs: 100 }, source: 'hs' }
  } }
  const done = await handleHome({ method: 'GET', url: '/home/projects?all=1&refresh=1&scope=a' }, {
    setHeader: (k, v) => { if (k === 'Server-Timing') serverTiming = v },
  }, '/home/projects', { projects, sendJson })
  assert.equal(done, true)
  assert.deepEqual(calls[0][0], 200)
  assert.equal(calls[0][1].total, 3)
  assert.equal(calls[0][1].projects[0].pid, 1)
  assert.equal(calls[0][1].timing, undefined)
  assert.deepEqual(options, { all: true, refresh: true, expectedScope: 'a' })
  assert.match(serverTiming, /hs_queue;dur=4\.0, hs_run;dur=100\.0/)

  const bad = { get: async () => { throw new Error('hs down') } }
  const done2 = await handleHome({ method: 'GET' }, {}, '/home/projects', { projects: bad, sendJson })
  assert.equal(done2, true)
  assert.deepEqual(calls[1][0], 200)
  assert.equal(calls[1][1].projects.length, 0)
  assert.match(calls[1][1].error, /读不到项目列表/)
})

test('系统提示：接手已有项目先读再改，不新建项目；只打开就停', async () => {
  const { SYSTEM_PROMPT } = await import('../lib/index.js')
  const p = SYSTEM_PROMPT({ enabled: true, limit: 100, chosen: true }, null, [])
  assert.match(p, /接手已有项目/)
  assert.match(p, /打开花生项目《…》/)
  assert.match(p, /右侧面板会自动打开/)
  assert.match(p, /不要改任何东西，不要自己审片/)
  assert.match(p, /不要 hs_write project create/)
  assert.match(p, /不要重新出规划书/)
})

test('/home/project：按 pid 补状态和封面，pid 不合法回 400', async () => {
  const calls = []
  const sendJson = (res, code, body) => calls.push([code, body])
  const projectMeta = async (pid) => ({ pid, phase: 'done', flow: true, cover: 'https://x/c.jpg' })
  const done = await handleHome({ method: 'GET', url: '/__huasheng/home/project?pid=123' }, {}, '/home/project', { projectMeta, sendJson })
  assert.equal(done, true)
  assert.deepEqual(calls[0][0], 200)
  assert.equal(calls[0][1].phase, 'done')
  assert.equal(calls[0][1].cover, 'https://x/c.jpg')

  await handleHome({ method: 'GET', url: '/__huasheng/home/project?pid=abc' }, {}, '/home/project', { projectMeta, sendJson })
  assert.deepEqual(calls[1][0], 400)
})

test('首页有「我的项目」；继续做只开新会话、把项目号填进草稿', async () => {
  const src = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(src, /我的项目/)
  assert.match(src, /打开花生项目《\$\{projectTitle\(p\)\}》（项目 \$\{p\.pid\}），先在右侧面板打开/)
  assert.match(src, /startSession\(undefined, \{ prompt, whenDraftExists: 'append' \}\)/)
  // 「全部项目」和卡片之间留缝
  assert.match(src, /\.hs-projs\+\.hs-row\{margin-top:10px\}/)
})

test('/home 带上 pinnedFootage；开了 pinned 时首页素材卡用新描述', async () => {
  const calls = []
  const sendJson = (res, code, body) => calls.push([code, body])
  const home = { get: () => ({ enabled: true, preferenceId: null, aspect: null, voice: null }) }
  const pay = { get: () => ({ enabled: true, limit: 100, chosen: true }) }
  await handleHome({ method: 'GET' }, {}, '/home', { home, pay, reader: { capabilities: async () => ({ pinned_footage: true }) }, sendJson })
  assert.equal(calls[0][1].pinnedFootage, true)
  await handleHome({ method: 'GET' }, {}, '/home', { home, pay, sendJson })
  assert.equal(calls[1][1].pinnedFootage, false)
})
