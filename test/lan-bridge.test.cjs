'use strict'
const test=require('node:test'), assert=require('node:assert/strict')
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),http=require('node:http')
const {randomUUID,createHash}=require('node:crypto')
const {createWorkspaces}=require('../src/workspaces.cjs'),{createArchive}=require('../src/archive.cjs')
const {createLanBridge}=require('../src/lan-bridge.cjs')
const {sessionZip,sha256}=require('../mobile-web/session-zip.js')
const {zipFixture}=require('./fixtures/zip.cjs')

async function rig(t, {quick = false} = {}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dr-lan-test-'))
  const ws=createWorkspaces(path.join(root,'workspace')), archive=createArchive(path.join(root,'archive'),ws)
  const group=ws.createRoom('测试室'), commits=[]
  const quickDemos=[]
  const bridge=createLanBridge({root,workspaces:ws,archive,bind:'127.0.0.1',getInterfaces:()=>[{name:'测试',address:'127.0.0.1'}],
    getContext:()=>{
      if (quick) return {roomId:null,room:null,demos:quickDemos,activeDemoAlias:quickDemos.at(-1)?.alias}
      const room=ws.listRooms()[0];return {roomId:group.id,room,demos:room.demos}
    },onImported:(_,added)=>{if (quick) quickDemos.push(...added)},onCommitted:id=>commits.push(id)})
  t.after(async()=>{await bridge.stop();await fs.rm(root,{recursive:true,force:true})})
  const status=await bridge.start(), origin=new URL(status.pairUrl).origin
  const pair=await fetch(status.pairUrl,{redirect:'manual',headers:{'User-Agent':'iPhone'}})
  assert.equal(pair.status,303)
  const device=pair.headers.get('set-cookie').split(';')[0]
  assert.match(pair.headers.get('set-cookie'),/HttpOnly; SameSite=Strict/)
  const post=async(route,body,from=origin)=> fetch(origin+route,{method:'POST',headers:{
    Connection:'close',Origin:from,Cookie:device,'X-Studio-Request':'companion','Content-Type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'},
    body:Buffer.isBuffer(body)?body:JSON.stringify(body)})
  const get=async(route)=>fetch(origin+route,{headers:{Cookie:device}})
  const ok=async response=>{const r=await response;const body=await r.json();assert.equal(r.status,200,JSON.stringify(body));return body}
  const upload=async(name,bytes)=>(await ok(post('/api/demos/upload?name='+encodeURIComponent(name),bytes))).demos[0]
  const start=demoId=>ok(post('/api/sessions/start',{demoId,startedAt:Date.now(),device:{dpr:2,orientation:'portrait',safeArea:[0,0,0,0]}}))
  return {ws,archive,root,group,bridge,status,origin,device,commits,get,post,ok,upload,start}
}
test('手机配对在快速模式使用当前离线原型作建议，已保存的手动前缀优先',async t=>{
  const r=await rig(t,{quick:true}), bootstrap=()=>r.ok(r.get('/api/bootstrap'))
  assert.equal((await bootstrap()).suggestedTitle,'访谈-001')
  const demo=await r.upload('落地版.html',Buffer.from('<title>落地版 A/B</title>'))
  const suggestedTitle=(await bootstrap()).suggestedTitle
  assert.equal(suggestedTitle,'落地版 A-B-001')
  const {meta}=await r.ok(r.post('/api/sessions/start',{demoId:demo.id,title:suggestedTitle,
    device:{dpr:2,orientation:'portrait',safeArea:[0,0,0,0]}}))
  assert.equal(meta.title,suggestedTitle)
  assert.equal(r.ws.getNaming(null).prefix,'访谈')
  await r.ws.beginSession(null,'我已命名',()=>randomUUID(),demo.alias)
  assert.equal((await bootstrap()).suggestedTitle,'我已命名-003')
})

