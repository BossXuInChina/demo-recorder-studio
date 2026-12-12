(function () {
'use strict'

// Also executed in a disposable replay view. Keep every dependency inside this function.
function readPageIdentity() {
  const visible = el => el && !el.closest('[hidden],[inert],[aria-hidden=true]') &&
    el.getClientRects().length && (typeof el.checkVisibility !== 'function' || el.checkVisibility({visibilityProperty:true,opacityProperty:true}));
  const privateSurface = 'dialog,[role=dialog],[aria-modal=true],[role=tabpanel],[role=tablist],[role=menu],input,textarea,[contenteditable]:not([contenteditable=false])';
  const eligible = el => visible(el) && !el.closest(privateSurface);
  const digest = value => {
    let hash = 2166136261;
    for (const c of value) hash = Math.imul(hash ^ c.codePointAt(0),16777619);
    return (hash >>> 0).toString(36).padStart(7,'0');
  };
  const identity = (view,key,pageSource) => ({view,pageId:'page-'+digest(key),pageSource});
  const authored = [...document.querySelectorAll('[data-recorder-view]')].find(eligible)?.getAttribute('data-recorder-view');
  if (typeof authored === 'string' && /^[\p{L}][\p{L} _-]{0,47}$/u.test(authored)) return identity(authored,'annotation:'+authored,'annotation');
  // Preserve the established, explicitly identified mobile/trade screens.
  const hash = location.hash.slice(1).split(/[?&]/,1)[0];
  if (document.title.includes('交易场景') || document.querySelector('.order-logistics__toggle,.transaction-stage-progress') ||
      /^opportunit(?:y\/[^/]+\/(?:registration|order|bid)(?:\/|$)|ies(?:\/|$))/.test(hash)) {
    const [page,,stage,,record,detail] = hash.split('/');
    const name = page !== 'opportunity' ? '机会点列表' : stage === 'order' && record ?
      (detail === 'detail' ? '订单详情' : '订单追踪') : ({registration:'机会点详情',order:'订单',bid:'投标申请'})[stage] || '机会点详情';
    return identity(name,'trade:'+name,'adapter');
  }
  if (document.title.includes('成员权限管理')) {
    const top = [...document.querySelectorAll('.animate-slide-in-right')].filter(visible).at(-1);
    const name = !top ? '个人中心' : top.querySelector('.invite-email-input') ? '邀请成员' :
      top.querySelector('button[aria-label=Invite]') ? '成员权限' : '成员权限子页';
    return identity(name,'members:'+name,'adapter');
  }
  // Only fixed interface vocabulary may become a human-readable label. A breadcrumb
  // can contain a customer's name, and course/detail headings can contain typed text.
  const publicWords = ('首页|主页|概览|总览|工作台|仪表盘|控制台|发现|消息|通知|搜索|搜索结果|个人中心|我的|设置|系统设置|账户设置|偏好设置|帮助中心|帮助|登录|注册|欢迎|任务|任务列表|任务详情|项目|项目列表|项目详情|订单|订单列表|订单详情|商品|商品列表|商品详情|购物车|结算|支付|付款|支付结果|收藏|我的收藏|历史记录|数据分析|报表|报告|报告详情|课程|课程列表|课程详情|岗位学习|能力发展|能力提升|能力中心|能力建设|学习中心|我的学习|学习路径|角色选择|成员管理|成员权限|团队|联系人|详情|列表|总览页|Home|Overview|Dashboard|Workbench|Search|Search results|Settings|Preferences|Profile|Account|Help|Orders|Order details|Products|Product details|Cart|Checkout|Teams|Members|Projects|Project details|Tasks|Reports|Notifications|Catalog|Courses|Course details|Role learning|Login|Sign in|Register').split('|');
  const fixed = new Map(publicWords.map(word => [word.toLowerCase(),word]));
  // Combining known interface nouns also covers unseen labels such as 发票管理
  // and 项目审批中心 without copying arbitrary headings or breadcrumb content.
  const words = '工作台 工作空间 看板 数据 业务 项目 订单 工单 发票 产品 商品 成员 角色 岗位 客户 伙伴 渠道 供应商 团队 设备 场景 方案 资产 素材 文件 资源 课程 能力 培训 学习 认证 进度 活动 营销 交易 经营 销售 服务 申请 审批 统计 财务 账户 账号 安全 权限 系统 组织 消息 任务 合同 机会点 项目组 我的 个人 企业 合作伙伴 全部 新建 创建 修改 编辑 配置 管理 中心 详情 详细信息 总览 概览 信息 列表 记录 拓扑 分析 设置 报表 报告 搜索 结果'.split(' ');
  function publicLabel(text) {
    const exact = fixed.get(text.toLowerCase());
    if (exact) return exact;
    if (text.length > 18 || !/^[\u3400-\u9fff]{2,18}$/.test(text)) return '';
    const seen = new Set([0]);
    for (let i=0; i<text.length; i++) if (seen.has(i)) {
      for (const word of words) if (text.startsWith(word,i)) seen.add(i+word.length);
    }
    return seen.has(text.length) ? text : '';
  }
  const routes = { home:'首页',dashboard:'工作台',workbench:'工作台',overview:'概览',settings:'设置',profile:'个人中心',help:'帮助中心',
    search:'搜索',cart:'购物车',checkout:'结算',login:'登录',register:'注册',orders:'订单列表',order:'订单详情',products:'商品列表',
    product:'商品详情',projects:'项目列表',project:'项目详情',courses:'课程列表',course:'课程详情','role-learning':'岗位学习',
    capability:'能力发展',learn:'学习中心',tasks:'任务列表',reports:'报告',members:'成员管理',details:'详情',detail:'详情',list:'列表' };
  const routeTemplate = raw => {
    const tokens = raw.split('/').filter(Boolean).slice(0,12);
    return tokens.map((part,i) => {
      // Keep unknown structural segments as opaque keys. Redact IDs, slugs after
      // detail resources and any encoded text before computing the page identity.
      if (i && ['role-learning','course','detail','details','user','users','profile','member','customer','product','order','project','record','item'].includes(tokens[i-1])) return ':item';
      if (i > 1 && (tokens.includes('role-learning') || (tokens[0] === 'capability' && tokens[1] === 'overview'))) return ':item';
      if (/^(index|main|default|app)\.html?$/i.test(part)) return '';
      if (/\.html?$/i.test(part) && !/^[a-z0-9.-]+$/i.test(part)) return 'doc-'+digest(part);
      const clean = part.replace(/\.html?$/i,'').toLowerCase();
      return /^[a-z][a-z-]{0,31}$/.test(clean) ? clean : ':item';
    }).filter(Boolean);
  };
  const tabs = [...document.querySelectorAll('[role=tab][href],[role=tab][aria-controls]')];
  const isAnchor = hash && (document.getElementById(hash) || tabs.some(tab =>
    tab.getAttribute('href') === '#'+hash || tab.getAttribute('aria-controls') === hash));
  const isRoute = hash && !isAnchor && !/[=:]/.test(hash) && /^(?:!\/|\/)?[\w%.-]+(?:\/|$)/.test(hash);
  const pathParts = routeTemplate(location.pathname);
  const hashParts = isRoute ? routeTemplate(hash.replace(/^!/,'')).filter(Boolean) : [];
  const pathKey = pathParts.join('/')+'#'+hashParts.join('/');
  const route = hashParts.length ? hashParts : pathParts;
  const routeName = [...route].reverse().find(part => Object.hasOwn(routes,part));
  function landmark(selector) {
    for (const el of document.querySelectorAll(selector)) {
      if (!eligible(el) || el.getAttribute('role') === 'tab' || el.querySelector('input,textarea,[contenteditable=true]')) continue;
      const text = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g,' ');
      const name = publicLabel(text);
      if (name) return name;
    }
    return '';
  }
  const crumb = landmark('[class*=breadcrumb i] [aria-current=page],[aria-label*=面包屑] [aria-current=page],[aria-label*=breadcrumb i] [aria-current=page]');
  const current = landmark('[aria-current=page]');
  const heading = landmark('main h1,[role=main] h1,main [role=heading][aria-level="1"],h1');
  const main = landmark('main[aria-label],[role=main][aria-label]');
  let fileLabel = '';
  try { fileLabel = publicLabel(decodeURIComponent(location.pathname.split('/').at(-1)).replace(/\.html?$/i,'')); } catch {}
  const title = publicLabel(document.title.trim());
  const overview = route[0] === 'capability' && route[1] === 'overview';
  const routeTitle = routeName && routes[routeName];
  const preferRoute = routeName && route.length > 1;
  const signals = [
    [overview ? '岗位学习概览' : '', 'route'],[crumb,'breadcrumb'],[heading,'heading'],[main,'landmark'],
    [preferRoute ? '' : current,'breadcrumb'],[routeTitle,'route'],[current,'breadcrumb'],[fileLabel,'route'],[title,'title'],
  ];
  const [label,source] = signals.find(([value]) => value) || [];
  if (label) {
    const key = 'route:'+pathKey+((routeName || hashParts.length) ? '' : '|'+label);
    return identity(label,key,source);
  }
  if (route.length && route.some(x => x !== ':item')) {
    const pageId = 'page-'+digest('route:'+pathKey);
    return {view:'页面 '+pageId.slice(5).toUpperCase(),pageId,pageSource:'route'};
  }
  return {view:'演示页面'};
}

// Opaque tokens keep attribute values and draft text out of the recording.
function token(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return (h >>> 0).toString(36)
}

function makeAnchor(el) {
  if (!el?.localName || el.getRootNode() !== document) return null
  const tag = el.localName
  const role = el.getAttribute('role') || ''
  const key = {tag, role: /^[a-z-]{1,32}$/.test(role) ? role : ''}
  if (el === document.scrollingElement) return {...key, by:'root'}
  for (const by of ['data-recorder-label','data-track-id','data-testid','id']) {
    const value = el.getAttribute(by)
    if (value && value.length <= 100 && document.querySelectorAll('['+by+'="'+CSS.escape(value)+'"]').length === 1) {
      return {...key, by, key:token(value)}
    }
  }
  const path = []
  for (let cur = el; cur && path.length < 32; cur = cur.parentElement) {
    let index = 1
    for (let prev = cur.previousElementSibling; prev; prev = prev.previousElementSibling) if (cur.localName === prev.localName) index++
    path.unshift(cur.localName+':nth-of-type('+index+')')
    if (cur === document.documentElement) return {...key, by:'path', key:path.join('>')}
  }
  return null
}

// No arbitrary selectors from a recording are executed. Paths have already been
// validated on import and matching attribute values must resolve unambiguously.
function resolveAnchor(anchor) {
  if (!anchor) return null
  let el
  if (anchor.by === 'root') el = document.scrollingElement
  else if (anchor.by === 'path') el = document.querySelector(anchor.key)
  else {
    const candidates = [...document.querySelectorAll('['+anchor.by+']')].filter(node => token(node.getAttribute(anchor.by)) === anchor.key)
    if (candidates.length === 1) el = candidates[0]
  }
  return el?.localName === anchor.tag && (el.getAttribute('role') || '') === anchor.role ? el : null
}

function gestureState(el) {
  if (!el?.isConnected) return null
  const parts = []
  for (let cur = el, depth = 0; cur && depth < 5; cur = cur.parentElement, depth++) {
    const rect = cur.getBoundingClientRect()
    parts.push([cur.localName, ...['aria-valuenow','aria-expanded','aria-selected','aria-checked','data-recorder-state'].map(k => cur.getAttribute(k)),
      cur.matches('input[type=range]') ? cur.value : null, Math.round(rect.left), Math.round(rect.top),
      Math.round(cur.scrollLeft), Math.round(cur.scrollTop)])
  }
  return token(JSON.stringify(parts))
}

function inputState(el, allowSamples) {
  if (el.matches('select')) return {kind:'select',indices:[...el.selectedOptions].map(option => option.index)}
  if (el.matches('input[type=checkbox],input[type=radio]')) return {kind:el.type,checked:el.checked}
  if (el.matches('input[type=range]')) return {kind:'range',value:el.valueAsNumber}
  const kind = el.localName === 'input' ? el.type : el.localName === 'textarea' ? 'textarea' : 'contenteditable'
  if (!['text','textarea','email','search','url','tel','number','contenteditable'].includes(kind) ||
      /password|one-time-code|cc-|webauthn/i.test(el.autocomplete || '')) return {kind:'private'}
  const value = el.isContentEditable ? el.textContent : el.value
  const meta = {kind,length:Math.min(value.length,65536)}
  if (allowSamples && value.length <= 4096) meta.sample = value
  return meta
}

function samplePointer(pointer,e) {
  // Periodically decimate the accumulated path. Keep the true start, turns
  // throughout a long gesture and the real release time in at most 16 samples.
  if (pointer.samples.length === 16) pointer.samples = pointer.samples.filter((_,i) => i % 2 === 0)
  const unit = n => Math.round(Math.max(0,Math.min(1,n))*10000)/10000
  pointer.samples.push([unit(e.clientX/innerWidth),unit(e.clientY/innerHeight),Math.min(60000,Math.max(0,Math.round(e.timeStamp-pointer.started)))])
}

function safeRoute(hash = location.hash) {
  // Only fixed UI vocabulary can be used as a fresh route checkpoint.
  if (!/^#\/?(?:[a-z-]+\/)*[a-z-]+$/.test(hash)) return null
  const known = new Set('home dashboard workbench overview settings profile help search cart checkout login register orders order products product projects project courses course role-learning capability learn tasks reports members details detail list'.split(' '))
  return hash.slice(1).split('/').filter(Boolean).every(part => known.has(part)) ? hash : null
}

function deviceProfile() {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
  document.documentElement.append(probe)
  const style = getComputedStyle(probe)
  const safeArea = ['paddingTop','paddingRight','paddingBottom','paddingLeft'].map(k => parseFloat(style[k]) || 0)
  probe.remove()
  return {dpr:window.devicePixelRatio || 1,orientation:innerWidth > innerHeight ? 'landscape' : 'portrait', safeArea}
}

function visualGeometry() {
  const visual = window.visualViewport
  return visual ? [visual.width,visual.height,visual.scale,visual.offsetLeft,visual.offsetTop] : undefined
}
function mobileStep(node) {
  return {anchor:makeAnchor(node),dpr:window.devicePixelRatio || 1,route:safeRoute(),visualViewport:visualGeometry()}
}

function installFocusGuard(enabled,isRecording) {
  const apple = /iP(?:hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  if (!enabled || !apple) return () => {}
  let saved = null
  function restore() {
    if (!saved) return
    const {node,created,content} = saved
    if (created) node.remove()
    else if (content === null) node.removeAttribute('content')
    else node.setAttribute('content',content)
    saved = null
  }
  function protect(event) {
    if (!isRecording()) return
    const field = event.target
    if (!field?.matches?.('input,textarea,select,[contenteditable=true]') || parseFloat(getComputedStyle(field).fontSize) >= 16) { restore(); return }
    if (saved) return
    let node = document.querySelector('meta[name=viewport]')
    const created = !node
    if (!node) {
      node = document.createElement('meta')
      node.name = 'viewport'
      document.head.append(node)
    }
    saved = {node,created,content:node.getAttribute('content')}
    const parts = (saved.content || 'width=device-width,initial-scale=1').split(',').filter(p => !/^\s*(maximum-scale|user-scalable)\s*=/i.test(p))
    node.content = parts.concat('maximum-scale=1').join(',')
  }
  window.addEventListener('touchstart',protect,{capture:true,passive:true})
  window.addEventListener('focusin',protect,true)
  window.addEventListener('focusout',restore,true)
  window.addEventListener('touchcancel',restore,true)
  window.addEventListener('touchend',() => { setTimeout(() => { if (!document.activeElement?.matches('input,textarea,select,[contenteditable=true]')) restore() },300) },true)
  return restore
}

function installRecorder(sink, options = {}) {
const mobile = options.mobile === true

const CONTROL = 'button,a[href],input,textarea,select,summary,[role="button"],[role="tab"],[role="link"],[role="checkbox"],[role="menuitem"],[role="option"],[contenteditable="true"],[data-recorder-label],[data-track-id]'
const FIELD = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])'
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
let observedPage = null
let routeTimer = null
let observer = null
let recording = false
let pending = null
// Nested scrollers can alternate events throughout one touch gesture.
const touchScrolls = new Map()
let timer = null
let pointer = null
let keyboard = null
let spacePress = null
let activeKey = null
let lastScrollInput = null
let scrollPositions = new WeakMap()
let viewportScale = 1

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

function flush(navigating = false, interrupted = false) {
  clearTimeout(timer)
  timer = null
  const item = pending
  pending = null
  for (const scroll of touchScrolls.values()) {
    if (Math.hypot(scroll.event.deltaX,scroll.event.deltaY) >= 2) finishItem(scroll,navigating,interrupted)
  }
  touchScrolls.clear()
  if (!item) return
  finishItem(item,navigating,interrupted)
}

function finishItem(item,navigating,interrupted) {
  if (activeKey?.item === item) activeKey = null
  if (lastScrollInput?.keyItem === item) lastScrollInput = null
  const after = readPageIdentity()
  if (!navigating && differentPage(item.event,after)) {
    Object.assign(item.event,arrival(after))
  }
  observedPage = after
  if (item.event.type === 'activate') item.event.result = outcome(item) || (navigating ? '离开当前页面' : '')
  if (mobile && item.trace) {
    item.trace.visualViewport = visualGeometry()
    if (item.event.type === 'drag') item.trace.after = gestureState(item.node)
  }
  sink.onEvent(item.event, !interrupted && !navigating, item.trace)
}

function schedule(delay) {
  clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    // Wait for release while the key is down, even when there are no repeat events.
    if (!activeKey || activeKey.item !== pending) flush()
  }, delay)
}

