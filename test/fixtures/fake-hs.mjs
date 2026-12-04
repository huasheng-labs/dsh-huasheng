#!/usr/bin/env node
// 假的 hs：按「前两个参数」（带 --estimate / --timeline 时先找「前两个参数 --estimate」「前两个参数 --timeline」）从 FAKE_HS 指向的 JSON 文件里取输出；值为 { error: {...} } 时按 hs 的方式报错退出。
// 值为 { $delayMs, $value } 时先等 $delayMs 毫秒再输出 $value（模拟读得慢）
import { readFileSync, appendFileSync } from 'node:fs'
const args = process.argv.slice(2).filter((a) => a !== '--json')
const table = JSON.parse(readFileSync(process.env.FAKE_HS, 'utf8'))
if (process.env.FAKE_HS_LOG) appendFileSync(process.env.FAKE_HS_LOG, `${JSON.stringify(args)}\n`)
const est = (args.includes('--estimate') ? table[`${args[0]} ${args[1]} --estimate`] : undefined) ?? (args.includes('--timeline') ? table[`${args[0]} ${args[1]} --timeline`] : undefined)
let v = est ?? table[`${args[0]} ${args[1]}`] ?? table[args[0]]
if (v && typeof v.$delayMs === 'number') {
  await new Promise((r) => setTimeout(r, v.$delayMs))
  v = v.$value
}
if (v === undefined || (v && v.error)) {
  process.stderr.write(JSON.stringify(v || { error: { code: 'NOT_FOUND', message: 'no fixture' } }))
  process.exit(1)
}
process.stdout.write(JSON.stringify(v))
