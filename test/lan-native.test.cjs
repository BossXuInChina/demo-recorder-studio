'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs/promises')
const os=require('node:os'), path=require('node:path')
const {randomUUID}=require('node:crypto')
const {DatabaseSync}=require('node:sqlite')
const {createLanBridge}=require('../src/lan-bridge.cjs')
const {createArchive}=require('../src/archive.cjs')
const {createWorkspaces}=require('../src/workspaces.cjs')
const {fixture,bundle}=require('./fixtures/mobile.cjs')
const {sha256}=require('../src/mobile-trace.cjs')

async function rig(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'native-lan-'))
  const ws=createWorkspaces(path.join(root,'ws')), archive=createArchive(path.join(root,'sessions'),ws)
  let room=ws.createRoom('联机场次')
  const committed=[]
  const opts={root,workspaces:ws,archive,bind:'127.0.0.1',getInterfaces:()=>[{name:'lo',address:'127.0.0.1'},{name:'alternate',address:'127.0.0.2'}],
    getContext:()=>({roomId:room.id,room,demos:room.demos}),onCommitted:id=>committed.push(id)}
  const bridge=createLanBridge(opts)
  const origin=new URL((await bridge.start()).pairUrl).origin
  t.after(async()=>{await bridge.stop();await fs.rm(root,{force:true,recursive:true})})
  const request=(route,body,secret,options={})=>fetch(origin+route,{...options,method:options.method||(body===undefined?'GET':'POST'),
    headers:{Connection:'close','Content-Type':'application/json',...(secret?{Authorization:'Bearer '+secret}:{}),...options.headers},
    body:body===undefined?undefined:Buffer.isBuffer(body)?body:JSON.stringify(body)})
  const ok=async promise=>{const res=await promise,body=await res.json(); assert.equal(res.status,200,JSON.stringify(body));return body}
  const key=()=>new URL(bridge.status().pairUrl).searchParams.get('t')
  const pair=(existingSecret)=>ok(request('/api/native/pair',{token:key(),existingSecret}))
  const add=async name=>{
    const file=path.join(root,name);await fs.writeFile(file,'<head><title>原型</title></head>')
    const [demo]=await ws.addDemos(room.id,[file]);room=ws.listRooms()[0];return demo
  }
  return {root,ws,archive,bridge,key,request,ok,pair,add,origin,committed,opts,hideDemos(){room={...room,demos:[]}}}
}
test('浏览器与原生共用单次令牌、设备轮换、移除立即撤销，Mac 实例跨重启稳定',async t=>{
  const r=await rig(t),qr=r.bridge.status().pairUrl,token=r.key()
  const wrongInterface=await new Promise((resolve,reject)=>{
    const req=require('node:http').request(r.origin+'/api/native/pair',{method:'POST',headers:{Host:'127.0.0.2:'+new URL(r.origin).port,'Content-Type':'application/json'}},res=>{
      res.resume(); resolve(res.statusCode)
    })
    req.on('error',reject);req.end(JSON.stringify({token}))
  })
  assert.equal(wrongInterface,403)
  const responses=await Promise.all([1,2].map(()=>r.request('/api/native/pair',{token})))
  assert.deepEqual(responses.map(x=>x.status).sort(),[200,403])
  const p=await responses.find(x=>x.ok).json()
  assert.equal(p.controlOrigin,r.origin);assert.equal(p.deviceCode,'M1')
  assert.deepEqual(p.capabilities,{offlineBatch:true,rawSnapshots:true,commandAck:true})
  assert.equal((await fetch(qr,{redirect:'manual'})).status,403)
  const renew=await r.pair(p.secret)
  assert.equal(renew.deviceCode,p.deviceCode); assert.notEqual(renew.secret,p.secret)
  assert.equal((await r.request('/api/bootstrap',undefined,p.secret)).status,401)
  const boot=await r.ok(r.request('/api/bootstrap',undefined,renew.secret));assert.equal(boot.platform,'HarmonyOS')
  const browserQr=r.bridge.status().pairUrl
  const browser=await fetch(browserQr,{redirect:'manual'})
  assert.equal(browser.status,303)
  assert.equal((await r.request('/api/native/pair',{token:new URL(browserQr).searchParams.get('t')})).status,403)
  const cookie=browser.headers.get('set-cookie').split(';')[0]
  assert.equal((await r.request('/api/native/batches/prepare',{},undefined,{headers:{Cookie:cookie,Origin:r.origin,'X-Studio-Request':'companion'}})).status,403)
  assert.equal((await r.request('/api/sessions/start',{},undefined,{headers:{Cookie:cookie}})).status,403)
  await r.bridge.removeDevice('M1')
  assert.equal((await r.request('/api/bootstrap',undefined,renew.secret)).status,401)
  await r.bridge.stop()
  const bridge=createLanBridge(r.opts)
  try {
    const url=new URL((await bridge.start()).pairUrl)
    const res=await fetch(url.origin+'/api/native/pair',{method:'POST',headers:{Connection:'close','Content-Type':'application/json'},body:JSON.stringify({token:url.searchParams.get('t')})})
    const next=await res.json()
    assert.equal(next.deviceCode,'M3');assert.equal(next.macId,p.macId)
  } finally { await bridge.stop() }
})
test('原始快照、分段路径、HEAD/Range、草稿授权与 SSE 指令回执',async t=>{
  const r=await rig(t),{secret}=await r.pair(),other=await r.pair()
  const demo=await r.add('原 型.html'),base='/api/native/snapshots/'+demo.versionId
  const manifest=await r.ok(r.request(base+'/manifest',undefined,secret)),file=manifest.files[0]
  const bytes=await fs.readFile(path.join(r.root,file.path))
  assert.equal(manifest.totalSize,bytes.length);assert.equal(file.sha256,sha256(bytes))
  assert.equal(manifest.entries[0].id,demo.entryId)
  const route=base+'/files/'+encodeURIComponent(file.path)
  assert.deepEqual(Buffer.from(await (await r.request(route,undefined,secret)).arrayBuffer()),bytes)
  const head=await r.request(route,undefined,secret,{method:'HEAD'})
  assert.equal(head.headers.get('content-length'),String(bytes.length));assert.equal(head.headers.get('x-content-sha256'),file.sha256)
  assert.match(head.headers.get('content-type'),/text\/html/);assert.equal(await head.text(),'')
  for (const [range,start,end] of [['bytes=2-7',2,7],['bytes=-5',bytes.length-5,bytes.length-1],['bytes=3-',3,bytes.length-1]]) {
    const part=await r.request(route,undefined,secret,{headers:{Range:range}})
    assert.equal(part.status,206);assert.equal(part.headers.get('content-range'),'bytes '+start+'-'+end+'/'+bytes.length)
    assert.deepEqual(Buffer.from(await part.arrayBuffer()),bytes.subarray(start,end+1))
  }
  for (const range of ['bytes=90-100','bytes=3-2','bytes=-0','bytes=1-2,4-5'])
    assert.equal((await r.request(route,undefined,secret,{headers:{Range:range}})).status,416)
  assert.equal((await r.request(base+'/files/a%2F..%2Ftest',undefined,secret)).status,400)
  const boot=await r.ok(r.request('/api/bootstrap',undefined,secret))
  const ctrl=new AbortController()
  const stream=await r.request('/api/events?key='+boot.eventsKey,undefined,secret,{signal:ctrl.signal})
  try {
    r.bridge.command({code:'M1',type:'start',demoId:demo.id})
    const reader=stream.body.getReader(); let data=''
    while (!data.includes('commandId')) data+=Buffer.from((await reader.read()).value).toString()
    const cmd=JSON.parse(data.split('\n').find(l=>l.startsWith('data:')).slice(5))
    const live=await r.ok(r.request('/api/sessions/start',{demoId:demo.id,device:fixture().trace.device},secret))
    const id=live.meta.sessionId
    const ack='/api/native/commands/'+cmd.commandId+'/ack'
    assert.equal((await r.request(ack,{ok:true},other.secret)).status,404)
    await r.ok(r.request(ack,{ok:true,sessionId:id},secret))
    assert.equal(r.bridge.status().devices[0].lastCommand.state,'completed')
    assert.equal((await r.request(ack,{ok:false},secret)).status,409)
    const second=await r.add('other.html')
    assert.equal((await r.request('/api/sessions/'+id+'/switch',{demoId:second.id,switchId:randomUUID(),lastSeq:0,at:Date.now()},secret)).status,400)
    r.hideDemos()
    await r.ok(r.request(base+'/manifest',undefined,secret))
    assert.equal((await r.request(base+'/manifest',undefined,other.secret)).status,403)
    await r.ok(r.request('/api/sessions/'+id+'/resume',{},secret))
    await r.ok(r.request('/api/sessions/'+id+'/steps',{rows:[]},secret))
    await r.ok(r.request('/api/sessions/'+id+'/finish',{endedAt:Date.now(),lastSeq:0},secret))
    assert.equal((await r.request(route,undefined,secret)).status,403)
  } finally {ctrl.abort()}
})
test('三步批传、跨设备并发去重、失败隔离、同字节改名、文件和 LAN 双向幂等',async t=>{
  const r=await rig(t),p=await r.pair(),q=await r.pair()
  const raw=Buffer.from('<title>离线</title>'), hash=sha256(raw)
  function sample(name) {
    const f=fixture()
    const spec={id:f.id,title:f.report.sessionTitle,count:1,digest:sha256(JSON.stringify(f.report)),traceDigest:sha256(JSON.stringify(f.trace)),
      rawDemos:[{id:f.demoKey,originalFileName:name,rawFileSha256:hash,selectedEntryId:name,entryPath:name,size:raw.length}]}
    return {f,spec,body:{...spec,report:f.report,trace:f.trace},zip:bundle({...f,raw,name,entryPath:name,selectedEntryId:name})}
  }
  const a=sample('a.html'),b=sample('b.html'),c=sample('c.html')
  const prepare=(sessions,device=p)=>r.ok(r.request('/api/native/batches/prepare',{sessions},device.secret))
  const first=await prepare([a.spec,b.spec]),parallel=await prepare([a.spec],q)
  const url=batch=>'/api/native/batches/'+batch.batchId
  const upload=(batch,device,bytes=raw,h=hash)=>r.request(url(batch)+'/raw/'+h,bytes,device.secret,{method:'PUT'})
  const commit=(batch,item,body=item.body)=>r.request(url(batch)+'/sessions/'+item.spec.id+'/commit',body,p.secret)
  assert.deepEqual(first.missingRaw,[{sha256:hash,maxSize:raw.length}])
  assert.equal((await upload(first,q)).status,403)
  assert.equal((await upload(first,p,raw,'1'.repeat(64))).status,403)
  assert.equal((await upload(first,p,Buffer.alloc(raw.length))).status,422)
  await Promise.all([r.ok(upload(first,p)),r.ok(upload(parallel,q))])
  assert.equal((await commit(first,a,{...a.body,trace:{}})).status,422)
  assert.equal((await commit(first,a,{...a.body,rawDemos:b.body.rawDemos})).status,409)
  for (const item of [b,a]) {
    const receipt=await r.ok(commit(first,item))
    assert.deepEqual(receipt,{committed:true,id:item.spec.id,title:item.spec.title,count:1,digest:item.spec.digest,traceDigest:item.spec.traceDigest})
    assert.deepEqual(await r.ok(commit(first,item)),receipt)
    assert.equal(r.ws.sessionInfo(item.spec.id).demos[0].entryId,item.spec.rawDemos[0].entryPath)
  }
  assert.notEqual(r.ws.sessionInfo(a.f.id).demos[0].versionId,r.ws.sessionInfo(b.f.id).demos[0].versionId)
  assert.deepEqual(r.committed,[b.f.id,a.f.id])
  const pathA=path.join(r.root,'a.drsession'),pathC=path.join(r.root,'c.drsession')
  await fs.writeFile(pathA,a.zip);await fs.writeFile(pathC,c.zip)
  assert.equal((await r.archive.importFile(pathA)).skipped,1)
  assert.equal((await r.archive.importFile(pathC)).imported,1)
  const after=await prepare([a.spec,b.spec,c.spec])
  assert.deepEqual(after.missingRaw,[])
  assert.ok(after.sessions.every(s=>s.status==='committed' && s.receipt.committed))
  assert.equal((await r.ok(commit(after,c))).id,c.f.id)
  const collision=await prepare([{...a.spec,count:2},{...b.spec,rawDemos:a.spec.rawDemos}])
  assert.deepEqual(collision.sessions.map(x=>x.status),['conflict','conflict'])
  assert.equal((await r.archive.list()).length,3)
  const db=new DatabaseSync(path.join(r.root,'ws','studio.sqlite'))
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM raw_blobs').get().n,1)
    db.exec('DELETE FROM raw_blobs')
    const d=sample('a.html'),e=sample('new.html')
    assert.deepEqual((await prepare([d.spec])).missingRaw,[])
    assert.equal((await prepare([d.spec,e.spec])).missingRaw.length,1)
  } finally {db.close()}
})
test('配对码和批次分别在两分钟和三十分钟后失效',async t=>{
  const r=await rig(t),old=r.key(),start=Date.now()
  let time=start+120001
  const clock=t.mock.method(Date,'now',()=>time)
  try {
    assert.equal((await r.request('/api/native/pair',{token:old})).status,403)
    const {secret}=await r.pair(), f=fixture(),raw=Buffer.from('test')
    const spec={id:f.id,count:1,title:'场次',digest:sha256(JSON.stringify(f.report)),traceDigest:sha256(JSON.stringify(f.trace)),
      rawDemos:[{id:f.demoKey,originalFileName:'a.html',rawFileSha256:sha256(raw),selectedEntryId:'a.html',entryPath:'a.html',size:4}]}
    const batch=await r.ok(r.request('/api/native/batches/prepare',{sessions:[spec]},secret))
    time+=30*60*1000
    assert.equal((await r.request('/api/native/batches/'+batch.batchId+'/raw/'+sha256(raw),raw,secret,{method:'PUT'})).status,403)
  } finally {clock.mock.restore()}
})
test('原生联机切换、收尾与文件复投使用相同的场次、房间、报告及轨迹指纹',async t=>{
  const r=await rig(t),{secret}=await r.pair(),one=await r.add('first.html'),two=await r.add('next.html')
  const post=(route,data)=>r.ok(r.request(route,data,secret))
  const {meta}=await post('/api/sessions/start',{demoId:one.id,device:fixture().trace.device})
  const id=meta.sessionId,base='/api/sessions/'+id,at=meta.startedAt+10
  const first={seq:1,event:{type:'activate',demoKey:one.id,target:'开始',via:'touch',at},step:{dpr:2}}
  await post(base+'/steps',{rows:[first]})
  const switched=await post(base+'/switch',{lastSeq:1,at:at+1,switchId:randomUUID(),demoId:two.id})
  const last={seq:3,event:{type:'activate',demoKey:two.id,target:'结束',via:'touch',at:at+2},step:null}
  const endedAt=at+4,rows=[first,switched.boundary,last]
  const {sessionDocuments}=require('../mobile-web/session-format.js')
  const doc=sessionDocuments(switched.meta,rows,[],endedAt)
  const digest=sha256(JSON.stringify(doc.report)),traceDigest=sha256(JSON.stringify(doc.trace))
  const data={lastSeq:3,endedAt,rows:[last],sourceReport:JSON.stringify(doc.report),device:meta.device,digest,traceDigest}
  assert.equal((await r.request(base+'/finish',{...data,digest:'0'.repeat(64)},secret)).status,409)
  const receipt=await post(base+'/finish',data)
  assert.deepEqual(receipt,{committed:true,id,title:meta.title,count:3,digest,traceDigest})
  assert.deepEqual(await post(base+'/finish',data),receipt)
  const spec={id,title:meta.title,count:3,digest,traceDigest,rawDemos:[],demos:switched.meta.demos}
  const prepare=await post('/api/native/batches/prepare',{sessions:[spec]})
  assert.deepEqual(prepare.sessions[0].receipt,receipt)
  const item={...spec,folder:'one',provenance:'recorded',roomId:meta.roomId}
  const manifest={format:'demo-recorder-studio',version:1,mobileExtensionVersion:1,rooms:[meta.room],sessions:[item],versions:[]}
  const file=path.join(r.root,'online.drsession')
  await fs.writeFile(file,require('./fixtures/zip.cjs').zipFixture([['studio-archive.json',JSON.stringify(manifest)],
    ['sessions/one/session.json',JSON.stringify(doc.report)],['sessions/one/mobile-trace.json',JSON.stringify(doc.trace)]]))
  assert.equal((await r.archive.importFile(file)).skipped,1)
  assert.equal((await r.archive.open(id)).roomId,meta.roomId)
})
test('旧版归档缺少原始字节收据时先核对报告；紧凑与规范化摘要可跨通道重传',async t=>{
  const r=await rig(t),{secret}=await r.pair(),raw=Buffer.from('<title>A</title>'),f=fixture()
  const report={...f.report,events:f.report.events.map(e=>({type:e.type,...e}))}
  const spec={id:f.id,title:report.sessionTitle,count:1,digest:sha256(JSON.stringify(report)),traceDigest:sha256(JSON.stringify(f.trace)),
    rawDemos:[{id:f.demoKey,originalFileName:'sample.html',rawFileSha256:sha256(raw),selectedEntryId:'sample.html',entryPath:'sample.html',size:raw.length}]}
  // Real file manifests may declare the normalized hash even when property order on disk differs.
  const file=path.join(r.root,'prior.drsession')
  await fs.writeFile(file,bundle({...f,report,raw}))
  assert.equal((await r.archive.importFile(file)).imported,1)
  const prepare=()=>r.ok(r.request('/api/native/batches/prepare',{sessions:[spec]},secret))
  assert.equal((await prepare()).sessions[0].status,'committed')
  await fs.rm(path.join(r.root,'sessions',f.id,'source-receipt.json'))
  // Use an exact report encoding which a pre-Slice-2 archive did not retain.
  const exact=JSON.stringify(report,null,2)
  spec.digest=sha256(exact)
  const batch=await prepare()
  assert.equal(batch.sessions[0].status,'pending');assert.deepEqual(batch.missingRaw,[])
  await r.ok(r.request('/api/native/batches/'+batch.batchId+'/sessions/'+f.id+'/commit',{...spec,report:exact,trace:f.trace},secret))
  assert.equal((await prepare()).sessions[0].receipt.digest,spec.digest)
  assert.equal((await r.archive.list()).length,1)
})
