'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const {switchBoundary}=require('../mobile-web/session-format.js')
const read=name=>fs.readFileSync(path.join(__dirname,'../mobile-web',name),'utf8')
const catalog=[{id:'a',alias:'A'},{id:'b',alias:'B'}]
const session={sessionId:'test',demoId:'a',title:'测试访谈',startedAt:100,demos:[catalog[0]],catalog,seq:0,ack:0,interruptions:[]}
const origin='https://demo.invalid'

// Exercise the shipped controller with an asynchronous collector and independent
// device / host state. Failures can occur on either side of a committed request.
async function phone({draft,rows=[],append,save,request,onStop}={}) {
  const dom={},listeners={},commands=[],requests=[],files=[]
  const get=id=>dom[id]
  let stream,bridge,recording=false,held,local=structuredClone(draft),host=structuredClone(session),downloadError
  function element() {
    return {children:[],value:'',classList:{toggle(){}},setAttribute(){},remove(){},click(){},
      append(child){this.children.push(child)},prepend(){},
      replaceChildren(...items){this.children=items;this.value=items[0]?.value||''},
      close(){this.open=false},showModal(){this.open=true}}
  }
  for (const [,id] of read('index.html').matchAll(/\bid="([^"]+)"/g)) dom[id]=element()
  const js=code=>vm.runInContext(code,world)
  function emit(type,fields={}) {
    listeners.message({origin,source:bridge,data:{type,sessionId:session.sessionId,demoId:js('active.demoId'),...fields}})
  }
  function createElement(tag) {
    const node=element()
    if (tag==='iframe') {
      bridge=node.contentWindow={postMessage(cmd){
        commands.push(cmd)
        if (cmd.type==='studio:flush') {
          if (cmd.stop) {recording=false;onStop?.(emit)}
          queueMicrotask(()=>emit('studio:flushed',{request:cmd.request}))
        } else if (cmd.type==='studio:continue') {
          recording=true
          const ack=()=>emit('studio:continued',{request:cmd.request})
          if (held) held.resolve(ack)
          else queueMicrotask(ack)
        }
      }}
    }
    return node
  }
  async function fetch(url,options) {
    const route=url.split('/').at(-1),body=options.body&&JSON.parse(options.body)
    requests.push({route,body})
    const respond=()=>{
      if (route==='bootstrap') return {demos:catalog,demoOrigin:origin,suggestedTitle:session.title}
      if (route==='steps') return {ackSeq:body.rows.at(-1).seq}
      if (route==='switch'&&host.switchId!==body.switchId) {
        const boundary=switchBoundary(host,body)
        host={...host,boundary,switchId:body.switchId,demoId:body.demoId,demos:catalog}
      }
      if (['switch','start','resume'].includes(route)) return structuredClone({meta:host,boundary:host.boundary,demoMountUrl:origin+'/'+host.demoId})
      throw Error('unexpected '+route)
    }
    const result=await (request?.(route,body,respond)??respond())
    return {ok:true,json:async()=>result}
  }
  const world=vm.createContext({
    document:{querySelector:()=>({content:''}),body:element(),addEventListener(){},getElementById:get,createElement},
    navigator:{},crypto,structuredClone,AbortController,clearTimeout,fetch,
    setTimeout:(fn,ms)=>ms===60000?undefined:setTimeout(fn,ms),addEventListener:(type,fn)=>listeners[type]=fn,
    EventSource:class {constructor(){stream=this}},Option:class {constructor(text,value){this.value=value}},
    StudioRecorder:{deviceProfile:()=>({})},sessionZip:(...args)=>structuredClone(args),
    URL:{createObjectURL(file){if (downloadError) throw downloadError;files.push(file);return 'blob:test'}},
    MobileWAL:{
      list:async()=>draft?[structuredClone(draft)]:[],
      save:async meta=>{await save?.(meta);local=structuredClone(meta)},
      append:async(meta,row)=>{await append?.(meta,row);rows.push(structuredClone(row));local=structuredClone(meta)},
      rows:async(id,after=0,limit)=>structuredClone(rows.filter(row=>row.seq>after).slice(0,limit)),
      remove:async()=>{local=undefined},
    }
  })
  await js(read('companion.js'))
  const connect=async()=>{stream.onopen();await js('operations')}
  const ready=()=>{recording=true;emit('studio:ready')}
  await connect()
  if (!draft) {await get('start').onclick();ready()}
  return {get,js,emit,commands,requests,rows,files,connect,ready,offline:()=>stream.onerror(),recording:()=>recording,local:()=>local,
    event:at=>emit('studio:event',{event:{type:'activate',at}}),
    holdContinue:()=>{held=Promise.withResolvers();return held.promise},
    switchDemo:()=>{get('switch-demo').value='b';return get('switch').onclick()},
    switches:()=>requests.filter(r=>r.route==='switch').map(r=>r.body),
    downloadFailure:error=>{downloadError=error},card:()=>get('pending').children[0].children}
}

