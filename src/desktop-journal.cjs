'use strict'

const fs = require('node:fs/promises')
const {normalizeReport} = require('./report.cjs')
const {checkedDiagnostics} = require('./frame-diagnostics.cjs')
const {collectDesktopStep,maxDesktopTraceBytes} = require('./desktop-trace.cjs')

const journalName = 'desktop-journal.jsonl'
const maxJournalBytes = 64 * 1024 * 1024
const cleanEvent = (startedAt,event) => normalizeReport({schemaVersion:4,startedAt,events:[event]}).events[0]

// One exclusive writer per interview. A newline commits a row. Capture and
// trace rows can arrive later and never advance the event sequence.
async function createJournal(file,id,{startedAt,demoId},onError) {
  const header = {version:1,id,pid:process.pid,demoId:normalizeReport({schemaVersion:4,startedAt,demoId,events:[]}).demoId}
  const handle = await fs.open(file,'wx',0o600)
  const first = JSON.stringify(header)+'\n'
  try { await handle.writeFile(first) }
  catch (error) { await handle.close(); throw error }
  let bytes = Buffer.byteLength(first), traceBytes = 0, closed = false, failed = false
  let tail = Promise.resolve()
  function fail() {
    if (failed) return
    failed = true
    onError?.()
  }
  function queue(row) {
    if (closed || failed) return
    const line = JSON.stringify(row)+'\n'
    const size = Buffer.byteLength(line)
    if (row.trace && (traceBytes += size) > maxDesktopTraceBytes) return
    bytes += size
    if (bytes > maxJournalBytes) { fail(); return }
    // Serialize writes without blocking the capture thread. Never append
    // after a short or failed write, which could join two unrelated rows.
    tail = tail.then(() => handle.writeFile(line))
    tail.catch(fail)
  }
  return {
    append(index,event,evidence) {
      try {
        const clean = cleanEvent(startedAt,event)
        queue({index,event:clean})
        if (evidence) {
          const trace = collectDesktopStep(index,clean,evidence.versionId,evidence)
          if (trace) queue({index,trace})
        }
      } catch { fail() }
    },
    capture(index,status) {
      try { queue(checkedDiagnostics([{index,capture:{status}}],30000)[0]) }
      catch { /* Bad optional diagnostics must not block the primary record. */ }
    },
    async close() {
      if (closed) return
      closed = true
      await tail.catch(fail)
      await handle.close().catch(fail)
    }
  }
}

function ownerGone(pid) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 2147483647) return false
  try { process.kill(pid,0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

function journalDraft(bytes,id,{startedAt,title}) {
  // Parse one committed row at a time. Avoid splitting a large journal into
  // unbounded arrays, especially while the other client is still recording.
  let cursor = 0
  function nextRow() {
    const end = bytes.indexOf(10,cursor)
    if (end < 0 || end-cursor > 256*1024) return null
    const row = JSON.parse(bytes.toString('utf8',cursor,end))
    cursor = end+1
    return row
  }
  const head = nextRow()
  if (head?.version !== 1 || head.id !== id || typeof head.demoId !== 'string' || !ownerGone(head.pid)) return null
  const events = [], traces = new Map(), captures = new Map()
  while (cursor < bytes.length) {
    let row
    try { row = nextRow() } catch { break }
    if (!row) break
    const index = row?.index
    if (!row.event && (row.capture || row.trace)) {
      if (!Number.isInteger(index) || index < 0 || index >= events.length) continue
      if (row.capture) {
        try { captures.set(index,checkedDiagnostics([{index,capture:row.capture}],events.length)[0]) }
        catch { /* Optional diagnostics only. */ }
      }
      if (row.trace?.index === index) traces.set(index,row.trace)
      continue
    }
    if (!Number.isInteger(index) || index < 0 || index >= 30000) break
    let event
    try { event = cleanEvent(startedAt,row.event) } catch { break }
    if (index === events.length) { events.push(event); continue }
    const previous = events[index]
    if (index !== events.length-1 || previous.type !== 'switch' || event.type !== 'switch' ||
        previous.at !== event.at || previous.demoKey !== event.demoKey) break
    for (const key of ['view','pageId','pageSource','viewportW','viewportH']) if (key in event) previous[key] = event[key]
  }
  const report = normalizeReport({schemaVersion:4,demoId:head.demoId,sessionTitle:title,startedAt,endedAt:null,events})
  return {report,frameDiagnostics:[...captures.values()],desktopSteps:[...traces.values()].sort((a,b) => a.index-b.index)}
}

module.exports = {journalName,maxJournalBytes,createJournal,journalDraft}