function begin(type, via, node, extra = {}) {
  sink.onActivity?.()
  flush(false, true)
  checkPage()
  pending = makeItem(type,via,node,extra)
}

function makeItem(type,via,node,extra) {
  return {
    node,
    trace: mobile ? mobileStep(node, options) : undefined,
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
  if (!canRecord(e) || !e.isPrimary || e.button !== 0) return
  keyboard = spacePress = null
  sink.onActivity?.()
  flush(false, true)
  pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, type: pointerKind(e.pointerType), node: controlOf(e), dragged: false }
  if (mobile) {
    pointer.started = e.timeStamp
    pointer.samples = [[e.clientX / innerWidth, e.clientY / innerHeight, 0]]
    pointer.before = gestureState(pointer.node)
    pointer.anchor = makeAnchor(pointer.node)
    rememberOffsets(e)
  }
  lastScrollInput = null
  if (pointer.type === 'mouse') {
    // A scrollbar press can scroll without any wheel event. Only its measured gutter counts.
    const bar = scrollbarAt(e)
    if (bar) { pointer.bar = bar; rememberScrollGesture('mouse',bar) }
  }
})

listen('pointermove', e => {
  if (!canRecord(e) || !pointer || pointer.id !== e.pointerId) return
  if (pointer.bar) { if (e.buttons & 1) rememberScrollGesture('mouse',pointer.bar); return }
  if (mobile) samplePointer(pointer,e)
  if (pointer.type === 'mouse') return
  if (Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) >= 8) rememberScrollGesture(pointer.type)
})

