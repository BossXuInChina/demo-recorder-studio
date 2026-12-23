// This offscreen document owns the stream. The service worker can sleep without
// losing the timebase or the encoder. Raw frames never go to MediaRecorder.
import {now,fit,matches,contentBox,ratioFits,sensitive,worker} from './common.js'
import * as db from './db.js'
import {TabHistory,tabAction} from './tabs.js'
import {acrossTabs,matchesSite} from './sites.js'

const video = document.querySelector('video')
const canvas = () => document.createElement('canvas')
const still = canvas(), pen = still.getContext('2d',{alpha:false})
let view,output
let phase='idle', take, owner, stream, recorder, part, doc, layout, latest, press, deferred, pendingEdit, deadline
let lastHeartbeat=0, validAfter=0, wallStart=0, observedFrame=-1, fresh=false, writesFailed=false
let lastPage, arrival, reason='', frameTime=0, lastVideoAt=0, gapStart, oldMasks=[]
let bitmap, epoch=0, activation=0, switched=false, returning=false, aligningAt
let pendingTab,streamTab,authTab,recovering=false,sampling=false,nextSample=0
const family=new Set(), sites=new Set(), leases=new Set(), tabs=new TabHistory()
const approved=origin=>sites.has(origin) || owner?.scope==='mixed' && matchesSite(sites,origin)
const inScope=(id,origin)=>family.has(id) || acrossTabs(owner?.scope) && approved(origin)
// Auto can expand only along a recorded tab or a verified business link.
// A global Chrome host permission is never itself a recording decision.
const canVisit=(id,origin)=>approved(origin) || owner?.scope==='auto' && family.has(id) && !!origin
const canInclude=()=>owner?.scope==='mixed' || owner?.scope==='auto'
function updateTabs(list) {
  if (!owner?.follow || !list) return
  tabs.order=list.filter(t=>approved(t.origin) && inScope(t.tabId,t.origin)).map(t=>t.tabId)
}
const pending = new Set()
const pages = new Map()
const nameGraceMs=4000
const currentMs = (at=now()) => part ? part.from + Math.max(0,at-wallStart) : take?.ms || 0
const state = () => ({phase,tabId:owner?.tabId,windowId:owner?.windowId,scope:owner?.scope,privacy:owner?.privacy,follow:owner?.follow,cast:owner?.cast,ended:owner?.ended,epoch,
  id:take?.id,count:take?.count || 0,ms:currentMs(),reason,ready:!!latest,pendingTab,authTab,
  sampled:!!(owner?.quiet && owner.cast),withVideo:take?.withVideo})
