// Pure format functions from the stable recorder. JavaScriptCore preserves ECMAScript
// property order, float spelling, Date parsing and UTF-16 behavior in portable hashes.
let reportCompatibilitySource = #"""
'use strict'

const TYPES = new Set(['activate', 'input', 'scroll', 'drag','zoom','navigate','switch','keydown'])
const SOURCES = new Set(['mouse', 'touch', 'pen', 'keyboard', 'manual', 'unknown'])
const geometryKeys = ['x', 'y', 'endX', 'endY', 'deltaX', 'deltaY', 'viewportW', 'viewportH']
const typeNames = { activate: '激活', input: '填写字段', scroll: '滚动', drag: '拖动', zoom:'缩放', navigate:'页面导航', switch:'切换 Demo', keydown:'键盘操作' }
const viaNames = { mouse: '鼠标', touch: '触屏', pen: '触控笔', keyboard: '键盘', manual:'手动切换', unknown: '未识别' }
const publicActions = new Set(['Invite', 'Members & Permissions', '订单', '展开物流状态', '收起物流状态', '返回', '下一步', '关闭', '搜索', '提交', '保存', 'Back', 'Next', 'Close', 'Submit', 'Save', 'Search'])

function timestamp(value) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN
  if (!Number.isFinite(ms) || !Number.isFinite(new Date(ms).getTime())) throw new Error('录制报告中的时间无效。')
  return ms
}

function semantic(value, fallback) {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (!text || text.length > 128 || /[\x00-\x1f\x7f@\\/<>]|(?:file|https?):|\d{7,}/iu.test(text)) return fallback
  return text
}

// These names are entered in the studio. Keep dates and A/B naming separate
// from the filtered text collected from a Demo's document.
function studioName(value) {
  if (typeof value !== 'string') return ''
  const name = value.trim()
  return name && name.length <= 250 && !/[\x00-\x1f\x7f]/.test(name) ? name : ''
}

const pageSources = new Set(['annotation','adapter','breadcrumb','heading','landmark','title','route'])
function copyPageFields(event,e) {
  for (const key of ['pageId','nextPageId']) {
    if (typeof e[key] === 'string' && /^page-[a-z0-9]{7}$/.test(e[key])) event[key] = e[key]
  }
  for (const key of ['pageSource','nextPageSource']) if (pageSources.has(e[key])) event[key] = e[key]
  if (e.pageOrigin === 'inferred') event.pageOrigin = 'inferred'
  for (const key of ['nextView','demoName','fromDemoName']) {
    const name = key === 'nextView' ? semantic(e[key],'') : studioName(e[key])
    if (name) event[key] = name
  }
  for (const key of ['demoKey','fromDemoKey']) {
    if (typeof e[key] === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(e[key])) event[key] = e[key]
  }
}

function copyClickBurst(event,{repeatCount,burstMs}) {
  if (event.type !== 'activate' || !Number.isInteger(repeatCount) || repeatCount < 2 || repeatCount > 99) return
  event.repeatCount = repeatCount
  if (Number.isInteger(burstMs) && burstMs >= 0 && burstMs <= 60000) event.burstMs = burstMs
}

function normalizePageHint(raw) {
  if (!raw || !Number.isInteger(raw.index) || raw.index < 0 || raw.index >= 30000) return null
  const view = semantic(raw.view,'')
  if (!view || view === '演示页面' || view === '历史页面') return null
  const hint = {index:raw.index,view,pageOrigin:'inferred'}
  copyPageFields(hint,{pageId:raw.pageId,pageSource:raw.pageSource,nextView:raw.nextView,nextPageId:raw.nextPageId,nextPageSource:raw.nextPageSource})
  return hint.pageId && hint.pageSource ? hint : null
}

function eventsWithHints({report,pageHints = []}) {
  if (!pageHints.length) return report.events
  const hints = new Map()
  for (const value of pageHints) {
    const hint = normalizePageHint(value)
    if (hint) hints.set(hint.index,hint)
  }
  return report.events.map((event,index) => {
    if (event.pageId || !['演示页面','历史页面'].includes(event.view) || !hints.has(index)) return event
    const {index:unused,...fields} = hints.get(index)
    return {...event,...fields}
  })
}

