import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { SKILLS_DIR, PROVIDER, parseSkill, listSkills, createProvider, registerSkills } from '../lib/skills.js'

const EXPECTED = ['huasheng-flow-chart', 'huasheng-script', 'huasheng-topic']
// 创作 skill 带 references；huasheng-flow-chart 是给 Flow 作者的，正文自成一体
const CREATION = ['huasheng-script', 'huasheng-topic']

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : [p]
  })
}

test('每个 skill 目录有合法 frontmatter：name 与目录名一致、有 description', () => {
  const dirs = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('_')).map((e) => e.name).sort()
  assert.deepEqual(dirs, EXPECTED)
  for (const d of dirs) {
    const { name, description, content } = parseSkill(readFileSync(join(SKILLS_DIR, d, 'SKILL.md'), 'utf8'))
    assert.equal(name, d)
    assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    assert.ok(description.length > 20 && description.length <= 500, `${d} description 长度 ${description.length}`)
    assert.ok(content.length > 200)
  }
})

test('SKILL.md 里引用的 references 都存在，且不越出自己的目录', () => {
  for (const d of CREATION) {
    const body = readFileSync(join(SKILLS_DIR, d, 'SKILL.md'), 'utf8')
    const refs = [...body.matchAll(/`(references\/[^`<>]+\.md)`/g)].map((m) => m[1])
    assert.ok(refs.length > 0, d)
    for (const r of refs) assert.ok(statSync(join(SKILLS_DIR, d, r)).isFile(), `${d}: ${r}`)
    assert.doesNotMatch(body, /\.\.\//, `${d} 不应引用目录外的文件`)
  }
})

test('两个 skill 各带的平台资料内容一致', () => {
  const a = join(SKILLS_DIR, 'huasheng-topic/references/platforms')
  const b = join(SKILLS_DIR, 'huasheng-script/references/platforms')
  const names = readdirSync(a).sort()
  assert.deepEqual(names, readdirSync(b).sort())
  assert.deepEqual(names, ['baijiahao.md', 'bilibili.md', 'douyin.md', 'shipinhao.md', 'xiaohongshu.md'])
  for (const n of names) assert.equal(readFileSync(join(a, n), 'utf8'), readFileSync(join(b, n), 'utf8'), n)
})

test('provider 能列出 skill 并读出正文', async () => {
  const p = createProvider()
  assert.equal(p.name, PROVIDER)
  const list = await p.list({})
  assert.deepEqual(list.map((c) => c.name), EXPECTED)
  for (const c of list) {
    assert.equal(c.source, 'bundled')
    assert.equal(c.provider, PROVIDER)
    assert.equal(c.rank, 600)
    assert.deepEqual(c.invocation, { modelInvocable: true, userInvocable: true })
    assert.equal(c.resourceBase.kind, 'directory')
    assert.ok(statSync(join(c.resourceBase.path, 'SKILL.md')).isFile())
    const def = await p.get(c, {})
    assert.equal(def.name, c.name)
    assert.equal(def.description, c.description)
    assert.ok(!('locator' in def) && !('rank' in def))
    assert.doesNotMatch(def.content, /^---/)
    if (CREATION.includes(c.name)) assert.match(def.content, /references\//)
  }
})

test('不合格的 skill 目录被跳过并记 warn，_ 开头和没有 SKILL.md 的目录不算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hs-skills-'))
  try {
    const mk = (d, text) => { mkdirSync(join(dir, d), { recursive: true }); if (text !== undefined) writeFileSync(join(dir, d, 'SKILL.md'), text) }
    mk('good-one', '---\nname: good-one\ndescription: "带引号的描述"\n---\n正文')
    mk('wrong-name', '---\nname: other\ndescription: x\n---\n正文')
    mk('no-desc', '---\nname: no-desc\n---\n正文')
    mk('_shared', '---\nname: _shared\ndescription: x\n---\n')
    mk('empty')
    const warns = []
    const list = listSkills(dir, (m) => warns.push(m))
    assert.deepEqual(list.map((c) => c.name), ['good-one'])
    assert.equal(list[0].description, '带引号的描述')
    assert.equal(warns.length, 2)
    const def = await createProvider(dir).get(list[0], {})
    assert.equal(def.content, '正文')
    rmSync(join(dir, 'good-one/SKILL.md'))
    assert.equal(await createProvider(dir).get(list[0], {}), undefined)
    assert.deepEqual(listSkills(join(dir, 'missing')), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('registerSkills 注册到 ctx.skills；注册抛错只记 warn', () => {
  const providers = []
  const ctx = { inject: (deps, fn) => { assert.deepEqual(deps, ['skills']); fn({ skills: { registerProvider: (f) => providers.push(f({})) } }) } }
  registerSkills(ctx)
  assert.equal(providers.length, 1)
  assert.equal(providers[0].name, PROVIDER)
  const orig = console.warn
  const warns = []
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    registerSkills({ inject: (_d, fn) => fn({ skills: { registerProvider: () => { throw new Error('boom') } } }) })
    registerSkills({ inject: () => { throw new Error('no inject') } })
  } finally { console.warn = orig }
  assert.equal(warns.length, 2)
})

test('skills/ 不引用插件代码', () => {
  for (const f of walk(SKILLS_DIR)) {
    const t = readFileSync(f, 'utf8')
    assert.doesNotMatch(t, /(^|[^\w])lib\/|dsh-huasheng|SYSTEM_PROMPT/, relative(SKILLS_DIR, f))
  }
})

test('skills/ 不含本机路径、内部地址、个人标识或凭据样式的内容', () => {
  const rules = {
    '本机用户目录': /\/(?:Users|home)\/[a-z0-9_.-]+|[a-z]:\\Users\\[a-z0-9_.-]+/i,
    '非公开环境主机名': /\b(?:pre|staging|internal|intranet)[-.][a-z0-9.-]+\.[a-z]{2,}\b|\b[a-z0-9.-]+\.(?:internal|local|corp)\b/i,
    '私网地址': /https?:\/\/(?:localhost\b|(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3})+\b)/i,
    '邮件地址': /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i,
    '长数字标识': /\b\d{12,}\b/,
    '凭据文件或赋值': /(?:^|[\/`\s])\.env\b|\b(?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*\S+/im,
    '私钥块': /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
  }
  for (const f of walk(SKILLS_DIR)) {
    const t = readFileSync(f, 'utf8')
    for (const [name, pattern] of Object.entries(rules)) {
      assert.equal(pattern.test(t), false, `${relative(SKILLS_DIR, f)} 含${name}`)
    }
  }
})

