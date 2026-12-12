'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const vm = require('node:vm')
const {randomUUID,createHash} = require('node:crypto')
const {execFileSync} = require('node:child_process')

const project = path.resolve(__dirname,'../native-harmony')
const raw = path.join(project,'entry/src/main/resources/rawfile')
const source = name => fs.readFileSync(path.join(raw,name),'utf8')
function bridge(nativeBackBlocked) {
  const listeners = new Map(), sent = []
  const origin = 'https://d-mount.p-participant.invalid'
  const config = {sessionId:'s',demoId:'d',mountId:'m',origin,nativeBackBlocked}
  const port = {postMessage:data => sent.push(JSON.parse(data))}
  let sink
  const sandbox = vm.createContext({
    location:{origin},crypto:{randomUUID},document:{documentElement:{}},
    addEventListener(name,callback) { listeners.set(name,callback) },
    StudioRecorder:{
      deviceProfile:() => ({dpr:2,orientation:'portrait',safeArea:[0,0,0,0]}),
      installRecorder(next) {
        sink=next
        return {flush() { sink.onEvent({type:'scroll'},true,{}) },setRecording(enabled) { if (!enabled) sink.onEvent({type:'scroll'},true,{}) }}
      }
    }
  })
  vm.runInContext('globalThis.window=globalThis.top=globalThis',sandbox)
  vm.runInContext(source('studio/harmony-bridge.js')+'\n('+JSON.stringify(config)+')',sandbox)
  const binding = {sessionId:'s',demoId:'d',mountId:'m',docGen:'generation'}
  function bind(overrides={}) {
    listeners.get('message')({isTrusted:true,origin:'',source:null,ports:[port],data:JSON.stringify({type:'studio:bind',origin,
      ...binding,documentId:sandbox.__studioDocumentId}),stopImmediatePropagation(){},...overrides})
  }
  return {binding,listeners,sent,port,sink,bind}
}

test('Harmony 文档在握手前缓存事件，拒绝其他来源和旧代次，并在同一端口提交最终序号',() => {
  const b=bridge(true)
  assert.equal(b.listeners.has('touchmove'),false)
  assert.equal(bridge(false).listeners.has('touchmove'),true)
  b.sink.onEvent({type:'activate'},true,{})
  b.bind({origin:'https://other.invalid'})
  b.bind({isTrusted:false})
  b.bind({source:{}})
  b.bind({data:'{"type":"studio:bind"}'})
  assert.deepEqual(b.sent,[])
  b.bind()
  assert.deepEqual(b.sent.map(m=>m.type),['studio:bound','studio:device','studio:event'])
  assert.equal(b.sent[2].docSeq,1)
  b.port.onmessage({data:JSON.stringify({...b.binding,docGen:'old',type:'studio:flush',requestId:'wrong'})})
  assert.equal(b.sent.length,3)
  b.port.onmessage({data:JSON.stringify({...b.binding,type:'studio:flush',requestId:'end'})})
  assert.equal(b.sent[3].docSeq,2)
  assert.deepEqual(b.sent[4],{...b.binding,type:'studio:flushed',requestId:'end',finalDocSeq:2})
})

test('联机 flush 确认待提交事件，后续录制仍可继续收尾',()=>{
  const b=bridge(true);b.bind()
  const flush=(stop,id)=>b.port.onmessage({data:JSON.stringify({...b.binding,type:'studio:flush',stop,requestId:id})})
  flush(false,'live')
  b.sink.onEvent({type:'activate'},true,{})
  flush(true,'end')
  assert.deepEqual(b.sent.filter(m=>m.type==='studio:flushed').map(m=>[m.requestId,m.finalDocSeq]),[['live',1],['end',3]])
})

test('Harmony 早期缓冲溢出会显式报告，阻止把缺失事件的场次标成完整',() => {
  const b=bridge(true)
  for(let i=0;i<520;i++) b.sink.onEvent({type:'scroll'},true,{})
  b.bind()
  assert.deepEqual(b.sent.map(m=>m.type),['studio:overflow'])
})

