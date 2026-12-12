'use strict'

const {createHash} = require('node:crypto')
const {safeRoute} = require('../shared/recorder-core.js')
const maxTraceBytes = 32 * 1024 * 1024
const traceName = 'mobile-trace.json'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const textKinds = ['text','textarea','email','search','url','tel','number','contenteditable']
const finite = (n,min,max) => Number.isFinite(n) && n >= min && n <= max
const integer = (n,min,max) => Number.isSafeInteger(n) && n >= min && n <= max
const vector = (v,size,min,max) => Array.isArray(v) && v.length === size && v.every(x => finite(x,min,max))
function check(value) {
  if (!value) throw new Error('移动录制轨迹与场次、步骤或字段约定不符。')
}
function keys(value,allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k)))
}
function checkAnchor(a) {
  if (a == null) return
  keys(a,['by','tag','role','key'])
  check(typeof a.tag === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(a.tag) &&
    typeof a.role === 'string' && /^[a-z-]{0,32}$/.test(a.role))
  if (a.by === 'root') return check(a.key === undefined)
  check(typeof a.key === 'string')
  if (a.by === 'path') {
    check(a.key.length <= 2550 && a.key.startsWith('html:nth-of-type(1)') && a.key.split('>').length <= 32 &&
      a.key.split('>').every(part => /^[a-z][a-z0-9-]{0,63}:nth-of-type\([1-9][0-9]{0,5}\)$/.test(part)))
  } else check(['id','data-testid','data-track-id','data-recorder-label'].includes(a.by) && /^[a-z0-9]{1,7}$/.test(a.key))
}
function checkInput(meta, allowSamples) {
  if (meta.kind === 'select') {
    keys(meta,['kind','indices'])
    check(Array.isArray(meta.indices) && meta.indices.length <= 4096 && meta.indices.every((n,i) =>
      integer(n,0,65535) && (!i || n > meta.indices[i-1])))
  } else if (meta.kind === 'checkbox' || meta.kind === 'radio') {
    keys(meta,['kind','checked']); check(typeof meta.checked === 'boolean')
  } else if (meta.kind === 'range') {
    keys(meta,['kind','value']); check(Number.isFinite(meta.value))
  } else if (meta.kind === 'private') keys(meta,['kind'])
  else {
    keys(meta,['kind','length','sample'])
    check(textKinds.includes(meta.kind) && integer(meta.length,0,65536))
    if ('sample' in meta) check(allowSamples && typeof meta.sample === 'string' && meta.sample.length <= 4096 && meta.sample.length === meta.length)
  }
}

function validateTrace(trace,id,report) {
  keys(trace,['version','sessionId','device','steps','interruptions','allowSampleInputs'])
  check(trace.version === 1 && trace.sessionId === id && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
  check(trace.allowSampleInputs === undefined || typeof trace.allowSampleInputs === 'boolean')
  keys(trace.device,['dpr','orientation','safeArea'])
  check(finite(trace.device.dpr,0.25,8) && ['portrait','landscape'].includes(trace.device.orientation) &&
    vector(trace.device.safeArea,4,0,1024))
  check(Array.isArray(trace.steps) && trace.steps.length <= report.events.length)
  let previous = -1
  for (const step of trace.steps) {
    keys(step,['index','type','anchor','endAnchor','dpr','route','visualViewport','inputMeta','scroll','dragTrace','before','after'])
    check(integer(step.index,previous+1,report.events.length-1) && step.type === report.events[step.index].type)
    previous = step.index
    checkAnchor(step.anchor)
    if (step.dpr !== undefined) check(finite(step.dpr,0.25,8))
    if (step.route != null) check(typeof step.route === 'string' && step.route.length <= 250 && safeRoute(step.route))
    if (step.visualViewport !== undefined) check(vector(step.visualViewport,5,-65536,65536) &&
      step.visualViewport[0] > 0 && step.visualViewport[1] > 0 && finite(step.visualViewport[2],0.05,100))
    if (step.inputMeta !== undefined) {
      check(step.type === 'input' && step.inputMeta)
      checkInput(step.inputMeta,trace.allowSampleInputs === true)
    }
    if (step.scroll !== undefined) {
      keys(step.scroll,['from','to'])
      check(step.type === 'scroll' && vector(step.scroll.from,2,-1e8,1e8) && vector(step.scroll.to,2,-1e8,1e8))
    }
    if (step.endAnchor !== undefined || step.dragTrace !== undefined || step.before !== undefined || step.after !== undefined) {
      check(step.type === 'drag')
      checkAnchor(step.endAnchor)
      check([step.before,step.after].every(v => v == null || (typeof v === 'string' && /^[a-z0-9]{1,7}$/.test(v))))
      const points = step.dragTrace
      check(Array.isArray(points) && points.length >= 2 && points.length <= 16 && points.every((p,i) =>
        Array.isArray(p) && p.length === 3 && finite(p[0],0,1) && finite(p[1],0,1) &&
        integer(p[2],i ? points[i-1][2] : 0,60000) && (i || p[2] === 0)))
    }
  }
  check(Array.isArray(trace.interruptions) && trace.interruptions.length <= 30000)
  const start = Date.parse(report.startedAt), end = report.endedAt ? Date.parse(report.endedAt) : 8.64e15
  let last = start
  for (const interval of trace.interruptions) {
    check(Array.isArray(interval) && interval.length === 2 && integer(interval[0],last,end) && integer(interval[1],interval[0],end))
    last = interval[1]
  }
  return trace
}

function publicTrace(trace) {
  const {allowSampleInputs, ...shared} = trace
  return {...shared,steps:trace.steps.map(step => {
    if (!step.inputMeta || !Object.hasOwn(step.inputMeta,'sample')) return step
    const {sample,...inputMeta} = step.inputMeta
    return {...step,inputMeta}
  })}
}
function sampleStart(trace) {
  return trace?.steps.find(step => step.inputMeta && Object.hasOwn(step.inputMeta,'sample'))?.index ?? Infinity
}

module.exports = {validateTrace,publicTrace,sampleStart,maxTraceBytes,traceName,sha256}
