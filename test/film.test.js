import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HsError } from '../lib/hs.js'
import { createFilmStore, filmPlan, localizePlan, planUrls, spanOf } from '../lib/film.js'
import { cacheKey } from '../lib/media-cache.js'
import { MULTI, TRACKS } from './fixtures/film-timelines.mjs'
import { useTempDirs } from './temp-env.js'

const dirs = await useTempDirs()
const { apply, filmPrefetchOrder } = await import('../lib/index.js')

const clone = (v) => JSON.parse(JSON.stringify(v))
const PID = '100000000000001'

test('节点占时：end - start；没写 end 用 duration；都没写算不出', () => {
  assert.equal(spanOf({ start: 1, end: 4, duration: 8 }), 3)
  assert.equal(spanOf({ duration: 12 }), 12)
  assert.equal(spanOf({ start: 1 }), null)
})

test('子集：两种合成时间线都能直接放', () => {
  const a = filmPlan(MULTI.timeline, MULTI.presentation)
  assert.equal(a.supported, true, a.reason)
  const b = filmPlan(TRACKS.timeline, TRACKS.presentation)
  assert.equal(b.supported, true, b.reason)
})

test('子集：放不了的写法给出原因', () => {
  const cases = [
    ['两条画面轨', (t) => { t.timelines.push(clone(t.timelines[0])) }, /不止一条画面轨/],
    ['变速', (t) => { t.timelines[0].nodes[0].speed = 1.5 }, /变速/],
    ['整片变速', (t) => { t.composition.speed = 2 }, /整片变速/],
    ['轨道变速', (t) => { t.timelines[1].speed = 0.5 }, /变速/],
    ['裁剪', (t) => { t.timelines[0].nodes[0].crop = { x: 0, y: 0, width: 0.5, height: 0.5 } }, /裁剪/],
    ['位移', (t) => { t.timelines[0].nodes[0].position = [900, 540] }, /位移/],
    ['没写坐标（默认左上角）', (t) => { delete t.timelines[0].nodes[0].position }, /位移/],
    ['缩放', (t) => { t.timelines[0].nodes[0].scale = 1.2 }, /缩放/],
    ['尺寸不满画布', (t) => { t.timelines[0].nodes[0].size = [960, 540] }, /铺满/],
    ['透明度', (t) => { t.timelines[0].nodes[0].opacity = 0.5 }, /透明度/],
    ['旋转', (t) => { t.timelines[0].nodes[0].rotation = 10 }, /旋转/],
    ['字幕轨', (t) => { t.subtitles = [{ src: 'https://cdn.example/a.srt' }] }, /字幕轨/],
    ['prefab', (t) => { t.timelines[0].nodes[0] = { type: 'prefab', src: 'intro', duration: 3 } }, /prefab/],
    ['HTML 之类的自定义节点', (t) => { t.timelines[0].nodes[0].type = 'html' }, /放不了的节点/],
    ['画面和声音同一条轨', (t) => { t.timelines[0].nodes.push({ type: 'audio', src: 'https://cdn.example/x.wav', duration: 1 }) }, /混在一条轨/],
    ['视频自带声音', (t) => { t.timelines[0].nodes[0].withAudio = true; t.timelines[0].nodes[0].volume = 1 }, /自带的声音/],
    ['节点没写时长', (t) => { const n = t.timelines[1].nodes[1]; delete n.duration; delete n.end }, /没写时长/],
    ['没有画面', (t) => { t.timelines.splice(0, 1) }, /没有画面/],
  ]
  for (const [what, edit, re] of cases) {
    const t = clone(TRACKS.timeline)
    edit(t)
    const p = filmPlan(t, TRACKS.presentation)
    assert.equal(p.supported, false, what)
    assert.match(p.reason, re, what)
    assert.doesNotMatch(p.reason, /https?:/, `${what}：原因里不带地址`)
  }
  assert.deepEqual(filmPlan(null), { supported: false, reason: '还没有时间线' })
})

