// 把仓库根目录 skills/ 下的创作 skill 注册给 DSH（随插件提供，rank 最低，用户自己的同名 skill 优先）。
// skills/ 不知道插件存在：这里只扫描 skills/*/SKILL.md 并读正文，不往里加任何东西。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SKILLS_DIR = fileURLToPath(new URL('../skills/', import.meta.url))
export const PROVIDER = 'dsh-huasheng'
// 与 @deepseek-ai/dsh-skill 的 BUNDLED_SKILL_RANK 相同；插件不依赖那个包，这里写死
const BUNDLED_SKILL_RANK = 600
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 读 SKILL.md 的 frontmatter（只认单行 `key: value`）和正文 */
export function parseSkill(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!m) throw new Error('没有 frontmatter')
  const meta = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (!kv) continue
    let v = kv[2].trim()
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) v = v.slice(1, -1)
    meta[kv[1]] = v
  }
  return { name: meta.name || '', description: meta.description || '', content: raw.slice(m[0].length).trim() }
}

/** 扫描 dir 下的 skill 目录，返回 DSH 的候选项；不合格的跳过并记 warn */
export function listSkills(dir = SKILLS_DIR, warn = console.warn) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('_')) continue
    const directory = join(dir, e.name)
    const path = join(directory, 'SKILL.md')
    try {
      if (!statSync(path).isFile()) continue
    } catch { continue }
    try {
      const { name, description } = parseSkill(readFileSync(path, 'utf8'))
      if (name !== e.name || !SKILL_NAME.test(name)) throw new Error(`name「${name}」须与目录名一致且为 kebab-case`)
      if (!description) throw new Error('缺 description')
      out.push({
        name, description,
        invocation: { modelInvocable: true, userInvocable: true },
        provider: PROVIDER, source: 'bundled', rank: BUNDLED_SKILL_RANK,
        resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
        locator: path,
      })
    } catch (err) {
      warn(`[dsh-huasheng] 跳过 skill ${e.name}：${err?.message || err}`)
    }
  }
  return out
}

/**
 * 插件在运行时生成正文的 skill（比如工作流列表：内容来自技能市场，每小时更新）。
 * 每项 { name, description, content: () => string }；content 返回空串时这个 skill 不列出
 */
const DYNAMIC = 'dynamic:'
function dynamicCandidates(dynamic) {
  return (dynamic || []).filter((d) => SKILL_NAME.test(d.name) && d.description && String(d.content() || '').trim()).map((d) => ({
    name: d.name, description: d.description,
    invocation: { modelInvocable: true, userInvocable: false },
    provider: PROVIDER, source: 'bundled', rank: BUNDLED_SKILL_RANK,
    locator: `${DYNAMIC}${d.name}`,
  }))
}

/** scope：生效的工作区（见 scope.js）；不生效的目录不列出花生 skill。没有 cwd（全局视图）照常列出 */
export function createProvider(dir = SKILLS_DIR, warn = console.warn, scope = null, dynamic = []) {
  const allowed = (options) => !scope || !options || !options.cwd || scope.dirAllowed(options.cwd)
  return {
    name: PROVIDER,
    list: (options) => Promise.resolve(allowed(options) ? [...listSkills(dir, warn), ...dynamicCandidates(dynamic)] : []),
    async get(candidate, options = {}) {
      if (!allowed(options)) return undefined
      const { rank: _rank, locator, ...summary } = candidate
      if (String(locator).startsWith(DYNAMIC)) {
        const d = (dynamic || []).find((x) => `${DYNAMIC}${x.name}` === locator)
        const content = d ? String(d.content() || '').trim() : ''
        return content ? { ...summary, content } : undefined
      }
      let raw
      try { raw = await readFile(locator, { encoding: 'utf8', signal: options.signal }) } catch { return undefined }
      const { content } = parseSkill(raw)
      return { ...summary, content }
    },
  }
}

/** 注册失败只记 warn，不影响插件其他功能；生效工作区一改就让 dsh 重读 skill 列表 */
export function registerSkills(ctx, dir = SKILLS_DIR, scope = null, dynamic = []) {
  try {
    ctx.inject(['skills'], (c) => {
      try {
        c.skills.registerProvider((control) => {
          if (control && typeof control.invalidate === 'function') {
            // 生效工作区改了、运行时 skill 的内容变了（工作流列表读到了）：让 dsh 重读 skill 列表（它会缓存）
            const offs = []
            if (scope) offs.push(scope.onChange(() => control.invalidate()))
            for (const d of dynamic || []) if (typeof d.onChange === 'function') offs.push(d.onChange(() => control.invalidate()))
            if (control.signal) control.signal.addEventListener('abort', () => { for (const off of offs) { try { off && off() } catch {} } }, { once: true })
          }
          return createProvider(dir, console.warn, scope, dynamic)
        })
      } catch (e) { console.warn('[dsh-huasheng] 注册创作 skill 失败', e?.message || e) }
    })
  } catch (e) { console.warn('[dsh-huasheng] 注册创作 skill 失败', e?.message || e) }
}
