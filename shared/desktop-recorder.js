(function () {
'use strict'

// Runs unchanged in both desktop private worlds. Layout measurements describe
// where an action happened; they never break a tie between matching controls.
function desktopLocator() {
  const attributes = ['data-track-id','data-recorder-label','data-testid','id','name','aria-label','placeholder']
  const explicit = ['data-track-id','data-recorder-label','data-testid','id','name']
  const scopeSelector = 'dialog,[role=dialog],[aria-modal=true],form,nav,header,footer,main,section,article,li,'+
    '[role=tablist],[role=region],[role=listitem],[role=group],[role=navigation]'
  const privateField = 'input,textarea,select,[contenteditable]:not([contenteditable=false])'
  const namedControl = 'button,a[href],summary,[role=button],[role=tab],[role=link],[role=menuitem],[role=option]'
  const safeLabel = /^(?:确定|确认|取消|保存|关闭|打开|编辑|删除|添加|返回|下一步|上一步|提交|完成|继续|搜索|重试|展开|收起|登录|注册|下载|导出|导入|复制|发送|ok|confirm|cancel|save|close|open|edit|delete|add|back|next|previous|submit|finish|continue|search|retry|expand|collapse|sign in|download|export|import|copy|send)$/i
  const word = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/i.test(value) ? value.toLowerCase() : ''
  const label = value => value?.trim().replace(/\s+/g,' ').slice(0,120) || ''
  const rounded = value => Math.round(value*1000)/1000
  const validElement = node => node?.nodeType === 1
  const tags = el => ({tag:word(el.localName),role:word(el.getAttribute('role')),type:el.localName === 'input' ? word(el.type) : ''})
  const equalTags = (el,expected) => {
    const shape = tags(el)
    return shape.tag === expected.tag && shape.role === (expected.role || '') && shape.type === (expected.type || '')
  }
  function fingerprint(value) {
    let hash = 2166136261
    for (let i=0;i<value.length;i++) hash = Math.imul(hash ^ value.charCodeAt(i),16777619)
    return (hash >>> 0).toString(16).padStart(8,'0')
  }
  const ephemeralId = /^(?:base-ui-_r_[0-9a-z]+_|radix-:r[0-9a-z]+:|:r[0-9a-z]+:|_r_[0-9a-z]+_|headlessui-[a-z-]+-[0-9a-z:]+|rc-tabs-[0-9]+-tab-)/i
  const stableAttrKeys = attrs => Object.keys(attrs || {}).filter(key => !(key === 'id' && ephemeralId.test(attrs[key])))
  function readAttribute(el,key) {
    const value = label(el.getAttribute(key))
    if (!value) return ''
    if (key === 'id' && ephemeralId.test(value)) return ''
    // Only bounded identifier tokens and known UI labels are stored verbatim.
    // Dynamic accessible names and placeholders remain opaque.
    if (['aria-label','placeholder'].includes(key)) return safeLabel.test(value) ? value : 'fp-'+fingerprint(value)
    return /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,79}$/u.test(value) && !/\d{7,}/.test(value) ? value : 'fp-'+fingerprint(value)
  }
  function signals(el,keys = attributes) {
    return Object.fromEntries(keys.map(key => [key,readAttribute(el,key)]).filter(([,value]) => value))
  }
  function controlText(el) {
    if (!el.matches(namedControl) || el.isContentEditable || el.closest(privateField) || el.querySelector(privateField)) return ''
    const by = el.getAttribute('aria-labelledby')?.trim().split(/\s+/).slice(0,3)
    const nodes = by?.map(id => document.getElementById(id)).filter(node =>
      node && el.contains(node) && !node.closest(privateField) && !node.querySelector(privateField))
    const text = label(el.getAttribute('aria-label')) || label(nodes?.map(node => node.textContent).join(' ')) || label(el.textContent)
    if (!text) return ''
    return safeLabel.test(text) ? text : 'fp-'+fingerprint(text)
  }
  function pathFrom(el,root) {
    const parts = []
    for (;el && el !== root && parts.length < 64;el=el.parentElement) {
      const tag = word(el.localName)
      if (!tag) return ''
      let n = 1
      for (let sibling=el.previousElementSibling;sibling;sibling=sibling.previousElementSibling) {
        if (sibling.localName === el.localName) n++
        if (n > 100000) return ''
      }
      parts.unshift(tag+':'+n)
    }
    return el === root ? parts.join('/') : ''
  }
  function scopeFor(el) {
    const node = el.parentElement?.closest(scopeSelector)
    if (!node) return {root:document.body}
    return {root:node,scope:{...tags(node),attrs:signals(node,explicit),path:pathFrom(node,document.body)}}
  }
  function inScope(current,expected) {
    if (!expected || !current) return !expected && !current
    if (current.tag !== expected.tag || current.role !== expected.role) return false
    const keys = stableAttrKeys(expected.attrs)
    if (keys.length) return keys.every(key => expected.attrs[key] === current.attrs[key])
    return !expected.path || current.path === expected.path
  }
  function rectFor(node,root) {
    const box = node.getBoundingClientRect()
    const base = root && root !== document.body ? root.getBoundingClientRect() : {left:0,top:0}
    return [box.left-base.left,box.top-base.top,box.width,box.height].map(rounded)
  }
  function anchorFor(node,x,y) {
    if (!validElement(node) || !word(node.localName)) return null
    const {root,scope} = scopeFor(node)
    const anchor = {...tags(node),attrs:signals(node),text:controlText(node),path:pathFrom(node,root),rect:rectFor(node,root)}
    if (scope) anchor.scope = scope
    if (node.matches(':disabled') || node.closest('[inert],[aria-disabled=true]')) anchor.disabled = true
    const box = node.getBoundingClientRect()
    if (Number.isFinite(x) && Number.isFinite(y) && box.width > 0 && box.height > 0) {
      anchor.rx = rounded(Math.min(1,Math.max(0,(x-box.left)/box.width)))
      anchor.ry = rounded(Math.min(1,Math.max(0,(y-box.top)/box.height)))
    }
    return anchor
  }
  function scrollable(el,axis) {
    const style = getComputedStyle(el)
    return (axis !== 'y' && el.scrollWidth > el.clientWidth && /^(auto|scroll|overlay|hidden)$/.test(style.overflowX)) ||
      (axis !== 'x' && el.scrollHeight > el.clientHeight && /^(auto|scroll|overlay|hidden)$/.test(style.overflowY))
  }
  function scrollFingerprint(node) {
    const {root,scope} = scopeFor(node)
    const path = pathFrom(node,root)
    if (!path) return null
    const chain = []
    // The chain includes outer scroll containers even when the closest scope is nested.
    for (let el=node.parentElement;el && el !== document.body;el=el.parentElement) {
      if (scrollable(el,'both')) {
        const path = pathFrom(el,document.body)
        if (path) chain.push(path)
      }
      if (chain.length === 8) break
    }
    return {tag:word(node.localName),path,chain,rect:rectFor(node,root),...(scope ? {scope} : {}),
      ratio:[node.scrollWidth/Math.max(1,node.clientWidth),node.scrollHeight/Math.max(1,node.clientHeight)].map(rounded)}
  }
  function scrollAnchorFor(node,from) {
    if (!validElement(node)) return null
    const identity = scrollFingerprint(node)
    if (!identity) return null
    const to = [node.scrollLeft,node.scrollTop].map(rounded)
    return {...identity,axis:from[0] === to[0] ? 'y' : from[1] === to[1] ? 'x' : 'both',from:from.map(rounded),to}
  }
  function visible(el) {
    if (!el?.isConnected || el.checkVisibility?.({opacityProperty:true,visibilityProperty:true}) === false) return false
    const r = el.getBoundingClientRect()
    if (!(r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight)) return false
    for (let node=el;validElement(node);node=node.parentElement) {
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false
    }
    return true
  }
  function eligible(el) {
    return visible(el) && !el.matches(':disabled') && !el.closest('[hidden],[inert],[aria-hidden=true],[aria-disabled=true]')
  }
  function containsHit(el,x,y) {
    const hit = document.elementFromPoint(x,y)
    return !!hit && (hit === el || !!el.contains?.(hit))
  }
  function pointIn(el,rx = .5,ry = .5) {
    const r = el.getBoundingClientRect()
    return {x:r.left+r.width*rx,y:r.top+r.height*ry}
  }
  function matchAnchor(el,anchor,{structure = false} = {}) {
    if (!validElement(el) || !equalTags(el,anchor)) return false
    const {root,scope} = scopeFor(el)
    if (!inScope(scope,anchor.scope)) return false
    const keys = stableAttrKeys(anchor.attrs)
    const stable = keys.filter(key => explicit.includes(key))
    if (stable.length) return stable.every(key => readAttribute(el,key) === anchor.attrs[key])
    if (keys.length || anchor.text) return keys.every(key => readAttribute(el,key) === anchor.attrs[key]) &&
      (!anchor.text || controlText(el) === anchor.text)
    return structure && !!anchor.path && pathFrom(el,root) === anchor.path
  }
  function locate(anchor,x,y) {
    if (!anchor?.tag || anchor.disabled) return null
    const candidates = [...document.querySelectorAll(anchor.tag)].flatMap(target => {
      if (!matchAnchor(target,anchor) || !eligible(target)) return []
      if (Number.isFinite(x) && Number.isFinite(y) && containsHit(target,x,y)) return [{target,x,y}]
      const point = pointIn(target,anchor.rx,anchor.ry)
      return containsHit(target,point.x,point.y) ? [{target,...point}] : []
    })
    if (candidates.length > 1 && Number.isFinite(x) && Number.isFinite(y) && anchor.path) {
      const exact = candidates.filter(({target}) =>
        containsHit(target,x,y) && pathFrom(target,scopeFor(target).root) === anchor.path
      )
      if (exact.length === 1) return {target:exact[0].target,x,y}
    }
    if (candidates.length) return candidates.length === 1 ? candidates[0] : null
    // A purely structural control can be verified at its original point. A
    // changed layout without an independent identity signal is underdetermined.
    if (Number.isFinite(x) && Number.isFinite(y)) {
      for (let hit=document.elementFromPoint(x,y);validElement(hit);hit=hit.parentElement) {
        if (matchAnchor(hit,anchor,{structure:true}) && eligible(hit)) return {target:hit,x,y}
      }
    }
    return null
  }
  function locateExplicit(name,x,y) {
    const candidates = [...document.querySelectorAll('[data-track-id],[data-recorder-label]')].flatMap(target => {
      if (!['data-track-id','data-recorder-label'].some(key => target.getAttribute(key) === name) || !eligible(target)) return []
      if (Number.isFinite(x) && Number.isFinite(y) && containsHit(target,x,y)) return [{target,x,y}]
      const point = pointIn(target)
      return containsHit(target,point.x,point.y) ? [{target,...point}] : []
    })
    return candidates.length === 1 ? candidates[0] : null
  }
  function locateScroller(anchor) {
    if (!anchor?.tag) return null
    const expected = [...document.querySelectorAll(anchor.tag)].flatMap(el => {
      if (!scrollable(el,anchor.axis)) return []
      const current = scrollFingerprint(el)
      return current && inScope(current.scope,anchor.scope) ? [{el,current}] : []
    })
    const structural = expected.filter(({current}) => current.path === anchor.path)
    // If an authored wrapper changed the path, fall back only to a single
    // candidate in the same scope with matching scroll geometry and ancestry.
    // A contradictory or covered scroller on the exact path stays unresolved.
    const found = (structural.length ? structural : expected).filter(({el,current}) => (
      current.chain.join('|') === anchor.chain.join('|') &&
      current.ratio.every((ratio,i) => Math.abs(ratio-anchor.ratio[i]) <= Math.max(.1,anchor.ratio[i]*.2)) &&
      [el.scrollLeft,el.scrollTop].every((value,i) => Math.abs(value-anchor.from[i]) <= 2)
    ))
    if (found.length !== 1) return null
    const [{el}] = found
    const {x,y} = pointIn(el)
    return eligible(el) && containsHit(el,x,y) ? el : null
  }
  return {anchorFor,scrollAnchorFor,locate,locateExplicit,locateScroller,matchAnchor}
}

// Used by both desktop hosts. Mobile recording continues to use recorder-core.js.
function installRecorder(sink, {webkit = false} = {}) {
const {readPageIdentity} = globalThis.StudioRecorder
const locator = desktopLocator()

const CONTROL = 'button,a[href],input,textarea,select,summary,[role="button"],[role="tab"],[role="link"],[role="checkbox"],[role="menuitem"],[role="option"],[contenteditable="true"],[data-recorder-label],[data-track-id]'
const FIELD = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])'
const TEXT_FIELD = 'textarea,input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=number],input[type=password],[contenteditable]:not([contenteditable="false"])'
const KEY_ACTIVATION = 'button,a[href],summary,input[type=button],input[type=submit],input[type=checkbox],input[type=radio],[role="button"],[role="tab"],[role="link"],[role="menuitem"]'
const SCROLL_KEYS = new Set(['PageDown','PageUp','Home','End','ArrowDown','ArrowUp',' '])
const keyNames = new Map(Object.entries({
  ' ':'空格', ArrowUp:'↑', ArrowDown:'↓', ArrowLeft:'←', ArrowRight:'→',
  Escape:'Esc', Enter:'Enter', Tab:'Tab', Shift:'Shift', Backspace:'Backspace',
  Delete:'Delete', PageUp:'PageUp', PageDown:'PageDown', Home:'Home', End:'End',
  '/':'斜杠', '\\':'反斜杠', '<':'小于号', '>':'大于号', '@':'At',
  '+':'加号', '=':'等号', '-':'减号',
}))
const zoomKeys = new Map([['+','放大指令'],['=','放大指令'],['-','缩小指令'],['0','重置缩放指令']])
const nativeNames = { BUTTON: '按钮', A: '链接', INPUT: '输入框', TEXTAREA: '文本框', SELECT: '选择框', SUMMARY: '展开控件' }
const roleNames = { button: '按钮', tab: '页签', link: '链接', checkbox: '复选框', menuitem: '菜单项', option: '选项' }
const knownLabels = [
  '返回', '关闭', '保存', '取消', '确认', '确认提交', '搜索', '筛选', '重置', '下一步', '上一步', '提交', '完成',
  '打开', '展开', '收起', '添加', '删除', '编辑', '查看详情', '添加到购物车', '加入购物车', '结算', '立即购买',
  '登录', '注册', '下载', '导出', '导入', '复制', '重试', '继续', '创建', '添加成员', '邀请成员', '发送',
  'Back', 'Close', 'Save', 'Cancel', 'Confirm', 'Confirm submission', 'Search', 'Filter', 'Reset', 'Next',
  'Previous', 'Submit', 'Finish', 'Open', 'Expand', 'Collapse', 'Add', 'Delete', 'Edit', 'View details',
  'Add to cart', 'Checkout', 'Buy now', 'Sign in', 'Log in', 'Sign up', 'Download', 'Export', 'Import',
  'Copy', 'Retry', 'Continue', 'Create', 'Add member', 'Invite', 'Send', 'OK',
]
const staticNames = new Map(knownLabels.map(name => [name.toLowerCase(), name]))
const ARRIVAL_LOAD_LIMIT = 400
const ARRIVAL_SETTLE = 180
const CLICK_SETTLE = 380
const CLICK_BURST_WINDOW = 450
const CLICK_BURST_RADIUS = 48
const CLICK_BURST_LIMIT = 99
const CLICK_FRAME_QUIET = 38
let observedPage = null
let pendingArrival = null
let routeTimer = null
let observer = null
let recording = false
let pending = null
let timer = null
let pointer = null
let keyboard = null
let spacePress = null
let activeKey = null
let lastScrollInput = null
let scrollPositions = new WeakMap()
let viewportScale = 1
let clickFrameId = 0