test('可信导入页通过分块文件接口检查嵌套入口、中文 UTF-8、缺失文件和外部脚本',async () => {
  const path='场景/订单/index.html'
  const html=' '.repeat(65528)+'<title>订单</title><script src="app.js"></script>'
  const records=new Map([[path,html],['场景/订单/app.js',''],['catalog.json',JSON.stringify([{id:'order',htmlPath:path,surface:'mobile'}])]])
  async function inspect() {
    const entries=[], progress=[]
    let error
    const sandbox=vm.createContext({TextDecoder,atob,AdmissionFiles:{
      list(_,offset) { return JSON.stringify([...records].slice(offset,offset+32).map(([path,s])=>({path,size:Buffer.byteLength(s)}))) },
      chunk(_,key,offset) { return Buffer.from(records.get(key)).subarray(offset,offset+65536).toString('base64') },
      progressEntry(t,index,count,path) { progress.push({t,index,count,path}) },
      entry(_,s) { entries.push(JSON.parse(s)) },
      done(_,s) { error=s },
    }})
    for(const name of ['studio/demo-discovery.js','studio/html-admission.js','admission.js']) vm.runInContext(source(name),sandbox)
    await sandbox.inspect('token')
    assert.deepEqual(progress,[{t:"token",index:0,count:1,path}])
    return {entries,error}
  }
  assert.deepEqual((await inspect()).entries,[{id:'order',title:'订单',path,surface:'mobile'}])
  records.delete('场景/订单/app.js')
  assert.match((await inspect()).error,/缺少脚本.*app\.js/)
  records.set(path,'<script src="https://example.org/run.js"></script>')
  assert.match((await inspect()).error,/外部脚本/)
})

test('ArkWeb 中文入口和空资源直接返回成功响应，避免 API 26 将响应 URL 当成自重定向',async () => {
  const {stripTypeScriptTypes}=require('node:module')
  const file=path.join(project,'entry/src/main/ets/web/DemoSchemeServer.ets')
  const code=fs.readFileSync(file,'utf8').replace(/^import .*;$/gm,'').replace('export class DemoSchemeServer','class DemoSchemeServer')
  class MockHandler {
    onRequestStart(callback) { this.start=callback }
    onRequestStop() {}
  }
  class MockResponse {
    setUrl() { throw Error('API 26 converts a response URL to a 307 redirect') }
    setStatus(code) { this.status=code }
    setNetErrorCode(code) { this.netError=code }
    setStatusText() {}
    setEncoding() {}
    setMimeType(type) { this.mime=type }
    setHeaderByName() {}
  }
  const files=new Map([['入口.html',Buffer.from('<title>首页</title>')],['空.js',Buffer.alloc(0)]])
  const sandbox={webview:{WebSchemeHandler:MockHandler,WebSchemeHandlerResponse:MockResponse},
    WebNetErrorList:{NET_OK:0,ERR_FAILED:-2},uuid:()=>'mount',CHUNK:65536,safePath:key=>key,
    fs:{OpenMode:{READ_ONLY:0},openSync:key=>({fd:key}),statSync:key=>({size:files.get(key).length}),
      async read(key,buffer,{offset}) { const data=files.get(key).subarray(offset,offset+buffer.byteLength)
        new Uint8Array(buffer).set(data); return data.length },closeSync() {}}}
  const Server=vm.runInNewContext(stripTypeScriptTypes(code)+'\nDemoSchemeServer',sandbox)
  const server=new Server('test',new Map([...files.keys()].map(key=>[key,key])),{html:'text/html',js:'application/javascript'})
  async function request(key,method='GET') {
    let response
    const chunks=[]
    await new Promise((resolve,reject)=>server.handler.start({
      getRequestUrl:()=>server.url(key)+'?version=1',getRequestMethod:()=>method,getHeader:()=>[]
    },{didReceiveResponse:r=>{response=r},didReceiveResponseBody:b=>chunks.push(Buffer.from(b)),
      didFinish:resolve,didFail:code=>reject(Error('Unexpected network failure '+code))}))
    return {status:response.status,netError:response.netError,body:Buffer.concat(chunks).toString()}
  }
  assert.deepEqual(await request('入口.html'),{status:200,netError:0,body:'<title>首页</title>'})
  assert.deepEqual(await request('入口.html','HEAD'),{status:200,netError:0,body:''})
  assert.deepEqual(await request('空.js'),{status:200,netError:0,body:''})
  assert.deepEqual(await request('不存在.js'),{status:404,netError:0,body:''})
})

