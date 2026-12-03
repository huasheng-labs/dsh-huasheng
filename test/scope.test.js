import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { useTempDirs } from './temp-env.js'
import { createScope, createToolMask, normalizeScope, readsServer, scopedToolName, stripServer, within, OUT_OF_SCOPE_REASON } from '../lib/scope.js'
import { createProvider } from '../lib/skills.js'

const dirs = await useTempDirs()
const { apply } = await import('../lib/index.js')

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hs-scope-')))
const A = join(root, 'a')
const B = join(root, 'b')
mkdirSync(join(A, 'sub'), { recursive: true })
mkdirSync(B, { recursive: true })
const WS = [{ id: 'w1', path: A, title: 'a', sessionIds: ['s-a'] }, { id: 'w2', path: B, title: 'b', sessionIds: ['s-b'] }]
let n = 0
const fresh = (ws = WS) => createScope(join(root, `scope-${n++}.json`), { workspaces: () => ws, warn: () => {} })
const agentIn = (id, cwd) => ({ session: { id, header: { cwd } }, ctx: {} })

test('设置：坏值回到所有工作区，只收绝对路径', () => {
  assert.deepEqual(normalizeScope(null), { mode: 'all', paths: [] })
  assert.deepEqual(normalizeScope({ mode: 'x', paths: ['/a', 'rel', 3, '/a'] }), { mode: 'all', paths: ['/a'] })
  assert.deepEqual(normalizeScope({ mode: 'some', paths: ['/b'] }), { mode: 'some', paths: ['/b'] })
})

test('目录判定：工作区本身和子目录算，名字前缀相同的兄弟目录不算', () => {
  assert.equal(within('/x/a', '/x/a'), true)
  assert.equal(within('/x/a/b', '/x/a'), true)
  assert.equal(within('/x/ab', '/x/a'), false)
  assert.equal(within('', '/x'), false)
})

test('默认所有工作区都生效；只选 a 时 a 和它的子目录生效、b 不生效', () => {
  const s = fresh()
  assert.equal(s.agentAllowed(agentIn('s-b', B)), true)
  s.set({ mode: 'some', paths: [A] })
  assert.equal(s.agentAllowed(agentIn('s-a', A)), true, '按工作区登记')
  assert.equal(s.agentAllowed(agentIn('s-b', B)), false)
  assert.equal(s.agentAllowed(agentIn('s-new', join(A, 'sub'))), true, '没登记时按会话目录')
  assert.equal(s.agentAllowed(agentIn('s-x', B)), false)
  assert.equal(s.agentAllowed(undefined), true, '全局视图照常')
  assert.equal(s.dirAllowed(join(A, 'sub')), true)
  assert.equal(s.dirAllowed(B), false)
  // 面板：活着的 agent 优先，其次工作区登记，都查不到算生效
  assert.equal(s.sidAllowed('s-b'), false)
  assert.equal(s.sidAllowed('s-a'), true)
  assert.equal(s.sidAllowed('s-live', () => ({ id: 's-live', header: { cwd: B } })), false)
  assert.equal(s.sidAllowed('unknown'), true)
  s.set({ mode: 'some', paths: [] })
  assert.equal(s.agentAllowed(agentIn('s-a', A)), false, '一个都不选：都不生效')
})

test('设置页数据：列出 dsh 的工作区，选过但已删掉的单独列出', () => {
  const s = fresh()
  s.set({ mode: 'some', paths: [A, join(root, 'gone')] })
  const v = s.view()
  assert.equal(v.mode, 'some')
  assert.deepEqual(v.workspaces.map((w) => w.title), ['a', 'b'])
  assert.deepEqual(v.missing, [join(root, 'gone')])
})

test('改设置会通知订阅者', () => {
  const s = fresh()
  const seen = []
  const off = s.onChange((x) => seen.push(x.mode))
  s.set({ mode: 'some', paths: [A] })
  off()
  s.set({ mode: 'all' })
  assert.deepEqual(seen, ['some'])
})

test('工具名：任何服务名下的 hs_*、旧版 huasheng_*、插件自己的工具', () => {
  assert.equal(scopedToolName('mcp__hs__hs_read'), true)
  assert.equal(scopedToolName('mcp__my-hs__hs_commit'), true)
  assert.equal(scopedToolName('mcp__hs__huasheng_create'), true)
  assert.equal(scopedToolName('huasheng_payment_settings', ['huasheng_payment_settings']), true)
  assert.equal(scopedToolName('bash'), false)
  assert.equal(scopedToolName('mcp__github__search'), false)
})

test('隐藏工具：不生效的 agent 加 restrict，工具变了重新加，设置放开后撤掉', async () => {
  const s = fresh()
  s.set({ mode: 'some', paths: [A] })
  let names = ['mcp__hs__hs_read']
  const calls = []
  const mk = (id, cwd) => {
    const a = agentIn(id, cwd)
    a.ctx = { tools: { restrict: (f) => { const rec = { id, deny: f.deny, live: true }; calls.push(rec); return () => { rec.live = false } } } }
    return a
  }
  const inA = mk('s-a', A)
  const inB = mk('s-b', B)
  const mask = createToolMask({ scope: s, names: () => names, agents: () => [inA, inB], warn: () => {} })
  mask.syncAll()
  assert.deepEqual(calls.map((c) => c.id), ['s-b'], '只隐藏 b 的')
  mask.syncAll()
  assert.equal(calls.length, 1, '没变不重复加')
  names = ['mcp__hs__hs_read', 'mcp__hs__hs_write']
  mask.later()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(calls.length, 2)
  assert.equal(calls[0].live, false, '旧的撤掉')
  assert.deepEqual(calls[1].deny, names)
  s.set({ mode: 'all' })
  mask.syncAll()
  assert.equal(calls[1].live, false, '改回所有工作区后不再隐藏')
  assert.deepEqual(mask.hidden(inB), [])
})