test('一次性扫码、分源授权、HTML 和 ZIP 权威冻结并在精确根路径挂载',async t=>{
  const r=await rig(t), boot=await r.ok(r.get('/api/bootstrap'))
  assert.notEqual(boot.demoOrigin,r.origin);assert.equal(boot.platform,'iPhone')
  assert.equal((await fetch(r.status.pairUrl,{redirect:'manual'})).status,403)
  assert.equal((await fetch(r.origin+'/api/bootstrap')).status,401)
  assert.equal((await r.post('/api/sessions/start',{},boot.demoOrigin)).status,403)
  assert.equal((await r.get('/api/events')).status,403)
  assert.equal((await r.post('/api/demos/upload?name=..%2Fx.html',Buffer.from('x'))).status,400)
  const a=await r.upload('原型.html',Buffer.from('<head><title>手机原型</title></head>'))
  const b=await r.upload('网页.zip',zipFixture([['nested/demo.html','<head><title>目录原型</title></head>']]))
  assert.equal(r.ws.listRooms()[0].demos.length,2)
  const {demoMountUrl,meta}=await r.start(b.id)
  const headers={Cookie:r.device}
  const mount=await fetch(demoMountUrl,{headers})
  assert.match(await mount.text(),/data-entry="\/nested\/demo.html"/)
  assert.equal((await fetch(demoMountUrl,{headers})).status,403)
  const runCookie=mount.headers.get('set-cookie').split(';')[0]
  const resource=p=>fetch(boot.demoOrigin+p,{headers:{Cookie:r.device+'; '+runCookie}})
  const doc=await resource('/nested/demo.html');assert.equal(doc.status,200)
  assert.match(await doc.text(),/<head><script src="\/__studio\/recorder-core.js"/)
  assert.equal(doc.headers.get('x-content-type-options'),'nosniff')
  assert.equal((await resource('/outside.css')).status,404)
  assert.equal((await resource('/api/bootstrap')).status,404)
  const data={demoId:a.id,switchId:randomUUID(),at:Date.now(),lastSeq:0}
  const route='/api/sessions/'+meta.sessionId+'/switch'
  const change=await r.ok(r.post(route,data))
  assert.equal(change.boundary.event.fromDemoKey,b.id);assert.equal(change.boundary.event.demoKey,a.id)
  assert.deepEqual((await r.ok(r.post(route,data))).boundary,change.boundary)
})
test('乱序、重复、尾步原子提交、服务重启续传、幂等收据、自动补图和离线归档互通',async t=>{
  const r=await rig(t),demo=await r.upload('a.html',Buffer.from('<title>甲</title>'))
  const {meta}=await r.start(demo.id), id=meta.sessionId, base='/api/sessions/'+id
  const row=n=>({seq:n,event:{type:'activate',at:meta.startedAt+n,via:'touch',target:'步骤 '+n,demoKey:demo.id},step:{dpr:2}})
  const one=row(1),two=row(2),three=row(3)
  const batch=rows=>r.ok(r.post(base+'/steps',{rows}))
  assert.deepEqual(await batch([two,two]),{ackSeq:0,count:1})
  assert.equal((await r.post(base+'/finish',{rows:[three],endedAt:meta.startedAt+5,lastSeq:3})).status,409)
  assert.equal(r.bridge.status().devices[0].count,1)
  await r.bridge.stop();assert.equal(new URL((await r.bridge.start()).pairUrl).origin,r.origin)
  assert.deepEqual(await batch([one,two]),{ackSeq:2,count:2})
  assert.equal((await r.post(base+'/steps',{rows:[{...one,event:{...one.event,target:'冲突'}}]})).status,400)
  const args={rows:[three],lastSeq:3,endedAt:meta.startedAt+20,interruptions:[[meta.startedAt+8,meta.startedAt+10]]}
  const end=await r.ok(r.post(base+'/finish',args))
  assert.equal(end.count,3);assert.equal(end.committed,true)
  assert.equal(r.ws.pendingRebuild(),id);assert.deepEqual(r.commits,[id]);assert.equal((await r.archive.open(id)).roomId,r.group.id)
  assert.deepEqual(await r.ok(r.post(base+'/finish',args)),end)
  await assert.rejects(fs.stat(path.join(r.root,'mobile-drafts',id)),{code:'ENOENT'})
  const second=await r.start(demo.id)
  const ctrl=new AbortController(), boot=await r.ok(r.get('/api/bootstrap'))
  const stream=await fetch(r.origin+'/api/events?key='+boot.eventsKey,{signal:ctrl.signal,headers:{Cookie:r.device}})
  try {
    assert.throws(()=>r.bridge.command({code:'M1',sessionId:id,type:'stop'}),/场次已变更/)
    r.bridge.command({code:'M1',sessionId:second.meta.sessionId,type:'flush'})
    const reader=stream.body.getReader();let output=''
    while (!output.includes('"type":"flush"')) output+=new TextDecoder().decode((await reader.read()).value)
    assert.ok(output.includes(second.meta.sessionId))
  } finally {ctrl.abort()}
  const file=path.join(r.root,'访谈.drsession'),blob=sessionZip(meta,[one,two,three],args.interruptions,args.endedAt)
  await fs.writeFile(file,Buffer.from(await blob.arrayBuffer()))
  const repeat=await r.archive.importFile(file);assert.equal(repeat.failed,0);assert.equal(repeat.skipped,1)
  const otherWs=createWorkspaces(path.join(r.root,'other-work')),other=createArchive(path.join(r.root,'other'),otherWs)
  const imported=await other.importFile(file);assert.equal(imported.imported,1)
  const saved=await other.open(id);assert.deepEqual(saved.mobileTrace,(await r.archive.open(id)).mobileTrace)
  assert.deepEqual(saved.report,(await r.archive.open(id)).report)
})
test('普通 HTTP 的离线 SHA-256 与原生实现逐字节相符',()=>{
  for(const size of [0,1,55,56,64,1234]) {
    const bytes=Buffer.alloc(size,172);assert.equal(sha256(bytes),createHash('sha256').update(bytes).digest('hex'))
  }
})
test('第二台设备与第一台草稿、挂载凭据隔离，丢失首次挂载回执仍执行清理',async t=>{
  const r=await rig(t),demo=await r.upload('forms.html',Buffer.from('<title>表单</title>'))
  const start=await r.start(demo.id),base='/api/sessions/'+start.meta.sessionId
  const other=await fetch(r.bridge.status().pairUrl,{redirect:'manual',headers:{'User-Agent':'Mozilla/5.0 (Phone; OpenHarmony 7.0) AppleWebKit/537.36 ArkWeb/4.1'}})
  const otherCookie=other.headers.get('set-cookie').split(';')[0]
  assert.equal(r.bridge.status().devices[1].platform,'HarmonyOS')
  const headers={Cookie:otherCookie}
  assert.equal((await fetch(start.demoMountUrl,{headers})).status,403)
  assert.equal((await fetch(r.origin+base+'/finish',{method:'POST',headers:{...headers,Origin:r.origin,'X-Studio-Request':'companion','Content-Type':'application/json'},body:'{"lastSeq":0}'})).status,409)
  const firstRecovery=await r.ok(r.post(base+'/resume',{}))
  const mount=await fetch(firstRecovery.demoMountUrl,{headers:{Cookie:r.device}})
  assert.match(await mount.text(),/data-reset="true"/)
  const run=mount.headers.get('set-cookie').split(';')[0],origin=new URL(firstRecovery.demoMountUrl).origin
  assert.equal((await fetch(origin+'/forms.html',{headers:{Cookie:otherCookie+'; '+run}})).status,403)
  assert.equal((await fetch(origin+'/forms.html',{headers:{Cookie:r.device+'; '+run}})).status,200)
  const secondRecovery=await r.ok(r.post(base+'/resume',{}))
  assert.match(await (await fetch(secondRecovery.demoMountUrl,{headers:{Cookie:r.device}})).text(),/data-reset="false"/)
})
test('网卡切换热更新配对地址，且已占用的历史端口自动回退新端口',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dr-lan-net-'))
  const ws=createWorkspaces(path.join(root,'workspace')), archive=createArchive(path.join(root,'archive'),ws)
  let nics=[{name:'en0',address:'127.0.0.1'}]
  const bridge=createLanBridge({root,workspaces:ws,archive,bind:'127.0.0.1',getInterfaces:()=>nics,
    getContext:()=>({roomId:null,room:null,demos:[]})})
  let blocker
  t.after(async()=>{await bridge.stop();await new Promise(r=>blocker?blocker.close(r):r());await fs.rm(root,{recursive:true,force:true})})
  const first=await bridge.start(), firstPort=Number(new URL(first.pairUrl).port)
  nics=[{name:'bridge100',address:'172.20.10.2'}]
  const switched=bridge.status()
  assert.equal(switched.address,'172.20.10.2')
  assert.match(switched.pairUrl,/^http:\/\/172\.20\.10\.2:/)
  assert.notEqual(switched.pairUrl,first.pairUrl)
  await bridge.stop()
  nics=[{name:'en0',address:'127.0.0.1'}]
  blocker=http.createServer((_req,res)=>res.end('busy'))
  await new Promise(resolve=>blocker.listen(firstPort,'127.0.0.1',resolve))
  const restarted=await bridge.start(), nextPort=Number(new URL(restarted.pairUrl).port)
  assert.ok(nextPort>0 && nextPort!==firstPort)
})