const hap=process.env.HARMONY_HAP || path.join(project,'entry/build/default/outputs/default/entry-default-unsigned.hap')
test('已编译 HAP 的权限、SDK、离线资源与源码逐字节一致',{skip:!process.env.HARMONY_HAP && !fs.existsSync(hap)},() => {
  const read=name=>execFileSync('unzip',['-p',hap,name],{maxBuffer:8*1024*1024})
  const entries=execFileSync('unzip',['-Z1',hap],{encoding:'utf8'}).split('\n')
  assert.ok(entries.includes('ets/modules.abc'))
  const {app,module}=JSON.parse(read('module.json'))
  assert.equal(app.bundleName,'io.github.demorecorder.studio')
  assert.deepEqual(module.requestPermissions.map(p=>p.name).sort(),['ohos.permission.INTERNET','ohos.permission.VIBRATE'])
  const api=JSON.parse(read('pack.info')).summary.modules[0].apiVersion
  assert.equal(api.compatible,20); assert.equal(api.target,26)
  const prefix='resources/rawfile/studio/'
  const manifest=read(prefix+'manifest.json')
  assert.deepEqual(manifest,fs.readFileSync(path.join(raw,'studio/manifest.json')))
  const files=JSON.parse(manifest).files
  assert.deepEqual(entries.filter(n=>n.startsWith(prefix)).sort(),[...files.map(f=>prefix+f.name),prefix+'manifest.json'].sort())
  for(const f of files) {
    const bytes=read(prefix+f.name)
    assert.equal(bytes.length,f.size)
    assert.equal(createHash('sha256').update(bytes).digest('hex'),f.sha256)
    assert.deepEqual(bytes,fs.readFileSync(path.join(raw,'studio',f.name)))
  }
})

test('原生导出跨页投影与共享格式一致，切换行占用完整事件列表中的零基下标',() => {
  const {documentHeader,documentRows,boundary}=require('../native-harmony/entry/src/main/ets/journal/SessionFormat.js')
  const {sessionDocuments}=require('../mobile-web/session-format.js')
  const demo={id:'d1',title:'首页',selectedEntryId:'catalog/home'}
  const next={id:'d2',title:'订单',selectedEntryId:'catalog/orders'}
  const s={id:'s',demos:[demo],demoId:demo.id,title:'H1-001',startedAt:1000,endedAt:2000,
    seq:1,device:'{"dpr":2,"orientation":"portrait","safeArea":[0,0,0,0]}',allowSampleInputs:false}
  const events=[{type:'activate',at:1200},JSON.parse(boundary(s,next,1400)),{type:'input',at:1500}]
  const rows=events.map((event,i)=>({seq:i+1,event:JSON.stringify(event),step:i===1?'null':'{"anchor":null,"dpr":2}'}))
  const expected=sessionDocuments({sessionId:s.id,demos:[{entryId:demo.selectedEntryId}],title:s.title,startedAt:s.startedAt,
    device:JSON.parse(s.device),allowSampleInputs:false},rows.map(r=>({event:JSON.parse(r.event),step:JSON.parse(r.step)})),[],s.endedAt)
  for (const trace of [false,true]) {
    const pages=rows.map(r=>documentRows(s,[r],trace)).filter(Boolean)
    const json=documentHeader(s,trace)+pages.join(',')+(trace?'],"interruptions":[]}':']}')
    assert.equal(json,JSON.stringify(trace?expected.trace:expected.report))
  }
  assert.deepEqual(expected.trace.steps.map(s=>s.index),[0,2])
})