function setPhase(value,note='') {
  phase=value; reason=note
  const clearTab=pendingTab
  pendingTab=undefined
  worker('badge',{phase:phase==='recording' && !latest ? 'starting' : phase,clearTab}).catch(()=>{})
}
function track(promise) {
  const work = promise.catch(()=>{
    writesFailed=true
    if (['recording','starting','waiting','switching'].includes(phase)) pause('本地写入失败，请停止并导出已保存的部分')
  }).finally(()=>pending.delete(work))
  pending.add(work)
  return work
}
function persist() {
  if (!take) return
  if (part) { take.ms=currentMs(); part.duration=take.ms-part.from }
  take.reason=reason
  track(db.save(structuredClone(take)))
}
function endAlignment() {
  if (!aligningAt) return
  const delay=Math.max(0,now()-aligningAt)
  take.gaps.at(-1).duration+=delay
  take.ms+=delay
  aligningAt=null
}
function closeClip() {
  finishEdit(now())
  endAlignment()
  if (!part) return
  if (owner.follow) part.lastTabState=tabs.states.length-1
  const r = recorder, finished=view
  part.duration = Math.max(1,now()-wallStart)
  take.ms=part.from+part.duration
  recorder=part=view=output=null
  if (!r) return
  track(new Promise(resolve=>{
    r.onstop=()=>{
      r.stream.getTracks().forEach(t=>t.stop())
      finished.width=finished.height=2
      resolve()
    }
    r.stop()
  }))
}
function releaseStream() {
  stream?.getTracks().forEach(t=>t.stop())
  stream=streamTab=null
  video.srcObject=null
}
function parkStream() {
  if (stream) stream.getVideoTracks()[0].enabled=false
  video.srcObject=null
}
function detach(park=false) {
  clearTimeout(deadline)
  epoch++
  bitmap?.close()
  bitmap=null
  if (park && owner?.quiet) parkStream()
  else releaseStream()
  doc=layout=latest=press=deferred=null
  still.width=2
  fresh=false
  oldMasks=[]
}
function pause(note='录制已暂停',outside=false) {
  if (!take || phase==='saved' || phase==='paused' || phase==='stopping') return
  closeClip()
  gapStart=null
  detach(outside)
  returning=recovering=false
  authTab=undefined
  setPhase(outside ? 'outside' : 'paused',note)
  persist()
}
function createTake() {
  take={id:crypto.randomUUID(),startedAt:now(),count:0,ms:0,sizes:[],clips:[],gaps:[],privacy:owner.privacy,withVideo:owner.withVideo}
  if (owner.follow) {
    take.tabStates=tabs.states
    take.scope=owner.scope
  }
}
// Auth is a reversible hold, not a general pause. Clear everything awaiting
// an image before closing the clip so the dialog cannot complete a step.
function protectLogin(tabId) {
  if (owner?.scope!=='auto') return pause('检测到登录页或敏感表单，画面已停采')
  if (!['starting','recording','waiting','switching','outside','auth'].includes(phase)) return
  if (phase==='auth' && authTab===tabId) return
  if (!take) createTake()
  family.add(tabId)
  owner.grant=null
  pendingEdit=press=deferred=null
  closeClip()
  gapStart=null
  detach(true)
  activation=0
  returning=false
  authTab=tabId
  setPhase('auth','登录期间不保存画面和操作。回到业务页面后自动继续。')
  persist()
}
async function acquire(streamId) {
  const input=await navigator.mediaDevices.getUserMedia({
    audio:false, video:{mandatory:{chromeMediaSource:'tab',chromeMediaSourceId:streamId,maxWidth:1920,maxHeight:1440,maxFrameRate:24}}
  })
  await input.getVideoTracks()[0].applyConstraints({resizeMode:{exact:"none"},width:{max:1920},height:{max:1440},frameRate:{max:24}}).catch(()=>{})
  return input
}
function connect(input,tabId) {
  stream=input
  streamTab=tabId
  input.getVideoTracks()[0].onended=()=>{
    if (stream!==input) return
    releaseStream()
    if (owner.tabId!==tabId || !['recording','waiting'].includes(phase)) return
    if (!owner.follow) return pause('浏览器已结束画面共享')
    owner.ended=true
    depart()
    worker('locate',{windowId:owner.windowId}).catch(()=>{})
  }
  video.srcObject=input
}
async function openStream(m) {
  if (!['design','strict'].includes(m.privacy) || take && take.privacy!==m.privacy)
    return {error:'本场访谈的隐私保护模式已锁定'}
  if (m.op==='start' ? phase!=='idle' : !['paused','outside'].includes(phase) || !canInclude() && !inScope(m.tabId,m.origin) ||
      owner.windowId!==m.windowId || owner.scope!==m.scope || !m.follow && !sites.has(m.origin))
    return {error:'请在本次访谈的业务页签中继续'}
  if (writesFailed) return {error:'请先导出已保存的部分'}
  const retrySample=m.quiet && m.op==='resume' && !m.streamId && owner?.cast && owner.tabId===m.tabId
  const input=m.auth || retrySample ? null : await acquire(m.streamId)
  switched=!!take && (owner.tabId!==m.tabId || owner.origin!==m.origin)
  owner={tabId:m.tabId,windowId:m.windowId,origin:m.origin,scope:m.scope,privacy:m.privacy,follow:m.follow,cast:!!retrySample,quiet:m.quiet,withVideo:take?.withVideo ?? (m.withVideo!==false)}
  owner.grant={rules:m.rules,leases:m.leases}
  owner.list=m.list
  returning=recovering=false
  epoch++
  activation=0
  setPhase('starting','正在核对业务页面')
  if (m.auth) {protectLogin(m.tabId);return state()}
  deadline=setTimeout(cancelStart,8000)
  if (input) {
    connect(input,m.tabId)
    await video.play()
  }
  return {ok:true}
}
// One tab at a time can keep the full-rate stream. Switching quality is
// explicit, preserves the current document and doesn't add a user action.
async function upgrade(m) {
  if (phase!=='recording' || !owner.quiet || !owner.cast || owner.tabId!==m.tabId)
    return {error:'当前页面已切换'}
  const input=await acquire(m.streamId)
  if (m.epoch!==epoch || phase!=='recording' || owner.tabId!==m.tabId) {
    input.getTracks().forEach(t=>t.stop())
    return {error:'当前页面已切换'}
  }
  closeClip()
  releaseStream()
  epoch++
  owner.cast=false
  bitmap?.close()
  bitmap=latest=press=deferred=null
  lastVideoAt=now()
  validAfter=lastVideoAt+140
  connect(input,m.tabId)
  await video.play()
  return state()
}
// Stop reading the old canvas immediately. Wait for the service worker to
// verify the foreground tab, recording scope, document and permissions.
function depart() {
  if (!owner?.follow || !['recording','waiting'].includes(phase)) return
  closeClip()
  gapStart ??= now()
  detach(true)
  setPhase('switching','正在核对新页签')
  persist()
  deadline=setTimeout(()=>pause('未能接续业务页签，请在业务页确认后继续'),15000)
}
function switchTab(m) {
  if (!(phase==='switching' || phase==='outside' && acrossTabs(owner?.scope) || phase==='auth' && owner?.scope==='auto') ||
      !inScope(m.tabId,m.origin) || !canVisit(m.tabId,m.origin) || owner.windowId!==m.windowId)
    return {error:'当前页签未获授权'}
  returning=phase==='outside'
  recovering=phase==='auth'
  authTab=undefined
  switched=owner.tabId!==m.tabId
  activation=0
  const reuse=owner.quiet && stream && streamTab===m.tabId && stream.active
  owner={...owner,tabId:m.tabId,origin:m.origin,cast:!reuse,ended:false,list:m.list}
  epoch++
  clearTimeout(deadline)
  deadline=setTimeout(()=>pause('接续超时，请检查业务页面后继续'),15000)
  setPhase('waiting','正在接续业务页签')
  return state()
}
// Use the actual observation time for sampled tabs. Never label a replay of
// the previous bitmap as a newly acquired frame.
async function sampleFrame() {
  if (sampling || !doc || !layout || now()<Math.max(nextSample,validAfter,deferred?.after || 0)) return
  sampling=true
  const ticket={tabId:owner.tabId,windowId:owner.windowId,epoch,documentId:doc}
  const expected=layout.v
  nextSample=now()+535
  try {
    const response=await worker('sample',ticket)
    if (epoch!==ticket.epoch || phase!=='recording' || doc!==ticket.documentId) return
    if (response?.denied) {
      pause('Chrome 未允许采集此页。点「继续录制」重试。如仍受限，请检查网站访问权并手动点击扩展图标。')
      worker('prompt',{tabId:ticket.tabId,epoch}).catch(()=>{})
      return
    }
    if (!response?.data || response.revision!==expected.revision || !matches(layout?.v,expected)) return
    await pixels({...ticket,...response})
  } finally {sampling=false}
}
async function pixels(m) {
  if (phase!=='recording' || !owner?.cast || m.epoch!==epoch || m.tabId!==owner.tabId) return
  const bytes=Uint8Array.fromBase64 ? Uint8Array.fromBase64(m.data) : Uint8Array.from(atob(m.data),c=>c.charCodeAt(0))
  const frame=await createImageBitmap(new Blob([bytes],{type:'image/png'}))
  if (m.epoch!==epoch || phase!=='recording' || owner.quiet &&
    (m.revision!==layout?.v.revision || m.observedAt<validAfter)) {frame.close();return}
  bitmap?.close()
  bitmap=frame
  if (owner.quiet) {
    try {guardedDraw(m.observedAt)} finally {bitmap=null;frame.close()}
    return true
  }
  fresh=true
  tick()
  return true
}
function cancelStart() {
  if (phase==='starting') {
    if (take) pause('未能继续，请检查业务页')
    else {detach();setPhase('idle')}
  }
  return state()
}
function startClip() {
  endAlignment()
  wallStart=now()
  if (!take.withVideo) {
    part={id:null,from:take.ms,duration:0}
    worker('badge',{phase:'recording'}).catch(()=>{})
    return
  }
  // Keep one fixed encoder size per clip. Resizes are contained inside it.
  // Never resize a previous clip's canvas while the encoder is draining.
  const [w,h] = fit(still.width,still.height,1920,1200)
  view=canvas()
  view.width=w;view.height=h
  output=view.getContext('2d',{alpha:false})
  const id=take.clips.length
  // Do not reserve an ID from a future tab for an entry with no actual
  // frames. Associate it only once this exact document has a video.
  if (deferred?.doc===doc) {
    deferred.step.clip=id
    track(db.putStep(deferred.step))
  }
  const channel=view.captureStream(24)
  const r=new MediaRecorder(channel,{mimeType:'video/webm;codecs=vp8',videoBitsPerSecond:4500000})
  let n=0
  r.ondataavailable=e=>{ if(e.data.size) track(db.chunk(id,n++,e.data)) }
  r.onerror=()=>pause('视频编码中断，已保存部分仍可导出')
  part={id,from:take.ms,duration:0,width:w,height:h,startedAt:wallStart}
  if (owner.quiet) part.capture=owner.cast?'sample':'tab'
  if (owner.follow) part.tabState=tabs.states.length-1
  take.clips.push(part)
  recorder=r
  r.start(1000)
  // A quiet page can get exactly one verified frame before the next login.
  // Present it after start, and make sure the encoder sees the canvas once
  // its listener is active. Only the already guarded canvas is consulted.
  const present=()=>{
    if (recorder!==r || r.state!=='recording') return
    channel.getVideoTracks()[0].requestFrame?.()
    paintVideo()
  }
  present()
  setTimeout(present,100)
  worker('badge',{phase:'recording'}).catch(()=>{})
  persist()
}
function paintVideo() {
  const ratio=Math.min(view.width/still.width,view.height/still.height)
  const w=Math.round(still.width*ratio),h=Math.round(still.height*ratio)
  output.fillStyle='#191b18'
  output.fillRect(0,0,view.width,view.height)
  output.drawImage(still,Math.floor((view.width-w)/2),Math.floor((view.height-h)/2),w,h)
}
// Refuse stale geometry while Chromium is still delivering the previous
// surface. Only the padding predicted by the viewport is checked.
const probe = canvas()
probe.width=16; probe.height=1
const sample=probe.getContext('2d',{willReadFrequently:true})
function validPadding(box) {
  const {x,y}=box
  if (x<6 && y<6) return true
  const w=video.videoWidth,h=video.videoHeight
  if (x>=6) {
    sample.drawImage(video,x-5,0,2,h,0,0,8,1)
    sample.drawImage(video,w-x+3,0,2,h,8,0,8,1)
  } else {
    sample.drawImage(video,0,y-5,w,2,0,0,8,1)
    sample.drawImage(video,0,h-y+3,w,2,8,0,8,1)
  }
  return sample.getImageData(0,0,16,1).data.every((x,i)=>i%4===3 || x<=18)
}
function guardedDraw(observedAt=now()) {
  if (phase!=='recording' || !layout || now()<validAfter || now()-lastHeartbeat>1200) return
  const src=owner.cast ? bitmap : video
  if (!src || !owner.cast && (!video.videoWidth || video.readyState<2)) return
  const {v,masks} = layout
  const box=owner.cast ? {x:0,y:0,w:src.width,h:src.height} : contentBox(video.videoWidth,video.videoHeight,v)
  if (!ratioFits(box.w,box.h,v) || !validPadding(box)) { latest=null;return }
  const [w,h] = fit(box.w,box.h,1920,1440)
  if (still.width!==w || still.height!==h) {still.width=w;still.height=h}
  pen.drawImage(src,box.x,box.y,box.w,box.h,0,0,w,h)
  if (owner.privacy==='strict') {
    pen.fillStyle='#393a37'
    // Retain recent rectangles during scroll/animation because DOM geometry
    // and the video compositor may arrive in adjacent frames.
    oldMasks=oldMasks.filter(group=>group.until>now())
    for (const [x,y,r,b] of masks.concat(...oldMasks.map(g=>g.rects))) pen.fillRect(Math.floor(x*w/v.w),Math.floor(y*h/v.h),Math.ceil(r*w/v.w)+1,Math.ceil(b*h/v.h)+1)
  }
  latest={v,doc,wall:observedAt,w,h,sampled:owner.quiet && owner.cast}
  if (!part) startClip()
  else if (recorder) paintVideo()
  lastVideoAt=now()
  if (deferred && latest.wall>=deferred.after) {
    const job=deferred
    deferred=null
    if (matches(job.v,v) && job.doc===doc) attachShot(job.step,freeze())
  }
}
function tick() {
  if (phase!=='recording') return
  if (now()-lastHeartbeat>2100) {pause('页面连接中断，录制已暂停');return}
  if (now()-lastVideoAt>5000) {pause('画面尺寸无法核对或视频流中断，请恢复正常窗口后继续');return}
  if (owner.quiet && owner.cast) {
    sampleFrame().catch(()=>{})
    return
  }
  const frames=video.getVideoPlaybackQuality().totalVideoFrames
  if (frames!==observedFrame) {fresh=true;observedFrame=frames}
  if (!fresh && !deferred && latest && now()-frameTime<350) return
  frameTime=now();fresh=false
  try { guardedDraw() } catch { pause('画面处理失败，请停止并检查已保存的部分') }
}
function nextFrame() {
  fresh=true
  video.requestVideoFrameCallback(nextFrame)
}
video.requestVideoFrameCallback(nextFrame)
setInterval(tick,45)
// Credential dialogs can disappear without navigating (SPA). During this
// hold only request a foreground and credential-presence check.
setInterval(()=>{if (phase==='auth') worker('locate',{windowId:owner.windowId}).catch(()=>{})},550)
setInterval(()=>{if (phase==='recording') persist()},2000)
function freeze() {
  if (!latest || latest.doc!==doc || !matches(latest.v,layout?.v) || now()-latest.wall>950) return null
  // toBlob snapshots the current bitmap before returning. Never defer reading
  // the canvas until after an unrelated event has modified it.
  if (pending.size>24) return null
  return {...latest,png:new Promise(resolve=>still.toBlob(resolve,'image/png'))}
}
let compressor,serial=0
const jobs=new Map()
function fallback() {
  compressor?.terminate()
  compressor=null
  for (const finish of [...jobs.values()]) finish()
}
function optimize(blob) {
  return new Promise(resolve=>{
    const id=++serial
    const timeout=setTimeout(fallback,15000)
    jobs.set(id,(result=blob)=>{clearTimeout(timeout);jobs.delete(id);resolve(result)})
    try {
      if (!compressor) {
        compressor=new Worker('compress.js',{type:'module'})
        compressor.onmessage=({data})=>jobs.get(data.id)?.(data.blob)
        compressor.onerror=compressor.onmessageerror=fallback
      }
      compressor.postMessage({id,blob})
    } catch {fallback()}
  })
}
function attachShot(step,source) {
  if (!source) return
  track(source.png.then(async blob=>{
    if (!blob?.size) return
    const stored=await optimize(blob)
    const hash=await crypto.subtle.digest('SHA-256',await stored.arrayBuffer())
    const key=Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')
    const image={width:source.w,height:source.h,offset:source.wall-step.wall,key,originalBytes:blob.size,bytes:stored.size}
    if (source.sampled) image.sampled=true
    // An asynchronous title can complete after PNG compression. Keep the
    // same entry for both writes so neither loses the other one's metadata.
    step.image=image
    return db.putShot(step,stored)
  }))
}
function identity(key,label) {
  key=owner.origin+'|'+key
  if (!pages.has(key)) pages.set(key,pages.size+1)
  const id=pages.get(key)
  const pageId='page-'+id.toString(36).padStart(7,'0')
  if (owner.privacy==='design' && label?.view)
    return {pageId,view:label.view,pageSource:label.pageSource}
  return {pageId,view:'页面 '+id,pageSource:'route'}
}
function destination(page) {
  return {nextView:page.view,nextPageId:page.pageId,nextPageSource:page.pageSource,result:'进入'+page.view}
}
function enterPage(m,navigated) {
  const page=identity(m.page,m.label)
  arrival=owner.privacy==='design' ? {at:m.at,firstState:tabs.states.length,entries:[]} : null
  const change=owner.follow ? tabs.enter(owner.tabId,page.view,currentMs(),returning,!!arrival) : undefined
  if (lastPage && (navigated || lastPage.pageId!==page.pageId)) {
    const target=change ? tabAction(change) : m.changed ? '页面导航' : '进入页面'
    step({type:'navigate',target,via:'unknown'},m.v,page,m.at,change)
  } else lastPage=page
}
function refreshName(m) {
  if (owner.privacy!=='design' || !m.label?.view || !lastPage ||
      m.label.view===lastPage.view && m.label.pageSource===lastPage.pageSource) return
  const page=identity(m.page,m.label)
  if (page.pageId!==lastPage.pageId) return
  // Late-rendered headings can finish the current arrival. Once the user
  // has acted on a named page, changes only affect subsequent operations.
  if (arrival && m.at-arrival.at>nameGraceMs) arrival=null
  if (owner.follow) tabs.rename(owner.tabId,page.view,currentMs(),arrival?.firstState)
  for (const entry of arrival?.entries || []) {
    Object.assign(entry.event,entry.event.type==='navigate' ? destination(page) : page)
    track(db.putStep(entry))
  }
  lastPage=page
  persist()
}
// Preserve the time of the first input, but take the picture after painting.
// Only a frame from this document, before the next action, can be used.
function finishEdit(until) {
  const job=pendingEdit
  pendingEdit=null
  if (!job || job.doc!==doc || !matches(job.v,latest?.v) ||
      latest.wall<job.step.wall || latest.wall>until) return
  attachShot(job.step,freeze())
}
function step(e,v,target,at,transition) {
  if (e.type==='navigate' || e.type==='scroll') pendingEdit=null
  else finishEdit(at)
  deferred=null
  if (take.count>=30000) {pause('已达单次 30000 步上限，请导出');return}
  const {pressAt,...action}=e
  const ms=Math.max(0,currentMs(Math.min(at,now())))
  const event={result:'',...action,...target,viewportW:v.w,viewportH:v.h,at:take.startedAt+ms}
  if (e.type==='navigate' && lastPage) {
    Object.assign(event,lastPage,destination(target))
  }
  lastPage=target
  const entry={index:take.count++,event,ms,wall:at,clip:part?.id ?? null,dpr:v.dpr,scale:v.scale}
  if (owner.follow) {
    entry.tab=tabs.number(owner.tabId)
    entry.tabState=tabs.states.length-1
    if (transition) entry.transition=transition
  }
  if (aligningAt && e.type==='navigate') entry.gap=take.gaps.length-1
  if (arrival && e.type!=='navigate' && (target.pageSource!=='route' || at-arrival.at>nameGraceMs)) arrival=null
  arrival?.entries.push(entry)
  track(db.putStep(entry))
  if (e.type==='navigate') deferred={step:entry,v,doc,arrival:!part,after:now()+180}
  else if (e.type==='input' && owner.privacy==='design') pendingEdit={step:entry,v,doc}
  else if (e.type==='activate' || e.type==='drag') {
    const candidate=pressAt ? press : freeze()
    if (candidate && candidate.doc===doc && matches(v,candidate.v) && (!pressAt || Math.abs(candidate.at-pressAt)<100)) attachShot(entry,candidate)
    press=null
  } else if (matches(latest?.v,v)) attachShot(entry,freeze())
  persist()
}
function onLayout(m) {
  lastHeartbeat=now()
  if (m.blocked || !m.v?.w || !m.v?.h || m.v.scale!==1 || m.masks.length>600) {
    pause('页面已隐藏、含敏感表单或缩放方式不支持，画面已停采')
    return
  }
  const resize=!matches(m.v,layout?.v)
  if (resize || JSON.stringify(m.masks)!==JSON.stringify(layout.masks)) {
    if (resize) oldMasks=[]
    else if (layout.masks.length) oldMasks.push({until:now()+180,rects:layout.masks})
    latest=null
    if (resize) {
      press=pendingEdit=null
      // Chrome can change the capture scale or animate a sharing notice into
      // the viewport on attachment. Only a pending document entry may follow
      // that resize. A press, action or route change cancels the entry.
      if (deferred?.arrival && deferred.doc===doc && !m.changed) {
        deferred.v=m.v
        deferred.after=now()+140
        const entry=deferred.step
        Object.assign(entry.event,{viewportW:m.v.w,viewportH:m.v.h})
        Object.assign(entry,{dpr:m.v.dpr,scale:m.v.scale})
      } else deferred=null
      take.sizes.push({at:currentMs(),...m.v})
      validAfter=now()+100
    }
    fresh=true
  }
  layout={v:m.v,masks:m.masks}
  if (m.changed) enterPage(m,true)
  else if (m.op==='scene') refreshName(m)
}
function leaving() {
  if (phase!=='recording') return
  closeClip()
  gapStart=now()
  epoch++
  bitmap?.close()
  bitmap=null
  if (owner.quiet) parkStream()
  activation=0
  latest=doc=press=layout=deferred=null
  setPhase('waiting','等待业务页面加载')
  persist()
  deadline=setTimeout(()=>pause('页面切换超时，请核对后继续'),12000)
}
function page(m,sender) {
  if (!owner || sender.tab?.id!==owner.tabId || sender.frameId!==0 || sender.origin!==owner.origin ||
      !sender.documentId || (sender.documentLifecycle!=='active' && m.op!=='leaving')) return {ok:false}
  if (m.op==='hello' && ['starting','waiting'].includes(phase)) {
    if (m.privacy!==owner.privacy) return {error:'页面的隐私保护模式与访谈不一致，请重试'}
    if (sensitive(sender.url) || m.blocked) return {error:'请避开登录及敏感页面'}
    const reload=phase==='waiting'
    clearTimeout(deadline)
    if (!take) createTake()
    family.add(owner.tabId)
    if (owner.scope==='auto') sites.add(owner.origin)
    if (owner.grant) {
      for (const rule of owner.grant.rules) sites.add(rule)
      for (const pattern of owner.grant.leases) leases.add(pattern)
      owner.grant=null
    }
    if (owner.follow) {
      updateTabs(owner.list)
      owner.list=null
    }
    if (reload && gapStart) {
      // Retain the elapsed full-document navigation in the visit timeline.
      // The gap has no video and is not a user pause.
      aligningAt=now()
      const duration=Math.max(0,aligningAt-gapStart)
      take.gaps.push({from:take.ms,duration,reason:switched?'tab-switch':'document-change'})
      take.ms+=duration
      gapStart=null
    }
    doc=sender.documentId
    if (owner.quiet && !owner.cast && stream && !video.srcObject) {
      stream.getVideoTracks()[0].enabled=true
      video.srcObject=stream
      video.play().catch(()=>{if (doc===sender.documentId) pause('无法恢复页签视频，请在本页点继续录制')})
    }
    setPhase('recording')
    lastVideoAt=now()
    onLayout(m)
    if (phase==='recording') {
      enterPage(m,reload && !recovering || switched)
      switched=returning=recovering=false
      persist()
    }
    return {ok:phase==='recording'}
  }
  if (phase!=='recording' || sender.documentId!==doc) return {ok:false}
  if (sensitive(sender.url) || m.auth) {protectLogin(owner.tabId);return {ok:false}}
  if (m.op==='scene') onLayout(m)
  if (m.op==='leaving') leaving()
  if (m.op==='hidden') {
    if (owner.follow) {
      depart()
      worker('locate',{windowId:owner.windowId}).catch(()=>{})
    } else pause('标签页被隐藏，画面已停采')
  }
  if (m.op==='press' || m.op==='step' && m.event.type==='activate') activation=now()
  if (m.op==='press' || m.op==='editEnd') finishEdit(m.at)
  if (m.op==='press') {
    deferred=null
    const shot=freeze()
    press=shot && matches(m.v,shot.v) ? {...shot,at:m.at} : null
  }
  if (m.op==='step') step(m.event,m.v,lastPage,m.at)
  return {ok:phase==='recording'}
}
async function command(m) {
  if (m.epoch!==undefined && m.epoch!==epoch) return {stale:true}
  if (m.op==='access') {
    const sameWindow=m.windowId===owner?.windowId
    return {related:sameWindow && inScope(m.tabId,m.origin),approved:canVisit(m.tabId,m.origin),
      canInclude:sameWindow && canInclude() && !!m.origin}
  }
  if (m.op==='visited') return [...sites]
  if (m.op==='notice' && phase==='outside' && owner?.scope==='mixed') {
    const previous=pendingTab
    pendingTab=family.has(m.tabId) ? m.tabId : undefined
    return {previous,pendingTab}
  }
  if (m.op==='grant' && phase==='outside' && owner?.scope==='mixed' &&
      m.windowId===owner.windowId && pendingTab===m.tabId && family.has(m.tabId)) {
    sites.add(m.origin)
    leases.add(m.pattern)
    return {ok:true}
  }
  if (m.op==='leases') return [...leases]
  if (m.op==='link') {
    if (owner?.follow && ['recording','switching','waiting','outside','auth'].includes(phase) && owner.windowId===m.windowId) {
      tabs.created.add(m.tabId)
      if (phase==='auth' ? m.navigation && authTab===m.parent :
        (owner.scope!=='auto' || m.navigation) && owner.tabId===m.parent && now()-activation<4000) family.add(m.tabId)
    }
    return
  }
  if (m.op==='forget') {
    if (m.tabId===streamTab) releaseStream()
    family.delete(m.tabId)
    tabs.forget(m.tabId,m.closed && ['recording','switching','waiting'].includes(phase))
    if (phase==='recording' && tabs.snapshot(currentMs())) persist()
    return
  }
  if (m.op==='roster' && phase==='recording' && owner?.follow && owner.windowId===m.windowId) {
    updateTabs(m.list)
    if (tabs.snapshot(currentMs())) persist()
  }
  if (m.op==='outside' && acrossTabs(owner?.scope) && ['switching','recording','waiting','auth'].includes(phase))
    pause('已停采。回到本窗口的录制范围内将自动继续。',true)
  if (m.op==='depart') depart()
  if (m.op==='switch') return switchTab(m)
  if (m.op==='pixels') return pixels(m)
  if (m.op==='upgrade') return upgrade(m)
  if (m.op==='auth') protectLogin(m.tabId)
  if (m.op==='failed') pause(m.reason)
  if (m.op==='start' || m.op==='resume') return openStream(m)
  if (m.op==='cancelStart') return cancelStart()
  if (m.op==='allowed') return {ok:m.origin===owner?.origin}
  if (m.op==='pause') pause()
  if (m.op==='committed' && doc && doc!==m.documentId) leaving()
  if (m.op==='closed') pause('原标签页已关闭，请停止并保存')
  if (m.op==='hidden') pause('已切换标签页，画面已停采')
  if (m.op==='protect') pause('已离开授权页面，画面已停采')
  if (m.op==='stop') {
    if (!take) return {error:'还没有开始录制'}
    closeClip()
    detach()
    setPhase('stopping')
    while (pending.size) await Promise.all([...pending])
    take.finished=true
    take.endedAt=now()
    setPhase('saved',writesFailed ? '写入中断，仅保留已成功写入的部分' : '')
    take.reason=reason
    try {await db.save(take)} catch { if (!await db.meta()) throw Error('本地存储不足，无法保存') }
  }
  return state()
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
  if (m.dest!=='engine' || sender.id!==chrome.runtime.id) return
  if (m.source==='page') {reply(page(m,sender));return}
  if (sender.tab || sender.url!==chrome.runtime.getURL('worker.js')) return
  command(m).then(reply,e=>reply({error:e.message}))
  return true
})
