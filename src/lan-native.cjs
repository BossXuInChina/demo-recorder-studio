'use strict'

const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {randomUUID,createHash} = require('node:crypto')
const {pipeline} = require('node:stream/promises')
const {safePath,limits} = require('../shared/demo-discovery.js')
const {rawDemoPath,zipName} = require('./raw-blobs.cjs')
const {normalizeReport} = require('./report.cjs')
const {sha256,validateTrace,maxTraceBytes} = require('./mobile-trace.cjs')
const {openDraft} = require('./mobile-drafts.cjs')
const mime = require('./demo-mime.cjs')
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const hashId = /^[a-f0-9]{64}$/
const ttl = 30 * 60 * 1000
function check(condition,message,status=400) {
  if (!condition) throw Object.assign(Error(message),{status})
}
function rawRefs(input) {
  check(Array.isArray(input) && input.length<=100,'原包清单无效。')
  const ids = new Set()
  return input.map(raw => {
    check(rawDemoPath(raw) && uuid.test(raw.id) && !ids.has(raw.id) && typeof raw.selectedEntryId==='string' &&
      raw.selectedEntryId.length>0 && raw.selectedEntryId.length<=4096 && safePath(raw.entryPath)===raw.entryPath,'原包引用无效。')
    const {id,originalFileName,rawFileSha256,selectedEntryId,entryPath,size} = raw
    check(Number.isSafeInteger(size) && size>0 && size<=(zipName.test(originalFileName)?limits.zip:limits.file),'原包长度无效。')
    ids.add(id)
    return {id,originalFileName,rawFileSha256,selectedEntryId,entryPath,size}
  })
}
// The journal normalizes events before storing them. Bind the phone's exact export
// bytes to that independently assembled report so file and live receipts agree.
function finishReceipt({report,trace},data) {
  if (typeof data.sourceReport!=='string') return
  const raw=JSON.parse(data.sourceReport)
  check(sha256(data.sourceReport)===data.digest && sha256(JSON.stringify(trace))===data.traceDigest &&
    JSON.stringify(normalizeReport(raw))===JSON.stringify(normalizeReport(report)),'本机导出与 Mac 草稿不一致。',409)
  return {digest:data.digest,traceDigest:data.traceDigest}
}
function createNative({db,workspaces,archive,drafts,getContext,onCommitted,changed,readJson,reply,pairDevice}) {
  db.prepare("INSERT OR IGNORE INTO settings(k,v) VALUES('macId',?)").run(randomUUID())
  const macId = db.prepare("SELECT v FROM settings WHERE k='macId'").get().v
  const batches = new Map()
  db.exec(`CREATE TABLE IF NOT EXISTS native_commands(id TEXT PRIMARY KEY, owner INTEGER, type TEXT, session TEXT, until INTEGER, ack TEXT);
    CREATE INDEX IF NOT EXISTS native_commands_owner ON native_commands(owner);`)
  const forgetExpired=db.prepare('DELETE FROM native_commands WHERE until<=?')
  const latest=db.prepare("SELECT id,type,ack FROM native_commands WHERE owner=? AND until>? AND type<>'roomUpdated' ORDER BY rowid DESC LIMIT 1")
  async function pair(req,ip,controlOrigin) {
    const data=await readJson(req,4096)
    check(req.socket.localAddress?.replace(/^::ffff:/,'')===ip && !req.headers.origin &&
      (data.platform===undefined || data.platform==='HarmonyOS'),'配对请求无效。',403)
    const {n,secret}=pairDevice(ip,data.token,data.existingSecret,'HarmonyOS')
    return {paired:true,deviceCode:'M'+n,secret,macId,controlOrigin,capabilities:{offlineBatch:true,rawSnapshots:true,commandAck:true}}
  }
  function prune(map) {
    for (const [key,item] of map) if (item.until<=Date.now()) map.delete(key)
  }
  function track(n,message) {
    const now=Date.now(), id=randomUUID()
    forgetExpired.run(now)
    db.prepare('INSERT INTO native_commands VALUES(?,?,?,?,?,NULL)').run(id,n,message.type,message.sessionId||null,now+ttl)
    return {...message,commandId:id}
  }
  function lastCommand(n) {
    const last=latest.get(n,Date.now())
    if (!last) return
    const ack=last.ack && JSON.parse(last.ack)
    return {commandId:last.id,type:last.type,state:ack?(ack.ok?'completed':'failed'):'sent',...ack}
  }
  function allowed(d,versionId) {
    if (getContext().demos.some(x=>x.versionId===versionId)) return true
    if (!d.active) return false
    const wal=openDraft(drafts,d.active)
    try { return [...wal.meta.catalog,...wal.meta.demos].some(x=>x.versionId===versionId) }
    finally { wal.close() }
  }
  async function snapshot(req,res,d,id,member) {
    check(allowed(d,id),'该快照不在本机获准目录中。',403)
    const pack=await workspaces.openPack(id)
    try {
      if (member==='manifest') {
        const files=pack.files.map(({path,size,hash})=>({path,size,sha256:hash}))
        return reply(res,{versionId:id,entries:pack.entries,totalSize:files.reduce((s,f)=>s+f.size,0),files})
      }
      check(!/%2f|%5c/i.test(member),'无效的路径分段。')
      const name=safePath(decodeURIComponent(member.slice(6)))
      const file=pack.files.find(f=>f.path===name)
      check(file,'快照中没有该资源。',404)
      const size=file.size, headers={'Content-Type':mime[path.extname(name).slice(1).toLowerCase()]||'application/octet-stream',
        'X-Content-SHA256':file.hash,'Accept-Ranges':'bytes'}
      let start=0,end=size-1
      const range=req.headers.range
      if (range!==undefined) {
        const m=/^bytes=(\d*)-(\d*)$/.exec(range)
        if (m) {
          start=m[1]?Number(m[1]):Math.max(0,size-Number(m[2]))
          end=m[1]&&m[2]?Math.min(size-1,Number(m[2])):size-1
        }
        if (!m || !(m[1]||m[2]) || !Number.isSafeInteger(start) || start>end || start>=size) {
          res.writeHead(416,{...headers,'Content-Range':'bytes */'+size,'Content-Length':0})
          return res.end()
        }
        headers['Content-Range']='bytes '+start+'-'+end+'/'+size
      }
      const fd=await pack.openFile(name)
      try {
        const stat=await fd.stat()
        check(stat.isFile() && stat.size===size,'快照文件长度不符。',409)
        res.writeHead(range?206:200,{...headers,'Content-Length':end-start+1})
        if (!size || req.method==='HEAD') res.end()
        else await pipeline(fd.createReadStream({start,end}),res)
      } finally { await fd.close() }
    } finally { await pack.dispose() }
  }
  async function existing(s) {
    const saved=await archive.sourceReceipt(s.id)
    if (!saved) return {id:s.id,status:'pending'}
    const conflict={id:s.id,status:'conflict',error:'同一编号已有不同的录制内容。'}
    const digestMatches=saved.digest===s.digest || saved.reportDigests?.includes(s.digest)
    if (saved.count!==s.count || (!saved.legacy && !digestMatches) || saved.traceDigest!==s.traceDigest) return conflict
    const refs=workspaces.sessionInfo(s.id).demos
    if (refs.length!==s.rawDemos.length+(s.demos?.length||0)) return conflict
    for (const raw of s.rawDemos) {
      const ref=refs.find(d=>d.id===raw.id)
      if (!ref || ref.versionId!==workspaces.rawVersion(raw.rawFileSha256,raw.originalFileName) || ref.entryId!==raw.selectedEntryId) return conflict
      const pack=await workspaces.openPack(ref.versionId)
      try { if (!pack.entries.some(e=>e.id===ref.entryId && e.path===raw.entryPath)) return conflict }
      finally { await pack.dispose() }
    }
    if ((s.demos||[]).some(ref=>!refs.some(d=>d.id===ref.id && d.versionId===ref.versionId && d.entryId===ref.entryId))) return conflict
    // Pre-extension archives retained normalized JSON only. Compare the actual
    // submitted report before issuing a receipt for a different byte encoding.
    if (saved.legacy && !digestMatches) return {id:s.id,status:'pending'}
    return {id:s.id,status:'committed',receipt:{committed:true,id:s.id,title:saved.title,count:s.count,digest:s.digest,traceDigest:s.traceDigest}}
  }
  async function prepare(n,data) {
    check(Array.isArray(data.sessions) && data.sessions.length && data.sessions.length<=100,'每批最多 100 场。')
    prune(batches)
    check(batches.size<128 && [...batches.values()].filter(b=>b.n===n).length<32,'待处理批次过多。',429)
    const sessions=[], specs=new Map(), missing=new Map()
    for (const s of data.sessions) {
      try {
        check(uuid.test(s.id) && !specs.has(s.id) && hashId.test(s.digest) && hashId.test(s.traceDigest) && Number.isInteger(s.count) &&
          s.count>=0 && s.count<=30000 && typeof s.title==='string' && s.title.trim() && s.title.length<=250,'场次清单无效。')
        s.rawDemos=rawRefs(s.rawDemos)
        if (s.demos!==undefined) check(Array.isArray(s.demos) && s.demos.length<=100 && s.demos.every(ref=>
          uuid.test(ref.id) && hashId.test(ref.versionId) && typeof ref.entryId==='string'),'快照引用无效。')
        const active=db.prepare('SELECT 1 FROM devices WHERE active=?').get(s.id)
        check(!active,'该场正在联机录制，请先完成联机收尾。',409)
        const result=await existing(s)
        if (result.status!=='conflict') specs.set(s.id,s)
        if (result.status==='pending') for (const raw of s.rawDemos) {
          if (!workspaces.hasRawBlob(raw.rawFileSha256) && !workspaces.rawVersion(raw.rawFileSha256,raw.originalFileName))
            missing.set(raw.rawFileSha256,Math.max(raw.size,missing.get(raw.rawFileSha256)||0))
        }
        sessions.push(result)
      } catch(error) { sessions.push({id:s?.id,status:'conflict',error:error.message}) }
    }
    const batchId=randomUUID(), expiresAt=Date.now()+ttl
    batches.set(batchId,{n,macId,specs,missing,until:expiresAt})
    return {batchId,expiresAt,sessions,missingRaw:[...missing].map(([sha256,maxSize])=>({sha256,maxSize}))}
  }
  async function upload(req,batch,hash) {
    const size=batch.missing.get(hash)
    check(size,'该原包不属于本批上传清单。',403)
    if (req.headers['content-length']!==undefined) check(Number(req.headers['content-length'])<=size,'原包长度不符。',413)
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'studio-native-')), file=path.join(dir,'raw')
    try {
      const fd=await fs.open(file,'wx',0o600), digest=createHash('sha256')
      let received=0
      try {
        for await (const chunk of req) {
          received+=chunk.length
          check(received<=size,'原包超限。',413)
          digest.update(chunk)
          await fd.writeFile(chunk)
        }
      } finally { await fd.close() }
      const declared=[...batch.specs.values()].some(s=>s.rawDemos.some(raw=>raw.rawFileSha256===hash && raw.size===received))
      check(declared && digest.digest('hex')===hash,'原包摘要或长度不符。',422)
      check(batch.until>Date.now(),'批次已过期。',403)
      await workspaces.storeRawBlobFromFile(file,hash)
      return {stored:true,sha256:hash,size:received}
    } finally { await fs.rm(dir,{recursive:true,force:true}) }
  }
  async function commit(d,batch,id,data) {
    const s=batch.specs.get(id)
    check(s,'该场次不在可提交清单中。',403)
    const refs=rawRefs(data.rawDemos)
    check(data.title===s.title && data.digest===s.digest && data.traceDigest===s.traceDigest &&
      JSON.stringify(refs)===JSON.stringify(s.rawDemos),'提交与准备清单不符。',409)
    const report=typeof data.report==='string'?JSON.parse(data.report):data.report
    const trace=typeof data.trace==='string'?JSON.parse(data.trace):data.trace
    const normalized=normalizeReport(report)
    check(report.schemaVersion===4 && report.sessionTitle===s.title && normalized.events.length===s.count &&
      [typeof data.report==='string'?data.report:JSON.stringify(report),JSON.stringify(normalized)].some(text=>sha256(text)===s.digest) &&
      sha256(typeof data.trace==='string'?data.trace:JSON.stringify(trace))===s.traceDigest,'录制报告或轨迹摘要不符。',422)
    check(Buffer.byteLength(JSON.stringify(trace))<=maxTraceBytes,'轨迹超出归档长度上限。',413)
    validateTrace(trace,id,normalized)
    const prior=await existing(s)
    if (prior.receipt) return prior.receipt
    check(prior.status!=='conflict','同一编号已有不同的录制内容。',409)
    const demos=[]
    for (const raw of refs) {
      const cached=workspaces.rawBlobSize(raw.rawFileSha256)
      check(cached===undefined || cached===raw.size,'已上传原包长度与场次清单不符。',422)
      demos.push(await workspaces.resolveRawDemo(raw))
    }
    for (const ref of s.demos||[]) {
      const catalog=getContext().demos.find(x=>x.id===ref.id && x.versionId===ref.versionId && x.entryId===ref.entryId)
      check(catalog,'联机原型已离开作战室。',403)
      demos.push(catalog)
    }
    check(new Set(demos.map(d=>d.id)).size===demos.length && normalized.events.every(e=>!e.demoKey||demos.some(d=>d.id===e.demoKey)),'录制关联了未知原型。')
    const receipt={committed:true,id,title:s.title,count:s.count,digest:s.digest,traceDigest:s.traceDigest}
    check(batch.until>Date.now(),'批次已过期。',403)
    await archive.commitMobile(id,report,trace,{roomId:s.roomId && s.roomId===getContext().roomId?s.roomId:null,demos,provenance:'recorded'},receipt)
    db.prepare('INSERT OR REPLACE INTO receipts VALUES(?,?,?)').run(id,d.n,JSON.stringify(receipt))
    await onCommitted(id)
    changed()
    return receipt
  }
  async function route(req,res,url,d) {
    const p=url.pathname, m=req.method
    const snap=/^\/api\/native\/snapshots\/([a-f0-9]{64})\/(manifest|files\/.+)$/.exec(p)
    if (snap && ['GET','HEAD'].includes(m)) return snapshot(req,res,d,snap[1],snap[2])
    const ack=/^\/api\/native\/commands\/([^/]+)\/ack$/.exec(p)
    if (ack && m==='POST') {
      const data=await readJson(req,8192)
      const cmd=db.prepare('SELECT * FROM native_commands WHERE id=? AND owner=?').get(ack[1],d.n)
      check(cmd && cmd.until>Date.now(),'未知指令。',404)
      check(typeof data.ok==='boolean' && (!data.sessionId || uuid.test(data.sessionId)) &&
        (!cmd.session || !data.sessionId || cmd.session===data.sessionId) &&
        (data.error===undefined || typeof data.error==='string' && data.error.length<=1000),'指令回执无效。')
      const result={ok:data.ok,sessionId:data.sessionId||null,error:data.error||''}
      check(!cmd.ack || JSON.stringify(result)===cmd.ack,'回执冲突。',409)
      db.prepare('UPDATE native_commands SET ack=? WHERE id=?').run(JSON.stringify(result),ack[1]); changed()
      return reply(res,{acknowledged:true})
    }
    if (m==='POST' && p==='/api/native/batches/prepare') return reply(res,await prepare(d.n,await readJson(req,2*1024*1024)))
    const b=/^\/api\/native\/batches\/([^/]+)\/(?:(?:raw\/([a-f0-9]{64}))|(?:sessions\/([^/]+)\/commit))$/.exec(p)
    check(b,'原生接口不存在。',404)
    const batch=batches.get(b[1])
    check(batch && batch.n===d.n && batch.macId===macId && batch.until>Date.now(),'批次无效或已过期。',403)
    if (b[2] && m==='PUT') return reply(res,await upload(req,batch,b[2]))
    if (b[3] && m==='POST') return reply(res,await commit(d,batch,b[3],await readJson(req)))
    check(false,'请求方法无效。',405)
  }
  return {pair,track,lastCommand,route,finishReceipt}
}

module.exports={createNative}
