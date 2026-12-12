'use strict'

// Run the actual host, IPC, worker, collector and Chromium replay in two
// separate processes sharing one disposable profile. No production userData.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const {execFileSync} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {fixture,bundle,html} = require('../test/fixtures/mobile.cjs')
const root = path.resolve(process.env.DR_TEST_APP || path.join(__dirname,'..'))
const delay = ms => new Promise(resolve => setTimeout(resolve,ms))
const mark = value => { if (process.env.DR_TEST_LOG) console.log(value) }
async function until(label,read,ms=18000) {
  const end=Date.now()+ms
  do { const result=await read(); if (result) return result; await delay(35) } while (Date.now()<end)
  throw new Error('等待超时：'+label)
}

if (!process.versions.electron) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dr-mobile-smoke-'))
  const env = {...process.env}
  delete env.ELECTRON_RUN_AS_NODE
  fs.mkdirSync(path.join(dir,'profile'),{mode:0o700})
  try {
    for (const stage of ['record','resume']) {
      execFileSync(require('electron'),[__filename,'--user-data-dir='+path.join(dir,'profile')],{
        env:{...env,DR_SMOKE_DIR:dir,DR_SMOKE_STAGE:stage},stdio:'inherit',timeout:100000})
    }
    if (process.argv[2]) {
      const out=path.resolve(process.argv[2])
      fs.mkdirSync(out,{recursive:true})
      for (const name of ['移动访谈样例.drsession','verify.json','全景样例.png']) fs.copyFileSync(path.join(dir,name),path.join(out,name))
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}) }
} else {
  const {app,BrowserWindow,dialog,webContents,nativeImage} = require('electron')
  const {normalizeReport} = require(path.join(root,'src/report.cjs'))
  const {DatabaseSync} = require('node:sqlite')
  const dir=process.env.DR_SMOKE_DIR, profile=path.join(dir,'profile')
  app.setPath('userData',profile)
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.whenReady().then(() => app.setActivationPolicy('prohibited'))
  let host, chooser, savePath
  const errors=[]
  const hidden={show:false,focusable:false,skipTaskbar:true}
  class HiddenWindow extends BrowserWindow {
    constructor(options) {
      super({...options,...hidden,webPreferences:{...options.webPreferences,offscreen:true,backgroundThrottling:false}})
      if (options.title === '原型行为分析') host=this
      this.on('show',()=>errors.push('unexpected visible window'))
    }
    show() {}
    showInactive() {}
  }
  const shim=Object.create(require('electron'))
  Object.defineProperty(shim,'BrowserWindow',{value:HiddenWindow})
  const Module=require('node:module'), original=Module._load
  Module._load=function(name,...args) { return name==='electron' ? shim : original.call(this,name,...args) }
  app.on('web-contents-created',(_event,wc) => {
    wc.on('preload-error',(_event,_file,error)=>errors.push(error.message))
    wc.on('console-message',event=>{ if (event.level==='error') errors.push(event.message) })
  })
  dialog.showOpenDialog=async()=> chooser ? {canceled:false,filePaths:[chooser]} : {canceled:true,filePaths:[]}
  dialog.showSaveDialog=async()=>({canceled:!savePath,filePath:savePath})
  dialog.showMessageBox=async()=>({response:1})
  dialog.showMessageBoxSync=()=>1
  require(path.join(root,'src/main.cjs'))
  const call=(method,...args)=>host.webContents.executeJavaScript('window.studio['+JSON.stringify(method)+'](...'+JSON.stringify(args)+')')
  const sample=path.join(dir,'sample.html'), file=path.join(dir,'移动访谈样例.drsession')
  const cx = (wc,code) => wc.executeJavaScriptInIsolatedWorld(1001,[{code}])
  async function center(wc,id) {
    return wc.executeJavaScript('(()=>{const r=document.getElementById('+JSON.stringify(id)+').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()')
  }
  async function touch(wc,type,point) {
    return wc.debugger.sendCommand('Input.dispatchTouchEvent',{type,touchPoints:point?[{x:point[0],y:point[1],id:1}]:[]})
  }
  async function tap(wc,id) {
    mark('tap '+id)
    await touch(wc,'touchStart',await center(wc,id)); await touch(wc,'touchEnd')
    await delay(250)
  }
  async function swipe(wc,id,dx,dy) {
    mark('swipe '+id)
    const [x,y]=await center(wc,id)
    await touch(wc,'touchStart',[x,y])
    for (let i=1;i<=12;i++) {
      await delay(22)
      await touch(wc,'touchMove',[x+dx*i/12,y+dy*i/12])
    }
    await delay(180)
    await touch(wc,'touchEnd')
    await delay(450)
  }
  async function key(wc,id,key,code) {
    mark('key '+id)
    await wc.executeJavaScript('document.getElementById('+JSON.stringify(id)+').focus()')
    for (const type of ['keyDown','keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code})
    await delay(100)
  }
  async function capture() {
    const phone = new BrowserWindow({...hidden,width:390,height:844,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true}})
    const wc=phone.webContents
    await wc.loadURL('about:blank')
    mark('attached mobile target')
    wc.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1')
    wc.debugger.attach('1.3')
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true})
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})
    await wc.debugger.sendCommand('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5})
    mark('load mobile HTML'); await wc.loadFile(sample); mark('load shared collector')
    await cx(wc,fs.readFileSync(path.join(root,'shared/recorder-core.js'),'utf8')+'\n;true')
    await cx(wc,`globalThis.log=[];globalThis.intervals=[];globalThis.started=Date.now();
      globalThis.collect=StudioRecorder.installRecorder({onEvent:(event,_stable,step)=>log.push({event,step}),
        onInterruption:pair=>intervals.push(pair)},{mobile:true});
      collect.setRecording(true); true`)
    try {
      const viewport = await wc.executeJavaScript("document.querySelector('meta[name=viewport]').content")
      await wc.executeJavaScript("note.focus()")
      assert.match(await wc.executeJavaScript("document.querySelector('meta[name=viewport]').content"),/maximum-scale=1/)
      await wc.executeJavaScript("note.blur()")
      assert.equal(await wc.executeJavaScript("document.querySelector('meta[name=viewport]').content"),viewport)
      await tap(wc,'confirm')
      await tap(wc,'box')
      await key(wc,'choices','ArrowDown',40)
      await key(wc,'level','ArrowRight',39)
      await swipe(wc,'right',0,-40)
      await swipe(wc,'pad',68,0)
      await wc.executeJavaScript("document.querySelector('#note').focus()")
      await wc.debugger.sendCommand('Input.insertText',{text:'ABCD'})
      await delay(580); await tap(wc,'save')
      mark(await wc.executeJavaScript("({note:note.value.length,box:box.checked,selection:choices.selectedIndex,level:level.value,pad:pad.getAttribute('aria-valuenow'),scroll:right.scrollTop,left:left.scrollTop,save:save.getAttribute('aria-pressed')})"))
      mark(await cx(wc,'log.map(e=>[e.event.type,e.event.target,e.step.inputMeta?.kind])'))
      assert.equal(await wc.executeJavaScript('result.className'),'ok','测试原型未到达预期状态')
      await wc.executeJavaScript("document.querySelector('#guard').focus()")
      await wc.debugger.sendCommand('Input.insertText',{text:'private-example'})
      await delay(580)
      await tap(wc,'navigate'); await tap(wc,'finish')
      const captured=await cx(wc,'collect.setRecording(false);({log,started,device:StudioRecorder.deviceProfile(),intervals,ended:Date.now()})')
      const item=fixture()
      item.report=normalizeReport({...item.report,startedAt:captured.started,endedAt:captured.ended,events:captured.log.map(row=>({...row.event,demoKey:item.demoKey}))})
      item.trace={version:1,sessionId:item.id,device:captured.device,interruptions:captured.intervals,
        steps:captured.log.map(({event,step},index)=>({...step,index,type:event.type}))}
      const {validateTrace}=require(path.join(root,'src/mobile-trace.cjs'))
      validateTrace(item.trace,item.id,item.report)
      assert.doesNotMatch(JSON.stringify(item),/ABCD|private-example/)
      assert.ok(item.trace.steps.some(s=>s.inputMeta?.kind==='select'&&s.inputMeta.indices[0]===1))
      assert.ok(item.trace.steps.some(s=>s.inputMeta?.kind==='range'&&s.inputMeta.value===3))
      assert.ok(item.trace.steps.some(s=>s.type==='scroll' && s.scroll.to[1]>20))
      assert.ok(item.trace.steps.some(s=>s.type==='drag' && s.dragTrace.length>=8 && s.before!==s.after))
      fs.writeFileSync(file,bundle(item))
      fs.writeFileSync(path.join(dir,'item.json'),JSON.stringify(item))
      return item
    } finally { phone.destroy() }
  }
  async function desktopRecording() {
    chooser=sample
    mark('choose demo'); await call('chooseImport','file'); mark('demo opened')
    await call('setPreviewBounds',{x:0,y:60,width:650,height:500})
    await call('start','桌面回归'); mark('desktop started')
    const guest=webContents.getAllWebContents().find(w=>w.getURL().startsWith('demofile:'))
    const [x,y]=await center(guest,'confirm')
    guest.sendInputEvent({type:'mouseDown',x:Math.round(x),y:Math.round(y),button:'left',clickCount:1})
    guest.sendInputEvent({type:'mouseUp',x:Math.round(x),y:Math.round(y),button:'left',clickCount:1})
    await until('桌面隔离世界录制',async()=> (await call('getState')).events.length===1)
    await call('stop')
    const state=await call('getState')
    assert.deepEqual(state.frames,[0])
    assert.equal(state.events[0].type,'activate')
    assert.equal(await guest.executeJavaScript('typeof window.StudioRecorder'),'undefined')
  }
  function jobState(id) {
    const db=new DatabaseSync(path.join(profile,'作战室','studio.sqlite'),{readOnly:true})
    try { return db.prepare('SELECT status FROM rebuild_jobs WHERE id=?').get(id)?.status }
    finally { db.close() }
  }
  async function record() {
    fs.writeFileSync(sample,html)
    mark('desktop recording'); await desktopRecording(); mark('desktop recording complete')
    const item=await capture(); mark('mobile capture complete')
    await host.webContents.executeJavaScript("document.getElementById('open-library').click()")
    host.webContents.debugger.attach('1.3')
    for (const type of ['dragEnter','dragOver','drop']) await host.webContents.debugger.sendCommand('Input.dispatchDragEvent',{
      type,x:300,y:400,data:{items:[],files:[file],dragOperationsMask:1}})
    await until('系统文件拖入收据',()=>jobState(item.id))
    const frames=path.join(profile,'访谈会话',item.id,'frames')
    await until('中断正在补图的进程',()=>fs.readdirSync(frames).some(name=>name.endsWith('.png')) || jobState(item.id)==='done')
    assert.equal(jobState(item.id),'pending','必须在正在补图时退出，而非完成后重启')
    const images=fs.readdirSync(frames).filter(s=>s.endsWith('.png'))
    fs.writeFileSync(path.join(dir,'partial.json'),JSON.stringify({count:images.length,first:images[0],bytes:fs.readFileSync(path.join(frames,images[0])).toString('base64')}))
    assert.deepEqual(errors,[])
    console.log('首次进程已导入，已写入 '+images.length+' 张参考图，队列仍待完成。')
  }
  async function resume() {
    const item=JSON.parse(fs.readFileSync(path.join(dir,'item.json')))
    await until('重启自动补图',()=>['done','failed','waiting'].includes(jobState(item.id)),30000)
    const result=await call('openSession',item.id)
    const summary=result.events.map((e,i)=>[i,e.type,e.target,result.frames.includes(i),result.replayIssues.find(s=>s.start<=i&&s.end>=i)?.reason])
    console.log(JSON.stringify(summary))
    const steps=item.trace.steps
    const privateStep=steps.find(s=>s.inputMeta?.kind==='private').index
    const placeholder=steps.find(s=>s.inputMeta?.kind==='text').index
    const expected=steps.filter(s=>s.index!==placeholder && (s.index<privateStep || s.index===steps.length-1)).map(s=>s.index)
    assert.deepEqual(result.frames,expected)
    assert.deepEqual(result.frames,result.reconstructed)
    assert.equal(jobState(item.id),'done')
    const frames=path.join(profile,'访谈会话',item.id,'frames')
    const partial=JSON.parse(fs.readFileSync(path.join(dir,'partial.json')))
    assert.equal(fs.readFileSync(path.join(frames,partial.first)).toString('base64'),partial.bytes)
    const save=item.report.events.findIndex(e=>e.target==='保存')
    const png=fs.readFileSync(path.join(frames,save+'.reconstructed.png'))
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[780,1688])
    const bitmap=nativeImage.createFromBuffer(png).toBitmap()
    const pixel=(1670*780+760)*4
    assert.deepEqual([...bitmap.subarray(pixel,pixel+3)],[102,170,40],'参考图中的最终控件状态')
    await call('renameSession',item.id,'回传后改名')
    chooser=file
    const repeat=await call('importSessions')
    assert.equal(repeat.failed,0); assert.equal(repeat.skipped,1)
    assert.equal((await call('openSession',item.id)).title,'回传后改名')
    // Exercise the report UI and its existing exported panoramic PNG on the mobile archive.
    chooser=file; await call('openReport')
    await host.webContents.executeJavaScript("document.getElementById('show-gallery').click()")
    await until('操作截图墙',()=>host.webContents.executeJavaScript("!!document.querySelector('#gallery-list img')"))
    savePath=path.join(dir,'全景样例.png')
    const exported=await call('exportLongshots',[item.id],{})
    assert.equal(exported.exported,1)
    assert.ok(fs.readFileSync(savePath).subarray(1,4).equals(Buffer.from('PNG')))
    assert.equal((await call('listSessions')).length,2)
    const event={preventDefault(){}}
    app.emit('open-file',event,file)
    await until('系统打开录制文件',()=>host.webContents.executeJavaScript("!document.getElementById('library-view').hidden"))
    // Separate fault-injection run; the deliverable sample retains its measured coordinates.
    const drift=structuredClone(item)
    drift.id=drift.trace.sessionId=randomUUID()
    drift.report.events[0].x=388
    drift.report.events[0].y=840
    drift.trace.allowSampleInputs=true
    drift.trace.steps[placeholder].inputMeta.sample='MOCK'
    const variant=path.join(dir,'布局偏移与模拟数据.drsession')
    fs.writeFileSync(variant,bundle({...drift,includeRaw:false}))
    chooser=variant
    assert.equal((await call('importSessions')).imported,1)
    await until('坐标偏移和模拟输入复演',()=>jobState(drift.id)==='done',30000)
    const checked=await call('openSession',drift.id)
    assert.ok(checked.frames.includes(0) && checked.frames.includes(placeholder) && checked.frames.includes(save))
    assert.equal(checked.shareOmitFrom,placeholder)
    assert.doesNotMatch(JSON.stringify(checked),/MOCK/)
    assert.equal(checked.frames.length,expected.length+1)
    assert.deepEqual(errors,[])
    const evidence={sessionSteps:steps.length,frames:result.frames.length,missing:steps.length-result.frames.length,
      dpr:2,cssViewport:[390,844],referencePng:[780,1688],desktopOriginalFrames:1,
      framesBeforeRestart:partial.count,preservedFrame:true,duplicateAfterRename:repeat.skipped,
      driftAndSampleVariant:{steps:steps.length,frames:checked.frames.length,anchorFallback:true,cacheOnlyImport:true},
      expectedStatePixelVerified:true,focusViewportRestoredInChromium:true,panoramicExport:true,issues:result.replayIssues,
      operations:summary.map(([index,type,target,frame])=>({step:index+1,type,target,frame}))}
    fs.writeFileSync(path.join(dir,'verify.json'),JSON.stringify(evidence,null,2)+'\n')
  }
  ;(async()=>{
    mark('waiting for host'); await until('离屏桌面宿主',()=>host && !host.webContents.isLoading() && host.webContents.executeJavaScript("!!window.studio && !!document.getElementById('open-library')"))
    assert.equal(app.getPath('userData'),profile)
    if (process.env.DR_SMOKE_STAGE==='record') await record(); else await resume()
    app.exit(0)
  })().catch(error=>{console.error(error,errors);app.exit(1)})
}
