// Shared by the live receiver and the offline file exporter. A retry must
// retain the original end time, Demo references and zero-based trace indices.
;(function () {
  function sessionDocuments(meta, rows, interruptions, endedAt) {
    const report = {schemaVersion:4, demoId:meta.demos[0].entryId, sessionTitle:meta.title,
      startedAt:new Date(meta.startedAt).toISOString(), endedAt:new Date(endedAt).toISOString(),
      events:rows.map(row => row.event)}
    // Visibility changes can reach the host twice when a document navigates
    // while backgrounded. Both transports must export the same closed spans.
    const pauses=[]
    for (const [start,end] of [...interruptions].sort((a,b)=>a[0]-b[0])) {
      const last=pauses.at(-1)
      if (last && start<=last[1]) last[1]=Math.max(last[1],end)
      else pauses.push([start,end])
    }
    const trace = {version:1, sessionId:meta.sessionId, device:meta.device, allowSampleInputs:meta.allowSampleInputs,
      steps:rows.flatMap(({step,event},index) => step ? [{...step,index,type:event.type}] : []), interruptions:pauses}
    return {report,trace}
  }
  function switchBoundary(meta,change) {
    const from=meta.demos.find(d=>d.id===meta.demoId)
    const to=meta.catalog.find(d=>d.id===change.demoId)
    return {seq:change.lastSeq+1,event:{type:'switch',at:change.at,via:'manual',target:to.alias,
      view:to.alias,fromDemoKey:from.id,fromDemoName:from.alias,demoKey:to.id,demoName:to.alias},step:null}
  }
  if (typeof module !== 'undefined') module.exports = {sessionDocuments,switchBoundary}
  else Object.assign(globalThis,{sessionDocuments,switchBoundary})
})()