function annotated(value) {
  // A deliberate author annotation can carry a semantic name; URLs, emails,
  // file paths and numbers that might be record identifiers are excluded.
  return typeof value === 'string' && /^[\p{L}][\p{L} _-]{0,47}$/u.test(value) ? value : ''
}

function isTrade() {
  return document.title.includes('交易场景') || !!document.querySelector('.order-logistics__toggle,.transaction-stage-progress') ||
    /^#opportunit(?:y\/[^/]+\/(?:registration|order|bid)(?:\/|$)|ies(?:\/|$))/.test(location.hash)
}

function isMembers() {
  return document.title.includes('成员权限管理')
}

// Only emit literal public UI names. Never serialize a heading or textContent.
function inStaticList(node, literals) {
  if (!node) return ''
  for (const text of node.childNodes) {
    if (text.nodeType === 3) {
      const v = text.nodeValue.trim()
      if (literals.has(v)) return v
    }
  }
  return ''
}

function controlOf(event) {
  // composedPath also gives us native controls in open shadow trees.
  for (const node of event.composedPath()) {
    if (node instanceof Element && node.matches(CONTROL)) return node
  }
  return event.target instanceof Element ? event.target : null
}

function controlName(node) {
  if (!node) return '页面'
  if (isTrade()) {
    if (node.matches('.order-logistics__toggle')) return node.getAttribute('aria-expanded') === 'true' ? '收起物流状态' : '展开物流状态'
    const stage = inStaticList(node.querySelector('.transaction-stage-progress__label') || node, new Set(['订单']))
    if (stage || /^订单[，,]/.test(node.getAttribute('aria-label') || '')) return '订单'
    if (node.matches('a[href^="#opportunity/"]')) return '打开业务详情'
  }
  if (isMembers()) {
    if (inStaticList(node.querySelector('strong'), new Set(['Members & Permissions']))) return 'Members & Permissions'
    if (node.getAttribute('aria-label') === 'Invite') return 'Invite'
    if (node.closest('.invite-email-input') || node.matches('.invite-email-input')) return '邀请邮箱'
  }
  const staticLabel = annotated(node.getAttribute('data-recorder-label')) || annotated(node.getAttribute('data-track-id'))
  if (staticLabel) return staticLabel
  const aria = staticNames.get(node.getAttribute('aria-label')?.trim().toLowerCase())
  if (aria) return aria
  if (node.matches('button,a,[role=button],[role=tab],summary')) {
    // Read individual text nodes only to recognize a fixed public action verb.
    // A long compound button can contain names, totals or private row details.
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    for (let i = 0; i < 12 && walker.nextNode(); i++) {
      const name = staticNames.get(walker.currentNode.nodeValue.trim().toLowerCase())
      if (name) return name
    }
  }
  if (node.matches('input[type=submit],input[type=button]')) return '按钮'
  if (node.matches('input[type=password]')) return '密码框'
  if (node.matches('input[type=email]')) return '邮箱输入框'
  return roleNames[node.getAttribute('role')] || nativeNames[node.tagName] || (node.matches('[contenteditable="true"]') ? '编辑框' : '页面元素')
}

