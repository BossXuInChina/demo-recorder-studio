'use strict'

const http=require('node:http')
const fs=require('node:fs')
const fsp=require('node:fs/promises')
const path=require('node:path')
const os=require('node:os')
const {randomBytes,randomUUID,createHash}=require('node:crypto')
const {DatabaseSync}=require('node:sqlite')
const {Transform}=require('node:stream')
const {pipeline}=require('node:stream/promises')
const {safePath,limits,injectRecorderScripts}=require('./importer.cjs')
const {demoReference}=require('./workspaces.cjs')
const {validateTrace}=require('./mobile-trace.cjs')
const {switchBoundary}=require('../mobile-web/session-format.js')
const {openDraft,transaction}=require('./mobile-drafts.cjs')
const {createNative}=require('./lan-native.cjs')
const {qrSvg}=require('./qr-svg.cjs')
const webRoot=path.join(__dirname,'../mobile-web')
const coreFile=path.join(__dirname,'../shared/recorder-core.js')
const token=()=>randomBytes(24).toString('base64url')
const hash=value=>createHash('sha256').update(value).digest('hex')
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const mime=require('./demo-mime.cjs')
const controlFiles=new Set(['index.html','companion.css','companion.js','wal.js','manifest.webmanifest','icon.svg','touch-icon.png','app-icon.png','session-format.js','session-zip.js'])
function interfaces() {
  return Object.entries(os.networkInterfaces()).flatMap(([name,list])=>(list||[])
    .filter(i=>!i.internal && (i.family==='IPv4'||i.family===4)).map(i=>({name,address:i.address})))
    .sort((a,b)=>Number(b.name==='en0')-Number(a.name==='en0'))
}
function platform(ua='') {
  if (/iPhone/i.test(ua)) return 'iPhone'
  if (/iPad|Macintosh.*Mobile/i.test(ua)) return 'iPad'
  if (/HarmonyOS|OpenHarmony|ArkWeb/i.test(ua)) return 'HarmonyOS'
  return /Android/i.test(ua)?'Android':'浏览器'
}
function reject(status,message) { throw Object.assign(Error(message),{status}) }
function cookie(req,name) {
  return (req.headers.cookie||'').split(';').map(p=>p.trim()).find(p=>p.startsWith(name+'='))?.slice(name.length+1)||''
}
function reply(res,value,status=200) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
  res.end(JSON.stringify(value))
}
async function readJson(req,limit=40*1024*1024) {
  if (!/^application\/json\b/.test(req.headers['content-type']||'')) reject(415,'请求格式无效。')
  const chunks=[]; let size=0
  for await (const chunk of req) {
    if ((size+=chunk.length)>limit) reject(413,'步骤批次过大。')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
function createLanBridge({root,workspaces,archive,getContext,onImported=()=>{},onCommitted=()=>{},onChanged=()=>{},onNaming=()=>{},getInterfaces=interfaces,bind='0.0.0.0'}) {
  const drafts=path.join(root,'mobile-drafts')
  fs.mkdirSync(drafts,{recursive:true,mode:0o700})
  const db=new DatabaseSync(path.join(root,'mobile-bridge.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS devices(n INTEGER PRIMARY KEY,secret TEXT UNIQUE,platform TEXT,active TEXT,last TEXT);
    CREATE TABLE IF NOT EXISTS bindings(owner INTEGER PRIMARY KEY,credential TEXT,config TEXT);
    CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,owner INTEGER,result TEXT);
    CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);`)
  const setting=k=>db.prepare('SELECT v FROM settings WHERE k=?').get(k)?.v
  const saveSetting=(k,v)=>db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(k,String(v))
  const device=n=>db.prepare('SELECT * FROM devices WHERE n=?').get(n)
  const streams=new Map(), mounts=new Map(), runs=new Map(), queues=new Map()
  let control,demo,heartbeat,pair,starting,closing
  let list=[],address='',allowSampleInputs=setting('samples')==='true'
  const getPort=s=>s?.address()?.port
  const origin=(server,ip)=>'http://'+ip+':'+getPort(server)
  const changed=()=>onChanged()
  const native=createNative({db,workspaces,archive,getContext,drafts,onCommitted,changed,readJson,reply,pairDevice})
  function renew() { pair={key:token(),until:Date.now()+120000} }
  function refreshInterfaces() {
    const next=getInterfaces()
    const key=items=>items.map(i=>i.name+':'+i.address).join(',')
    const moved=key(next)!==key(list)
    list=next
    if (!list.length) {
      if (address) { address=''; return true }
      return moved
    }
    if (!list.some(i=>i.address===address)) {
      address=list.find(i=>i.address===setting('address'))?.address||list[0].address
      if (getPort(control)) renew()
      return true
    }
    return moved
  }
  function status() {
    const running=!!getPort(control)&&!!getPort(demo)
    if (running) refreshInterfaces()
    if (running && (!pair || pair.until<=Date.now())) renew()
    const pairUrl=running&&address?origin(control,address)+'/pair?t='+pair.key:''
    return {running,interfaces:list,address,pairUrl,qr:pairUrl?(pair.svg??=qrSvg(pairUrl)):'',allowSampleInputs,
      demos:getContext().demos,devices:db.prepare('SELECT n,platform,active,last FROM devices ORDER BY n').all().map(d=>{
        let info={}
        if (d.active) {
          const wal=openDraft(drafts,d.active)
          try { info={sessionId:d.active,title:wal.meta.title,demoId:wal.meta.demoId,demos:wal.meta.catalog,count:wal.stats().count,recent:wal.recent()} }
          finally { wal.close() }
        }
        return {code:'M'+d.n,platform:d.platform,connected:streams.has(d.n),last:d.last?JSON.parse(d.last):null,lastCommand:native.lastCommand(d.n),...info}
      })}
  }
  function send(n,message) { streams.get(n)?.write('data: '+JSON.stringify(message)+'\n\n') }
  function roomUpdated() { for (const n of streams.keys()) send(n,native.track(n,{type:'roomUpdated'})); changed() }
  function command({code,type,sessionId,demoId}) {
    if (!/^M[1-9]\d*$/.test(code)||!['start','stop','switchDemo','nextParticipant','flush'].includes(type)) throw Error('遥控指令无效。')
    const d=device(Number(code.slice(1)))
    if (!d||!streams.has(d.n)) throw Error('手机尚未连接。')
    if (type==='start'?!!d.active:!sessionId||sessionId!==d.active) throw Error('场次已变更，请刷新后操作。')
    send(d.n,native.track(d.n,{type,sessionId:sessionId||null,demoId}))
  }
  function serial(n,work) {
    const promise=(queues.get(n)||Promise.resolve()).catch(()=>{}).then(work)
    queues.set(n,promise)
    return promise.finally(()=>{if (queues.get(n)===promise) queues.delete(n)})
  }
  async function removeDevice(code) {
    if (typeof code !== 'string' || !/^M[1-9]\d*$/.test(code) || !Number.isSafeInteger(Number(code.slice(1)))) throw Error('设备编号无效。')
    const n=Number(code.slice(1))
    await serial(n,async()=>{
      const d=device(n)
      if (!d) throw Error('该手机已移除。')
      if (d.active) throw Error('该手机正在录制，请先结束当前访谈后再移除。')
      transaction(db,()=>{
        if (n>Number(setting('lastRemovedDevice')||0)) saveSetting('lastRemovedDevice',n)
        db.prepare('DELETE FROM bindings WHERE owner=?').run(n)
        db.prepare('DELETE FROM receipts WHERE owner=?').run(n)
        db.prepare('DELETE FROM devices WHERE n=?').run(n)
      })
      streams.get(n)?.end()
      streams.delete(n)
      for (const [key,mount] of mounts) if (mount.n===n) mounts.delete(key)
      const run=runs.get(n)
      runs.delete(n)
      changed()
      await run?.pack.dispose()
    })
  }
  function issue(meta,n,ip,reset=true) {
    for (const [k,v] of mounts) if (v.n===n || v.until<Date.now()) mounts.delete(k)
    if (!reset) {
      const saved=db.prepare('SELECT config FROM bindings WHERE owner=?').get(n)
      const prior=saved && JSON.parse(saved.config)
      // A lost start response or an interrupted cleanup must still reset the
      // previous participant before this browser is allowed into the snapshot.
      reset=!(prior?.loaded && prior.id===meta.sessionId && prior.demoId===meta.demoId)
    }
    const key=token()
    mounts.set(key,{n,id:meta.sessionId,demoId:meta.demoId,ref:meta.demos.find(d=>d.id===meta.demoId),ip,
      allowSampleInputs:meta.allowSampleInputs,reset,until:Date.now()+90000})
    return {meta,demoMountUrl:origin(demo,ip)+'/__mount/'+key}
  }
  function context(ip,d,{activeDemoAlias,...ctx}=getContext()) {
    return {...ctx,deviceCode:'M'+d.n,platform:d.platform,suggestedTitle:workspaces.suggestedTitle(ctx.roomId,activeDemoAlias),
      eventsKey:hash('events:'+d.secret),allowSampleInputs,activeSession:d.active,demoOrigin:origin(demo,ip)}
  }
  async function upload(req,url) {
    const name=safePath(url.searchParams.get('name'))
    if (name.includes('/')||name.startsWith('.')||name.length>240||! /\.(?:html?|zip)$/i.test(name)) reject(400,'请选择 HTML 或 ZIP 文件。')
    const limit=/\.zip$/i.test(name)?limits.zip:limits.file
    if (Number(req.headers['content-length'])>limit) reject(413,'文件超出大小限制。')
    const ctx=getContext(), dir=await fsp.mkdtemp(path.join(os.tmpdir(),'dr-upload-'))
    try {
      let size=0
      const file=path.join(dir,name)
      await pipeline(req,new Transform({transform(chunk,encoding,done) {
        size+=chunk.length; done(size>limit?Error('文件超出大小限制。'):null,chunk)
      }}),fs.createWriteStream(file,{flags:'wx',mode:0o600}))
      const added=ctx.roomId?await workspaces.addDemos(ctx.roomId,[file]):await workspaces.importDemos([file])
      await onImported(ctx.roomId,added); roomUpdated()
      return {demos:added}
    } finally { await fsp.rm(dir,{recursive:true,force:true}) }
  }
  async function sessionApi(n,ip,route,data,isNative) {
    const d=device(n)
    if (route==='/api/sessions/start') {
      const current=getContext(), ctx=context(ip,d,current), ref=ctx.demos.find(r=>r.id===data.demoId && r.available!==false)
      if ('roomId' in data && data.roomId!==ctx.roomId) reject(409,'当前作战室已变更。')
      if (d.active||!ref) reject(409,'已有场次或 Demo 不可用。')
      const id=randomUUID(), startedAt=data.startedAt??Date.now()
      if (!Number.isSafeInteger(startedAt)||!Number.isFinite(new Date(startedAt).getTime())) reject(400,'开始时间无效。')
      validateTrace({version:1,sessionId:id,device:data.device,steps:[],interruptions:[]},id,{events:[]})
      const catalog=ctx.demos.filter(r=>r.available!==false).map(demoReference)
      let meta
      await workspaces.beginSession(ctx.roomId,data.title,async title=>{
        meta={sessionId:id,title,startedAt,roomId:ctx.roomId,room:ctx.room,device:data.device,allowSampleInputs,
          demoId:ref.id,demos:[demoReference(ref)],catalog}
        openDraft(drafts,id,meta).close(); return id
      },current.activeDemoAlias ?? ref.alias)
      db.prepare('UPDATE devices SET active=? WHERE n=?').run(id,n)
      await onNaming(); roomUpdated()
      return issue(meta,n,ip)
    }
    const match=/^\/api\/sessions\/([^/]+)\/(switch|steps|finish|resume)$/.exec(route)
    if (!match||!uuid.test(match[1])) reject(404,'场次地址无效。')
    const [,id,action]=match
    if (action==='finish') {
      const receipt=db.prepare('SELECT result FROM receipts WHERE id=? AND owner=?').get(id,n)
      if (receipt) {
        const result=JSON.parse(receipt.result)
        if (data.lastSeq!==result.count) reject(409,'已入库场次的步骤数量不符。')
        return result
      }
    }
    if (d.active!==id) reject(409,'该手机的场次已变更。')
    const wal=openDraft(drafts,id)
    let committed
    try {
      const meta=wal.meta
      if (action==='resume') return {...(meta.endedAt?{meta}:issue(meta,n,ip,false)),rows:wal.rows(),interruptions:wal.pauses()}
      if (meta.endedAt!==undefined && (action!=='finish'||data.endedAt!==meta.endedAt)) reject(409,'本场已封存，请同步原始收尾记录。')
      if (action==='switch') {
        const ref=meta.catalog.find(r=>r.id===data.demoId)
        if (!ref) reject(400,'Demo 不在本场目录内。')
        if (meta.switchId===data.switchId && meta.demoId===ref.id) return {...issue(meta,n,ip),boundary:meta.boundary}
        if (!uuid.test(data.switchId)||meta.demoId===ref.id) reject(409,'切换请求无效。')
        wal.atomic(()=>{
          const stats=wal.append(data.rows,data.interruptions)
          if (data.lastSeq!==stats.ackSeq||stats.ackSeq!==stats.count) reject(409,'切换前仍有步骤待同步。')
          meta.boundary=switchBoundary(meta,data)
          meta.demoId=ref.id
          if (!meta.demos.some(r=>r.id===ref.id)) meta.demos.push(ref)
          wal.append([meta.boundary]); meta.switchId=data.switchId; wal.save()
        })
        changed(); return {...issue(meta,n,ip),boundary:meta.boundary}
      }
      let documents,sourceFingerprint
      const stats=wal.atomic(()=>{
        if (isNative && data.device) {
          validateTrace({version:1,sessionId:id,device:data.device,steps:[],interruptions:[]},id,{events:[]})
          meta.device=data.device; wal.save()
        }
        const result=wal.append(data.rows,data.interruptions)
        if (action==='finish') {
          if (result.ackSeq!==data.lastSeq||result.count!==data.lastSeq) reject(409,'仍缺少未确认步骤，请重新同步。')
          if (!Number.isSafeInteger(data.endedAt)||data.endedAt<meta.startedAt) reject(400,'结束时间无效。')
          documents=wal.documents(data.endedAt)
          validateTrace(documents.trace,id,documents.report)
          if (isNative) sourceFingerprint=native.finishReceipt(documents,data)
          meta.endedAt=data.endedAt; wal.save()
        }
        return result
      })
      if (action==='steps') { changed(); return stats }
      const {report,trace}=documents
      committed={committed:true,id,title:meta.title,count:stats.count,...sourceFingerprint}
      // LAN and portable imports both publish trace-only capture diagnostics with the session.
      await archive.commitMobile(id,report,trace,{roomId:workspaces.listRooms().some(r=>r.id===meta.roomId)?meta.roomId:null,demos:meta.demos,provenance:'recorded'},sourceFingerprint && committed)
      const result=JSON.stringify(committed)
      transaction(db,()=>{
        db.prepare('DELETE FROM bindings WHERE owner=?').run(n)
        db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(id,n,result)
        db.prepare('UPDATE devices SET active=NULL,last=? WHERE n=?').run(result,n)
      })
    } finally { wal.close() }
    await fsp.rm(path.join(drafts,id),{recursive:true,force:true})
    const prior=runs.get(n); runs.delete(n); await prior?.pack.dispose()
    await onCommitted(id); changed(); return committed
  }
  function pairDevice(ip,key,prior,devicePlatform) {
    if (!pair || pair.key!==key || pair.until<=Date.now() || ip!==address) reject(403,'配对码已失效，请扫描 Mac 上的新二维码。')
    const secret=token(), existing=typeof prior==='string' && db.prepare('SELECT n FROM devices WHERE secret=?').get(hash(prior))
    let n
    if (existing) {
      n=existing.n
      db.prepare('UPDATE devices SET secret=? WHERE n=?').run(hash(secret),n)
    } else {
      n=Number(db.prepare('INSERT INTO devices(n,secret,platform) SELECT MAX(COALESCE(MAX(n),0),?)+1,?,? FROM devices')
        .run(Number(setting('lastRemovedDevice')||0),hash(secret),devicePlatform).lastInsertRowid)
    }
    renew()
    return {n,secret}
  }
  async function controlRequest(req,res,url,ip) {
    const route=url.pathname
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src "+origin(demo,ip)+"; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    if (req.method==='POST' && route==='/api/native/pair') {
      const result=await native.pair(req,ip,origin(control,ip))
      streams.get(Number(result.deviceCode.slice(1)))?.end()
      changed(); return reply(res,result)
    }
    if (req.method==='GET' && route==='/pair') {
      const {secret}=pairDevice(ip,url.searchParams.get('t'),cookie(req,'dr_device'),platform(req.headers['user-agent']))
      res.writeHead(303,{Location:'/','Set-Cookie':'dr_device='+secret+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000'})
      res.end(); changed(); return
    }
    if (req.method==='GET' && !route.startsWith('/api/')) {
      const file=route==='/'?'index.html':route.slice(1)
      if (!controlFiles.has(file)&&file!=='shared/recorder-core.js') reject(404,'资源不存在。')
      res.setHeader('Content-Type',mime[path.extname(file).slice(1)]||'application/octet-stream')
      res.end(await fsp.readFile(file==='shared/recorder-core.js'?coreFile:path.join(webRoot,file))); return
    }
    const bearer=/^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization||'')
    const d=db.prepare('SELECT * FROM devices WHERE secret=?').get(hash(bearer?bearer[1]:cookie(req,'dr_device')))
    if (bearer && req.headers.origin) reject(403,'原生请求来源无效。')
    if (!d) reject(401,'请先扫描 Mac 上的二维码配对。')
    if (route==='/api/events'&&req.method==='GET') {
      if (url.searchParams.get('key')!==hash('events:'+d.secret)) reject(403,'连接凭据已失效。')
      streams.get(d.n)?.end()
      res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive'})
      res.write('retry: 1200\n: connected\n\n'); streams.set(d.n,res); changed()
      res.on('close',()=>{ if(streams.get(d.n)===res) { streams.delete(d.n); changed() } }); return
    }
    if (route==='/api/bootstrap'&&req.method==='GET') return reply(res,context(ip,d))
    // Cookies have no port scope. Require an exact Origin for every mutation,
    // and a custom header that cross-origin HTML forms cannot supply.
    if (!bearer && (req.method!=='POST'||req.headers.origin!==origin(control,ip)||req.headers['x-studio-request']!=='companion')) reject(403,'请求来源无效。')
    // Reading a request body or waiting for the preceding operation can span a removal.
    const authorized=work=>serial(d.n,()=>{
      if (device(d.n)?.secret!==d.secret) reject(401,'请重新扫码配对。')
      return work()
    })
    if (route.startsWith('/api/native/')) {
      if (!bearer) reject(403,'需要原生设备凭据。')
      if (req.method==='GET' || req.method==='HEAD') return native.route(req,res,url,d)
      return authorized(()=>native.route(req,res,url,device(d.n)))
    }
    if (bearer && (req.method!=='POST' || !route.startsWith('/api/sessions/'))) reject(403,'原生请求无效。')
    if (route==='/api/demos/upload') return reply(res,await authorized(()=>upload(req,url)))
    const data=await readJson(req)
    reply(res,await authorized(()=>sessionApi(d.n,ip,route,data,!!bearer)))
  }
  async function demoRequest(req,res,url,ip) {
    if (req.method!=='GET'&&req.method!=='HEAD') reject(405,'仅支持读取。')
    const route=url.pathname, controlOrigin=origin(control,ip)
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob: data:; object-src 'none'; worker-src 'none'; frame-src 'self' data: blob:; frame-ancestors "+controlOrigin+" 'self'; form-action 'self'; base-uri 'self'")
    const owner=db.prepare('SELECT n,active FROM devices WHERE secret=?').get(hash(cookie(req,'dr_device')))
    if (!owner) reject(403,'需要已配对设备。')
    if (route.startsWith('/__mount/')) {
      const key=route.slice(9), mount=mounts.get(key)
      if (!mount||mount.ip!==ip||mount.n!==owner.n||mount.id!==owner.active||mount.until<Date.now()) reject(403,'挂载码已失效。')
      mounts.delete(key)
      const pack=await workspaces.openPack(mount.ref.versionId)
      const entry=pack.entries.find(e=>e.id===mount.ref.entryId)
      if (!entry) { await pack.dispose(); reject(404,'快照入口不存在。') }
      const previous=runs.get(owner.n)
      await previous?.pack.dispose()
      const keyCookie=token(), credential=hash(keyCookie)
      mount.entryPath=entry.path
      const run={...mount,credential,pack}
      db.prepare('INSERT OR REPLACE INTO bindings VALUES(?,?,?)').run(owner.n,credential,JSON.stringify(mount))
      runs.set(owner.n,run)
      res.setHeader('Set-Cookie','dr_run='+keyCookie+'; Path=/; HttpOnly; SameSite=Strict')
      res.setHeader('Content-Type','text/html; charset=utf-8')
      const dest='/'+entry.path.split('/').map(encodeURIComponent).join('/')
      res.end('<!doctype html><html><head><meta charset="utf-8"><script defer src="/__studio/mount.js" data-entry="'+dest+'" data-reset="'+mount.reset+'"></script></head><body></body></html>'); return
    }
    const credential=hash(cookie(req,'dr_run'))
    let run=runs.get(owner.n)
    if (!run && owner.active) {
      const saved=db.prepare('SELECT config FROM bindings WHERE owner=? AND credential=?').get(owner.n,credential)
      const mount=saved && JSON.parse(saved.config)
      if (mount?.id===owner.active && mount.ip===ip) {
        const pack=await workspaces.openPack(mount.ref.versionId)
        run={...mount,credential,pack}; runs.set(owner.n,run)
      }
    }
    if (!run||owner.active!==run.id||run.credential!==credential||run.ip!==ip) reject(403,'挂载已失效。')
    if (route.startsWith('/__studio/')) {
      const name=route.slice(10)
      if (!['recorder-core.js','demo-bridge.js','mount.js'].includes(name)) reject(404,'资源不存在。')
      res.setHeader('Content-Type',mime.js)
      res.end(await fsp.readFile(name==='recorder-core.js'?coreFile:path.join(webRoot,name))); return
    }
    const name=safePath(decodeURIComponent(route.slice(1)))
    let bytes
    try { bytes=await run.pack.read(name) } catch { reject(404,'快照中没有这个文件。') }
    if (!run.loaded && name===run.entryPath) {
      const {pack,credential,...config}=run
      db.prepare('UPDATE bindings SET config=? WHERE owner=? AND credential=?').run(JSON.stringify({...config,loaded:true}),owner.n,credential)
      run.loaded=true
    }
    if (/\.html?$/i.test(name)) {
      const inject='<script src="/__studio/recorder-core.js"></script><script src="/__studio/demo-bridge.js" data-control="'+controlOrigin+
        '" data-session="'+run.id+'" data-demo="'+run.demoId+'" data-samples="'+run.allowSampleInputs+'"></script>'
      bytes=injectRecorderScripts(bytes.toString('utf8'),inject)
    }
    res.setHeader('Content-Type',mime[path.extname(name).slice(1).toLowerCase()]||'application/octet-stream')
    res.end(bytes)
  }
  function server(handler) {
    return http.createServer({headersTimeout:15000,requestTimeout:120000},async(req,res)=>{
      try {
        const host=req.headers.host
        const ip=list.find(i=>host===i.address+':'+req.socket.localPort)?.address
        if (!ip||!req.url.startsWith('/')||req.url.startsWith('//')) reject(403,'局域网地址无效。')
        res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('Cache-Control','no-store')
        res.setHeader('Referrer-Policy','no-referrer')
        await handler(req,res,new URL(req.url,'http://'+host),ip)
      } catch(error) {
        if (!res.headersSent && !res.destroyed) reply(res,{error:error.message},error.status||400)
        else res.end()
      }
    })
  }
  function listen(s,port) {
    return new Promise((resolve,reject)=>{
      s.once('error',reject)
      s.listen(port,bind,()=>{s.removeListener('error',reject); resolve()})
    })
  }
  async function listenWithFallback(s,port) {
    try { await listen(s,port) }
    catch(error) {
      if (!port || !['EADDRINUSE','EACCES'].includes(error.code)) throw error
      await listen(s,0)
    }
  }
  async function start() {
    if (closing) await closing
    if (starting) return starting
    if (getPort(control)) return status()
    starting=(async()=>{
      list=getInterfaces()
      if (!list.length) throw Error('尚无局域网 IPv4 地址，请连接 Wi-Fi、热点或 USB 网络。')
      address=list.find(i=>i.address===setting('address'))?.address||list[0].address
      control=server(controlRequest); demo=server(demoRequest)
      try {
        await listenWithFallback(control,Number(setting('controlPort'))||0)
        await listenWithFallback(demo,Number(setting('demoPort'))||0)
        saveSetting('controlPort',getPort(control)); saveSetting('demoPort',getPort(demo))
        renew()
        heartbeat=setInterval(()=>{
          for (const res of streams.values()) res.write(': heartbeat\n\n')
          const ipChanged=refreshInterfaces()
          if (ipChanged || pair.until<=Date.now()) { if (pair.until<=Date.now()) renew(); changed() }
        },10000)
        heartbeat.unref(); changed(); return status()
      } catch(error) {
        control.close(); demo.close(); control=demo=null
        throw error
      }
    })()
    try { return await starting } finally { starting=null }
  }
  async function stop() {
    if (starting) await starting
    if (closing) return closing
    closing=(async()=>{
      clearInterval(heartbeat)
      for (const res of streams.values()) res.end()
      streams.clear(); mounts.clear()
      const servers=[control,demo].filter(Boolean)
      control=demo=null
      await Promise.all(servers.map(s=>new Promise(resolve=>{s.close(resolve);s.closeAllConnections()})))
      await Promise.allSettled([...queues.values()])
      for (const run of runs.values()) await run.pack.dispose()
      runs.clear(); changed(); return status()
    })()
    try { return await closing } finally { closing=null }
  }
  function configure(options) {
    if ('address' in options) {
      if (!list.some(i=>i.address===options.address)) throw Error('网卡地址无效。')
      address=options.address; saveSetting('address',address); renew()
    }
    if ('allowSampleInputs' in options) {
      allowSampleInputs=options.allowSampleInputs===true; saveSetting('samples',allowSampleInputs); roomUpdated()
    }
    changed(); return status()
  }
  return {start,stop,status,command,configure,roomUpdated,removeDevice}
}
module.exports={createLanBridge,interfaces}
