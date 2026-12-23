// Isolated world, top document only. Design mode may send one filtered page
// name. Never send field values, URLs, key sequences, request bodies or cookies.
(() => {
  if (globalThis.__studioRecorderBound) return
  globalThis.__studioRecorderBound = true
  const wall = () => Math.round(performance.timeOrigin+performance.now())
  const fields = 'input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox]'
  // Both modes pause on recognized authentication fields in the top document.
  const stopFields = 'input[type=password i],[autocomplete~=one-time-code i],[autocomplete~=current-password i],[autocomplete~=new-password i],[autocomplete~=username i]'
  const protectedNodes=new WeakSet()
  function visible(node) {
    const box=node.getBoundingClientRect()
    return box.width>0 && box.height>0 && box.right>0 && box.bottom>0 &&
      box.left<innerWidth && box.top<innerHeight && getComputedStyle(node).visibility!=='hidden'
  }
  function credentials() {
    // Keep a guard on a revealed password even when its type becomes text.
    for (const node of document.querySelectorAll('input,'+stopFields)) {
      if (node.matches(stopFields)) protectedNodes.add(node)
      if (protectedNodes.has(node) && visible(node)) return true
    }
    return false
  }
  const strictAreas = stopFields+','+fields+',iframe,object,embed,[data-recorder-private],[data-private]'
  const editPause = 850
  const control = 'button,a[href],summary,[role=button],[role=tab],[role=link],[role=menuitem],[role=option],[role=checkbox],[role=switch],label,'+fields
  const fixed = new Set(('查询 搜索 确认 确定 取消 展开 收起 返回 添加 关闭 保存 下一步 上一步 详情 查看详情 提交 完成 重试 筛选 重置 新增 新建 创建 更多 编辑 删除 导出 导入 刷新 下载 打开 继续 查看 选择 全部 首页 列表 复制 清空 修改 应用 返回列表 Search Save Back Close OK Cancel Next Submit Filter Confirm Edit Add Export Delete').split(' '))
  const names = {button:'按钮',a:'链接',input:'输入框',textarea:'文本框',select:'选择框',summary:'展开控件',label:'标签',tab:'页签',link:'链接',menuitem:'菜单项',option:'选项',checkbox:'复选框',switch:'开关',textbox:'输入框'}
  let dispose,inspect
  const title = el => {
    const node = el?.closest?.(control)
    if (!node) return '页面区域'
    if (!node.matches(fields) && !node.querySelector(fields)) {
      for (const x of [node.getAttribute('data-recorder-label'),node.getAttribute('aria-label'),node.textContent?.trim()]) {
        if (fixed.has(x)) return x
      }
    }
    return names[node.getAttribute('role')] || names[node.localName] || '控件'
  }
  function pageKey() {
    // A route fingerprint, never the original path, query or dynamic ID.
    const parts = (location.pathname+'#'+location.hash.split('?')[0]).replace(/[0-9]+/g,'_').replace(/[a-zA-Z0-9_-]{22,}/g,'_')
    let n = 2166136261
    for (const x of parts) n = Math.imul(n ^ x.charCodeAt(0),16777619)
    return 'page-'+(n>>>0).toString(36).padStart(7,'0')
  }
  // Keep the name independent of pageKey: two pages can share a title and a
  // single page can load its title well after the route has changed.
  const privateArea=fields+',dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[data-private],[data-recorder-private]'
  const exclude=privateArea+',[hidden],[inert],[aria-hidden=true]'
  const breadcrumb=':is([aria-label*=面包屑],[aria-label*=breadcrumb i],.breadcrumb,.ant-breadcrumb,.el-breadcrumb)'
  function cleanName(raw) {
    if (!raw || raw.length>256) return
    const text=raw.replace(/\s+/gu,' ').trim().replace(/^(?:\(\d+\+?\)|（\d+\+?）|\[\d+\+?\])\s*/,'')
    if (!text || text.length>96 || !/\p{L}/u.test(text) ||
        /^(?:loading|please wait|正在加载|加载中|请稍候|无标题|untitled|document|undefined|null)[ .…]*$/i.test(text)) return
    // Reject links, query strings, contact/credential-like labels, opaque IDs
    // and controls before the text leaves the document. A spaced slash is
    // commonly a site separator, but not a valid Studio report character.
    const name=text.replace(/ \/ /g,' · ')
    if (/[\x00-\x1f\x7f@\\/<>?=#\u200b-\u200f\u202a-\u202e\u2066-\u2069]|(?:file|https?|data|javascript):|\b[a-z0-9-]+\.[a-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\d{7,}|\b[a-z0-9_-]{24,}\b|密码|验证码|\b(?:password|token|otp)\b/i.test(name)) return
    return name
  }
  function pageName() {
    function first(selector,pageSource) {
      for (const node of document.querySelectorAll(selector)) {
        if (node.closest(exclude) || !node.getClientRects().length ||
            node.checkVisibility?.({visibilityProperty:true,opacityProperty:true})===false) continue
        if (pageSource==='heading' && node.closest('nav,aside,[role=navigation],[role=banner],body > header')) continue
        const explicit=node.getAttribute(pageSource==='annotation' ? 'data-recorder-view' : 'aria-label')
        if (!explicit && (pageSource==='annotation' || pageSource==='landmark' || node.querySelector(privateArea))) continue
        const view=cleanName(explicit || node.innerText)
        if (view) return {view,pageSource}
      }
    }
    // A product shell may keep one document title across dozens of modules.
    const label=first('[data-recorder-view]','annotation') ||
      first(':is([aria-label*=面包屑],[aria-label*=breadcrumb i],[class*=breadcrumb i]) [aria-current=page]','breadcrumb') ||
      first(breadcrumb+' > :is(li,span):last-child,'+breadcrumb+' > :is(ol,ul) > li:last-child','breadcrumb') ||
      first(':is(main,[role=main]) :is(h1,[role=heading][aria-level="1"])','heading') ||
      first('h1,[role=heading][aria-level="1"]','heading') ||
      first('[aria-current=page]','breadcrumb')
    if (label) return label
    const view=!document.querySelector('title')?.closest(exclude) && cleanName(document.title)
    return view ? {view,pageSource:'title'} : first('main[aria-label],[role=main][aria-label]','landmark')
  }
  async function bind(privacy) {
    dispose?.()
    const ac = new AbortController(), signal = ac.signal
    let revision = 0, prior = '', page = pageKey(), pending = null, scrollTimer, heartbeat, moving, edit, editTimer, lastKey, scrollUntil = 0, raf
    const send = (op,extra={}) => chrome.runtime.sendMessage({dest:'engine',source:'page',op,at:wall(),...extra})
    const post = (op,extra={}) => {
      if (signal.aborted) return
      send(op,extra).then(r=>{ if (!r?.ok) ac.abort() },()=>ac.abort())
    }
    const listen = (type,fn) => window.addEventListener(type,fn,{capture:true,passive:true,signal})
    const size = () => ({w:innerWidth,h:innerHeight,dpr:Math.round(devicePixelRatio*10000)/10000,scale:visualViewport?.scale || 1,revision})
    let label,freezeName=false
    function scene(readName) {
      const v = size(), masks = []
      let blocked = document.hidden || !v.w || !v.h || Math.abs(v.scale-1)>.001
      if (credentials()) return {v,masks,blocked:true,auth:true,page}
      const nodes = privacy==='design' ? [] : document.querySelectorAll(strictAreas)
      if (nodes.length > 600) blocked=true
      if (!blocked) for (const node of nodes) {
        if (node.matches('input[type=hidden]')) continue
        const b = node.getBoundingClientRect()
        if (b.width<=0 || b.height<=0 || b.right<=0 || b.bottom<=0 || b.left>=v.w || b.top>=v.h) continue
        masks.push([Math.floor(b.left)-5,Math.floor(b.top)-5,Math.ceil(b.width)+10,Math.ceil(b.height)+10])
      }
      if (readName && !freezeName && !blocked && privacy==='design') label=pageName()
      return {v,masks,blocked,page,label:blocked ? undefined : label}
    }
    const initial = scene(true)
    if (initial.blocked) return {auth:initial.auth,error:'请回到业务页，避开密码、验证码、页面捏合及复杂表单'}
    const r = await send('hello',{...initial,privacy})
    if (!r?.ok) return {error:r?.error || '当前页面未获授权'}
    function refresh(force = false,action = false) {
      if (signal.aborted) return
      const next = pageKey()
      const changed = next !== page
      if (changed) { page = next; revision++; freezeName=false }
      // Recheck on entry, heartbeat and interaction, not on every animation
      // or scroll mutation. A title refresh must never advance the revision.
      const data = scene(force || changed || action), key = JSON.stringify(data)
      if (force || key !== prior) {
        prior = key
        post('scene',{...data,changed})
      }
      if (data.blocked) ac.abort()
    }
    inspect=()=>{
      refresh()
      return {ready:!signal.aborted && !document.hidden,revision}
    }
    function event(type,target,via='mouse',extra={}) {
      refresh(false,true)
      post('step',{event:{type,target,via,...extra},v:size(),page})
    }
    function flushScroll() {
      if (!moving) return
      clearTimeout(scrollTimer)
      event('scroll','滚动区域',moving.via,{deltaX:moving.dx,deltaY:moving.dy})
      moving = null
    }
    function point(e) { return {x:e.clientX,y:e.clientY} }
    // Signal only the end of an edit burst. Its text and individual keys
    // never go to the recorder. A pointer press also ends the edit there.
    function finishEditing() {
      if (!editTimer) return
      clearTimeout(editTimer)
      editTimer=edit=null
      post('editEnd')
    }
    listen('pointerdown',e=>{
      if (!e.isTrusted || !e.isPrimary || e.button!==0) return
      flushScroll()
      clearTimeout(editTimer)
      editTimer=edit=null
      refresh()
      pending = {...point(e),v:size(),at:wall(),via:e.pointerType || 'mouse',target:title(e.composedPath()[0])}
      post('press',{v:size()})
    })
    listen('pointercancel',()=>{pending=null})
    listen('pointerup',e=>{
      if (!e.isTrusted || !pending || !e.isPrimary) return
      if (Math.hypot(e.clientX-pending.x,e.clientY-pending.y)>8) {
        const p=pending
        pending=null
        event('drag',p.target,p.via,{x:p.x,y:p.y,endX:e.clientX,endY:e.clientY,pressAt:p.at})
      }
    })
    listen('click',e=>{
      if (!e.isTrusted || e.button!==0) return
      const p = pending
      pending=null
      if (e.detail && !p) return
      event('activate',title(e.composedPath()[0]),e.detail ? p.via : 'keyboard',e.detail ? {...point(e),pressAt:p.at} : {})
    })
    listen('keydown',e=>{
      if (!e.isTrusted || e.repeat || e.isComposing) return
      if (e.key==='Tab' || e.key==='Escape' || e.key==='Enter' && e.target?.localName==='input') finishEditing()
      const key = {Enter:'回车',Escape:'退出',Tab:'切换焦点',PageDown:'向下翻页',PageUp:'向上翻页'}[e.key]
      if (['ArrowDown','ArrowUp','PageDown','PageUp',' '].includes(e.key)) scrollUntil=wall()+900
      if (!key || e.target?.closest?.(fields) && !['Escape','Tab'].includes(e.key)) return
      if (e.key === 'Enter' && e.target?.closest?.('button,a[href],summary')) return
      flushScroll()
      event('keydown',key,'keyboard')
    })
    listen('input',e=>{
      if (!e.isTrusted || !e.target?.matches?.(fields)) return
      if (privacy==='design') {
        // A search or document editor can reflect keystrokes into its heading
        // or title. Keep the current label until the next route in that case.
        freezeName=true
        clearTimeout(editTimer)
        editTimer=setTimeout(finishEditing,editPause)
      }
      if (e.target === edit && wall()-lastKey<editPause) {lastKey=wall(); return}
      edit=e.target; lastKey=wall()
      event('input',title(e.target),'unknown',{result:'字段已修改'})
    })
    const positions = new WeakMap()
    function remember(el) {
      if (el) positions.set(el,[el.scrollLeft,el.scrollTop])
    }
    remember(document.scrollingElement)
    listen('wheel',e=>{
      if (!e.isTrusted) return
      finishEditing()
      scrollUntil=wall()+900
      for (const el of e.composedPath()) if (el instanceof Element && !positions.has(el)) remember(el)
    })
    listen('scroll',e=>{
      if (!e.isTrusted) return
      const el = e.target===document ? document.scrollingElement : e.target
      if (!el) return
      const prev = positions.get(el)
      remember(el)
      if (wall() > scrollUntil && !pending) return
      scrollUntil=wall()+350
      moving ??= {dx:0,dy:0,via:pending?.via || 'unknown'}
      if (prev) { moving.dx+=el.scrollLeft-prev[0]; moving.dy+=el.scrollTop-prev[1] }
      clearTimeout(scrollTimer)
      scrollTimer=setTimeout(flushScroll,185)
    })
    function schedule() {
      raf ??= requestAnimationFrame(()=>{raf=null;refresh()})
    }
    listen('scroll',schedule)
    listen('resize',()=>{revision++;refresh(true)})
    visualViewport?.addEventListener('resize',schedule,{signal})
    listen('popstate',schedule); listen('hashchange',schedule)
    window.navigation?.addEventListener('currententrychange',schedule,{signal})
    listen('pagehide',()=>{flushScroll();post('leaving'); ac.abort()})
    listen('visibilitychange',()=>{ if(document.hidden) {post('hidden');ac.abort()} })
    // Stop before the next paint if a credential dialog appeared. The
    // observer and guard never read values or send keyboard input.
    const observer = new MutationObserver(()=>{
      if (credentials()) refresh(true)
      else schedule()
    })
    listen('focusin',()=>refresh())
    observer.observe(document.documentElement,{subtree:true,attributes:true,childList:true,attributeFilter:['class','style','type','hidden','autocomplete','contenteditable','data-private','data-recorder-private']})
    heartbeat = setInterval(()=>refresh(true),350)
    dispose = () => ac.abort()
    signal.addEventListener('abort',()=>{
      clearInterval(heartbeat);clearTimeout(scrollTimer);clearTimeout(editTimer);cancelAnimationFrame(raf)
      observer.disconnect()
    })
    refresh(true)
    return {ok:true}
  }
  chrome.runtime.onMessage.addListener((m,sender,reply)=>{
    if (sender.id !== chrome.runtime.id) return
    if (m.op==='credentials') {reply({auth:credentials(),visible:!document.hidden});return}
    if (m.op==='inspect') {reply(inspect?.() || {ready:false});return}
    if (m.op==='bind') {
      bind(m.privacy).then(reply,()=>reply({error:'页面采集未能连接'}))
      return true
    }
  })
})()