function dimensions() {
  return { viewportW: window.innerWidth, viewportH: window.innerHeight }
}

function outcome(action) {
  const { node, event } = action
  if (event.nextView) return '进入' + event.nextView
  if (node?.matches('.order-logistics__toggle')) {
    return node.getAttribute('aria-expanded') === 'true' ? '物流状态已展开' : '物流状态已收起'
  }
  for (const [attr, yes, no] of [['aria-expanded', '已展开', '已收起'], ['aria-pressed', '已选中', '已取消选中'], ['aria-selected', '已选中', '已取消选中']]) {
    if (node?.hasAttribute(attr)) return node.getAttribute(attr) === 'true' ? yes : no
  }
  return ''
}

function canMergeClick(node, via, now, x, y) {
  return pending?.event.type === 'activate' && pending.burstCount > 0 && pending.burstCount < CLICK_BURST_LIMIT &&
    node === pending.node && node.isConnected && via === pending.event.via && via !== 'keyboard' && via !== 'unknown' &&
    !node.matches(TEXT_FIELD) && now >= pending.burstLast && now - pending.burstLast <= CLICK_BURST_WINDOW &&
    Math.hypot(x - pending.burstX, y - pending.burstY) <= CLICK_BURST_RADIUS &&
    !differentPage(pending.event,readPageIdentity())
}

