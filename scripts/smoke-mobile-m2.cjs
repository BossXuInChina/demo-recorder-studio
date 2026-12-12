'use strict'

const fs=require('node:fs'), os=require('node:os'), path=require('node:path')
const assert=require('node:assert/strict')
const {execFileSync}=require('node:child_process')
const root=path.resolve(process.env.DR_TEST_APP||path.join(__dirname,'..'))
const output=path.resolve(process.argv[2]||path.join(__dirname,'../.artifacts/mobile-m2'))
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function until(label,read,ms=18000) {
  const end=Date.now()+ms
  do {const value=await read();if(value)return value;await delay(60)} while(Date.now()<end)
  throw Error('等待超时：'+label)
}
if (!process.versions.electron) {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dr-mobile-m2-')),env={...process.env,DR_M2_TEMP:temp}
  delete env.ELECTRON_RUN_AS_NODE
  try {
    fs.mkdirSync(output,{recursive:true})
    execFileSync(require('electron'),[__filename,output,'--user-data-dir='+path.join(temp,'profile')],{env,stdio:'inherit',timeout:145000})
  } finally {fs.rmSync(temp,{recursive:true,force:true})}
} else {
  const {app,BrowserWindow,dialog}=require('electron')
  const {DatabaseSync}=require('node:sqlite')
  const temp=process.env.DR_M2_TEMP
  assert.ok(temp && path.basename(temp).startsWith('dr-mobile-m2-'))
  const profile=path.join(temp,'profile')
  app.setPath('userData',profile)
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.whenReady().then(()=>app.setActivationPolicy('prohibited'))
  const hidden={show:false,focusable:false,skipTaskbar:true}
  let host,phone,wc,file
  const errors=[]
  class HiddenWindow extends BrowserWindow {
    constructor(options) {
      super({...options,...hidden,webPreferences:{...options.webPreferences,offscreen:true,backgroundThrottling:false}})
      if(options.title==='原型行为分析')host=this
      this.on('show',()=>errors.push('出现可见窗口'))
    }
    show() {}
    showInactive() {}
  }
  const shell=Object.create(require('electron'));Object.defineProperty(shell,'BrowserWindow',{value:HiddenWindow})
  const Module=require('node:module'),load=Module._load
  Module._load=function(name,...args){return name==='electron'?shell:load.call(this,name,...args)}
  dialog.showOpenDialog=async()=>({canceled:!file,filePaths:file?[file]:[]});dialog.showMessageBoxSync=()=>1
  app.on('web-contents-created',(_event,w)=>{
    w.on('preload-error',(_e,_f,error)=>errors.push(error.message))
    w.on('console-message',event=>{if(event.level==='error'&&/Uncaught|Content Security Policy/.test(event.message))errors.push(event.message)})
  })
  require(path.join(root,'src/main.cjs'))
  const desktop=code=>host.webContents.executeJavaScript(code)
  const mobile=code=>wc.executeJavaScript(code)
  const call=(name,...args)=>desktop('window.studio['+JSON.stringify(name)+'](...'+JSON.stringify(args)+')')
  const frame=()=>wc.mainFrame.frames.find(f=>f.url.endsWith('/sample.html'))
  const demo=code=>frame().executeJavaScript(code)
  const cdp=(name,params)=>wc.debugger.sendCommand(name,params)
  const status=()=>call('mobileStatus')
  const rc=label=>desktop("Array.from(document.querySelectorAll('#mobile-devices button')).find(b=>b.textContent==="+JSON.stringify(label)+").click()")
  const state=async()=>(await status()).devices[0]
  const job=id=>{
    const db=new DatabaseSync(path.join(profile,'作战室','studio.sqlite'),{readOnly:true})
    try{return db.prepare('SELECT status FROM rebuild_jobs WHERE id=?').get(id)?.status}finally{db.close()}
  }
  async function shot(win,name,width,height) {
    await delay(170)
    const png=(await win.webContents.capturePage()).resize({width,height}).toPNG()
    fs.writeFileSync(path.join(output,name+'.png'),png)
  }
  async function position(id) {
    return demo("(()=>{const r=document.getElementById("+JSON.stringify(id)+").getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()")
  }
  const touch=(type,pt)=>cdp('Input.dispatchTouchEvent',{type,touchPoints:pt?[{x:pt[0],y:pt[1],id:1}]:[]})
  async function tap(id){await touch('touchStart',await position(id));await touch('touchEnd');await delay(310)}
  async function drag(id,dx,dy){
    const [x,y]=await position(id);await touch('touchStart',[x,y])
    for(let i=1;i<=12;i++){await delay(24);await touch('touchMove',[x+dx*i/12,y+dy*i/12])}
    await delay(180);await touch('touchEnd');await delay(490)
  }
  async function key(id,key,number){
    await demo('document.getElementById('+JSON.stringify(id)+').focus()')
    for(const type of ['keyDown','keyUp'])await cdp('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:number})
    await delay(180)
  }
  async function ready(){await until('手机采集器就绪',()=>frame() ? mobile('!!active && ready'):false)}
  async function layout(width,height) {
    host.setContentSize(width,height);await until('桌面窗口尺寸',()=>desktop('innerWidth==='+width+' && innerHeight==='+height))
    const result=await desktop(`(()=>{
      const items=[...document.querySelectorAll('.appbar .header-button')].filter(el=>el.getBoundingClientRect().width)
      const box=el=>el.getBoundingClientRect(),bar=box(document.querySelector('.appbar')),panel=box(document.querySelector('#mobile-companion-dialog'))
      return {width:innerWidth,height:innerHeight,singleLine:items.every(el=>box(el).y>=bar.y&&box(el).bottom<=bar.bottom&&Math.abs(box(el).y-box(items[0]).y)<2),fits:items.every(el=>box(el).right<=innerWidth)&&panel.right<=innerWidth&&panel.bottom<=innerHeight&&document.documentElement.scrollWidth<=innerWidth}
    })()`)
    assert.ok(result.singleLine&&result.fits,JSON.stringify(result))
    await shot(host,'desktop-companion-'+width,width,height);return result
  }
  async function network(offline) {
    await call(offline?'mobileStop':'mobileStart')
    if (offline) await until('SSE 断开',()=>mobile('!online'))
  }
  async function run(){
    await until('桌面宿主',()=>host&&!host.webContents.isLoading()&&desktop('!!window.studio'))
    assert.equal(app.getPath('userData'),profile)
    await desktop("document.getElementById('open-mobile').click()")
    await until('服务按钮',()=>desktop("document.getElementById('mobile-power').textContent==='开启服务'"))
    await desktop("document.getElementById('mobile-power').click()")
    const initial=await until('配对二维码',async()=>{const s=await status();return s.running&&s})
    console.log('配对服务已开启')
    phone=new HiddenWindow({width:390,height:844,useContentSize:true,webPreferences:{partition:'m2-phone',sandbox:true}})
    wc=phone.webContents
    await wc.session.setProxy({mode:'direct'})
    await wc.loadURL('about:blank')
    wc.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1')
    wc.debugger.attach('1.3')
    await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true})
    await cdp('Emulation.setFocusEmulationEnabled',{enabled:true})
    await cdp('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5})
    await wc.loadURL(initial.pairUrl)
    await until('SSE 配对',async()=>(await state())?.connected)
    const sample=path.join(temp,'sample.html')
    fs.writeFileSync(sample,require('../test/fixtures/mobile.cjs').html)
    const alternate=path.join(temp,'alternate.html')
    fs.writeFileSync(alternate,'<!doctype html><meta name="viewport" content="width=device-width"><title>任务清单</title><h1>任务清单</h1><button>下一步</button>')
    await until('空目录引导',()=>mobile("!$('demo-guide').hidden && $('start').disabled && !$('upload')"))
    file=sample;await call('chooseImport','file')
    await until('电脑导入后手机同步',()=>mobile("!$('start').disabled && $('demo-guide').hidden && $('demos').selectedOptions[0]?.textContent==='移动交互样例'"))
    file=alternate;await call('chooseImport','file')
    await until('第二个原型自动同步',()=>mobile("$('demos').options.length===2 && !$('start').disabled"))
    const [ref,other]=(await status()).demos
    const pick=async id=>desktop("(()=>{const s=document.querySelector('#mobile-devices select');s.value="+JSON.stringify(id)+";s.dispatchEvent(new Event('change'))})()")
    await pick(ref.id)
    assert.match(ref.versionId,/^[0-9a-f]{64}$/)
    assert.ok((await call('getState')).entries.some(entry=>entry.id===ref.id))
    await shot(phone,'mobile-prep-390',390,844)
    await mobile("$('start').click()");await ready()
    const first=(await state()).sessionId
    assert.notEqual(new URL(wc.getURL()).origin,new URL(frame().url).origin)
    assert.equal(new URL(frame().url).pathname,'/sample.html')
    assert.deepEqual(await mobile('[innerWidth,innerHeight,devicePixelRatio]'),[390,844,2])
    const topViewport=()=>mobile("document.querySelector('meta[name=viewport]').content")
    const original=await topViewport()
    await demo('note.focus()');await until('顶层 iOS 缩放锁',async()=>(await topViewport()).includes('maximum-scale=1'))
    await demo('note.blur()');await until('顶层 viewport 精确恢复',async()=>await topViewport()===original)
    await tap('confirm');await tap('box');await key('choices','ArrowDown',40);await key('level','ArrowRight',39)
    await until('已落盘步骤',async()=>(await state()).count>=5)
    await shot(phone,'mobile-recording-390',390,844)
    assert.ok(await desktop("document.querySelector('#mobile-devices .mobile-remove').disabled"))
    const layouts=[await layout(1440,900),await layout(940,650)]
    const before=(await state()).count
    await network(true)
    assert.equal(await mobile("fetch('/api/bootstrap',{cache:'no-store'}).then(response=>!response.ok,()=>true)"),true)
    await drag('left',0,-40);await drag('right',0,-40);await drag('pad',68,0)
    const pending=await until('断网期间 IndexedDB 保存序号',()=>mobile(`MobileWAL.list().then(a=>a[0]?.seq>${before+2} && a[0].seq)`))
    assert.equal((await state()).count,before)
    await network(false)
    await until('重连续传 ACK',async()=>(await state()).count===pending)
    assert.equal(await demo("fetch(location.href).then(r=>r.status)"),200)
    await demo('note.focus()');await cdp('Input.insertText',{text:'ABCD'});await delay(580)
    await tap('save');await rc('结束并入库')
    await until('入库回执',async()=>(await state()).last?.id===first)
    await until('自动补图',()=>job(first)==='done',35000)
    const report=await call('openSession',first)
    const trace=JSON.parse(fs.readFileSync(path.join(profile,'访谈会话',first,'mobile-trace.json')))
    const kinds=trace.steps.map(s=>s.inputMeta?.kind).filter(Boolean)
    for(const kind of ['checkbox','select','range','text'])assert.ok(kinds.includes(kind),kind)
    assert.ok(trace.steps.some(s=>s.type==='drag'&&s.dragTrace.length>=8))
    assert.equal(new Set(trace.steps.filter(s=>s.type==='scroll').map(s=>s.anchor.key)).size,2)
    const textIndex=trace.steps.find(s=>s.inputMeta?.kind==='text').index
    assert.deepEqual(report.frames,trace.steps.filter(s=>s.index!==textIndex).map(s=>s.index))
    assert.equal(report.events.length,trace.steps.length)
    assert.equal(await desktop("document.getElementById('job-pill').hidden"),false)
    assert.ok(!JSON.stringify(trace).includes('ABCD'))
    await until('手机释放已提交记录',()=>mobile('MobileWAL.list().then(a=>!a.length)'))
    console.log('断网续传和补图已通过',report.frames.length,'/',report.events.length)
    await rc('查看报告')
    await until('面板打开归档报告',()=>desktop("!document.getElementById('mobile-companion-dialog').open && document.body.dataset.phase==='review'"))
    assert.ok(await desktop("document.querySelector('.header-actions').getBoundingClientRect().right<=innerWidth && document.querySelector('.appbar').scrollWidth<=innerWidth"))
    await desktop("document.querySelector('#open-mobile').click()")
    await rc('开始录制');await ready()
    const second=(await state()).sessionId
    await tap('confirm')
    await pick(other.id);await rc('切换 Demo')
    await until('切换到第二个快照',()=>mobile('ready && active?.demoId==='+JSON.stringify(other.id)))
    const alternateFrame=wc.mainFrame.frames.find(f=>f.url.endsWith('/alternate.html'))
    assert.ok(alternateFrame)
    await alternateFrame.executeJavaScript("localStorage.setItem('last-participant','previous');sessionStorage.setItem('last-participant','previous')")
    await rc('结束并开始下一位')
    await until('新受访者首屏',async()=>{const d=await state();return d.sessionId&&d.sessionId!==second&&await mobile('ready && active?.sessionId==='+JSON.stringify(d.sessionId))})
    assert.equal(await demo("localStorage.getItem('last-participant')||sessionStorage.getItem('last-participant')"),null)
    const boundary=(await call('openSession',second)).events.find(e=>e.type==='switch')
    assert.equal(boundary.fromDemoKey,ref.id);assert.equal(boundary.demoKey,other.id)
    const third=(await state()).sessionId
    await assert.rejects(call('mobileCommand',{code:'M1',type:'stop',sessionId:second}),/场次已变更/)
    assert.equal((await state()).sessionId,third)
    await tap('confirm')
    await network(true)
    const dot=await mobile("(()=>{const b=document.querySelector('#dot').getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()")
    await touch('touchStart',dot);await delay(1600);await touch('touchEnd')
    assert.ok(await mobile("document.querySelector('#drawer').open"))
    await mobile("document.querySelector('#finish').click()")
    await until('离线封存',()=>mobile("!document.querySelector('#prep').hidden && !!document.querySelector('#pending button:last-child')"))
    file=path.join(temp,'离线访谈.drsession')
    const downloaded=new Promise((resolve,reject)=>wc.session.once('will-download',(_e,item)=>{
      item.setSavePath(file);item.once('done',(_e,state)=>state==='completed'?resolve():reject(Error(state)))
    }))
    await mobile("document.querySelector('#pending button:last-child').click()")
    await downloaded
    const imported=await call('importSessions')
    assert.equal(imported.failed,0);assert.equal(imported.imported,1)
    assert.equal((await call('openSession',third)).events.length,1)
    await network(false)
    await until('文件导入后重传幂等',async()=>(await state()).last?.id===third)
    assert.equal((await call('listSessions')).length,3)
    await rc('移除')
    await until('桌面移除设备',async()=>!(await status()).devices.length)
    assert.equal(await mobile("fetch('/api/bootstrap').then(r=>r.status)"),401)
    assert.deepEqual(errors,[])
    const summary={passed:true,application:process.env.DR_TEST_APP?'extracted-checkpoint':'source',
      version:require(path.join(root,'package.json')).version,engine:process.versions.chrome,realPhonesTested:0,
      offscreen:true,isolatedUserData:true,cssViewport:[390,844],dpr:2,layouts,desktopImportSynced:true,removedDeviceUnauthorized:true,
      exactEntryPath:'/sample.html',separateOrigins:true,topViewportRestored:true,offline:{ackBefore:before,localSteps:pending,ackAfter:pending},
      operations:report.events.map((e,i)=>({step:i+1,type:e.type,target:e.target,frame:report.frames.includes(i)})),
      frames:report.frames.length,issues:report.replayIssues,traceInputKinds:kinds,independentScrollTargets:2,
      desktopStop:true,openReportFromRemote:true,desktopSwitchDemo:true,restoredSnapshotAfterOutage:true,jobPillUpdated:true,nextParticipantClearedStorage:true,staleStopRejected:true,offlineExportImported:imported.imported,
      sessionsAfterDuplicate:3,consoleErrors:errors}
    fs.writeFileSync(path.join(output,'verify-m2.json'),JSON.stringify(summary,null,2)+'\n')
    await call('mobileStop');assert.equal((await status()).running,false)
    console.log('M2 离屏验证通过',output)
  }
  run().then(()=>app.exit(0)).catch(async error=>{
    console.error(error,errors)
    if(wc&&!wc.isDestroyed())console.error('手机',await mobile("({url:location.pathname,message:document.querySelector('#message')?.textContent,stage:document.querySelector('#stage')?.hidden})").catch(()=>null))
    app.exit(1)
  })
}
