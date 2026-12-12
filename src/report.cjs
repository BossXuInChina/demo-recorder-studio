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

function eventsWithHints({report,pageHints = [],mobileTrace}) {
  const intervals = mobileTrace?.interruptions || []
  if (!pageHints.length && !intervals.length) return report.events
  // Cumulative background time at an absolute timestamp, including partial overlaps.
  let total = 0
  const prefix = intervals.map(([start,end]) => { const before = total; total += end-start; return before })
  function backgroundAt(time) {
    let lo = 0, hi = intervals.length
    while (lo < hi) {
      const mid = (lo+hi) >>> 1
      if (intervals[mid][0] <= time) lo = mid+1
      else hi = mid
    }
    if (!lo) return 0
    const [start,end] = intervals[lo-1]
    return prefix[lo-1]+Math.min(time,end)-start
  }
  const hints = new Map()
  for (const value of pageHints) {
    const hint = normalizePageHint(value)
    if (hint) hints.set(hint.index,hint)
  }
  return report.events.map((event,index) => {
    if (intervals.length && index) {
      const backgroundMs = backgroundAt(event.at)-backgroundAt(report.events[index-1].at)
      if (backgroundMs > 0) event = {...event,backgroundMs}
    }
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

const {markdownFrameNote} = require('./frame-diagnostics.cjs')

function toMarkdown(value,media,archive = false) {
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
    const missing = media && markdownFrameNote(media,index)
    if (missing) row[6] += ' · '+missing
    lines.push('| ' + row.map(cell).join(' | ') + ' |')
  })
  return lines.join('\n') + '\n'
}

module.exports = { normalizeReport, normalizePageHint, eventsWithHints, toMarkdown, copyClickBurst }