test('第 2 步写入失败后暂停，保留余下步骤，串行重试并等采集器确认后才恢复',async()=>{
  const attempts=[],gate=Promise.withResolvers()
  const t=await phone({append:async(meta,row)=>{
    attempts.push(row.seq)
    if (attempts.length===2) throw Error('空间不足')
    if (attempts.length===3) await gate.promise
  }})
  t.offline()
  for (let i=1;i<=4;i++) t.event(i)
  await t.js('saving')
  assert.equal(t.recording(),false)
  assert.equal(t.get('drawer').open,true)
  assert.equal(t.get('continue').disabled,true)
  assert.match(t.get('progress').textContent,/已采集 4 步，本机已保存 1 步，Mac 已确认 0 步/)
  assert.equal(t.local().seq,1)
  assert.deepEqual(attempts,[1,2])
  assert.match(t.get('export-saved').textContent,/已保存的 1 步/)
  await t.get('export-saved').onclick()
  assert.deepEqual(t.files[0][1].map(row=>row.seq),[1])
  assert.equal(t.local().endedAt,undefined)
  const retry=t.get('retry-save').onclick(),again=t.get('retry-save').onclick()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(t.get('retry-save').disabled,true)
  assert.deepEqual(attempts,[1,2,2])
  gate.resolve()
  await Promise.all([retry,again])
  assert.deepEqual(attempts,[1,2,2,3,4])
  assert.deepEqual(t.rows.map(r=>r.seq),[1,2,3,4])
  assert.equal(t.local().seq,4)
  const ack=t.holdContinue(),resume=t.get('continue').onclick()
  const acknowledge=await ack
  t.emit('studio:flushed',{request:t.commands.at(-1).request})
  assert.equal(t.get('drawer').open,true)
  acknowledge();await resume
  assert.equal(t.get('drawer').open,false)
  await t.connect()
  assert.equal(t.local().ack,4)
  assert.deepEqual(t.requests.find(r=>r.route==='steps').body.rows.map(r=>r.seq),[1,2,3,4])
})

test('本机保存失败期间到达的回执不会越过未写步骤或把场次提前封存',async()=>{
  const gate=Promise.withResolvers(),sent=Promise.withResolvers()
  let failure=true
  const t=await phone({append:(meta,row)=>{if (row.seq===2&&failure) throw Error('暂时不可写')},
    request:(route,body,respond)=>{if(route==='steps'&&body.rows[0].seq===1){sent.resolve();return gate.promise.then(respond)}}})
  t.event(1);await sent.promise
  t.event(2);await t.js('saving')
  gate.resolve();await t.js('uploading.catch(()=>{})')
  await t.get('finish').onclick()
  assert.equal(t.local().seq,1)
  assert.equal(t.local().endedAt,undefined)
  assert.equal(t.requests.some(r=>r.route==='finish'),false)
  failure=false
  await t.get('retry-save').onclick();await t.js('uploading')
  assert.equal(t.local().seq,2)
  assert.equal(t.local().ack,2)
  assert.deepEqual(t.rows.map(r=>r.seq),[1,2])
})

test('离线切换不会先停录，仍能继续保存当前 Demo',async()=>{
  const t=await phone()
  t.offline();t.get('drawer').showModal()
  assert.equal(t.get('switch').disabled,true)
  await t.switchDemo();await t.get('continue').onclick()
  assert.equal(t.recording(),true)
  assert.equal(t.get('drawer').open,false)
  assert.equal(t.commands.length,0)
  assert.equal(t.switches().length,0)
  t.event(3);await t.js('saving')
  assert.equal(t.rows[0].event.demoKey,'a')
})