test('index.js 在 apply 里注册 skill，系统提示提到两个 skill', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.match(src, /registerSkills\(ctx\b/)
  for (const n of EXPECTED) assert.ok(src.includes(n), n)
})

test('运行时生成正文的 skill：有内容才列出，加载时取当前内容', async () => {
  let body = ''
  const p = createProvider(SKILLS_DIR, () => {}, null, [{ name: 'huasheng-flows', description: '工作流列表', content: () => body }])
  assert.ok(!(await p.list({})).some((c) => c.name === 'huasheng-flows'), '没内容不列出')
  body = '# 列表\n- 工作流：A'
  const c = (await p.list({})).find((x) => x.name === 'huasheng-flows')
  assert.ok(c)
  assert.equal(c.invocation.modelInvocable, true)
  body = '# 列表\n- 工作流：B'
  assert.match((await p.get(c, {})).content, /工作流：B/)
})

test('运行时 skill 的内容变了、生效工作区改了：让 dsh 重读 skill 列表', () => {
  let factory
  let change
  const ctx = { inject: (deps, fn) => fn({ skills: { registerProvider: (f) => { factory = f } } }) }
  registerSkills(ctx, SKILLS_DIR, null, [{ name: 'huasheng-flows', description: 'x', content: () => 'y', onChange: (fn) => { change = fn; return () => {} } }])
  let invalidated = 0
  factory({ invalidate: () => { invalidated += 1 }, signal: new AbortController().signal })
  change()
  assert.equal(invalidated, 1)
})