test('播放清单：一段画面 + 5 条音轨，按轨首尾相接算起点，带裁剪、音量、循环、章节', () => {
  const p = filmPlan(TRACKS.timeline, TRACKS.presentation)
  assert.equal(p.duration, 12)
  assert.deepEqual(p.size, [1920, 1080])
  assert.deepEqual(p.video.map(({ at, from, to, kind }) => ({ at, from, to, kind })), [{ at: 0, from: 0.125, to: 12.125, kind: 'video' }])
  // 第二句从 0.25 秒空档、1.5 秒配音和 0.5 秒间隔之后开始。
  const voice = p.audio.filter((s) => s.track === 1)
  assert.deepEqual(voice.map(({ at, from, to, volume, loop }) => ({ at, from, to, volume, loop })), [
    { at: 0.25, from: 0, to: 1.5, volume: 1, loop: false },
    { at: 2.25, from: 0, to: 2, volume: 1, loop: false },
    { at: 4.5, from: 0, to: 1.25, volume: 1, loop: false },
  ])
  // 音效带各自的音量
  const sfx = p.audio.filter((s) => s.track >= 2 && s.track <= 4)
  assert.deepEqual(sfx.map((s) => [s.at, s.volume]), [[0.75, 0.5], [3, 0.25], [6, 0.75]])
  // 背景乐：循环、音量 0.15，占满整片
  const bgm = p.audio.find((s) => s.track === 5)
  assert.deepEqual({ at: bgm.at, to: bgm.to, volume: bgm.volume, loop: bgm.loop }, { at: 0, to: 12, volume: 0.15, loop: true })
  assert.equal(p.audio.length, 7)
  assert.deepEqual(p.chapters.map((c) => c.at), [2.25, 4.5, 8])
  assert.equal(p.cues.length, 3)
  assert.deepEqual(p.segments, [{ no: 1, at: 0, dur: 12, title: '', said: '首句，第二句，第三句。' }])
  // 章节没标题时用这一段的第一句台词当说明：短的几条接成一句（够 14 个字或遇到句号为止）
})

test('播放清单：多段画面 + 一条混好的音轨；段的起点是前面各段裁剪后长度之和', () => {
  const p = filmPlan(MULTI.timeline, MULTI.presentation)
  assert.equal(p.duration, 15)
  assert.deepEqual(p.video.map((s) => [s.at, s.from, s.to]), [[0, 1, 4], [3, 0.5, 5], [7.5, 2, 5], [10.5, 1.5, 6]])
  assert.deepEqual(p.audio.map((s) => [s.at, s.from, s.to, s.volume, s.loop]), [[0, 0, 15, 1, false]])
  assert.deepEqual(p.segments.map((g) => [g.no, g.dur, g.title]), [[1, 3, ''], [2, 4.5, ''], [3, 3, ''], [4, 4.5, '']])
})

test('画面段标题：章节给了标题且起点对得上就用它', () => {
  const pres = { chapter: { chapters: [{ start: 3, title: '示范片段' }, 7.5] } }
  const p = filmPlan(MULTI.timeline, pres)
  assert.deepEqual(p.segments.slice(0, 3).map((g) => g.title), ['', '示范片段', ''])
  assert.deepEqual(p.chapters, [{ at: 3, title: '示范片段' }, { at: 7.5, title: '' }])
})

test('轨道起点、轨道时长、整片时长截断；音量逐级相乘并限在 0～1', () => {
  const t = clone(TRACKS.timeline)
  t.composition.volume = 0.5
  t.timelines[5].start = 1
  t.timelines[5].duration = 4
  t.timelines[5].volume = 4
  t.timelines[1].volume = 3
  t.composition.duration = 7
  const p = filmPlan(t, null)
  const bgm = p.audio.find((s) => s.track === 5)
  assert.deepEqual([bgm.at, bgm.to, bgm.volume], [1, 4, 0.3])
  assert.equal(p.video[0].to, 7.125)
  assert.ok(p.audio.every((s) => s.at < 7))
  assert.equal(p.audio.find((s) => s.track === 1).volume, 1, '超过 1 的按 1')
})

test('本机地址：不带签名；换签名后同一段地址不变；改版只换变了的段', () => {
  const toLocal = (u) => `/__huasheng/media?pid=${PID}&k=${cacheKey(u)}`
  const v1 = localizePlan(filmPlan(TRACKS.timeline, TRACKS.presentation), toLocal)
  assert.doesNotMatch(JSON.stringify(v1), /X-Amz|cdn\.example/)
  // 第 2 版：签名全换了，第 3 句配音重配（地址变），其余不动
  const t2 = clone(TRACKS.timeline)
  const resign = (u) => u.replace('sample-one', 'sample-two').replace('20990101T000000Z', '20990102T000000Z')
  for (const tr of t2.timelines) for (const n of tr.nodes) if (n.src) n.src = resign(n.src)
  const third = t2.timelines[1].nodes[5]
  third.src = 'https://cdn.example/redub.wav?X-Amz-Date=20990102T000000Z&X-Amz-Signature=sample-two'
  const v2 = localizePlan(filmPlan(t2, TRACKS.presentation), toLocal)
  const changed = v1.audio.map((s, i) => s.src !== v2.audio[i].src)
  assert.deepEqual(changed.map((c, i) => (c ? i : -1)).filter((i) => i >= 0), [v1.audio.findIndex((s) => s.track === 1 && s.at === 4.5)])
  assert.deepEqual(v1.video.map((s) => s.src), v2.video.map((s) => s.src), '画面地址没变')
  // 缓存按主机 + 路径：换签名的那些在本地已有的文件照用
  for (const s of v2.audio) if (!changed[v2.audio.indexOf(s)]) assert.ok(v1.audio.some((x) => x.src === s.src))
})