function prepareClickFrame(item) {
  if (!sink.onPrepareFrame) return
  clearTimeout(item.frameTimer)
  item.preparedFrame = null
  // A very short next press may finish before either host reads its surface.
  // Keep only a candidate from the most recent quiet state of this click.
  if (!item.frameObserver) {
    item.frameObserver = new MutationObserver(() => prepareClickFrame(item))
    item.frameObserver.observe(document.documentElement,{subtree:true,attributes:true,childList:true,characterData:true})
  }
  item.frameTimer = setTimeout(() => {
    if (pending !== item || document.getAnimations?.().some(animation => animation.playState === 'running')) return
    item.preparedFrame = {id:++clickFrameId,page:readPageIdentity(),...dimensions(),viewportScale}
    sink.onPrepareFrame(item.preparedFrame.id)
  },CLICK_FRAME_QUIET)
}

function flush(navigating = false, interrupted = false, beforeNextAction = false) {
  flushArrival()
  clearTimeout(timer)
  timer = null
  const item = pending
  pending = null
  if (!item) return
  if (activeKey?.item === item) activeKey = null
  if (lastScrollInput?.keyItem === item) lastScrollInput = null
  const after = readPageIdentity()
  clearTimeout(item.frameTimer)
  const prepared = item.preparedFrame
  const frameId = beforeNextAction && prepared && !differentPage(prepared.page,after) &&
    prepared.viewportW === window.innerWidth && prepared.viewportH === window.innerHeight && prepared.viewportScale === viewportScale &&
    !item.frameObserver.takeRecords().length &&
    !document.getAnimations?.().some(animation => animation.playState === 'running') ? prepared.id : null
  item.frameObserver?.disconnect()
  if (!navigating && differentPage(item.event,after)) {
    Object.assign(item.event,arrival(after))
  }
  observedPage = after
  if (item.event.type === 'activate') {
    const base = outcome(item) || (navigating ? '离开当前页面' : '')
    if (item.burstCount > 1) {
      item.event.repeatCount = item.burstCount
      item.event.burstMs = Math.max(0,Math.round(item.burstLast - item.burstStart))
      item.event.result = '连续点击 '+item.burstCount+' 次'+(base ? ' · '+base : '')
    } else item.event.result = base
  }
  const scrollAnchor = item.scrollFrom && locator.scrollAnchorFor(item.node,item.scrollFrom)
  const trace = item.anchor || scrollAnchor || item.burstCount > 1 ? {
    ...(item.anchor ? {anchor:item.anchor} : {}),
    ...(scrollAnchor ? {scrollAnchor} : {}),
    ...(item.burstCount > 1 ? {burstGapsMs:item.burstGapsMs} : {}),
    ...(item.burstDoubleClicks ? {burstDoubleClicks:item.burstDoubleClicks} : {}),
  } : null
  sink.onEvent(item.event, !interrupted && !navigating, beforeNextAction, navigating ? 'navigating' : interrupted ? 'interrupted' : null, trace, frameId)
}

