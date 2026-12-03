// 标准版分镜预览的整片 BGM：跟播的时间换算、播放器里那个 <audio>
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 加载浏览器端：假的 React（createElement 只建树，effect 不跑），返回 views / internals 和一个把树摊成属性列表的渲染器 */
function loadClient() {
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  let exp
  const React = { createElement: (type, props, ...children) => ({ type, props: props || {}, children }), useEffect() {}, useRef: () => ({}), useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useCallback: (f) => f }
  const window = { __ModuleLoader__: { load: ({ factory }) => { exp = factory((m) => (m === 'react' ? React : {})) } } }
  const el = () => ({ classList: { contains: () => false, toggle() {} }, hasAttribute: () => false, appendChild() {}, dataset: {} })
  const document = { body: el(), documentElement: el(), head: el(), querySelector: () => null, createElement: el, addEventListener() {} }
  new Function('window', 'document', 'localStorage', 'MutationObserver', 'getComputedStyle', src)(window, document, undefined, undefined, () => ({ backgroundColor: '' }))
  const render = (n, out = []) => {
    if (n === null || n === undefined || n === false || typeof n !== 'object') return out
    if (Array.isArray(n)) { for (const x of n) render(x, out); return out }
    if (typeof n.type === 'function') return render(n.type({ ...n.props, children: n.children }), out)
    out.push({ type: n.type, props: n.props })
    for (const c of n.children) render(c, out)
    return out
  }
  return { views: exp.views, internals: exp.internals, render }
}

test('BGM 跟播：从起播点放，放到曲尾回到起播点接着放（和导出一样）；曲长不知道就不循环', () => {
  const { internals: { bgmAt } } = loadClient()
  assert.equal(bgmAt(0, 0, 204), 0)
  assert.equal(bgmAt(10, 0, 204), 10)
  assert.equal(bgmAt(210, 0, 204), 6, '超过曲长从头循环')
  assert.equal(bgmAt(5, 30, 100), 35, '从起播点起')
  assert.equal(bgmAt(75, 30, 100), 35, '循环单元是 [起播点, 曲长]，回到起播点不是曲首')
  assert.equal(bgmAt(500, 3, 0), 503, '曲长不知道')
  assert.equal(bgmAt(-1, 0, 204), 0)
})

test('分镜预览：有 BGM 时多一个隐藏的 <audio>，地址走本机代理；没有 BGM 不挂', () => {
  const { views: { ClipPlayer }, render } = loadClient()
  const clips = [{ no: 1, video: '/__huasheng/media?pid=1&k=a', cover: '', text: '一', duration: 2 }, { no: 2, video: '/__huasheng/media?pid=1&k=b', cover: '', text: '二', duration: 3 }]
  const bgm = { url: '/__huasheng/media?pid=1&k=c', volume: 0.18, start: 0, duration: 204 }
  const audios = (props) => render({ type: ClipPlayer, props, children: [] }).filter((n) => n.type === 'audio')
  const [a] = audios({ clips, pid: '1', bgm })
  assert.equal(a.props.src, bgm.url)
  assert.equal(a.props['aria-hidden'], true)
  assert.equal(typeof a.props.onError, 'function', '读不出来就安静地不放')
  assert.equal(audios({ clips, pid: '1' }).length, 0)
  assert.equal(audios({ clips, pid: '1', bgm: { ...bgm, url: '' } }).length, 0)
  // 画面卡住、拖动、接着放时都要通知 BGM
  const [v] = render({ type: ClipPlayer, props: { clips, pid: '1', bgm }, children: [] }).filter((n) => n.type === 'video' && n.props.onEnded)
  for (const k of ['onWaiting', 'onPlaying', 'onSeeked']) assert.equal(typeof v.props[k], 'function', k)
})
