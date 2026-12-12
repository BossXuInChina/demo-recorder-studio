'use strict'

const {readPageIdentity,resolveAnchor,gestureState,token,inputState} = require('../shared/recorder-core.js')

async function pageAction(mode,e,step,next,waitMs) {
  let anchor
  const pause = ms => new Promise(done => setTimeout(done,ms))
  async function waitFor(check) {
    // Only the check is retried. Dispatching an input or gesture twice can
    // change the Demo state even when the first result has not painted yet.
    let elapsed = 0
    for (;;) {
      const problem = check()
      if (!problem || elapsed >= waitMs) return problem
      const delay = Math.min(80,waitMs-elapsed)
      await pause(delay)
      elapsed += delay
    }
  }
  function visible(node) {
    return !!node?.isConnected && (!node.checkVisibility || node.checkVisibility({opacityProperty:true,visibilityProperty:true})) && !!node.getClientRects().length
  }
  function hit(node,x,y) { return node.contains(document.elementFromPoint(x,y)) }
  function targetPoint(x,y) {
    if (!visible(anchor)) return null
    if (Number.isFinite(x) && Number.isFinite(y) && hit(anchor,x,y)) return [x,y]
    const r = anchor.getBoundingClientRect()
    const cx = (Math.max(r.left,0)+Math.min(r.right,innerWidth))/2
    const cy = (Math.max(r.top,0)+Math.min(r.bottom,innerHeight))/2
    return hit(anchor,cx,cy) ? [cx,cy] : null
  }
  function matchesPage(current = readPageIdentity()) {
    return e.pageId ? current.pageId === e.pageId : e.view === '演示页面' || e.view === current.view
  }
  function sameInput(expected) {
    if (!anchor?.isConnected) return false
    const actual = inputState(anchor,false)
    if (actual.kind !== expected.kind) return false
    if ('indices' in expected) return JSON.stringify(expected.indices) === JSON.stringify(actual.indices)
    if ('value' in expected || 'checked' in expected) return expected.value === actual.value && expected.checked === actual.checked
    return true
  }
  function nextControlMatches(current) {
    if (!next?.anchor || (next.pageId ? current.pageId !== next.pageId :
      next.view !== e.view || !matchesPage(current))) return false
    const control = resolveAnchor(next.anchor)
    // Older reports have no page ID. A unique authored anchor on the same
    // view still identifies the next control; a structural path alone cannot.
    if (!next.pageId && ['path','root'].includes(next.anchor.by)) return false
    return visible(control)
  }
  if (mode === 'checkpoint') return !!e.pageId && matchesPage() && visible(resolveAnchor(step.anchor))
  if (mode === 'visual') {
    const v = window.visualViewport, original = step.visualViewport
    if (original && (!v || Math.abs(v.width-original[0]) > 2 || Math.abs(v.height-original[1]) > 2 ||
      Math.abs(v.scale-original[2]) > 0.015 || Math.abs(v.offsetLeft-original[3]) > 2 || Math.abs(v.offsetTop-original[4]) > 2)) {
      return '软键盘或缩放后的可视区域与真机记录不同'
    }
    return ''
  }
  if (mode === 'after') {
    return waitFor(() => {
      anchor = resolveAnchor(step.anchor)
      const now = readPageIdentity()
      const transitioned = e.nextPageId && e.nextPageId !== e.pageId && now.pageId === e.nextPageId
      const samePage = e.nextPageId ? now.pageId === e.nextPageId : !e.pageId || now.pageId === e.pageId
      if (samePage) {
        if (e.type === 'drag') {
          if (transitioned || (step.after && gestureState(anchor) === step.after)) return ''
        } else if (e.type === 'input') {
          const meta = step.inputMeta
          const placeholder = meta.length > 0 && meta.sample === undefined
          if (placeholder) {
            if (nextControlMatches(now)) return ''
          } else if (transitioned || sameInput(meta) && (!('length' in meta) ||
            (anchor.isContentEditable ? anchor.textContent : anchor.value) === (meta.sample ?? ''))) return ''
        } else if (e.type === 'activate') {
          if (transitioned || !e.result) return ''
          const states = {'已展开':['aria-expanded','true'],'已收起':['aria-expanded','false'],'物流状态已展开':['aria-expanded','true'],
            '物流状态已收起':['aria-expanded','false'],'已选中':['aria-selected','true'],'已取消选中':['aria-selected','false']}
          const state = states[e.result]
          if ((state && (anchor?.getAttribute(state[0]) === state[1] ||
              (state[0] === 'aria-selected' && anchor?.getAttribute('aria-pressed') === state[1]))) ||
              (e.result === '进入'+now.view && e.nextPageId && now.pageId === e.nextPageId)) return ''
        } else return ''
      }
      return e.type === 'input' ? '录入后无法核对字段状态或下一步的页面与控件' :
        e.type === 'drag' ? '拖动结果与录制的控件状态不一致' : '触控后的页面或控件状态无法核验'
    })
  }

  if (innerWidth !== e.viewportW || innerHeight !== e.viewportH) return {problem:'离屏视口与录制尺寸不一致'}
  // A prior interaction may still be mounting a control, navigating or removing
  // an overlay. Re-read the live DOM on every probe, without dispatching twice.
  const needsPoint = e.type === 'drag' || e.type === 'activate'
  let point
  const problem = await waitFor(() => {
    const current = readPageIdentity()
    if (e.type === 'navigate') return e.nextPageId && current.pageId === e.nextPageId ? '' : '无法核对此次页面导航'
    if (!matchesPage(current)) return '当前页面与录制时不一致'
    if (e.type === 'switch') return ''
    anchor = resolveAnchor(step.anchor)
    if (!anchor) return '原型中找不到唯一的录制控件'
    if (needsPoint) {
      if (anchor.closest('[inert],:disabled,[aria-disabled=true]')) return '原操作目标尚未启用'
      point = targetPoint(e.x,e.y)
      if (!point) return '原操作目标不可见或已被遮挡'
    }
    if (e.type === 'input' && !visible(anchor)) return '录入目标不可见'
    return ''
  })
  if (problem) return {problem}
  if (e.type === 'navigate' || e.type === 'switch') return {}
  if (e.type === 'scroll') {
    const scroll = step.scroll
    if (!scroll) return {problem:'缺少可核验的滚动位置'}
    const tolerance = Math.max(2,Math.ceil(window.devicePixelRatio || 1))
    const rebound = Math.max(12,4*tolerance)
    const style = getComputedStyle(anchor)
    const ranges = [anchor.scrollWidth-anchor.clientWidth,anchor.scrollHeight-anchor.clientHeight]
    const flex = style.display === 'flex' || style.display === 'inline-flex'
    const reversed = [(style.direction === 'rtl') !== (flex && style.flexDirection === 'row-reverse'),flex && style.flexDirection === 'column-reverse']
    const target = [], current = [anchor.scrollLeft,anchor.scrollTop]
    let outsideRange = false, startMismatch = false
    for (let axis=0;axis<2;axis++) {
      const extent = Math.max(0,ranges[axis])
      const clamp = v => reversed[axis] ? Math.max(-extent,Math.min(0,v)) : Math.max(0,Math.min(extent,v))
      target.push(clamp(scroll.to[axis]))
      if ((!extent && scroll.to[axis] !== scroll.from[axis]) || Math.abs(target[axis]-scroll.to[axis]) > rebound) outsideRange = true
      if (Math.abs(current[axis]-clamp(scroll.from[axis])) > rebound) startMismatch = true
    }
    if (startMismatch) {
      const a = step.anchor, b = next?.anchor
      const continues = b && a.by === b.by && a.key === b.key && a.tag === b.tag && a.role === b.role &&
        next.pageId === e.pageId && next.view === e.view &&
        next.scroll?.from.every((value,axis) => Math.abs(value-scroll.to[axis]) <= tolerance)
      if (!continues || outsideRange) return {skip:'滚动起点超出可核验的回弹范围'}
    }
    anchor.scrollTo({left:target[0],top:target[1],behavior:'instant'})
    await pause(80)
    const endpoint = await waitFor(() => anchor.isConnected && Math.abs(anchor.scrollLeft-target[0]) <= tolerance &&
      Math.abs(anchor.scrollTop-target[1]) <= tolerance ? '' : '无法核验滚动终点')
    // A subsequent absolute scroll can restart at the corroborated endpoint.
    // The step with an unverified start or materially clamped end stays missing.
    const skip = endpoint || (startMismatch ? '滚动起点超出可核验的回弹范围' :
      outsideRange ? '滚动容器的可达范围与录制时不一致' : '')
    return skip ? {skip} : {}
  }
  if (e.type === 'input') {
    const meta = step.inputMeta
    if (!visible(anchor) || anchor.matches(':disabled,[readonly]') || !meta || meta.kind === 'private' ||
      inputState(anchor,false).kind !== meta.kind) return {problem:'此字段未记录可复演的输入状态'}
    if (!('length' in meta) && sameInput(meta)) return {}
    const placeholder = meta.length > 0 && meta.sample === undefined
    if (placeholder && (!next?.anchor || (!next.pageId && (!next.view || ['path','root'].includes(next.anchor.by)))))
      return {problem:'输入原文未记录，缺少下一步页面和控件的核验依据'}
    anchor.focus({preventScroll:true})
    const set = (name,value) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(anchor),name)?.set
      if (setter) setter.call(anchor,value)
      else anchor[name] = value
    }
    if (meta.kind === 'select') {
      if (meta.indices.some(i => i >= anchor.options.length) || (!anchor.multiple && meta.indices.length > 1)) return {problem:'选项与录制时不一致'}
      if (!anchor.multiple) set('selectedIndex',meta.indices[0] ?? -1)
      else {
        const indices = new Set(meta.indices)
        for (const o of anchor.options) o.selected = indices.has(o.index)
      }
    } else if ('checked' in meta) set('checked',meta.checked)
    else if (meta.kind === 'range') set('value',String(meta.value))
    else {
      let value = meta.sample ?? 'x'.repeat(meta.length)
      if (placeholder && meta.kind === 'email') value = meta.length >= 6 ? 'x'.repeat(meta.length-5)+'@a.co' : value
      if (placeholder && ['number','tel'].includes(meta.kind)) value = '1'.repeat(meta.length)
      if (placeholder && meta.kind === 'url') value = 'https://example.invalid/'
      if (meta.kind === 'contenteditable') anchor.textContent = value
      else set('value',value)
      if ((anchor.isContentEditable ? anchor.textContent : anchor.value) !== value) return {problem:'字段未接受复演输入'}
    }
    anchor.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
    anchor.dispatchEvent(new Event('change',{bubbles:true,composed:true}))
    return placeholder ? {skip:'此步使用占位输入续演，未保存原文画面'} : {}
  }
  if (e.type !== 'activate' && e.type !== 'drag') return {problem:'缺少还原此手势的状态依据'}
  if (anchor.closest('input[type=file],a[download],a[target=_blank]')) return {problem:'此操作依赖外部文件或窗口'}
  const link = anchor.closest('a[href]')
  if (link && new URL(link.href,location.href).origin !== location.origin) return {problem:'此操作离开冻结的原型'}
  if (e.type === 'drag' && (!e.nextPageId || e.nextPageId === e.pageId) &&
      step.before && step.before === step.after && gestureState(anchor) === step.before) {
    return {}
  }
  if (e.type === 'drag' && (!step.dragTrace || ((!e.nextPageId || e.nextPageId === e.pageId) &&
      (!step.before || !step.after || step.before === step.after || gestureState(anchor) !== step.before)))) {
    return {problem:'缺少可核对的拖动起点或结果'}
  }
  if (e.type === 'activate' && e.via === 'keyboard') {
    if (typeof anchor.click !== 'function') return {problem:'无法激活键盘操作的控件'}
    anchor.focus({preventScroll:true}); anchor.click(); return {}
  }
  if (e.type === 'activate') return {points:[[...point,0]]}
  const start = step.dragTrace[0]
  const points = step.dragTrace.map(([x,y,t]) => [point[0]+(x-start[0])*innerWidth,point[1]+(y-start[1])*innerHeight,t])
  if (points.some(([x,y]) => x < 0 || y < 0 || x >= innerWidth || y >= innerHeight)) return {problem:'拖动轨迹超出可核对的视口'}
  return {points}
}

