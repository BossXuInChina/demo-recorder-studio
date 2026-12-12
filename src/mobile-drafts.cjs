'use strict'

const fs = require('node:fs')
const path = require('node:path')
const {DatabaseSync} = require('node:sqlite')
const {validateTrace} = require('./mobile-trace.cjs')
const {normalizeReport} = require('./report.cjs')
const {sessionDocuments} = require('../mobile-web/session-format.js')

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE')
  try { const result=work(); db.exec('COMMIT'); return result }
  catch (error) { db.exec('ROLLBACK'); throw error }
}

// One journal per participant. Never acknowledge a step before SQLite has
// committed it. Sequences start at 1 on the wire, and at 0 in the archive.
function openDraft(root,id,create) {
  const dir=path.join(root,id)
  if (create) fs.mkdirSync(dir,{mode:0o700})
  const db=new DatabaseSync(path.join(dir,'draft.sqlite'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  if (create) {
    db.exec('CREATE TABLE metadata (data TEXT); CREATE TABLE steps(seq INTEGER PRIMARY KEY,data TEXT); CREATE TABLE pauses(start INTEGER,end INTEGER,PRIMARY KEY(start,end))')
    db.prepare('INSERT INTO metadata VALUES(?)').run(JSON.stringify(create))
  }
  const meta=JSON.parse(db.prepare('SELECT data FROM metadata').get().data)
  const rows=()=>db.prepare('SELECT data FROM steps ORDER BY seq').all().map(r=>JSON.parse(r.data))
  const pauses=()=>db.prepare('SELECT start,end FROM pauses ORDER BY start,end').all().map(p=>[p.start,p.end])
  function stats() {
    const {count,max}=db.prepare('SELECT COUNT(*) AS count, MAX(seq) AS max FROM steps').get()
    let prefix = count
    if (count !== (max || 0)) {
      prefix = db.prepare('SELECT min(s.seq) AS n FROM steps s LEFT JOIN steps t ON t.seq=s.seq+1 WHERE t.seq IS NULL').get().n
      if (!db.prepare('SELECT 1 FROM steps WHERE seq=1').get()) prefix = 0
    }
    return {ackSeq:prefix,count}
  }
  function append(batch=[],interruptions=[]) {
    if (!Array.isArray(batch)||batch.length>30000||!Array.isArray(interruptions)||interruptions.length>30000) throw Error('步骤批次无效。')
    for (const {seq,event,step} of batch) {
      if (!Number.isSafeInteger(seq)||seq<1||seq>30000||!event) throw Error('步骤序号无效。')
      const normalized=normalizeReport({schemaVersion:4,startedAt:meta.startedAt,events:[event]}).events[0]
      const row={seq,event:normalized,step:step??null}
      validateTrace({version:1,sessionId:id,device:meta.device,steps:step?[{...step,index:0,type:event.type}]:[],
        allowSampleInputs:meta.allowSampleInputs,interruptions:[]},id,{events:[normalized],startedAt:new Date(meta.startedAt).toISOString()})
      const value=JSON.stringify(row)
      const existing=db.prepare('SELECT data FROM steps WHERE seq=?').get(seq)
      if (existing) {
        if (existing.data!==value) throw Error('同序号步骤内容冲突。')
      } else {
        if (normalized.demoKey!==meta.demoId) throw Error('步骤引用了错误的 Demo。')
        db.prepare('INSERT INTO steps VALUES(?,?)').run(seq,value)
      }
    }
    for (const pair of interruptions) {
      validateTrace({version:1,sessionId:id,device:meta.device,steps:[],interruptions:[pair]},id,{events:[],startedAt:new Date(meta.startedAt).toISOString()})
      db.prepare('INSERT OR IGNORE INTO pauses VALUES(?,?)').run(...pair)
    }
    return stats()
  }
  function save() { db.prepare('UPDATE metadata SET data=?').run(JSON.stringify(meta)) }
  function documents(endedAt) { return sessionDocuments(meta,rows(),pauses(),endedAt) }
  function recent() {
    const verbs={activate:'激活',input:'填写',drag:'拖动',scroll:'滚动',zoom:'缩放',navigate:'导航',switch:'切换',keydown:'按键'}
    return db.prepare('SELECT data FROM steps ORDER BY seq DESC LIMIT 3').all().reverse().map(row=>{
      const {event}=JSON.parse(row.data)
      return verbs[event.type]+' · '+event.target
    })
  }
  return {meta,rows,pauses,stats,recent,append,save,documents,atomic:work=>transaction(db,work),close:()=>db.close()}
}
module.exports={openDraft,transaction}