function oldTarget(e) {
  // Legacy labels were harvested from arbitrary DOM text and may include input
  // values. Prefer deliberately authored identifiers. Keep only known public
  // labels when neither identifier is available.
  const target = e.target || {}
  for (const id of [target.trackId, target.testId]) {
    if (typeof id === 'string' && /^[\p{L}][\p{L}_:-]{0,63}$/u.test(id)) return id
  }
  const label = [target.label, target.ariaLabel].find(x => publicActions.has(x))
  return label || (e.type === 'input' ? '输入字段' : '历史控件')
}

function normalizeEvent(e, version, start) {
  if (!e || typeof e !== 'object') throw new Error('录制报告中的步骤无效。')
  const legacy = version < 4
  const type = legacy && (!e.type || e.type === 'tap') ? 'activate' : e.type
  if (!TYPES.has(type)) throw new Error('录制报告包含无法识别的操作类型。')
  const at = legacy ? timestamp(start + (Number.isFinite(e.ts) ? e.ts : 0)) : timestamp(e.at)
  const source = legacy ? (['input', 'scroll'].includes(type) ? 'unknown' : e.pointerType) : e.via
  const event = {
    at, type, via: SOURCES.has(source) ? source : 'unknown',
    target: legacy ? oldTarget(e) : semantic(e.target, '控件'),
    view: semantic(legacy ? e.page?.view : e.view, legacy ? '历史页面' : '演示页面'),
    result: legacy ? '' : semantic(e.result, ''),
  }
  if (!legacy) {
    copyPageFields(event,e)
    copyClickBurst(event,e)
  }
  for (const key of geometryKeys) if (Number.isFinite(e[key])) event[key] = e[key]
  if (type === 'zoom') for (const key of ['zoomFrom','zoomTo']) {
    if (Number.isFinite(e[key]) && e[key] > 0 && e[key] <= 100) event[key] = e[key]
  }
  if (legacy && e.drag) {
    if (event.x == null && Number.isFinite(e.drag.startX)) event.x = e.drag.startX
    if (event.y == null && Number.isFinite(e.drag.startY)) event.y = e.drag.startY
    for (const key of ['endX', 'endY']) if (Number.isFinite(e.drag[key])) event[key] = e.drag[key]
  }
  if (legacy && Number.isFinite(e.scroll?.endScroll) && Number.isFinite(e.scroll?.startScroll)) {
    event[e.scroll.axis === 'horizontal' ? 'deltaX' : 'deltaY'] = e.scroll.endScroll - e.scroll.startScroll
  }
  return event
}

function normalizeReport(value) {
  if (!value || ![1, 2, 3, 4].includes(value.schemaVersion) || !Array.isArray(value.events)) {
    throw new Error('请选择受支持的 v1 至 v4 JSON 录制报告。')
  }
  if (value.events.length > 30000) throw new Error('单份录制报告最多支持 30,000 个步骤。')
  const legacy = value.schemaVersion < 4
  const start = timestamp(legacy ? value.meta?.startTime : value.startedAt)
  const rawEnd = legacy ? value.meta?.endTime : value.endedAt
  const end = rawEnd == null ? null : timestamp(rawEnd)
  const rawId = legacy ? value.meta?.demoId : value.demoId
  const demoId = semantic(rawId, '本地 Demo')
  return {
    schemaVersion: 4, demoId, ...(!legacy && studioName(value.sessionTitle) ? {sessionTitle:studioName(value.sessionTitle)} : {}), startedAt: new Date(start).toISOString(),
    endedAt: end == null ? null : new Date(end).toISOString(),
    events: value.events.map(e => normalizeEvent(e, value.schemaVersion, start)),
  }
}