function schedule(delay) {
  clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    // Wait for release while the key is down, even when there are no repeat events.
    if (!activeKey || activeKey.item !== pending) flush()
  }, delay)
}

function interrupt(beforeMutation = false) {
  sink.onActivity?.()
  const type = pending?.event.type
  const canCapture = beforeMutation && pending?.node?.isConnected !== false &&
    (type === 'activate' || type === 'input' || type === 'scroll' || type === 'keydown' && pending.released)
  if (canCapture && type === 'scroll') {
    const scroller = pending.node
    const previous = scrollPositions.get(scroller)
    const position = [scroller.scrollLeft,scroller.scrollTop]
    pending.event.deltaX += position[0]-(previous?.[0] ?? position[0])
    pending.event.deltaY += position[1]-(previous?.[1] ?? position[1])
    scrollPositions.set(scroller,position)
  }
  flush(false,!canCapture,canCapture)
  if (canCapture) {
    // A Demo can handle the press itself, before the click event arrives.
    const pressObserver = new MutationObserver(() => {
      pressObserver.disconnect()
      sink.onActivity?.()
    })
    pressObserver.observe(document.documentElement,{subtree:true,attributes:true,childList:true,characterData:true})
    setTimeout(() => pressObserver.disconnect(),0)
  }
}

function begin(type, via, node, extra = {}) {
  flushArrival()
  interrupt()
  checkPage()
  pending = {
    node,
    anchor: ['activate','input','scroll','keydown'].includes(type) ? locator.anchorFor(node,extra.x,extra.y) : null,
    event: { at: Date.now(), type, via, target: controlName(node), ...readPageIdentity(), result: '', ...dimensions(), ...extra },
  }
}

function canRecord(event) {
  return recording && event.isTrusted
}

function pointerKind(kind) {
  return ['mouse', 'touch', 'pen'].includes(kind) ? kind : 'unknown'
}

function listen(type, fn) {
  window.addEventListener(type, fn, { capture: true, passive: true })
}

listen('pointerdown', e => {
  if (!canRecord(e)) return
  flushArrival()
  if (!e.isPrimary || e.button !== 0) return
  keyboard = spacePress = null
  const node = controlOf(e)
  const type = pointerKind(e.pointerType)
  // A scrollbar press can scroll without any wheel event. Only its measured gutter counts.
  const bar = type === 'mouse' ? scrollbarAt(e) : null
  if (bar || !canMergeClick(node,type,Date.now(),e.clientX,e.clientY)) interrupt(true)
  pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, type, node, bar, dragged: false }
  lastScrollInput = null
  if (bar) rememberScrollGesture('mouse',bar)
})

listen('pointermove', e => {
  if (!canRecord(e) || !pointer || pointer.id !== e.pointerId) return
  if (pointer.bar) { if (e.buttons & 1) rememberScrollGesture('mouse',pointer.bar); return }
  if (pointer.type === 'mouse') return
  if (Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) >= 8) rememberScrollGesture(pointer.type)
})