listen('pointerup', e => {
  if (!canRecord(e) || !pointer || pointer.id !== e.pointerId) return
  if (pointer.bar) { pointer = null; return }
  const dragThreshold = pointer.type === 'touch' ? 18 : 10
  if (Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) < dragThreshold) return
  pointer.dragged = true
  begin('drag', pointer.type, pointer.node, { x: pointer.x, y: pointer.y, endX: e.clientX, endY: e.clientY, result: '已拖动' })
  if (mobile) {
    samplePointer(pointer,e)
    pending.trace.anchor = pointer.anchor
    pending.trace.endAnchor = makeAnchor(document.elementFromPoint(e.clientX,e.clientY))
    pending.trace.dragTrace = pointer.samples
    pending.trace.before = pointer.before
  }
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
  if (!canRecord(e) || e.isComposing) return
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
  if (editable) return
  if ((e.metaKey || e.ctrlKey) && !e.altKey) {
    const kind = zoomKeys.get(e.key)
    if (kind) { noteZoom('keyboard',kind); return }
  }
  const label = keyLabel(e)
  if (!label) return
  begin('keydown', 'keyboard', null, { target:label, result:'键盘操作' })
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
  const heldMs = Date.now() - activeKey.startedAt
  if (heldMs >= 350) pending.event.result = '长按 '+(heldMs/1000).toFixed(1)+' 秒'
  activeKey = null
  schedule(140)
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
  if (e.detail === 0 && keyboard?.node === node && Date.now() - keyboard.at < 800) {
    keyboard = null
    return
  }
  if (pointer?.dragged && e.detail !== 0) { pointer = null; return }
  const via = e.detail === 0 ? 'keyboard' : pointerKind(e.pointerType || pointer?.type)
  const position = e.detail === 0 ? {} : { x: e.clientX, y: e.clientY }
  begin('activate', via, node, position)
  pointer = keyboard = null
  schedule(120)
})