test('白名单：音轨、画面、封面都登记；缓存顺序先音轨后当前和后两段画面', () => {
  const p = filmPlan(MULTI.timeline, MULTI.presentation)
  assert.equal(planUrls(p).length, 4 + 1 + 1)
  const order = filmPrefetchOrder(p, 5)
  assert.equal(order[0], p.audio[0].src)
  assert.deepEqual(order.slice(1), [p.video[1].src, p.video[2].src, p.video[3].src])
  assert.deepEqual(filmPrefetchOrder({ supported: false }), [])
})

test('时间线缓存：同一轮内不重读；换了一轮、签名快过期、太久没读、force 时重读；同时读只读一次', async () => {
  let t = Date.UTC(2099, 0, 1)
  let reads = 0
  let film = { ...TRACKS, media_expires_at: t + 2 * 3600_000 }
  const runHs = async (args) => { assert.deepEqual(args, ['project', 'show', '--pid', PID, '--timeline']); reads += 1; await new Promise((r) => setTimeout(r, 5)); return film }
  const seen = []
  const store = createFilmStore({ runHs, now: () => t, onPlan: (pid, plan) => seen.push([pid, plan.version]) })
  const [a, b] = await Promise.all([store.get(PID, { sig: 'r1' }), store.get(PID, { sig: 'r1' })])
  assert.equal(reads, 1)
  assert.equal(a, b)
  assert.equal(a.version, TRACKS.version)
  await store.get(PID, { sig: 'r1' })
  assert.equal(reads, 1, '同一轮不重读')
  await store.get(PID, { sig: 'r2' })
  assert.equal(reads, 2, '新的一轮')
  t += 91 * 60_000 // 离签名过期不到 30 分钟
  assert.equal(store.expiring(PID), true)
  film = { ...film, version: film.version + 1, media_expires_at: t + 48 * 3600_000 }
  const c = await store.get(PID, { sig: 'r2' })
  assert.equal(reads, 3, '签名快过期')
  assert.equal(c.version, TRACKS.version + 1)
  t += 6 * 60_000
  await store.get(PID, { sig: 'r2' })
  assert.equal(reads, 4, '超过 5 分钟兜底重读')
  await store.get(PID, { sig: 'r2', force: true })
  assert.equal(reads, 5)
  assert.equal(seen.length, 5)
  // 读失败：抛给调用方，不留缓存
  const bad = createFilmStore({ runHs: async () => { throw new HsError('限流', { code: 'RATE_LIMITED' }) } })
  await assert.rejects(bad.get(PID), /限流/)
  assert.equal(bad.peek(PID), null)
})

// ---------- 接入：导出回退 ----------

