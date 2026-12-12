// The same UMD asset is loaded as CommonJS on the desktop and as an ES-module
// side effect by Ark. Keep the format implementation in the synced rawfile.
import * as library from '../../resources/rawfile/studio/session-format.js'
function exportsOf(ns) {
  if (ns.sessionDocuments) return ns
  if (ns.default?.sessionDocuments) return ns.default
  return globalThis
}
const format = exportsOf(library)

function metadata(s) {
  return {sessionId:s.id, title:s.title, startedAt:s.startedAt, device:JSON.parse(s.device),
    allowSampleInputs:s.allowSampleInputs, demos:[{entryId:s.demos[0].selectedEntryId}]}
}
export function documentHeader(s, trace) {
  const {report,trace:mobile} = format.sessionDocuments(metadata(s),[],[],s.endedAt)
  const doc = trace ? mobile : report
  const list = trace ? 'steps' : 'events'
  delete doc[list]
  if (trace) delete doc.interruptions
  return JSON.stringify(doc).slice(0,-1)+',"' + list + '":['
}
export function documentRows(s, rows, trace) {
  const input = rows.map(r => ({event:JSON.parse(r.event),step:JSON.parse(r.step)}))
  const docs = format.sessionDocuments(metadata(s),input,[],s.endedAt)
  const items = trace ? docs.trace.steps : docs.report.events
  if (trace) for (const step of items) step.index += rows[0].seq-1
  return items.map(item => JSON.stringify(item)).join(',')
}
export function boundary(s, next, at) {
  const ref = d => ({id:d.id,alias:d.title})
  const meta = {demoId:s.demoId,demos:s.demos.map(ref),catalog:[ref(next)]}
  return JSON.stringify(format.switchBoundary(meta,{demoId:next.id,lastSeq:s.seq,at}).event)
}