listen('input', e => {
  if (!canRecord(e) || !(e.target instanceof Element) || !e.target.matches(FIELD)) return
  const field = e.target
  if (pending?.event.type !== 'input' || pending.node !== field) {
    // Input sources include virtual keyboards, paste, and autofill. Do not inspect the value.
    begin('input', 'unknown', field, { result: '字段已修改' })
  }
  if (mobile) pending.trace.inputMeta = inputState(field,options.allowSampleInputs === true)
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
  if (e.ctrlKey && e.deltaY) { lastScrollInput = null; noteZoom('mouse',e.deltaY < 0 ? '放大手势' : '缩小手势'); return }
  rememberScrollGesture('mouse')
})
listen('scroll', e => {
  if (!canRecord(e)) return
  const scroller = e.target === document ? document.scrollingElement : e.target
  if (!(scroller instanceof Element)) return
  const position = [scroller.scrollLeft, scroller.scrollTop]
  const previous = scrollPositions.get(scroller)
  scrollPositions.set(scroller, position)
  // Route changes and view mounts also scroll. Require a recent user gesture.
  if (!lastScrollInput || (lastScrollInput.scroller && lastScrollInput.scroller !== scroller) || Date.now() - lastScrollInput.at > 850) return
  if (mobile && pending?.event.type === 'scroll' && pending.node === scroller) lastScrollInput.at = Date.now()
  const dx = position[0] - (previous?.[0] || 0)
  const dy = position[1] - (previous?.[1] || 0)
  if (!dx && !dy) return
  const extra = {target:e.target === document ? '页面' : '滚动区域',deltaX:0,deltaY:0,
    result:lastScrollInput.scroller ? '滚动条位置已改变' : '滚动位置已改变'}
  if (mobile && lastScrollInput.via === 'touch') {
    lastScrollInput.at = Date.now()
    let item = touchScrolls.get(scroller)
    if (!item) {
      if (!touchScrolls.size) { flush(false,true); checkPage() }
      sink.onActivity?.()
      item = makeItem('scroll','touch',scroller,extra)
      item.trace.scroll = {from:previous || [0,0]}
      touchScrolls.set(scroller,item)
    }
    item.ended = false
    item.trace.scroll.to = position
    item.event.deltaX = position[0]-item.trace.scroll.from[0]
    item.event.deltaY = position[1]-item.trace.scroll.from[1]
    schedule(260)
    return
  }
  if (pending?.event.type !== 'scroll' || pending.node !== scroller) {
    if (pending && lastScrollInput.keyItem === pending) {
      activeKey = pending = null
      lastScrollInput.keyItem = null
    }
    begin('scroll', lastScrollInput.via, scroller, extra)
  }
  if (mobile) {
    pending.trace.scroll ??= {from:previous || [0,0]}
    pending.trace.scroll.to = position
  }
  pending.event.deltaX += dx
  pending.event.deltaY += dy
  schedule(160)
})
if (mobile) listen('scrollend', e => {
  if (!canRecord(e)) return
  const scroller = e.target === document ? document.scrollingElement : e.target
  const item = touchScrolls.get(scroller)
  if (!item) return
  item.ended = true
  if ([...touchScrolls.values()].every(s => s.ended)) flush()
})