listen('pointerup', e => {
  if (!canRecord(e) || !pointer || pointer.id !== e.pointerId) return
  if (pointer.bar) { pointer = null; return }
  if (Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) < 10) return
  pointer.dragged = true
  begin('drag', pointer.type, pointer.node, { x: pointer.x, y: pointer.y, endX: e.clientX, endY: e.clientY, result: '已拖动' })
  schedule(50)
})

listen('pointercancel', () => { pointer = null })

function activateKey(node) {
  keyboard = { node, at: Date.now() }
  begin('activate', 'keyboard', node)
  schedule(120)
}

function keyLabel(e) {
  const name = keyNames.get(e.key) || (/^(?:[a-z0-9]|F(?:[1-9]|1[0-2]))$/i.test(e.key) ? e.key.toUpperCase() : '')
  if (!name) return ''
  const modifiers = [[e.metaKey,'Cmd'],[e.ctrlKey,'Ctrl'],[e.altKey,'Alt'],[e.shiftKey && e.key !== 'Shift','Shift']]
    .filter(([pressed]) => pressed).map(([,label]) => label)
  return modifiers.length ? '组合键 '+[...modifiers,name].join('+') : '按键 '+name
}

listen('keydown', e => {
  if (!canRecord(e)) return
  flushArrival()
  if (e.isComposing) return
  const code = e.code || e.key
  if (e.repeat) {
    if (lastScrollInput?.code === code) lastScrollInput.at = Date.now()
    return
  }
  lastScrollInput = null
  const target = e.composedPath()[0]
  const editable = document.designMode === 'on' || target instanceof Element && (target.isContentEditable || target.closest(FIELD))
  if (!e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'Enter' || e.key === ' ')) {
    const node = controlOf(e)
    if (node?.matches(KEY_ACTIVATION) && !node.matches(':disabled,[aria-disabled="true"]') &&
        (!editable || node === target && node.matches('input[type=button],input[type=submit],input[type=checkbox],input[type=radio]'))) {
      if (e.key === 'Enter' && !node.matches('input[type=checkbox],input[type=radio]')) {
        activateKey(node)
        return
      }
      if (e.key === ' ' && !node.matches('a,[role="link"]')) {
        spacePress = node
        return
      }
    }
  }
  if (editable) {
    sink.onActivity?.()
    return
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey) {
    const kind = zoomKeys.get(e.key)
    if (kind) { noteZoom('keyboard',kind); return }
  }
  const label = keyLabel(e)
  if (!label) return
  begin('keydown', 'keyboard', target, { target:label, result:'键盘操作' })
  activeKey = { key:e.key, code, item:pending, startedAt:pending.event.at }
  if (!e.metaKey && !e.ctrlKey && !e.altKey && SCROLL_KEYS.has(e.key) &&
      (e.key !== ' ' || !(target instanceof Element && target.closest(CONTROL)))) {
    rememberScrollGesture('keyboard')
    Object.assign(lastScrollInput,{code,keyItem:pending})
  }
  schedule(450)
})

listen('keyup', e => {
  if (!canRecord(e)) return
  if (e.key === ' ' && spacePress) {
    if (controlOf(e) === spacePress) activateKey(spacePress)
    spacePress = null
  }
  if (activeKey?.code !== (e.code || e.key)) return
  const scrollKey = lastScrollInput?.keyItem === pending
  const heldMs = Date.now() - activeKey.startedAt
  if (heldMs >= 350) pending.event.result = '长按 '+(heldMs/1000).toFixed(1)+' 秒'
  pending.released = true
  activeKey = null
  schedule(!scrollKey && heldMs < 350 ? 45 : 140)
})

listen('blur', e => {
  if (e.target !== window) return
  spacePress = null
  if (!activeKey) return
  activeKey = null
  schedule(140)
})

listen('click', e => {
  if (!canRecord(e) || e.button !== 0 || e.detail && scrollbarAt(e)) return
  const node = controlOf(e)
  const now = Date.now()
  if (e.detail === 0 && keyboard?.node === node && now - keyboard.at < 800) {
    keyboard = null
    return
  }
  if (pointer?.dragged && e.detail !== 0) { pointer = null; return }
  const via = e.detail === 0 ? 'keyboard' : pointerKind(e.pointerType || pointer?.type)
  const position = e.detail === 0 ? {} : { x: e.clientX, y: e.clientY }
  pointer = keyboard = null
  if (canMergeClick(node,via,now,e.clientX,e.clientY)) {
    pending.burstCount++
    pending.burstGapsMs.push(now - pending.burstLast)
    pending.burstLast = now
    pending.burstX = e.clientX
    pending.burstY = e.clientY
    prepareClickFrame(pending)
    schedule(CLICK_SETTLE)
    return
  }
  begin('activate', via, node, {at:now,...position})
  const textField = node?.matches(TEXT_FIELD)
  if (node && !textField && via !== 'keyboard' && via !== 'unknown') {
    Object.assign(pending,{burstCount:1,burstStart:now,burstLast:now,burstGapsMs:[],burstX:e.clientX,burstY:e.clientY})
    prepareClickFrame(pending)
    schedule(CLICK_SETTLE)
  } else schedule(textField ? 40 : 120)
})