function arkClass(relative,name,globals) {
  const code=fs.readFileSync(path.join(project,'entry/src/main/ets',relative),'utf8')
    .replace(/^import .*;$/gm,'').replace(/^export /gm,'')
  const {stripTypeScriptTypes}=require('node:module')
  return vm.runInNewContext(stripTypeScriptTypes(code)+'\n'+name,{
    ensure:(ok,message)=>{if (!ok) throw Error(message)},console,...globals
  })
}
test('混合缓存小包校验失败保持未发布，大包后台下载与同路径按需请求合并；离线重启复验',async t=>{
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'harmony-cache-'))
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}))
  const MiB=1024*1024,digest=bytes=>createHash('sha256').update(bytes).digest('hex')
  const large=Buffer.alloc(30*MiB+1,7),html=Buffer.from('<title>中文</title>'),js=Buffer.from('// verified')
  const io={
    accessSync:fs.existsSync,statSync:fs.statSync,fsyncSync:fs.fsyncSync,renameSync:fs.renameSync,unlinkSync:fs.unlinkSync,
    readTextSync:p=>fs.readFileSync(p,'utf8'),openSync:(p,flags)=>({fd:fs.openSync(p,flags)}),
    writeSync:fs.writeSync,closeSync:f=>fs.closeSync(f.fd),rmdirSync:p=>fs.rmSync(p,{recursive:true})
  }
  const Cache=arkClass('lan/SnapshotCache.ets','SnapshotCache',{fs:io,MiB,fresh:'w+',uuid:randomUUID,
    safePath:require('../shared/demo-discovery.js').safePath,mkdir:p=>fs.mkdirSync(p,{recursive:true}),
    utf8:s=>Buffer.from(s),exactBuffer:b=>b,shaHex:h=>h.digest('hex'),
    hash:{createHash,hash:async p=>digest(fs.readFileSync(p))},
    writeAt:async(fd,offset,b)=>{fs.writeSync(fd,Buffer.from(b),0,b.byteLength,offset)}})
  function manifest(files) {
    const entries=[{id:'main',title:'中文',path:'中文.html'}]
    const frozen=[...files].map(([path,bytes])=>({path,size:bytes.length,hash:digest(bytes)}))
    const versionId=digest(JSON.stringify({format:1,entries,files:frozen}))
    return {versionId,entries,totalSize:frozen.reduce((n,f)=>n+f.size,0),files:frozen.map(f=>({path:f.path,size:f.size,sha256:f.hash}))}
  }
  let members=new Map([['中文.html',html],['app.js',js]]),m=manifest(members),damage=true,gate
  const fetches=new Map()
  const client={json:async()=>m,request:route=>({route}),async fetch(req) {
    const name=decodeURIComponent(req.route.split('/').pop()),data=members.get(name)
    fetches.set(name,(fetches.get(name)||0)+1)
    if (gate && name==='movie.bin') await gate.promise
    for (let n=0;n<data.length;n+=MiB) await req.destination(damage && name==='app.js'?Buffer.alloc(data.length):data.subarray(n,n+MiB))
  }}
  const ref=()=>({id:'demo',entryId:'main',alias:'中文',versionId:m.versionId})
  const cache=new Cache(root,client,()=>{})
  await assert.rejects(cache.prepare(ref()),/校验失败/)
  assert.equal(fs.existsSync(path.join(root,m.versionId)),false)
  damage=false
  await cache.prepare(ref());assert.ok(cache.complete(m.versionId))
  const offline=new Cache(root,{json:assert.fail,fetch:assert.fail},()=>{})
  await offline.prepare(ref());assert.ok(offline.complete(m.versionId))
  members=new Map([['movie.bin',large],['中文.html',html]])
  m=manifest(members)
  gate=Promise.withResolvers()
  await cache.prepare(ref());assert.equal(cache.complete(m.versionId),false)
  const files=await Promise.all([cache.resolve(m.versionId,'中文.html'),cache.resolve(m.versionId,'中文.html')])
  assert.equal(files[0],files[1]);assert.equal(fs.readFileSync(files[0],'utf8'),html.toString())
  const before=fetches.get('中文.html'),pending=cache.resolve(m.versionId,'movie.bin')
  gate.resolve();await pending
  await new Promise(resolve=>setImmediate(resolve))
  assert.ok(cache.complete(m.versionId));assert.equal(fetches.get('movie.bin'),1);assert.equal(fetches.get('中文.html'),before)
})
test('rcp 接收跨 UTF-8 分片的 SSE、心跳和多行数据，重连先 resume 并按序确认 SQLite 步骤',async()=>{
  const id=randomUUID(),first=randomUUID(),second=randomUUID(),mac=randomUUID(),seen=[],acks=[],order=[]
  let live,connections=0,localAck=0,stopped=false
  const db={get:()=>({id,seq:2}),ack:()=>localAck,setAck:async(_id,_mac,n)=>{localAck=n},
    rows:(_id,n)=>[{seq:n+1,event:'{"type":"activate"}',step:'null'}]}
  const client={request:route=>({route}),close(){stopped=true},async json(route,body) {
    order.push(route)
    if(route==='/api/bootstrap')return {eventsKey:'key',activeSession:connections?id:null}
    if(route.endsWith('/resume'))return {meta:{sessionId:id},rows:[{seq:1}]}
    if(route.endsWith('/steps'))return {ackSeq:body.rows.at(-1).seq}
    if(route.endsWith('/ack')) {acks.push([route,body]);return {}}
    assert.fail(route)
  },async fetch(req) {
    const n=++connections,cmd={commandId:n===1?first:second,type:n===1?'start':'stop',demoId:'演示',sessionId:n===1?undefined:id}
    const h=req.configuration.tracing.httpEventsHandler
    h.onStatusCodeReceive(200)
    const lines='retry: 1200\r\n: 心跳\r\n\r\ndata: '+JSON.stringify(cmd).replace(',"type"',',\r\ndata: "type"')+'\r\n\r\n'
    for(const b of Buffer.from(lines)) h.onDataReceive(Uint8Array.of(b).buffer)
    await new Promise(resolve=>setImmediate(resolve))
    if(n===2) live.stop()
  }}
  const Live=arkClass('lan/LiveController.ets','LiveController',{setInterval,clearInterval,setTimeout:fn=>setImmediate(fn),
    util:{TextDecoder:{create:()=>{const decoder=new TextDecoder();return {decodeToString:(a,o)=>decoder.decode(a,o)}}}}})
  live=new Live(client,db,{macId:mac},{catalog:async()=>{},resume:async()=>order.push('reconciled'),online:()=>{},
    command:async cmd=>{seen.push([cmd.type,cmd.demoId]);return id},confirmed:()=>{},error:assert.fail})
  await live.connect()
  assert.ok(stopped);assert.deepEqual(seen,[['start','演示'],['stop','演示']])
  assert.equal(localAck,2);assert.equal(acks.length,2);assert.ok(acks.every(([,r])=>r.ok && r.sessionId===id))
  assert.ok(order.indexOf('reconciled')<order.indexOf('/api/sessions/'+id+'/steps'))
})
test('鸿蒙批传只凭完整匹配的收据销账，同批另一场摘要不符时保留本机状态',async()=>{
  const names=['a','b','c'],states=new Map(), mac=randomUUID()
  const sessions=names.map(id=>({id,title:id,device:'{}',endedAt:4,seq:0,demos:[]}))
  const db={get:id=>sessions.find(s=>s.id===id),pauses:()=>[],sync:async(id,_,state)=>states.set(id,state)}
  const Offline=arkClass('lan/OfflineBatchSync.ets','OfflineBatchSync',{hash:{createHash},shaHex:h=>h.digest('hex'),MiB:1024*1024,
    documentHeader:(_s,trace)=>trace?'{"steps":[':'{"events":[',utf8:Buffer.from,exactBuffer:b=>b})
  let specs
  const receipt=s=>({committed:true,id:s.id,count:s.count,digest:s.digest,traceDigest:s.traceDigest})
  const client={async json(route,body){
    if(route.endsWith('/prepare')) {
      specs=body.sessions
      return {batchId:randomUUID(),missingRaw:[],sessions:specs.map(s=>s.id==='a'?{id:s.id,status:'committed',receipt:receipt(s)}:{id:s.id,status:'pending'})}
    }
    const id=route.split('/').at(-2),s=specs.find(v=>v.id===id)
    return {...receipt(s),traceDigest:id==='b'?'mismatch':s.traceDigest}
  }}
  await assert.rejects(new Offline(db,client,mac,'',()=>{}).run(sessions),/收据校验失败/)
  assert.deepEqual(Object.fromEntries(states),{a:'synced',b:'local',c:'synced'})
})
test('联机录制的 drsession 清单保留快照引用及所属作战室',async()=>{
  const id=randomUUID(),room={id:randomUUID(),name:'测试',prefix:'测试',nextNumber:2},ref={id:randomUUID(),versionId:'f'.repeat(64),entryId:'entry',alias:'演示'}
  const s={id,title:'测试-001',endedAt:2,device:'{}',roomId:room.id,room,demos:[{versionId:ref.versionId}],seq:0}
  let manifest
  class Zip {
    async document(_,fn){await fn(async()=>{})}
    async bytes(name,b){assert.equal(name,'studio-archive.json');manifest=JSON.parse(b)}
    async finish(){}
    async file(){assert.fail('缓存快照没有原包成员')}
  }
  const Export=arkClass('transfer/DrSessionExporter.ets','DrSessionExporter',{StreamingStoreZipWriter:Zip,uuid:randomUUID,mkdir:()=>{},
    fresh:'w',fs:{openSync:()=>({fd:1}),closeSync(){},renameSync(){},accessSync:()=>false},snapshotRefs:()=>[ref],
    utf8:Buffer.from,shaHex:h=>h.digest('hex'),exactBuffer:b=>b,hash:{createHash},writeDocument:async(_db,_s,_t,write)=>write('{}')})
  await new Export({cacheDir:'/mock'},{get:()=>s}).build(id)
  assert.deepEqual(manifest.rooms,[room]);assert.equal(manifest.sessions[0].roomId,room.id)
  assert.deepEqual(manifest.sessions[0].demos,[ref]);assert.deepEqual(manifest.sessions[0].rawDemos,[])
})
