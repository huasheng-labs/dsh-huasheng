import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { clipsView, parseSrt, subtitleView } from '../lib/hs.js'

function loadClient() {
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  let exp
  const React = { createElement: (type, props, ...children) => ({ type, props: props || {}, children }), useEffect() {}, useRef: () => ({}), useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useCallback: (f) => f }
  const window = { __ModuleLoader__: { load: ({ factory }) => { exp = factory((m) => (m === 'react' ? React : {})) } } }
  const el = () => ({ classList: { contains: () => false, toggle() {} }, hasAttribute: () => false, appendChild() {}, dataset: {} })
  const document = { body: el(), documentElement: el(), head: el(), querySelector: () => null, createElement: el, addEventListener() {} }
  new Function('window', 'document', 'localStorage', 'MutationObserver', 'getComputedStyle', src)(window, document, undefined, undefined, () => ({ backgroundColor: '' }))
  return exp.views
}

const SRT = '1\n00:00:00,000 --> 00:00:01,500\n第一行\n\n2\n00:00:01,500 --> 00:00:03,020\n第二行\n\n坏的一条\n\n3\n00:00:04,000 --> 00:00:03,000\n倒着的'

test('srt 解析：每句的字幕按秒给出，解析不了的跳过', () => {
  assert.deepEqual(parseSrt(SRT), [{ start: 0, end: 1.5, text: '第一行' }, { start: 1.5, end: 3.02, text: '第二行' }])
  assert.deepEqual(parseSrt(''), [])
  assert.deepEqual(clipsView({ clips: [{ idx: 1, preview_url: 'https://cdn.example/1.mp4', srt: SRT }] })[0].cues.length, 2)
  assert.deepEqual(clipsView({ clips: [{ idx: 1 }] })[0].cues, [], '没有 srt')
})

test('字幕开关和样式：照 hs 给的；旧版 hs 没有这个字段按白字黑边、开着', () => {
  assert.deepEqual(subtitleView({ subtitle: { on: false, size: 54, color: '#FFE600', outline_color: '#112233', outline_thick: 40 } }),
    { on: false, size: 54, color: '#FFE600', outline: '#112233' })
  assert.deepEqual(subtitleView({ clips: [] }), { on: true, size: 42, color: '#FFFFFF', outline: '#000000' })
  assert.equal(subtitleView({ subtitle: { color: 'red;background:url(x)' } }).color, '#FFFFFF', '颜色只认 #RRGGBB')
})

test('叠字层：只显示当前秒那一条；关了字幕、没有字幕、两条之间都不显示', () => {
  const { SubtitleLayer } = loadClient()
  const cues = parseSrt(SRT)
  const style = subtitleView({})
  const text = (n) => (n ? n.children[0].children.join('') : '')
  assert.equal(text(SubtitleLayer({ cues, at: 0.2, style })), '第一行')
  assert.equal(text(SubtitleLayer({ cues, at: 1.5, style })), '第二行', '交界处换下一条')
  assert.equal(SubtitleLayer({ cues, at: 3.5, style }), null)
  assert.equal(SubtitleLayer({ cues, at: 0.2, style: { ...style, on: false } }), null)
  assert.equal(SubtitleLayer({ cues: [], at: 0.2, style }), null)
  const s = SubtitleLayer({ cues, at: 0.2, style: { ...style, color: '#FFE600' } }).children[0].props.style
  assert.equal(s['--c'], '#FFE600')
  // 42 号字：导出 Fontsize 24（288 高画布）→ 约 5.8% 画面高；底边距约 3.6%
  assert.ok(Math.abs(parseFloat(s['--fs']) - 5.83) < 0.05, s['--fs'])
  assert.ok(Math.abs(parseFloat(s['--b']) - 3.64) < 0.05, s['--b'])
})
