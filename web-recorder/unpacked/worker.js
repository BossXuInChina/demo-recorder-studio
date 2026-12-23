import {engine,sensitive,sitePattern,webPage} from './common.js'
import {acrossTabs,automaticBuild,permissionsFor,recordingSites} from './sites.js'
import * as db from './db.js'

const root = chrome.runtime.getURL('')
const auto=automaticBuild(chrome.runtime.getManifest())
const live = async () => (await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length > 0
const current = async () => (await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0]
async function status() {
  if (await live()) {
    const s = await engine('state')
    if (s.phase !== 'idle') return s
  }
  const take = await db.meta()
  return take ? {phase:'saved',id:take.id,count:take.count,ms:take.ms,privacy:take.privacy,reason:take.finished ? take.reason : '录制意外中断，保留了已写入的部分'} : {phase:'idle'}
}
const badges = {recording:['REC','#b43d2b'],auth:['登','#27604f'],paused:['Ⅱ','#94632b'],outside:['待','#94632b'],switching:['…','#94632b'],waiting:['…','#94632b'],starting:['…','#625c52'],saved:['✓','#27604f']}
async function badge(phase) {
  const [text,color] = phase==='permission' ? ['授','#94632b'] : badges[phase] || ['','#383933']
  await chrome.action.setTitle({title:phase==='permission' ? '录制已停采，点击扩展可将此站加入本次录制' :
    phase==='auth' ? '登录中，画面和操作已停采。回到业务页自动继续' : chrome.runtime.getManifest().action.default_title})
  await chrome.action.setBadgeBackgroundColor({color})
  await chrome.action.setBadgeText({text})
}
async function credentials(tabId) {
  // During a hold only check whether a credential control is visible. No
  // action listeners or recorder are bound until the page is clear.
  const probe=()=>chrome.tabs.sendMessage(tabId,{op:'credentials'},{frameId:0})
  let result=await probe().catch(()=>null)
  if (!result) {
    await chrome.scripting.executeScript({target:{tabId},files:['content.js']})
    result=await probe()
  }
  return !result?.visible || result.auth
}
async function attach(tabId,privacy,scope,epoch) {
  const t = await chrome.tabs.get(tabId)
  if (scope==='auto' && t.active && webPage(t.url) && sensitive(t.url))
    return engine('auth',{epoch,tabId})
  if (!t.active || !t.url || sensitive(t.url)) throw Error('请回到已登录的业务页面')
  const [frame] = await chrome.scripting.executeScript({target:{tabId},files:['content.js']})
  const ack = await chrome.tabs.sendMessage(tabId,{op:'bind',privacy},{documentId:frame.documentId})
  if (scope==='auto' && ack?.auth) return engine('auth',{epoch,tabId})
  if (!ack?.ok) throw Error(ack?.error || '当前页面无法采集')
  return frame.documentId
}
async function checkTarget(id,allowLogin=false) {
  const t = await current()
  if (!t || t.id !== id || !webPage(t.url) || (!allowLogin && sensitive(t.url)) || t.incognito) throw Error('请在普通窗口已登录的业务页面开启')
  return t
}
// Only pass the identity and origin of ordinary, permitted tabs in this
// window. The offscreen document filters again against this take's grants.
async function roster(windowId,origin) {
  const visits=auto ? new Set([origin,...await engine('visited')]) : null
  const rows=await chrome.tabs.query({windowId})
  return rows.filter(t=>!t.incognito && t.url && !sensitive(t.url) && (!visits || visits.has(new URL(t.url).origin)))
    .sort((a,b)=>a.index-b.index).map(t=>({tabId:t.id,origin:new URL(t.url).origin}))
}
async function start({op,id,origin,withVideo,scope,privacy,leases=[],extra=''}) {
  const s = await status()
  if (!['site',auto?'auto':'mixed','linked','single'].includes(scope)) throw Error('请选择录制范围')
  if (!['design','strict'].includes(privacy) || op==='resume' && s.privacy!==privacy) throw Error('请核对本场访谈的隐私保护模式')
  const follow=scope!=='single'
  if (op === 'start' ? s.phase !== 'idle' : !['paused','outside'].includes(s.phase) || s.scope!==scope) throw Error('请核对当前录制状态和业务页签')
  const t = await checkTarget(id,scope==='auto')
  if (origin!==new URL(t.url).origin) throw Error('页面发生变化，请重新确认网站')
  const rules=recordingSites(origin,scope==='mixed' && op==='start' ? extra : '')
  const origins=follow ? permissionsFor(rules) : []
  if (follow && (!auto && !chrome.debugger || !await chrome.permissions.contains({origins})))
    throw Error('请允许访问所选网站，或缩小录制范围')
  if (leases.some(p=>auto || !origins.includes(p))) throw Error('网站授权已改变')
  if (op==='resume') {
    const {related,approved,canInclude}=await engine('access',{epoch:s.epoch,tabId:id,windowId:t.windowId,origin})
    if ((!related && !canInclude) || !follow && !approved) throw Error('请回到已授权的业务页签')
    if (s.phase==='outside') await engine('pause',{epoch:s.epoch})
  }
  if (!(await live())) await chrome.offscreen.createDocument({
    url:'engine.html',reasons:['USER_MEDIA','BLOBS'],justification:'本机处理业务页画面，按所选模式遮盖隐私区域并提取现场步骤图。'
  })
  try {
    const list=follow ? await roster(t.windowId,origin) : undefined
    const auth=scope==='auto' && (sensitive(t.url) || await credentials(id))
    let streamId
    if (!auth) {
      try {streamId=await chrome.tabCapture.getMediaStreamId({targetTabId:id})}
      catch (error) {
        // An automatically opened popup doesn't confer activeTab. A user
        // confirmation can retry the previous, already authorized source.
        if (!(auto && op==='resume' && s.sampled && id===s.tabId && /activeTab|not been invoked/i.test(error.message)))
          throw error
      }
    }
    const r = await engine(op,{tabId:id,windowId:t.windowId,origin,streamId,withVideo,scope,privacy,follow,rules,leases,list,quiet:auto,auth})
    if (r.error) throw Error(r.error)
    if (auth) return r
    await attach(id,privacy,scope)
    for (let i=0;i<55;i++) {
      const current=await engine('state')
      if (current.phase==='paused') throw Error(current.reason)
      if (current.ready || current.phase!=='recording') return current
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    return await status()
  } catch (error) {
    const s = await engine('cancelStart').catch(()=>({}))
    if (s.phase === 'idle') await chrome.offscreen.closeDocument().catch(()=>{})
    if (/activeTab|not been invoked/i.test(error.message)) throw Error('请手动点击工具栏上的扩展图标，再点「继续录制」')
    if (['NotAllowedError','NotReadableError','OverconstrainedError'].includes(error.name))
      throw Error('Chrome 未允许采集标签页画面，请检查当前页面或企业策略')
    throw error
  }
}
async function command(m) {
  if (m.op === 'status') {
    const s = await status()
    const t = await current()
    const site=t && webPage(t.url) && !t.incognito && (auto || !sensitive(t.url)) ? new URL(t.url) : null
    const canGrant=['idle','paused','outside'].includes(s.phase)
    const access=canGrant && s.phase!=='idle' && t ? await engine('access',{tabId:t.id,windowId:t.windowId,origin:site?.origin}) : {}
    const grantedOrigins=canGrant && chrome.debugger && !auto ? (await chrome.permissions.getAll()).origins : []
    return {...s,...access,activeId:t?.id,host:site?.host,origin:site?.origin,login:!!site && sensitive(t.url),grantedOrigins}
  }
  if (m.op==='upgrade' && auto) {
    const s=await status()
    const t=await checkTarget(m.id)
    if (s.phase!=='recording' || !s.sampled || s.tabId!==m.id || s.windowId!==t.windowId ||
        await credentials(t.id)) throw Error('请在正在录制的业务页操作')
    const streamId=await chrome.tabCapture.getMediaStreamId({targetTabId:t.id})
    const result=await engine('upgrade',{epoch:s.epoch,tabId:t.id,streamId})
    if (result?.stale || result?.error) throw Error('页面已切换，请在本页重试')
    return result
  }
  if (['start','resume'].includes(m.op)) return start(m)
  if (m.op === 'pause' && await live()) return engine('pause')
  if (m.op === 'stop' && await live()) {
    const res = await engine('stop')
    if (res.error) throw Error(res.error)
    await release()
    const leases=await engine('leases')
    if (leases.length) await chrome.permissions.remove({origins:leases}).catch(()=>{})
    await chrome.offscreen.closeDocument()
    await badge('saved')
  }
  if (m.op === 'remove') {
    const s = await status()
    if (s.phase !== 'saved' || s.id !== m.id) throw Error('会话已更新，请刷新')
    if (await live()) await chrome.offscreen.closeDocument()
    await db.clear()
    await badge('idle')
    return {phase:'idle'}
  }
  if (m.op === 'review' || m.op === 'stop') {
    if ((await status()).phase !== 'saved') throw Error('还没有可回放的访谈')
    await chrome.tabs.create({url:root+'review.html'})
    return {phase:'saved'}
  }
  return status()
}

let busy = false
chrome.runtime.onMessage.addListener((m,sender,answer)=>{
  if (m.dest !== 'worker' || sender.id !== chrome.runtime.id) return
  if (sender.url === root+'engine.html' && m.op === 'badge') {
    if (['outside','paused','stopping','idle','saved','switching'].includes(m.phase)) release()
    if (m.clearTab!=null) clearNotice(m.clearTab)
    badge(m.phase).then(()=>answer(true))
    return true
  }
  if (sender.url===root+'engine.html' && m.op==='locate') {
    schedule(m.windowId)
    answer(true)
    return
  }
  if (auto && sender.url===root+'engine.html' && m.op==='sample') {
    sample(m).then(answer,()=>answer(null))
    return true
  }
  if (auto && sender.url===root+'engine.html' && m.op==='prompt') {
    prompt(m).then(answer,()=>answer(false))
    return true
  }
  if (![root+'popup.html',root+'review.html'].includes(sender.url)) return
  const lock = m.op !== 'status'
  if (lock && busy) { answer({error:'正在处理，请稍候'}); return }
  if (lock) busy = true
  command(m).catch(e=>({error:String(e.message).replace(/https?:\/\/\S+/g,'当前网站')}))
    .then(answer).finally(()=>{if(lock) busy=false})
  return true
})

// captureVisibleTab addresses a window, not a tab. Check the foreground,
// document and credential status on BOTH sides of an asynchronous capture.
let foregroundVersion=0
async function sample({windowId,tabId,documentId,epoch}) {
  const ticket=foregroundVersion
  const verify=async()=>{
    const t=await chrome.tabs.get(tabId)
    if (t.windowId!==windowId || !t.active || t.incognito || t.pendingUrl ||
        t.status!=='complete' || sensitive(t.url) || !(await chrome.windows.get(windowId)).focused) return
    const check=await chrome.tabs.sendMessage(tabId,{op:'inspect'},{documentId})
    if (check?.ready && ticket===foregroundVersion) return check
  }
  const s=await engine('state')
  if (s.phase!=='recording' || !s.sampled || s.epoch!==epoch || s.tabId!==tabId || s.windowId!==windowId) return
  const before=await verify()
  if (!before) return
  const observedAt=Date.now()
  let url
  try {url=await chrome.tabs.captureVisibleTab(windowId,{format:'png'})}
  catch (error) {
    if (/permission|activeTab|not allowed|denied|disabled by/i.test(error.message) && await verify()) return {denied:true}
    return
  }
  const after=await verify()
  if (after && before.revision===after.revision && url.startsWith('data:image/png;base64,'))
    return {data:url.slice(url.indexOf(',')+1),revision:after.revision,observedAt}
}
async function prompt({epoch,tabId}) {
  const s=await activeState()
  if (s.epoch!==epoch || s.phase!=='paused' || s.tabId!==tabId || (await current())?.id!==tabId ||
      (await chrome.runtime.getContexts({contextTypes:['POPUP']})).length) return false
  await chrome.action.openPopup?.({windowId:s.windowId})
  return true
}

// Only the standard optional-host build uses debugger screencasting.
let cast, releasing=Promise.resolve()
function release() {
  const old=cast
  cast=null
  if (old) releasing=chrome.debugger.detach(old.target).catch(()=>{})
  return releasing
}
function failed(epoch,reason='页签画面无法接续，请在业务页点击继续录制') {
  return engine('failed',{epoch,reason}).catch(()=>{})
}
async function relay(s) {
  await release()
  const {tabId,epoch}=s
  const current=await engine('state')
  if (current.epoch!==epoch || current.phase!=='recording') return
  const session={target:{tabId},epoch}
  await chrome.debugger.attach(session.target,'1.3')
  cast=session
  try {
    const t=await chrome.tabs.get(tabId)
    if (!t.active || t.windowId!==s.windowId || !t.url || sensitive(t.url) ||
        !(await engine('allowed',{epoch,origin:new URL(t.url).origin})).ok) throw Error()
    await chrome.debugger.sendCommand(session.target,'Page.startScreencast',
      {format:'png',maxWidth:1920,maxHeight:1440,everyNthFrame:1})
  } catch {
    if (cast===session) await release()
    await failed(epoch)
  }
}
chrome.debugger?.onDetach.addListener(({tabId})=>{
  if (cast?.target.tabId!==tabId) return
  const {epoch}=cast
  cast=null
  // Closing the tab also detaches the debugger. Give the activation event
  // a chance to select a parent before treating this as a user cancellation.
  setTimeout(()=>failed(epoch,'浏览器已停止共享页签画面，请确认后继续'),300)
})
chrome.debugger?.onEvent.addListener(async (source,method,params)=>{
  const session=cast
  if (!session || method!=='Page.screencastFrame' || source.tabId!==session.target.tabId) return
  const {epoch}=session
  // Acknowledge after decoding, keeping the browser's in-flight frame limit.
  // Chain decodes so a slower older frame cannot replace a newer one.
  const forward=async()=>{
    if (cast!==session) return
    const result=await engine('pixels',{tabId:source.tabId,epoch,data:params.data})
    if (result?.error) throw Error()
    if (cast===session) await chrome.debugger.sendCommand(session.target,'Page.screencastFrameAck',{sessionId:params.sessionId})
  }
  session.tail=(session.tail || Promise.resolve()).then(forward).catch(async()=>{
    if (cast===session) {await release();await failed(epoch)}
  })
})
const activeState=async()=>await live() ? engine('state') : {}
const running=s=>['recording','waiting','switching','outside','auth'].includes(s.phase)
let serial=Promise.resolve()
// A native access signal is optional. The toolbar always provides an
// explicit way to include an extra host, including on Chrome 120–132.
async function clearNotice(tabId) {
  await chrome.permissions.removeHostAccessRequest?.({tabId}).catch(()=>{})
}
async function outside(s,target) {
  const next=await engine('outside',{epoch:s.epoch})
  if (next.phase!=='outside' || next.scope!=='mixed') return
  const tabId=target?.id
  if (next.pendingTab===tabId) return
  const notice=await engine('notice',{epoch:next.epoch,tabId})
  if (notice.previous!=null) await clearNotice(notice.previous)
  if (notice.stale || notice.phase) return
  if (notice.pendingTab==null) return badge('outside')
  await badge('permission')
  // Do not ask Chrome for a broader grant when only the recorder's
  // explicit port or host boundary is blocking an already readable tab.
  if (!target.url && chrome.permissions.addHostAccessRequest) {
    await chrome.permissions.addHostAccessRequest({tabId}).catch(()=>{})
    if ((await activeState()).pendingTab!==tabId) await clearNotice(tabId)
  }
}
// The popup handles its own request. A Chrome toolbar acceptance is valid
// only for the one pending foreground business tab and the exact new host.
chrome.permissions.onAdded.addListener(({origins})=>{
  if (!origins?.length) return
  serial=serial.then(async()=>{
    const s=await activeState()
    if (s.phase!=='outside' || s.pendingTab==null || busy ||
        (await chrome.runtime.getContexts({contextTypes:['POPUP']})).length) return
    const t=await current()
    if (t?.id!==s.pendingTab || t.windowId!==s.windowId || t.incognito ||
        !t.url || sensitive(t.url) || t.pendingUrl || t.status!=='complete') return
    const origin=new URL(t.url).origin,pattern=sitePattern(origin)
    if (!origins.includes(pattern) || !await chrome.permissions.contains({origins:[pattern]})) return
    const result=await engine('grant',{epoch:s.epoch,tabId:t.id,windowId:t.windowId,origin,pattern})
    if (result.ok) await reconcile(t.windowId)
  }).catch(()=>{})
})
function schedule(windowId) {
  // onActivated, onCreated, visibilitychange and onRemoved can arrive in
  // different orders. Re-read the actual foreground tab after they settle.
  serial=serial.then(()=>reconcile(windowId)).catch(()=>{})
}
async function reconcile(windowId) {
  let s=await activeState()
  if (!running(s) || s.windowId!==windowId) return
  let [t]=await chrome.tabs.query({active:true,windowId})
  if (!s.follow) {
    if (!t || t.id!==s.tabId) await engine('hidden',{epoch:s.epoch})
    return
  }
  if (!['switching','outside','auth'].includes(s.phase)) {
    if (t?.id===s.tabId) return
    s=await engine('depart',{epoch:s.epoch})
    if (s.phase!=='switching') return
  }
  await release()
  // Chrome may activate a tab before its URL is known or the old one closes.
  await new Promise(resolve=>setTimeout(resolve,100))
  ;[t]=await chrome.tabs.query({active:true,windowId})
  if (s.ended && await chrome.tabs.get(s.tabId).catch(()=>null))
    return failed(s.epoch,'浏览器已结束画面共享')
  if (!t || t.incognito) return failed(s.epoch,'已离开访谈窗口，录制已暂停')
  if (acrossTabs(s.scope) && !(await chrome.windows.get(windowId)).focused) return outside(s)
  const login=webPage(t.url) && sensitive(t.url)
  if (login && s.scope!=='auto') return engine('protect',{epoch:s.epoch})
  const origin=webPage(t.url) ? new URL(t.url).origin : null
  const {related,approved}=await engine('access',{epoch:s.epoch,tabId:t.id,windowId,origin})
  if (login && related && approved) return engine('auth',{epoch:s.epoch,tabId:t.id})
  if (t.status!=='complete' || t.pendingUrl) {
    if (acrossTabs(s.scope) && !approved) await outside(s)
    return
  }
  if (!related || !approved) {
    if (acrossTabs(s.scope)) return outside(s,related && (!t.url || origin) ? t : undefined)
    return failed(s.epoch,related?'新网站已暂停，请确认业务网站后继续':'已切到无关页签，请回到访谈页签后继续')
  }
  if (s.phase==='auth') {
    if (await credentials(t.id)) return
    // Avoid resuming in the gap between two stages of the login form.
    await new Promise(resolve=>setTimeout(resolve,240))
    const check=await chrome.tabs.get(t.id)
    if (!check.active || check.windowId!==windowId || check.status!=='complete' ||
        check.pendingUrl || check.url!==t.url || await credentials(t.id) ||
        !(await chrome.windows.get(windowId)).focused) return
  }
  const list=await roster(windowId,origin)
  const next=await engine('switch',{epoch:s.epoch,tabId:t.id,windowId,origin,list})
  if (next.phase==='waiting') await bindDocument(next)
}
async function bindDocument(s) {
  try {
    await attach(s.tabId,s.privacy,s.scope,s.epoch)
    if (s.cast && !auto) await relay(s)
  } catch {
    const t=await chrome.tabs.get(s.tabId).catch(()=>null)
    if (s.follow && !t?.active) return schedule(s.windowId)
    const stopped=await failed(s.epoch,'无法采集该页签，请检查网站许可、敏感表单或浏览器策略')
    if (auto && stopped?.phase==='paused' && t?.active && !sensitive(t.url))
      await prompt(stopped).catch(()=>{})
  }
}
chrome.tabs.onCreated.addListener(t=>{
  if (t.incognito || !auto && !chrome.debugger) return
  live().then(on=>on && engine('link',{tabId:t.id,parent:t.openerTabId,windowId:t.windowId})).catch(()=>{})
})
// openerTabId alone is also set on some manually created tabs. Auto needs
// evidence of a navigation from the page, even for rel=noopener. Only use
// Chrome's frame and tab IDs, never the navigation target's URL.
if (auto) chrome.webNavigation.onCreatedNavigationTarget.addListener(({sourceTabId,sourceFrameId,tabId})=>{
  if (sourceFrameId!==0) return
  activeState().then(async s=>{
    if (!running(s) || s.scope!=='auto' || (s.authTab ?? s.tabId)!==sourceTabId) return
    const t=await chrome.tabs.get(tabId)
    if (t.windowId!==s.windowId || t.incognito) return
    await engine('link',{tabId,parent:sourceTabId,windowId:t.windowId,navigation:true})
    if (t.active) schedule(t.windowId)
  }).catch(()=>{})
})
chrome.tabs.onActivated.addListener(({windowId})=>{foregroundVersion++;schedule(windowId)})
function forget(tabId,windowId,closed) {
  activeState().then(async s=>{
    if (windowId!==s.windowId) return
    await engine('forget',{tabId,closed})
    if (tabId!==s.tabId || !running(s)) return
    if (s.follow) schedule(windowId)
    else await engine('closed',{epoch:s.epoch})
  }).catch(()=>{})
}
chrome.tabs.onRemoved.addListener((id,{windowId})=>forget(id,windowId,true))
chrome.tabs.onDetached.addListener((id,{oldWindowId})=>forget(id,oldWindowId,false))
async function syncOrder(s) {
  if (!s.follow || s.phase!=='recording') return
  const list=await roster(s.windowId)
  await engine('roster',{epoch:s.epoch,windowId:s.windowId,list})
}
function moved(id,{windowId}) {
  activeState().then(s=>s.windowId===windowId && syncOrder(s)).catch(()=>{})
}
chrome.tabs.onMoved.addListener(moved)
chrome.tabs.onAttached.addListener((id,{newWindowId})=>moved(id,{windowId:newWindowId}))
chrome.windows.onFocusChanged.addListener(id=>{
  foregroundVersion++
  if (id===chrome.windows.WINDOW_ID_NONE) return
  activeState().then(s=>{
    if (!acrossTabs(s.scope) || !running(s)) return
    if (s.windowId!==id) return outside(s)
    if (s.phase==='outside' || s.phase==='switching' || s.phase==='auth') schedule(id)
  }).catch(()=>{})
})
chrome.tabs.onUpdated.addListener((id,change,tab)=>{
  if (!change.status && !change.url) return
  if (tab.active) foregroundVersion++
  serial=serial.then(async()=>{
    const s=await activeState()
    if (!running(s) || tab.windowId!==s.windowId) return
    if (s.phase==='switching' || s.phase==='outside' || s.phase==='auth') {
      if (id===s.pendingTab && change.status==='loading') await outside(s)
      if (tab.active && (change.status==='complete' || change.url && tab.status==='complete')) await reconcile(tab.windowId)
      return
    }
    if (s.tabId!==id) {
      if (tab.active) return reconcile(tab.windowId)
      if (change.status==='complete') await syncOrder(s)
      return
    }
    const t=await chrome.tabs.get(id)
    if (!t.active) return reconcile(t.windowId)
    if (webPage(t.url) && sensitive(t.url))
      return engine(s.scope==='auto'?'auth':'protect',{epoch:s.epoch,tabId:id})
    if (!t.url || sensitive(t.url) || !(await engine('allowed',{epoch:s.epoch,origin:new URL(t.url).origin})).ok) {
      if (!acrossTabs(s.scope)) return engine('protect',{epoch:s.epoch})
      const origin=t.url && !sensitive(t.url) && new URL(t.url).origin
      if (origin && (await engine('access',{epoch:s.epoch,tabId:id,windowId:t.windowId,origin})).approved)
        await engine('depart',{epoch:s.epoch})
      else await outside(s)
      if (t.status==='complete') await reconcile(t.windowId)
      return
    }
    if (change.status!=='complete' || t.status!=='complete') return
    try {
      const [frame]=await chrome.scripting.executeScript({target:{tabId:id},func:()=>true})
      const next=await engine('committed',{epoch:s.epoch,documentId:frame.documentId})
      if (next.phase==='waiting') await bindDocument(next)
    } catch {await engine('protect',{epoch:s.epoch})}
  }).catch(()=>{})
})
