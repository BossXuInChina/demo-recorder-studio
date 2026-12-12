'use strict'
const $=id=>document.getElementById(id)
const viewport=document.querySelector('meta[name=viewport]'), originalViewport=viewport.content
let ctx, active, frame, events, online=false, ready=false, wake, busy=false, saving=Promise.resolve(), uploading, operations=Promise.resolve()
const replies=new Map(), drafts=new Map(), writes=[]
let captured=0, writing=false, writeFailure, paused=false, stopRequest, settling=false
const uuid=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),(v,i)=>{
  const n=i===6?(v&15)|64:i===8?(v&63)|128:v
  return ([4,6,8,10].includes(i)?'-':'')+n.toString(16).padStart(2,'0')
}).join('')
function message(value) { $('message').textContent=value; $('drawer-status').textContent=value }
async function api(url,body) {
  const options={cache:'no-store'}
  if (body!==undefined) Object.assign(options,{method:'POST',headers:{'X-Studio-Request':'companion','Content-Type':'application/json'},body:JSON.stringify(body)})
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),20000)
  let response,data
  try { response=await fetch(url,{...options,signal:abort.signal}); data=await response.json() }
  catch { throw Error('暂时无法连接 Mac。请检查网络，已暂存的访谈可重新同步。') }
  finally { clearTimeout(timer) }
  if (!response.ok) throw Error(data.error||'Mac 未确认本次请求。')
  return data
}
function choices(select,items,selected) {
  select.replaceChildren(...items.map(r=>new Option(r.alias,r.id)))
  if (items.some(r=>r.id===selected)) select.value=selected
}
function renderRecording() {
  if (!active) return
  const pending=active.pendingSwitch, locked=busy||!!writeFailure
  $('progress').textContent=active.title+' · 已采集 '+captured+' 步，本机已保存 '+active.seq+' 步，Mac 已确认 '+active.ack+' 步'
  $('dot').classList.toggle('paused',paused)
  $('dot').ariaLabel=(paused?'录制暂停':'录制中')+'，长按打开研究员操作'
  const notice=$('pause-reason')
  notice.hidden=!paused&&online
  const explanation=writeFailure?'录制已暂停。本机暂存失败，请勿刷新或关闭页面。请检查可用空间后重试。'
    :pending?'录制已暂停，等待确认切换。'+(busy?'正在处理，请稍候。':online?'请重试切换，确认后将打开新 Demo。':'请在重新连接 Mac 后重试切换。')
    :paused?'录制已暂停。'+(busy?'正在处理，请稍候。':'点击「继续录制」可恢复当前 Demo。')
    :'已断开连接。当前 Demo 仍可在本机录制，重新连接 Mac 后才能切换。'
  if (notice.textContent!==explanation) notice.textContent=explanation
  $('retry-save').hidden=!writeFailure
  $('retry-save').disabled=busy||writing
  $('export-saved').hidden=(!writeFailure&&!pending)||!active.seq
  $('export-saved').disabled=busy||writing
  if (!$('export-saved').hidden) $('export-saved').textContent='导出已保存的 '+active.seq+' 步（副本）'
  $('switch-demo').disabled=locked||!online||!!pending
  $('switch').disabled=locked||!online||!ready
  $('switch').textContent=pending?'重试切换':'切换 Demo'
  $('finish').disabled=$('continue').disabled=locked||!!pending||!ready
  $('next').disabled=$('finish').disabled||!online
}
function render() {
  const waiting=[...drafts.values()].filter(d=>d!==active)
  $('connection').textContent=waiting.length?'待回传 '+waiting.length+' 场':online?'已连 Mac':'断线暂存中'
  $('connection').classList.toggle('online',online)
  $('start').disabled=!online||busy||!$('demos').value||!!ctx?.activeSession
  $('queue').hidden=!waiting.length
  $('pending').replaceChildren(...waiting.map(d=>{
    const card=document.createElement('article'); card.className='pending'
    const title=document.createElement('strong'); title.textContent=d.title+' · '+d.seq+' 步'; card.append(title)
    const action=(label,fn,network=true)=>{const b=document.createElement('button'); b.textContent=label;b.disabled=busy||(network&&!online);b.onclick=()=>act(fn);card.append(b)}
    if (!d.endedAt) action(d.pendingSwitch?'确认切换并继续录制':'继续未完成的录制',()=>resume(d))
    action(d.endedAt?'重新同步到 Mac':'结束并回传',()=>finishDraft(d))
    action(d.endedAt&&!d.pendingSwitch?'导出 .drsession 文件':'导出草稿副本（.drsession）',()=>exportFile(d),false)
    return card
  }))
  renderRecording()
}
function act(work) {
  const run=operations.then(async()=>{busy=true; render(); try {await work()} finally {busy=false;render()}})
  operations=run.catch(e=>message(e.message))
  return operations
}
async function bootstrap() {
  const next=await api('/api/bootstrap')
  const prior=ctx,selected=$('demos').value
  ctx=next
  $('room').textContent=(ctx.room?.name||'快速录制区')+' · '+ctx.deviceCode+' '+ctx.platform
  const demos=ctx.demos.filter(r=>r.available!==false)
  choices($('demos'),demos,selected)
  $('demo-guide').hidden=!!demos.length
  $('demos').hidden=!demos.length
  if (!$('title').value||$('title').value===prior?.suggestedTitle) $('title').value=ctx.suggestedTitle
  render()
}
function connect() {
  events=new EventSource('/api/events?key='+ctx.eventsKey)
  events.onopen=()=>{online=true;render();act(async()=>{
    await bootstrap()
    // A lost start response can leave a registered empty session on the Mac.
    if (ctx.activeSession&&!drafts.has(ctx.activeSession)) {
      const r=await api('/api/sessions/'+ctx.activeSession+'/resume',{})
      const m={...r.meta,seq:0,ack:0,interruptions:[]}
      for (const row of r.rows||[]) {m.seq=row.seq;await MobileWAL.append(m,row)}
      m.ack=m.seq; m.interruptions=r.interruptions||[]
      await MobileWAL.save(m);drafts.set(m.sessionId,m)
    }
    for (const d of drafts.values()) if (d.endedAt) await finishDraft(d)
    await pump()
  })}
  events.onerror=()=>{online=false;render()}
  events.onmessage=({data})=>{const cmd=JSON.parse(data)
    act(async()=>{
      if (cmd.type==='roomUpdated') {await bootstrap();return}
      if (cmd.type==='start') {if (!active&&!ctx.activeSession) await start(cmd.demoId);return}
      if (!cmd.sessionId) return
      if (!active) {
        const draft=drafts.get(cmd.sessionId)
        if (draft && (cmd.type==='stop'||cmd.type==='nextParticipant')) {
          await finishDraft(draft)
          if (cmd.type==='nextParticipant') await start(draft.demos[0].id)
        }
        return
      }
      if (active.sessionId!==cmd.sessionId) return
      if (cmd.type==='flush') {
        await requestCollector('studio:flush','studio:flushed',{stop:false})
        await saved();await pump()
      }
      if (cmd.type==='switchDemo') await switchDemo(cmd.demoId)
      if (cmd.type==='stop'||cmd.type==='nextParticipant') await end(cmd.type==='nextParticipant')
    })
  }
}
async function holdWake() {
  if (active && !document.hidden && !wake && navigator.wakeLock) {
    try {const lock=await navigator.wakeLock.request('screen');wake=lock;lock.addEventListener('release',()=>{if(wake===lock)wake=null})
      if (!active) await lock.release()
    } catch {}
  }
}
// Only a completed IndexedDB transaction advances m.seq. A failed item stays
// at the head, including events posted just before the collector stopped.
function enqueue(m,row) {
  writes.push({m,meta:structuredClone({...m,seq:captured}),row})
  if (!writing&&!writeFailure) drain()
}
function drain() {
  writing=true
  saving=(async()=>{
    try {
      while (writes.length) {
        const {m,meta,row}=writes[0]
        if (row) {await MobileWAL.append(meta,row);m.seq=row.seq}
        else await MobileWAL.save(meta)
        writes.shift()
      }
    } catch (error) {
      writeFailure=error
      message('本机暂存失败：'+error.message)
      void pause().catch(()=>{})
    } finally {
      writing=false
      renderRecording()
    }
  })()
}
async function saved() {
  do {await saving} while (writing)
  if (writeFailure) throw Error('本机暂存失败：'+writeFailure.message)
}
async function retrySave() {
  if (!writeFailure||writing) return
  await pause()
  writeFailure=null
  drain()
  await saved()
  message('本机暂存已恢复。')
  void pump().catch(()=>{})
}
function showFrame(m,url) {
  captured=m.seq;paused=false;stopRequest=null;message('')
  active=m;drafts.set(m.sessionId,m);ready=false;viewport.content=originalViewport
  frame?.remove(); frame=document.createElement('iframe')
  frame.title=m.demos.find(d=>d.id===m.demoId)?.alias||'录制原型'
  frame.setAttribute('sandbox','allow-scripts allow-same-origin allow-forms')
  frame.referrerPolicy='no-referrer'; frame.src=url
  $('stage').prepend(frame);$('stage').hidden=false;$('prep').hidden=true
  choices($('switch-demo'),m.catalog,m.demoId);holdWake();render()
}
async function start(demoId) {
  const r=await api('/api/sessions/start',{demoId:demoId||$('demos').value,title:$('title').value,
    roomId:ctx.roomId,device:StudioRecorder.deviceProfile(),startedAt:Date.now()})
  const m={...r.meta,seq:0,ack:0,interruptions:[]}
  ctx.activeSession=m.sessionId
  drafts.set(m.sessionId,m)
  await MobileWAL.save(m);showFrame(m,r.demoMountUrl)
}
async function resume(m) {
  if (m.pendingSwitch) return completeSwitch(m)
  const r=await api('/api/sessions/'+m.sessionId+'/resume',{})
  if (r.meta?.demoId!==m.demoId||r.meta.sessionId!==m.sessionId||!r.demoMountUrl) throw Error('Mac 上的录制状态已变更，请先核对场次。')
  await MobileWAL.save(m)
  showFrame(m,r.demoMountUrl)
}
function toFrame(type,data={}) {
  frame?.contentWindow.postMessage({type,sessionId:active.sessionId,demoId:active.demoId,...data},ctx.demoOrigin)
}
function requestCollector(type,reply,data={}) {
  if (!ready) return Promise.reject(Error('原型尚未就绪，请稍后重试。'))
  const request=uuid()
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{replies.delete(request);reject(Error('尚未收到原型的操作确认，请重试。'))},3500)
    replies.set(request,{reply,done(){clearTimeout(timer);replies.delete(request);resolve()}})
    toFrame(type,{...data,request})
  })
}
function pause() {
  paused=true
  renderRecording()
  if (!$('drawer').open) $('drawer').showModal?.()
  if (!stopRequest) {
    const request=requestCollector('studio:flush','studio:flushed',{stop:true})
    stopRequest=request
    request.catch(()=>{if(stopRequest===request)stopRequest=null})
  }
  return stopRequest
}
async function settleRecording(commit) {
  // The stop reply follows the collector's final events. Block new uploads
  // until any in-flight receipt has reached disk and the transition commits.
  await pause()
  settling=true
  try {
    await saved()
    await uploading?.catch(()=>{})
    await saved()
    await commit()
  } finally {settling=false}
}
async function continueRecording() {
  if (!active||active.pendingSwitch||writeFailure) return
  if (paused) {
    await pause()
    await saved()
    stopRequest=null
    try { await requestCollector('studio:continue','studio:continued') }
    catch (error) {void pause().catch(()=>{});throw error}
    if (writeFailure||stopRequest) return
    paused=false
  }
  message('')
  $('drawer').close()
}
addEventListener('message',({origin,source,data})=>{
  if (!active||origin!==ctx.demoOrigin||source!==frame?.contentWindow||data?.sessionId!==active.sessionId||data.demoId!==active.demoId) return
  const m=active
  switch(data.type) {
    case 'studio:ready':
      ready=true;viewport.content=originalViewport
      if (paused) {stopRequest=null;void pause().catch(()=>{})}
      renderRecording();break
    case 'studio:focus-guard':viewport.content=data.locked?originalViewport+', maximum-scale=1':originalViewport;break
    case 'studio:continued':
    case 'studio:flushed':{const reply=replies.get(data.request);if(reply?.reply===data.type)reply.done();break}
    case 'studio:event':
      if (settling||m.pendingSwitch||m.endedAt) break
      enqueue(m,{seq:++captured,event:{...data.event,demoKey:m.demoId,demoName:m.demos.find(r=>r.id===m.demoId).alias},step:data.step??null})
      void pump().catch(()=>{});renderRecording();break
    case 'studio:interruption':
      if (!settling&&!m.pendingSwitch&&!m.endedAt) {m.interruptions.push(data.interruption);enqueue(m)}
      break
    case 'studio:visibility':if(data.visibility.hidden) void pump().catch(()=>{});break
  }
})
async function pump() {
  if (uploading) return uploading
  const m=active
  if (!m||!online||settling||m.pendingSwitch||m.endedAt||writeFailure||captured<=m.ack) return
  uploading=(async()=>{
    while (m.ack<captured&&online&&!settling&&!m.pendingSwitch&&!m.endedAt) {
      await saved()
      const rows=await MobileWAL.rows(m.sessionId,m.ack,128)
      if (!rows.length) break
      const result=await api('/api/sessions/'+m.sessionId+'/steps',{rows,interruptions:m.interruptions})
      if (!Number.isSafeInteger(result.ackSeq)||result.ackSeq<=m.ack||result.ackSeq>rows.at(-1).seq||result.ackSeq>m.seq) throw Error('Mac 的序号回执无效。')
      m.ack=result.ackSeq;enqueue(m);await saved();renderRecording()
    }
  })()
  try {await uploading} finally {uploading=null}
}
async function switchDemo(id) {
  const m=active
  if (!m) return
  if (!online) throw Error('切换 Demo 需要连接 Mac。')
  if (!m.pendingSwitch) {
    if (!id||id===m.demoId) return
    await settleRecording(async()=>{
      if (!online) throw Error('未发送切换请求，可继续录制当前 Demo。')
      m.pendingSwitch={switchId:uuid(),demoId:id,lastSeq:m.seq,at:Date.now()}
      $('switch-demo').value=id
      enqueue(m);await saved()
    })
  }
  await completeSwitch(m)
}
async function completeSwitch(m,mount=true) {
  const change=m.pendingSwitch
  if (m===active) await saved()
  if (!online) throw Error('重新连接 Mac 后，请重试切换。')
  const rows=await MobileWAL.rows(m.sessionId,m.ack)
  const {meta,boundary,demoMountUrl}=await api('/api/sessions/'+m.sessionId+'/switch',{...change,rows,interruptions:m.interruptions})
  if (meta?.sessionId!==m.sessionId||meta.switchId!==change.switchId||meta.demoId!==change.demoId||
      !meta.demos?.some(d=>d.id===change.demoId)||!demoMountUrl||change.lastSeq!==m.seq||
      boundary?.seq!==change.lastSeq+1||boundary.event?.type!=='switch'||boundary.event.at!==change.at||
      boundary.event.fromDemoKey!==m.demoId||boundary.event.demoKey!==change.demoId) {
    throw Error('Mac 的切换回执与本次请求不符，请重试切换。')
  }
  // Keep the original switchId in memory and on disk until both the boundary
  // and the target Demo have committed together. The host replays its receipt.
  const next={...m,demos:meta.demos,demoId:meta.demoId,pendingSwitch:null,seq:boundary.seq,ack:boundary.seq}
  try {await MobileWAL.append(next,boundary)}
  catch (error) {throw Error('Mac 已确认切换，但本机暂存失败，请重试切换。'+error.message)}
  Object.assign(m,next)
  if (mount) { $('drawer').close();showFrame(m,demoMountUrl) }
}
function hideFrame() {
  $('drawer').close();frame?.remove();frame=null;active=null;ready=false
  $('stage').hidden=true;$('prep').hidden=false;viewport.content=originalViewport;wake?.release().catch(()=>{});render()
}
async function seal(m) {
  if (!m.endedAt) {
    const endedAt=Date.now()
    await MobileWAL.save({...m,endedAt})
    m.endedAt=endedAt
  }
}
async function finishDraft(m) {
  if (m.pendingSwitch) await completeSwitch(m,false)
  await seal(m)
  const rows=await MobileWAL.rows(m.sessionId,m.ack)
  const result=await api('/api/sessions/'+m.sessionId+'/finish',{rows,lastSeq:m.seq,interruptions:m.interruptions,endedAt:m.endedAt})
  if (!result.committed||result.id!==m.sessionId||result.count!==m.seq) throw Error('尚未收到完整的入库回执。')
  await MobileWAL.remove(m.sessionId);drafts.delete(m.sessionId)
  await bootstrap();message('已入库「'+result.title+'」，共 '+result.count+' 步。')
}
async function end(next) {
  const m=active
  if (!m||m.pendingSwitch) throw Error('请先确认 Demo 切换。')
  await settleRecording(()=>seal(m))
  hideFrame()
  if (!online) {message('访谈已保存在本机，连接 Mac 后自动回传。');return}
  await finishDraft(m)
  if (next) await start(m.demos[0].id)
}
async function exportFile(m) {
  const rows=m.seq?await MobileWAL.rows(m.sessionId,0,m.seq):[]
  if (rows.length!==m.seq||rows.some((row,i)=>row.seq!==i+1)) throw Error('本机已保存的步骤不完整，请保留当前页面并重试。')
  // A snapshot must not seal the resumable draft or reserve its final ID.
  // An unconfirmed switch has no durable step to include.
  const copy=!m.endedAt||!!m.pendingSwitch
  const meta=copy?{...m,sessionId:uuid(),title:m.title+'（草稿副本）',endedAt:Date.now(),pendingSwitch:null}:m
  const file=sessionZip(meta,rows,m.interruptions,meta.endedAt)
  const url=URL.createObjectURL(file), a=document.createElement('a')
  a.href=url;a.download=meta.title.replace(/[\\/:*?"<>|]/g,'-')+'.drsession'
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000)
  render()
}
$('start').onclick=()=>act(()=>start())
$('switch').onclick=()=>act(()=>switchDemo($('switch-demo').value))
$('finish').onclick=()=>act(()=>end(false));$('next').onclick=()=>act(()=>end(true))
$('retry-save').onclick=()=>act(retrySave)
$('export-saved').onclick=()=>act(()=>exportFile(active))
$('continue').onclick=()=>{
  if (!busy&&!paused&&!active?.pendingSwitch) {message('');return $('drawer').close()}
  return act(continueRecording)
}
$('drawer').oncancel=e=>{if(paused||busy)e.preventDefault()}
let press,point
const dot=$('dot')
dot.oncontextmenu=e=>e.preventDefault()
const drawer=()=>{navigator.vibrate?.(25);render();$('drawer').showModal()}
dot.onpointerdown=e=>{
  point={x:e.clientX,y:e.clientY,rect:dot.getBoundingClientRect()};dot.setPointerCapture(e.pointerId)
  press=setTimeout(drawer,1500)
}
dot.onpointermove=e=>{
  if(!point)return
  const dx=e.clientX-point.x,dy=e.clientY-point.y
  if(Math.hypot(dx,dy)<6)return
  clearTimeout(press)
  dot.style.left='clamp(env(safe-area-inset-left), '+(point.rect.left+dx)+'px, calc(100vw - 44px - env(safe-area-inset-right)))'
  dot.style.top='clamp(env(safe-area-inset-top), '+(point.rect.top+dy)+'px, calc(100dvh - 44px - env(safe-area-inset-bottom)))'
}
dot.onlostpointercapture=dot.onpointercancel=dot.onpointerup=()=>{clearTimeout(press);point=null}
dot.onkeydown=e=>{if(e.key==='Enter')drawer()}
document.addEventListener('visibilitychange',()=>{if(document.hidden)wake?.release().catch(()=>{});else holdWake()})
;(async()=>{for (const m of await MobileWAL.list()) drafts.set(m.sessionId,m);render();await bootstrap();connect()})().catch(e=>message(e.message))