test('结束时等待采集器最后一步和在途回执落盘，封存期间切后台不再启动上传',async()=>{
  const sent=Promise.withResolvers(),ack=Promise.withResolvers(),sealing=Promise.withResolvers(),commit=Promise.withResolvers()
  const t=await phone({
    onStop:emit=>emit('studio:event',{event:{type:'activate',at:102}}),
    request:(route,body,respond)=>{
      if (route==='steps') {sent.resolve();return ack.promise.then(respond)}
      if (route==='finish') return {id:session.sessionId,committed:true,count:body.lastSeq}
    },
    save:meta=>{if(meta.endedAt){sealing.resolve();return commit.promise}}
  })
  t.event(101);await sent.promise
  const end=t.get('finish').onclick()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(t.local().seq,2)
  assert.equal(t.local().endedAt,undefined)
  ack.resolve();await sealing.promise
  assert.equal(t.local().ack,1)
  t.emit('studio:visibility',{visibility:{hidden:true}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(t.requests.filter(r=>r.route==='steps').length,1)
  commit.resolve();await end
  const finish=t.requests.find(r=>r.route==='finish').body
  assert.equal(finish.lastSeq,2)
  assert.deepEqual(finish.rows.map(r=>r.seq),[2])
  assert.equal(t.local(),undefined)
})

test('切换意图写入失败先修复本机，未经研究员重试不会发出切换请求',async()=>{
  let fail=true
  const t=await phone({save:meta=>{if(meta.pendingSwitch&&fail){fail=false;throw Error('写入失败')}}})
  await t.switchDemo()
  const id=t.js('active.pendingSwitch.switchId')
  assert.equal(t.switches().length,0)
  await t.get('retry-save').onclick()
  assert.equal(t.local().pendingSwitch.switchId,id)
  t.offline();await t.connect()
  assert.equal(t.switches().length,0)
  assert.equal(t.recording(),false)
  await t.get('switch').onclick()
  assert.equal(t.switches()[0].switchId,id)
  assert.equal(t.local().demoId,'b')
})

for (const delivered of [false,true]) test('切换'+(delivered?'丢失回执':'请求未送达')+'时保持暂停，重连复用原 switchId',async()=>{
  let first=true
  const t=await phone({request:(route,body,respond)=>{
    if (route==='switch'&&first) {
      first=false
      if (delivered) respond()
      throw Error('断线')
    }
  }})
  await t.switchDemo()
  const pending=t.local().pendingSwitch
  assert.ok(pending.switchId)
  t.offline()
  assert.equal(t.get('continue').disabled,true)
  assert.equal(t.get('finish').disabled,true)
  await t.get('continue').onclick()
  let prevented=false
  t.get('drawer').oncancel({preventDefault(){prevented=true}})
  assert.equal(prevented,true)
  assert.equal(t.get('drawer').open,true)
  assert.equal(t.recording(),false)
  t.event(123)
  await t.connect()
  assert.equal(t.switches().length,1)
  assert.equal(t.recording(),false)
  await t.get('switch').onclick()
  assert.deepEqual(t.switches().map(r=>r.switchId),[pending.switchId,pending.switchId])
  assert.equal(t.local().pendingSwitch,null)
  assert.equal(t.local().demoId,'b')
  assert.equal(t.local().seq,1)
  assert.equal(t.rows[0].event.type,'switch')
  t.ready();t.event(124);await t.js('uploading')
  assert.deepEqual(t.rows.map(r=>[r.seq,r.event.demoKey]),[[1,'b'],[2,'b']])
})

test('切换回执错配、分界写入失败都不挂载新 Demo，保留原 ID 重试',async()=>{
  let first=true,failWrite=true
  const t=await phone({request:(route,body,respond)=>{
    if(route==='switch'&&first){first=false;const result=respond();result.meta.switchId='wrong';return result}
  },append:()=>{if(failWrite){failWrite=false;throw Error('不可写')}}})
  await t.switchDemo()
  assert.match(t.get('drawer-status').textContent,/回执/)
  await t.switchDemo()
  assert.match(t.get('drawer-status').textContent,/暂存失败/)
  assert.equal(t.local().demoId,'a')
  assert.equal(t.js('active.demoId'),'a')
  assert.equal(t.rows.length,0)
  await t.switchDemo()
  assert.equal(new Set(t.switches().map(r=>r.switchId)).size,1)
  assert.equal(t.switches().length,3)
  assert.equal(t.local().demoId,'b')
  assert.equal(t.rows.length,1)
})

test('未决切换的离线副本只导出已有步骤，原草稿可继续，重启后复用原 ID',async()=>{
  const draft={...session,seq:1,pendingSwitch:{switchId:'same-id',lastSeq:1,at:111,demoId:'b'}}
  const t=await phone({draft,rows:[{seq:1,event:{type:'activate',demoKey:'a'}}]})
  t.offline();await t.card().at(-1).onclick()
  const [meta,rows]=t.files[0]
  assert.notEqual(meta.sessionId,draft.sessionId)
  assert.equal(rows.length,1)
  assert.equal(meta.demos.length,1)
  assert.deepEqual(t.local(),draft)
  await t.connect()
  assert.match(t.card()[1].textContent,/继续/)
  await t.card()[1].onclick()
  assert.equal(t.switches()[0].switchId,'same-id')
  assert.deepEqual(t.rows.map(r=>r.seq),[1,2])
  assert.equal(t.local().endedAt,undefined)
})

test('导出、取消或下载失败不封存未结束草稿，已结束录制沿用原 ID 与结束时间',async()=>{
  const t=await phone({draft:session})
  await t.card().at(-1).onclick()
  assert.notEqual(t.files[0][0].sessionId,session.sessionId)
  assert.deepEqual(t.local(),session)
  t.downloadFailure(Error('下载失败'))
  await t.card().at(-1).onclick()
  assert.deepEqual(t.local(),session)
  assert.match(t.get('message').textContent,/下载失败/)
  await t.card()[1].onclick()
  assert.equal(t.js('active.sessionId'),session.sessionId)
  t.ready();t.offline();await t.get('finish').onclick()
  t.downloadFailure(null)
  await t.card().at(-1).onclick()
  const file=t.files.at(-1)
  assert.equal(file[0].sessionId,session.sessionId)
  assert.equal(file[3],t.local().endedAt)
})

test('采集器收到恢复命令后先启动采集，再回传相同的请求 ID',()=>{
  const handlers={},states=[],control='https://control.invalid'
  let recording=false
  const parent={postMessage:({type,request})=>states.push([type,request,recording])}
  vm.runInNewContext(read('demo-bridge.js'),{
    window:{},parent,navigator:{userAgent:''},addEventListener:(name,fn)=>handlers[name]=fn,
    document:{currentScript:{dataset:{control,session:'test',demo:'a'}},documentElement:{style:{}},addEventListener:(name,fn)=>handlers[name]=fn},
    StudioRecorder:{installRecorder:()=>({setRecording:value=>{recording=value}})}
  })
  handlers.DOMContentLoaded()
  const send=(type,request)=>handlers.message({source:parent,origin:control,data:{type,request,stop:true,sessionId:'test',demoId:'a'}})
  send('studio:flush','one');send('studio:continue','two')
  assert.deepEqual(states,[['studio:ready',undefined,true],['studio:flushed','one',false],['studio:continued','two',true]])
})

test('IndexedDB 重试相同内容不覆盖后续元数据，内容冲突则拒绝整笔事务',async()=>{
  let prior,meta,added=0
  const db={transaction(){
    let get,aborted=false
    const tx={abort(){aborted=true},objectStore(name){
      if (name==='sessions') return {put:m=>{meta=m}}
      return {get:()=>get={result:prior},add:row=>{prior=row;added++}}
    }}
    queueMicrotask(()=>{get.onsuccess();if (aborted) tx.onabort();else tx.oncomplete()})
    return tx
  }}
  const wal=vm.runInNewContext(read('wal.js')+'\n;MobileWAL',{indexedDB:{open(){
    const req={result:db};queueMicrotask(()=>req.onsuccess());return req
  }}})
  const row={seq:1,event:{type:'activate',target:'first'},step:{anchor:{path:[1,2]}}}
  await wal.append({...session,seq:1},row)
  meta={...meta,seq:2,ack:2}
  await wal.append({...session,seq:1},{...row,event:{target:'first',type:'activate'}})
  assert.equal(added,1)
  assert.equal(meta.ack,2)
  await assert.rejects(wal.append(session,{...row,step:{anchor:{path:[1,3]}}}),/冲突/)
  assert.equal(added,1)
  assert.equal(meta.ack,2)
})
