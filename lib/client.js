// dsh-huasheng 浏览器端：右侧「花生」面板（完整规划书、确认付费、进度、成片预览、与花生的对话），
// 输入框上方一行状态条，消息流里 hs 工具（mcp__hs__hs_*）的调用只留一行摘要。
// 数据都来自插件服务端的 /__huasheng/* 路由，服务端再调 hs。
// 手写 CJS + window.__ModuleLoader__ 协议，React 由宿主注入。
window.__ModuleLoader__.load({
  id: 'dsh-huasheng',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState, useCallback } = React

    // 与服务端 SERVER_NAME 一致：dsh-mcp-client 把 MCP 工具命名为 mcp__<serverName>__<原名>
    const MCP_PREFIX = 'mcp__hs__'
    // hs 的 MCP 入口：消息流里都换成一行中文摘要，不露出英文工具名。说法按 command 取
    const ENTRIES = ['hs_read', 'hs_write', 'hs_commit', 'hs_help', 'hs_job', 'hs_login', 'hs_version']
    const COMMAND_LABEL = {
      'project create': '委托花生新建视频', 'project show': '查花生项目', 'project ls': '查花生项目列表', wait: '等花生',
      'plan show': '读规划书', 'plan confirm': '确认规划书', 'chat send': '给花生提修改', 'chat answer': '回答花生', 'chat history': '读花生对话',
      'chat retry': '让花生重试', 'task ls': '查花生任务', 'task wait': '等花生任务', 'task stop': '中止花生任务',
      'clip ls': '读分镜', 'clip show': '读句子', 'clip edit': '改口播', 'clip add': '加句子', 'clip rm': '删句子', 'clip split': '拆句子',
      'clip merge': '合并句子', 'clip retry': '重做这句', 'clip dub': '重新配音', 'clip candidates': '找候选素材', 'clip pick': '换素材', 'clip srt': '读字幕',
      mg: '读动画', 'mg ls': '读动画', 'mg add': '加动画', 'mg edit': '改动画', 'mg hide': '隐藏动画', 'mg show': '显示动画', 'mg rm': '删除动画',
      style: '视频设置', 'history ls': '查历史版本', 'history show': '看历史版本', 'history goto': '切换版本', 'history undo': '撤销', 'history redo': '重做',
      'video models': '查 AI 视频选项', 'video generate': 'AI 生成视频', export: '导出成片', publish: '投稿', fast: '查优先处理', 'fast on': '开启优先处理', 'fast off': '关闭优先处理',
      account: '查花生账户', 'account bill': '查花生账单', material: '查素材库', 'material ls': '查素材库', 'material add': '导入素材', 'material rm': '删除素材',
      pref: '查偏好', 'pref ls': '查偏好', 'pref show': '读偏好', 'pref add': '保存偏好', 'pref edit': '改偏好', 'pref rm': '删除偏好',
      voice: '查音色', 'voice ls': '查音色', 'project rm': '删除项目',
    }
    const ENTRY_LABEL = { hs_help: '查 hs 用法', hs_job: '等花生处理', hs_login: '登录花生', hs_version: '查 hs 版本' }
    /** 一次 hs 调用的中文说法：按 command；报价（--estimate）单独说 */
    function labelOf(raw, args) {
      if (ENTRY_LABEL[raw]) return ENTRY_LABEL[raw]
      const command = args && typeof args.command === 'string' ? args.command.trim().replace(/\s+/g, ' ') : ''
      const argv = args && Array.isArray(args.argv) ? args.argv.map(String) : []
      if (argv.includes('--estimate')) return command === 'plan confirm' ? '读规划书报价' : `${COMMAND_LABEL[command] || '花生操作'}（报价）`
      if (command === 'style' && argv.filter((x) => !x.startsWith('-')).length >= 2) return '改视频设置'
      return COMMAND_LABEL[command] || '花生操作'
    }
    const ROUTE = '/__huasheng'
    // 桌面版的页面在 dsh-app:// 下，媒体请求经 Electron 的 protocol.handle 转发，<video> / <audio> 在那里拖不动进度条
    // （electron/electron#38749）。桌面版里把本机媒体整段读成 Blob 再播：没读完前先用原地址播，读完后切过去
    const DESKTOP = typeof location !== 'undefined' && location.protocol === 'dsh-app:'
    const blobs = new Map() // 本机媒体地址 → { url?: blob 地址, p: Promise }
    const blobSubs = new Set()
    const BLOB_MAX = 60
    // 整段读进内存的总量上限：工作流的一段画面就有几十 MB，按个数限不住内存
    const BLOB_BYTES = 600 * 1024 * 1024
    const blobBytes = () => { let n = 0; for (const v of blobs.values()) n += v.size || 0; return n }
    /** 正在被某个 <video> / <audio> 用着的 Blob 地址不能收回：收回了那个元素立刻黑屏、没声 */
    const blobInUse = (url) => Boolean(url) && [...document.querySelectorAll('video,audio')].some((m) => m.getAttribute('src') === url)
    function seekable(src) {
      if (!DESKTOP || !src || !String(src).startsWith(ROUTE)) return src
      const hit = blobs.get(src)
      // 用到的挪到最后：收回时从最久没用的开始
      if (hit) { blobs.delete(src); blobs.set(src, hit); return hit.url || src }
      const entry = { url: '', p: null }
      entry.p = fetch(src).then((r) => (r.ok ? r.blob() : null)).then((b) => {
        if (!b || blobs.get(src) !== entry) return
        entry.url = URL.createObjectURL(b)
        entry.size = b.size
        trimBlobs(src)
        for (const f of blobSubs) f()
      }).catch(() => { if (blobs.get(src) === entry) blobs.delete(src) })
      blobs.set(src, entry)
      trimBlobs(src)
      return src
    }
    /** 超过个数或总量上限时从最早的开始收，跳过刚要的这个和正在用的 */
    function trimBlobs(keep) {
      if (blobs.size <= BLOB_MAX && blobBytes() <= BLOB_BYTES) return
      for (const [old, v] of [...blobs]) {
        if (blobs.size <= BLOB_MAX && blobBytes() <= BLOB_BYTES) break
        if (old === keep || blobInUse(v.url)) continue
        blobs.delete(old)
        if (v.url) URL.revokeObjectURL(v.url)
      }
    }
    /**
     * 进度条可以拖：按下就跳，拖动时跟着跳（最多 8 次/秒），松手再跳一次到最终位置。
     * go(clientX, bar) 由各播放器自己算跳到哪；按住时用 pointer capture，拖出进度条也跟着走
     */
    /** 每次渲染都换成最新的 go（拖动中重渲染，节流状态不丢，也不会用到旧的播放位置） */
    function useDragSeek(go) {
      const goRef = useRef(go)
      goRef.current = go
      const ref = useRef(null)
      if (!ref.current) ref.current = dragSeek((x, bar) => goRef.current(x, bar))
      return ref.current
    }
    function dragSeek(go) {
      let last = 0, timer = null, pending = null
      const fire = () => { timer = null; if (pending) { const p = pending; pending = null; last = performance.now(); go(p.x, p.bar) } }
      const later = (x, bar) => {
        pending = { x, bar }
        const wait = 125 - (performance.now() - last)
        if (wait <= 0) fire(); else if (!timer) timer = setTimeout(fire, wait)
      }
      return {
        onPointerDown: (ev) => {
          if (ev.button !== undefined && ev.button !== 0) return
          const bar = ev.currentTarget
          try { bar.setPointerCapture(ev.pointerId) } catch {}
          bar.dataset.hsDrag = '1'
          ev.preventDefault()
          last = performance.now(); go(ev.clientX, bar)
        },
        onPointerMove: (ev) => { const bar = ev.currentTarget; if (bar.dataset.hsDrag === '1') later(ev.clientX, bar) },
        onPointerUp: (ev) => {
          const bar = ev.currentTarget
          if (bar.dataset.hsDrag !== '1') return
          delete bar.dataset.hsDrag
          if (timer) { clearTimeout(timer); timer = null }
          pending = null
          go(ev.clientX, bar)
        },
        onPointerCancel: (ev) => { delete ev.currentTarget.dataset.hsDrag; if (timer) { clearTimeout(timer); timer = null } pending = null },
      }
    }
    /** 有媒体读成 Blob 时让组件重渲染（换成能拖的地址） */
    function useSeekable() {
      const [, set] = useState(0)
      useEffect(() => { if (!DESKTOP) return undefined; const f = () => set((n) => n + 1); blobSubs.add(f); return () => { blobSubs.delete(f) } }, [])
    }
    /**
     * 已经按原地址放上去的视频，Blob 读好后换过去（保住位置和播放状态）。只换 seekable 管的那种：
     * 没换的话桌面版里这段一直拖不动，跳到中间只能停在第 0 秒（很多段开头是黑场，看上去就是黑屏）
     */
    function swapIfReady(el, src, at) {
      if (!DESKTOP || !el || !src || !el.dataset.src) return false
      const use = seekable(src)
      if (el.dataset.src === use || !use.startsWith('blob:')) return false
      el.dataset.src = use
      keepPlace(el, use, at)
      return true
    }
    /**
     * 正在放的那一段不在中途换 Blob：换地址会让画面重新加载、黑一下。原地址顺着往下放没问题，只是拖不动；
     * 等它停下、不在显示、或者要跳到别处（at）时再换
     */
    function swapWhenIdle(el, src, busy, at) {
      if (busy && at === undefined) return false
      return swapIfReady(el, src, at)
    }
    /** 换地址时保住播放位置和播放状态（桌面版读完 Blob 后切过去用） */
    function keepPlace(v, src, at) {
      if (!v || v.getAttribute('src') === src) return
      const t = at !== undefined ? at : v.currentTime || 0, playing = !v.paused
      v.src = src
      if (t > 0) v.addEventListener('loadedmetadata', () => { try { v.currentTime = t } catch {} if (playing) v.play().catch(() => {}) }, { once: true })
    }
    /**
     * 整片 BGM 在预览总时间线 now 秒时该放到曲子的第几秒。和导出一样：整片从 0 秒铺到结尾，从 start 秒起播，
     * 放到曲尾就回到 start 秒接着放（循环单元是 [start, 曲长]）。曲长不知道时不循环
     */
    function bgmAt(now, start, len) {
      const s = Math.max(0, Number(start) || 0)
      const n = Math.max(0, Number(now) || 0)
      const unit = (Number(len) || 0) - s
      return unit > 0.05 ? s + (n % unit) : s + n
    }
    const TAB_KIND = 'huasheng'
    const TAB_ID = 'dsh-huasheng'
    const HOME_ID = 'dsh-huasheng-home'
    // 只用 dsh 实际提供的主题 token（不存在的 token 会静默回退成默认色）
    const T = (name, fb) => `var(--dsw-alias-${name}, ${fb})`
    // 插件自己的一组颜色（--hs-*）。DSH 浅色主题里 border-l1 只有 4% 黑、bg-layer-1/2 都是纯白、
    // 卡片边框和底色几乎看不出来；所以边框和卡片底用自己的值（强调色仍跟 DSH 的 brand-primary，浅色下是近黑），
    // 按 DSH 当前主题（看 bg-base 的明暗）切换浅色 / 深色两套。文字色仍跟主题走。
    const LINE = 'var(--hs-line)'
    const LINE2 = 'var(--hs-line-strong)'
    const CARD = 'var(--hs-card)'
    const CARD2 = 'var(--hs-card-2)'
    const MUTED = T('label-secondary', 'gray')
    const BRAND = T('brand-primary', '#4d6bfe')

    const css = [
      // 浅色默认；深色由 applyScheme() 给 <html> 加 hs-dark 切换
      ':root,html.hs-light{--hs-line:rgba(15,17,21,.12);--hs-line-strong:rgba(15,17,21,.2);--hs-card:#f7f8fa;--hs-card-2:#eef0f3}',
      'html.hs-dark{--hs-line:rgba(255,255,255,.12);--hs-line-strong:rgba(255,255,255,.2);--hs-card:rgba(255,255,255,.04);--hs-card-2:rgba(255,255,255,.08)}',
      `.hs-badge{font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;border:1px solid ${LINE2};color:${MUTED};white-space:nowrap;flex:none}`,
      `.hs-badge.ok{color:${T('state-success-primary', '#2a9d55')};border-color:currentColor}`,
      `.hs-badge.warn{color:${T('state-warn-primary', '#d48806')};border-color:currentColor}`,
      `.hs-badge.err{color:${T('state-error-primary', '#d4380d')};border-color:currentColor}`,
      `.hs-muted{color:${MUTED};font-size:12px}`,
      `.hs-err{color:${T('state-error-primary', '#d4380d')}}`,
      `.hs-btn{appearance:none;border:0;border-radius:8px;padding:7px 16px;font:inherit;font-weight:600;cursor:pointer;background:${BRAND};color:${T('bg-base', '#fff')}}`,
      '.hs-btn[disabled]{opacity:.5;cursor:default}',
      `.hs-ghost{appearance:none;border:1px solid ${LINE};border-radius:6px;background:transparent;font:inherit;font-size:12px;line-height:18px;cursor:pointer;color:${T('label-primary', 'inherit')};padding:1px 8px;white-space:nowrap;flex:none}`,
      `a.hs-ghost{text-decoration:none;display:inline-block}`,
      `.hs-ghost.bare{border:0;color:${MUTED};padding:1px 4px}`,
      `.hs-link{color:${BRAND};text-decoration:none;white-space:nowrap}`,
      '.hs-link:hover{text-decoration:underline}',
      `.hs-bar{height:4px;border-radius:2px;background:${CARD2};overflow:hidden}`,
      `.hs-bar>i{display:block;height:100%;background:${BRAND};transition:width .4s}`,
      '.hs-ellipsis{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // 消息流里的一行摘要：和 dsh 自带的工具行一样，13px 灰字一行，没有边框和按钮
      `.hs-tool{display:flex;align-items:center;gap:6px;min-height:24px;font-size:13px;line-height:20px;color:${MUTED};max-width:720px}`,
      '.hs-tool .hs-ellipsis{flex:1}',
      `.hs-tool b{font-weight:500;color:${MUTED}}`,
      '.hs-tool .hs-err{color:var(--ds-color-text-danger,#d03a3a)}',
      `.hs-tool a,.hs-tool button.hs-link{appearance:none;border:0;background:none;padding:0;font:inherit;color:${BRAND};cursor:pointer;flex:none}`,
      `.hs-line{display:flex;align-items:center;gap:8px;margin:4px 0;padding:6px 10px;border:1px solid ${LINE};border-radius:10px;font-size:13px;line-height:20px;max-width:720px;color:${T('label-primary', 'inherit')}}`,
      '.hs-line .hs-ellipsis{flex:1}',
      // 输入框上方状态条
      // 输入框上方的位置盖在对话上：不透明底色，上沿用同色阴影淡出，滚动时下面的字不会透出来
      `.hs-dock{width:100%;max-width:760px;margin:0 auto 8px;box-sizing:border-box;position:relative;background:${T('bg-base', 'Canvas')};box-shadow:0 -14px 14px -6px ${T('bg-base', 'Canvas')}}`,
      // 右侧面板
      `.hs-panel{height:100%;display:flex;flex-direction:column;min-height:0;color:${T('label-primary', 'inherit')};font-size:13px;line-height:20px;background:${T('bg-base', 'transparent')}}`,
      `.hs-ph{display:flex;align-items:center;gap:8px;padding:10px 14px;box-sizing:border-box;border-bottom:1px solid ${LINE};flex:none}`,
      '.hs-ph .hs-name{font-weight:600;font-size:14px;flex:1}',
      '.hs-pick{min-width:0;font:inherit;font-weight:600;font-size:14px;background:transparent;color:inherit;border:0;padding:0;cursor:pointer;text-overflow:ellipsis}',
      `.hs-spend{flex:none;padding:6px 14px;font-size:12px;line-height:18px;border-bottom:1px solid ${LINE}}`,
      '.hs-btn.hs-btn-sm{padding:2px 10px;font-size:12px;border-radius:6px}',
      `.hs-over{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:#b45309}`,
      '.hs-pb{flex:1;min-height:0;overflow:auto;padding:12px 14px 20px;display:flex;flex-direction:column;gap:14px}',
      `.hs-pf{flex:none;border-top:1px solid ${LINE};padding:10px 14px;display:flex;flex-direction:column;gap:6px;background:${CARD}}`,
      '.hs-pf .hs-btn{width:100%;padding:9px 16px;font-size:14px}',
      '.hs-sec{display:flex;flex-direction:column;gap:8px}',
      '.hs-sec>h4{margin:0;font-size:13px;font-weight:600}',
      `.hs-jump{appearance:none;border:0;background:transparent;padding:0;font:inherit;font-size:12px;cursor:pointer;color:${BRAND};text-align:left;align-self:flex-start}`,
      '.hs-jump:hover{text-decoration:underline}',
      '@keyframes hsFlash{0%,60%{box-shadow:0 0 0 2px ' + BRAND + '}100%{box-shadow:0 0 0 2px transparent}}',
      '.hs-flash{animation:hsFlash 2.2s ease-out;border-radius:8px}',
      `details[data-hs-note]:not([data-hs-note=""])>summary::after{content:"　" attr(data-hs-note);font-weight:400;font-size:12px;color:${T('label-secondary', 'gray')}}`,
      // 成片预览固定在面板顶部，往下滚看规划书/对话时视频不跑；限高，避免把下面挤没
      `.hs-stick{position:sticky;top:-12px;z-index:2;margin:-12px -14px 0;padding:12px 14px 10px;background:${T('bg-base', 'Canvas')};border-bottom:1px solid ${LINE};box-shadow:0 6px 8px -8px rgba(0,0,0,.35)}`,
      '.hs-stick .hs-video{max-height:var(--hs-vh,38vh);width:auto;max-width:100%;margin:0 auto}',
      '.hs-stick .hs-video.v{max-height:var(--hs-vh,38vh)}',
      // 固定区里的缩略图只占一行，横向滚动，不把固定区撑高
      '.hs-stick .hs-thumbs{display:flex;flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden;gap:6px;padding-bottom:4px}',
      '.hs-stick .hs-thumb{flex:0 0 96px}',
      '.hs-tw{position:relative}',
      `.hs-tnav{position:absolute;top:0;bottom:4px;width:28px;border:0;padding:0;cursor:pointer;font-size:20px;line-height:1;color:${T('label-primary', '#fff')};z-index:2;display:flex;align-items:center;justify-content:center}`,
      `.hs-tnav.l{left:0;border-radius:6px 0 0 6px;background:linear-gradient(90deg,${T('bg-base', 'rgba(0,0,0,.85)')} 40%,transparent)}`,
      `.hs-tnav.r{right:0;border-radius:0 6px 6px 0;background:linear-gradient(270deg,${T('bg-base', 'rgba(0,0,0,.85)')} 40%,transparent)}`,
      `.hs-tnav:hover{color:${BRAND}}`,
      // 双缓冲播放器：容器定高，两个 video 叠放，只显示当前那个
      '.hs-vbox{position:relative;width:100%;aspect-ratio:16/9;max-height:var(--hs-vh,38vh);margin:0 auto;border-radius:8px;overflow:hidden;background:#000}',
      '.hs-vbox.v{aspect-ratio:9/16;width:auto;height:var(--hs-vh,38vh);max-height:none}',
      '.hs-vb{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;opacity:0;pointer-events:none}',
      '.hs-vb.on{opacity:1;pointer-events:auto;z-index:1}',
      '.hs-loading{position:absolute;inset:0;z-index:4;display:flex;align-items:center;justify-content:center;gap:8px;color:#fff;font-size:13px;background:rgba(0,0,0,.35);pointer-events:none}',
      '.hs-spin{width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;animation:hs-spin .8s linear infinite}',
      '@keyframes hs-spin{to{transform:rotate(360deg)}}',
      // MG 层：叠加动画是透明 webm，盖在素材上；全屏动画替换素材画面。不挡播放器控件（底部留出）
      '.hs-mg{position:absolute;left:0;top:0;width:100%;height:100%;object-fit:contain;z-index:2;pointer-events:none;background:#000;visibility:hidden}',
      '.hs-mg.on{visibility:visible}',
      // 字幕层：铺满画面，按画面高度缩放（导出按 288 高的 ASS 坐标缩放到视频高，这里用 cqh 同口径）
      '.hs-sub{position:absolute;inset:0;container-type:size;pointer-events:none;z-index:3;overflow:hidden}',
      // 描边用 text-stroke（paint-order 让描边画在字的下面，宽度取 2 倍才露出 --o 那么宽）；8 个方向的 text-shadow 在斜边上会有锯齿
      '.hs-sub>span{position:absolute;left:3%;right:3%;bottom:var(--b);text-align:center;white-space:pre;font-weight:700;line-height:1.2;font-size:var(--fs);color:var(--c);font-family:"Source Han Sans CN","PingFang SC","Microsoft YaHei",sans-serif;-webkit-text-stroke:calc(2*var(--o)) var(--oc);paint-order:stroke fill;stroke-linejoin:round}',
      '.hs-vbox{cursor:pointer}',
      '.hs-play{position:absolute;left:50%;top:50%;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;font-size:22px;line-height:56px;text-align:center;z-index:4;pointer-events:none}',
      '.hs-ctl{display:flex;align-items:center;gap:6px;min-width:0}',
      `.hs-icon{appearance:none;border:1px solid ${LINE};background:transparent;color:inherit;border-radius:6px;width:28px;height:24px;padding:0;font-size:12px;line-height:22px;cursor:pointer;flex:none}`,
      '.hs-tools{display:flex;align-items:center;gap:6px;flex:none}',
      `.hs-chip{font-size:11px;line-height:18px;padding:1px 8px;border-radius:999px;border:1px solid ${LINE};color:${T('label-secondary', 'gray')};max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
      '.hs-cap{font-size:12px;line-height:18px}',
      `a.hs-go{text-decoration:none;color:${BRAND};border:1px solid ${BRAND};border-radius:6px;padding:1px 8px;white-space:nowrap}`,
      'a.hs-go:hover{background:' + BRAND + ';color:#fff}',
      '@keyframes hsPulse{0%,100%{opacity:.35}50%{opacity:1}}',
      '.hs-dot{flex:none;width:7px;height:7px;border-radius:50%;background:' + BRAND + ';animation:hsPulse 1.4s ease-in-out infinite}',
      // 面板顶上的状态块：在做是会动的点；轮到你了是不动的提醒色点和同色左边线；做好了 / 出错各用状态色
      `.hs-ws{flex:none;display:flex;flex-direction:column;gap:4px;padding:8px 14px;border-bottom:1px solid ${LINE};border-left:3px solid ${BRAND};background:${CARD}}`,
      '.hs-ws-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.hs-ws-say{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      `.hs-ws.wait{border-left-color:${T('state-warn-primary', '#d48806')}}`,
      `.hs-ws.ok{border-left-color:${T('state-success-primary', '#2a9d55')}}`,
      `.hs-ws.err{border-left-color:${T('state-error-primary', '#d4380d')}}`,
      `.hs-dot.wait{animation:none;background:${T('state-warn-primary', '#d48806')}}`,
      `.hs-dot.ok{animation:none;background:${T('state-success-primary', '#2a9d55')}}`,
      `.hs-dot.err{animation:none;background:${T('state-error-primary', '#d4380d')}}`,
      '@media (prefers-reduced-motion:reduce){.hs-dot{animation:none}}',
      `.hs-act{display:flex;flex-direction:column;gap:2px;align-self:flex-end;max-width:85%;padding:6px 10px;border-radius:8px;border:1px dashed ${LINE};font-size:12px}`,
      '.hs-stick.hs-sec{gap:6px}',
      `.hs-tl{display:flex;gap:2px;height:6px;cursor:pointer;border-radius:3px;overflow:hidden}`,
      `.hs-tl>i{position:relative;display:block;flex-basis:0;background:${CARD2}}`,
      '.hs-tl,.hs-fbar{touch-action:none;user-select:none;cursor:pointer}',
      '.hs-tl>i.done{background:' + BRAND + ';opacity:.55}',
      '.hs-tl>i>b{position:absolute;left:0;top:0;bottom:0;background:' + BRAND + '}',
      // 预览区底边拖拽条：上下拖改视频高度，双击恢复默认
      '.hs-drag{position:absolute;left:0;right:0;bottom:-5px;height:10px;cursor:row-resize;z-index:3;touch-action:none}',
      `.hs-drag::after{content:"";position:absolute;left:50%;top:3px;width:36px;height:4px;margin-left:-18px;border-radius:2px;background:${LINE2};opacity:.6}`,
      '.hs-drag:hover::after,.hs-drag.on::after{opacity:1;background:' + BRAND + '}',
      `.hs-box{border:1px solid ${LINE};border-radius:10px;padding:10px 12px;background:${CARD}}`,
      '.hs-kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:0}',
      `.hs-kv dt{color:${MUTED};white-space:nowrap}`,
      '.hs-kv dd{margin:0;white-space:pre-wrap;word-break:break-word}',
      '.hs-pre{white-space:pre-wrap;word-break:break-word;margin:0}',
      `.hs-scene{border:1px solid ${LINE};border-radius:10px;background:${CARD}}`,
      '.hs-scene>summary{cursor:pointer;padding:8px 12px;display:flex;gap:8px;align-items:baseline;list-style:none}',
      '.hs-scene>summary::-webkit-details-marker{display:none}',
      `.hs-scene>summary::before{content:'▸';color:${MUTED};flex:none}`,
      '.hs-scene[open]>summary::before{content:\'▾\'}',
      '.hs-scene>summary b{font-weight:600}',
      `.hs-scene-body{padding:0 12px 10px;display:flex;flex-direction:column;gap:8px;border-top:1px solid ${LINE};padding-top:8px}`,
      '.hs-shots{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:6px}',
      '.hs-shots li{display:grid;grid-template-columns:28px 1fr;gap:6px}',
      `.hs-shots .no{color:${MUTED};font-variant-numeric:tabular-nums;text-align:right}`,
      `.hs-tag{display:inline-block;font-size:11px;line-height:16px;padding:0 6px;border-radius:4px;margin-left:6px;color:${BRAND};border:1px solid currentColor;vertical-align:1px}`,
      '.hs-frame>div:first-child .hs-tag{margin-left:0;margin-right:2px}',
      `.hs-frame-line{margin-top:3px;padding-left:8px;border-left:2px solid ${LINE}}`,
      `.hs-design{padding:6px 10px;border-radius:8px;background:${CARD2}}`,
      '.hs-price{display:flex;flex-direction:column;gap:6px}',
      '.hs-price-total{display:flex;align-items:baseline;gap:6px}',
      '.hs-price-total strong{font-size:20px;line-height:24px}',
      `.hs-price-items{display:grid;grid-template-columns:1fr auto;gap:3px 12px;font-size:12px;padding-top:6px;border-top:1px dashed ${LINE}}`,
      '.hs-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;display:flex;gap:6px;justify-content:flex-end;align-items:baseline}',
      `.hs-tag{font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;background:${CARD2};color:${MUTED}}`,
      // pinned 模式：锁定（用户指定的素材）和待填
      `.hs-tag.lock{color:${T('state-success-primary', '#2a9d55')};background:transparent;border:1px solid currentColor;display:inline-flex;align-items:center;gap:2px}`,
      `.hs-tag.fill{color:${T('state-warn-primary', '#d48806')};background:transparent;border:1px solid currentColor}`,
      '.hs-thumb i.own svg{vertical-align:-1px;margin-right:2px}',
      `.hs-lead{margin:0;font-size:13.5px;line-height:21px;color:${T('label-primary', 'inherit')}}`,
      `.hs-cap-label{font-size:11px;line-height:16px;letter-spacing:.04em;color:${MUTED};margin-bottom:4px}`,
      `.hs-req{padding:8px 12px;border-left:3px solid ${BRAND};border-radius:0 8px 8px 0;background:${CARD}}`,
      '.hs-req ul{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:2px}',
      '.hs-req li{line-height:19px}',
      '.hs-groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px}',
      `.hs-group{padding:8px 12px;border:1px solid ${LINE};border-radius:8px;min-width:0}`,
      '.hs-group .hs-kv{gap:4px 10px}',
      '.hs-swatch-row{display:inline-flex;align-items:center;gap:6px}',
      '.hs-swatch{flex:none;width:12px;height:12px;border-radius:3px;box-shadow:inset 0 0 0 1px rgba(0,0,0,.15)}',
      '.hs-chips{display:inline-flex;flex-wrap:wrap;gap:4px}',
      `.hs-chip-s{font-size:12px;line-height:18px;padding:0 6px;border-radius:4px;background:${CARD2}}`,
      `.hs-notice{font-size:12px;line-height:18px;color:${MUTED}}`,
      '.hs-notice>summary{cursor:pointer;list-style:none}',
      '.hs-notice>summary::-webkit-details-marker{display:none}',
      `.hs-more{margin-left:6px;color:${BRAND}}`,
      '.hs-notice[open] .hs-more{display:none}',
      '.hs-notice>p{margin-top:4px}',
      '.hs-video{width:100%;aspect-ratio:16/9;border-radius:8px;background:#000;display:block}',
      '.hs-video.v{aspect-ratio:9/16;max-height:70vh;margin:0 auto}',
      '.hs-thumbs{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:6px}',
      `.hs-thumb{appearance:none;padding:0;border:2px solid transparent;border-radius:6px;background:${CARD2};cursor:pointer;overflow:hidden;text-align:left;font:inherit;color:inherit}`,
      `.hs-thumb.on{border-color:${BRAND}}`,
      '.hs-thumb img{display:block;width:100%;aspect-ratio:16/9;object-fit:cover;background:#000}',
      '.hs-thumb{position:relative}',
      '.hs-thumb i.own{position:absolute;top:3px;left:3px;font-style:normal;font-size:10px;line-height:14px;padding:0 4px;border-radius:3px;background:rgba(0,0,0,.62);color:#fff}',
      '.hs-thumb span{display:block;font-size:11px;line-height:16px;padding:2px 4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.hs-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.hs-q{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px}',
      '.hs-chat-run{display:flex;flex-direction:column;gap:6px}',
      `.hs-chat-me{align-self:flex-end;max-width:92%;padding:8px 10px;border-radius:10px;background:${CARD2};display:flex;flex-direction:column;gap:4px}`,
      `.hs-chat-hs{max-width:96%;padding:8px 10px;border-radius:10px;border:1px solid ${LINE};display:flex;flex-direction:column;gap:4px}`,
      // 左侧栏花生首页（主区域整页）
      `.hs-home{height:100%;overflow:auto;color:${T('label-primary', 'inherit')};background:${T('bg-base', 'transparent')}}`,
      '.hs-home-in{max-width:760px;margin:0 auto;padding:40px 28px 64px;display:flex;flex-direction:column;gap:28px;font-size:13px;line-height:20px}',
      '.hs-home h2{margin:0;font-size:22px;line-height:30px;font-weight:600}',
      '.hs-home h3{margin:0 0 10px;font-size:14px;font-weight:600;display:flex;align-items:center;gap:8px}',
      '.hs-home h3 .hs-muted{font-weight:400}',
      '.hs-start{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}',
      `.hs-start button{appearance:none;text-align:left;font:inherit;cursor:pointer;border:1px solid ${LINE};border-radius:12px;background:${CARD};padding:14px;display:flex;flex-direction:column;gap:4px;color:inherit}`,
      `.hs-start button:hover{border-color:${LINE2};background:${CARD2}}`,
      '.hs-start b{font-size:14px;font-weight:600}',
      `.hs-pref{border:1px solid ${LINE};border-radius:10px;padding:10px 12px;background:${CARD};display:flex;flex-direction:column;gap:6px}`,
      `.hs-pref.on{border-color:${BRAND}}`,
      '.hs-pref-h{display:flex;align-items:center;gap:8px}',
      '.hs-pref-h b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}',
      '.hs-pref-c{white-space:pre-wrap;word-break:break-word;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}',
      '.hs-pref.open .hs-pref-c{display:block}',
      '.hs-list{display:flex;flex-direction:column;gap:8px}',
      `.hs-in{box-sizing:border-box;width:100%;font:inherit;color:inherit;background:${T('bg-base', 'transparent')};border:1px solid ${LINE2};border-radius:8px;padding:6px 10px}`,
      'textarea.hs-in{min-height:96px;resize:vertical}',
      '.hs-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.hs-row>label{min-width:72px;color:inherit}',
      `.hs-seg{display:inline-flex;border:1px solid ${LINE2};border-radius:8px;overflow:hidden}`,
      `.hs-seg button{appearance:none;border:0;background:transparent;font:inherit;color:inherit;padding:4px 12px;cursor:pointer}`,
      `.hs-seg button+button{border-left:1px solid ${LINE2}}`,
      `.hs-seg button.on{background:${BRAND};color:${T('bg-base', '#fff')}}`,
      '.hs-sw{display:inline-flex;align-items:center;gap:6px;cursor:pointer}',
      '.hs-acc{display:flex;gap:16px;align-items:baseline;flex-wrap:wrap}',
      '.hs-acc b{font-size:20px;font-weight:600}',
      // 首页「我的项目」：找回做过的视频，点「继续做」开新会话接手
      '.hs-projs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}',
      '.hs-projs+.hs-row{margin-top:10px}',
      `.hs-proj{border:1px solid ${LINE};border-radius:12px;background:${CARD};overflow:hidden;display:flex;flex-direction:column}`,
      '.hs-proj-main{appearance:none;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:6px;padding:10px;min-width:0}',
      `.hs-proj-main:hover{background:${CARD2}}`,
      `.hs-proj-cover{display:flex;align-items:center;justify-content:center;aspect-ratio:16/9;border-radius:8px;overflow:hidden;background:${CARD2};color:${MUTED};font-size:20px}`,
      '.hs-proj-cover img{width:100%;height:100%;object-fit:cover;display:block}',
      '.hs-proj-main b{font-size:13px;font-weight:600;max-width:100%}',
      '.hs-proj-meta{font-size:11px}',
      '.hs-proj-act{display:flex;align-items:center;gap:8px;padding:0 10px 10px;margin-top:auto}',
      '.hs-proj-act .hs-link{font-size:11px;margin-left:auto}',
      '.hs-mask{position:fixed;inset:0;z-index:40;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:24px}',
      `.hs-modal{box-sizing:border-box;width:min(720px,100%);max-height:min(80vh,720px);display:flex;flex-direction:column;gap:10px;padding:16px;border:1px solid ${LINE};border-radius:14px;background:${T('bg-base', '#111')};color:${T('label-primary', 'inherit')}}`,
      '.hs-proj-list{overflow:auto;display:flex;flex-direction:column;gap:6px;min-height:0}',
      `.hs-proj-row{display:flex;align-items:center;gap:10px;padding:6px;border-radius:8px}`,
      `.hs-proj-row:hover{background:${CARD2}}`,
      `.hs-proj-th{flex:none;width:64px;height:36px;border-radius:6px;object-fit:cover;background:${CARD2};display:flex;align-items:center;justify-content:center;color:${MUTED};font-size:14px}`,
      '.hs-proj-info{flex:1;min-width:0}',
      // Flow 项目：卡片宿主。卡片按深色设计（花生页面级 MCP apps 规范：不写背景，由宿主给底色）
      '.hs-card{border-radius:12px;background:#141414;overflow:hidden;display:flex;flex-direction:column}',
      '.hs-card iframe{display:block;width:100%;border:0;background:transparent;color-scheme:dark}',
      '.hs-card-msg{padding:16px 12px;color:rgba(255,255,255,.6);font-size:12px}',
      '.hs-card.off{opacity:.55}',
      `.hs-qa{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}`,
      // 工作流简版预览：进度条（换段、章节处有刻度）和画面段
      `.hs-fbar{position:relative;height:8px;border-radius:4px;background:${CARD2};cursor:pointer;overflow:hidden}`,
      '.hs-fbar>b{position:absolute;left:0;top:0;bottom:0;background:' + BRAND + ';opacity:.8;pointer-events:none}',
      `.hs-fbar>i{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:${T('bg-base', '#fff')};pointer-events:none}`,
      '.hs-fbar>i.ch{background:' + BRAND + ';opacity:.45;top:-1px}',
      // 预览框按高度定尺寸：默认高 = min(38vh, 面板宽 × 9/16)，横竖屏一样；竖屏宽 = 高 × 9/16 居中，左右深色底。拖过的高度（--hs-vh）照旧生效
      '.hs-fwrap{container-type:inline-size;background:#000;border-radius:8px;overflow:hidden}',
      '.hs-fwrap .hs-vbox{border-radius:0}',
      '.hs-fwrap .hs-vbox.v{height:var(--hs-vh,min(38vh,56.25cqw))}',
      '.hs-fwrap video.hs-fvid{opacity:1;pointer-events:auto}',
      // 工作流分段按钮：固定宽度，三行（第几幕 / 一句文稿 / 时长），文稿一行放不下就省略
      '.hs-stick .hs-thumb.hs-fseg{flex:0 0 auto;width:112px;padding:4px 2px;text-align:left}',
      '.hs-fseg span{padding:0 6px}',
      '.hs-fseg .hs-fseg-say{color:' + T('label-secondary', 'gray') + '}',
      // Flow 工作台
      '.hs-home-tabs{margin-top:12px}',
      '.hs-home-tabs button{font-size:14px;padding:6px 14px}',
      '.hs-wb-tabs{display:flex;gap:4px;border-bottom:1px solid var(--hs-line)}',
      `.hs-wb-tabs button{appearance:none;border:0;background:transparent;font:inherit;padding:6px 12px;cursor:pointer;color:${MUTED};border-bottom:2px solid transparent;margin-bottom:-1px}`,
      `.hs-wb-tabs button.on{color:${T('label-primary', 'inherit')};border-bottom-color:${BRAND};font-weight:600}`,
      `.hs-wb-step{border:1px solid ${LINE};border-radius:10px;background:${CARD};padding:10px 12px;display:flex;flex-direction:column;gap:4px}`,
      '.hs-wb-step .hd{display:flex;align-items:center;gap:8px}',
      '.hs-wb-step .hd b{font-size:14px}',
      '.hs-wb-kind{font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;color:#fff;flex:none}',
      '.hs-wb-out{font-size:12px;white-space:nowrap}.hs-wb-out.good{color:#389e0d}.hs-wb-out.wait{color:#d48806}.hs-wb-out.bad{color:#cf1322}',
      '.hs-wb-chips{display:flex;flex-wrap:wrap;gap:4px}',
      `.hs-wb-chip{font-size:11px;line-height:18px;padding:0 6px;border-radius:4px;background:${CARD2};color:${MUTED};font-family:ui-monospace,monospace}`,
      `.hs-wb-check{font-size:12px;color:${T('state-warn-primary', '#d48806')}}`,
      `.hs-wb-edge{font-size:12px;color:${MUTED};padding-left:14px}`,
      '.hs-wb-arrow{text-align:center;color:var(--hs-line-strong);line-height:14px}',
      '.hs-wb-table{width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed}',
      '.hs-wb-table td{overflow:hidden;text-overflow:ellipsis}',
      '.hs-wb-detail{min-width:0;max-width:100%;overflow:hidden}',
      `.hs-wb-table th{text-align:left;font-weight:500;color:${MUTED};padding:4px 6px;border-bottom:1px solid ${LINE};white-space:nowrap}`,
      `.hs-wb-table td{padding:5px 6px;border-bottom:1px solid ${LINE};vertical-align:top}`,
      `.hs-wb-table tr.pick{cursor:pointer}`,
      `.hs-wb-table tr.pick:hover td{background:${CARD}}`,
      `.hs-wb-table tr.on td{background:${CARD2}}`,
      '.hs-wb-num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.hs-wb-frames{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px;max-width:100%}',
      `.hs-wb-frame{position:relative;flex:none;overflow:hidden;border-radius:6px;background:#000;border:1px solid ${LINE}}`,
      '.hs-wb-frame>*{position:absolute;display:block}',
      '.hs-wb-frame i{position:absolute;left:4px;bottom:2px;font-style:normal;font-size:10px;color:#fff;text-shadow:0 0 3px #000}',
      `.hs-wb-pre{white-space:pre-wrap;font-family:ui-monospace,monospace;font-size:12px;line-height:18px;background:${CARD};border:1px solid ${LINE};border-radius:8px;padding:8px 10px;max-height:360px;overflow:auto;margin:0}`,
      `.hs-wb-kv{display:grid;grid-template-columns:96px 1fr;gap:4px 12px;font-size:12px}`,
      `.hs-wb-kv>span:nth-child(odd){color:${MUTED}}`,
    ].join('')
    /** DSH 当前是深色还是浅色：先认 DSH 自己的标记 body[data-ds-dark-theme]，没有再看背景色明暗 */
    function isDark() {
      const body = document.body
      if (body && body.hasAttribute('data-ds-dark-theme')) return true
      if (body && body.hasAttribute('data-ds-light-theme')) return false
      try {
        // 透明背景（桌面 app 的 body、html 常是 rgba(0,0,0,0)）不算数：会被读成黑色、误判成深色，浅色下边框就成了白线
        const solid = (el) => {
          if (!el) return null
          const m = /rgba?\(\s*(\d+)\D+(\d+)\D+(\d+)(?:\D+([\d.]+))?/.exec(getComputedStyle(el).backgroundColor || '')
          if (!m || (m[4] !== undefined && Number(m[4]) < 0.5)) return null
          return [Number(m[1]), Number(m[2]), Number(m[3])]
        }
        let rgb = solid(body) || solid(document.documentElement)
        if (!rgb && body) {
          // 再试 DSH 的主题变量 bg-base
          const probe = document.createElement('div')
          probe.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden;background:var(--dsw-alias-bg-base)'
          body.appendChild(probe)
          rgb = solid(probe)
          probe.remove()
        }
        if (rgb) return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] < 128
      } catch {}
      return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
    }
    /** 给 <html> 加 hs-dark / hs-light，插件的边框、卡片底跟着切 */
    function applyScheme() {
      const dark = isDark()
      const root = document.documentElement
      if (root.classList.contains('hs-dark') === dark && root.classList.contains('hs-light') === !dark) return
      root.classList.toggle('hs-dark', dark)
      root.classList.toggle('hs-light', !dark)
    }
    if (typeof window !== 'undefined') {
      applyScheme()
      // DSH 切主题改的是 <body> 的属性；<html> 也盯着，系统深浅色变化也跟
      const watch = (el) => { try { if (el) new MutationObserver(applyScheme).observe(el, { attributes: true }) } catch {} }
      watch(document.documentElement)
      if (document.body) watch(document.body)
      else document.addEventListener('DOMContentLoaded', () => { watch(document.body); applyScheme() }, { once: true })
      try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyScheme) } catch {}
    }

    const tagId = 'dsh-huasheng/panel.css'
    if (typeof document !== 'undefined' && !document.querySelector(`style[data-plugin-css="${tagId}"]`)) {
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-huasheng'
      tag.dataset.pluginCss = tagId
      tag.textContent = css
      document.head.appendChild(tag)
    }

    let sessionsService = null
    let sidebarRight = null

    /** 面板上的错误说明只用中文：服务端已换成中文；HTTP 状态码、浏览器的英文报错换成通用说法 */
    const PHASE_ZH_CLIENT = { planning: '规划中', waiting_answer: '等回答', awaiting_confirm: '待确认', producing: '制作中', done: '已成片', failed: '出错' }
    const zhErr = (msg) => (/[\u4e00-\u9fff]/.test(String(msg || '')) ? String(msg) : '花生暂时出错了，稍后再试')

    /** transient：会自己好的失败（服务端标的限流、超时，或连不上本机 dsh 服务）；login：没登录、登录过期 */
    async function getJson(path) {
      let r
      try { r = await fetch(path, { headers: { accept: 'application/json' } }) } catch { throw Object.assign(new Error('连不上本机的 dsh 服务'), { transient: true }) }
      const v = await r.json().catch(() => null)
      if (!r.ok) throw Object.assign(new Error(zhErr(v && v.error)), { transient: Boolean(v && v.transient), login: Boolean(v && v.login) })
      return v
    }

    // ---------- 读失败怎么显示 ----------
    // 面板上的读（状态、分镜、对话、卡片……）失败一律先不显示：留着上次读到的内容，按时重读。
    // 一次读失败多半会自己好（限流、超时、花生那边偶尔出错、中途断开），用户不用管。
    // 连续 PERSIST_FAILS 次、持续超过 PERSIST_MS 还读不到，才给一行平静的说明（不标红）。
    // 只有没登录、登录过期（服务端标 login）要用户自己处理，马上标红。
    const PERSIST_FAILS = 3
    const PERSIST_MS = 3 * 60_000
    const STILL_TRYING = '暂时读不到花生的最新内容，正在自动重试'
    /** 暂时读不到时多久再读一次（没有自己的轮询的读用） */
    const RETRY_MS = 15_000
    function failTracker() {
      let since = null
      let n = 0
      return {
        ok() { since = null; n = 0 },
        /** 返回要显示的 { text, calm }，不显示返回 null */
        fail(e, at = Date.now()) {
          if (e && e.login) { since = null; n = 0; return { text: zhErr(e.message), calm: false } }
          if (since === null) since = at
          n += 1
          return n >= PERSIST_FAILS && at - since >= PERSIST_MS ? { text: STILL_TRYING, calm: true } : null
        },
      }
    }
    function useReadFail() {
      const ref = useRef(null)
      if (!ref.current) ref.current = failTracker()
      const [shown, setShown] = useState(null)
      const ok = useCallback(() => { ref.current.ok(); setShown(null) }, [])
      const fail = useCallback((e) => { const v = ref.current.fail(e); setShown(v); return v }, [])
      return [shown, ok, fail]
    }
    /** 读失败的那一行：要用户处理的标红（带前缀），一直读不到的用灰字 */
    const failLine = (f, prefix, className = '') => (f
      ? h('div', { className: `${f.calm ? 'hs-muted' : 'hs-err'}${className ? ` ${className}` : ''}`, 'data-hs-fail': f.calm ? 'calm' : 'error' }, f.calm ? f.text : `${prefix}${f.text}`)
      : null)

    /**
     * 面板「导出整片」按钮：限流、读状态慢这类还没开始导出的失败，安静地再试两次；
     * 还不行抛出带 transient 的错，按钮下给一行灰字
     */
    async function postExport(pid) {
      for (let attempt = 0; ; attempt++) {
        let r
        let v
        try {
          r = await fetch(`${ROUTE}/export`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-huasheng': 'export-by-human' }, body: JSON.stringify({ pid }) })
          v = await r.json().catch(() => ({}))
        } catch { r = null; v = { transient: true } }
        if (r && r.ok && v.ok) return v
        const e = Object.assign(new Error(zhErr(v && v.error)), { transient: Boolean(v && v.transient) })
        if (!e.transient || attempt >= 2) throw e
        await new Promise((res) => setTimeout(res, 5000))
      }
    }
    const EXPORT_LATER = '花生这会儿忙，导出还没开始，稍后再点一次'
    const EXPORT_UNFINISHED = '这次导出没完成（花生这会儿忙），可以稍后再导出一次'
    /** 导出失败的那一行：button = 点按钮时的错；job = 后台导出单的结果。自动生成的预览没成不显示（下次读状态时会再试） */
    function exportFailLine(button, job, prefix) {
      if (button) return button.transient ? h('div', { className: 'hs-muted' }, EXPORT_LATER) : h('div', { className: 'hs-err' }, `${prefix}${button.text}`)
      if (!job || !job.error || job.running) return null
      if (job.transient) return job.auto ? null : h('div', { className: 'hs-muted' }, EXPORT_UNFINISHED)
      return h('div', { className: 'hs-err' }, `${prefix}${job.error}`)
    }

    const lsGet = (k) => { try { return localStorage.getItem(k) || '' } catch { return '' } }
    const lsSet = (k, v) => { try { localStorage.setItem(k, v) } catch {} }
    // 删掉旧版没有区分花生账号的首页缓存；现在由插件服务端在核对账号后提供快照。
    try {
      localStorage.removeItem('dsh-huasheng:projects:v1')
      localStorage.removeItem('dsh-huasheng:project-meta:v1')
    } catch {}
    /** 本机记的「发过 / 弹过 / 下载过」：只增不减会把 localStorage 撑满（之后写不进、通知也发不出）。加载时清一次 */
    const LS_PREFIX = 'dsh-huasheng:'
    const LS_LAST_KEEP = 40
    const LS_MARK_KEEP = 300
    const LS_STAMP_DAYS = 14
    function pruneLocal(now = Date.now()) {
      let keys = []
      try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(LS_PREFIX)) keys.push(k) } } catch { return }
      const del = (k) => { try { localStorage.removeItem(k) } catch {} }
      const group = (name) => keys.filter((k) => k.startsWith(`${LS_PREFIX}${name}:`))
      // 值是时间戳的：过期或空的删掉
      for (const k of [...group('done'), ...group('waiting'), ...group('working-since'), ...group('dl').filter((k) => lsGet(k) !== '1')]) {
        const t = Number(lsGet(k)) || 0
        if (!t || now - t > LS_STAMP_DAYS * 86400_000) del(k)
      }
      // 每个会话上一次读到的状态：只留最近的几十个
      const last = group('last').map((k) => { let at = 0; try { at = Number(JSON.parse(lsGet(k)).__at) || 0 } catch {} return { k, at } }).sort((a, b) => b.at - a.at)
      for (const x of last.slice(LS_LAST_KEEP)) del(x.k)
      // 只记有没有的标记：超过上限就删掉多出来的（排在前面的先删）
      for (const name of ['dl', 'opened', 'ws-hidden']) { const g = group(name); for (const k of g.slice(0, Math.max(0, g.length - LS_MARK_KEEP))) del(k) }
    }
    try { pruneLocal() } catch {}
    // 写不进 localStorage 时（满了、被禁用）用内存记一份，同一次打开页面不重复发
    const sentOnce = new Set()
    /** 这个 key 以前记过返回 false；没记过就记下并返回 true */
    function markOnce(key) {
      if (sentOnce.has(key)) return false
      try { if (localStorage.getItem(key)) return false } catch {}
      sentOnce.add(key)
      try { localStorage.setItem(key, String(Date.now())) } catch {}
      return true
    }

    // ---------- 按会话共享的状态轮询（状态条和面板共用一个轮询） ----------
    // 每次读状态，服务端要调一两次 hs，每次都占花生的读接口限流窗口（和 agent 共用）：能少读就少读。
    // 页面在后台（document.hidden）时只按一分钟兜底读，切回来读一次；已成片、出错的项目也一分钟兜底读一次，
    // agent 用花生工具时立刻读一次；读失败时逐次放慢。
    // 后台不能完全停：窗口被别的窗口整个挡住、自动化浏览器的窗口不在前台时，浏览器也报 hidden，但面板其实还开着、有人在看
    const sessionCache = new Map()
    /** 已成片、出错、还没有项目：兜底间隔（agent 动项目时 wakeSessions 立刻读） */
    const IDLE_POLL_MS = 60000
    function pollDelay(d) {
      if (!d || !d.pid) return IDLE_POLL_MS
      if (d.exported && d.exported.running) return 5000
      if (d.working || d.phase === 'planning' || d.phase === 'producing') return 8000
      if (d.phase === 'awaiting_confirm' || d.phase === 'waiting_answer') return 10000
      return IDLE_POLL_MS
    }
    /** 面板确认后最多这么久不让「还没开跑」的读盖掉制作中 */
    const CONFIRM_HOLD_MS = 5 * 60 * 1000
    const CONFIRM_STALE_PHASES = new Set(['planning', 'waiting_answer', 'awaiting_confirm'])
    /** 连续读失败 n 次后的间隔：翻倍，最多一分钟 */
    const backoff = (ms, fails) => (fails ? Math.min(60000, Math.max(ms, 5000) * 2 ** Math.min(fails, 4)) : ms)
    /** 下一次读的间隔：页面在后台时不快于一分钟兜底 */
    const nextPoll = (data, fails, hidden) => backoff(hidden ? Math.max(pollDelay(data), IDLE_POLL_MS) : pollDelay(data), fails)
    /** agent 用了花生工具时要不要马上读：慢轮询的（已成片、出错、还没有项目）和页面在后台的（都按一分钟兜底）都读 */
    const wakeDue = (data, hidden) => hidden || pollDelay(data) >= IDLE_POLL_MS
    function schedule(sid, e) {
      if (!e.subs.size || e.timer || e.running) return
      e.timer = setTimeout(() => pullSession(sid), nextPoll(e.data, e.fails, document.hidden))
    }
    // 切回页面：各会话立刻读一次，之后照常轮询
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return
      sessionCache.forEach((e, sid) => { if (e.subs.size && !e.running) pullSession(sid) })
    })
    /** agent 用了花生工具：慢轮询的会话马上读一次（见 wakeDue）；同一阵子的多次合并成一次 */
    let wakeTimer = null
    function wakeSessions() {
      if (wakeTimer) return
      wakeTimer = setTimeout(() => {
        wakeTimer = null
        sessionCache.forEach((e, sid) => { if (e.subs.size && !e.running && wakeDue(e.data, document.hidden)) pullSession(sid) })
      }, 1500)
    }
    /**
     * 面板上确认成功：先把共享状态改成制作中（状态条和面板不再说「待确认」），再读真实状态。
     * 确认前发出、确认后才回来的读，以及刚确认完花生还没来得及改状态的读，都不覆盖它
     */
    function markConfirmed(sid, pid, planHash) {
      if (!sid) return
      const e = sessionEntry(sid)
      const d = e.data
      // 确认中切到了别的项目：先记下确认，读回这个项目时按「刚确认过」处理（olderThanConfirm），不在别的项目上改状态
      e.confirmed = { pid, planHash, at: Date.now() }
      if (!d || d.pid !== pid) { if (e.timer) { clearTimeout(e.timer); e.timer = null } schedule(sid, e); return }
      e.data = { ...d, phase: 'producing', state: 'PRODUCING', working: true, askedHuman: false, ...(d.cost ? { cost: { ...d.cost, confirmed: true, awaiting: false } } : {}) }
      rememberLast(sid, e.data)
      e.subs.forEach((f) => f())
      if (e.timer) { clearTimeout(e.timer); e.timer = null }
      schedule(sid, e)
    }
    /**
     * 这次读到的是不是比面板上确认之前还旧的状态。确认后到花生开跑之间 hs 还会报排队 / 规划中 / 待确认，
     * 同一份规划书的这些读都不要；读到制作中、成片、出错或换了规划书才算花生跟上了，之后照常显示。
     * 五分钟还没跟上就不再挡（确认可能没生效）
     */
    function olderThanConfirm(e, v, startedAt) {
      const c = e.confirmed
      if (!c || !v || v.pid !== c.pid) return false
      if (startedAt < c.at) return true
      const samePlan = !v.plan || !v.plan.planHash || v.plan.planHash === c.planHash
      if (Date.now() - c.at < CONFIRM_HOLD_MS && samePlan && CONFIRM_STALE_PHASES.has(v.phase)) return true
      e.confirmed = null
      return false
    }
    function sessionEntry(sid) {
      let e = sessionCache.get(sid)
      if (!e) {
        // 先用上一次读到的状态把面板和状态条画出来（标记为旧数据），后台读到新的再换；首次读偶尔要十几秒
        let seed
        try { const raw = localStorage.getItem(`dsh-huasheng:last:${sid}`); seed = raw ? { ...JSON.parse(raw), stale: true } : undefined } catch { seed = undefined }
        // pick：用户在面板上选的项目（一个会话可能操作过几个项目）；会话的当前项目或自动打开标识变了就作废
        e = { data: seed, err: null, subs: new Set(), timer: null, running: false, fresh: false, pick: null, fails: 0, confirmed: null, track: failTracker() }
        sessionCache.set(sid, e)
      }
      return e
    }
    function rememberLast(sid, v) {
      try {
        if (v) localStorage.setItem(`dsh-huasheng:last:${sid}`, JSON.stringify({ ...v, __at: Date.now() }))
        else localStorage.removeItem(`dsh-huasheng:last:${sid}`)
      } catch {}
    }
    /**
     * 项目刚做完（上一次读到的还没成片，这次成片了）：告诉 dsh agent，让它汇报。同一项目同一轮只发一次；
     * 上一次读到的状态来自本机缓存，所以页面关着时做完的，下次打开也会补发。只管这个会话自己的项目
     */
    function noticeDone(sid, prev, v) {
      if (!v || !v.pid || v.phase !== 'done' || v.stillWorking || !prev || prev.pid !== v.pid || (prev.phase === 'done' && !prev.stillWorking) || prev.phase === 'failed') return
      if (v.current && v.current !== v.pid) return
      if (!markOnce(`dsh-huasheng:done:${v.pid}:${v.runId || ''}`)) return
      // agent 自己已经读到成片的，插件那边会跳过
      postNotice({ sid, pid: v.pid, kind: 'done', runId: v.runId || '', name: v.name || '', flow: Boolean(v.flow) })
    }

    /**
     * 花生停下来等确认（规划书待确认、工作流的卡片、提问、报价）：告诉插件一次。用户把确认交给了 agent 时插件会叫醒 agent 去处理，
     * 没交给 agent 时插件不发（等用户自己点）。同一个等待（同一份规划书、同一组卡片、同一个问题）只发一次
     */
    function noticeWaiting(sid, v) {
      if (!v || !v.pid || (v.current && v.current !== v.pid)) return
      const waitingFlow = v.flow && !v.reviewOnly && (v.phase === 'waiting_answer' || v.awaitingInput) && !v.working
      const waitingPlan = !v.flow && v.phase === 'awaiting_confirm' && !v.working && !(v.cost && v.cost.confirmed)
      if (!waitingFlow && !waitingPlan) return
      const what = waitingPlan ? `plan:${(v.plan && v.plan.planHash) || ''}` : v.ask ? `ask:${JSON.stringify(v.ask.questions || []).length}:${(v.ask.questions || [])[0]?.question || ''}` : v.awaitingText ? `text:${String(v.awaitingText).slice(0, 80)}` : `card:${(v.openViews || []).join(',')}`
      if (!markOnce(`dsh-huasheng:waiting:${v.pid}:${what}`)) return
      const cards = (Array.isArray(v.openCards) ? v.openCards : []).filter((c) => c && !c.edit && c.title).map((c) => c.title)
      postNotice({ sid, pid: v.pid, kind: 'waiting', flow: Boolean(v.flow), on: waitingPlan ? 'plan' : v.ask ? 'ask' : v.awaitingText ? 'text' : 'card', cards: [...new Set(cards)].slice(0, 5), point: v.cost ? v.cost.point : null })
    }

    function pullSession(sid) {
      const e = sessionEntry(sid)
      if (e.timer) { clearTimeout(e.timer); e.timer = null }
      if (e.running) return
      e.running = true
      const startedAt = Date.now()
      const done = () => {
        e.running = false
        e.subs.forEach((f) => f())
        schedule(sid, e)
      }
      const pick = e.pick
      getJson(`${ROUTE}/session?sid=${encodeURIComponent(sid)}${pick ? `&pid=${encodeURIComponent(pick.pid)}` : ''}`)
        .then((v) => {
          if (pick && v && `${v.current}|${v.resultKey}` !== pick.stamp) {
            // 选的时候之后 agent 换了项目或又有新结果：回到默认显示的项目，马上重读
            e.pick = null
            e.timer = setTimeout(() => pullSession(sid), 0)
            return
          }
          e.err = null; e.fails = 0; e.track.ok()
          if (olderThanConfirm(e, v, startedAt)) return
          noticeDone(sid, e.data, v)
          noticeWaiting(sid, v)
          e.data = v; e.fresh = true; rememberLast(sid, v)
        }, (err) => { e.err = e.track.fail(err); e.fails += 1; console.warn('[dsh-huasheng] 读取会话项目失败', err.message) })
        .finally(done)
    }
    function pickProject(sid, pid) {
      const e = sessionEntry(sid)
      const d = e.data
      e.pick = d ? { pid, stamp: `${d.current}|${d.resultKey}` } : null
      pullSession(sid)
    }
    function useSession(sid) {
      const [, force] = useState(0)
      useEffect(() => {
        if (!sid) return undefined
        const e = sessionEntry(sid)
        const f = () => force((n) => n + 1)
        e.subs.add(f)
        if (e.subs.size === 1 || e.data === undefined || !e.fresh) pullSession(sid)
        return () => {
          e.subs.delete(f)
          if (!e.subs.size && e.timer) { clearTimeout(e.timer); e.timer = null }
        }
      }, [sid])
      const e = sid ? sessionCache.get(sid) : null
      return [e ? e.data : undefined, e ? e.err : null, useCallback(() => sid && pullSession(sid), [sid])]
    }

    // 面板是否正在显示（按会话），状态条据此隐藏重复的入口
    const panelShown = new Map()
    const panelSubs = new Set()
    function setPanelShown(sid, v) {
      if (!sid || panelShown.get(sid) === v) return
      panelShown.set(sid, v)
      panelSubs.forEach((f) => f())
    }
    function usePanelShown(sid) {
      const [, force] = useState(0)
      useEffect(() => {
        const f = () => force((n) => n + 1)
        panelSubs.add(f)
        return () => { panelSubs.delete(f) }
      }, [])
      return panelShown.get(sid) === true
    }

    function openPanel() {
      if (!sidebarRight) return false
      try {
        sidebarRight.openTab(TAB_KIND, { revealIfOpened: true })
        return true
      } catch (e) {
        console.warn('[dsh-huasheng] 打开花生面板失败', e && e.message)
        return false
      }
    }

    /** 分镜预览兜底重读的间隔 */
    const PREVIEW_POLL_MS = 60000
    /**
     * deps 变了就读一次，但正在读时不打断、不并发：记下「还要再读」，这次读完接着读一次。
     * load(current) 返回 Promise；current() 为假时（组件已卸下或 key 已换）结果作废
     */
    function useSerialLoad(key, load, deps) {
      const ref = useRef(null)
      if (!ref.current) ref.current = { busy: false, again: false, alive: true }
      const s = ref.current
      s.key = key
      s.load = load
      useEffect(() => { s.alive = true; return () => { s.alive = false } }, [])
      useEffect(() => {
        if (s.busy) { s.again = true; return }
        const go = () => {
          s.busy = true
          s.again = false
          const k = s.key
          Promise.resolve().then(() => s.load(() => s.alive && s.key === k)).catch(() => {}).finally(() => {
            s.busy = false
            if (s.alive && s.again) go()
          })
        }
        go()
      }, deps)
    }

    // ---------- 小组件 ----------
    function OpenLink({ url }) {
      // 只开 http / https 的地址（地址来自 hs 的输出）
      return url && /^https?:\/\//i.test(String(url)) ? h('a', { className: 'hs-link', href: url, target: '_blank', rel: 'noopener noreferrer' }, '在花生中打开 ↗') : null
    }


    function Price({ cost }) {
      if (!cost) return h('div', { className: 'hs-muted' }, '价格读取中…')
      return h('div', { className: 'hs-price' },
        h('div', { className: 'hs-price-total' },
          h('span', { className: 'hs-muted' }, '预估'), h('strong', null, String(cost.point)), h('span', null, '花生米'),
          cost.confirmed ? h('span', { className: 'hs-badge ok' }, '已确认付费') : null),
        cost.items.length ? h('div', { className: 'hs-price-items' }, ...cost.items.map((x, i) => {
          return h(React.Fragment, { key: i },
            h('span', null, x.name, h('span', { className: 'hs-muted' }, ` × ${x.count}`), x.voice ? h('span', { className: 'hs-muted' }, ` · ${x.voice}`) : null),
            h('span', { className: 'hs-num' }, String(x.point),
              x.listPoint !== x.point ? h('s', { className: 'hs-muted' }, String(x.listPoint)) : null,
              x.label ? h('span', { className: 'hs-tag' }, x.label) : null))
        })) : null)
    }

    /** 规划书开头：简介当导语，不当表格里的一行 */
    function PlanBrief({ plan }) {
      const brief = (plan.settings || []).find((r) => r.label === '简介')
      return brief && brief.value ? h('p', { className: 'hs-lead' }, brief.value) : null
    }

    /** 制作要求：一条一行，左侧强调线 */
    function Requirements({ text }) {
      const items = String(text || '').split(/\n+/).map((x) => x.replace(/^[\s\-•·\d.、]+/, '').trim()).filter(Boolean)
      if (!items.length) return null
      return h('div', { className: 'hs-req' },
        h('div', { className: 'hs-cap-label' }, '制作要求'),
        items.length === 1 ? h('p', { className: 'hs-pre' }, items[0]) : h('ul', null, ...items.map((t, i) => h('li', { key: i }, t))))
    }

    /** 从「…主色调 蓝（210）」里取色相，画一个色块 */
    const hueOf = (v) => { const m = /[（(]\s*(\d{1,3})\s*[）)]/.exec(String(v || '')); return m ? Number(m[1]) % 360 : null }

    /** 设置：内容（年代、BGM 等）和视觉风格分两组 */
    function PlanSettings({ basic, style }) {
      const content = (basic || []).filter((r) => r && r.value && r.label !== '简介')
      const visual = (style || []).filter((r) => r && r.value)
      if (!content.length && !visual.length) return null
      const value = (r) => {
        if (r.label === '配色') {
          const hue = hueOf(r.value)
          return h('span', { className: 'hs-swatch-row' },
            hue !== null ? h('i', { className: 'hs-swatch', style: { background: `hsl(${hue} 70% 45%)` } }) : null, r.value)
        }
        if (r.label === '字体' && r.value.includes('·')) {
          return h('span', { className: 'hs-chips' }, ...r.value.split('·').map((x, i) => h('span', { key: i, className: 'hs-chip-s' }, x.trim())))
        }
        return r.value
      }
      const group = (title, rows) => rows.length ? h('div', { className: 'hs-group' },
        h('div', { className: 'hs-cap-label' }, title),
        h('dl', { className: 'hs-kv' }, ...rows.flatMap((r, i) => [h('dt', { key: `t${i}` }, r.label), h('dd', { key: `d${i}` }, value(r))]))) : null
      return h('div', { className: 'hs-groups' }, group('内容', content), group('视觉风格', visual))
    }

    /** 文稿对比说明：默认只露第一句，明细折起来 */
    function Notice({ text }) {
      const t = String(text || '').trim()
      const cut = t.search(/[。；\n]/)
      // 第一句也很长时只露前 60 字
      const first = cut > 0 && cut < t.length - 1 ? t.slice(0, cut + 1) : t
      const head = first.slice(0, 60)
      const rest = head.length < t.length ? t.slice(head.length).trim() : ''
      return rest
        ? h('details', { className: 'hs-notice' }, h('summary', null, head, first.length > 60 ? '…' : '', h('span', { className: 'hs-more' }, '明细')), h('p', { className: 'hs-pre hs-muted' }, rest))
        : h('div', { className: 'hs-notice hs-muted' }, head)
    }

    /** 规划书里一个分镜（或一句）的 pinned 标记：锁定 = 用户指定的素材，花生不会换；待填 = 等用户的素材。项目不支持 pinned 时不显示 */
    function PinMarks({ x, pinned }) {
      if (!pinned) return null
      return [
        x.pinned ? h('span', { key: 'p', className: 'hs-tag lock', title: '你指定的本地素材，花生不会换掉', 'data-hs-pinned': '1' }, '本地素材') : null,
        x.toFill ? h('span', { key: 'f', className: 'hs-tag fill', title: '规划时占的位，填上素材后才能开始制作', 'data-hs-to-fill': '1' }, '待填：用户素材') : null,
      ]
    }

    /** 新版标准版的场景：按分镜列，动画分镜一行版式和要点、下面列它盖住的几句（和花生网页的「分镜N」一致） */
    function FrameScene({ s, pinned }) {
      const frames = s.frameList
      const mgFrames = frames.filter((f) => f.kind === 'motion').length
      const meta = [s.typeLabel, `${frames.length} 个分镜`, mgFrames ? `${mgFrames} 个动画分镜` : ''].filter(Boolean).join(' · ')
      return h('details', { className: 'hs-scene' },
        h('summary', null, h('b', null, `场景${s.no}  ${s.title}`), h('span', { className: 'hs-muted' }, meta)),
        h('div', { className: 'hs-scene-body' },
          s.design ? h('div', { className: 'hs-design' }, h('div', { className: 'hs-muted' }, '画面要求'), h('p', { className: 'hs-pre' }, s.design)) : null,
          h('ol', { className: 'hs-shots' }, frames.map((f) => h('li', { key: f.no, 'data-hs-frame': f.no },
            h('span', { className: 'no' }, String(f.no)),
            f.kind === 'motion'
              ? h('div', { className: 'hs-frame' },
                h('div', null, h('span', { className: 'hs-tag' }, '动画'), f.layout ? h('b', null, ` ${f.layout}`) : null, f.intent ? h('span', { className: 'hs-muted' }, `　${f.intent}`) : null,
                  f.lines.length > 1 ? h('span', { className: 'hs-muted' }, `（${f.lines.length} 句）`) : null),
                ...f.lines.map((x, i) => h('div', { key: i, className: 'hs-pre hs-frame-line' }, x)))
              : h('span', { className: 'hs-pre' }, f.lines.join(''), h(PinMarks, { x: f, pinned })))))))
    }

    function Scene({ s, pinned = false }) {
      if (s.frameList && s.frameList.length) return h(FrameScene, { s, pinned })
      const shotList = s.shotList || [{ no: '', script: s.script, mg: false }]
      const meta = [s.typeLabel, `${s.shots} 个分镜`, s.mgShots ? `${s.mgShots} 个动画分镜` : ''].filter(Boolean).join(' · ')
      return h('details', { className: 'hs-scene' },
        h('summary', null, h('b', null, `场景${s.no}  ${s.title}`), h('span', { className: 'hs-muted' }, meta)),
        h('div', { className: 'hs-scene-body' },
          s.design ? h('div', { className: 'hs-design' }, h('div', { className: 'hs-muted' }, '画面要求'), h('p', { className: 'hs-pre' }, s.design)) : null,
          s.motions && s.motions.length
            ? h('div', null, h('div', { className: 'hs-muted' }, '动画'),
              ...s.motions.map((m, i) => h('div', { key: i }, `${m.visual || '动画'}：${m.intent}`, h('span', { className: 'hs-muted' }, `（分镜 ${m.from === m.to ? m.from : `${m.from}–${m.to}`}）`))))
            : (s.mg ? h('div', null, h('div', { className: 'hs-muted' }, '动画'), h('p', { className: 'hs-pre' }, s.mg)) : null),
          h('ol', { className: 'hs-shots' }, shotList.map((x, i) => h('li', { key: i },
            h('span', { className: 'no' }, String(x.no)),
            h('span', { className: 'hs-pre' }, x.script, x.mg ? h('span', { className: 'hs-tag' }, '动画') : null, h(PinMarks, { x, pinned })))))))
    }

    function PlanView({ plan, cost, defaultOpen, pinned }) {
      const head = `规划书${plan.version ? `第 ${plan.version} 版` : ''} · ${plan.sceneCount} 个场景 · ${plan.frameCount ? `${plan.frameCount} 个分镜（${plan.shotCount} 句）` : `${plan.shotCount} 个分镜`}${plan.motionCount ? ` · ${plan.motionCount} 个动画` : ''}${plan.totalWords ? ` · 约 ${plan.totalWords} 字` : ''}`
      return h('details', { className: 'hs-sec', open: defaultOpen, 'data-hs-plan': String(plan.version || '') },
        h('summary', { style: { cursor: 'pointer', fontWeight: 600 } }, head),
        h('div', { className: 'hs-sec', style: { marginTop: 8 } },
          h(PlanBrief, { plan }),
          h('div', { className: 'hs-box' }, h(Price, { cost })),
          h(Requirements, { text: plan.requirements }),
          h(PlanSettings, { basic: plan.settings, style: plan.style || [] }),
          plan.notice ? h(Notice, { text: plan.notice }) : null,
          ...plan.scenes.map((s) => h(Scene, { key: s.no, s, pinned }))))
    }


    /**
     * 字幕叠字层：cues 是 [{ start, end, text }]（秒），at 是同一时间轴上的当前秒数，style 是 subtitleView 的开关和样式。
     * 位置、字号按导出的算法换算到画面高度（导出：字号 size/1.725、底边距 (720-size-50)/60、描边 2，单位都是 288 高的画布），
     * 只求看着和成片差不多，以导出为准。标准版按句传、工作流可以按整片传。
     */
    function SubtitleLayer({ cues, at, style }) {
      if (!style || style.on === false || !Array.isArray(cues) || !cues.length) return null
      const cue = cues.find((c) => at >= c.start && at < c.end)
      if (!cue) return null
      const size = Number(style.size) > 0 ? Number(style.size) : 42
      const unit = 100 / 288 // 288 高画布的 1 个单位 = 多少 cqh
      const em = size / 1.725 / 1.4493 // libass 的 Fontsize 是字形格高，约 1.45 倍字号
      return h('div', { className: 'hs-sub', 'aria-hidden': true },
        h('span', { style: {
          '--fs': `${(em * unit).toFixed(3)}cqh`,
          '--b': `${(Math.max(0, (720 - size - 50) / 60) * unit).toFixed(3)}cqh`,
          // 导出的描边固定 Outline=2（不看项目里存的描边粗细）
          '--o': `${(2 * unit).toFixed(3)}cqh`,
          '--c': style.color || '#FFFFFF',
          '--oc': style.outline || '#000000',
        } }, cue.text))
    }

    /** 分镜预览：每个分镜是一段已渲染的预览（画面 + 配音），按顺序连播；字幕按每句的 cues 叠在上面；整片 BGM 另用一个 <audio> 跟着总时间线放 */
    // 分镜连播：两个 <video> 叠放双缓冲。当前分镜播放时，另一个已预载好下一镜并解码出首帧；
    // 播完直接切到预载好的那个，避免换 src 带来的黑屏和重新缓冲。下方是跨分镜的总进度条。
    function ClipPlayer({ clips, vertical, motions = [], frames = null, pid, tools = null, totalCount = 0, pinned = false, bgm = null, subtitle = null }) {
      useSeekable()
      const bgmRef = useRef(null)
      // BGM 读不出来（地址失效、格式不支持）就不放了，预览照常，不报错
      const [bgmBad, setBgmBad] = useState('')
      const [idxState, setIdx] = useState(0)
      const mgRefs = useRef({})
      const [paused, setPaused] = useState(true)
      const [muted, setMuted] = useState(false)
      const [slot, setSlot] = useState(0)
      const [t, setT] = useState(0)
      const r0 = useRef(null)
      const r1 = useRef(null)
      const refs = [r0, r1]
      const playing = useRef(false)
      const seekTo = useRef(0)
      // 列表变了（制作中、改片时有的句子重做中会暂时不在列表里）：按分镜号找回正在放的那一句，不按位置跳到别的句子
      const prevList = useRef(null)
      let at = Math.min(idxState, clips.length - 1)
      const pl = prevList.current
      if (pl && pl.clips !== clips && pl.idx === idxState && pl.no !== null && pl.no !== undefined) {
        const j = clips.findIndex((c) => c.no === pl.no)
        if (j >= 0) at = j
      }
      const clip = clips[at]
      prevList.current = { clips, idx: at, no: clip ? clip.no : null }
      useEffect(() => { if (at !== idxState) setIdx(at) }, [at, idxState])
      // 这一次渲染里一律按找回的位置算（进度条、BGM、动画层、缩略图高亮），不等 setIdx 生效
      const idx = at
      const starts = []
      let total = 0
      for (const c of clips) { starts.push(total); total += Number(c.duration) || 0 }
      const load = (v, src) => {
        if (!v || !src) return
        const use = seekable(src)
        if (v.dataset.src !== use) { v.dataset.src = use; v.src = use; v.preload = 'auto'; v.load() }
      }
      useEffect(() => {
        const cur = refs[slot].current
        const buf = refs[1 - slot].current
        load(cur, clip.video)
        if (cur) {
          if (seekTo.current) { try { cur.currentTime = seekTo.current } catch {} seekTo.current = 0 }
          if (playing.current) cur.play().catch(() => { playing.current = false })
        }
        const nxt = clips[idx + 1]
        if (buf) {
          buf.pause()
          if (nxt) { load(buf, nxt.video); try { buf.currentTime = 0 } catch {} }
        }
      }, [idx, slot, clip.video])
      // 桌面版：Blob 读好时（useSeekable 会重画）把已经放上去的两个视频换成能拖的地址
      useEffect(() => {
        const cur = refs[slot].current
        swapWhenIdle(cur, clip.video, Boolean(cur && !cur.paused))
        const nxt = clips[idx + 1]
        if (nxt) swapIfReady(refs[1 - slot].current, nxt.video)
      })
      const syncVolume = (from, to) => { if (from && to) { to.volume = from.volume; to.muted = from.muted } }
      const advance = () => {
        const done = refs[slot].current
        if (done && done.duration > 0 && Number.isFinite(done.duration)) realDur.current.set(clip.video, done.duration)
        if (idx + 1 >= clips.length) { playing.current = false; setPaused(true); return }
        const cur = refs[slot].current
        const buf = refs[1 - slot].current
        syncVolume(cur, buf)
        playing.current = true
        // 预载好的那个立刻起播，再切显示，中间不经过空帧
        if (buf && buf.dataset.src === clips[idx + 1].video) buf.play().catch(() => {})
        setT(0)
        setSlot(1 - slot)
        setIdx(idx + 1)
      }
      const [pickSeq, setPickSeq] = useState(0)
      const pick = (i, offset = 0) => { setPickSeq((n) => n + 1); jump(i, offset) }
      const jump = (i, offset = 0) => {
        if (i === idx) {
          const cur = refs[slot].current
          // 桌面版：要跳到这一段中间，先换成能拖的 Blob 再跳（换好后在 loadedmetadata 里跳到 offset）
          if (cur && swapIfReady(cur, clip.video, offset)) { playing.current = true; cur.play().catch(() => {}); return }
          if (cur) { try { cur.currentTime = offset } catch {} playing.current = true; cur.play().catch(() => {}) }
          return
        }
        playing.current = true
        if (i === idx + 1 && !offset) { advance(); return }
        const cur = refs[slot].current
        if (cur) cur.pause()
        seekTo.current = offset
        setT(offset)
        setIdx(i)
      }
      const toggle = () => {
        const cur = refs[slot].current
        if (!cur) return
        if (cur.paused) { if (cur.ended || (idx === clips.length - 1 && cur.currentTime >= (cur.duration || 0) - 0.05)) { jump(0); return } playing.current = true; cur.play().catch(() => {}) }
        else cur.pause()
      }
      const barGo = (clientX, bar) => {
        // 分段宽度不严格按时长（有最小宽度和间隔）：先认按在哪一段（拖出进度条时取两头），再按段内位置找句子和秒数
        const br = bar.getBoundingClientRect()
        const x = Math.max(br.left + 1, Math.min(br.right - 1, clientX))
        const segs = [...bar.querySelectorAll('[data-hs-seg]')]
        const seg = segs.find((el) => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.right })
          || segs.reduce((best, el) => { const r = el.getBoundingClientRect(); const d = Math.min(Math.abs(x - r.left), Math.abs(x - r.right)); return !best || d < best.d ? { el, d } : best }, null)?.el
        const e = { target: seg || bar, clientX: x, currentTarget: bar }
        if (seg) {
          const own = seg.dataset.hsSeg.split(',').map(Number).filter((i) => clips[i])
          const dur = (i) => Number(clips[i].duration) || 0
          const sr = seg.getBoundingClientRect()
          let at = Math.max(0, Math.min(1, (e.clientX - sr.left) / Math.max(1, sr.width))) * own.reduce((a, i) => a + dur(i), 0)
          let k = 0
          while (k + 1 < own.length && at >= dur(own[k])) { at -= dur(own[k]); k++ }
          if (own.length) { pick(own[k], Math.max(0, at)); return }
        }
        const r = e.currentTarget.getBoundingClientRect()
        const at = Math.max(0, Math.min(total, ((e.clientX - r.left) / r.width) * total))
        let i = 0
        while (i + 1 < clips.length && starts[i + 1] <= at) i++
        pick(i, Math.max(0, at - starts[i]))
      }
      const barDrag = useDragSeek(barGo)
      // 当前分镜落在哪段动画里，以及动画应该播到第几秒（从 start_clip 开头算）
      const mg = motions.find((m) => clip.no >= m.from && clip.no <= m.to) || null
      const mgStart = mg ? (starts[clips.findIndex((c) => c.no === mg.from)] ?? starts[idx]) : 0
      const mgAt = mg ? Math.max(0, (starts[idx] || 0) + t - mgStart) : 0
      // 只让当前和下一段动画预载，其余等轮到再读（已在本地缓存，读起来很快）；同时挂太多会占满浏览器到同一主机的连接
      const nextMg = motions.filter((m) => m.from > clip.no).sort((a, b) => a.from - b.from)[0] || null
      // 所有动画都预先挂好、预载；只显示当前那段。快轮到的那段停在起始帧等着，到点直接播，不再现加载
      useEffect(() => {
        const cur = refs[slot].current
        const running = cur && !cur.paused
        for (const m of motions) {
          const v = mgRefs.current[m.id]
          if (!v) continue
          if (mg && m.id === mg.id) {
            if (cur && v.playbackRate !== cur.playbackRate) v.playbackRate = cur.playbackRate
            if (Math.abs(v.currentTime - mgAt) > 0.35) { try { v.currentTime = mgAt } catch {} }
            if (running) { if (v.paused) v.play().catch(() => {}) } else if (!v.paused) v.pause()
          } else {
            if (!v.paused) v.pause()
            if (v.currentTime > 0.05) { try { v.currentTime = 0 } catch {} }
          }
        }
      })
      const mgPlay = (on) => { const v = mg && mgRefs.current[mg.id]; if (v) { if (on) v.play().catch(() => {}); else v.pause() } }
      // 整片 BGM 跟着预览的总时间线（分镜起点按各句时长累加，和导出一致）：一起放、一起停。
      // 差得多（点进度条、点缩略图、拖动）直接跳过去；差一点（各句实际长度和时长有出入）微调倍速慢慢追，免得每换一镜跳一下
      const bgmSrc = bgm && bgm.url && bgmBad !== bgm.url ? seekable(bgm.url) : ''
      // 各句实际放了多久（视频本身的长度，常和规划里的时长差零点几秒）：BGM 按实际放过的时间走，换镜时不用追
      const realDur = useRef(new Map())
      const bgmStart = (i) => { let x = 0; for (let k = 0; k < i; k++) x += realDur.current.get(clips[k].video) ?? (Number(clips[k].duration) || 0); return x }
      const bgmSync = (force = false) => {
        const a = bgmRef.current
        if (!a || !bgmSrc) return
        const cur = refs[slot].current
        const running = Boolean(cur && !cur.paused && !cur.ended && playing.current)
        const vol = Math.max(0, Math.min(1, Number(bgm.volume) || 0))
        if (a.volume !== vol) a.volume = vol
        if (a.muted !== muted) a.muted = muted
        if (!running) { if (!a.paused) a.pause(); return }
        if (cur.duration > 0 && Number.isFinite(cur.duration)) realDur.current.set(clip.video, cur.duration)
        const want = bgmAt(bgmStart(idx) + (cur.currentTime || 0), bgm.start, a.duration || bgm.duration)
        const drift = (a.currentTime || 0) - want
        // 只在点进度条、换到别的句子、差得明显（半秒以上）时跳过去；不再调倍速去追，调倍速听起来像音乐卡了一下
        if (force || Math.abs(drift) > 0.5) { try { a.currentTime = want } catch {} }
        if (a.playbackRate !== 1) a.playbackRate = 1
        if (a.paused) a.play().catch(() => {})
      }
      useEffect(() => { bgmSync() })
      // 播到哪就让服务端把附近几镜缓存到本地（顺播、点缩略图、点进度条都会走到这里）
      useEffect(() => {
        if (!pid) return undefined
        const t = setTimeout(() => {
          fetch(`${ROUTE}/prefetch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pid, clip: clip.no }) }).catch(() => {})
        }, 150)
        return () => clearTimeout(t)
      }, [pid, clip.no])
      const mgOf = (c) => motions.find((m) => c.no >= m.from && c.no <= m.to) || null
      const thumbOf = (c) => { const m = mgOf(c); return (m && m.cover) || c.cover }
      // 新版标准版：按分镜展示（一个分镜一张缩略图、进度条按分镜分段、计数「分镜 N/总数」），播放仍按句连播
      const fr = frames && frames.length ? frames : null
      const idxOfNo = new Map(clips.map((c, i) => [c.no, i]))
      const frameIdxOfNo = new Map()
      if (fr) fr.forEach((f, fi) => f.clips.forEach((n) => frameIdxOfNo.set(n, fi)))
      const curFi = fr ? (frameIdxOfNo.has(clip.no) ? frameIdxOfNo.get(clip.no) : -1) : -1
      const curFrame = curFi >= 0 ? fr[curFi] : null
      // 分镜里已出画面的句子（制作中可能只出了一部分）
      const avail = (f) => f.clips.map((n) => idxOfNo.get(n)).filter((i) => i !== undefined)
      const mm = (x) => { const n = Math.max(0, Math.round(x)); return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}` }
      const now = (starts[idx] || 0) + t
      const vid = (k) => h('video', {
        ref: refs[k], key: k,
        className: `hs-vb${k === slot ? ' on' : ''}`,
        poster: k === slot ? clip.cover || undefined : undefined, // 素材层自己的封面；动画层盖在上面
        controls: false, playsInline: true, preload: 'auto', muted,
        onEnded: k === slot ? advance : undefined,
        onPlay: k === slot ? () => { playing.current = true; setPaused(false); mgPlay(true) } : undefined,
        onPause: k === slot ? (e) => { if (!e.currentTarget.ended) { playing.current = false; setPaused(true); mgPlay(false) } } : undefined,
        // 画面卡住缓冲时 BGM 先停，接着放时再对齐
        onWaiting: k === slot ? () => { const a = bgmRef.current; if (a && !a.paused) a.pause() } : undefined,
        onPlaying: k === slot ? () => bgmSync() : undefined,
        onSeeked: k === slot ? () => bgmSync(true) : undefined,
        onTimeUpdate: k === slot ? (e) => setT(e.currentTarget.currentTime) : undefined,
      })
      return h('div', { className: 'hs-sec' },
        h('div', { className: `hs-vbox${vertical ? ' v' : ''}`, onClick: toggle }, vid(0), vid(1),
          paused ? h('div', { className: 'hs-play' }, '▶') : null,
          ...motions.map((m) => h('video', {
            key: m.id, ref: (el) => { if (el) mgRefs.current[m.id] = el; else delete mgRefs.current[m.id] },
            className: `hs-mg${mg && mg.id === m.id ? ' on' : ''}`, src: m.video,
            muted: true, playsInline: true, preload: (mg && mg.id === m.id) || (nextMg && nextMg.id === m.id) ? 'auto' : 'none', 'aria-hidden': true,
          })),
          h(SubtitleLayer, { cues: clip.cues, at: t, style: subtitle || { on: true } })),
        bgmSrc ? h('audio', { ref: bgmRef, src: bgmSrc, preload: 'auto', 'aria-hidden': true, 'data-hs-bgm': '1', onError: () => setBgmBad(bgm.url), onLoadedMetadata: () => bgmSync(true) }) : null,
        h('div', { className: 'hs-tl', ...barDrag, title: '点击或拖动跳到这个位置' },
          fr
            ? fr.map((f, fi) => {
              const own = avail(f)
              if (!own.length) return null
              const dur = own.reduce((a, i) => a + (Number(clips[i].duration) || 0), 0)
              const done = fi < curFi
              const cur = fi === curFi
              return h('i', { key: fi, className: done ? 'done' : cur ? 'cur' : '', 'data-hs-seg': own.join(','), style: { flexGrow: Math.max(0.2, dur || 1) } },
                cur ? h('b', { style: { width: `${Math.min(100, ((now - (starts[own[0]] || 0)) / Math.max(0.1, dur || 1)) * 100)}%` } }) : null)
            })
            : clips.map((c, i) => h('i', { key: i, className: i < idx ? 'done' : i === idx ? 'cur' : '', 'data-hs-seg': String(i), style: { flexGrow: Math.max(0.2, Number(c.duration) || 1) } },
              i === idx ? h('b', { style: { width: `${Math.min(100, (t / Math.max(0.1, Number(c.duration) || 1)) * 100)}%` } }) : null))),
        h('div', { className: 'hs-ctl' },
          h('button', { className: 'hs-icon', onClick: toggle, title: paused ? '播放' : '暂停' }, paused ? '▶' : '❚❚'),
          h('button', { className: 'hs-icon', onClick: () => setMuted(!muted), title: muted ? '取消静音' : '静音' }, muted ? '🔇' : '🔊'),
          h('span', { className: 'hs-muted hs-ellipsis', style: { flex: 1 } }, fr
            ? `${mm(now)} / ${mm(total)} · 分镜 ${curFrame ? curFrame.no : '?'}/${fr.length}${curFrame && curFrame.clips.length > 1 ? `（第 ${curFrame.clips.indexOf(clip.no) + 1}/${curFrame.clips.length} 句）` : ''}${mg ? ' · ✦ 动画' : ''}`
            : `${mm(now)} / ${mm(total)} · 分镜 ${clip.no}/${Math.max(totalCount, clips.length)}${mg ? ' · ✦ 动画' : ''}`),
          tools),
        h('div', { className: 'hs-cap hs-ellipsis', title: clip.text }, clip.text),
        fr ? h(ThumbStrip, { current: curFi, follow: pickSeq }, fr.map((f, fi) => {
          const own = avail(f)
          if (!own.length) return null
          const first = clips[own[0]]
          const label = `${f.kind === 'motion' ? '✦ ' : ''}${f.no} · ${f.kind === 'motion' && f.layout ? `${f.layout} · ` : ''}${first.text}`
          // 点缩略图跳到这个分镜的第一句
          return h('button', { key: fi, className: `hs-thumb${fi === curFi ? ' on' : ''}`, onClick: () => pick(own[0]), title: own.map((i) => clips[i].text).join('\n'),
            'data-hs-idx': fi, 'data-hs-frame': f.no },
            h('img', { src: f.cover || first.cover || undefined, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onError: (e) => { if (e.currentTarget.src !== first.cover && first.cover) e.currentTarget.src = first.cover; else e.currentTarget.removeAttribute('src') } }),
            f.kind !== 'motion' ? h(OwnMark, { list: own.map((i) => clips[i]), pinned }) : null,
            h('span', null, label))
        })) :
        h(ThumbStrip, { current: idx, follow: pickSeq }, clips.map((c, i) => h('button', { key: i, className: `hs-thumb${i === idx ? ' on' : ''}`, onClick: () => pick(i), title: c.text,
          'data-hs-idx': i },
          // 被动画盖住的分镜，成片里看到的是动画，缩略图也用动画的画面（否则显示的是看不到的底层素材）
          h('img', { src: thumbOf(c) || undefined, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onError: (e) => { if (e.currentTarget.src !== c.cover && c.cover) e.currentTarget.src = c.cover; else e.currentTarget.removeAttribute('src') } }),
          !mgOf(c) ? h(OwnMark, { list: [c], pinned }) : null,
          h('span', null, `${mgOf(c) ? '✦ ' : ''}${c.no} · ${c.text}`)))))
    }

    /** 有待填的分镜时，确认按钮下说明为什么不能确认、是哪几个分镜 */
    function ConfirmNote({ toFill }) {
      if (!toFill || !toFill.length) return null
      return h('div', { className: 'hs-err', 'data-hs-to-fill': toFill.join(',') }, `${toFill.join('、')}还在等你的素材（待填），填好之前花生不能开始制作。让 agent 把素材填上，或改回交给花生检索。`)
    }

    /** 缩略图左上角：锁定的（用户指定、花生不会换）> 用了用户素材的 > 还在待填的；项目不支持 pinned 时只标用了用户素材的 */
    function OwnMark({ list, pinned = false }) {
      if (pinned && list.length && list.every((c) => c.pinned)) return h('i', { className: 'own', title: '你指定的本地素材，花生不会换掉', 'data-hs-pinned': '1' }, '本地素材')
      if (list.length && list.every((c) => c.own)) return h('i', { className: 'own', title: '这一镜用的是你的本地素材' }, '本地素材')
      if (pinned && list.some((c) => c.toFill)) return h('i', { className: 'own', title: '还在等你的素材', 'data-hs-to-fill': '1' }, '待填')
      return null
    }

    /** 缩略图横条：左右两端各一个翻页按钮，一次滚动大约一屏；到头的那一侧按钮隐藏 */
    function ThumbStrip({ children, current, follow }) {
      const ref = useRef(null)
      const manual = useRef(false)
      // 当前分镜变化时把它滚进视野。用户手动翻过页就不再跟着顺播跳回去，直到他点了缩略图或进度条（follow 变化）
      useEffect(() => { manual.current = false }, [follow])
      useEffect(() => {
        if (manual.current) return
        const p = ref.current
        const el = p && p.querySelector(`[data-hs-idx="${current}"]`)
        if (!el) return
        const l = el.offsetLeft - p.offsetLeft
        if (l < p.scrollLeft || l + el.offsetWidth > p.scrollLeft + p.clientWidth) p.scrollTo({ left: Math.max(0, l - 8), behavior: 'smooth' })
      }, [current])
      const [edge, setEdge] = useState({ left: false, right: false })
      const measure = useCallback(() => {
        const el = ref.current
        if (!el) return
        const left = el.scrollLeft > 2
        const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
        setEdge((o) => (o.left === left && o.right === right ? o : { left, right }))
      }, [])
      useEffect(() => {
        const el = ref.current
        if (!el) return undefined
        measure()
        el.addEventListener('scroll', measure, { passive: true })
        const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
        if (ro) ro.observe(el)
        return () => { el.removeEventListener('scroll', measure); if (ro) ro.disconnect() }
      }, [measure])
      const page = (dir) => {
        manual.current = true
        const el = ref.current
        if (el) el.scrollBy({ left: dir * Math.max(120, el.clientWidth - 96), behavior: 'smooth' })
      }
      return h('div', { className: 'hs-tw' },
        h('div', { className: 'hs-thumbs', ref }, children),
        edge.left ? h('button', { className: 'hs-tnav l', onClick: () => page(-1), title: '往前翻', 'aria-label': '往前翻' }, '‹') : null,
        edge.right ? h('button', { className: 'hs-tnav r', onClick: () => page(1), title: '往后翻', 'aria-label': '往后翻' }, '›') : null)
    }

    const PREVIEW_H_KEY = 'dsh-huasheng:preview-h'
    /** 预览区高度：拖底边调整，记在 localStorage，所有项目共用 */
    function usePreviewHeight() {
      const [vh, setVh] = useState(() => Number(lsGet(PREVIEW_H_KEY)) || 0)
      const [dragging, setDragging] = useState(false)
      const boxRef = useRef(null)
      const onPointerDown = (e) => {
        const box = boxRef.current
        const video = box && (box.querySelector('.hs-vbox') || box.querySelector('video'))
        if (!video) return
        e.preventDefault()
        const panel = box.closest('.hs-pb')
        const maxH = Math.max(160, (panel ? panel.clientHeight : window.innerHeight) * 0.8)
        const startY = e.clientY
        const startH = video.getBoundingClientRect().height
        let last = startH
        setDragging(true)
        const move = (ev) => {
          last = Math.round(Math.min(maxH, Math.max(120, startH + ev.clientY - startY)))
          box.style.setProperty('--hs-vh', `${last}px`)
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          setDragging(false)
          setVh(last)
          lsSet(PREVIEW_H_KEY, String(last))
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }
      const reset = () => { setVh(0); lsSet(PREVIEW_H_KEY, ''); if (boxRef.current) boxRef.current.style.removeProperty('--hs-vh') }
      const style = vh ? { '--hs-vh': `${vh}px` } : undefined
      const handle = h('div', { className: `hs-drag${dragging ? ' on' : ''}`, onPointerDown, onDoubleClick: reset, title: '上下拖动调整预览高度，双击恢复默认' })
      return { boxRef, style, handle }
    }

    /** 分镜预览的内容签名：本机媒体地址只带 k（主机 + 路径的摘要，不含会过期的签名），按它比较 */
    const bare = (u) => { try { return new URL(u, location.href).searchParams.get('k') || String(u || '') } catch { return String(u || '') } }
    const sig = (v) => [(v.clips || []).map((c) => [c.no, bare(c.video), c.duration]), (v.motions || []).map((m) => [m.id, m.from, m.to, bare(m.video)]), (v.frames || []).map((f) => [f.no, f.kind, f.clips.join(','), bare(f.cover)]), v.bgm ? [bare(v.bgm.url), v.bgm.volume, v.bgm.start, v.bgm.duration] : null, (v.clips || []).map((c) => (c.cues || []).map((q) => [q.start, q.end, q.text])), v.subtitle || null]

    function DoneView({ st, refresh }) {
      const resize = usePreviewHeight()
      const [preview, setPreview] = useState(null)
      const [err, readOk, readFail] = useReadFail() // 读分镜失败
      const [exportErr, setExportErr] = useState(null)
      const [busy, setBusy] = useState(false)
      const ex = st.exported
      // 导出好的整片只用来下载，面板照常按分镜预览、可以接着改
      const fileUrl = (ex && ex.url) || ''
      const dlUrl = fileUrl ? `${fileUrl}&dl=1` : ''
      const vertical = st.aspectRatio === '9:16'
      // 什么时候重读分镜：换项目、分镜数变、又跑了一轮（run_id 变）、一轮跑完（working 落下）。
      // 另外每分钟兜底拉一次——成片后换素材/改配音不改分镜数，网页上直接改的也不一定新开 run。
      // 读分镜有时要十几秒：正在读时不打断，读完再按最新的要求读下一次
      const rev = `${st.pid}:${st.clipCount}:${st.clipsReady}:${st.runId}:${st.working}`
      const [tick, setTick] = useState(0)
      useEffect(() => {
        const t = setInterval(() => { if (!document.hidden) setTick((n) => n + 1) }, PREVIEW_POLL_MS)
        const back = () => { if (!document.hidden) setTick((n) => n + 1) }
        document.addEventListener('visibilitychange', back)
        return () => { clearInterval(t); document.removeEventListener('visibilitychange', back) }
      }, [st.pid])
      useSerialLoad(st.pid, (current) => getJson(`${ROUTE}/preview?pid=${st.pid}`).then((v) => {
        if (!current()) return
        // 内容没变就不换对象，免得播放器重渲染打断播放
        readOk()
        setPreview((old) => (old && JSON.stringify(sig(old)) === JSON.stringify(sig(v)) ? old : v))
      }, (e) => { if (current()) readFail(e) }), [rev, tick])
      const exportNow = async () => {
        setBusy(true)
        setExportErr(null)
        try {
          await postExport(st.pid)
          refresh()
        } catch (e) {
          setExportErr({ text: zhErr(e.message), transient: e.transient === true })
        } finally {
          setBusy(false)
        }
      }
      // 导出完成后自动下载一次（每单只下一次，记在本机）
      useEffect(() => {
        if (!ex || !ex.id || !dlUrl) return
        // 写不进 localStorage 时也只下一次（重挂组件不再下）
        if (!markOnce(`dsh-huasheng:dl:${ex.id}`)) return
        const a = document.createElement('a')
        a.href = dlUrl
        a.download = ''
        document.body.appendChild(a)
        a.click()
        a.remove()
      }, [ex && ex.id, dlUrl])
      const producing = st.phase === 'producing'
      // 制作中只播已渲染好的分镜（带配音的预览）；只有原始素材的还没出画面
      const clips = preview && Array.isArray(preview.clips) ? preview.clips.filter((c) => c.video && (c.rendered || !producing)) : []
      // 控制行右侧：导出整片 / 导出进度 / 再次下载 / 已存位置
      const sameDone = ex && ex.current && dlUrl
      const tools = h('span', { className: 'hs-tools' },
        st.download ? h('span', { className: 'hs-chip', title: `已存到工作区：${st.download.path}` }, `已存 ${String(st.download.path).split('/').pop()}`) : null,
        producing ? null : ex && ex.running
          ? h('span', { className: 'hs-chip' }, `导出中 ${ex.progress || 0}%`)
          : sameDone
            ? h('a', { className: 'hs-ghost', href: dlUrl, download: '', title: '这一版已经导出过，再下载一次' }, '下载整片')
            : h('button', { className: 'hs-ghost', onClick: exportNow, disabled: busy, title: '导出带 BGM 的整片，好了自动下载；导出后可以接着改' }, busy ? '提交中…' : '导出整片'))
      return h('div', { className: 'hs-sec hs-stick', ref: resize.boxRef, style: resize.style },
        resize.handle,
        clips.length ? h(ClipPlayer, { clips, vertical, motions: (preview && preview.motions) || [], frames: (preview && preview.frames) || null, pid: st.pid, tools, totalCount: st.clipCount, pinned: st.pinnedFootage === true, bgm: (preview && preview.bgm) || null, subtitle: (preview && preview.subtitle) || null })
          : h('div', { className: 'hs-muted' }, err ? '' : !preview ? '读取分镜中…' : producing ? '分镜还在渲染' : '没有可播放的分镜'),
        exportFailLine(exportErr, ex, '导出失败：'),
        failLine(err, '分镜读取失败：'))
    }

    const BY = { agent: '你的 agent', panel: '你（在面板上确认）' }
    const fmtTime = (sec) => { try { return sec ? new Date(sec * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '' } catch { return '' } }

    function ChatRun({ r }) {
      const who = BY[r.by] || '发给花生'
      return h('div', { className: 'hs-chat-run' },
        h('div', { className: 'hs-chat-me' },
          h('div', { className: 'hs-muted' }, `${who}${r.first ? ' · 新建项目' : ''}　${fmtTime(r.at)}`),
          r.first ? h(React.Fragment, null,
            r.script ? h('details', null, h('summary', { style: { cursor: 'pointer' } }, `口播文稿（${r.script.length} 字）`), h('p', { className: 'hs-pre' }, r.script)) : null,
            r.preference ? h('div', null, h('div', { className: 'hs-muted' }, '制作要求'), h('p', { className: 'hs-pre' }, r.preference)) : null,
            [r.projectType, r.voice].filter(Boolean).length ? h('div', { className: 'hs-muted' }, [r.projectType, r.voice && `音色 ${r.voice}`].filter(Boolean).join(' · ')) : null,
            r.text ? h('p', { className: 'hs-pre' }, r.text) : null)
            : h('p', { className: 'hs-pre' }, r.text || '（无文字）')),
        h('div', { className: 'hs-chat-hs' },
          h('div', { className: 'hs-muted' }, `花生 agent${r.cost ? ` · 本轮 ${r.cost} 花生米` : ''}`),
          ...r.replies.map((t, i) => h('p', { key: `r${i}`, className: 'hs-pre' }, t)),
          r.asks.length ? h('div', null, h('div', { className: 'hs-muted' }, '提问'),
            h('ol', { className: 'hs-q' }, r.asks.map((q, i) => h('li', { key: i }, h('span', { className: 'hs-pre' }, q.question),
              q.options.length ? h('div', { className: 'hs-muted' }, `选项：${q.options.join(' / ')}`) : null)))) : null,
          r.planVersion ? h('button', { className: 'hs-jump', onClick: (e) => jumpToPlan(e.currentTarget, r.planVersion), title: '跳到上方的规划书' }, `→ 给出规划书第 ${r.planVersion} 版，点击查看`) : null,
          r.error ? h('div', { className: 'hs-err' }, `出错：${r.error}`) : null,
          !r.ended ? h('div', { className: 'hs-muted' }, '处理中…') : null,
          r.ended && !r.replies.length && !r.asks.length && !r.planVersion && !r.error ? h('div', { className: 'hs-muted' }, '（没有文字回复）') : null))
    }

    /** 与花生的对话：花生侧对话历史（含在花生官网直接发的消息），新的在下面 */
    /** 对话里「给出规划书第 N 版」→ 展开上方规划书并滚过去（让开顶部固定的预览区），短暂高亮 */
    function jumpToPlan(from, version) {
      const panel = from.closest('[data-hs-panel]')
      const plan = panel && panel.querySelector('details[data-hs-plan]')
      if (!plan) return
      plan.open = true
      const pb = plan.closest('.hs-pb')
      const stick = pb && pb.querySelector('.hs-stick')
      if (pb) {
        const offset = (stick ? stick.getBoundingClientRect().height : 0) + 8
        const top = pb.scrollTop + plan.getBoundingClientRect().top - pb.getBoundingClientRect().top - offset
        pb.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
      }
      const cur = Number(plan.dataset.hsPlan) || 0
      plan.dataset.hsNote = cur && version && cur !== Number(version) ? `这是第 ${version} 版，面板显示的是最新的第 ${cur} 版` : ''
      plan.classList.remove('hs-flash')
      void plan.offsetWidth
      plan.classList.add('hs-flash')
      setTimeout(() => { plan.classList.remove('hs-flash'); plan.dataset.hsNote = '' }, 2200)
    }

    /** 你的 agent 直接调 hs 改的一项（不经过花生对话） */
    const EXPORT_STATUS = { running: '导出中…', done: '已导出', failed: '导出失败' }
    function ActionRow({ a }) {
      if (a.kind === 'export') {
        return h('div', { className: 'hs-act' },
          h('div', { className: 'hs-muted' }, `你　${fmtTime(a.at)}`),
          h('div', null, '导出整片（存档）', h('span', { className: a.status === 'failed' && !a.transient ? 'hs-err' : 'hs-muted' }, `　${a.status === 'failed' && a.transient ? '没完成' : EXPORT_STATUS[a.status] || ''}`)),
          a.status === 'failed' && a.note ? h('div', { className: 'hs-muted' }, a.note) : null)
      }
      return h('div', { className: 'hs-act' },
        h('div', { className: 'hs-muted' }, `你的 agent 直接操作　${fmtTime(a.at)}`),
        h('div', null, h('span', { className: a.ok ? '' : 'hs-err' }, a.label), a.ok ? null : h('span', { className: 'hs-err' }, '（失败）')),
        !a.ok && a.note ? h('div', { className: 'hs-muted' }, a.note) : null)
    }

    function ChatView({ pid, refreshKey, open = false }) {
      const [actions, setActions] = useState([])
      const exports = actions.filter((x) => x.kind === 'export').length
      const edits = actions.length - exports
      const [runs, setRuns] = useState([])
      const [hasMore, setHasMore] = useState(false)
      const [err, readOk, readFail] = useReadFail()
      const [loading, setLoading] = useState(false)
      const olderLoaded = useRef(false)
      // 最新一轮还在跑时，回复会陆续出来：每 10 秒重读一次（页面在后台时不读；正在读时不打断）
      const [tick, setTick] = useState(0)
      const running = runs.length > 0 && !runs[runs.length - 1].ended
      // 面板顶上的状态读这里的花生最新一句，不另外轮询
      useEffect(() => { publishChat(pid, runs) }, [pid, runs])
      useEffect(() => {
        if (!running) return undefined
        const t = setInterval(() => { if (!document.hidden) setTick((n) => n + 1) }, 10000)
        return () => clearInterval(t)
      }, [running, pid])
      // 读失败后的重试只留一个定时器，卸下时清掉；连续失败逐次放慢，页面在后台时等到切回来再读
      const retry = useRef({ t: null, n: 0 })
      useEffect(() => () => { clearTimeout(retry.current.t); if (retry.current.off) retry.current.off() }, [])
      useSerialLoad(pid, (current) => getJson(`${ROUTE}/chat?pid=${pid}`).then((v) => {
          if (!current()) return
          retry.current.n = 0
          readOk()
          // 只刷新最新一页；已加载的更早轮次保留
          if (!olderLoaded.current) setHasMore(v.hasMore)
          setActions((old) => mergeActions(old, v.actions))
          setRuns((old) => {
            const ids = new Set(v.runs.map((r) => r.runId))
            const keep = olderLoaded.current ? old.filter((r) => !ids.has(r.runId) && (!v.runs.length || r.at <= v.runs[0].at)) : []
            return [...keep, ...v.runs]
          })
        }, (e) => {
          if (!current()) return
          readFail(e)
          // 暂时读不到：过一会儿再读（还在跑的那一轮本来就每 10 秒读）；没登录的等用户登录
          if (!e.login && !running) {
            clearTimeout(retry.current.t)
            const wait = Math.min(RETRY_MS * 2 ** Math.min(retry.current.n, 3), 120_000)
            retry.current.n += 1
            retry.current.t = setTimeout(() => {
              if (!document.hidden) { setTick((n) => n + 1); return }
              // 页面在后台：等切回来再读一次
              const back = () => { if (document.hidden) return; document.removeEventListener('visibilitychange', back); setTick((n) => n + 1) }
              document.addEventListener('visibilitychange', back)
              retry.current.off = () => document.removeEventListener('visibilitychange', back)
            }, wait)
          }
        }), [pid, refreshKey, tick])
      const more = () => {
        if (!runs.length) return
        setLoading(true)
        getJson(`${ROUTE}/chat?pid=${pid}&before=${encodeURIComponent(runs[0].runId)}`).then((v) => {
          olderLoaded.current = true
          setRuns((old) => { const ids = new Set(old.map((r) => r.runId)); return [...v.runs.filter((r) => !ids.has(r.runId)), ...old] })
          setActions((old) => mergeActions(old, v.actions))
          setHasMore(v.hasMore)
        }, (e) => readFail(e)).finally(() => setLoading(false))
      }
      return h('details', { className: 'hs-sec', open },
        h('summary', { style: { cursor: 'pointer', fontWeight: 600 } }, `与花生的对话${runs.length ? `（${[`${runs.length} 轮${hasMore ? '+' : ''}`, edits ? `${edits} 次直接操作` : '', exports ? `${exports} 次导出` : ''].filter(Boolean).join('，')}）` : ''}`),
        h('div', { className: 'hs-sec', style: { marginTop: 8 } },
          hasMore ? h('button', { className: 'hs-ghost', style: { alignSelf: 'flex-start' }, onClick: more, disabled: loading }, loading ? '加载中…' : '加载更早的对话') : null,
          failLine(err, '对话读取失败：'),
          !runs.length && !err ? h('div', { className: 'hs-muted' }, '读取中…') : null,
          // 对话轮次和直接操作按时间排在一起
          ...[...runs.map((r) => ({ at: r.at, r })), ...actions.map((a) => ({ at: a.at, a }))]
            .sort((x, y) => x.at - y.at)
            .map((x) => (x.r ? h(ChatRun, { key: x.r.runId, r: x.r }) : h(ActionRow, { key: `a${x.a.at}:${x.a.label}`, a: x.a })))))
    }
    const mergeActions = (old, add) => {
      const seen = new Set(old.map((a) => `${a.at}:${a.label}`))
      return [...old, ...(Array.isArray(add) ? add : []).filter((a) => !seen.has(`${a.at}:${a.label}`))]
    }

    /** 面板发给 agent 的通知走插件（收起成一行；agent 在跑时附在它下一次 hs 结果后，不另发消息） */
    function postNotice(body) {
      fetch(`${ROUTE}/notice`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-huasheng': 'notice-by-human' }, body: JSON.stringify(body) })
        .then((r) => { if (!r.ok) console.warn('[dsh-huasheng] 通知 agent 失败', r.status) }, (e) => console.warn('[dsh-huasheng] 通知 agent 失败', e && e.message))
    }

    /** 旧版 dsh（插件拿不到 agent）时的兜底：当成一条消息发进对话 */
    function notifyAgent(sessionId, text) {
      try {
        const scoped = sessionsService && sessionsService.scope(sessionId)
        const conversation = scoped && scoped.get('conversation')
        if (conversation) conversation.send(text).catch((e) => console.warn('[dsh-huasheng] 通知 agent 失败', e && e.message))
      } catch (e) {
        console.warn('[dsh-huasheng] 通知 agent 失败', e && e.message)
      }
    }

    /** 确认请求最多发几次（读状态慢、正在确认时稍后再来） */
    const CONFIRM_TRIES = 8
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

    /**
     * 面板确认。服务端读状态慢（pending）或另一次确认还在跑（busy）时，按钮保持「确认中…」，
     * 隔几秒重读状态：已经开工就算确认成了，不再发；还在等确认才再发一次。
     * 发出去了但不知道结果（unknown、网络断了）时只重读状态，不再发确认，免得重复确认
     */
    function useConfirm(pid, planHash, point, sessionId, setBusy, setMsg, after) {
      return useCallback(async () => {
        setBusy(true)
        setMsg(null)
        // 服务端能用 dsh 的插件通知告诉 agent 时（notified）就不再发；不能时退回发一条消息，写明是面板自动发的、不是用户说的
        const success = (v) => {
          markConfirmed(sessionId, pid, planHash)
          setMsg({ ok: true, text: '已确认，花生开始制作。' })
          if (!(v && v.notified)) notifyAgent(sessionId, `[花生面板自动通知，不是用户输入] 用户已在右侧花生面板确认项目 ${pid} 的规划书并付费，花生开始制作。用 hs_read wait 跟进；成片后按用户之前的要求处理，用户没要成片文件就不用导出。`)
        }
        /** 重读状态：开工了 = 'done'；还在等这一版确认 = 'waiting'；读不到 = null；其他情况抛错 */
        const recheck = async () => {
          const s = await getJson(`${ROUTE}/session?sid=${encodeURIComponent(sessionId)}&pid=${encodeURIComponent(pid)}`).catch(() => null)
          if (!s || s.pid !== pid) return null
          if (s.phase === 'producing' || s.phase === 'done' || (s.cost && s.cost.confirmed)) return 'done'
          if (s.plan && s.plan.planHash !== planHash) throw new Error('规划书已更新，请看最新一版后再确认')
          if (s.phase !== 'awaiting_confirm') throw new Error(`规划书现在不能确认（${PHASE_ZH_CLIENT[s.phase] || "状态变了"}），请看面板上的最新状态`)
          return 'waiting'
        }
        try {
          let sent = false // 有一次确认可能已经发到花生了：之后只重读状态
          for (let i = 0; i < CONFIRM_TRIES; i++) {
            let r = null
            let v = {}
            if (!sent) {
              try {
                r = await fetch(`${ROUTE}/confirm`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', 'x-dsh-huasheng': 'confirm-by-human' },
                  body: JSON.stringify({ pid, planHash, point, sid: sessionId }),
                })
                v = await r.json().catch(() => ({}))
              } catch (e) {
                v = { error: e.message, unknown: true }
              }
              if (r && r.ok && v.ok) return success(v)
              // transient（限流、超时这类）：说不准发没发到花生，按「结果不确定」只重读状态，不重发
              if (v.unknown || v.transient) sent = true
              else if (!v.pending && !v.busy) {
                // 还有待填的分镜：转告 agent（服务端没能用插件通知送到时）
                if ((v.toFill || v.code === 'footage_to_fill') && !v.notified) notifyAgent(sessionId, `[花生面板自动通知，不是用户输入] 用户在右侧花生面板点了确认，但项目 ${pid} 没能开始制作：${zhErr(v.error)}。把待填的分镜填上素材（或改回交给花生检索），规划书更新后告诉用户，请用户再去面板确认。`)
                throw new Error(zhErr(v.error))
              }
            }
            setMsg({ wait: true, text: sent ? '确认结果还没读到，正在重新读取状态…' : v.busy ? '正在确认，请稍候…' : '读取最新状态较慢，还没开始确认，正在重试…' })
            await sleep(3000)
            const now = await recheck()
            if (now === 'done') return success()
          }
          throw new Error(sent ? '确认结果还不确定，请稍后看面板状态，别重复确认' : '花生这会儿太忙，请稍后再试')
        } catch (e) {
          setMsg({ ok: false, text: `确认失败：${zhErr(e.message)}` })
        } finally {
          setBusy(false)
          if (after) after()
        }
      }, [pid, planHash, point, sessionId])
    }

    // ---------- 右侧花生面板 ----------
    /** 面板空状态的一句免问询支付设置 */
    function autoPayLine(p) {
      return p.enabled ? `免问询支付已开启：${p.limit} 花生米内 agent 直接付，超过先问你。想关掉或改额度，在左侧栏「花生AI」首页改。` : '免问询支付已关闭：花钱前 agent 都会先问你。想打开，在左侧栏「花生AI」首页改。'
    }


    // ---------- Flow 项目：MCP Apps 卡片宿主 ----------
    // Flow 制作中打开的卡片（规划书、选图卡、审片卡…）是作者写的 HTML，放进隔离 iframe（只允许脚本、不同源）原样运行。
    // 宿主这一侧按 MCP Apps（2026-01-26）回应卡片：ui/initialize、补发工具的输入和结果、尺寸、全屏，
    // 卡片调自己服务端的工具 / 读资源 / 给 Flow 发消息都经插件服务端交给 hs 转发到花生云端。做法同花生网页 McpViewHost。
    const CARD_PROTOCOL = '2026-01-26'
    const CARD_STYLE_VARS = {
      '--color-background-primary': '#141414', '--color-background-secondary': 'rgba(255,255,255,0.04)', '--color-background-tertiary': 'rgba(255,255,255,0.08)',
      '--color-text-primary': 'rgba(255,255,255,0.9)', '--color-text-secondary': 'rgba(255,255,255,0.65)', '--color-text-tertiary': 'rgba(255,255,255,0.4)',
      '--color-text-danger': 'rgba(248,113,113,0.85)', '--color-border-primary': 'rgba(255,255,255,0.12)', '--color-border-secondary': 'rgba(255,255,255,0.08)',
      '--font-sans': 'PingFang SC, -apple-system, BlinkMacSystemFont, "Helvetica Neue", "Microsoft YaHei", sans-serif', '--font-mono': 'ui-monospace, SFMono-Regular, Menlo, monospace',
      '--font-text-md-size': '14px', '--font-text-md-line-height': '22px', '--font-text-sm-size': '12px', '--font-text-sm-line-height': '18px',
      '--font-weight-normal': '400', '--font-weight-medium': '500', '--border-radius-sm': '6px', '--border-radius-md': '8px', '--border-radius-lg': '12px',
    }
    const GESTURE_MS = 15_000
    const templates = new Map() // `${pid}:${view}` → Promise<{ html }>
    // 卡片给 Flow agent 的上下文（ui/update-model-context）：每张卡只留最新一份，附在下一条从卡片发出的消息里
    const modelContexts = new Map() // pid → Map(view → { view_id, content?, structured_content? })

    async function cardPost(path, body) {
      const r = await fetch(`${ROUTE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-huasheng': 'card-by-human' }, body: JSON.stringify(body) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw Object.assign(new Error(zhErr(j.error || `HTTP ${r.status}`)), { expired: j.expired === true, transient: j.transient === true, login: j.login === true, unknown: j.unknown === true })
      return j
    }
    function loadTemplate(pid, view) {
      const k = `${pid}:${view.id}`
      if (!templates.has(k)) {
        const p = cardPost('/flow/template', { pid, view: view.id, uri: view.uri })
        p.catch(() => templates.delete(k))
        templates.set(k, p)
      }
      return templates.get(k)
    }
    const uid = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
    const blocksText = (blocks) => (Array.isArray(blocks) ? blocks : []).filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()

    /** 一张卡片：模板读好后挂 iframe，接上 postMessage 的 JSON-RPC */
    function CardFrame({ pid, view, onSent }) {
      const frameRef = useRef(null)
      const wrapRef = useRef(null)
      const [tpl, setTpl] = useState(null)
      const [err, setErr] = useState('')
      const [loadErr, , loadFail] = useReadFail()
      const [retry, setRetry] = useState(0)
      const [expired, setExpired] = useState(false)
      const [height, setHeight] = useState(160)
      const viewRef = useRef(view)
      viewRef.current = view
      // 卡片的消息处理在模板读好时接上一次：回调要取最新的（面板这时读到的卡片和对话）
      const onSentRef = useRef(onSent)
      onSentRef.current = onSent
      const ready = useRef(false)
      const sent = useRef({ input: '', result: '', cancelled: '' })

      useEffect(() => {
        let alive = true
        let timer = null
        loadTemplate(pid, view).then((t) => { if (alive) setTpl(t) }, (e) => {
          if (!alive) return
          if (e.expired === true) { setErr(String(e.message || e)); setExpired(true); return }
          loadFail(e)
          // 暂时读不到：过一会儿再读，卡片位置照旧显示「加载中」；没登录的等用户登录
          if (!e.login) timer = setTimeout(() => setRetry((n) => n + 1), RETRY_MS)
        })
        return () => { alive = false; if (timer) clearTimeout(timer) }
      }, [pid, view.id, retry])

      // 卡片最高到面板的可见高度：规划书这类长卡片在里面自己滚动，底部的保存 / 确认按钮始终看得到
      const maxH = () => {
        const pane = wrapRef.current && wrapRef.current.closest('.hs-pb')
        const visible = pane ? pane.clientHeight - 24 : Math.round(window.innerHeight * 0.8)
        return Math.max(320, visible)
      }
      const dims = () => ({ width: wrapRef.current ? Math.round(wrapRef.current.clientWidth) : 360, maxHeight: maxH() })
      const hostContext = () => ({
        toolInfo: { id: viewRef.current.toolCallId, tool: { name: viewRef.current.tool.name, title: viewRef.current.tool.title, inputSchema: { type: 'object' } } },
        theme: 'dark',
        locale: viewRef.current.locale,
        timeZone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined } })(),
        // 只给 inline：面板就是卡片的地方。规划书这类卡片在宿主不给全屏时会就地展开整页（编辑和保存按钮都在里面）
        displayMode: 'inline',
        availableDisplayModes: ['inline'],
        containerDimensions: dims(),
        platform: 'web',
        styles: { variables: CARD_STYLE_VARS },
      })
      const post = (msg) => { const w = frameRef.current && frameRef.current.contentWindow; if (w) w.postMessage({ jsonrpc: '2.0', ...msg }, '*') }
      const notify = (method, params) => post({ method, params })
      /** 工具的输入、结果、取消：内容变了才补发（重新挂载、轮询读到新结果时） */
      const flush = () => {
        if (!ready.current) return
        const v = viewRef.current
        const inp = v.input ? JSON.stringify(v.input) : ''
        if (inp && inp !== sent.current.input) { sent.current.input = inp; notify('ui/notifications/tool-input', { arguments: v.input }) }
        const res = v.result ? JSON.stringify(v.result) : ''
        if (res && res !== sent.current.result) { sent.current.result = res; notify('ui/notifications/tool-result', v.result) }
        const can = v.cancelled ? JSON.stringify(v.cancelled) : ''
        if (can && can !== sent.current.cancelled) { sent.current.cancelled = can; notify('ui/notifications/tool-cancelled', { reason: v.cancelled.reason }) }
      }
      useEffect(flush, [view.input, view.result, view.cancelled])

      // 「用户刚在卡片里操作过」：替用户发消息会开新一轮、扣花生米，只接受用户点进卡片后 15 秒内的（同花生网页 viewGesture）
      const gestureAt = useRef(-Infinity)
      const clickedNow = () => document.hasFocus() && document.activeElement === frameRef.current && navigator.userActivation && navigator.userActivation.isActive === true
      useEffect(() => {
        const onBlur = () => setTimeout(() => { if (document.activeElement === frameRef.current) gestureAt.current = Date.now() }, 0)
        window.addEventListener('blur', onBlur)
        return () => window.removeEventListener('blur', onBlur)
      }, [])
      const gestureActive = () => Date.now() - gestureAt.current < GESTURE_MS || clickedNow()

      useEffect(() => {
        if (!tpl) return
        ready.current = false
        sent.current = { input: '', result: '', cancelled: '' }
        const reply = (id, result) => post({ id, result })
        const fail = (id, code, message) => post({ id, error: { code, message } })
        async function callTool(params) {
          const callId = uid()
          const deadline = Date.now() + 10.5 * 60_000
          for (;;) {
            const r = await cardPost('/flow/call', { pid, view: viewRef.current.id, name: String(params && params.name || ''), arguments: (params && params.arguments) || {}, callId })
            if (r.status === 'done') return r.result || { content: [] }
            if (Date.now() > deadline) throw new Error('卡片的这次操作超过 10 分钟还没做完')
          }
        }
        async function onRequest(m) {
          const p = m.params || {}
          switch (m.method) {
            case 'ui/initialize':
              return { protocolVersion: CARD_PROTOCOL, hostInfo: { name: 'dsh-huasheng', version: '1' },
                hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {}, logging: {}, updateModelContext: { text: {}, structuredContent: {} }, message: { text: {} } },
                hostContext: hostContext() }
            case 'ping': return {}
            case 'tools/call':
              // 卡片因用户这次点击调工具：重新开一个「刚操作过」的窗口，之后它替用户发的消息才放行
              if (clickedNow()) gestureAt.current = Date.now()
              try { return await callTool(p) } catch (e) { return { isError: true, content: [{ type: 'text', text: String(e.message || e) }] } }
            case 'resources/read': case 'resources/list': case 'resources/templates/list': case 'tools/list': {
              const r = await cardPost('/flow/rpc', { pid, view: viewRef.current.id, method: m.method, params: p })
              if (r.error) throw Object.assign(new Error(String(r.error.message || 'failed')), { code: r.error.code })
              return r.result
            }
            case 'ui/message': {
              const text = blocksText(p.content)
              if (!text || !gestureActive()) return { isError: true }
              const ctx = modelContexts.get(pid)
              const contexts = ctx ? [...ctx.values()] : []
              await cardPost('/flow/message', { pid, view: viewRef.current.id, text, contexts })
              modelContexts.delete(pid)
              if (onSentRef.current) onSentRef.current(text)
              return {}
            }
            case 'ui/update-model-context': {
              const m2 = modelContexts.get(pid) || new Map()
              m2.set(viewRef.current.id, { view_id: viewRef.current.id, ...(Array.isArray(p.content) && p.content.length ? { content: p.content } : {}), ...(p.structuredContent ? { structured_content: p.structuredContent } : {}) })
              while (m2.size > 10) m2.delete(m2.keys().next().value)
              modelContexts.set(pid, m2)
              return {}
            }
            case 'ui/open-link': {
              let ok = false
              try { const u = new URL(String(p.url || '')); ok = u.protocol === 'http:' || u.protocol === 'https:' } catch {}
              if (ok) window.open(String(p.url), '_blank', 'noopener,noreferrer')
              return ok ? {} : { isError: true }
            }
            case 'ui/request-display-mode': return { mode: 'inline' }
            case 'ui/resource-teardown': return {}
            default: { const e = new Error(`宿主不支持 ${m.method}`); e.code = -32601; throw e }
          }
        }
        function onMessage(e) {
          if (!frameRef.current || e.source !== frameRef.current.contentWindow) return
          const m = e.data
          if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return
          if (m.id === undefined || m.id === null) {
            if (m.method === 'ui/notifications/initialized') { ready.current = true; flush() }
            else if (m.method === 'ui/notifications/size-changed') { const hh = Number(m.params && m.params.height); if (hh > 0) setHeight(Math.min(Math.ceil(hh), 20000)) }
            return
          }
          onRequest(m).then((r) => reply(m.id, r === undefined ? {} : r), (err2) => fail(m.id, Number(err2.code) || -32603, String(err2.message || err2)))
        }
        window.addEventListener('message', onMessage)
        // 模板写进 srcdoc 前接好监听，免得漏掉卡片的 ui/initialize
        const f = frameRef.current
        if (f) f.srcdoc = tpl.html
        // 卡片加载完后又发生的导航（卡片自己跳走）：断开，不再给它转发任何东西
        let loads = 0
        const onLoad = () => { loads++; if (loads > 1) { window.removeEventListener('message', onMessage); setErr('卡片跳转到了别的页面，已断开') } }
        if (f) f.addEventListener('load', onLoad)
        return () => { window.removeEventListener('message', onMessage); if (f) f.removeEventListener('load', onLoad) }
      }, [tpl])

      useEffect(() => {
        const el = wrapRef.current
        if (!el || typeof ResizeObserver === 'undefined') return
        let last = 0
        const ro = new ResizeObserver(() => { const w = el.clientWidth; if (ready.current && Math.abs(w - last) > 2) { last = w; notify('ui/notifications/host-context-changed', { containerDimensions: dims() }) } })
        ro.observe(el)
        return () => ro.disconnect()
      }, [tpl])
      const off = Boolean(view.cancelled)
      // 卡片自己有标题，外面不再加一行标题栏
      return h('div', { ref: wrapRef, className: `hs-card${off ? ' off' : ''}`, 'data-hs-view': view.id, title: off ? '这张卡片已取消' : undefined },
        err ? h('div', { className: 'hs-card-msg' }, expired ? '已失效：花生空闲一段时间后会回收这张卡片，之后新出的卡片才能操作。' : `卡片加载不了：${err}`) : null,
        !tpl && !err && loadErr ? h('div', { className: 'hs-card-msg', 'data-hs-fail': loadErr.calm ? 'calm' : 'error' }, loadErr.calm ? loadErr.text : `卡片加载不了：${loadErr.text}`) : null,
        !tpl && !err && !loadErr ? h('div', { className: 'hs-card-msg' }, '卡片加载中…') : null,
        tpl ? h('iframe', { ref: frameRef, title: view.tool.title || '卡片', sandbox: 'allow-scripts', referrerPolicy: 'no-referrer', allow: 'clipboard-write',
          style: { height: Math.min(height, maxH()) } }) : null)
    }

    /** Flow 项目的卡片列表：最后一轮打开的卡片展开，更早的折叠（展开才加载） */
    /** 用户在面板上替工作流拍了板（卡片上确认 / 提交，或回答了花生的问题）：告诉 dsh agent，让它接着跟进 */
    const clip = (t, n = 200) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n)}…` : x }
    // 用户在面板上连着操作几下（选风格、确认、再确认）只发一条：最后一次操作后等 20 秒没有新操作再发，内容合在一起。
    // 每次都发的话，agent 还在跑时发的通知会排进队列，之后一条条触发空回复
    const flowNotices = new Map() // `${sid}:${pid}` → { timer, items }
    function notifyFlowAction(sid, pid, what) {
      if (!sid) return
      const k = `${sid}:${pid}`
      const cur = flowNotices.get(k) || { timer: null, items: [] }
      if (cur.timer) clearTimeout(cur.timer)
      cur.items.push(what)
      cur.timer = setTimeout(() => {
        flowNotices.delete(k)
        const all = cur.items.length > 1 ? `先后${cur.items.map((x, i) => `（${i + 1}）${x}`).join('；')}` : cur.items[0]
        sendFlowNotice(sid, pid, all)
      }, 20_000)
      flowNotices.set(k, cur)
    }
    function sendFlowNotice(sid, pid, what) {
      postNotice({ sid, pid, kind: 'card', what })
    }

    /** 工作流明显超支（累计花费超过预估上限两倍多）：一行提示 + 「叫花生停下」。不弹窗、不自动停，点了交给 agent 去停 */
    function Overspend({ st, sid }) {
      const [sent, setSent] = useState(false)
      const how = `超过预估（${st.spend.over.perMin && st.spend.over.minutes ? `每分钟约 ${st.spend.over.perMin}，按成片 ${st.spend.over.minutes} 分钟算` : ''}约 ${st.spend.over.est}）两倍多`
      // 花生已经不在干活（成片了、出错了、在等你）：叫停没意义，只如实说一句花了多少
      const busy = activity(st, null).kind === 'working'
      if (!busy) return h('div', { className: 'hs-spend hs-over', 'data-hs-over': '1' }, h('span', null, `这条一共花了 ${st.spend.total} 花生米，${how}。`))
      return h('div', { className: 'hs-spend hs-over', 'data-hs-over': '1' },
        h('span', null, `已花 ${st.spend.total} 花生米，${how}，花生可能在反复重做。`),
        sent ? h('span', { className: 'hs-muted' }, ' 已让 agent 叫花生停下')
          : h('button', { className: 'hs-btn hs-btn-sm', disabled: !sid, onClick: () => {
            setSent(true)
            postNotice({ sid, pid: st.pid, kind: 'stop', total: st.spend.total, est: st.spend.over.est })
          } }, '叫花生停下'))
    }

    // ---------- 卡片提交后：卡片收成一行，面板顶上的状态算「花生正在制作」 ----------
    // 花生的最新回复取自「与花生的对话」已经在读的 /chat（ChatView 读到就放进来），不另外轮询
    const chatByPid = new Map() // pid → runs
    const chatSubs = new Set()
    function publishChat(pid, runs) {
      chatByPid.set(pid, runs)
      for (const f of chatSubs) { try { f(pid) } catch {} }
    }
    function useChatRuns(pid) {
      const [runs, setRuns] = useState(() => chatByPid.get(pid) || [])
      useEffect(() => {
        const f = (p) => { if (p === pid) setRuns(chatByPid.get(pid) || []) }
        chatSubs.add(f)
        f(pid)
        return () => { chatSubs.delete(f) }
      }, [pid])
      return runs
    }
    const CARD_OPENED_REPLY = '（在右侧打开了一张卡片）'
    /** 对话读到哪了：提交那一刻记下，之后只认这以后花生说的话 */
    function chatMark(runs) {
      const list = Array.isArray(runs) ? runs : []
      return { runIds: list.map((r) => r.runId), replies: list.length ? list[list.length - 1].replies.length : 0 }
    }
    /** 提交之后花生说的最后一句（没有就是空）；在右侧开卡片那句不算 */
    function replySince(runs, mark) {
      const list = Array.isArray(runs) ? runs : []
      const last = list[list.length - 1]
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i]
        const known = mark.runIds.includes(r.runId)
        // 提交时已有的那几轮：只有最后一轮可能接着说，且只认提交后新出的句子
        if (known && r !== last) break
        const fresh = known ? r.replies.slice(mark.replies) : r.replies
        const t = [...fresh].reverse().find((x) => x && x.trim() && x !== CARD_OPENED_REPLY)
        if (t) return t
        if (known) break
      }
      return ''
    }
    /** 花生说了要多久（「大约 3 分钟」「预计 3～5 分钟」）：返回「约 3 分钟」；没说就是空 */
    function etaHint(text) {
      const t = String(text || '')
      const m = t.match(/(?:大约|大概|预计|估计|约|需要|要)\s*(\d+(?:\.\d+)?(?:\s*[~～\-–—到至]\s*\d+(?:\.\d+)?)?|[一二两三四五六七八九十半]+)\s*(分钟|秒钟?|个?小时)/)
        // 没说「大约」的区间（「20–30 分钟」）也是在说要多久；单说「3 分钟」可能是别的意思，不算
        || t.match(/()(\d+(?:\.\d+)?\s*[~～\-–—到至]\s*\d+(?:\.\d+)?)\s*(分钟|个?小时)/)
      if (!m) return ''
      if (m[1] === '') m.splice(1, 1)
      const n = m[1].replace(/\s*[~～\-–—到至]\s*/, '～')
      return /\d/.test(n) ? `约 ${n} ${m[2]}` : `约${n}${m[2]}`
    }
    const fmtElapsed = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒` }
    /**
     * 卡片提交后算「花生在做」的那段时间还算不算：新开了卡片、成片、出错，或花生动起来后又停下（等你回复、提问）就不算了（返回 null）；
     * 花生还没动起来时（提交后状态还没读到）照旧算，两分钟还没读到花生动起来也不算了
     */
    function actedStep(acted, { views, phase, working, runs, now = Date.now() }) {
      if (!acted) return null
      if (phase === 'done' || phase === 'failed') return null
      if ((views || []).some((v) => !v.cancelled && !acted.viewIds.includes(v.id))) return null
      const list = Array.isArray(runs) ? runs : []
      const last = list[list.length - 1]
      const newRunEnded = Boolean(last && !acted.mark.runIds.includes(last.runId) && last.ended)
      if (!working && (acted.sawWorking || newRunEnded)) return null
      if (!working && !acted.sawWorking && now - acted.at > ACTED_WAIT_MS) return null
      return working && !acted.sawWorking ? { ...acted, sawWorking: true } : acted
    }
    const ACTED_WAIT_MS = 120_000
    // 提交记录按项目放在模块里：面板切走再回来、状态条上，都照提交那一刻算
    const actedByPid = new Map()
    const actedSubs = new Set()
    function setActedFor(pid, a) {
      if (a) actedByPid.set(pid, a); else actedByPid.delete(pid)
      for (const f of actedSubs) { try { f(pid) } catch {} }
    }
    function useActed(pid) {
      const [, force] = useState(0)
      useEffect(() => {
        const f = (p) => { if (p === pid) force((n) => n + 1) }
        actedSubs.add(f)
        return () => { actedSubs.delete(f) }
      }, [pid])
    }
    /** 照最新的状态和对话看提交记录还算不算（在渲染里调：只改记录，不通知别处重画） */
    function liveActed(st, now = Date.now()) {
      const a = st && st.pid ? actedByPid.get(st.pid) : null
      if (!a) return null
      const next = actedStep(a, { views: (st.openViews || []).map((id) => ({ id })), phase: st.phase, working: Boolean(st.working || st.flowRunning), runs: chatByPid.get(st.pid), now })
      if (next) actedByPid.set(st.pid, next); else actedByPid.delete(st.pid)
      return next
    }
    const submittedByPid = new Map() // pid → 提交过的卡片 id

    // ---------- 面板顶上 / 状态条上的「花生现在在干什么」 ----------
    // 每个阶段先回答用户这时最想确认的事：花生在不在做、要多久；轮到我了没有；做好了没有；要不要我做什么。
    // 「在做」和「等你操作」样子完全不同（会动的点 / 不动的提醒色），不会看混。数据都来自已有的状态和对话轮询
    const ACT_LABEL = {
      making: '花生正在制作你的视频', revising: '花生正在修改', planning: '花生正在写规划书', flow: '花生正在处理', finishing: '花生还在收尾', agent: '花生提了问题，你的 agent 正在回答',
      confirm: '轮到你了：确认规划书', card: '轮到你了：在下面的卡片上操作', ask: '轮到你了：回答花生的问题', reply: '轮到你了：回复花生',
    }
    /** 工作流开着的只剩审片 / 修改 / 交付卡片（服务端按卡片的工具名、标题认），而且没有待答的问题 */
    const reviewOnly = (st) => Boolean(st && st.flow && st.reviewOnly && !st.ask)
    /** 等用户操作的那张卡片叫什么（开着的、不是审片卡的；读不到卡片列表时为空） */
    function actionCardName(st) {
      const names = (Array.isArray(st && st.openCards) ? st.openCards : []).filter((c) => c && !c.edit && c.title).map((c) => c.title)
      return [...new Set(names)].join('」「')
    }
    /** 「轮到你了」那句：知道是哪张卡片就点名 */
    const cardLabel = (name) => (name ? `轮到你了：在下面的「${name}」卡片上确认` : ACT_LABEL.card)
    const READY_LINE = '成片好了，要改哪里直接在左边对话里告诉 agent'
    /** 花生标准版成片后又改一轮：服务端看到过成片（revising）；兜底按分镜都已出齐算 */
    const isRevising = (st) => Boolean(st && !st.flow && st.phase === 'producing' && (st.revising || (st.clipCount > 0 && st.clipsReady >= st.clipCount)))
    /** 这个项目现在是什么情况：{ kind: working | waiting | ready | done | failed, what } ；没有项目时 null。ready：成片好了、花生等用户说要不要改（不是等确认） */
    function activity(st, acted) {
      if (!st || !st.pid) return null
      if (st.phase === 'failed') return { kind: 'failed', what: 'failed' }
      // 刚在卡片上提交、状态还没跟上：算在做，不显示「轮到你了」
      if (acted) return { kind: 'working', what: 'making' }
      // 工作流开着的只剩审片 / 修改 / 交付卡片：面板不展示这类卡片，花生不是在等确认，是成片好了、等用户说要不要改
      if (reviewOnly(st)) return { kind: 'ready', what: 'review' }
      // 规划书在等确认、但花生 agent 还在改它：确认按钮是灰的，这时算在做，不说「轮到你了」
      if (st.phase === 'awaiting_confirm') return st.working ? { kind: 'working', what: 'planning' } : { kind: 'waiting', what: 'confirm' }
      // 工作流成片后面板不展示卡片：成片后又在等用户、但不是提问或回复时，照成片算（要改就在对话里说）
      if (st.flow && st.phase === 'done' && st.awaitingInput && !st.ask && !st.awaitingText) return st.stillWorking || st.flowRunning ? { kind: 'working', what: 'finishing' } : { kind: 'done', what: 'done' }
      if (st.flow && (st.phase === 'waiting_answer' || st.awaitingInput)) {
        if (st.ask) return { kind: 'waiting', what: 'ask' }
        if (st.awaitingText) return { kind: 'waiting', what: 'reply' }
        return { kind: 'waiting', what: 'card', card: actionCardName(st) }
      }
      if (st.phase === 'waiting_answer') return { kind: 'working', what: 'agent' }
      if (st.phase === 'planning') return { kind: 'working', what: st.flow ? 'flow' : 'planning' }
      if (st.phase === 'producing') return { kind: 'working', what: isRevising(st) ? 'revising' : 'making' }
      if (st.phase === 'done') return st.stillWorking || st.flowRunning ? { kind: 'working', what: 'finishing' } : { kind: 'done', what: 'done' }
      return null
    }
    /**
     * 这一段「在做」从什么时候开始：卡片提交的那一刻；否则花生给的开始时间（工作流后台任务的 started_at）和面板第一次看到在做的时间里早的那个。
     * 记在本机（按项目），刷新页面不重新计；不在做了就清掉
     */
    function sinceOf(st, act, acted, now = Date.now()) {
      if (!st || !st.pid) return 0
      // 按这一轮记：成片后的修改是新的一轮，不沿用首次制作的开始时间
      const k = `dsh-huasheng:working-since:${st.pid}:${st.runId || ''}`
      if (!act || act.kind !== 'working') { if (lsGet(k)) { try { localStorage.removeItem(k) } catch {} } return 0 }
      if (acted) return acted.at
      const seen = Number(lsGet(k)) || 0
      const server = Number(st.runStartedAt) || 0
      const at = Math.min(...[seen, server, now].filter((x) => x > 0))
      if (at !== seen) lsSet(k, String(at))
      return at
    }
    const fmtMinutes = (ms) => { const m = Math.floor(Math.max(0, ms) / 60000); return m < 1 ? '刚开始' : `已用 ${m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`}` }
    function useNow(ms, on) {
      const [n, setN] = useState(() => Date.now())
      useEffect(() => {
        if (!on) return undefined
        setN(Date.now())
        const t = setInterval(() => setN(Date.now()), ms)
        return () => clearInterval(t)
      }, [ms, on])
      return on ? n : Date.now()
    }
    /** 花生最新说的一句（提交过卡片就只认提交后的）；开卡片那句不算 */
    function latestReply(runs, acted) {
      if (acted) return replySince(runs, acted.mark)
      // 只看最近两轮：再早的话说的不是现在的事
      return replySince((Array.isArray(runs) ? runs : []).slice(-2), { runIds: [], replies: 0 })
    }
    /** 规划书的一行：价格、分镜数、字数；pinned 时说几个分镜用了本地素材 */
    function planLine(plan, cost, pinned) {
      if (!plan) return ''
      const units = plan.frameCount ? (plan.scenes || []).flatMap((x) => x.frameList || []) : (plan.scenes || []).flatMap((x) => x.shotList || [])
      const own = pinned ? units.filter((u) => u.pinned).length : 0
      return [cost ? `预估 ${cost.point} 花生米` : '价格读取中', `${plan.frameCount || plan.shotCount} 个分镜`, plan.totalWords ? `约 ${plan.totalWords} 字` : '', own ? `其中 ${own} 个分镜用你的本地素材` : ''].filter(Boolean).join(' · ')
    }
    const shortHash = (str) => { let x = 5381; for (let i = 0; i < str.length; i += 1) x = ((x * 33) ^ str.charCodeAt(i)) >>> 0; return x.toString(36) }
    /**
     * 面板顶上那块收起后认的「这一个状态」：项目 + 在做 / 轮到你了 / 做好了 / 出错了 + 阶段；轮到你了再带上等的是哪份规划书、哪张卡片、哪个问题。
     * 秒表走、花生最新一句变都不改它；换阶段、开了新卡片等用户、做好了才变，变了就再显示
     */
    function workStateKey(st, act) {
      if (!st || !st.pid || !act) return ''
      const base = `${st.pid}:${act.kind}:${act.what}:${st.phase || ''}`
      if (act.kind !== 'waiting') return base
      const what = act.what === 'confirm' ? (st.plan && st.plan.planHash) || ''
        : act.what === 'ask' ? shortHash(JSON.stringify((st.ask && st.ask.questions) || []))
          : act.what === 'reply' ? shortHash(String(st.awaitingText || ''))
            : (st.openViews || []).join(',')
      return `${base}:${what}`
    }
    /** 出错了、而且要用户自己处理的（没登录、登录过期）不给收起 */
    const needsUser = (st, act) => Boolean(act && act.kind === 'failed' && /登录|hs auth login/.test(String(st.error || '')))
    const wsHiddenKey = (sid) => `dsh-huasheng:ws-hidden:${sid || ''}`

    /** 面板顶上一块：在做（会动的点、用时、花生最新一句、约多久、标准版的出画进度）/ 轮到你了 / 做好了 / 出错了 */
    function WorkState({ st, runs = [], now, sid = '' }) {
      // 在做时每秒重画（只为秒表）；测试传 now
      const [ticking, setTicking] = useState(false)
      const tickNow = useNow(1000, ticking && !now)
      const t = now || tickNow
      const acted = liveActed(st, t)
      const act = activity(st, acted)
      const working = Boolean(act && act.kind === 'working')
      useEffect(() => { if (working !== ticking) setTicking(working) }, [working])
      // 用户收起过这一个状态：按会话记在本机，状态变了（换了 key）再显示
      const [hidden, setHidden] = useState(() => lsGet(wsHiddenKey(sid)))
      // 每次都过一遍：不在做时清掉本机记的开始时间（只在在做时调的话永远清不掉）
      const since0 = act ? sinceOf(st, act, acted, t) : 0
      if (!act) return null
      const key = workStateKey(st, act)
      const locked = needsUser(st, act)
      if (!locked && key && hidden === key) return null
      const close = locked ? null : h('button', {
        className: 'hs-ghost bare', style: { marginLeft: 'auto' }, title: '收起，状态变了会再出现', 'aria-label': '收起', 'data-hs-ws-close': '1',
        onClick: () => { setHidden(key); lsSet(wsHiddenKey(sid), key) },
      }, '×')
      if (act.kind === 'working') {
        // 成片后的修改：从这次修改那一轮发出的时间算
        const lastRun = Array.isArray(runs) && runs.length ? runs[runs.length - 1] : null
        const since = act.what === 'revising' && lastRun && !lastRun.ended && lastRun.at ? lastRun.at * 1000 : since0
        // 花生标准版只看最新一轮说的话：再往前是上一轮（比如「成片做好了」），说的不是现在的事
        const said = (st.flow ? latestReply(runs, acted) : replySince((Array.isArray(runs) ? runs : []).slice(-1), { runIds: [], replies: 0 })).replace(/\s+/g, ' ').trim()
        const eta = etaHint(said) || (act.what === 'planning' ? '通常一分钟内' : '')
        const prog = !st.flow && st.clipCount && act.what === 'making' && st.clipsReady < st.clipCount ? { ready: st.clipsReady, total: st.clipCount, unit: st.sentences ? '句' : '个分镜' } : null
        const sub = said ? `花生：${said.length > 120 ? `${said.slice(0, 120)}…` : said}` : acted ? '花生收到了，正在处理…' : act.what === 'revising' ? '改好的分镜会自动刷新，其他分镜照常可看' : ''
        return h('div', { className: 'hs-ws', 'data-hs-state': 'working', role: 'status' },
          h('div', { className: 'hs-ws-head' }, h('i', { className: 'hs-dot' }), h('b', null, ACT_LABEL[act.what]),
            h('span', { className: 'hs-muted' }, [since ? `已用 ${fmtElapsed(t - since)}` : '', eta].filter(Boolean).join(' · ')), close),
          prog ? h('div', { className: 'hs-bar' }, h('i', { style: { width: `${Math.max(3, Math.min(99, Math.round((prog.ready / prog.total) * 100)))}%` } })) : null,
          prog ? h('div', { className: 'hs-muted' }, `已出画面 ${prog.ready}/${prog.total} ${prog.unit}`) : null,
          sub ? h('div', { className: 'hs-muted hs-ws-say' }, sub) : null)
      }
      if (act.kind === 'waiting') {
        const sub = act.what === 'confirm' ? planLine(st.plan, st.cost, st.pinnedFootage === true) : ''
        return h('div', { className: 'hs-ws wait', 'data-hs-state': 'waiting', role: 'status' },
          h('div', { className: 'hs-ws-head' }, h('i', { className: 'hs-dot wait' }), h('b', null, act.what === 'card' ? cardLabel(act.card) : ACT_LABEL[act.what]), close),
          sub ? h('div', { className: 'hs-muted' }, sub) : null)
      }
      if (act.kind === 'ready') {
        return h('div', { className: 'hs-ws ok', 'data-hs-state': 'ready', role: 'status' },
          h('div', { className: 'hs-ws-head' }, h('i', { className: 'hs-dot ok' }), h('b', null, READY_LINE), close),
          h('div', { className: 'hs-muted' }, '先在下面看成片；不用改也告诉 agent 一声，花生就收尾'))
      }
      if (act.kind === 'done') {
        return h('div', { className: 'hs-ws ok', 'data-hs-state': 'done', role: 'status' },
          h('div', { className: 'hs-ws-head' }, h('i', { className: 'hs-dot ok' }), h('b', null, '视频做好了'), close),
          h('div', { className: 'hs-muted' }, '先在下面看成片；要修改就在左边对话里告诉 agent'))
      }
      return h('div', { className: 'hs-ws err', 'data-hs-state': 'failed', role: 'alert' },
        h('div', { className: 'hs-ws-head' }, h('i', { className: 'hs-dot err' }), h('b', null, '花生这一轮出错了'), close),
        st.error ? h('div', { className: 'hs-muted' }, st.error) : null,
        h('div', { className: 'hs-muted' }, '在左边对话里让 agent 重试'))
    }
    /** 面板里用的：接上对话和卡片提交记录，变了就重画 */
    function WorkStateLive({ st, sid }) {
      const runs = useChatRuns(st.pid)
      useActed(st.pid)
      return h(WorkState, { st, runs, sid })
    }
    /** 状态条那行字：在做时带标准版的出画进度；等你操作时带要做什么（停在规划书、提问上时用原来那句，制作中途开了卡片就叫用户去面板） */
    function dockLine(st, ds, line) {
      if (ds.kind === 'ready') return ds.text
      if (ds.kind === 'working') return `${ds.text}${!st.flow && st.phase === 'producing' && st.clipCount && !isRevising(st) ? ` · ${st.clipsReady}/${st.clipCount} ${st.sentences ? '句' : '个分镜'}` : ''}`
      return `${ds.text} · ${line && (st.phase === 'awaiting_confirm' || st.phase === 'waiting_answer') ? line : '去面板看看'}`
    }
    /** 状态条上的一小段：在做时「花生制作中 · 已用 3 分钟」，轮到用户时「等你操作」 */
    function dockState(st, act, now) {
      if (!act) return null
      if (act.kind === 'working') {
        const since = sinceOf(st, act, liveActed(st, now), now)
        const what = act.what === 'planning' ? '花生规划中' : act.what === 'agent' ? '花生在等 agent 回答' : act.what === 'finishing' ? '花生收尾中' : act.what === 'revising' ? '花生修改中' : '花生制作中'
        return { kind: 'working', text: `${what}${since ? ` · ${fmtMinutes(now - since)}` : ''}` }
      }
      if (act.kind === 'waiting') return { kind: 'waiting', text: '等你操作' }
      if (act.kind === 'ready') return { kind: 'ready', text: '成片好了' }
      return null
    }

    /** 卡片默认展开吗：用户点过的照用户的；提交过的收起；否则最后一轮开的活卡片和最近一张活卡片展开。
     * busy（工作流正在跑、没在等用户）：之前轮次的卡片已经处理过了（agent 回的、上一次会话、重启前），收成一行；这一轮新开的照旧展开
     */
    function cardOpenByDefault(v, { open, done, live, lastTurn, latestLive, submitted, busy = false }) {
      if (open[v.id] !== undefined) return open[v.id]
      if (done || !live(v) || submitted.includes(v.id)) return false
      if (busy) return v.turnId === lastTurn
      return v.turnId === lastTurn || v === latestLive
    }

    /**
     * 工作流的卡片哪些展示、哪些只在后台挂着。
     * 右侧面板只做预览、不做编辑：审片、修改、交付这类卡片（v.edit）任何阶段都不展示，成片后所有卡片都不展示，要改就在对话里告诉 agent。
     * 但还活着的要在后台挂着（background）：有的卡片靠自己的定时器推进流程（视频出齐后发「请自动审片」）
     */
    function splitCards(views, done, sinceTurn = '', waiting = false) {
      // 还活着的卡片：没取消、后面也没有同一个工具新开的卡片（新卡替掉旧卡，比如自查后重出的选图卡）
      const live = (v) => !v.cancelled && !views.some((w) => w.at > v.at && w.tool.name === v.tool.name)
      // 成片过的工作流又改一轮（sinceTurn 是最新一轮）：只展示这一轮新开的要操作的卡片，之前的规划书等收到后台。
      // 花生在等用户（waiting）时，最近那张还活着的要操作的卡片也展示：它可能是上一轮开的，花生又开了后台一轮
      const latest = waiting ? [...views].reverse().find((v) => !v.edit && live(v)) : null
      const shown = (v) => !done && !v.edit && (!sinceTurn || v.turnId === sinceTurn || v === latest)
      return { live, list: views.filter(shown), background: views.filter((v) => live(v) && !shown(v)) }
    }
    /** 花生停下来等的、这一轮开的要操作的卡片的名字：「轮到你了」点名用 */
    const askingTitles = (list, lastTurn) => [...new Set(list.filter((v) => v.turnId === lastTurn && !v.cancelled).map((v) => v.tool.title || '卡片'))]

    function FlowCards({ pid, phase, working, running = working, waiting = false, seenDone = false, onSent, sid, tabShown = true }) {
      const done = phase === 'done'
      const [data, setData] = useState(null)
      const [err, readOk, readFail] = useReadFail()
      const [open, setOpen] = useState({})
      useActed(pid)
      const acted = actedByPid.get(pid) || null
      const mounted = useRef(new Set()) // 挂过的卡片（收起时保留，免得丢掉卡片里的选择）
      // 换了项目以后晚回来的旧结果不要
      const pidRef = useRef(pid)
      pidRef.current = pid
      const fails = useRef(0)
      const load = useCallback(() => {
        const p = pid
        return cardPost('/flow/views', { pid: p }).then(
          (d) => { if (pidRef.current !== p) return; fails.current = 0; setData(d); readOk() },
          (e) => { if (pidRef.current !== p) return; fails.current += 1; readFail(e) },
        )
      }, [pid])
      useEffect(() => { load() }, [pid, phase])
      // 卡片列表也占 hs 的读：制作中 5 秒、平时 20 秒；页面在后台或已成片时一分钟；读失败逐次放慢（最长 2 分钟）
      useEffect(() => {
        let t = null
        let stop = false
        // 只留一条读的链：每次排下一次之前先清掉排着的；读的时候再来一次就等这一次读完
        let reading = null
        const next = () => {
          clearTimeout(t)
          if (stop) return
          const base = document.hidden || done || !tabShown ? 60000 : working ? 5000 : 20000
          const wait = Math.min(base * 2 ** Math.min(fails.current, 3), 120000)
          t = setTimeout(run, wait)
        }
        const run = () => {
          if (stop) return
          if (!reading) reading = Promise.resolve(load()).catch(() => {}).finally(() => { reading = null; next() })
        }
        next()
        const onVisible = () => { if (!document.hidden && !stop) { clearTimeout(t); run() } }
        document.addEventListener('visibilitychange', onVisible)
        return () => { stop = true; clearTimeout(t); document.removeEventListener('visibilitychange', onVisible) }
      }, [load, working, done, tabShown])
      if (err && !data) return h('div', { className: 'hs-muted', 'data-hs-fail': err.calm ? 'calm' : 'error' }, err.calm ? err.text : `读不到卡片：${err.text}`)
      const views = data ? data.views : []
      if (!views.length) return null
      const { live, list, background } = splitCards(views, done, seenDone ? (data.lastTurnId || views[views.length - 1].turnId) : '', waiting)
      const hidden = background.length ? h('div', { style: { display: 'none' }, 'aria-hidden': 'true', 'data-hs-hidden-cards': background.map((v) => v.id).join(',') },
        ...background.map((v) => h(CardFrame, { key: v.id, pid, view: v, onSent: () => { onSent && onSent(); setTimeout(load, 1500) } }))) : null
      // 外层固定一个不占位的容器：展示的卡片变多变少时，后台挂着的卡片不重挂
      const wrap = (sec) => h('div', { style: { display: 'contents' } }, sec, hidden)
      if (!list.length) return hidden ? wrap(null) : null
      const lastTurn = data.lastTurnId || views[views.length - 1].turnId
      const latestLive = [...list].reverse().find(live)
      // 默认展开：最后一轮开的活卡片，加上最近的一张活卡片（花生开了后台轮次、没出新卡时，前面那张还在等用户）
      // 提交过的卡片收起成一行（用户还能展开看）
      const submitted = submittedByPid.get(pid) || []
      // 工作流在跑、没停下等用户：之前的卡片默认收起
      const busy = Boolean(running) && !waiting && !data.awaitingInput
      const shown = (v) => cardOpenByDefault(v, { open, done, live, lastTurn, latestLive, submitted, busy })
      // 卡片替用户发出了消息：收起这张卡片；面板顶上的状态换成「花生正在制作」，直到新开卡片或状态变了
      const sentFrom = (v, text) => {
        notifyFlowAction(sid, pid, `在「${v.tool.title || '卡片'}」卡片上提交了，发给花生的是：「${clip(text)}」`)
        submittedByPid.set(pid, [...submitted.filter((id) => id !== v.id), v.id].slice(-50))
        setOpen((o) => { const n = { ...o }; delete n[v.id]; return n })
        // 同一张卡片又发了一次（点了两下）：秒表和对话位置照第一次算
        if (!(acted && acted.viewId === v.id)) setActedFor(pid, { viewId: v.id, at: Date.now(), viewIds: views.map((w) => w.id), mark: chatMark(chatByPid.get(pid)), sawWorking: false })
        onSent && onSent()
        setTimeout(load, 1500)
      }
      const asking = !acted && data.awaitingInput ? askingTitles(list, lastTurn) : []
      return wrap(h('div', { className: 'hs-sec' },
        // 展开过的卡片收起时只隐藏、不卸载：卸载会丢掉卡片里还没提交的选择（再展开回到「还没选」）
        ...[...list].reverse().map((v) => {
          const on = shown(v)
          // 活卡片收起时也在后台挂着：有的卡片靠自己的定时器推进流程（视频出齐后发「请自动审片」），卸载了流程会停住
          if ((on || live(v)) && !mounted.current.has(v.id)) mounted.current.add(v.id)
          const keep = mounted.current.has(v.id)
          return h('div', { key: v.id, className: 'hs-sec' },
            !on ? h('button', { className: 'hs-ghost', style: { alignSelf: 'flex-start' }, onClick: () => setOpen((o) => ({ ...o, [v.id]: true })) },
              `${v.tool.title || '卡片'}${v.cancelled ? '（已取消）' : submitted.includes(v.id) ? ' · 已提交' : ''} · 展开`) : null,
            keep ? h('div', { style: on ? undefined : { display: 'none' } },
              h(CardFrame, { pid, view: v, onSent: (text) => sentFrom(v, text) })) : null,
            on ? h('button', { className: 'hs-ghost bare', style: { alignSelf: 'flex-start' }, onClick: () => setOpen((o) => ({ ...o, [v.id]: false })) }, '收起') : null)
        })))
    }

    /** 工作流停在一句话上等用户回（报价、问开始吗）：把这句话放出来，用户在面板上回复 */
    function FlowReply({ st, refresh, sid }) {
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [text, setText] = useState('')
      const ask = st.awaitingText
      if (!ask) return null
      const send = async (t) => {
        const v = String(t || '').trim()
        if (!v) return
        setBusy(true); setMsg('')
        try {
          await cardPost('/flow/reply', { pid: st.pid, text: v, about: String(ask).slice(-200) })
          setMsg('已回复，花生接着做'); setText('')
          notifyFlowAction(sid, st.pid, `回复了花生：「${clip(v)}」`)
          refresh()
        } catch (e) { setMsg(e.unknown ? e.message : `没发出去：${e.message}`) } finally { setBusy(false) }
      }
      return h('div', { className: 'hs-sec' },
        h('div', { className: 'hs-box', style: { whiteSpace: 'pre-wrap', maxHeight: 260, overflow: 'auto' } }, `花生：${ask.length > 1500 ? `${ask.slice(0, 1500)}…` : ask}`),
        h('div', { className: 'hs-qa' },
          h('button', { className: 'hs-btn', disabled: busy, onClick: () => send('开始') }, '开始制作'),
          h('button', { className: 'hs-ghost', disabled: busy, onClick: () => send('先不做了') }, '先不做')),
        h('div', { className: 'hs-muted' }, '要改什么就在左边对话里告诉 agent'),
        msg ? h('div', { className: 'hs-muted' }, msg) : null)
    }

    /** Flow 的提问：用户在面板上直接选（花钱、确认类的问题 agent 不替用户答） */
    function FlowAsk({ st, refresh, sid }) {
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [picks, setPicks] = useState({})
      const qs = st.ask ? st.ask.questions : []
      if (!qs.length) return null
      const answer = async (answers) => {
        setBusy(true); setMsg('')
        try {
          await cardPost('/flow/answer', { pid: st.pid, answers, about: qs.map((q) => q.question).join('\n').slice(0, 200) })
          setMsg('已回答，花生接着做')
          const said = answers.map((a, i) => { const q = qs[i]; const n = Number(a); return q && Number.isInteger(n) && q.options[n - 1] ? q.options[n - 1] : a }).join('；')
          notifyFlowAction(sid, st.pid, `回答了花生的问题：「${clip(said)}」`)
          refresh()
        } catch (e) { setMsg(e.unknown ? e.message : `没答上：${e.message}`) } finally { setBusy(false) }
      }
      return h('div', { className: 'hs-sec' },
        // 每题点一个选项；只有一道题时点了就答，几道题时都选好再点「回答」。没有选项的题、想写别的回答，就在左边对话里告诉 agent
        ...qs.map((q, i) => h('div', { key: i, className: 'hs-box' },
          h('div', null, q.question),
          q.options.length ? h('div', { className: 'hs-qa' }, q.options.map((o, k) => h('button', {
            key: k, className: qs.length > 1 && picks[i] === k ? 'hs-btn' : 'hs-ghost', disabled: busy,
            onClick: () => (qs.length === 1 ? answer([String(k + 1)]) : setPicks((p) => ({ ...p, [i]: k }))),
          }, o))) : null)),
        qs.length > 1 && qs.every((q) => q.options.length) ? h('button', { className: 'hs-btn', style: { alignSelf: 'flex-start' }, disabled: busy || qs.some((_, i) => picks[i] === undefined), onClick: () => answer(qs.map((_, i) => String(picks[i] + 1))) }, '回答') : null,
        h('div', { className: 'hs-muted' }, '想写别的回答，就在左边对话里告诉 agent'),
        msg ? h('div', { className: 'hs-muted' }, msg) : null)
    }

    // ---------- 工作流成片的简版预览 ----------
    // 服务端把成片时间线（MTProject）换成播放清单：画面段 video[{src, at, from, to, kind, fit}]、音轨段 audio[{src, at, from, to, volume, loop}]（秒）。
    // 画面是静音的，声音在各自的音轨上，所以以音频为主时钟：正在响的那条音轨（不循环、占得最久的）的 currentTime 就是整片的时间，
    // 画面和其余音轨对着它走（差得少就微调播放速度，差得多才 seek）；没有声音的空档、主音轨缓冲时用墙钟 / 停钟。
    // 画面段用两个 <video> 双缓冲：当前段播放时，另一个已停在下一段的起点，到点直接切过去，不黑屏。
    const FILM_AUDIO_AHEAD_S = 20
    const segEnd = (s) => s.at + (s.to - s.from)
    const fmtClock = (x) => { const n = Math.max(0, Math.floor(x)); return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}` }
    const audioKey = (s) => `${s.src}@${s.at}@${s.from}`
    /** 这条音轨段在第 local 秒应该播到素材的哪里（循环的按素材实际长度绕回） */
    function audioPos(s, el, local) {
      if (!s.loop) return s.from + local
      const len = el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : s.to
      const period = len - s.from
      return period > 0.05 ? s.from + (local % period) : s.from + local
    }

    /** 横竖屏：MT 的画布尺寸 > 视频本身的尺寸 > 项目的画面比例 > 16:9 */
    function dimsOf(size, meta, aspect) {
      if (Array.isArray(size) && size[0] > 0 && size[1] > 0) return size
      if (meta) return meta
      const m = /^(\d+):(\d+)$/.exec(String(aspect || ''))
      return m ? [Number(m[1]), Number(m[2])] : [16, 9]
    }

    function FilmPlayer({ plan, pid, tools = null, aspect = '' }) {
      useSeekable()
      const [now, setNow] = useState(0)
      const [meta, setMeta] = useState(null)
      const onMeta = (ev) => { const v = ev.currentTarget; if (!meta && v.videoWidth && v.videoHeight) setMeta([v.videoWidth, v.videoHeight]) }
      const [paused, setPaused] = useState(true)
      const [muted, setMuted] = useState(false)
      const [pickSeq, setPickSeq] = useState(0)
      const [loading, setLoading] = useState(false)
      const boxRef = useRef(null)
      const v0 = useRef(null)
      const v1 = useRef(null)
      const imgRef = useRef(null)
      const audios = useRef(new Map()) // audioKey → <audio>
      const planRef = useRef(plan)
      const eng = useRef(null)
      if (!eng.current) eng.current = { playing: false, starting: false, startedAt: 0, t: 0, wallAt: 0, master: null, slot: [-1, -1], shown: -1, muted: false, frozenAt: 0, uiT: -1, seg: -1 }
      const e = eng.current
      // 改版（version 变）：段号可能全变，槽位重新认；<video> 的地址没变就不重新加载，播放位置不动
      if (planRef.current !== plan) {
        planRef.current = plan
        e.slot = [-1, -1]
        e.master = null
        if (e.t > plan.duration) e.t = plan.duration
      }
      e.muted = muted
      const vids = [v0, v1]

      const wall = () => e.t + (e.playing ? (performance.now() - e.wallAt) / 1000 : 0)
      /** 整片的当前时间：主音轨在响就按它；主音轨在缓冲就停钟（最多停 8 秒，之后改用墙钟） */
      const clock = () => {
        if (!e.playing || e.starting) return e.t
        const m = e.master
        if (m && m.el.isConnected && !m.el.error) {
          const local = m.el.currentTime - m.seg.from
          const active = local >= -0.05 && local < m.seg.to - m.seg.from && !m.el.ended
          if (active) {
            if (m.el.seeking || m.el.readyState < 3) {
              if (!e.frozenAt) e.frozenAt = performance.now()
              if (performance.now() - e.frozenAt < 8000) { e.wallAt = performance.now(); return e.t }
            } else {
              e.frozenAt = 0
              if (!m.el.paused) return m.seg.at + local
            }
          }
        }
        e.frozenAt = 0
        return wall()
      }

      const assign = (k, idx, pos) => {
        const p = planRef.current
        const el = vids[k].current
        const s = p.video[idx]
        if (!el || !s) return
        e.slot[k] = idx
        if (s.kind !== 'video') return
        el.style.objectFit = s.fit || 'contain'
        const use = seekable(s.src)
        if (el.dataset.src !== use) { el.dataset.src = use; el.src = use; el.preload = 'auto'; el.load() }
        try { el.currentTime = pos } catch {}
      }

      const syncVideo = (t) => {
        const p = planRef.current
        const vs = p.video
        const i = vs.findIndex((s) => t >= s.at - 0.001 && t < segEnd(s))
        const nx = i >= 0 ? (i + 1 < vs.length ? i + 1 : -1) : vs.findIndex((s) => s.at > t)
        const cur = i >= 0 ? vs[i] : null
        let k = -1
        if (cur && cur.kind === 'video') {
          k = e.slot.indexOf(i)
          if (k < 0) { k = e.slot[0] === nx ? 1 : e.slot[1] === nx ? 0 : e.shown >= 0 ? 1 - e.shown : 0; assign(k, i, cur.from + (t - cur.at)) }
        }
        // 另一个停在下一段的起点
        const other = k >= 0 ? 1 - k : (e.slot.indexOf(nx) >= 0 ? e.slot.indexOf(nx) : 0)
        if (nx >= 0 && vs[nx].kind === 'video' && e.slot[other] !== nx && other !== k) assign(other, nx, vs[nx].from)
        const img = imgRef.current
        if (img) {
          const show = cur && cur.kind === 'image'
          if (show && img.dataset.src !== cur.src) { img.dataset.src = cur.src; img.src = cur.src }
          img.style.objectFit = (cur && cur.fit) || 'contain'
          img.classList.toggle('on', Boolean(show))
          const nimg = nx >= 0 && vs[nx].kind === 'image' ? vs[nx].src : ''
          if (nimg && img.dataset.next !== nimg) { img.dataset.next = nimg; const pre = new Image(); pre.src = nimg }
        }
        // 桌面版：Blob 读好后把已经放上去的段换成能拖的地址
        // 正在放的那一段：顺着放不换（换了会黑一下），只有差得多、要跳过去时才换
        if (DESKTOP) vids.forEach((r, j) => {
          const s = e.slot[j] >= 0 ? vs[e.slot[j]] : null
          if (!s || s.kind !== 'video' || !r.current) return
          if (j !== k) { swapIfReady(r.current, s.src); return }
          const want = cur.from + (t - cur.at)
          const busy = e.playing && !r.current.paused
          swapWhenIdle(r.current, s.src, busy, busy && Math.abs(r.current.currentTime - want) > 0.3 ? want : undefined)
        })
        vids.forEach((r, j) => {
          const el = r.current
          if (!el) return
          if (j === k) {
            const want = cur.from + (t - cur.at)
            const drift = el.currentTime - want
            if (e.playing && !e.starting) {
              if (Math.abs(drift) > 0.3 && !el.seeking) { try { el.currentTime = want } catch {} el.playbackRate = 1 } else el.playbackRate = Math.abs(drift) > 0.03 ? 1 - Math.max(-0.1, Math.min(0.1, drift * 1.5)) : 1
              if (el.paused) el.play().catch(() => {})
            } else {
              if (!el.paused) el.pause()
              if (Math.abs(drift) > 0.04 && !el.seeking) { try { el.currentTime = want } catch {} }
            }
          } else if (!el.paused) el.pause()
        })
        // 画面要有帧了才切过去；切过去之前留着上一段的最后一帧，不黑屏。空档（placeholder）和图片段不显示视频
        let show = e.shown
        // 跳转到别处时上一段的画面不对，宁可先黑一下
        if (k >= 0) { if (vids[k].current && vids[k].current.readyState >= 2) show = k; else if (show >= 0 && e.slot[show] !== i - 1) show = -1 } else show = -1
        if (show !== e.shown) {
          e.shown = show
          vids.forEach((r, j) => { if (r.current) r.current.classList.toggle('on', j === show) })
        }
        if (i !== e.seg) {
          e.seg = i
          if (pid) fetch(`${ROUTE}/prefetch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pid, film: true, at: t }) }).catch(() => {})
        }
      }

      const syncAudio = (t) => {
        const p = planRef.current
        const list = p.audio
        // 选主时钟：正在响的、不循环的音轨里占得最久的；原来那条还在响就不换
        const live = []
        for (const s of list) {
          const el = audios.current.get(audioKey(s))
          if (!el || el.error) continue
          const local = t - s.at
          // 素材实际比时间线上写的短一点时会先播完（ended），播完的不再算在响，也不能再 play（会从头重播）
          if (local >= 0 && local < s.to - s.from && !(el.ended && !s.loop)) live.push({ s, el })
        }
        const run = e.playing && !e.starting
        if (run) {
          const keep = e.master && live.find((x) => x.el === e.master.el)
          if (!keep) {
            const cand = live.filter((x) => !x.s.loop && !x.el.paused && !x.el.seeking && x.el.readyState >= 3)
              .sort((a, b) => segEnd(b.s) - segEnd(a.s))[0]
            // 刚起播的那条要先对齐（和墙钟差不到 0.25 秒）才接手
            e.master = cand && Math.abs(cand.s.at + cand.el.currentTime - cand.s.from - t) < 0.25 ? { el: cand.el, seg: cand.s } : null
          }
        } else e.master = null
        for (const s of list) {
          const el = audios.current.get(audioKey(s))
          if (!el) continue
          el.muted = e.muted
          if (Math.abs(el.volume - s.volume) > 0.001) el.volume = s.volume
          el.loop = Boolean(s.loop)
          const local = t - s.at
          const want0 = audioPos(s, el, Math.max(0, local))
          const done = !s.loop && Number.isFinite(el.duration) && want0 >= el.duration - 0.03
          const active = local >= 0 && local < s.to - s.from && !done
          if (!active || !run) {
            if (!el.paused) el.pause()
            const want = active ? audioPos(s, el, local) : s.from
            // 停着的：快轮到的停在起点，当前这段停在对应位置（seek 后马上起播）
            if ((active || (local < 0 && local > -FILM_AUDIO_AHEAD_S)) && Math.abs(el.currentTime - want) > 0.05 && !el.seeking) { try { el.currentTime = want } catch {} }
            continue
          }
          if (e.master && e.master.el === el) { if (el.paused) el.play().catch(() => {}); continue }
          const want = audioPos(s, el, local)
          let drift = el.currentTime - want
          if (s.loop) { const len = Number.isFinite(el.duration) ? el.duration - s.from : 0; if (len > 0.1) drift = ((drift % len) + len * 1.5) % len - len / 2 }
          if (Math.abs(drift) > 0.2 && !el.seeking) { try { el.currentTime = want } catch {} el.playbackRate = 1 } else el.playbackRate = Math.abs(drift) > 0.03 ? 1 - Math.max(-0.08, Math.min(0.08, drift * 2)) : 1
          if (el.paused) el.play().catch(() => {})
        }
      }

      /** 起播、跳转后先等当前要响的音轨和这一段画面能播了再走钟（画面一直等；声音最多等 8 秒），不然声音一边缓冲一边追 */
      /**
       * 能不能走钟。playing：已经在放（不是起播 / 跳转后的等待），这时换段那一下下一段已经预载好、syncVideo 马上切过去，
       * 只要求它有帧（readyState>=2）、停在该放的位置，不要求已经是显示的那个槽位，免得每个切点都暂停一下声音。
       * 起播等了 8 秒声音还没好：只等画面，声音跟上来再对齐（画面没好照样一直等，不单放声音）
       */
      const ready = (t, playing = false) => {
        const p = planRef.current
        const waitAudio = playing || performance.now() - e.startedAt < 8000
        for (const s of p.audio) {
          if (!waitAudio) break
          if (!(t >= s.at && t < segEnd(s))) continue
          const el = audios.current.get(audioKey(s))
          if (!el) return false
          if (!el.error && (el.seeking || el.readyState < (playing ? 2 : 3))) return false
        }
        const k = e.shown
        const i = p.video.findIndex((s) => t >= s.at - 0.001 && t < segEnd(s))
        if (i >= 0 && p.video[i].kind === 'video') {
          const j = e.slot.indexOf(i)
          const el = j >= 0 ? vids[j].current : null
          if (!el) return false
          if (el.error) return true
          if (el.seeking || (playing ? el.readyState < 2 : el.readyState < 3 || j !== k)) return false
          // 画面要真的停在该放的位置：桌面版里原地址跳不过去（还停在 0 秒），这时也算没准备好
          if (Math.abs(el.currentTime - (p.video[i].from + (t - p.video[i].at))) > 0.5) return false
        }
        return true
      }
      const tick = () => {
        const p = planRef.current
        // 像网络播放器一样：画面或声音没准备好就整个停住等（不单放声音），过一会儿显示「加载中」
        if (e.playing && e.starting && ready(e.t)) { e.starting = false; e.wallAt = performance.now() }
        else if (e.playing && !e.starting && !ready(clock(), true)) { e.t = clock(); hold() }
        const loading = e.playing && e.starting && performance.now() - e.startedAt > 400
        if (loading !== e.loadingUi) { e.loadingUi = loading; setLoading(loading) }
        let t = clock()
        if (t >= p.duration) {
          t = p.duration
          if (e.playing) { e.playing = false; setPaused(true) }
        }
        e.t = Math.max(0, t)
        e.wallAt = performance.now()
        syncAudio(e.t)
        syncVideo(e.t)
        if (Math.abs(e.t - e.uiT) >= 0.2 || (!e.playing && e.t !== e.uiT)) { e.uiT = e.t; setNow(e.t) }
      }
      useEffect(() => {
        let raf = 0
        const loop = () => { try { tick() } catch {} raf = requestAnimationFrame(loop) }
        raf = requestAnimationFrame(loop)
        // 页面在后台时 rAF 停了：用定时器兜着，声音照样对得上
        const iv = setInterval(() => { if (document.hidden) { try { tick() } catch {} } }, 250)
        return () => { cancelAnimationFrame(raf); clearInterval(iv); for (const el of audios.current.values()) el.pause() }
      }, [])

      const hold = () => { e.starting = true; e.startedAt = performance.now(); e.master = null }
      const seek = (to) => {
        const p = planRef.current
        e.t = Math.max(0, Math.min(p.duration - 0.05, to))
        e.wallAt = performance.now()
        if (e.playing) hold()
        else e.master = null
        tick()
      }
      const play = () => {
        if (e.t >= planRef.current.duration - 0.05) e.t = 0
        e.playing = true
        e.wallAt = performance.now()
        hold()
        setPaused(false)
        tick()
      }
      const pause = () => {
        e.t = clock()
        e.playing = false
        e.starting = false
        e.master = null
        setPaused(true)
        for (const el of audios.current.values()) el.pause()
        tick()
      }
      const toggle = () => (e.playing ? pause() : play())
      const jump = (at) => { setPickSeq((n) => n + 1); seek(at); if (!e.playing) play() }
      const filmDrag = useDragSeek((clientX, bar) => {
        const r = bar.getBoundingClientRect()
        seek(Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * planRef.current.duration)
      })
      // 验收用：画面时间、主时钟、各音轨时间（不含地址）
      useEffect(() => {
        const box = boxRef.current
        if (!box) return undefined
        box.__hsFilm = () => {
          const p = planRef.current
          const k = e.shown
          const s = k >= 0 ? p.video[e.slot[k]] : null
          const el = k >= 0 ? vids[k].current : null
          return {
            t: e.t, playing: e.playing, master: e.master ? e.master.seg.at + e.master.el.currentTime - e.master.seg.from : null,
            video: s && el ? s.at + el.currentTime - s.from : null, seg: e.seg, shown: k,
            audio: [...audios.current.entries()].map(([key, a]) => ({ i: p.audio.findIndex((x) => audioKey(x) === key), t: a.currentTime, paused: a.paused, muted: a.muted, volume: a.volume })),
          }
        }
        return () => { delete box.__hsFilm }
      }, [])

      // 只挂当前附近的音轨段（前 1 秒、后 20 秒）：同一主机的连接数有限，几十条音效一起挂会互相卡
      const mounted = plan.audio.filter((s) => segEnd(s) > now - 1 && s.at < now + FILM_AUDIO_AHEAD_S)
      const curSeg = plan.video.findIndex((s) => now >= s.at - 0.001 && now < segEnd(s))
      const [w, hgt] = dimsOf(plan.size, meta, aspect)
      const vertical = hgt > w
      const marks = [...new Set([...plan.video.slice(1).map((s) => s.at), ...(plan.chapters || []).map((c) => c.at)])].filter((x) => x > 0 && x < plan.duration)
      const chapterAt = new Set((plan.chapters || []).map((c) => c.at))
      return h('div', { className: 'hs-sec', 'data-hs-film': String(plan.version ?? '') },
        h('div', { className: 'hs-fwrap', style: { background: plan.background || '#000' } }, h('div', { ref: boxRef, className: `hs-vbox${vertical ? ' v' : ''}`, style: { aspectRatio: `${w}/${hgt}`, background: plan.background || '#000' }, onClick: toggle },
          h('video', { ref: v0, className: 'hs-vb', muted: true, playsInline: true, preload: 'auto', 'aria-hidden': true, onLoadedMetadata: onMeta }),
          h('video', { ref: v1, className: 'hs-vb', muted: true, playsInline: true, preload: 'auto', 'aria-hidden': true, onLoadedMetadata: onMeta }),
          h('img', { ref: imgRef, className: 'hs-vb', alt: '' }),
          paused ? h('div', { className: 'hs-play' }, '▶') : null,
          !paused && loading ? h('div', { className: 'hs-loading', role: 'status' }, h('i', { className: 'hs-spin' }), '加载中…') : null,
          ...mounted.map((s) => h('audio', {
            key: audioKey(s), preload: 'auto',
            ref: (el) => { if (el) { audios.current.set(audioKey(s), el); keepPlace(el, seekable(s.src)) } else audios.current.delete(audioKey(s)) },
          })))),
        h('div', { className: 'hs-fbar', ...filmDrag, title: '点击或拖动跳到这个位置' },
          h('b', { style: { width: `${Math.min(100, (now / Math.max(0.1, plan.duration)) * 100)}%` } }),
          ...marks.map((x) => h('i', { key: x, className: chapterAt.has(x) ? 'ch' : '', style: { left: `${(x / plan.duration) * 100}%` }, title: `${chapterAt.has(x) ? '章节' : '换段'} ${fmtClock(x)}` }))),
        h('div', { className: 'hs-ctl' },
          h('button', { className: 'hs-icon', onClick: toggle, title: paused ? '播放' : '暂停' }, paused ? '▶' : '❚❚'),
          h('button', { className: 'hs-icon', onClick: () => setMuted(!muted), title: muted ? '取消静音' : '静音' }, muted ? '🔇' : '🔊'),
          h('span', { className: 'hs-muted hs-ellipsis', style: { flex: 1 } }, `${fmtClock(now)} / ${fmtClock(plan.duration)}${plan.segments.length > 1 && curSeg >= 0 ? ` · 第 ${curSeg + 1}/${plan.segments.length} 幕` : ''}`),
          tools),
        // 工作流的字幕多半已经烧进画面（录制时合成），播放器下面不再重复一行
        plan.segments.length > 1 ? h(ThumbStrip, { current: curSeg, follow: pickSeq }, plan.segments.map((g, i) => h('button', {
          key: i, className: `hs-thumb hs-fseg${i === curSeg ? ' on' : ''}`, onClick: () => jump(g.at), title: `${g.title || g.said || `第 ${g.no} 段`} · ${fmtClock(g.at)} 起，${fmtClock(g.dur)}`, 'data-hs-idx': i, 'data-hs-seg': g.no,
        }, h('span', null, `第 ${g.no} 幕`), g.title || g.said ? h('span', { className: 'hs-fseg-say' }, g.title || g.said) : null, h('span', { className: 'hs-muted' }, fmtClock(g.dur))))) : null)
    }

    /** 工作流成片：时间线能直接放就用简版预览（不导出）；放不了就播自动导出的整片。导出、下载按钮都在下面 */
    function FlowDone({ st, refresh }) {
      useSeekable()
      const ex = st.exported
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState(null)
      const [film, setFilm] = useState(null)
      // 读时间线失败：限流、超时这类一时的不显示，留着上次的内容按时重读
      const [filmFail, filmOk, filmFailed] = useReadFail()
      const [meta, setMeta] = useState(null) // 导出整片的 videoWidth / videoHeight
      const resize = usePreviewHeight()
      const rev = `${st.runId}|${st.phase}|${st.working}`
      const [tick, setTick] = useState(0)
      useEffect(() => {
        // 有播放清单时按分镜预览的节奏兜底重读；还没读到（一时读不到）时读得勤一点
        const t = setInterval(() => { if (!document.hidden) setTick((n) => n + 1) }, film ? PREVIEW_POLL_MS : RETRY_MS)
        return () => clearInterval(t)
      }, [st.pid, Boolean(film)])
      useSerialLoad(st.pid, (current) => getJson(`${ROUTE}/film?pid=${st.pid}&rev=${encodeURIComponent(rev)}`).then((v) => {
        if (!current()) return
        filmOk()
        // 内容没变（本机地址不带签名，换签名不算变）就不换对象，免得打断播放
        setFilm((old) => (old && JSON.stringify(old) === JSON.stringify(v) ? old : v))
      }, (e) => { if (current()) filmFailed(e) }), [rev, tick])
      const start = async () => {
        setBusy(true); setErr(null)
        try {
          await postExport(st.pid)
          refresh()
        } catch (e) { setErr({ text: zhErr(e.message), transient: e.transient === true }) } finally { setBusy(false) }
      }
      const live = film && film.supported
      const row = h('div', { className: 'hs-row' },
        ex && ex.running ? h('span', { className: 'hs-chip' }, `${live ? '导出中' : '生成中'} ${ex.progress || 0}%`)
          : h('button', { className: live ? 'hs-ghost' : 'hs-btn', disabled: busy, onClick: start, title: live ? '上面是按时间线直接播的简版预览；要文件就导出整片（按时长计费，要几分钟）' : undefined }, ex && ex.url ? '重新导出' : '导出整片'),
        ex && ex.url ? h('a', { className: 'hs-link', href: `${ex.url}${ex.url.includes('?') ? '&' : '?'}dl=1` }, '下载') : null)
      if (live) {
        // 和标准版一样：导出 / 下载放在播放控制那一行的右边
        const tools = h('span', { className: 'hs-tools' },
          ex && ex.running ? h('span', { className: 'hs-chip' }, `导出中 ${ex.progress || 0}%`)
            : h('button', { className: 'hs-ghost', disabled: busy, onClick: start, title: '上面是按时间线直接播的简版预览；要文件就导出整片（按时长计费，要几分钟）' }, busy ? '提交中…' : ex && ex.url ? '重新导出' : '导出整片'),
          ex && ex.url ? h('a', { className: 'hs-ghost', href: `${ex.url}${ex.url.includes('?') ? '&' : '?'}dl=1` }, '下载整片') : null)
        return h('div', { className: 'hs-sec hs-stick', ref: resize.boxRef, style: resize.style },
          resize.handle,
          h(FilmPlayer, { key: st.pid, plan: film, pid: st.pid, aspect: st.aspectRatio, tools }),
          exportFailLine(err, ex, '导出失败：'))
      }
      const [vw, vh] = dimsOf(null, meta, st.aspectRatio)
      return h('div', { className: `hs-sec${ex && ex.url ? ' hs-stick' : ''}`, ref: resize.boxRef, style: resize.style },
        ex && ex.url ? resize.handle : h('h4', null, '成片'),
        ex && ex.url ? h('div', { className: 'hs-fwrap' }, h('div', { className: `hs-vbox${vh > vw ? ' v' : ''}`, style: { aspectRatio: `${vw}/${vh}`, cursor: 'default' } },
          h('video', { className: 'hs-vb hs-fvid', ref: (v) => keepPlace(v, seekable(ex.url)), controls: true, playsInline: true, onLoadedMetadata: (e) => { const v = e.currentTarget; if (v.videoWidth && v.videoHeight) setMeta([v.videoWidth, v.videoHeight]) } }))) : null,
        !(ex && ex.url) && ex && ex.running ? h('div', { className: 'hs-box' }, `正在生成成片预览 ${ex.progress || 0}%，好了直接在这里播放`) : null,
        !film && !ex && !filmFail ? h('div', { className: 'hs-muted' }, '读取成片中…') : null,
        !ex ? failLine(filmFail, '读取成片失败：') : null,
        row,
        exportFailLine(err, ex, ''))
    }

    function Panel(props) {
      const sid = props && props.sessionId ? String(props.sessionId) : ''
      const info = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : undefined
      const visible = info && info.tab ? info.tab.visible === true : true
      useEffect(() => { setPanelShown(sid, visible) }, [sid, visible])
      useEffect(() => () => setPanelShown(sid, false), [sid])

      const [st, err, refresh] = useSession(sid)
      // 确认中、确认结果都记在发起确认的那个项目上：确认中切到别的项目，结果不显示到别的项目下
      const [busyFor, setBusyFor] = useState('')
      const [msgFor, setMsgFor] = useState({})
      const curPid = st && st.pid ? String(st.pid) : ''
      const busy = Boolean(busyFor) && busyFor === curPid
      const msg = msgFor[curPid] || null
      const confirmPid = curPid
      const setBusy = useCallback((v) => setBusyFor((cur) => (v ? confirmPid : cur === confirmPid ? '' : cur)), [confirmPid])
      // 每个项目各记各的确认结果：两个项目同时在确认时互不覆盖
      const setMsg = useCallback((m) => setMsgFor((cur) => { const n = { ...cur }; if (m) n[confirmPid] = m; else delete n[confirmPid]; return n }), [confirmPid])
      const plan = st && st.plan
      const firstHash = useRef(null)
      if (plan && (!firstHash.current || firstHash.current.pid !== st.pid)) firstHash.current = { pid: st.pid, hash: plan.planHash }
      const updated = plan && firstHash.current && firstHash.current.hash !== plan.planHash
      const planHash = plan ? plan.planHash : ''
      useEffect(() => { setMsg(null) }, [planHash])
      // 面板重新显示时立刻刷新一次
      useEffect(() => { if (visible && sid) refresh() }, [visible])
      const confirm = useConfirm(st && st.pid, planHash, st && st.cost ? st.cost.point : null, sid, setBusy, setMsg, refresh)

      if (st === undefined) return h('div', { className: 'hs-panel' }, h('div', { className: 'hs-pb' }, err ? failLine(err, '读取失败：') : h('div', { className: 'hs-muted' }, '读取中…')))
      if (st && st.off) {
        return h('div', { className: 'hs-panel' }, h('div', { className: 'hs-pb' },
          h('div', { className: 'hs-muted' }, '花生没有在这个会话所在的工作区启用。要在这里用花生，去左侧栏「插件」→ dsh-huasheng 的设置里把这个工作区加上。')))
      }
      if (!st || !st.pid) {
        return h('div', { className: 'hs-panel' }, h('div', { className: 'hs-pb' },
          st && st.hsProblem ? h('div', { className: 'hs-err' }, st.hsProblem) : null,
          h('div', { className: 'hs-muted' }, '这个会话还没有委托花生做视频。让 agent 用花生做视频后，规划书、确认付费和成片会显示在这里。'),
          st && st.autoPay ? h('div', { className: 'hs-muted' }, autoPayLine(st.autoPay)) : null))
      }
      const confirmed = (st.cost && st.cost.confirmed) || (msg && msg.ok)
      const awaiting = st.phase === 'awaiting_confirm' && plan
      // 项目不支持 pinned 时，不显示锁定 / 待填
      const pinned = st.pinnedFootage === true
      const toFill = (pinned && plan && plan.toFill) || []
      const canConfirm = !st.stale && awaiting && st.cost && !st.working && !busy && !confirmed && !toFill.length
      return h('div', { className: 'hs-panel', 'data-hs-panel': '1' },
        h('div', { className: 'hs-ph', ref: alignHeadRef },
          st.projects && st.projects.length > 1
            ? h('select', { className: 'hs-name hs-pick', value: st.pid, title: '这个会话操作过的项目', onChange: (e) => pickProject(sid, e.currentTarget.value) },
              (() => {
                // 花生还没起名的项目（规划中）不显示项目号，按顺序叫「新视频 1、2…」；只有一个没名字的就叫「新视频」
                const unnamed = st.projects.filter((p) => !(p.pid === st.pid ? st.name || p.name : p.name))
                return st.projects.map((p) => {
                  const nm = p.pid === st.pid ? st.name || p.name : p.name
                  const i = unnamed.indexOf(p)
                  const label = nm || (unnamed.length > 1 ? `新视频 ${i + 1}` : '新视频')
                  return h('option', { key: p.pid, value: p.pid }, `${label}${p.waiting ? '（待你确认）' : ''}`)
                })
              })())
            : h('span', { className: 'hs-name hs-ellipsis', title: st.name || '花生还没给这条视频起名' }, st.name || '新视频'),
          h(OpenLink, { url: st.url })),
        // 成片后：本项目累计花费、成片后已花 / 免问询额度。放在滚动区外面：在滚动区里它会被滚走，带着下面固定的预览一起往上挪
        st.spend && st.flow && !st.spend.over ? h('div', { className: 'hs-spend hs-muted', title: '按实际用量扣花生米：制作中的花费在建项目时已经同意过；成片后的修改累计达到免问询额度时 agent 会先问你' },
          `本项目已花 ${st.spend.total} 花生米${st.phase === 'done' || st.spend.after > 0 ? ` · 成片后 ${st.spend.after}${st.spend.limit > 0 ? ` / ${st.spend.limit}` : '（免问询已关）'}` : ''}`) : null,
        st.spend && st.flow && st.spend.over ? h(Overspend, { st, sid }) : null,
        // 花生标准版：首次制作的花费在确认时已经知道，成片后（或成片后已经花了）才显示这一行
        st.spend && !st.flow && (st.phase === 'done' || st.revising || st.spend.after > 0) ? h('div', { className: 'hs-spend hs-muted', title: '成片后的修改按用量扣花生米；成片后累计达到免问询额度时 agent 会先问你' },
          `本项目已花 ${st.spend.total} 花生米 · 成片后 ${st.spend.after}${st.spend.limit > 0 ? ` / ${st.spend.limit}` : '（免问询已关）'}`) : null,
        h(WorkStateLive, { key: sid, st, sid }),
        h('div', { className: 'hs-pb' },
          failLine(err, '状态刷新失败：'),
          updated && st.phase === 'awaiting_confirm' ? h('div', { className: 'hs-badge warn', style: { alignSelf: 'flex-start' } }, `规划书已更新到第 ${plan.version} 版`) : null,
          st.flow && (st.phase === 'waiting_answer' || st.awaitingInput) ? h(FlowAsk, { st, refresh, sid }) : null,
          st.flow && (st.phase === 'waiting_answer' || st.awaitingInput) ? h(FlowReply, { st, refresh, sid }) : null,
          // 成片过的工作流又在改：照旧放上一版成片，改好了自动换成新的
          st.flow && (st.phase === 'done' || st.seenDone) ? h(FlowDone, { key: `done:${st.pid}`, st, refresh }) : null,
          st.flow ? h(FlowCards, { key: `cards:${st.pid}`, tabShown: visible, pid: st.pid, phase: st.phase, seenDone: Boolean(st.seenDone), working: st.working, running: Boolean(st.working || st.flowRunning), waiting: !reviewOnly(st) && (st.phase === 'waiting_answer' || st.phase === 'awaiting_confirm' || st.awaitingInput === true), onSent: refresh, sid }) : null,
          !st.flow && st.phase === 'waiting_answer' && st.ask ? h('div', { className: 'hs-sec' },
            // 顶上已经说了「花生提了问题，你的 agent 正在回答」：这里只列问题，没有回答按钮（由 agent 在对话里答）
            h('ol', { className: 'hs-q' }, st.ask.questions.map((q, i) => h('li', { key: i }, q.question,
              q.options.length ? h('div', { className: 'hs-muted' }, q.options.join(' / ')) : null)))) : null,
          // 新版标准版：规划书已出、花生又在问问题。确认时 hs 会把每道题都答成同一句（和花生网页一样）
          awaiting && st.confirmAnswers && st.ask ? h('div', { className: 'hs-sec' },
            h('h4', null, '花生还提了问题'),
            h('ol', { className: 'hs-q' }, st.ask.questions.map((q, i) => h('li', { key: i }, q.question,
              q.options.length ? h('div', { className: 'hs-muted' }, q.options.join(' / ')) : null))),
            h('div', { className: 'hs-muted' }, `点确认会同时答复「${st.confirmAnswers}」`)) : null,
          st.askedHuman && st.askWhy === 'unknown' ? h('div', { className: 'hs-box' }, '暂时读不准这份规划书的报价，看完规划书和价格后在下面确认。') : null,
          // 制作中只要已有分镜出了画面，就照常显示预览（边改边看后面的分镜），顶部一行显示进度
          !st.flow && (st.phase === 'done' || (st.phase === 'producing' && st.clipsReady > 0)) ? h(DoneView, { key: `done:${st.pid}`, st, refresh }) : null,
          // 规划书只在等你确认时默认展开；其他阶段收成一行（标题里有版本、场景数、分镜数），想看再点开
          plan ? h(PlanView, { key: plan.planHash, plan, cost: st.cost, defaultOpen: st.phase === 'awaiting_confirm', pinned }) : null,
          // 对话默认收起：花生说的最新一句已经在顶上，想看完整对话再点开
          h(ChatView, { key: st.pid, pid: st.pid, open: false, refreshKey: `${st.state}:${st.working}:${st.runId}:${plan ? plan.planHash : ''}:${st.clipsReady}:${st.exported ? `${st.exported.id}:${st.exported.running}` : ''}` })),
        awaiting ? h('div', { className: 'hs-pf' },
          confirmed ? h('span', { className: 'hs-badge ok', style: { alignSelf: 'center' } }, '已确认付费')
            : h('button', { className: 'hs-btn', disabled: !canConfirm, onClick: confirm, 'data-hs-confirm': 'panel' },
              busy ? '确认中…' : `确认付费${st.cost ? ` ${st.cost.point} 花生米` : ''}并制作`),
          // 紧跟在按钮下面（底栏固定在面板底部，不随内容滚走）
          msg ? h('div', { className: msg.ok || msg.wait ? 'hs-muted' : 'hs-err', role: msg.ok || msg.wait ? 'status' : 'alert', 'data-hs-confirm-msg': msg.ok ? 'ok' : msg.wait ? 'wait' : 'error' }, msg.text) : null,
          !confirmed ? h(ConfirmNote, { toFill }) : null,
          st.working ? h('div', { className: 'hs-muted' }, '花生正在处理，处理完才能确认') : null,
          !st.working && st.stale ? h('div', { className: 'hs-muted' }, '正在读取最新状态，读到后才能确认') : null,
          !st.working && !st.stale && !st.cost ? h('div', { className: 'hs-muted' }, '价格还没读到，读到后才能确认') : null,
          !confirmed ? h('div', { className: 'hs-muted' }, '确认后开始制作并扣花生米；要改就在左边对话里告诉 agent') : null) : null)
    }

    /** 状态条宽度跟输入框卡片一致：找到输入框所在、带 max-width 的那层卡片，量它的宽度 */
    /**
     * 面板标题栏的下边线和左边对话区标题栏的下边线对齐：找左边对话区当前选中的标签往上第一个有下边框的容器，
     * 把标题栏的高度撑到同一条线。找不到或差得离谱就不动（各宿主布局不同，web 和桌面 app 的高度也不一样）。
     */
    const alignedHeads = new Set()
    function alignHead(el) {
      if (!el.isConnected) { alignedHeads.delete(el); return }
      const me = el.getBoundingClientRect()
      const tab = [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].find((t) => t.getBoundingClientRect().right <= me.left + 1)
      let line = null
      for (let c = tab; c && c !== document.body; c = c.parentElement) {
        if (parseFloat(getComputedStyle(c).borderBottomWidth) > 0) { line = c.getBoundingClientRect().bottom; break }
      }
      el.style.height = ''; el.style.paddingTop = ''; el.style.paddingBottom = ''
      if (line == null) return
      const want = Math.round(line - el.getBoundingClientRect().top)
      // 高度按对话区标题栏定，上下内边距清零、内容靠 align-items 居中，比默认矮也放得下
      if (want >= 28 && want <= 120) { el.style.height = `${want}px`; el.style.paddingTop = '0'; el.style.paddingBottom = '0' }
    }
    function alignHeadRef(el) {
      if (!el) return
      if (!alignedHeads.size && typeof window !== 'undefined') window.addEventListener('resize', () => alignedHeads.forEach(alignHead))
      alignedHeads.add(el)
      requestAnimationFrame(() => alignHead(el))
    }
    function useComposerWidth() {
      const ref = useRef(null)
      useEffect(() => {
        const el = ref.current
        if (!el || typeof ResizeObserver === 'undefined') return undefined
        const stack = el.parentElement && el.parentElement.parentElement
        const findCard = () => {
          const input = stack && stack.querySelector('textarea, [contenteditable="true"]')
          for (let c = input; c && c !== stack; c = c.parentElement) {
            if (getComputedStyle(c).maxWidth !== 'none') return c
          }
          return null
        }
        let card = findCard()
        const apply = () => {
          if (!card || !card.isConnected) card = findCard()
          if (card) el.style.maxWidth = `${Math.round(card.getBoundingClientRect().width)}px`
        }
        apply()
        const ro = new ResizeObserver(apply)
        if (stack) ro.observe(stack)
        if (card) ro.observe(card)
        return () => ro.disconnect()
      })
      return ref
    }

    // ---------- 输入框上方一行状态条：面板关着时的入口，并负责新结果到来时自动打开面板 ----------
    function DockBar(props) {
      const dockRef = useComposerWidth()
      const sid = props && props.session && props.session.sessionId ? String(props.session.sessionId) : ''
      const [st] = useSession(sid)
      const shown = usePanelShown(sid)
      const [hidden, setHidden] = useState(() => lsGet('dsh-huasheng:dock-hidden'))
      const resultKey = st && st.resultKey
      useEffect(() => {
        if (!sid || !resultKey) return
        const ackKey = `dsh-huasheng:opened:${sid}`
        if (lsGet(ackKey) === resultKey) return
        // 同一个结果只自动打开一次；用户关掉后不再弹
        if (shown || openPanel()) lsSet(ackKey, resultKey)
      }, [sid, resultKey])
      useActed(st && st.pid)
      const act = st && st.pid ? activity(st, liveActed(st)) : null
      // 「已用 N 分钟」按分钟走：半分钟重画一次，不读任何东西
      const now = useNow(30_000, Boolean(act && act.kind === 'working'))
      if (!st || !st.pid) return null
      const plan = st.plan
      const ds = dockState(st, act, now)
      const key = `${st.pid}:${st.phase}:${plan ? plan.planHash : ''}`
      if (hidden === key && st.phase !== 'awaiting_confirm') return null
      const hide = () => { setHidden(key); lsSet('dsh-huasheng:dock-hidden', key) }
      let line
      if (st.phase === 'awaiting_confirm' && plan) line = `规划书${plan.version ? `第 ${plan.version} 版` : ''}待确认${st.cost ? ` · 预估 ${st.cost.point} 花生米` : ''}`
      else if (st.phase === 'producing') line = `制作中${st.clipCount ? `：${st.clipsReady}/${st.clipCount} ${st.sentences ? '句' : '个分镜'}` : ''}`
      else if (st.phase === 'done') line = st.download ? `已存到 ${String(st.download.path).split('/').pop()}` : (st.clipCount ? (st.sentences ? (plan && plan.frameCount ? `${plan.frameCount} 个分镜` : `${st.clipCount} 句`) : `${st.clipCount} 个分镜`) : '')
      else if (st.phase === 'waiting_answer') line = st.flow ? (st.ask ? '花生提了问题，去面板看看' : st.awaitingText ? '花生在等你回复，去面板看看' : actionCardName(st) ? `在「${actionCardName(st)}」卡片上确认` : '花生在等你在卡片上确认') : '花生提了问题，你的 agent 会先回答'
      else if (st.phase === 'failed') line = '本轮出错'
      else line = '花生正在写规划书…'
      return h('div', { className: 'hs-line hs-dock', 'data-hs-card': 'dock', ref: dockRef },
        ds ? h('i', { className: `hs-dot${ds.kind === 'waiting' ? ' wait' : ds.kind === 'ready' ? ' ok' : ''}`, 'data-hs-dock-state': ds.kind }) : null,
        h('span', { className: 'hs-ellipsis' }, h('b', null, '花生'), st.name ? `　${st.name}　` : '　', h('span', { className: 'hs-muted' }, ds ? dockLine(st, ds, line) : line)),
        // 主动作只有一个：待确认时去面板确认；其他阶段打开（或切回）花生面板。面板已经开着也显示，点了会切到花生页
        st.phase === 'awaiting_confirm'
          ? h('button', { className: 'hs-ghost hs-go', onClick: openPanel, 'data-hs-open': 'dock' }, '去面板确认')
          : h('button', { className: 'hs-ghost', onClick: openPanel, 'data-hs-open': 'dock', title: shown ? '切到右侧花生面板' : '打开右侧花生面板' }, '花生面板'),
        // 去花生网页：成片后是精修、导出投稿；之前也能在网页上看同一个项目
        st.url ? h('a', { className: 'hs-ghost', href: st.url, target: '_blank', rel: 'noopener noreferrer', title: '在花生网页里打开这个项目' }, st.phase === 'done' ? '去花生精修 ↗' : '花生网页 ↗') : null,
        st.phase === 'awaiting_confirm' || st.working ? null : h('button', { className: 'hs-ghost bare', onClick: hide, title: '隐藏，状态变化后会再出现' }, '×'))
    }

    // ---------- 消息流里的 hs 工具调用：一行摘要 ----------
    const rawOf = (name) => (typeof name === 'string' && name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : String(name || ''))
    const parseArgs = (argsRaw) => { try { return argsRaw ? JSON.parse(argsRaw) : null } catch { return null } }

    /** 工具参数里发给花生的那段话（前 40 字）：新建视频的稿子、chat send 的修改意见、chat answer 的回答 */
    function sentPreview(raw, argsRaw) {
      const a = parseArgs(argsRaw)
      if (!a || typeof a.command !== 'string') return ''
      const argv = Array.isArray(a.argv) ? a.argv.map(String) : []
      const flag = (k) => { const i = argv.indexOf(k); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '' }
      const bare = () => { const out = []; for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) { if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) i++; continue } out.push(argv[i]) } return out }
      let t = ''
      if (a.command === 'project create') t = flag('--script')
      else if (a.command === 'chat send' || a.command === 'chat answer') t = bare().join('；')
      else if (a.command === 'clip edit') t = flag('--text')
      t = t.replace(/\s+/g, ' ').trim()
      return t.length > 40 ? `${t.slice(0, 40)}…` : t
    }

    const STATE = { QUEUED: '排队中', PLANNING: '规划中', PAUSED: '等回答', PLAN_READY: '规划书待确认', PRODUCING: '制作中', READY: '已成片', FAILED: '出错', UNSUPPORTED: '不支持' }

    function RunningLine({ raw, argsRaw }) {
      const label = labelOf(raw, parseArgs(argsRaw))
      const [sec, setSec] = useState(0)
      useEffect(() => {
        const t0 = Date.now()
        const timer = setInterval(() => setSec(Math.round((Date.now() - t0) / 1000)), 1000)
        return () => clearInterval(timer)
      }, [])
      const sent = sentPreview(raw, argsRaw)
      return h('div', { className: 'hs-tool', 'data-hs-card': 'running' },
        h('span', { className: 'hs-ellipsis' }, h('b', null, '花生'), ` · ${label}…`, sent ? `　${sent}` : ''),
        h('span', null, `${sec}s`))
    }

    /** MCP 结果里的结构化内容：hs 把它作为一段 JSON 文本放在内容里 */
    function structuredOf(content) {
      for (const c of Array.isArray(content) ? content : []) {
        const t = c && typeof c.text === 'string' ? c.text.trim() : ''
        // 文本块可能是「一行说明 + JSON」合在一起
        const starts = t.startsWith('{') ? [0] : []
        for (let i = t.indexOf('\n{'); i >= 0; i = t.indexOf('\n{', i + 1)) starts.push(i + 1)
        for (const i of starts) { try { return JSON.parse(t.slice(i)) } catch {} }
      }
      return null
    }

    /** hs 的原文多是英文：只留有中文的那句（花生的回复、守卫的说明），英文的不露出 */
    const zhLine = (t) => { const line = String(t || '').split('\n').map((x) => x.trim()).find(Boolean) || ''; return /[\u4e00-\u9fff]/.test(line) ? line.slice(0, 120) : '' }

    function summaryOf(raw, sc, text) {
      if (sc && sc.saved_to) return `成片已存到 ${sc.saved_to}`
      if (sc && sc.saving_to) return `正在把成片存到 ${sc.saving_to}`
      if (sc && sc.state) {
        const parts = [sc.title || sc.name || (sc.pid ? '新视频' : ''), STATE[sc.state] || '']
        if (sc.state === 'PLAN_READY' && sc.cost_points !== undefined) parts.push(`报价 ${sc.cost_points} 花生米`)
        else if (sc.cost && sc.cost.estimate !== undefined) parts.push(`报价 ${sc.cost.estimate} 花生米`)
        return parts.filter(Boolean).join(' · ')
      }
      if (sc && sc.action && sc.action.summary) return zhLine(sc.action.summary)
      return zhLine(text)
    }

    /** hs 工具的错误是不是限流、超时这类会自己好的（hs 的错误 JSON 里 code / retryable） */
    const TRANSIENT_TOOL_CODES = new Set(['RATE_LIMITED', 'TIMEOUT', 'DEADLINE_EXCEEDED'])
    function transientToolError(block, text) {
      const sc = block && (block.structuredContent || block.structured_content)
      if (sc && typeof sc === 'object' && (TRANSIENT_TOOL_CODES.has(sc.code) || (sc.error && TRANSIENT_TOOL_CODES.has(sc.error.code)))) return true
      return /"code"\s*:\s*"(RATE_LIMITED|TIMEOUT|DEADLINE_EXCEEDED)"|\b(RATE_LIMITED|DEADLINE_EXCEEDED)\b/.test(String(text || ''))
    }

    function ToolView(props) {
      const { phase, block, toolName } = props
      // agent 用完一次花生工具：慢轮询的面板马上读一次（它可能刚建了项目、改了成片）
      useEffect(() => { if (phase === 'result') wakeSessions() }, [phase])
      const raw = rawOf(toolName)
      if (phase !== 'result') return h(RunningLine, { raw, argsRaw: block && block.argsRaw })
      const text = (block && Array.isArray(block.content) ? block.content.map((c) => (c && c.text) || '').join('\n') : '').replace(/^Error:\s*/, '')
      const argsRaw = block && block.call && block.call.argsRaw
      const label = labelOf(raw, parseArgs(argsRaw))
      const sent = sentPreview(raw, argsRaw)
      if (block && block.isError) {
        // 守卫拦下、交给用户的（面板确认 / 投稿 / 删除）；读价出错、没核过价这类是让 agent 稍后重试，不算交给用户
        const held = /已在右侧花生面板请用户确认|必须由用户本人操作|dsh-huasheng 只支持 hs/.test(text)
        // 限流、超时：agent 会等一会儿重试，不标红
        const later = !held && transientToolError(block, text)
        const why = zhLine(text).split('。')[0]
        return h('div', { className: 'hs-tool', 'data-hs-card': held ? 'held' : later ? 'later' : 'error' },
          h('span', { className: `hs-ellipsis ${held || later ? '' : 'hs-err'}`, title: zhLine(text) || undefined }, h('b', null, '花生'),
            ` · ${label}　${held ? `交给你：${why}` : later ? '花生这会儿忙，稍后重试' : (why || '没成功')}`),
          held && sidebarRight ? h('button', { className: 'hs-link', onClick: openPanel }, '去确认') : null)
      }
      const sc = structuredOf(block && block.content)
      const line = summaryOf(raw, sc, text)
      return h('div', { className: 'hs-tool', 'data-hs-card': (sc && sc.state) || raw },
        h('span', { className: 'hs-ellipsis', title: sent ? `${sent}\n${line}` : line }, h('b', null, '花生'), ` · ${label}`, sent ? `　${sent}` : '', line ? `　${line}` : ''))
    }


    // ---------- 左侧栏「花生」首页 ----------
    let uiWorkspace = null
    async function homePost(path, body) {
      const r = await fetch(`${ROUTE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-huasheng': 'home-by-human' }, body: JSON.stringify(body || {}) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(zhErr(j.error))
      return j
    }
    const STARTERS = [
      { title: '从选题聊起', desc: '还没想好做什么：先和我聊选题和切入点，再一起写稿', prompt: '我想用花生做一条视频，还没想好做什么。先帮我想想选题和切入点，定了再一起写口播稿。' },
      { title: '我有稿子', desc: '已经有口播稿：贴进来，我帮你理一遍再交给花生', prompt: '我有一份口播稿，帮我用花生做成视频：\n\n（把稿子贴在这里）' },
      { title: '用我的素材', desc: '用本地的视频和图片：导入素材库、分析好再开工', descPinned: '用本地的视频和图片：挑好片段，直接指定给要用的分镜', prompt: '我想用自己的素材做一条视频。素材在：（写上文件夹或文件路径）\n主题是：' },
    ]
    function startWith(prompt) {
      if (uiWorkspace && typeof uiWorkspace.startSession === 'function') uiWorkspace.startSession(undefined, { prompt, whenDraftExists: 'append' })
    }

    function PrefEditor({ pref, onDone }) {
      const [name, setName] = useState(pref ? pref.name : '')
      const [content, setContent] = useState(pref ? pref.content : '')
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const save = async () => {
        setBusy(true); setErr('')
        try { await homePost('/home/pref', { id: pref ? pref.id : undefined, name, content }); onDone(true) } catch (e) { setErr(zhErr(e.message || e)) } finally { setBusy(false) }
      }
      return h('div', { className: 'hs-pref on' },
        h('input', { className: 'hs-in', placeholder: '名字，比如「电竞人物解说」', value: name, maxLength: 64, onChange: (e) => setName(e.target.value) }),
        h('textarea', { className: 'hs-in', placeholder: '想要的调性、语速、画面、动画多少、禁忌……花生做每条视频时都会参考', value: content, maxLength: 4096, onChange: (e) => setContent(e.target.value) }),
        err ? h('div', { className: 'hs-err' }, err) : null,
        h('div', { className: 'hs-row' },
          h('button', { className: 'hs-btn', disabled: busy || !name.trim() || !content.trim(), onClick: save }, busy ? '保存中…' : '保存'),
          h('button', { className: 'hs-ghost', onClick: () => onDone(false) }, '取消'),
          h('span', { className: 'hs-muted' }, '存在你的花生账号里，花生网页的「创作偏好」里也能看到')))
    }

    /**
     * 卡片状态：flow 项目在 project ls 里 progress 恒为 0，先不写「未完成」；
     * 首页前几张会用 /home/project 读到的真实 phase 补上。读不到就只写 progress>=100 的「已出片」。
     */
    const PHASE_LABEL = { done: '已出片', producing: '制作中', planning: '规划中', awaiting_confirm: '待确认', waiting_answer: '等待回答', failed: '出错' }
    const projectState = (p, m) => (m && m.phase ? (PHASE_LABEL[m.phase] || '') : Number(p.progress) >= 100 ? '已出片' : '')
    const projectTitle = (p) => p.name || '未命名项目'
    const projectFirst = (p) => [...(p.name || '视')][0]
    /** 创建时间（unix 秒）→「3 小时前」；一个月以前写日期 */
    function timeAgo(sec) {
      const t = Number(sec) * 1000
      if (!Number.isFinite(t) || t <= 0) return ''
      const d = Date.now() - t
      if (d < 60_000) return '刚刚'
      if (d < 3600_000) return `${Math.floor(d / 60_000)} 分钟前`
      if (d < 86400_000) return `${Math.floor(d / 3600_000)} 小时前`
      if (d < 30 * 86400_000) return `${Math.floor(d / 86400_000)} 天前`
      const x = new Date(t)
      return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`
    }

    /**
     * 卡片封面：列表里的封面优先（稳定 CDN），它挂了再试时间线封面，最后退回占位字。
     * 别让浏览器显示破图：时间线封面是签名地址，过期/跨环境时会 403。
     */
    function ProjectCover({ p, meta }) {
      const listCover = p.cover || ''
      const metaCover = (meta && meta.cover) || ''
      const [src, setSrc] = useState(listCover || metaCover)
      const [bad, setBad] = useState(false)
      useEffect(() => { setSrc(listCover || metaCover); setBad(false) }, [listCover, metaCover])
      if (!src || bad) return h('span', { className: 'hs-proj-cover' }, projectFirst(p))
      return h('span', { className: 'hs-proj-cover' },
        h('img', {
          src,
          alt: '',
          loading: 'lazy',
          referrerPolicy: 'no-referrer',
          onError: () => { if (src !== metaCover && metaCover) setSrc(metaCover); else setBad(true) },
        }))
    }

    /** 首页的一张项目卡：点「继续做」开新会话接手，不在这里播放或编辑 */
    function ProjectCard({ p, meta, onTake }) {
      const title = projectTitle(p)
      const state = projectState(p, meta)
      return h('div', { className: 'hs-proj' },
        h('button', { className: 'hs-proj-main', title: `继续做《${title}》`, onClick: () => onTake(p) },
          h(ProjectCover, { p, meta }),
          h('b', { className: 'hs-ellipsis' }, title),
          h('span', { className: 'hs-muted hs-proj-meta' }, timeAgo(p.created_at), state ? ` · ${state}` : '')),
        h('div', { className: 'hs-proj-act' },
          h('button', { className: 'hs-btn hs-btn-sm', onClick: () => onTake(p) }, '继续做'),
          p.url ? h(OpenLink, { url: p.url }) : null))
    }

    /** 全部项目按需读取，搜的是整批标题，而不是首页的 6 条。 */
    function AllProjects({ scope, total, onClose, onTake }) {
      const [q, setQ] = useState('')
      const [result, setResult] = useState(null)
      const [attempt, setAttempt] = useState(0)
      const request = useRef(null)
      useEffect(() => {
        let canceled = false
        const url = `${ROUTE}/home/projects?all=1&scope=${encodeURIComponent(scope)}${attempt ? '&refresh=1' : ''}`
        if (request.current?.attempt !== attempt || request.current?.scope !== scope) {
          request.current = { attempt, scope, response: getJson(url) }
        }
        request.current.response.then((j) => {
          if (canceled) return
          setResult(j.error ? { error: j.error } : j.scope !== scope
            ? { error: '花生登录已变化，请关闭并刷新我的项目' } : j)
        }).catch(() => {
          if (!canceled) setResult({ error: '读不到项目列表' })
        })
        return () => { canceled = true }
      }, [scope, attempt])
      const list = result?.projects || []
      const k = q.trim().toLowerCase()
      const rows = k ? list.filter((p) => projectTitle(p).toLowerCase().includes(k)) : list
      return h('div', { className: 'hs-mask', onClick: onClose },
        h('div', { className: 'hs-modal', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'hs-row' },
            h('b', null, `全部项目（${result?.total ?? total}）`),
            h('button', { className: 'hs-ghost bare', style: { marginLeft: 'auto' }, onClick: onClose }, '关闭')),
          !result ? h('div', { className: 'hs-muted', role: 'status' }, '正在读取全部项目…') : result.error
            ? h('div', { className: 'hs-row' }, h('span', { className: 'hs-err' }, result.error),
              h('button', { className: 'hs-ghost bare', onClick: () => { setResult(null); setAttempt((n) => n + 1) } }, '重试')) : null,
          result?.total > list.length ? h('div', { className: 'hs-muted' }, `已加载最近 ${list.length} 个项目，搜索范围为已加载项目。`) : null,
          result?.projects ? h('input', { className: 'hs-in', placeholder: '按标题搜', value: q, autoFocus: true, onChange: (e) => setQ(e.target.value) }) : null,
          result?.projects ? h('div', { className: 'hs-proj-list' }, rows.length
            ? rows.map((p) => h('div', { key: p.pid, className: 'hs-proj-row' },
              p.cover
                ? h('img', { className: 'hs-proj-th', src: p.cover, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' })
                : h('span', { className: 'hs-proj-th' }, projectFirst(p)),
              h('div', { className: 'hs-proj-info' },
                h('div', { className: 'hs-ellipsis' }, projectTitle(p)),
                h('div', { className: 'hs-muted', style: { fontSize: 11 } }, timeAgo(p.created_at), ' · ', projectState(p))),
              h('button', { className: 'hs-btn hs-btn-sm', onClick: () => { onClose(); onTake(p) } }, '继续做'),
              p.url ? h(OpenLink, { url: p.url }) : null))
            : h('div', { className: 'hs-muted' }, k ? '没有匹配的项目。' : '还没有项目。')) : null))
    }

    function HomeVideos({ tabs }) {
      const [home, setHome] = useState(null)
      const [prefs, setPrefs] = useState(null)
      const [prefErr, prefOk, prefFail] = useReadFail()
      const [voices, setVoices] = useState(null)
      const alive = useRef(true)
      useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
      const [account, setAccount] = useState(null)
      const [editing, setEditing] = useState(null) // null | 'new' | id
      const [open, setOpen] = useState({})
      const [all, setAll] = useState(false)
      const [limit, setLimit] = useState('')
      const [msg, setMsg] = useState('')
      const [projectList, setProjectList] = useState(null)
      const [projBusy, setProjBusy] = useState(true)
      const [projErr, setProjErr] = useState('')
      const [projOpen, setProjOpen] = useState(false)
      const [meta, setMeta] = useState(null)
      const projectReq = useRef(null)
      const [openedAt] = useState(() => performance.now())
      const firstCard = useRef(false)
      const projects = projectList?.projects
      const projectScope = projectList?.scope
      // 暂时读不到：不报错，过一会儿再读；没登录的等用户登录
      const loadPrefs = useCallback(function load() {
        return getJson(`${ROUTE}/home/prefs`).then((j) => { if (alive.current) { setPrefs(j.preferences || []); prefOk() } }).catch((e) => {
          if (!alive.current) return
          prefFail(e)
          if (!e.login) setTimeout(() => { if (alive.current) load() }, RETRY_MS)
        })
      }, [])
      // 我的项目：账号级列表，读不到不影响下面的设置区
      const loadProjects = useCallback((refresh = false) => {
        if (projectReq.current) return projectReq.current
        setProjBusy(true)
        setProjErr('')
        const accept = (j) => {
          if (j.error) {
            setProjectList((cur) => j.scope && cur?.scope === j.scope ? cur : null)
            setProjErr(j.error)
          } else {
            setProjectList(j)
          }
        }
        const url = `${ROUTE}/home/projects`
        projectReq.current = getJson(refresh ? `${url}?refresh=1` : url).then(async (j) => {
          if (!alive.current) return
          accept(j)
          if (j.stale) {
            const latest = await getJson(`${url}?refresh=1`)
            if (alive.current) accept(latest)
          }
        }).catch(() => {
          if (alive.current) setProjErr('暂时读不到项目列表，过一会儿再试')
        }).finally(() => {
          projectReq.current = null
          if (alive.current) setProjBusy(false)
        })
        return projectReq.current
      }, [])
      const hasProjects = Boolean(projects?.length)
      useEffect(() => {
        if (!hasProjects || firstCard.current) return
        firstCard.current = true
        try { performance.measure('huasheng:home:first-project-card', { start: openedAt }) } catch {}
      }, [hasProjects, openedAt])
      // 前几张卡片补真实状态和封面：列表里 flow 项目的 progress 恒为 0、cover 也常常空着；
      // 只补首页可见的 6 张（两张并发），其余留占位，不逐项去读。
      const isSnapshot = projectList?.stale === true
      useEffect(() => {
        if (isSnapshot || !projects?.length) return
        let stop = false
        const todo = projects.slice(0, 6).filter((p) => !p.cover || Number(p.progress) < 100)
        let i = 0
        const run = () => {
          if (stop || i >= todo.length) return
          const p = todo[i++]
          getJson(`${ROUTE}/home/project?pid=${p.pid}&scope=${encodeURIComponent(projectScope || '')}`).then((m) => {
            if (stop || !m || !(m.phase || m.cover)) return
            setMeta((x) => ({ scope: projectScope, byPid: { ...(x?.scope === projectScope ? x.byPid : {}), [p.pid]: m } }))
          }).catch(() => {}).finally(() => { if (!stop) setTimeout(run, 120) })
        }
        run(); run()
        return () => { stop = true }
      }, [projects, projectScope, isSnapshot])
      useEffect(() => {
        loadProjects()
        getJson(`${ROUTE}/home`).then((j) => { setHome(j); setLimit(String(j.autoPay?.limit ?? '')) }).catch(() => {})
        loadPrefs()
        const loadVoices = () => getJson(`${ROUTE}/home/voices`).then((j) => { if (alive.current) setVoices(j.voices || []) }).catch((e) => {
          if (!alive.current) return
          if (e.transient) setTimeout(() => { if (alive.current) loadVoices() }, RETRY_MS)
          else setVoices([])
        })
        loadVoices()
        getJson(`${ROUTE}/home/account`).then(setAccount).catch(() => {})
      }, [])
      const flash = (t) => { setMsg(t); setTimeout(() => setMsg(''), 2500) }
      const setDefault = async (patch, note) => {
        try { const j = await homePost('/home/settings', patch); setHome((x) => ({ ...x, ...j })); if (note) flash(note) } catch (e) { flash(`没保存上：${zhErr(e.message)}`) }
      }
      const savePay = async (enabled) => {
        // 关掉免问询支付时不看额度输入框（清空了也能关）；沿用已存的额度
        const n = enabled ? Number(limit) : Number(home?.autoPay?.limit ?? limit)
        if (!Number.isInteger(n) || n < 0) return flash('额度要是不小于 0 的整数')
        try { const j = await homePost('/home/autopay', { enabled, limit: n }); setHome((x) => ({ ...x, autoPay: j })); flash('已保存') } catch (e) { flash(`没保存上：${zhErr(e.message)}`) }
      }
      const remove = async (p) => {
        if (!window.confirm(`删除偏好「${p.name}」？删除后找不回来，花生网页上也会一起删掉。`)) return
        try { await homePost('/home/pref/rm', { id: p.id }); if (home && home.preferenceId === p.id) setHome((x) => ({ ...x, preferenceId: null })); loadPrefs() } catch (e) { flash(`没删掉：${zhErr(e.message)}`) }
      }
      const pay = home ? home.autoPay : null
      const defId = home ? home.preferenceId : null
      // 唤醒一个已有项目：开新会话，把完整的一句话填进输入框；agent 读完后在右侧面板打开它（成片看片、没成片看规划书）
      const takeOver = (p) => startWith(`打开花生项目《${projectTitle(p)}》（项目 ${p.pid}），先在右侧面板打开，我看看。`)
      return h('div', { className: 'hs-home' }, h('div', { className: 'hs-home-in' },
        h('div', null,
          h('h2', null, '花生AI'),
          tabs,
          h('div', { className: 'hs-muted', style: { fontSize: 13, marginTop: 10 } }, '和 DeepSeek 一起想选题、写稿，花生负责把稿子做成视频。'),
          home && home.hsProblem ? h('div', { className: 'hs-err', style: { fontSize: 13, marginTop: 8 } }, home.hsProblem) : null),
        h('section', null,
          h('h3', null, '开始做视频'),
          h('div', { className: 'hs-start' }, STARTERS.map((x) => h('button', { key: x.title, onClick: () => startWith(x.prompt) },
            h('b', null, x.title), h('span', { className: 'hs-muted' }, x.descPinned && home && home.pinnedFootage ? x.descPinned : x.desc)))),
        ),
        h('section', null,
          h('h3', null, '我的项目', h('span', { className: 'hs-muted' }, '点「继续做」开一个新会话，接着这个项目改')),
          projErr ? h('div', { className: 'hs-err' }, projErr) : null,
          !hasProjects && projBusy ? h('div', { className: 'hs-muted', role: 'status' }, '读取中…') : null,
          hasProjects
            ? h('div', { className: 'hs-projs' }, projects.map((p) => h(ProjectCard, { key: p.pid, p, meta: meta?.scope === projectScope ? meta?.byPid[p.pid] : null, onTake: takeOver })))
            : (projectList && !projErr && !projBusy ? h('div', { className: 'hs-muted' }, '花生账号里还没有项目。') : null),
          h('div', { className: 'hs-row' },
            projectList?.total > projects?.length ? h('button', { className: 'hs-ghost', onClick: () => setProjOpen(true) }, `全部项目（${projectList.total}）`) : null,
            h('button', { className: 'hs-ghost bare', disabled: projBusy, onClick: () => loadProjects(true) }, projBusy && hasProjects ? '刷新中…' : '刷新')),
          projOpen && projectList ? h(AllProjects, { key: projectScope, scope: projectScope, total: projectList.total, onClose: () => setProjOpen(false), onTake: takeOver }) : null),
        h('section', null,
          h('h3', null, '创作偏好', h('span', { className: 'hs-muted' }, '选一条作为默认，新视频都会带上')),
          failLine(prefErr, '读不到偏好：'),
          prefs === null && !prefErr ? h('div', { className: 'hs-muted' }, '读取中…') : null,
          h('div', { className: 'hs-list' },
            prefs && prefs.length ? h('label', { className: 'hs-sw hs-muted' },
              h('input', { type: 'radio', checked: !defId, onChange: () => setDefault({ preferenceId: null }, '已改为不带默认偏好') }), '不带默认偏好（每次按对话里说的做）') : null,
            ...(prefs || []).filter((p, i) => all || i < 4 || p.id === defId || p.id === editing).map((p) => editing === p.id
              ? h(PrefEditor, { key: p.id, pref: p, onDone: (ok) => { setEditing(null); if (ok) loadPrefs() } })
              : h('div', { key: p.id, className: `hs-pref${defId === p.id ? ' on' : ''}${open[p.id] ? ' open' : ''}` },
                h('div', { className: 'hs-pref-h' },
                  h('input', { type: 'radio', checked: defId === p.id, title: '设为默认', onChange: () => setDefault({ preferenceId: p.id }, `默认偏好改为「${p.name}」`) }),
                  h('b', null, p.name),
                  defId === p.id ? h('span', { className: 'hs-badge ok' }, '默认') : null,
                  h('button', { className: 'hs-ghost bare', onClick: () => setOpen((o) => ({ ...o, [p.id]: !o[p.id] })) }, open[p.id] ? '收起' : '展开'),
                  h('button', { className: 'hs-ghost', onClick: () => setEditing(p.id) }, '编辑'),
                  h('button', { className: 'hs-ghost', onClick: () => remove(p) }, '删除')),
                h('div', { className: 'hs-pref-c hs-muted' }, p.content))),
            editing === 'new'
              ? h(PrefEditor, { pref: null, onDone: (ok) => { setEditing(null); if (ok) loadPrefs() } })
              : h('div', { className: 'hs-row' },
                h('button', { className: 'hs-ghost', onClick: () => setEditing('new') }, '+ 新建偏好'),
                prefs && prefs.length > 4 ? h('button', { className: 'hs-ghost bare', onClick: () => setAll((v) => !v) }, all ? '收起' : `显示全部 ${prefs.length} 条`) : null))),
        h('section', null,
          h('h3', null, '常用设置', h('span', { className: 'hs-muted' }, '新视频的默认值，对话里另说就按对话的')),
          h('div', { className: 'hs-sec' },
            h('div', { className: 'hs-row' }, h('label', null, '画幅'),
              h('div', { className: 'hs-seg' },
                [[null, '不指定'], ['16:9', '横屏 16:9'], ['9:16', '竖屏 9:16']].map(([v, t]) => h('button', { key: t, className: (home && home.aspect) === v ? 'on' : '', onClick: () => setDefault({ aspect: v }, '已保存') }, t)))),
            h('div', { className: 'hs-row' }, h('label', null, '音色'),
              h('select', { className: 'hs-in', style: { width: 260 }, value: (home && home.voice) || '', onChange: (e) => setDefault({ voice: e.target.value || null }, '已保存') },
                h('option', { value: '' }, voices === null ? '读取中…' : '不指定（花生按内容挑）'),
                ...(voices || []).map((v) => h('option', { key: v.name, value: v.name }, `${v.name}${v.style ? ` · ${v.style}` : ''}`))),
              (() => { const v = (voices || []).find((x) => x.name === (home && home.voice)); return v && v.preview ? h('audio', { src: v.preview, controls: true, style: { height: 28 } }) : null })()))),
        h('section', null,
          h('h3', null, '花钱规则'),
          h('div', { className: 'hs-box hs-sec' },
            h('div', null, '开始制作（确认规划书）每次都要你批准价格：agent 会弹窗问你，你也可以在右侧花生面板点确认。下面的免问询额度只管开工之后：生成视频、换音色这类单次报价，以及成片后累计的修改。'),
            pay ? h('div', { className: 'hs-row' },
              h('label', { className: 'hs-sw' }, h('input', { type: 'checkbox', checked: pay.enabled, onChange: (e) => savePay(e.target.checked) }), '免问询支付'),
              h('span', null, '额度'),
              h('input', { className: 'hs-in', style: { width: 90 }, type: 'number', min: 0, value: limit, disabled: !pay.enabled, onChange: (e) => setLimit(e.target.value) }),
              h('span', null, '花生米'),
              h('button', { className: 'hs-ghost', disabled: !pay.enabled || String(pay.limit) === limit, onClick: () => savePay(true) }, '保存额度')) : h('div', { className: 'hs-muted' }, '读取中…'))),
        h('section', null,
          h('h3', null, '账户'),
          account ? h('div', { className: 'hs-acc' },
            h('span', null, h('b', null, account.balance), ' 花生米'),
            h('span', { className: 'hs-muted' }, account.vip ? account.vip : '非会员'),
            account.expireDays !== null ? h('span', { className: 'hs-muted' }, `最近一批 ${account.expireDays} 天后到期`) : null) : h('div', { className: 'hs-muted' }, '读取中…'),
          home && home.site ? h('div', { style: { marginTop: 8 } }, h('a', { className: 'hs-link', href: home.site, target: '_blank', rel: 'noopener noreferrer', title: '在花生网页上看会员、充值和花生米明细' }, '查看详细信息 ↗')) : null),
        msg ? h('div', { className: 'hs-muted', style: { position: 'sticky', bottom: 12, alignSelf: 'center', background: CARD2, padding: '4px 12px', borderRadius: 999 } }, msg) : null))
    }

    // 花生 logo（单色，跟随主题文字色；取自花生网页的 huasheng-logo-fill）
    const HUASHENG_LOGO = 'M11.87705 3.85146C16.3436 3.51056 13.9407 4.92708 15.4547 6.2631C17.3741 7.95675 16.5099 9.7094 17.0304 12.21765C17.62905 15.10175 19.0485 17.11085 18.734 19.58145C20.2356 19.11655 21.17635 18.3234 21.4386 17.3451C21.62705 16.64175 21.46835 15.8519 20.96055 15.0248C20.45175 14.19615 19.60685 13.3575 18.4874 12.59315C18.2975 12.4634 18.2484 12.20405 18.37805 12.01405C18.50785 11.8241 18.76715 11.77545 18.95715 11.90515C20.1419 12.7141 21.08295 13.6318 21.67055 14.58875C22.2591 15.5473 22.50785 16.573 22.2433 17.56045C21.8155 19.1569 20.1939 20.15985 18.14415 20.5946C16.06925 21.03465 13.42375 20.9295 10.69055 20.19715C7.95745 19.46485 5.61415 18.2333 4.03723 16.81485C2.47941 15.41345 1.57633 13.73405 2.00403 12.1376C2.32607 10.93575 3.33078 10.06815 4.66467 9.5326C4.87822 9.4469 5.12095 9.551 5.20665 9.76455C5.29225 9.978 5.18865 10.22035 4.97522 10.30605C3.77656 10.7873 3.03805 11.49925 2.8092 12.3529C2.50511 13.4878 3.1149 14.8643 4.59436 16.1952C5.2416 16.77745 6.0381 17.33235 6.95325 17.83195C7.01355 16.16895 7.4881 14.7485 7.32485 13.6049C6.9619 11.0653 6.05145 8.7937 7.42395 6.6288C8.50835 4.91868 9.51675 4.03163 11.87705 3.85146zM11.86 8.68005C11.40715 8.68015 11.0397 9.16375 11.03965 9.76015C11.03975 10.3565 11.4072 10.8397 11.86 10.83975C12.31275 10.8397 12.6797 10.3565 12.6798 9.76015C12.67975 9.16375 12.3128 8.68015 11.86 8.68005zM14.49965 8.68005C14.0469 8.6803 13.67985 9.16385 13.6798 9.76015C13.6799 10.3564 14.04695 10.83955 14.49965 10.83975C14.95245 10.83975 15.31985 10.3565 15.31995 9.76015C15.3199 9.1637 14.9525 8.68005 14.49965 8.68005zM2.48644 3.05654C2.50784 2.99437 2.59543 2.99437 2.61682 3.05654L3.1217 4.52383C3.12794 4.5417 3.14156 4.55655 3.15881 4.56435L4.46252 5.1537C4.51648 5.1783 4.51662 5.2552 4.46252 5.2797L3.15881 5.86905C3.14147 5.8769 3.12789 5.89155 3.1217 5.90955L2.61682 7.37685C2.59527 7.43855 2.508 7.43855 2.48644 7.37685L1.98157 5.90955C1.97539 5.8916 1.96175 5.8769 1.94446 5.86905L0.64075 5.2797C0.58667 5.2552 0.58676 5.1783 0.64075 5.1537L1.94446 4.56435C1.96172 4.55655 1.97533 4.54171 1.98157 4.52383L2.48644 3.05654zM5.08655 2.80605C5.1083 2.7447 5.19525 2.74463 5.2169 2.80605L5.3678 3.23769C5.3741 3.25549 5.38765 3.27001 5.4049 3.27773L5.8092 3.45693C5.86385 3.48128 5.86395 3.5591 5.8092 3.5834L5.4049 3.7626C5.38755 3.77034 5.3741 3.78519 5.3678 3.80312L5.2169 4.23427C5.19525 4.29575 5.1083 4.29568 5.08655 4.23427L4.93518 3.80312C4.92889 3.78518 4.91543 3.77034 4.89807 3.7626L4.49377 3.5834C4.43915 3.55904 4.4391 3.48124 4.49377 3.45693L4.89807 3.27773C4.91536 3.27003 4.92885 3.25552 4.93518 3.23769L5.08655 2.80605z'
    const HOME_TAB_KEY = 'dsh-huasheng.home.tab'
    /** 左侧栏「花生AI」首页：做视频 / Flow 工作台两个页签。打开过的页签留着不卸载，切回来不用重读 */
    function HomePage() {
      const [tab, setTab] = useState(() => { try { return localStorage.getItem(HOME_TAB_KEY) === 'workbench' ? 'workbench' : 'videos' } catch { return 'videos' } })
      const [opened, setOpened] = useState(() => ({ [tab]: true }))
      const pick = (t) => { setTab(t); setOpened((o) => (o[t] ? o : { ...o, [t]: true })); try { localStorage.setItem(HOME_TAB_KEY, t) } catch {} }
      const tabs = h('div', { className: 'hs-wb-tabs hs-home-tabs', role: 'tablist' },
        h('button', { role: 'tab', 'aria-selected': tab === 'videos', className: tab === 'videos' ? 'on' : '', onClick: () => pick('videos') }, '做视频'),
        h('button', { role: 'tab', 'aria-selected': tab === 'workbench', className: tab === 'workbench' ? 'on' : '', onClick: () => pick('workbench') }, 'Flow 工作台'))
      const pane = (t, el) => (opened[t] ? h('div', { key: t, style: { height: '100%', display: tab === t ? 'block' : 'none' } }, el) : null)
      return h('div', { style: { height: '100%' } }, pane('videos', h(HomeVideos, { tabs })), pane('workbench', h(WorkbenchPage, { tabs })))
    }

    function HomeIcon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none' }, h('path', { d: HUASHENG_LOGO, fill: 'currentColor' }))
    }

    // ---------- Flow 工作台 ----------
    const WB_DIR_KEY = 'dsh-huasheng.workbench.dir'
    const WB_KIND = {
      agent: ['模型', '#4d6bfe'], tool: ['工具', '#5b8c5a'], card: ['卡片', '#d46b08'], user: ['等用户', '#c41d7f'],
      check: ['检查', '#d4380d'], branch: ['分支', '#722ed1'], end: ['结束', '#595959'],
    }
    const wbTool = (n) => String(n || '').replace(/^mcp__plugin_[^_]+(?:_[^_]+)*?_([a-z0-9-]+)__/, '$1/').replace(/^mcp__([a-z0-9-]+)__/, '$1/')
    const wbDirName = (d) => String(d || '').split(/[\\/]/).filter(Boolean).pop() || d
    /** 目录的后几段（同名的 Flow 靠它区分：worktree、实验副本） */
    const wbDirTail = (d, n = 3) => { const parts = String(d || '').split(/[\\/]/).filter(Boolean); return parts.slice(-n - 1, -1).join('/') }
    /** 这一轮的结果，说成人话：停在等用户、出了片、只回了话、出错 */
    const wbOutcome = (t) => {
      if (t.status === 'running') return ['还在跑', '']
      if (t.status === 'error' || t.status === 'failed') return ['出错了', 'bad']
      if (Number(t.snapshot?.duration) > 0) return [`出片 ${Math.round(t.snapshot.duration)} 秒`, 'good']
      // 出了卡片的轮次平台记成 completed，问问题的记成 paused：两种都是停下来等用户
      if (t.cards?.length) return ['出了卡片，等用户', 'wait']
      if (t.status === 'paused') return ['提了问题，等用户', 'wait']
      return ['回了话，没出片', '']
    }
    const wbTime = (ms) => { if (!ms) return '—'; const d = new Date(ms); const p = (x) => String(x).padStart(2, '0'); return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` }
    const wbSecs = (ms) => (Number.isFinite(ms) ? `${Math.round(ms / 1000)} 秒` : '—')
    const wbPts = (t) => (Number.isFinite(t?.points?.spent) ? String(t.points.spent) : '—')
    const wbModel = (m) => {
      if (!m) return '默认'
      const th = m.thinking?.type
      return [m.name, th === 'disabled' ? '不思考' : th ? `思考 ${m.effort || th}` : ''].filter(Boolean).join(' · ')
    }

    /**
     * 快照里每个画面段开头的一帧：按最上面一条有画面的轨的分段取时间点，各轨在这个时间点的画面按位置叠起来
     * （html 录屏带透明，下面的素材从透明处透出来，和成片一致）。只画看得见的：视频、图片。
     */
    function snapshotFrames(snapshot, media, max = 40) {
      const tl = snapshot?.timeline
      if (!tl || !Array.isArray(tl.timelines)) return { frames: [], size: [1080, 1920] }
      const size = Array.isArray(tl.composition?.size) ? tl.composition.size : [1080, 1920]
      const span = (n) => { const st = Number(n.start) || 0; const en = Number.isFinite(n.end) ? n.end : Number(n.duration); return Number.isFinite(en) ? Math.max(0, en - st) / (Number(n.speed) || 1) : 0 }
      const tracks = tl.timelines.map((t) => { let at = 0; return (t.nodes || []).map((n) => { const s = at; at += span(n); return { n, s, e: at } }) })
      const visual = (n) => n.type === 'video' || n.type === 'image'
      let main = -1
      for (let i = tracks.length - 1; i >= 0; i--) if (tracks[i].some((x) => visual(x.n))) { main = i; break }
      if (main < 0) return { frames: [], size }
      const frames = []
      for (const seg of tracks[main]) {
        if (frames.length >= max) break
        const t = seg.s + Math.min(1.2, (seg.e - seg.s) * 0.6)
        const layers = []
        tracks.forEach((tr) => {
          const hit = tr.find((x) => x.s <= t && t < x.e)
          if (!hit || !visual(hit.n) || !media[hit.n.src]) return
          const n = hit.n
          const [w, h] = Array.isArray(n.size) ? n.size : size
          const [px, py] = Array.isArray(n.position) ? n.position : [w / 2, h / 2]
          const [ax, ay] = Array.isArray(n.anchor) ? n.anchor : [0.5, 0.5]
          layers.push({ type: n.type, src: media[n.src], off: Math.max(0, t - hit.s + (Number(n.start) || 0)), x: (px - ax * w) / size[0], y: (py - ay * h) / size[1], w: w / size[0], h: h / size[1], fit: n.fit === 'fill' ? 'cover' : n.fit === 'stretch' ? 'fill' : 'contain' })
        })
        if (layers.length) frames.push({ at: seg.s, layers })
      }
      return { frames, size }
    }

    function WbFrames({ snapshot, media }) {
      const { frames, size } = snapshotFrames(snapshot, media || {})
      if (!frames.length) return h('div', { className: 'hs-muted' }, '这一轮没有留下能看的画面。')
      const W = size[0] >= size[1] ? 192 : 108
      const H = Math.round((W * size[1]) / size[0])
      const pct = (v) => `${(v * 100).toFixed(2)}%`
      return h('div', { className: 'hs-wb-frames' }, frames.map((f, i) => h('div', { key: i, className: 'hs-wb-frame', style: { width: W, height: H } },
        ...f.layers.map((l, k) => (l.type === 'video'
          ? h('video', { key: k, src: `${l.src}#t=${l.off.toFixed(2)}`, muted: true, preload: 'auto', playsInline: true, style: { left: pct(l.x), top: pct(l.y), width: pct(l.w), height: pct(l.h), objectFit: l.fit } })
          : h('img', { key: k, src: l.src, alt: '', style: { left: pct(l.x), top: pct(l.y), width: pct(l.w), height: pct(l.h), objectFit: l.fit } }))),
        h('i', null, `${f.at.toFixed(1)}s`))))
    }

    function WbKind({ kind }) {
      const [label, color] = WB_KIND[kind] || [kind, '#595959']
      return h('span', { className: 'hs-wb-kind', style: { background: color } }, label)
    }

    function WbChartView({ dir }) {
      const [g, setG] = useState(null)
      const [info, setInfo] = useState(null)
      const [err, setErr] = useState('')
      const load = useCallback(() => {
        setErr('')
        // flow inspect 一次读回 Flow 的组成和流程图（graph / graph_stale）
        getJson(`${ROUTE}/workbench/inspect?dir=${encodeURIComponent(dir)}`).then((j) => {
          if (j.error) { setErr(j.error); return }
          setInfo(j); setG({ graph: j.graph ?? null, stale: Boolean(j.graph_stale) })
        }).catch((e) => setErr(e.message))
      }, [dir])
      useEffect(() => { setG(null); setInfo(null); load() }, [load])
      const draw = () => startWith(`用 huasheng-flow-chart skill 给这个 Flow 画流程图：${dir}`)
      const graph = g?.graph
      const byId = new Map((graph?.steps || []).map((s) => [s.id, s]))
      return h('div', { className: 'hs-sec', style: { gap: 14 } },
        err ? h('div', { className: 'hs-err' }, err) : null,
        info ? h('div', { className: 'hs-wb-kv' },
          h('span', null, '模型'), h('span', null, wbModel(info.model)),
          h('span', null, '代码'), h('span', null, info.source?.commit ? `${info.source.commit.slice(0, 10)}${info.source.dirty ? '（有未提交的改动）' : ''}` : info.source?.hash || '—'),
          h('span', null, '主 agent'), h('span', null, info.main_agent || '—'),
          h('span', null, '工具'), h('span', { className: 'hs-wb-chips' }, (info.tools_declared || []).map((t) => h('span', { key: t.name, className: 'hs-wb-chip', title: t.description || '' }, t.name + (t.card_only ? ' · 只给卡片' : t.card ? ' · 出卡片' : ''))))) : null,
        h('div', { className: 'hs-row' },
          h('button', { className: 'hs-ghost', onClick: draw }, graph ? '让 agent 重新画' : '让 agent 画流程图'),
          h('button', { className: 'hs-ghost bare', onClick: load }, '刷新'),
          g?.stale ? h('span', { className: 'hs-badge warn' }, '图是旧版代码画的，Flow 改过了') : null,
          graph ? h('span', { className: 'hs-muted' }, `画于 ${wbTime(graph.saved_at)}`) : null),
        !graph && g ? h('div', { className: 'hs-muted' }, '还没有流程图。点上面的按钮，agent 会读这个 Flow 的提示词和工具，按固定格式画出来存下。') : null,
        graph ? h('div', { className: 'hs-sec', style: { gap: 6 } },
          h('h3', null, graph.title),
          graph.summary ? h('div', { className: 'hs-muted', style: { fontSize: 13 } }, graph.summary) : null,
          ...graph.steps.flatMap((st, i) => {
            const next = st.next || []
            const straight = next.length === 1 && !next[0].when && graph.steps[i + 1]?.id === next[0].to
            const card = h('div', { key: st.id, className: 'hs-wb-step' },
              h('div', { className: 'hd' }, h(WbKind, { kind: st.kind }), h('b', null, st.label)),
              st.detail ? h('div', null, st.detail) : null,
              st.tools?.length ? h('div', { className: 'hs-wb-chips' }, st.tools.map((t) => h('span', { key: t, className: 'hs-wb-chip' }, t))) : null,
              ...(st.checks || []).map((c, k) => h('div', { key: `c${k}`, className: 'hs-wb-check' }, `工具会拦下：${c}`)),
              !straight && next.length ? h('div', null, next.map((n, k) => h('div', { key: k, className: 'hs-wb-edge' }, `→ ${byId.get(n.to)?.label || n.to}${n.when ? `（${n.when}）` : ''}`))) : null)
            return straight || i === graph.steps.length - 1 ? [card, i < graph.steps.length - 1 ? h('div', { key: `a${i}`, className: 'hs-wb-arrow' }, '↓') : null] : [card, h('div', { key: `a${i}`, className: 'hs-wb-arrow' }, '·')]
          }),
          graph.notes?.length ? h('div', { className: 'hs-sec' }, h('h4', null, '备注'), graph.notes.map((n, i) => h('div', { key: i, className: 'hs-muted' }, n))) : null) : null)
    }

    function WbRunDetail({ dir, id }) {
      const [d, setD] = useState(null)
      const [err, setErr] = useState('')
      const [show, setShow] = useState('')
      useEffect(() => {
        setD(null); setErr('')
        getJson(`${ROUTE}/workbench/run?dir=${encodeURIComponent(dir)}&id=${encodeURIComponent(id)}`).then((j) => (j.error ? setErr(j.error) : setD(j))).catch((e) => setErr(e.message))
      }, [dir, id])
      if (err) return h('div', { className: 'hs-err' }, err)
      if (!d) return h('div', { className: 'hs-muted' }, '读取中…')
      const t = d.turn
      const src = d.session?.source || {}
      const files = Object.entries(d.source?.files || {}).filter(([f, v]) => v)
      return h('div', { className: 'hs-sec', style: { gap: 12 } },
        h('div', { className: 'hs-wb-kv' },
          h('span', null, '输入'), h('span', null, t.input || '（没有文字）'),
          h('span', null, '结果'), h('span', null, t.status === 'completed' ? '完成' : t.status),
          h('span', null, '耗时'), h('span', null, `${wbSecs(t.duration_ms)}（工具合计 ${wbSecs(t.tool_ms)}）`),
          h('span', null, '花生米'), h('span', null, Number.isFinite(t.points?.spent) ? `${t.points.spent}${t.points.late ? `（其中 ${t.points.late} 是这一轮结束后才扣的）` : ''}` : '没读到', h('span', { className: 'hs-muted' }, '　按这一轮前后的余额差算，同一时间账号别处的花费也会算进来')),
          h('span', null, '工具调用'), h('span', null, `${t.tools?.calls ?? 0} 次，失败 ${t.tools?.errors ?? 0} 次`),
          h('span', null, '卡片'), h('span', null, t.cards?.length ? t.cards.map((c) => c.tool).join('、') : '没有'),
          h('span', null, '成片'), h('span', null, t.snapshot?.duration ? `${t.snapshot.duration.toFixed(1)} 秒，${t.snapshot.nodes} 个片段` : '—'),
          h('span', null, '模型'), h('span', null, wbModel(d.session?.model)),
          h('span', null, '代码'), h('span', null, src.commit ? `${src.commit.slice(0, 10)}${src.branch ? `（${src.branch}）` : ''}${src.dirty ? '，有未提交的改动' : ''}` : src.hash || '—')),
        h('div', null, h('h4', null, '画面'), h(WbFrames, { snapshot: d.snapshot, media: d.media })),
        t.tools?.error_messages?.length ? h('div', { className: 'hs-sec' }, h('h4', null, '被拒和出错'),
          t.tools.error_messages.map((e, i) => h('div', { key: i, style: { fontSize: 12 } }, h('span', { className: 'hs-wb-chip' }, wbTool(e.tool)), '　', e.message))) : null,
        t.tools?.by_tool?.length ? h('div', null, h('h4', null, '各工具'),
          h('table', { className: 'hs-wb-table' }, h('thead', null, h('tr', null, h('th', null, '工具'), h('th', { className: 'hs-wb-num' }, '调用'), h('th', { className: 'hs-wb-num' }, '失败'))),
            h('tbody', null, t.tools.by_tool.map((x) => h('tr', { key: x.name }, h('td', null, x.name), h('td', { className: 'hs-wb-num' }, x.calls), h('td', { className: 'hs-wb-num' }, x.errors || '')))))) : null,
        h('div', { className: 'hs-row' },
          t.tools?.sequence?.length ? h('button', { className: 'hs-ghost', onClick: () => setShow(show === 'seq' ? '' : 'seq') }, `调用顺序（${t.tools.sequence.length}）`) : null,
          ...files.map(([f]) => h('button', { key: f, className: 'hs-ghost', onClick: () => setShow(show === f ? '' : f) }, f))),
        show === 'seq' ? h('pre', { className: 'hs-wb-pre' }, t.tools.sequence.map((n, i) => `${String(i + 1).padStart(3)}  ${wbTool(n)}`).join('\n')) : null,
        show && show !== 'seq' ? h('pre', { className: 'hs-wb-pre' }, d.source.files[show]) : null)
    }

    function WbCompare({ dir, a, b, onClose }) {
      const [d, setD] = useState(null)
      const [err, setErr] = useState('')
      useEffect(() => { getJson(`${ROUTE}/workbench/compare?dir=${encodeURIComponent(dir)}&a=${a}&b=${b}`).then((j) => (j.error ? setErr(j.error) : setD(j))).catch((e) => setErr(e.message)) }, [dir, a, b])
      if (err) return h('div', { className: 'hs-err' }, err)
      if (!d) return h('div', { className: 'hs-muted' }, '读取中…')
      const row = (label, f) => h('tr', { key: label }, h('td', null, label), h('td', null, f(d.a)), h('td', null, f(d.b)))
      return h('div', { className: 'hs-sec' },
        h('div', { className: 'hs-row' }, h('h4', { style: { margin: 0 } }, '两轮对比'), h('button', { className: 'hs-ghost bare', onClick: onClose }, '关掉')),
        h('table', { className: 'hs-wb-table' },
          h('thead', null, h('tr', null, h('th', null, ''), h('th', null, `A · ${wbTime(d.a.turn.started_at)}`), h('th', null, `B · ${wbTime(d.b.turn.started_at)}`))),
          h('tbody', null,
            row('输入', (x) => x.turn.input.slice(0, 60)),
            row('耗时', (x) => wbSecs(x.turn.duration_ms)),
            row('花生米', (x) => wbPts(x.turn)),
            row('工具调用', (x) => `${x.turn.tools.calls} 次`),
            row('失败', (x) => `${x.turn.tools.errors} 次`),
            row('卡片', (x) => `${x.turn.cards.length} 张`),
            row('成片', (x) => (x.turn.snapshot?.duration ? `${x.turn.snapshot.duration.toFixed(1)} 秒` : '—')),
            row('模型', (x) => wbModel(x.session?.model)))),
        h('h4', null, '配置差在哪'),
        d.diff.length ? h('table', { className: 'hs-wb-table' }, h('tbody', null, d.diff.map((x) => h('tr', { key: x.what }, h('td', null, x.what), h('td', null, x.a), h('td', null, x.b)))))
          : h('div', { className: 'hs-muted' }, '代码、模型和提示词都一样。'))
    }

    function WbRunsView({ dir }) {
      const [list, setList] = useState(null)
      const [err, setErr] = useState('')
      const [open, setOpen] = useState('')
      const [picked, setPicked] = useState([])
      const [cmp, setCmp] = useState(false)
      const load = useCallback(() => {
        setErr('')
        getJson(`${ROUTE}/workbench/runs?dir=${encodeURIComponent(dir)}`).then((j) => (j.error ? setErr(j.error) : setList(j))).catch((e) => setErr(e.message))
      }, [dir])
      useEffect(() => { setList(null); setOpen(''); setPicked([]); setCmp(false); load() }, [load])
      const pick = (id, on) => setPicked((cur) => (on ? [...cur.filter((x) => x !== id), id].slice(-2) : cur.filter((x) => x !== id)))
      // 一张表按时间排：每一行是用户（或卡片）发了一句、agent 做到停下的一轮；没有轮次的测试项目不列
      const rows = (list?.projects || []).flatMap((p) => (p.turns || []).map((t) => ({ t, p, s: (p.sessions || []).find((x) => x.session_id === t.session_id) })))
        .sort((a, b) => b.t.started_at - a.t.started_at)
      const total = rows.reduce((n, r) => n + (Number(r.t.points?.spent) || 0), 0)
      const projects = new Set(rows.map((r) => r.p.key)).size
      return h('div', { className: 'hs-sec', style: { gap: 14 } },
        err ? h('div', { className: 'hs-err' }, err) : null,
        h('div', { className: 'hs-row' },
          h('button', { className: 'hs-ghost bare', onClick: load }, '刷新'),
          h('button', { className: 'hs-ghost', disabled: picked.length !== 2, onClick: () => setCmp(true) }, picked.length === 2 ? '对比选中的两轮' : '勾两轮可以对比'),
          rows.length ? h('span', { className: 'hs-muted' }, `${projects} 个测试项目、${rows.length} 轮，共 ${total} 花生米`) : null),
        h('div', { className: 'hs-muted', style: { fontSize: 12 } }, '每一行是一轮：用户发一句话（或在卡片上点了按钮），agent 一直做到停下来。点一行看这一轮调了哪些工具、哪里被拒、画面什么样。'),
        cmp && picked.length === 2 ? h(WbCompare, { dir, a: picked[0], b: picked[1], onClose: () => setCmp(false) }) : null,
        list && !rows.length ? h('div', { className: 'hs-muted' }, '还没有记录。用 hs flow dev 跑这个 Flow，每一轮结束后会记在这里。') : null,
        rows.length ? h('table', { className: 'hs-wb-table' },
          h('colgroup', null, h('col', { style: { width: 28 } }), h('col', { style: { width: 92 } }), h('col', null), h('col', { style: { width: 132 } }), h('col', { style: { width: 64 } }), h('col', { style: { width: 64 } }), h('col', { style: { width: 76 } })),
          h('thead', null, h('tr', null, h('th', null, ''), h('th', null, '时间'), h('th', null, '用户说的'), h('th', null, '这一轮的结果'), h('th', { className: 'hs-wb-num' }, '耗时'), h('th', { className: 'hs-wb-num' }, '花生米'), h('th', { className: 'hs-wb-num', title: '工具失败会在对话里显示成红色，用户看得到' }, '工具失败'))),
          h('tbody', null, rows.flatMap(({ t, p, s }) => {
            const [label, tone] = wbOutcome(t)
            const errs = t.tools?.errors || 0
            const tr = h('tr', { key: t.turn_id, className: `pick${open === t.turn_id ? ' on' : ''}`, onClick: () => setOpen(open === t.turn_id ? '' : t.turn_id) },
              h('td', { onClick: (e) => e.stopPropagation() }, h('input', { type: 'checkbox', checked: picked.includes(t.turn_id), onChange: (e) => pick(t.turn_id, e.target.checked) })),
              h('td', { style: { whiteSpace: 'nowrap' } }, wbTime(t.started_at)),
              h('td', null,
                h('div', { className: 'hs-ellipsis', title: t.input }, t.input || '（没有文字）'),
                h('div', { className: 'hs-muted hs-ellipsis', style: { fontSize: 11 } }, `测试项目 ${wbDirName(p.projects_dir)} · ${wbModel(s?.model)}`)),
              h('td', null, h('span', { className: `hs-wb-out ${tone}` }, label)),
              h('td', { className: 'hs-wb-num' }, wbSecs(t.duration_ms)),
              h('td', { className: 'hs-wb-num' }, wbPts(t)),
              h('td', { className: 'hs-wb-num', style: errs ? { color: '#d4380d', fontWeight: 600 } : null }, errs ? `${errs} 次` : '—'))
            return open === t.turn_id ? [tr, h('tr', { key: `${t.turn_id}-d` }, h('td', { colSpan: 7, style: { padding: '12px 6px', whiteSpace: 'normal' } }, h('div', { className: 'hs-wb-detail' }, h(WbRunDetail, { dir, id: t.turn_id }))))] : [tr]
          }))) : null)
    }

    const WB_LEVEL = { ok: ['通过', '#389e0d'], warn: ['注意', '#d48806'], fail: ['不通过', '#cf1322'], todo: ['自己看', '#595959'] }
    function WbCheckView({ dir }) {
      const [d, setD] = useState(null)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const run = () => {
        setBusy(true); setErr(''); setD(null)
        getJson(`${ROUTE}/workbench/check?dir=${encodeURIComponent(dir)}`).then((j) => (j.error ? setErr(j.error) : setD(j))).catch((e) => setErr(e.message)).finally(() => setBusy(false))
      }
      const tag = (lv) => { const [label, color] = WB_LEVEL[lv] || [lv, '#595959']; return h('span', { className: 'hs-wb-kind', style: { background: color, minWidth: 44, textAlign: 'center' } }, label) }
      return h('div', { className: 'hs-sec', style: { gap: 14 } },
        h('div', { className: 'hs-row' },
          h('button', { className: 'hs-ghost', disabled: busy, onClick: run }, busy ? '检查中…（要打一次包，半分钟左右）' : d ? '重新检查' : '开始检查'),
          h('span', { className: 'hs-muted' }, '发布前跑一遍：本机打包看机审会不会拒，对照运行记录看这份代码跑通了没有。不上传、不花花生米。')),
        err ? h('div', { className: 'hs-err' }, err) : null,
        d ? h('div', { className: 'hs-sec', style: { gap: 8 } },
          h('div', { style: { fontWeight: 600 } }, d.level === 'fail' ? '有机审会拒的问题，先改再发。' : d.level === 'warn' ? '能发，但有几处要先看一眼。' : '自动检查都通过了，再把「自己看」几项过一遍。'),
          ...d.checks.map((c) => h('div', { key: c.id, className: 'hs-wb-step', style: { gap: 4 } },
            h('div', { className: 'hd' }, tag(c.level), h('b', null, c.label)),
            c.detail ? h('div', null, c.detail) : null,
            ...(c.items || []).map((x, i) => h('div', { key: i, className: 'hs-muted', style: { fontSize: 12 } }, x))))) : null)
    }

    function WorkbenchPage({ tabs }) {
      const [flows, setFlows] = useState(null)
      const [err, setErr] = useState('')
      const [dir, setDir] = useState(() => { try { return localStorage.getItem(WB_DIR_KEY) || '' } catch { return '' } })
      const [typed, setTyped] = useState('')
      const [tab, setTab] = useState('runs')
      useEffect(() => {
        getJson(`${ROUTE}/workbench/flows`).then((j) => {
          if (j.error) return setErr(j.error)
          setFlows(j.flows)
          if (!dir && j.flows[0]) choose(j.flows[0].directory)
        }).catch((e) => setErr(e.message))
      }, [])
      const choose = (d) => { setDir(d); try { localStorage.setItem(WB_DIR_KEY, d) } catch {} }
      const known = flows || []
      return h('div', { className: 'hs-home hs-wb' }, h('div', { className: 'hs-home-in' },
        h('div', null,
          h('h2', null, '花生AI'),
          tabs,
          h('div', { className: 'hs-muted', style: { fontSize: 13, marginTop: 10 } }, '给开发 Flow 的人看：这个 Flow 现在是什么流程，hs flow dev 里每一轮花了多久、多少花生米、哪里被拒，发布前还差什么。')),
        err ? h('div', { className: 'hs-err' }, err) : null,
        h('div', { className: 'hs-row' },
          known.length ? h('select', { className: 'hs-in', style: { width: 'auto', maxWidth: 520 }, value: known.some((f) => f.directory === dir) ? dir : '', onChange: (e) => e.target.value && choose(e.target.value) },
            h('option', { value: '' }, '选一个 Flow'),
            // 同一个 Flow 在好几个目录里（worktree、实验副本）时名字一样，后面带上目录区分；没跑过的放到最后一组
            ...[['有运行记录', known.filter((f) => f.turns)], ['还没有运行记录', known.filter((f) => !f.turns)]].filter(([, l]) => l.length).map(([g, l]) => h('optgroup', { key: g, label: g },
              l.map((f) => {
                const name = f.name || wbDirName(f.directory)
                const dup = known.filter((x) => (x.name || wbDirName(x.directory)) === name).length > 1
                return h('option', { key: f.directory, value: f.directory, title: f.directory }, `${name}${dup ? ` · ${wbDirTail(f.directory)}` : ''}${f.turns ? `（${f.turns} 轮）` : ''}`)
              })))) : null,
          h('input', { className: 'hs-in', style: { flex: 1, minWidth: 200 }, placeholder: '或者填 Flow 目录的绝对路径', value: typed, onChange: (e) => setTyped(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter' && typed.trim()) choose(typed.trim()) } }),
          h('button', { className: 'hs-ghost', disabled: !typed.trim(), onClick: () => choose(typed.trim()) }, '打开')),
        dir ? h('div', { className: 'hs-muted', title: dir }, dir) : null,
        dir ? h('div', { className: 'hs-wb-tabs' },
          h('button', { className: tab === 'runs' ? 'on' : '', onClick: () => setTab('runs') }, '运行记录'),
          h('button', { className: tab === 'chart' ? 'on' : '', onClick: () => setTab('chart') }, '流程图'),
          h('button', { className: tab === 'check' ? 'on' : '', onClick: () => setTab('check') }, '提交前检查')) : null,
        dir ? (tab === 'runs' ? h(WbRunsView, { key: dir, dir }) : tab === 'chart' ? h(WbChartView, { key: dir, dir }) : h(WbCheckView, { key: dir, dir })) : h('div', { className: 'hs-muted' }, '还没有记录过的 Flow。用 hs flow dev 跑一次，或者在上面填 Flow 目录。')))
    }

    /** 插件页里 dsh-huasheng 的配置：生效的工作区、左侧栏入口开关 */
    function PluginConfig({ view }) {
      const [on, setOn] = useState(null)
      const [err, setErr] = useState('')
      useEffect(() => { if (view !== 'summary') getJson(`${ROUTE}/home`).then((j) => setOn(j.enabled !== false)).catch(() => setOn(true)) }, [view])
      if (view === 'summary') return '生效的工作区、左侧栏花生AI首页、创作偏好和花钱规则'
      const toggle = async (v) => {
        setErr('')
        try { await homePost('/home/settings', { enabled: v }); setOn(v); setHomeEntry(v) } catch (e) { setErr(zhErr(e.message || e)) }
      }
      return h('div', { className: 'hs-sec', style: { fontSize: 13, gap: 16 } },
        h(ScopeConfig),
        h('div', { className: 'hs-sec' },
          h('h4', null, '左侧栏入口'),
          h('label', { className: 'hs-sw' },
            h('input', { type: 'checkbox', checked: on !== false, disabled: on === null, onChange: (e) => toggle(e.target.checked) }),
            '在左侧栏显示「花生AI」首页'),
          h('div', { className: 'hs-muted' }, '首页里可以设默认创作偏好、画幅和音色，改免问询额度。关掉后右侧花生面板照常使用。'),
          err ? h('div', { className: 'hs-err' }, err) : null))
    }

    /** 生效的工作区：所有工作区（默认）或只在勾选的工作区。改完点保存才生效 */
    function ScopeConfig() {
      const [saved, setSaved] = useState(null)
      const [mode, setMode] = useState('all')
      const [paths, setPaths] = useState([])
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const [note, setNote] = useState('')
      const load = useCallback(() => getJson(`${ROUTE}/home/scope`).then((j) => { setSaved(j); setMode(j.mode); setPaths(j.paths || []) }).catch((e) => setErr(zhErr(e.message || e))), [])
      useEffect(() => { load() }, [])
      if (!saved) return h('div', { className: 'hs-sec' }, h('h4', null, '生效的工作区'), err ? h('div', { className: 'hs-err' }, err) : h('div', { className: 'hs-muted' }, '读取中…'))
      const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x))
      const dirty = mode !== saved.mode || (mode === 'some' && !same(paths, saved.paths || []))
      const flip = (p, v) => setPaths((cur) => (v ? [...cur.filter((x) => x !== p), p] : cur.filter((x) => x !== p)))
      const save = async () => {
        setErr(''); setNote(''); setBusy(true)
        try {
          const j = await homePost('/home/scope', mode === 'some' ? { mode, paths } : { mode })
          setSaved(j); setMode(j.mode); setPaths(j.paths || [])
          setNote('已保存，正在进行的会话下一步起按新设置')
        } catch (e) { setErr(zhErr(e.message || e)) } finally { setBusy(false) }
      }
      const rows = [...saved.workspaces.map((w) => ({ path: w.path, title: w.title, gone: false })), ...saved.missing.map((p) => ({ path: p, title: p.split(/[\\/]/).filter(Boolean).pop() || p, gone: true }))]
      return h('div', { className: 'hs-sec' },
        h('h4', null, '生效的工作区'),
        h('div', { className: 'hs-muted' }, '在生效的工作区里，agent 能用花生做视频，会话里有花生面板和状态条。其他工作区的会话看不到花生：系统提示里没有花生的说明，花生工具和创作 skill 也不会出现。'),
        h('label', { className: 'hs-sw' }, h('input', { type: 'radio', name: 'hs-scope', checked: mode === 'all', onChange: () => setMode('all') }), '所有工作区'),
        h('label', { className: 'hs-sw' }, h('input', { type: 'radio', name: 'hs-scope', checked: mode === 'some', onChange: () => setMode('some') }), '只在选中的工作区'),
        mode === 'some' ? h('div', { className: 'hs-sec', style: { paddingLeft: 22, gap: 4 } },
          rows.length ? rows.map((r) => h('label', { key: r.path, className: 'hs-sw', title: r.path, style: { alignItems: 'flex-start' } },
            h('input', { type: 'checkbox', checked: paths.includes(r.path), onChange: (e) => flip(r.path, e.target.checked) }),
            h('span', { className: 'hs-ellipsis' }, r.title, '　', h('span', { className: 'hs-muted' }, r.gone ? `${r.path}（dsh 里已没有这个工作区）` : r.path))))
            : h('div', { className: 'hs-muted' }, 'dsh 里还没有工作区。'),
          !paths.length ? h('div', { className: 'hs-muted' }, '一个都不选：所有会话都看不到花生。') : null,
          h('div', { className: 'hs-muted' }, '选中工作区里的子目录也算。')) : null,
        h('div', null, h('button', { className: 'hs-ghost', disabled: !dirty || busy, onClick: save }, busy ? '保存中…' : '保存')),
        err ? h('div', { className: 'hs-err' }, err) : null,
        note && !dirty ? h('div', { className: 'hs-muted' }, note) : null)
    }

    let homeSlots = null
    let homeOff = []
    function setHomeEntry(on) {
      if (!homeSlots) return
      for (const off of homeOff) { try { typeof off === 'function' ? off() : off && off.dispose && off.dispose() } catch {} }
      homeOff = []
      if (!on) return
      homeOff.push(homeSlots.inject('main', () => homeSlots.register({ name: 'main', key: HOME_ID }, HomePage)))
      homeOff.push(homeSlots.inject('sidebar.panellist', () => homeSlots.register({ name: 'sidebar.panellist', id: HOME_ID, order: 30, label: () => '花生AI' }, HomeIcon)))
    }

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      ctx.inject(['sessions'], (scope) => {
        sessionsService = scope.sessions || scope.get('sessions')
        scope.effect(() => () => { sessionsService = null })
      })
      // 右栏页类型（注册页类型 + 按 key 挂 body；用 inject 取服务，没有右栏的壳也能加载）
      ctx.inject(['sidebarRightTabs', 'sidebarRight'], (injected) => {
        const tabs = injected.get('sidebarRightTabs')
        const right = injected.get('sidebarRight')
        if (tabs === undefined || right === undefined) return
        injected.effect(() => {
          sidebarRight = right
          const off = tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => '花生',
            guide: [{ id: 'huasheng', order: 70, title: () => '花生', description: () => '本会话委托花生做的视频：规划书、确认付费、进度和成片' }],
          })
          return () => {
            if (sidebarRight === right) sidebarRight = null
            off()
          }
        }, 'dsh-huasheng: right-column tab type')
      })
      ctx.inject(['uiWorkspace'], (scope) => {
        uiWorkspace = scope.uiWorkspace || scope.get('uiWorkspace')
        scope.effect(() => () => { uiWorkspace = null })
      })
      // 左侧栏首页：插件配置里能关；先读开关再挂
      homeSlots = slots
      getJson(`${ROUTE}/home`).then((j) => setHomeEntry(j.enabled !== false)).catch(() => setHomeEntry(true))
      slots.inject('plugins.bundle.config', () => slots.register({ name: 'plugins.bundle.config', key: 'dsh-huasheng' }, PluginConfig))
      slots.inject('sidebar.right.pane.tab', () => slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, Panel))
      slots.inject('conversation.input.dock', () => slots.register({ name: 'conversation.input.dock', id: 'dsh-huasheng', order: 50, label: '花生' }, DockBar))
      for (const raw of ENTRIES) {
        slots.inject('tool.call.toolview', () => slots.register({ name: 'tool.call.toolview', key: MCP_PREFIX + raw }, ToolView))
      }
    }

    // views：不带状态的几个面板组件，给测试渲染用；internals：给测试用的纯逻辑
    module.exports = { name: 'dsh-huasheng', inject: ['slots'], apply, views: { Overspend, Scene, OwnMark, ConfirmNote, WorkState, ClipPlayer, SubtitleLayer }, internals: { snapshotFrames, dragSeek, splitCards, askingTitles, workStateKey, dockLine, chatMark, replySince, etaHint, actedStep, cardOpenByDefault, activity, sinceOf, dockState, planLine, setActedFor, olderThanConfirm, nextPoll, wakeDue, IDLE_POLL_MS, sessionEntry, pullSession, wakeSessions, bgmAt } }
    return module.exports
  },
})