// A short interval alone is not evidence that the browser fired dblclick.
// Store the one-based click number immediately preceding the native event.
listen('dblclick', e => {
  if (!canRecord(e) || e.button !== 0 || !(pending?.burstCount >= 2) || controlOf(e) !== pending.node) return
  const indices = pending.burstDoubleClicks ??= []
  if (indices.at(-1) !== pending.burstCount) indices.push(pending.burstCount)
})

listen('beforeinput', e => {
  if (!canRecord(e)) return
  flushArrival()
  sink.onActivity?.()
})

listen('input', e => {
  if (!canRecord(e) || !(e.target instanceof Element) || !e.target.matches(FIELD)) return
  const field = e.target
  if (pending?.event.type !== 'input' || pending.node !== field) {
    // Input sources include virtual keyboards, paste, and autofill. Do not inspect the value.
    begin('input', 'unknown', field, { result: '字段已修改' })
  }
  schedule(500)
})

function rememberScrollGesture(via,scroller) {
  lastScrollInput = { via, scroller, at: Date.now() }
}

function scrollbarAt(event) {
  const root = document.scrollingElement
  if (root && (event.clientX >= document.documentElement.clientWidth && root.scrollHeight > root.clientHeight ||
      event.clientY >= document.documentElement.clientHeight && root.scrollWidth > root.clientWidth)) return root
  for (const el of event.composedPath()) {
    if (!(el instanceof HTMLElement) || el === root || !el.offsetWidth || !el.offsetHeight) continue
    const rect = el.getBoundingClientRect()
    if (!rect.width || !rect.height) continue
    const x = (event.clientX-rect.left)*el.offsetWidth/rect.width
    const y = (event.clientY-rect.top)*el.offsetHeight/rect.height
    if (x < 0 || y < 0 || x >= el.offsetWidth || y >= el.offsetHeight) continue
    const style = getComputedStyle(el)
    if (el.scrollHeight > el.clientHeight && /auto|scroll|overlay/.test(style.overflowY) &&
      (x >= el.clientLeft+el.clientWidth && x < el.offsetWidth-parseFloat(style.borderRightWidth) ||
       x >= parseFloat(style.borderLeftWidth) && x < el.clientLeft)) return el
    if (el.scrollWidth > el.clientWidth && /auto|scroll|overlay/.test(style.overflowX) &&
      y >= el.clientTop+el.clientHeight && y < el.offsetHeight-parseFloat(style.borderBottomWidth)) return el
  }
  return null
}

function noteZoom(via,intent) {
  if (pending?.event.type !== 'zoom' || pending.event.via !== via || (pending.intent && intent && pending.intent !== intent)) {
    begin('zoom',via,null,{target:'页面缩放',result:intent || '视口缩放'})
  }
  if (intent) pending.intent = intent
  schedule(220)
}

// macOS WebKit can deliver trackpad magnification as GestureEvents without a
// ctrl-wheel. A gesture scale is an intent; only visualViewport supplies an
// actual rendered zoom percentage.
let gestureScale = 1
listen('gesturestart', e => { if (canRecord(e)) gestureScale = Number.isFinite(e.scale) ? e.scale : 1 })
listen('gesturechange', e => {
  if (!canRecord(e) || !Number.isFinite(e.scale) || e.scale <= 0 || Math.abs(e.scale - gestureScale) < 0.001) return
  if (pending?.event.type === 'zoom' && pending.event.via === 'unknown') pending.event.via = 'mouse'
  noteZoom('mouse', e.scale > gestureScale ? '放大手势' : '缩小手势')
  gestureScale = e.scale
})

window.visualViewport?.addEventListener('resize',() => {
  const scale = window.visualViewport.scale
  const before = viewportScale
  viewportScale = scale
  if (!recording || !Number.isFinite(scale) || scale <= 0 || Math.abs(scale-before) < 0.0001) return
  noteZoom(pending?.event.type === 'zoom' ? pending.event.via : 'unknown','')
  pending.event.zoomFrom ??= before
  pending.event.zoomTo = scale
  pending.event.result = '视口缩放 '+Math.round(pending.event.zoomFrom*100)+'% → '+Math.round(scale*100)+'%'
})
function rememberOffsets(event) {
  if (!canRecord(event)) return
  // Chromium's compositor can apply a wheel delta before dispatching wheel.
  // Sample nested containers on pointer entry or focus, before the gesture.
  for (let el = event.target; el instanceof Element; el = el.parentElement) {
    if (!scrollPositions.has(el)) scrollPositions.set(el, [el.scrollLeft, el.scrollTop])
  }
}
listen('pointerover', rememberOffsets)
listen('focusin', rememberOffsets)
listen('wheel', e => {
  if (!canRecord(e)) return
  flushArrival()
  if (e.ctrlKey && e.deltaY) { lastScrollInput = null; noteZoom('mouse',e.deltaY < 0 ? '放大手势' : '缩小手势'); return }
  rememberScrollGesture('mouse')
})
listen('scroll', e => {
  if (!canRecord(e)) return
  if (pending?.frameObserver) prepareClickFrame(pending)
  const scroller = e.target === document ? document.scrollingElement : e.target
  if (!(scroller instanceof Element)) return
  const position = [scroller.scrollLeft, scroller.scrollTop]
  const previous = scrollPositions.get(scroller)
  scrollPositions.set(scroller, position)
  if (previous && (position[0] !== previous[0] || position[1] !== previous[1])) sink.onActivity?.()
  // Route changes and view mounts also scroll. Require a recent user gesture.
  if (!lastScrollInput || (lastScrollInput.scroller && lastScrollInput.scroller !== scroller) || Date.now() - lastScrollInput.at > 850) return
  const dx = position[0] - (previous?.[0] || 0)
  const dy = position[1] - (previous?.[1] || 0)
  if (!dx && !dy) return
  if (pending?.event.type !== 'scroll' || pending.node !== scroller) {
    if (pending && lastScrollInput.keyItem === pending) {
      activeKey = pending = null
      lastScrollInput.keyItem = null
    }
    begin('scroll', lastScrollInput.via, scroller, { target: e.target === document ? '页面' : '滚动区域', deltaX: 0, deltaY: 0, result: lastScrollInput.scroller ? '滚动条位置已改变' : '滚动位置已改变' })
    if (scroller !== document.scrollingElement) pending.scrollFrom = previous || [0,0]
  }
  pending.event.deltaX += dx
  pending.event.deltaY += dy
  schedule(160)
})