function cell(s) {
  // Escape user-authored Markdown and HTML in the portable report.
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\|`*_\[\]~#!]/g, c => '\\' + c).replace(/[\r\n]+/g, ' ')
}

function toMarkdown(value,notes,archive = false) {
  const report = normalizeReport(value)
  const start = Date.parse(report.startedAt)
  const lines = [
    archive && report.sessionTitle ? '# '+cell(report.sessionTitle)+' · 行为报告' : '# Demo 用户行为报告', '',
    ...(!archive && report.sessionTitle ? ['访谈：' + cell(report.sessionTitle)] : []), '场景：' + cell(report.demoId), '开始：' + report.startedAt,
    '结束：' + (report.endedAt || '未记录'), '操作数：' + report.events.length, '',
    '| 步骤 | 相对时间 | 页面 | 操作 | 输入方式 | 控件 | 结果 |',
    '| ---: | ---: | --- | --- | --- | --- | --- |',
  ]
  report.events.forEach((e, index) => {
    const place = [e.demoName,e.nextView ? e.view+' → '+e.nextView : e.view].filter(Boolean).join(' · ')
    const page = e.type === 'switch' ? [e.fromDemoName || '上一 Demo',e.demoName || '下一 Demo'].join(' → ') :
      place + (e.pageOrigin === 'inferred' ? '（重演推断）' : '')
    let action = typeNames[e.type], result = e.result
    if (e.repeatCount) {
      action = '连续点击 '+e.repeatCount+' 次'
      if (e.burstMs !== undefined) action += '（'+(e.burstMs/1000).toFixed(2)+' 秒）'
      result = result.replace(/^连续点击 \d+ 次(?: · |$)/,'')
    }
    const row = [index + 1, ((e.at - start) / 1000).toFixed(1) + ' s', page, action, viaNames[e.via], e.target, result || '—']
    if (notes?.[index]) row[6] += ' · '+notes[index]
    lines.push('| ' + row.map(cell).join(' | ') + ' |')
  })
  return lines.join('\n') + '\n'
}

'use strict';

// Explicitly allowlisted legacy demo hooks. Keep this list in sync across hosts.
const scenes = new Map([
  ['sample-members', ['__SAMPLE_MEMBERS_REPLAY__', '成员权限管理']],
]);

function chooseLegacyEntry(raw, entries) {
  const id = raw?.meta?.demoId;
  if (![1,2,3].includes(raw?.schemaVersion) || !scenes.has(id)) return null;
  const [, name] = scenes.get(id);
  const titles = name ? [name, '移动端-' + name, 'Demo · ' + name] : [];
  const matches = entries.filter(entry => {
    if (/web|桌面/i.test(entry.surface || '')) return false;
    return entry.id === id || (name && entry.id === name) || titles.includes(entry.title);
  });
  return matches.length === 1 ? matches[0] : null;
}


// Keep only references into the already-sanitized shareable report. The
// historical source contained typed values, DOM text and arbitrary app state.
const controls = new Set(['trackId','testId','ariaLabel'])
const pageCode = /^[a-z][a-z0-9:_.-]{0,100}$/i
function dimension(value) {
  return Number.isInteger(value) && value > 0 && value <= 4096 ? value : null
}
function supported(report) {
  const id = report.demoId
  return !!chooseLegacyEntry({schemaVersion:3,meta:{demoId:id}},[{id}])
}

function makeLegacyPlan(raw,report) {
  if (!raw || raw.events?.length !== report.events.length || !supported(report)) return null
  const seen = new Map(report.events.map((e,i) => [e.view,i]))
  const steps = raw.events.map((step,i) => {
    const e = report.events[i], page = step?.page
    if (!page || !pageCode.test(e.view) || page.view !== e.view || (page.demoId && page.demoId !== report.demoId) ||
        (page.subState && Object.keys(page.subState).length)) return null
    const control = [...controls].find(key => step.target?.[key] === e.target)
    if (!control || ['历史控件','输入字段'].includes(e.target)) return null
    const history = page.historySnapshot || []
    if (!Array.isArray(history) || history.length > 128 || history.some(view => !pageCode.test(view) || !seen.has(view))) return null
    const item = {control,history:history.map(view => seen.get(view))}
    if (e.type === 'scroll') {
      if (!['horizontal','vertical'].includes(step.scroll?.axis) || !Number.isFinite(step.scroll.endScroll)) return null
      item.axis = step.scroll.axis
      item.end = step.scroll.endScroll
    }
    return item
  })
  return {width:dimension(raw.meta?.deviceInfo?.viewportW),height:dimension(raw.meta?.deviceInfo?.viewportH),steps}
}

function restoreLegacyPlan(plan,report) {
  if (!plan || !supported(report) || !Array.isArray(plan.steps) || plan.steps.length !== report.events.length) throw new Error('历史回放索引与报告不匹配。')
  const meta = {demoId:report.demoId,deviceInfo:{}}
  if (dimension(plan.width)) meta.deviceInfo.viewportW = plan.width
  if (dimension(plan.height)) meta.deviceInfo.viewportH = plan.height
  const events = report.events.map((e,i) => {
    const step = plan.steps[i]
    if (!step || !controls.has(step.control) || !pageCode.test(e.view) || ['输入字段','历史控件'].includes(e.target) ||
        !Array.isArray(step.history) || step.history.length > 128 ||
        step.history.some(n => !Number.isInteger(n) || !pageCode.test(report.events[n]?.view || ''))) return {}
    const page = {view:e.view,historySnapshot:step.history.map(n => report.events[n].view)}
    const event = {type:e.type === 'activate' ? 'tap' : e.type,page,target:{[step.control]:e.target}}
    for (const k of ['x','y','viewportW','viewportH']) if (Number.isFinite(e[k])) event[k] = e[k]
    if (event.type === 'scroll') {
      if (!['horizontal','vertical'].includes(step.axis) || !Number.isFinite(step.end)) return {}
      event.scroll = {axis:step.axis,endScroll:step.end}
    }
    return event
  })
  return {schemaVersion:3,meta,events}
}

function safePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\\:\x00-\x1f\x7f]/.test(value)) {
    throw new Error('原型包包含无效的文件路径。');
  }
  const parts = value.split('/');
  if (parts.length > 128 || parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error('原型包包含无效路径或试图越过目录边界。');
  }
  return value.normalize('NFC');
}


const fingerprint=/^[a-f0-9]{64}$/; const limits={count:12000,file:134217728,total:1073741824};
function validateManifest(value, expectedId) {
  if (!value || value.format !== 1 || !Array.isArray(value.files) || !value.files.length || value.files.length > limits.count ||
      !Array.isArray(value.entries) || !value.entries.length || value.entries.length > value.files.length) throw new Error('原型快照清单无效。')
  const names = new Set()
  let size = 0
  const files = value.files.map(item => {
    const name = safePath(item.path)
    if (name !== item.path || names.has(name) || !Number.isSafeInteger(item.size) || item.size < 0 || item.size > limits.file ||
        !fingerprint.test(item.hash) || (size += item.size) > limits.total) throw new Error('原型快照资源清单无效。')
    names.add(name)
    return {path:name, size:item.size, hash:item.hash}
  })
  const ids = new Set()
  const entries = value.entries.map(item => {
    if (!names.has(item.path) || !/\.html?$/i.test(item.path) || typeof item.id !== 'string' || !item.id || item.id.length > 4096 ||
        ids.has(item.id) || typeof item.title !== 'string' || item.title.length > 4096) throw new Error('原型快照入口无效。')
    ids.add(item.id)
    const entry = {id:item.id, title:item.title, path:item.path}
    if (typeof item.surface === 'string' && item.surface.length <= 100) entry.surface = item.surface
    return entry
  })
  const manifest = {format:1, entries, files}
  return manifest;
}

function studioTransform(op, encoded) {
  const v=JSON.parse(encoded);
  switch(op){
    case 'normalized': return JSON.stringify(normalizeReport(v));
    case 'immutableSource': { const {sessionTitle, ...source} = normalizeReport(v); return JSON.stringify(source); }
    case 'json': return JSON.stringify(normalizeReport(v), null, 2)+'\n';
    case 'markdown': return toMarkdown(v);
    case 'markdownFrames': return toMarkdown(v.report,v.notes,v.archive);
    case 'hints': return JSON.stringify(eventsWithHints(v));
    case 'validHints': return JSON.stringify(v.map(normalizePageHint).filter(Boolean));
    case 'legacyPlan': return JSON.stringify(makeLegacyPlan(v.raw,v.report));
    case 'restoreLegacy': return JSON.stringify(restoreLegacyPlan(v.plan,v.report));
    case 'legacyFingerprint': return JSON.stringify(v, (_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
    case 'manifest': return JSON.stringify(validateManifest(v));
    default: throw Error('Unknown compatibility operation');
  }
}
"""#