test('隐藏失败不抛，交给最终守卫', () => {
  const s = fresh()
  s.set({ mode: 'some', paths: [A] })
  const a = agentIn('s-b', B)
  a.ctx = { tools: { restrict: () => { throw new Error('unknown tool') } } }
  const mask = createToolMask({ scope: s, names: () => ['mcp__hs__hs_read'], agents: () => [a], warn: () => {} })
  assert.doesNotThrow(() => mask.syncAll())
})

test('创作 skill：不生效的目录不列出也不加载；没有 cwd 照常', async () => {
  const s = fresh()
  s.set({ mode: 'some', paths: [A] })
  const p = createProvider(undefined, () => {}, s)
  assert.ok((await p.list({ cwd: A })).length > 0)
  assert.deepEqual(await p.list({ cwd: B }), [])
  assert.ok((await p.list({})).length > 0)
  const [c] = await p.list({ cwd: A })
  assert.equal(await p.get(c, { cwd: B }), undefined)
  assert.ok((await p.get(c, { cwd: A })).content.length > 0)
})

test('接到 dsh 上：不生效的会话里系统提示为空、花生工具被最终守卫拒绝；生效的照常', async () => {
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(dirs.state, 'workspaces.json'), JSON.stringify({ mode: 'some', paths: [A] }))
  const listeners = {}
  let guard
  let prompt
  const t = { on: (k, f) => { listeners[k] = f }, effect: (f) => f(), tools: { guard: (f) => { guard = f }, register: () => () => {} } }
  const ctx = {
    get: (k) => (k === 'workspaceRegistry' ? { list: () => WS } : undefined),
    inject: (deps, fn) => { if (deps[0] === 'tools') fn(t); if (deps[0] === 'systemPrompt') fn({ systemPrompt: { section: (x) => { prompt = x.text } }, effect: (f) => f() }) },
  }
  apply(ctx, { registerMcp: false })
  assert.equal(prompt({ agent: agentIn('s-b', B) }), '')
  assert.match(prompt({ agent: agentIn('s-a', A) }), /花生/)
  assert.match(prompt(), /花生/, '没有 agent 时照常（测试和全局视图）')
  const exec = (sid, cwd) => ({ name: 'mcp__hs__hs_read', callId: 'c', arguments: { command: 'project ls' }, agent: agentIn(sid, cwd) })
  assert.equal(guard(exec('s-b', B)), OUT_OF_SCOPE_REASON)
  assert.equal(guard(exec('s-a', A)), undefined)
  assert.equal(guard({ ...exec('s-b', B), name: 'bash', arguments: { command: 'ls' } }), undefined, '别的工具不管')
  assert.equal(guard({ ...exec('s-b', B), name: 'read_mcp_resource', arguments: { server: 'hs', uri: 'hs://x' } }), OUT_OF_SCOPE_REASON, '读 hs 的 MCP 资源也拒')
  assert.equal(guard({ ...exec('s-a', A), name: 'read_mcp_resource', arguments: { server: 'hs', uri: 'hs://x' } }), undefined)
})

test('去掉 hs 服务自带的系统提示段和资源服务名单里的 hs', () => {
  const tail = 'Use list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: '
  const a = { sections: [{ name: 'x', text: 'keep' }, { name: 'mcp:hs', text: '### MCP server: hs' }, { name: 'mcp-resource-servers', text: `## MCP resource servers\n\n${tail}["github","hs"].` }], contexts: [], variables: {} }
  const out = stripServer(a, 'hs')
  assert.deepEqual(out.sections.map((x) => x.name), ['x', 'mcp-resource-servers'])
  assert.match(out.sections[1].text, /\["github"\]\.$/)
  const only = stripServer({ sections: [{ name: 'mcp-resource-servers', text: `${tail}["hs"].` }] }, 'hs')
  assert.deepEqual(only.sections, [], '只剩 hs 时整段去掉')
  const other = { sections: [{ name: 'mcp-resource-servers', text: `${tail}["github"].` }] }
  assert.deepEqual(stripServer(other, 'hs'), other)
  assert.equal(readsServer({ name: 'read_mcp_resource', arguments: { server: 'hs', uri: 'x' } }, 'hs'), true)
  assert.equal(readsServer({ name: 'read_mcp_resource', arguments: { server: 'github' } }, 'hs'), false)
  assert.equal(readsServer({ name: 'bash', arguments: { server: 'hs' } }, 'hs'), false)
})

test('生效工作区：别的进程保存的设置不用重启就读到', () => {
  const file = join(root, `scope-shared-${n++}.json`)
  const a = createScope(file, { workspaces: () => WS, warn: () => {} })
  const b = createScope(file, { workspaces: () => WS, warn: () => {} })
  assert.equal(b.get().mode, 'all')
  a.set({ mode: 'some', paths: [A] })
  assert.equal(b.get().mode, 'some')
  assert.equal(b.agentAllowed(agentIn('s-b', B)), false)
})

test('卸下插件时撤掉隐藏：撤的时候 dsh 同步发 tools/change、排上的同步不会把隐藏加回去', async () => {
  const s = fresh()
  s.set({ mode: 'some', paths: [A] })
  let mask
  const live = new Set()
  const a = agentIn('s-b', B)
  a.ctx = { tools: { restrict: () => { const rec = {}; live.add(rec); return () => { live.delete(rec); mask.later() } } } }
  mask = createToolMask({ scope: s, names: () => ['mcp__hs__hs_read'], agents: () => [a], warn: () => {} })
  mask.syncAll()
  assert.equal(live.size, 1)
  mask.disposeAll()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(live.size, 0, '卸下后没有残留的隐藏')
})