function differentPage(before,after) {
  return before && (before.pageId || before.view) !== (after.pageId || after.view)
}
function arrival(after) {
  const fields = {nextView:after.view}
  if (after.pageId) Object.assign(fields,{nextPageId:after.pageId,nextPageSource:after.pageSource})
  return fields
}

function announceArrival() {
  observedPage = readPageIdentity()
  sink.onArrived?.({...observedPage,...dimensions()})
}
function flushArrival() {
  if (!pendingArrival) return
  clearTimeout(pendingArrival.timer)
  if (pendingArrival.onLoad) window.removeEventListener('load',pendingArrival.onLoad)
  pendingArrival = null
  announceArrival()
}
function deferArrival() {
  // Both hosts can enable recording before the new Demo renders its first route.
  const item = {timer:null,onLoad:startSettle,restarted:false}
  pendingArrival = item
  function startSettle() {
    clearTimeout(item.timer)
    window.removeEventListener('load',startSettle)
    item.onLoad = null
    item.timer = setTimeout(flushArrival,ARRIVAL_SETTLE)
  }
  if (document.readyState === 'complete') startSettle()
  else {
    window.addEventListener('load',startSettle,{once:true})
    item.timer = setTimeout(startSettle,ARRIVAL_LOAD_LIMIT)
  }
}
function checkPage() {
  if (!recording || pending || pendingArrival) return
  const page = readPageIdentity()
  if (differentPage(observedPage,page)) {
    sink.onEvent({at:Date.now(),type:'navigate',via:'unknown',target:'页面导航',...observedPage,
      ...arrival(page),result:'进入'+page.view,...dimensions()},true)
  }
  observedPage = page
}
function schedulePageCheck() {
  if (!recording || pendingArrival || routeTimer !== null) return
  routeTimer = setTimeout(() => { routeTimer = null; checkPage() },120)
}
function onRouteChange() {
  if (!pendingArrival) { schedulePageCheck(); return }
  if (pendingArrival.onLoad || pendingArrival.restarted) return
  pendingArrival.restarted = true
  clearTimeout(pendingArrival.timer)
  pendingArrival.timer = setTimeout(flushArrival,ARRIVAL_SETTLE)
}
listen('hashchange',onRouteChange)
listen('popstate',onRouteChange)
window.navigation?.addEventListener('currententrychange',onRouteChange)
listen('pagehide', () => {
  if (!recording) return
  flush(true)
  sink.onDeparted?.({...readPageIdentity(),...dimensions()})
  if (!webkit) return
  // Safari may restore this exact document from its back/forward cache.
  // Require native to enable it for the currently active session on pageshow.
  recording = false
  observer?.disconnect()
  clearTimeout(routeTimer)
  routeTimer = null
})
listen('DOMContentLoaded', () => sink.onReady?.())
listen('pageshow', e => { if (e.persisted) sink.onReady?.() })
function setRecording(enabled,arriving = false) {
  if (enabled === recording) return
  if (!enabled) flush()
  recording = enabled === true
  viewportScale = window.visualViewport?.scale || 1
  clearTimeout(routeTimer)
  routeTimer = null
  observer?.disconnect()
  if (recording) {
    if (arriving) deferArrival()
    else announceArrival()
    observer ||= new MutationObserver(schedulePageCheck)
    if (document.documentElement) observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,
      attributeFilter:['aria-current','data-recorder-view','hidden','aria-hidden']})
  }
  keyboard = pointer = spacePress = activeKey = lastScrollInput = null
  scrollPositions = new WeakMap()
  const root = document.scrollingElement
  if (root) scrollPositions.set(root, [root.scrollLeft, root.scrollTop])
}
listen('keydown', event => {
  if (event.isTrusted && event.key === 'Escape' && !event.repeat) {
    sink.onEscape?.(activeKey?.key === 'Escape' ? activeKey.startedAt : null)
  }
})

return {setRecording,flush:() => flush()}
}
globalThis.StudioDesktopRecorder = {installRecorder,desktopLocator}
if (typeof module === 'object' && module.exports) module.exports = globalThis.StudioDesktopRecorder
})()