function differentPage(before,after) {
  return before && (before.pageId || before.view) !== (after.pageId || after.view)
}
function arrival(after) {
  const fields = {nextView:after.view}
  if (after.pageId) Object.assign(fields,{nextPageId:after.pageId,nextPageSource:after.pageSource})
  return fields
}
function checkPage() {
  if (!recording || pending || touchScrolls.size) return
  const page = readPageIdentity()
  if (differentPage(observedPage,page)) {
    sink.onEvent({at:Date.now(),type:'navigate',via:'unknown',target:'页面导航',...observedPage,
      ...arrival(page),result:'进入'+page.view,...dimensions()},true, mobile ? mobileStep(null,options) : undefined)
  }
  observedPage = page
}
function schedulePageCheck() {
  if (!recording || routeTimer !== null) return
  routeTimer = setTimeout(() => { routeTimer = null; checkPage() },120)
}
listen('hashchange',schedulePageCheck)
listen('popstate',schedulePageCheck)
window.navigation?.addEventListener('currententrychange',schedulePageCheck)
listen('pagehide', () => {
  if (mobile) restoreViewport()
  if (!recording) return
  flush(true)
  sink.onDeparted?.({...readPageIdentity(),...dimensions()})
})
function setRecording(enabled) {
  if (enabled === recording) return
  if (!enabled) flush()
  if (!enabled && mobile) { finishInterruption(); restoreViewport() }
  recording = enabled === true
  viewportScale = window.visualViewport?.scale || 1
  clearTimeout(routeTimer)
  routeTimer = null
  observer?.disconnect()
  if (recording) {
    if (mobile && document.hidden) {
      hiddenAt = Date.now()
      sink.onVisibility?.({hidden:true,at:hiddenAt})
    }
    observedPage = readPageIdentity()
    sink.onArrived?.({...observedPage,...dimensions()})
    observer ||= new MutationObserver(schedulePageCheck)
    if (document.documentElement) observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,
      attributeFilter:['aria-current','data-recorder-view','hidden','aria-hidden']})
  }
  keyboard = pointer = spacePress = activeKey = lastScrollInput = null
  scrollPositions = new WeakMap()
  const root = document.scrollingElement
  if (root) scrollPositions.set(root, [root.scrollLeft, root.scrollTop])
}
let hiddenAt = null
function finishInterruption() {
  if (hiddenAt !== null) sink.onInterruption?.([hiddenAt, Date.now()])
  hiddenAt = null
}
const restoreViewport = mobile ? installFocusGuard(options.preventInputZoom !== false,() => recording) : () => {}
if (mobile) document.addEventListener('visibilitychange', () => {
  if (!recording) return
  if (document.hidden) {
    flush()
    if (hiddenAt === null) {
      hiddenAt = Date.now()
      sink.onVisibility?.({hidden:true,at:hiddenAt})
    }
    restoreViewport()
  } else {
    sink.onVisibility?.({hidden:false,at:Date.now()})
    finishInterruption()
  }
})
return {setRecording,flush:() => flush()}
}

const recorder = {readPageIdentity, installRecorder, makeAnchor, resolveAnchor, gestureState, inputState, deviceProfile, safeRoute, token}
if (typeof window === 'undefined') module.exports = recorder
else globalThis.StudioRecorder = recorder
})()