test('移除空闲设备关闭 SSE 并撤销 Cookie，活动场次拒绝移除',async t=>{
  const r=await rig(t), boot=await r.ok(r.get('/api/bootstrap'))
  const stream=await r.get('/api/events?key='+boot.eventsKey)
  await assert.rejects(r.bridge.removeDevice('M01'),/编号无效/)
  const demo=await r.upload('demo.html',Buffer.from('<title>Demo</title>'))
  const {meta}=await r.start(demo.id)
  await assert.rejects(r.bridge.removeDevice('M1'),/该手机正在录制，请先结束当前访谈后再移除。/)
  assert.equal(r.bridge.status().devices[0].sessionId,meta.sessionId)
  await r.ok(r.post('/api/sessions/'+meta.sessionId+'/finish',{rows:[],lastSeq:0,endedAt:meta.startedAt+1}))
  await r.bridge.removeDevice('M1')
  assert.match(await stream.text(),/connected/)
  assert.deepEqual(r.bridge.status().devices,[])
  assert.equal((await r.get('/api/bootstrap')).status,401)
  assert.equal((await r.post('/api/sessions/start',{demoId:demo.id})).status,401)
  assert.equal((await r.archive.open(meta.sessionId)).mobileTrace.sessionId,meta.sessionId)
  assert.equal((await fetch(r.bridge.status().pairUrl,{redirect:'manual'})).status,303)
  assert.equal(r.bridge.status().devices[0].code,'M2')
  await assert.rejects(r.bridge.removeDevice('M1'),/已移除/)
})
