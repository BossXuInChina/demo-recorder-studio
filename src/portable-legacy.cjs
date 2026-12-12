'use strict'

const {chooseLegacyEntry} = require('./legacy-replay.cjs')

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
module.exports = {makeLegacyPlan,restoreLegacyPlan}
