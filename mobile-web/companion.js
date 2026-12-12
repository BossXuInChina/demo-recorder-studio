'use strict'
const $=id=>document.getElementById(id)
const viewport=document.querySelector('meta[name=viewport]'), originalViewport=viewport.content
let ctx, active, frame, events, online=false, ready=false, wake, busy=false, saving=Promise.resolve(), uploading, operations=Promise.resolve()
const flushes=new Map(), drafts=new Map()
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
function render() {
  const waiting=[...drafts.values()].filter(d=>d!==active)
  $('connection').textContent=waiting.length?'待回传 '+waiting.length+' 场':online?'已连 Mac':'断线暂存中'
  $('connection').classList.toggle('online',online)
  $('start').disabled=!online||busy||!$('demos').value||!!ctx?.activeSession
  $('queue').hidden=!waiting.length
  $('pending').replaceChildren(...waiting.map(d=>{
    const card=document.createElement('article'); card.className='pending'
    const title=document.createElement('strong'); title.textContent=d.title+' · '+d.seq+' 步'; card.append(title)
    const action=(label,fn)=>{const b=document.createElement('button'); b.textContent=label;b.onclick=()=>act(fn);card.append(b)}
    if (!d.endedAt) action('继续未完成的录制',()=>resume(d))
    action('重新同步到 Mac',()=>finishDraft(d))
    action('导出 .drsession 文件',()=>exportFile(d))
    return card
  }))
  if (active) $('progress').textContent=active.title+' · 本机 '+active.seq+' 步，Mac 已确认 '+active.ack+' 步'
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
      if (cmd.type==='flush') {await flush(false);await pump()}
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
function persist(work) {
  saving=saving.then(work)
  saving.catch(e=>message('本机暂存失败：'+e.message))
  return saving
}
function save(m) { const copy=structuredClone(m); return persist(()=>MobileWAL.save(copy)) }
function addRow(m,row) {
  m.seq=row.seq
  const copy=structuredClone(m)
  persist(()=>MobileWAL.append(copy,row))
}
function showFrame(m,url) {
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
  await save(m);showFrame(m,r.demoMountUrl)
}
async function resume(m) {
  if (m.pendingSwitch) return completeSwitch(m)
  const r=await api('/api/sessions/'+m.sessionId+'/resume',{})
  showFrame(m,r.demoMountUrl)
}
function toFrame(type,data={}) {
  frame?.contentWindow.postMessage({type,sessionId:active.sessionId,demoId:active.demoId,...data},ctx.demoOrigin)
}
function flush(stop) {
  if (!ready) return Promise.reject(Error('原型尚未就绪，请稍后重试。'))
  const request=uuid()
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{flushes.delete(request);reject(Error('尚未收到原型的收尾确认，请重试。'))},3500)
    flushes.set(request,()=>{clearTimeout(timer);resolve()});toFrame('studio:flush',{request,stop})
  }).then(()=>saving)
}
addEventListener('message',({origin,source,data})=>{
  if (!active||origin!==ctx.demoOrigin||source!==frame?.contentWindow||data?.sessionId!==active.sessionId||data.demoId!==active.demoId) return
  const m=active
  switch(data.type) {
    case 'studio:ready':ready=true;viewport.content=originalViewport;break
    case 'studio:focus-guard':viewport.content=data.locked?originalViewport+', maximum-scale=1':originalViewport;break
    case 'studio:flushed':{const done=flushes.get(data.request);flushes.delete(data.request);done?.();break}
    case 'studio:event':
      addRow(m,{seq:m.seq+1,event:{...data.event,demoKey:m.demoId,demoName:m.demos.find(r=>r.id===m.demoId).alias},step:data.step??null})
      void pump().catch(()=>{});render();break
    case 'studio:interruption':
      m.interruptions.push(data.interruption);void save(m);break
    case 'studio:visibility':if(data.visibility.hidden) void pump().catch(()=>{});break
  }
})
async function pump() {
  if (uploading) return uploading
  const m=active
  if (!m||!online||m.pendingSwitch||m.endedAt||m.seq<=m.ack) return
  uploading=(async()=>{
    while (m.ack<m.seq && online && !m.pendingSwitch) {
      await saving
      const rows=await MobileWAL.rows(m.sessionId,m.ack,128)
      if (!rows.length) break
      const result=await api('/api/sessions/'+m.sessionId+'/steps',{rows,interruptions:m.interruptions})
      if (result.ackSeq<=m.ack || result.ackSeq>m.seq) throw Error('Mac 的序号回执无效。')
      m.ack=result.ackSeq;await save(m);render()
    }
  })()
  try {await uploading} finally {uploading=null}
}
async function switchDemo(id) {
  const m=active
  if (!m||!id||id===m.demoId) return
  if (!m.pendingSwitch) {
    await flush(true)
    await uploading?.catch(()=>{})
    m.pendingSwitch={switchId:uuid(),demoId:id,lastSeq:m.seq,at:Date.now()}
    await save(m)
  }
  await completeSwitch(m)
}
async function completeSwitch(m,mount=true) {
  const rows=await MobileWAL.rows(m.sessionId,m.ack)
  const r=await api('/api/sessions/'+m.sessionId+'/switch',{...m.pendingSwitch,rows,interruptions:m.interruptions})
  Object.assign(m,{demos:r.meta.demos,demoId:r.meta.demoId,pendingSwitch:null,ack:r.boundary.seq})
  addRow(m,r.boundary);await saving
  if (mount) { $('drawer').close();showFrame(m,r.demoMountUrl) }
}
function hideFrame() {
  $('drawer').close();frame?.remove();frame=null;active=null;ready=false
  $('stage').hidden=true;$('prep').hidden=false;viewport.content=originalViewport;wake?.release().catch(()=>{});render()
}
async function seal(m) {
  if (!m.endedAt) {m.endedAt=Date.now();await save(m)}
}
async function finishDraft(m) {
  if (m.pendingSwitch) await completeSwitch(m,false)
  await seal(m)
  await uploading?.catch(()=>{})
  const rows=await MobileWAL.rows(m.sessionId,m.ack)
  const result=await api('/api/sessions/'+m.sessionId+'/finish',{rows,lastSeq:m.seq,interruptions:m.interruptions,endedAt:m.endedAt})
  if (!result.committed||result.id!==m.sessionId||result.count!==m.seq) throw Error('尚未收到完整的入库回执。')
  await MobileWAL.remove(m.sessionId);drafts.delete(m.sessionId)
  await bootstrap();message('已入库「'+result.title+'」，共 '+result.count+' 步。')
}
async function end(next) {
  const m=active
  if (!m.pendingSwitch) await flush(true)
  await seal(m);hideFrame()
  if (!online) {message('访谈已保存在本机，连接 Mac 后自动回传。');return}
  await finishDraft(m)
  if (next) await start(m.demos[0].id)
}
async function exportFile(m) {
  await seal(m)
  const rows=await MobileWAL.rows(m.sessionId), meta={...m,demos:[...m.demos]}
  if (m.pendingSwitch) {
    rows.push(switchBoundary(m,m.pendingSwitch))
    const target=m.catalog.find(d=>d.id===m.pendingSwitch.demoId)
    if (!meta.demos.some(d=>d.id===target.id)) meta.demos.push(target)
  }
  const file=sessionZip(meta,rows,m.interruptions,m.endedAt)
  const url=URL.createObjectURL(file), a=document.createElement('a')
  a.href=url;a.download=m.title.replace(/[\\/:*?"<>|]/g,'-')+'.drsession'
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000)
  render()
}
$('start').onclick=()=>act(()=>start())
$('switch').onclick=()=>act(()=>switchDemo($('switch-demo').value))
$('finish').onclick=()=>act(()=>end(false));$('next').onclick=()=>act(()=>end(true))
$('continue').onclick=()=>{$('drawer').close();if(active&&!active.pendingSwitch)toFrame('studio:continue')}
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