function mount(fixtures, extra = {}) {
  const fakeHs = fileURLToPath(new URL('./fixtures/fake-hs.mjs', import.meta.url))
  const listeners = {}
  let handler
  const t = { on: (n, f) => { listeners[n] = f }, effect: (f) => f(), tools: { guard: () => {} } }
  const web = { get: () => ({ register: (r) => { handler = r.handler } }), effect: (f) => f() }
  const ctx = { inject: (deps, fn) => { if (deps[0] === 'tools') fn(t); if (deps[0] === 'webServer') fn(web) } }
  apply(ctx, { hsCommand: [process.execPath, fakeHs], hsEnv: { FAKE_HS: fixtures, ...extra }, confirmThreshold: 10, registerMcp: false })
  return { listeners, handler: () => handler }
}
async function call(handler, method, path, body, headers = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = { method, url: path, headers: { host: '127.0.0.1:18790', ...headers }, socket: { remoteAddress: '127.0.0.1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
  let out = ''
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(b) { out = b || '' }, on() {} }
  await handler(req, res)
  return { status: res.statusCode, headers: res.headers, body: out ? JSON.parse(out) : null }
}
const flowShow = (run) => ({ pid: Number(PID), name: '样例', state: 'READY', run_id: run, production_started: true, has_plan: false, pending_questions: null, session: { state: 'idle' }, open_views: [] })

async function session(name, film, run = 'run1') {
  const fixtures = join(dirs.state, `fake-hs-${name}.json`)
  const log = join(dirs.state, `fake-hs-${name}.log`)
  await writeFile(fixtures, JSON.stringify({ 'project show': flowShow(run), 'project show --timeline': film, export: { task_id: 't1' }, 'export status': { url: 'https://cdn.example/f.mp4', progress: 100 }, 'account bill': { bills: [] }, account: { balance: 100 } }))
  await writeFile(log, '')
  const m = mount(fixtures, { FAKE_HS_LOG: log })
  const sid = `sess-${name}`
  m.listeners['tools/result']({ name: 'mcp__hs__hs_read', arguments: { command: 'project show', pid: Number(PID) }, callId: 'c1', agent: { session: { id: sid } } }, { isError: false, value: { structuredContent: { pid: PID, state: 'READY' } } })
  const get = () => call(m.handler(), 'GET', `/__huasheng/session?sid=${sid}`)
  const exports = async () => (await readFile(log, 'utf8')).split('\n').filter((l) => l.startsWith('["export"')).length
  return { ...m, get, exports, fixtures }
}

test('接入：时间线在子集里就不自动导出，面板拿到本机地址的播放清单', async () => {
  const s = await session('film-ok', TRACKS)
  const r = await s.get()
  assert.equal(r.status, 200)
  assert.equal(r.body.phase, 'done')
  assert.deepEqual(r.body.film, { supported: true, reason: '', version: TRACKS.version })
  assert.equal(r.body.exported, null)
  await s.get()
  assert.equal(await s.exports(), 0, '不导出')
  const f = await call(s.handler(), 'GET', `/__huasheng/film?pid=${PID}&rev=${encodeURIComponent('run1|done|false')}`)
  assert.equal(f.status, 200)
  assert.equal(f.body.supported, true)
  assert.equal(f.body.audio.length, 7)
  assert.doesNotMatch(JSON.stringify(f.body), /X-Amz|cdn\.example/, '不带原地址和签名')
  // 音轨地址经白名单放行
  const k = new URL(f.body.audio[0].src, 'http://x').searchParams.get('k')
  assert.equal(k, cacheKey(TRACKS.timeline.timelines[1].nodes[1].src))
  assert.equal((await call(s.handler(), 'GET', `/__huasheng/media?pid=${PID}&k=${'0'.repeat(40)}`)).status, 403)
})

test('接入：时间线不在子集、读不到时自动导出一次；限流时先不决定', async () => {
  const bad = clone(TRACKS)
  bad.timeline.timelines[0].nodes[0].speed = 2
  const s1 = await session('film-unsupported', bad)
  const r1 = await s1.get()
  assert.equal(r1.body.film.supported, false)
  assert.match(r1.body.film.reason, /变速/)
  assert.equal(r1.body.exported.running, true)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(await s1.exports(), 1)
  const f = await call(s1.handler(), 'GET', `/__huasheng/film?pid=${PID}`)
  assert.deepEqual(f.body, { supported: false, reason: f.body.reason, version: TRACKS.version })

  const s2 = await session('film-missing', { error: { code: 'BAD_RESPONSE', message: 'Huasheng returned an unreadable Flow timeline.' } })
  const r2 = await s2.get()
  assert.equal(r2.body.film, null)
  assert.equal(r2.body.exported.running, true)

  const s3 = await session('film-limited', { error: { code: 'RATE_LIMITED', message: 'slow down' } })
  const r3 = await s3.get()
  assert.equal(r3.body.exported, null, '限流：这次不导出')
  await writeFile(s3.fixtures, JSON.stringify({ 'project show': flowShow('run1'), 'project show --timeline': TRACKS, export: { task_id: 't1' }, 'account bill': { bills: [] } }))
  await new Promise((r) => setTimeout(r, 2600)) // 等 project show 的读缓存过期
  const r4 = await s3.get()
  assert.equal(r4.body.film.supported, true, '下次读到了：在子集里，不导出')
  assert.equal(r4.body.exported, null)
  assert.equal(await s3.exports(), 0)
})