// The isolated world can inspect DOM but has no application or filesystem bridge.
const functions = [token,resolveAnchor,gestureState,inputState,readPageIdentity,pageAction].map(fn => fn.toString()).join('\n')
async function evaluate(wc,mode,event,step,next,waitMs=0) {
  const args = JSON.stringify([mode,event,step,next ?? null,waitMs])
  const code = '(() => {'+functions+'\nreturn pageAction(...'+args+')})()'
  return wc.executeJavaScriptInIsolatedWorld(1001,[{code}])
}

// Longer recorded pauses can cover several consecutive timers. Cap the wait
// so a genuinely missing or disabled control still produces a bounded failure.
function waitWindow(dt) {
  return Math.min(10000,Math.max(1500,(Number.isFinite(dt) ? dt : 0) + 800))
}

async function dispatchGesture(debuggerApi,points,via) {
  const mouse = via === 'mouse'
  const send = (phase,x,y) => {
    if (mouse) {
      const type = {start:'mousePressed',move:'mouseMoved',end:'mouseReleased'}[phase]
      return debuggerApi.sendCommand('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:phase === 'end' ? 0 : 1,clickCount:1})
    }
    const type = {start:'touchStart',move:'touchMove',end:'touchEnd'}[phase]
    return debuggerApi.sendCommand('Input.dispatchTouchEvent',{type,touchPoints:phase === 'end' ? [] : [{x,y,id:1}]})
  }
  const [x,y] = points[0]
  await send('start',x,y)
  try {
    for (let i=1;i<points.length;i++) {
      const [px,py,at] = points[i]
      await new Promise(resolve => setTimeout(resolve,at-points[i-1][2]))
      await send('move',px,py)
    }
  } finally { await send('end',...points.at(-1)) }
}

async function rebuildMobile({report,pack,entry,existing,createView,putFrame,onIssue,onPage,onVerified,mobileTrace,mobileSteps,startIndex=0,timeout,viewport}) {
  const {events} = report
  const details = mobileSteps || new Map(mobileTrace.steps.map(s => [s.index,s]))
  const result = {addedFrames:0,unavailable:events.filter((_,i) => !existing.has(i)).length}
  const last = onPage ? events.length-1 : events.findLastIndex((_,i) => !existing.has(i))
  let context, size, gap, lastRoute
  function geometry(e,s) {
    const v = viewport(e)
    const dpr = s?.dpr || mobileTrace.device.dpr
    if (!v || v.width*v.height*dpr*dpr > 40000000) throw new Error('录制视口不可用或超过单张参考图尺寸限制')
    return {...v,mobile:true,dpr,safeArea:mobileTrace.device.safeArea}
  }
  async function reset(view,route) {
    await context?.dispose()
    context = null
    context = await createView(pack,entry,view,route)
    size = view
    await timeout(context.wc.insertCSS('*,*::before,*::after { transition-duration:0s !important; animation-duration:0s !important; scroll-behavior:auto !important; scroll-snap-type:none !important; }',{cssOrigin:'user'}),6000)
    await timeout(context.wc.executeJavaScript('document.fonts.ready.then(() => true)',false),6000)
  }
  function fail(i,message) {
    if (!gap) gap = {start:i,reason:message}
    result.reason = '第 '+(gap.start+1)+' 步：'+gap.reason
  }
  try {
    for (let i=0;i<=last;i++) {
      const e = events[i], step = details.get(startIndex+i) || {}
      const route = step.route
      try {
        const view = geometry(e,step)
        if (gap) {
          // A fresh hash route is a checkpoint only when the recording also
          // witnessed arrival there. A matching button on a stale page proves nothing.
          const boundary = events[i-1]
          if (!route || route === lastRoute || !step.anchor || !e.pageId || e.type === 'navigate' ||
              boundary?.nextPageId !== e.pageId || boundary.pageId === e.pageId) continue
          await reset(view,route)
          if (!await timeout(evaluate(context.wc,'checkpoint',e,step),3000)) continue
          onIssue?.(gap.start,i-1,gap.reason)
          gap = null
        } else if (!context) await reset(view)
        else if (view.width !== size.width || view.height !== size.height || view.dpr !== size.dpr) {
          await timeout(context.resize(view),6000)
          size = view
        }
        const wc = context.wc
        lastRoute = route || null
        const nextStep = details.get(startIndex+i+1), nextEvent = events[i+1]
        const next = nextStep && nextEvent ? {pageId:nextEvent.pageId,view:nextEvent.view,anchor:nextStep.anchor,scroll:nextStep.scroll} : null
        const waitMs = waitWindow(e.at - events[i-1]?.at)
        const action = await timeout(evaluate(wc,'apply',e,step,next,waitMs),waitMs+3000)
        if (action.problem) { fail(i,action.problem); continue }
        if (action.points) await timeout(dispatchGesture(wc.debugger,action.points,e.via),65000)
        const afterMs = waitWindow(nextEvent?.at - e.at)
        const reason = ['drag','activate','input'].includes(e.type) && await timeout(evaluate(wc,'after',e,step,next,afterMs),afterMs+3000)
        if (reason) { fail(i,reason); continue }
        if (existing.has(i)) {
          if (action.skip) onIssue?.(i,i,action.skip)
          else onVerified?.(i)
          continue
        }
        const skip = action.skip || await timeout(evaluate(wc,'visual',e,step),3000)
        if (skip) { onIssue?.(i,i,skip); continue }
        onVerified?.(i)
        const png = await timeout(context.capturePng(),6000)
        if (png.length < 24 || Math.abs(png.readUInt32BE(16)-view.width*view.dpr) > 1 ||
            Math.abs(png.readUInt32BE(20)-view.height*view.dpr) > 1) {
          onIssue?.(i,i,'参考图尺寸与录制视口和像素比不一致'); continue
        }
        if (await putFrame(i,png) !== false) { result.addedFrames++; result.unavailable-- }
      } catch { fail(i,'移动端重演中断，无法核对此步状态') }
    }
    if (gap) onIssue?.(gap.start,events.length-1,gap.reason)
    return result
  } finally { await context?.dispose() }
}

module.exports = {rebuildMobile,dispatchGesture}
