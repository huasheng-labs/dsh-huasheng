// 插件市场对包的要求，和包名在几处要一致的地方。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const pkg = JSON.parse(read('package.json'))

test('package.json：带 scope 的包名、没有 dependencies、声明 engines.dsh', () => {
  assert.match(pkg.name, /^@[a-z0-9-]+\/[a-z0-9-]+$/)
  assert.equal(pkg.dependencies, undefined, '市场不收带 dependencies 的包；要用的东西打进包里，或让用户另装')
  assert.equal(typeof pkg.engines?.dsh, 'string')
  assert.match(pkg.engines.dsh, /^>=\S+ <\S+$/)
  assert.equal(pkg.publishConfig?.access, 'public', '带 scope 的包默认是私有的')
})

test('包名在 cordis.patch.yml、前端模块 id、插件页设置区里一致', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, new RegExp(`^\\s+name: "${pkg.name}"$`, 'm'), 'profile 里的行按包名加载')
  assert.match(patch, /^\s+- id: dsh-huasheng$/m, '行 id 不变：用户已有的按 id 覆盖的配置照常生效')
  const client = read('lib/client.js')
  assert.ok(client.includes(`  id: '${pkg.name}',`), 'dsh 按包名找前端模块')
  assert.ok(client.includes(`const PACKAGE_NAME = '${pkg.name}'`), '插件页按包名挂设置区')
})
