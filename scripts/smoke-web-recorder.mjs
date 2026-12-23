// In a disposable Chrome for Testing profile, trigger the installed extension's
// real toolbar action and click its popup. Auto runs directly from the
// release folder. Only optional-permission tests use a disposable manifest.
import {chromium} from 'playwright-core'
import {mkdtemp,rm,mkdir,readFile,writeFile,readdir,cp} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:http'
import {createServer as createSecureServer} from 'node:https'
import {createHash,X509Certificate} from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import {createArchive} from '../src/archive.cjs'
import {normalizedStepGesture} from '../ui/step-media.js'
let ext=path.resolve(process.env.EXTENSION || 'web-recorder/unpacked')
const temp=await mkdtemp(path.join(os.tmpdir(),'studio-web-qa-'))
const out=path.resolve(process.env.WEB_TEST_OUT || '.artifacts/web-recorder')
const forms=process.argv.includes('--forms')
const mixed=process.argv.includes('--mixed')
const auto=process.argv.includes('--auto')
const site=forms || process.argv.includes('--site')
const multi=auto || mixed || site || process.argv.includes('--follow')
await mkdir(out,{recursive:true})
const executablePath=process.env.CHROME_FOR_TESTING || chromium.executablePath()
const sample=await readFile(new URL('../test/fixtures/web-recorder.html',import.meta.url))
const formPage=await readFile(new URL('../test/fixtures/web-recorder-forms.html',import.meta.url))
const servePage=(req,res)=>{
 res.setHeader('Content-Type','text/html; charset=utf-8')
 if(req.url.startsWith('/redirect')) {
   res.writeHead(302,{Location:production()+'/child?key=demo-secret'})
   return res.end()
 }
 if(req.url.startsWith('/forms')) return res.end(formPage)
 if(req.url.startsWith('/login')) return res.end('<body style="background:#ff00ff"><input autocomplete=username><input type=password><h1>登录</h1></body>')
 if(req.url.startsWith('/child')) return res.end(sample.toString().replace('</style>','body{background:#abdfff!important}</style>'))
 res.end(sample)
}
const server=createServer(servePage)
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const address=(host,port=server.address().port)=>'http://'+host+':'+port
const base=address(mixed || auto ? 'beta.journey.test':'127.0.0.1')
const outside=createServer((req,res)=>res.end('<body style="background:#ff00ff">OUTSIDE</body>'))
await new Promise(r=>outside.listen(0,'127.0.0.1',r))
let c,tls
const production=()=>'https://portal.production.test:'+tls.address().port
const delay=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn,label,ms=6500) {
 const end=Date.now()+ms
 do {const v=await fn();if(v)return v;await delay(75)} while(Date.now()<end)
 throw Error('等待超时 '+label)
}
try{
 const routing=mixed || auto ? ['--host-resolver-rules=MAP *.test 127.0.0.1','--no-proxy-server'] : []
 if(auto) {
   const m=JSON.parse(await readFile(path.join(ext,'manifest.json')))
   assert(m.permissions.includes('webNavigation') && !m.permissions.includes('debugger'))
   assert.deepEqual(m.host_permissions,['<all_urls>'])
   assert.equal(m.optional_host_permissions,undefined)
   // Limit trust to this test run's ephemeral TLS key and Chrome profile.
   const keyFile=path.join(temp,'test.key'),certFile=path.join(temp,'test.crt')
   execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=portal.production.test',
     '-keyout',keyFile,'-out',certFile],{stdio:'pipe'})
   const cert=await readFile(certFile),key=await readFile(keyFile)
   const spki=new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})
   routing.push('--ignore-certificate-errors-spki-list='+createHash('sha256').update(spki).digest('base64'))
   tls=createSecureServer({cert,key},servePage)
   await new Promise(r=>tls.listen(0,'127.0.0.1',r))
 } else if(multi) {
   // Headless Chrome cannot answer the native site permission prompt. Give a
   // temporary copy just the loopback fixture, never edit or ship that copy.
   const copy=path.join(temp,'localhost-only')
   await cp(ext,copy,{recursive:true})
   const file=path.join(copy,'manifest.json'),m=JSON.parse(await readFile(file))
   assert(m.permissions.includes('debugger') && !m.host_permissions)
   m.host_permissions=mixed ? ['http://*.journey.test/*','http://shop.store.test/*','http://extra.store.test/*'] : ['http://127.0.0.1/*']
   await writeFile(file,JSON.stringify(m))
   ext=copy
 }
 c=await chromium.launchPersistentContext(temp,{executablePath,headless:true,acceptDownloads:true,viewport:null,ignoreDefaultArgs:['--disable-extensions'],args:['--disable-extensions-except='+ext,'--load-extension='+ext,'--enable-unsafe-extension-debugging',...routing]})
 c.setDefaultTimeout(6500)
 const page=c.pages()[0]
 await page.goto(base+'/?key=demo-secret')
 const sw=c.serviceWorkers()[0]||await c.waitForEvent('serviceworker'),id=sw.url().split('/')[2]
 const browser=c.browser().version()
 console.log('Chrome for Testing',browser)
 const remote=await c.browser().newBrowserCDPSession()
 const local=await c.newCDPSession(page)
 const {windowId}=await local.send('Browser.getWindowForTarget')
 async function resize(width,height) {
   const [x,y]=await page.evaluate(()=>[outerWidth-innerWidth,outerHeight-innerHeight])
   await local.send('Browser.setWindowBounds',{windowId,bounds:{width:width+x,height:height+y}})
   await delay(320)
   console.log('viewport',await page.evaluate(()=>[innerWidth,innerHeight,outerWidth,outerHeight]))
 }
 await resize(1240,740)
 const getPopup=async()=> (await remote.send('Target.getTargets')).targetInfos.find(t=>t.url.endsWith('/popup.html'))
 async function pop(op,active=page,{shotsOnly=false,privacy='design'}={}) {
   const targets=await remote.send('Target.getTargets',{filter:[{type:'tab',exclude:false}]})
   const targetId=targets.targetInfos.find(t=>t.url===active.url()).targetId
   let t=await getPopup()
   if(!t) {
     await active.bringToFront()
     await remote.send('Extensions.triggerAction',{id,targetId})
     t=await until(getPopup,'popup')
   }
   const {sessionId}=await remote.send('Target.attachToTarget',{targetId:t.targetId,flatten:false})
   let seq=0
   async function run(expression) {
     const request=++seq
     // A closing popup can detach between Target.getTargets and the CDP
     // reply. Never leave the smoke test waiting for a destroyed target.
     let handler,detached,timer
     const msg=new Promise((resolve,reject)=>{
       handler=x=>{
         const r=JSON.parse(x.message)
         if(x.sessionId!==sessionId || r.id!==request) return
         if(r.result?.exceptionDetails)reject(Error(r.result.exceptionDetails.exception?.description))
         else resolve(r.result?.result?.value)
       }
       detached=x=>{if(x.sessionId===sessionId) reject(Error('操作弹窗已关闭'))}
       remote.on('Target.receivedMessageFromTarget',handler)
       remote.on('Target.detachedFromTarget',detached)
       timer=setTimeout(()=>reject(Error('操作弹窗响应超时 '+op)),5000)
     })
     try {
       const send=remote.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id:request,method:'Runtime.evaluate',params:{expression,returnByValue:true,awaitPromise:true,userGesture:true}})})
       return (await Promise.all([msg,send]))[0]
     } finally {
       clearTimeout(timer)
       remote.off('Target.receivedMessageFromTarget',handler)
       remote.off('Target.detachedFromTarget',detached)
     }
   }
   await until(()=>run(`document.getElementById('label')?.innerText && document.getElementById('label').innerText!=='正在连接'`),'popup mounted')
   if(op==='start') {
     await until(()=>run(`document.getElementById('site').innerText===${JSON.stringify(new URL(active.url()).host)}`),'核对当前站点').catch(async error=>{
       console.error('fixture popup',await run('document.body.innerText'),await sw.evaluate(async()=>
         (await chrome.tabs.query({active:true})).map(({url,windowId})=>({url,windowId}))))
       throw error
     })
     assert.equal(await run("document.getElementById('start').disabled"),true)
     assert.equal(await run("document.getElementById('privacy').value"),'design')
     assert.match(await run("document.getElementById('hint').innerText"),/输入内容/)
     if (privacy==='strict') {
       await run("document.getElementById('consent').click()")
       await run("document.getElementById('privacy').value='strict';document.getElementById('privacy').dispatchEvent(new Event('change'))")
       await until(()=>run("document.getElementById('hint').innerText.includes('遮盖')"),'严格保护提示')
       assert.equal(await run("document.getElementById('consent').checked"),false)
     }
     assert(await run("document.documentElement.scrollHeight <= 600"),'popup height')
     const scope=auto?'auto':mixed?'mixed':site?'site':multi?'linked':'single'
     if (site || auto) assert.equal(await run("document.getElementById('range').value"),scope)
     else await run(`document.getElementById('range').value='${scope}';document.getElementById('range').dispatchEvent(new Event('change'))`)
     if (auto) {
       assert(await run("document.getElementById('group').hidden"))
       assert.match(await run("document.getElementById('permission').innerText"),/每秒最多采集 2 帧/)
     }
     if (mixed) {
       await until(()=>run("!document.getElementById('group').hidden"),'混合站点')
       assert.equal(await run("document.getElementById('sites').value"),address('*.journey.test'))
       // Only stub the negative answer in this disposable popup. Observe
       // the actual batch and restore the Chrome method before recording.
       await run(`globalThis.attempts=[];globalThis.ask=chrome.permissions.request;
         chrome.permissions.request=async p=>{attempts.push(p.origins);return false};
         document.getElementById('sites').value+='\\n*.another.test\\nprod.example.test';
         document.getElementById('sites').dispatchEvent(new Event('input'))`)
       await run("document.getElementById('consent').click()")
       await until(()=>run("!document.getElementById('start').disabled"),'批量授权按钮')
       await run("document.getElementById('start').click()")
       await until(()=>run("document.getElementById('error').innerText.includes('未获网站许可')"),'拒绝授权')
       assert.deepEqual(await run('attempts'),[['http://*.another.test/*','http://prod.example.test/*']])
       assert.equal(await state(),null)
       await run(`chrome.permissions.request=ask;document.getElementById('sites').value='${address('*.journey.test')}\\n${address('shop.store.test')}';document.getElementById('sites').dispatchEvent(new Event('input'))`)
       assert.equal(await run("document.getElementById('consent').checked"),false)
       assert(await run("document.documentElement.scrollHeight <= 600"),'mixed popup height '+await run('document.documentElement.scrollHeight'))
     }
     if(shotsOnly) await run("document.getElementById('shotsOnly').click()")
     await run("document.getElementById('consent').click()")
   }
   console.log('popup',op,(await run('document.body.innerText')).split('\n').slice(2,7))
   await until(()=>run(`!document.getElementById('${op}').disabled && !document.getElementById('${op}').hidden`),'enabled '+op)
   await run(`document.getElementById('${op}').click()`)
   if(op==='pause') {
     await until(()=>run("!document.getElementById('resume').hidden"),'pause')
     await run("setTimeout(()=>window.close(),20)")
   }
   await delay(230)
   for (let i=0;i<60 && await getPopup();i++) {
     const error=await run("document.getElementById('error').innerText").catch(()=>'')
     if (error) throw Error(error)
     await delay(100)
   }
 }
 const state=()=>sw.evaluate(()=>chrome.runtime.sendMessage({dest:'engine',op:'state'})).catch(()=>null)
 const ready=()=>until(async()=>{let s=await state();return s?.ready && s.phase==='recording' && s},'首帧')
 async function checkScroll(review,mode) {
   const rows=review.locator('#rows')
   const metrics=()=>review.evaluate(()=>{
     const list=document.querySelector('#rows')
     const rect=document.querySelector('.media').getBoundingClientRect()
     return {y:scrollY,top:rect.top,bottom:rect.bottom,height:innerHeight,body:document.documentElement.scrollHeight,
       offset:list.scrollTop,max:list.scrollHeight-list.clientHeight}
   })
   await rows.hover()
   const before=await metrics()
   assert(before.max>0 && before.body===before.height && before.bottom<before.height)
   const scrollTo=async direction=>{
     await rows.hover()
     for (let i=0;i<12;i++) {
       await review.mouse.wheel(0,direction*300)
       await delay(100)
       const m=await metrics()
       if (Math.abs((direction<0 ? 0 : m.max)-m.offset)<2) return
     }
     assert.fail('时间线无法滚动 '+JSON.stringify(await metrics()))
   }
   await scrollTo(1)
   await review.mouse.wheel(0,300)
   await delay(200)
   const after=await metrics()
   assert.deepEqual([after.top,after.bottom,after.y],[before.top,before.bottom,0])
   console.log('independent scroll',mode,after)
   await review.screenshot({path:path.join(out,'scroll-'+mode+'.png')})
   await scrollTo(-1)
   await review.mouse.wheel(0,-300)
   await delay(100)
   assert.equal((await metrics()).y,0)
 }
 if (auto && process.argv.includes('--names')) await testPageNames()
 else if (auto && process.argv.includes('--prompt')) await testPrompt()
 else if (auto && process.argv.includes('--login')) await testLogin()
 else if (process.argv.includes('--volume')) await testVolume()
 else if (auto || mixed) await testCrossSite()
 else if (forms) await testForms()
 else if (site) await testSite()
 else if (multi) await testTabs()
 else await testSingle()
 async function testVolume() {
   await resize(1920,1080)
   await page.evaluate(()=>{
     // Keep the same page but make the previous action count visible, so
     // equality of successive frames cannot account for all of the savings.
     document.querySelector('button').addEventListener('click',()=>{
       document.querySelector('h1').textContent='周末徒步计划 · 第 '+window.count+' 段'
     })
   })
   await pop('start')
   await ready()
   const count=120
   for (let i=0;i<count;i++) {
     await page.locator('button').click()
     await delay(220)
   }
   const next=c.waitForEvent('page')
   await pop('stop')
   const review=await next
   await review.waitForSelector('#export:enabled')
   const info=await review.evaluate(async()=>{
     const db=await import('./db.js'),take=await db.meta(),steps=await db.steps()
     const shots=steps.flatMap(s=>s.image?[s.image]:[])
     const unique=new Map(shots.map(image=>[image.key,image.bytes]))
     const sum=arr=>arr.reduce((a,b)=>a+b,0)
     return {ms:take.ms,steps:steps.length,shots:shots.length,unique:unique.size,clips:take.clips.length,
       sizes:[...new Set(shots.map(s=>s.width+'x'+s.height))],original:sum(shots.map(s=>s.originalBytes)),
       encoded:sum(shots.map(s=>s.bytes)),local:sum([...unique.values()]),video:(await db.clip(0)).size}
   })
   console.log('volume',info)
   assert.equal(info.steps,count)
   assert.equal(info.shots,count)
   assert.deepEqual(info.sizes,['1920x1080'])
   assert(info.unique>count*.9)
   assert(info.encoded<info.original && info.video>0)
   const download=review.waitForEvent('download',{timeout:30000})
   await review.locator('#export').click()
   const file=path.join(temp,'volume.zip')
   await (await download).saveAs(file)
   execFileSync('unzip',['-tqq',file])
   execFileSync('unzip',['-q',file,'-d',path.join(temp,'volume')])
   const dir=path.join(temp,'volume',(await readdir(path.join(temp,'volume')))[0])
   const stats=await createArchive(path.join(temp,'library')).importFolder(dir)
   assert.equal(stats.failed,0)
   assert.equal(stats.addedFrames,count)
   await writeFile(path.join(out,'volume.json'),JSON.stringify({browser,...info,stats},null,2))
   console.log('PASS volume',stats)
 }
 async function testSingle() {
   await pop('start',page,{privacy:'strict'})
   console.log('live',await ready())
   await delay(340)
   await page.locator('button').click()
   await delay(480)
   await resize(640,800)
   await delay(550);await ready()
   await page.locator('button').click()
   await delay(160)
   await page.locator('input').click()
   await page.keyboard.type('test-hidden-999')
   await page.mouse.wheel(0,450)
   await delay(480)
   console.log('before pause',await state())
   await pop('pause')
   const paused=await state()
   assert.equal(paused.phase,'paused')
   await page.locator('button').click()
   await delay(400)
   assert.equal((await state()).count,paused.count)
   await pop('resume')
   await ready()
   await page.locator('button').click()
   await delay(280)
   await page.evaluate(()=>history.pushState({},'', '/list?name=demo-secret'))
   await delay(650)
   console.log('after SPA',await state())
   await ready()
   await page.locator('a').click()
   await delay(900)
   console.log('after navigation',await state())
   await ready()
   await page.locator('button').click({clickCount:2,delay:50})
   await delay(370)
   const zoom=scale=>sw.evaluate(async scale=>{
     const [tab]=await chrome.tabs.query({active:true,currentWindow:true})
     await chrome.tabs.setZoom(tab.id,scale)
     return chrome.tabs.getZoom(tab.id)
   },scale)
   console.log('browser zoom',await zoom(1.25))
   await delay(750)
   console.log('after zoom',await state(),await page.evaluate(()=>[innerWidth,innerHeight,devicePixelRatio,visualViewport.scale]))
   await ready()
   const zoomedIndex=(await state()).count
   await page.locator('button').click()
   await delay(380)
   await zoom(1)
   await delay(600)
   const another=await c.newPage()
   await delay(400)
   assert.equal((await state()).phase,'paused','switching tabs must pause')
   await another.close()
   await page.bringToFront()
   await pop('resume')
   console.log('after return',await state(),await page.evaluate(()=>[innerWidth,innerHeight,devicePixelRatio,visualViewport.scale,document.hidden]))
   await ready()
   await page.locator('button').click()
   await delay(500)
   await page.goto(base+'/login')
   await delay(480)
   console.log('login',await state())
   assert.equal((await state()).phase,'paused')
   const next=c.waitForEvent('page')
   await pop('stop')
   const review=await next
   await review.waitForSelector('#export:enabled')
   await review.waitForSelector('#picture:visible')
   await review.screenshot({path:path.join(out,'review.png')})
   console.log('review',await review.locator('#summary').textContent())
   const download=review.waitForEvent('download',{timeout:12000})
   await review.locator('#export').click()
   await (await download).saveAs(path.join(out,'test.zip'))
   execFileSync('unzip',['-q',path.join(out,'test.zip'),'-d',path.join(temp,'readback')])
   const dir=path.join(temp,'readback',(await readdir(path.join(temp,'readback')))[0])
   const data=await readFile(path.join(dir,'session.json'),'utf8'),report=JSON.parse(data)
   const captures=await readFile(path.join(dir,'capture.json'),'utf8'),capture=JSON.parse(captures)
   assert.equal(capture.privacy,'strict')
   assert(!/hidden-999|demo-secret|127\.0\.0\.1|private/.test(data+captures))
   assert.equal(report.events.filter(x=>x.type==='navigate').length,2)
   assert.equal(report.events.filter(x=>x.type==='input').length,1)
   assert.equal(report.events.filter(x=>x.type==='scroll').length,1)
   assert.equal(report.events[zoomedIndex].viewportW,512)
   assert.equal(capture.gaps.length,1)
   assert.equal(capture.clips.length,4)
   assert(capture.clips.every(c=>c.file))
   assert(capture.frames.every((s,i)=>!i || s.timeMs>=capture.frames[i-1].timeMs))
   console.log('steps',report.events.map((e,i)=>[e.type,e.target,e.view,e.nextView,capture.frames[i].source,capture.frames[i].timeMs]))
   const store=createArchive(path.join(temp,'readback-library')),stats=await store.importFolder(dir)
   const [item]=await store.list()
   const {frames,report:imported}=await store.open(item.id)
   assert.equal(stats.failed,0);assert.equal(stats.imported,1)
   assert.deepEqual(imported.events,report.events)
   assert.equal(frames.length,capture.frames.filter(x=>x.file).length)
   console.log('import',stats)
   assert.equal(report.events.length,13)
   assert.equal(frames.length,13)
   const pts=[]
   for (const n of [0,1,zoomedIndex]) {
     const e=report.events[n],info=capture.frames[n]
     const png=await store.frame(item.id,n)
     const pos=normalizedStepGesture(e,info.width/info.height).point
     const sample=await review.evaluate(async ([b64,p,w,h])=>{
       const img=new Image()
       img.src=URL.createObjectURL(new Blob([Uint8Array.from(atob(b64),s=>s.charCodeAt(0))],{type:'image/png'}));await img.decode()
       const canvas=document.createElement('canvas')
       canvas.width=img.width;canvas.height=img.height
       const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0)
       const pixel=(x,y)=>[...ctx.getImageData(x*img.width,y*img.height,1,1).data].slice(0,3)
       return {w:img.width,h:img.height,point:pixel(p[0]-30/w,p[1]),mask:pixel(55/w,45/h),corner:pixel(.015,.015)}
     },[png.toString('base64'),pos,e.viewportW,e.viewportH])
     pts.push(sample)
     console.log('step',n+1,sample)
     assert(sample.point[1]>sample.point[0]+60)
     assert.deepEqual(sample.mask,[57,58,55])
     assert(sample.corner[0]>170)
     assert.equal(sample.w,info.width)
     assert(Math.abs((sample.w/sample.h)/(e.viewportW/e.viewportH)-1)<.01)
   }
   assert(pts[0].w>pts[0].h && pts[1].w<pts[1].h)
   assert(capture.frames.every(s=>s.bytes<=s.originalBytes))
   assert(capture.frames.some(s=>s.bytes<s.originalBytes))
   await checkScroll(review,'narrow')
   await review.locator('#includeVideo').uncheck()
   await review.locator('#edit').click()
   await checkScroll(review,'narrow-edit')
   await review.locator('#cancelEdit').click()
   assert.equal(await review.locator('#includeVideo').isChecked(),false)
   await review.locator('#next').click()
   await review.waitForFunction(()=>document.querySelector('#frame').naturalHeight>document.querySelector('#frame').naturalWidth)
   await review.screenshot({path:path.join(out,'portrait.png')})
   await resize(1440,900)
   await checkScroll(review,'wide')
   await review.locator('#footage').click()
   await review.waitForFunction(()=>document.querySelector('video').readyState>=2)
   await review.locator('#play').click()
   await delay(350)
   await checkScroll(review,'playing')
   await review.locator('#follow').click()
   assert(await review.locator('#follow').isHidden())
   console.log('video',await review.locator('video').evaluate(v=>[v.currentTime,v.duration,v.videoWidth,v.videoHeight,v.paused]))
   await review.locator('#rows button').last().click()
   await review.waitForFunction(()=>!document.querySelector('video').hidden && document.querySelector('video').readyState>=2)
   const selected=await review.locator('video').evaluate(v=>[v.currentTime,v.duration,v.videoWidth,v.videoHeight])
   console.log('video after seek',selected)
   assert(selected[2]>0 && selected[0]>0,'seek the last clip')
   await review.reload()
   await review.waitForSelector('#picture:visible')
   await review.locator('#remove').click()
   await review.locator('dialog button[value=delete]').click()
   await review.waitForFunction(()=>document.querySelector('#summary').textContent.includes('没有本机'))
   await review.close()
   await page.goto(base+'/back')
   await pop('start')
   await ready()
   await page.locator('button').click()
   await delay(320)
   await page.reload()
   await delay(830)
   await ready()
   await page.goto('http://127.0.0.1:'+outside.address().port)
   await delay(480)
   const cross=await state()
   console.log('cross origin',cross)
   assert.equal(cross.phase,'paused')
   assert.equal(cross.count,2)
   const nextReview=c.waitForEvent('page')
   await pop('stop')
   const other=await nextReview
   await other.waitForSelector('#export:enabled')
   assert.equal(await other.locator('#rows li').count(),2)
   const summary={browser,stats,points:pts,crossOrigin:cross.phase,steps:report.events.length,clips:capture.clips,frames:frames.length}
   await writeFile(path.join(out,'result.json'),JSON.stringify(summary,null,2))
   console.log('PASS',summary)
 }
 async function onTab(name) {
     await delay(550)
     console.log(name,await state())
     const id=await sw.evaluate(async()=> (await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0].id)
     return until(async()=>{const s=await state();return s.tabId===id && s.ready && s.phase==='recording' && s},name)
 }
 async function testForms() {
   const regular=['name','level','search','memo','editor','custom']
   const markedOrEmbedded=['internal','embedded','note']
   for (const privacy of ['design','strict']) {
     await page.bringToFront()
     await page.goto(base+'/forms')
     await pop('start',page,{privacy})
     assert.equal((await ready()).privacy,privacy)
     const geometry=await page.evaluate(ids=>({
       width:innerWidth,height:innerHeight,boxes:ids.map(id=>{
         const {x,y,width,height}=document.getElementById(id).getBoundingClientRect()
         return {id,x,y,width,height}
       })
     }),regular.concat(markedOrEmbedded))
     assert(geometry.boxes.every(b=>b.y>0 && b.y+b.height<geometry.height))
     await page.locator('#name').click()
     await page.locator('#name').pressSequentially('Trail 0427',{delay:55})
     await delay(1100)
     await page.locator('button').click()
     await delay(300)
     for (const attrs of [{type:'password'},{autocomplete:'section-test one-time-code'}]) {
       await page.evaluate(attrs=>{
         const input=document.createElement('input')
         for(const [key,val] of Object.entries(attrs)) input.setAttribute(key,val)
         input.id='sensitive'
         document.body.prepend(input)
       },attrs)
       const paused=await until(async()=>{const s=await state();return s.phase==='paused' && s},'敏感输入框暂停')
       assert.match(paused.reason,/敏感/)
       await page.locator('#sensitive').evaluate(el=>el.remove())
       if (attrs.type) {
         await pop('resume')
         assert.equal((await ready()).privacy,privacy)
         await page.locator('button').click()
         await delay(300)
       }
     }
     const next=c.waitForEvent('page')
     await pop('stop')
     const review=await next
     await review.waitForSelector('#export:enabled')
     assert((await review.locator('#date').textContent()).includes(privacy==='design'?'设计验证':'严格保护'))
     const download=review.waitForEvent('download')
     await review.locator('#export').click()
     const zip=path.join(out,privacy+'.zip')
     await (await download).saveAs(zip)
     const get=name=>execFileSync('unzip',['-p',zip,'*/'+name])
     const session=get('session.json').toString(),details=get('capture.json').toString()
     assert(!/Trail|公园北门|提前十分钟|测试编号|组织者查看|活动名称|登山杖|步道向北|周六上午/.test(session+details))
     const {events}=JSON.parse(session),capture=JSON.parse(details)
     assert.equal(capture.privacy,privacy)
     const label=privacy==='design' ? '编辑周末徒步计划' : '页面 1'
     assert(events.every(e=>e.view===label && e.pageSource===(privacy==='design'?'heading':'route')))
     if (privacy==='strict') assert(!/徒步计划|活动编辑/.test(session+details))
     assert.deepEqual(events.map(e=>e.type),['activate','input','activate','activate'])
     assert.equal(events[1].result,'字段已修改')
     assert(capture.frames.every(f=>f.file))
     assert.equal(capture.clips.length,2)
     await writeFile(path.join(out,privacy+'.png'),get(capture.frames[2].file))
     const checks=await review.evaluate(async({width,height,boxes})=>{
       const db=await import('./db.js'),steps=await db.steps(),take=await db.meta()
       function sample(src,w,h) {
         const ctx=new OffscreenCanvas(w,h).getContext('2d')
         ctx.drawImage(src,0,0)
         const pixels={}
         for(const b of boxes) {
           const x=(b.x+b.width*.8)*w/width,y=(b.y+b.height*.5)*h/height
           pixels[b.id]=[...ctx.getImageData(x,y,1,1).data].slice(0,3)
         }
         // The placeholder is light gray. Check the right half of the typed
         // text to distinguish a complete edit from its first keystroke.
         const b=boxes[0],data=ctx.getImageData((b.x+53)*w/width,(b.y+8)*h/height,50*w/width,30*h/height).data
         let ink=0
         for(let i=0;i<data.length;i+=4) if(data[i]<110 && data[i+1]<110) ink++
         return {pixels,ink}
       }
       const shots=[],videos=[]
       for(const step of steps) {
         const img=await createImageBitmap(await db.shot(step))
         shots.push(sample(img,img.width,img.height))
         img.close()
       }
       for(const clip of take.clips) {
         const v=document.createElement('video')
         v.muted=true
         v.src=URL.createObjectURL(await db.clip(clip.id))
         await new Promise((resolve,reject)=>{
           const timer=setTimeout(()=>reject(Error('无首帧')),3500)
           v.requestVideoFrameCallback(()=>{clearTimeout(timer);v.pause();resolve()})
           v.play().catch(reject)
         })
         videos.push(sample(v,v.videoWidth,v.videoHeight))
         URL.revokeObjectURL(v.src)
       }
       return {shots,videos}
     },geometry)
     console.log(privacy,'input ink',checks.shots.map(x=>x.ink),'video',checks.videos.map(x=>x.ink))
     for (const frame of [...checks.shots,...checks.videos]) {
       for (const [id,rgb] of Object.entries(frame.pixels)) {
         const expected=privacy==='strict'?[57,58,55]:[255,255,255]
         assert(rgb.every((n,i)=>Math.abs(n-expected[i])<14),[privacy,id,rgb].join(' '))
       }
     }
     if (privacy==='design') {
       assert.equal(checks.shots[0].ink,0)
       assert(checks.shots[2].ink>30 && checks.videos[1].ink>30)
       assert(checks.shots[1].ink>30,'修改步骤应能看到输入后的内容')
     }
     await review.locator('#remove').click()
     await review.locator('dialog button[value=delete]').click()
     await review.waitForFunction(()=>document.querySelector('#summary').textContent.includes('没有本机'))
     await review.close()
   }
   console.log('PASS forms')
 }
 async function testPageNames() {
   const background=await c.newPage()
   await background.goto(base+'/never-visited')
   await background.evaluate(()=>{document.title='后台的标题'})
   await page.bringToFront()
   await pop('start')
   await ready()
   const click=async p=>{await p.locator('button').first().click();await delay(390)}
   await click(page)
   // Start with exactly the previous title. A breadcrumb is rendered only
   // after the navigation screenshot has already been saved.
   await page.evaluate(()=>history.pushState({},'', '/route?key=demo-secret'))
   await until(async()=>(await state()).count===2,'首次同页导航')
   await delay(780)
   await page.evaluate(()=>{
     const nav=document.createElement('nav')
     nav.setAttribute('aria-label','面包屑')
     nav.innerHTML='<ol style="position:static"><li>行程</li><li aria-current="page">溪谷步道详情</li></ol>'
     document.querySelector('main').prepend(nav)
   })
   await delay(510)
   await click(page)
   await page.evaluate(()=>{
     document.querySelector('nav').remove()
     document.querySelector('h1').hidden=true
     document.title='加载中…'
     history.pushState({},'', '/instructions')
   })
   await until(async()=>(await state()).count===4,'第二次同页导航')
   await delay(690)
   await page.evaluate(()=>{document.title='(12) 集合说明 / 山行手册'})
   await delay(480)
   await click(page)
   // A title change alone must not invent a navigation or rename a past
   // interaction. Include a long title and a real cross-site tab switch.
   const long='出行准备 · 山行手册 · 行程安排与装备核对清单'
   await page.evaluate((name)=>{
     document.title=name
     const heading=document.createElement('h1')
     heading.dataset.private='true'
     heading.textContent='出行备忘'
     document.querySelector('main').prepend(heading)
   },long)
   await delay(540)
   await click(page)
   await page.evaluate(url=>{const a=document.querySelector('a');a.href=url;a.target='_blank'},production()+'/forms')
   const [child]=await Promise.all([c.waitForEvent('page'),page.locator('a').click()])
   await onTab('named child')
   await click(child)
   await page.bringToFront()
   await onTab('named home')
   await click(page)
   await page.evaluate(()=>{
     document.title='https://demo.test/path?token=demo-secret'
     document.querySelector('h1').textContent='qa-user@example.test'
     document.querySelector('h1').hidden=false
     history.pushState({},'', '/unknown')
   })
   await until(async()=>(await state()).count===12,'无可用名称')
   await delay(610)
   await click(page)
   const next=c.waitForEvent('page')
   await pop('stop')
   const review=await next
   await review.waitForSelector('#export:enabled')
   const download=review.waitForEvent('download')
   await review.locator('#export').click()
   const file=path.join(out,'names.zip'),folder=path.join(temp,'names-export')
   await (await download).saveAs(file)
   execFileSync('unzip',['-q',file,'-d',folder])
   const dir=path.join(folder,(await readdir(folder))[0])
   const read=async name=>JSON.parse(await readFile(path.join(dir,name),'utf8'))
   const {events}=await read('session.json'),capture=await read('capture.json')
   const displayed=events.map(e=>e.nextView || e.view)
   console.log('page labels',displayed)
   assert.deepEqual(displayed,['周末徒步计划','溪谷步道详情','溪谷步道详情','集合说明 · 山行手册','集合说明 · 山行手册',long,long,
     '编辑周末徒步计划','编辑周末徒步计划',long,long,'页面 5','页面 5'])
   assert.equal(events[1].view,'周末徒步计划')
   assert.equal(events[1].nextPageSource,'breadcrumb')
   assert.equal(events[3].nextPageSource,'title')
   assert.equal(events[5].pageId,events[4].pageId)
   assert.equal(events[9].nextPageId,events[4].pageId)
   assert.equal(events[11].nextPageSource,'route')
   assert(!/demo-secret|[.]test|后台的标题|出行备忘|加载中|https?:\/\//.test(JSON.stringify([events,capture])))
   assert(capture.frames.every(f=>f.source==='live'))
   const rows=review.locator('#rows button')
   for (const [i,name] of displayed.entries()) {
     const e=events[i],f=capture.frames[i],state=capture.tabStates[f.tabState]
     assert.equal(state.tabs.find(t=>t.n===state.active).view,name)
     if (e.nextView) assert.equal(e.result,'进入'+name)
     assert((await rows.nth(i).textContent()).includes(name))
   }
   await rows.nth(9).click()
   await review.waitForSelector('#picture:visible')
   const selected='#browserTabs [aria-current=true]'
   assert.equal(await review.locator(selected+' .tab-name').textContent(),long)
   assert((await review.locator(selected).getAttribute('title')).includes(long))
   assert(await review.locator('#rows').evaluate(el=>el.scrollWidth<=el.clientWidth))
   await rows.nth(7).click()
   await review.waitForFunction(()=>document.querySelector('#frame').complete && !document.querySelector('#picture').hidden)
   await review.locator('#rows').evaluate(list=>{list.scrollTop=0})
   await review.mouse.move(1,1)
   await review.screenshot({path:path.join(out,'review.png')})
   await review.locator('#footage').click()
   await rows.nth(2).click()
   await review.waitForFunction(()=>document.querySelector('video').readyState>=2 &&
     document.querySelector('#browserTabs [aria-current=true] .tab-name').textContent==='溪谷步道详情')
   const library=createArchive(path.join(temp,'names-library'))
   const stats=await library.importFolder(dir)
   const [item]=await library.list()
   const {report}=await library.open(item.id)
   assert.deepEqual(report.events,events)
   assert.equal(stats.addedFrames,events.length)
   console.log('PASS names',stats)
 }
 async function testPrompt() {
   await pop('start')
   await ready()
   // Simulate one browser refusal on the first low-rate frame. The popup
   // must be opened by the extension, not by our toolbar-action helper.
   await sw.evaluate(()=>{
     const capture=chrome.tabs.captureVisibleTab
     chrome.tabs.captureVisibleTab=async()=>{
       chrome.tabs.captureVisibleTab=capture
       throw Error("Either the '<all_urls>' or 'activeTab' permission is required.")
     }
   })
   await page.evaluate(()=>{const a=document.querySelector('a');a.href='/child';a.target='_blank'})
   const [child]=await Promise.all([c.waitForEvent('page'),page.locator('a').click()])
   await until(async()=>{const s=await state();return s.phase==='paused' && /Chrome/.test(s.reason)},'采集被拒后停采')
   await until(getPopup,'自动打开继续录制入口')
   console.log('prompt opened',await state())
   await pop('resume',child)
   await onTab('after confirmation')
   await child.locator('button').click()
   await delay(660)
   assert.equal((await state()).phase,'recording')
   assert(!await getPopup())
   const next=c.waitForEvent('page')
   await pop('stop',child)
   await (await next).waitForSelector('#export:enabled')
   console.log('PASS permission fallback')
 }
 async function testLogin() {
   const held=async()=>{
     const s=await until(async()=>{const x=await state();return x.phase==='auth' && !x.ready && x},'进入登录保护')
     await until(async()=>await sw.evaluate(()=>chrome.action.getBadgeText({}))==='登','登录图标')
     return s
   }
   async function unchanged(before) {
     await delay(720)
     assert(!await getPopup(),'登录过程不得强制打开插件')
     const s=await state()
     assert.deepEqual([s.phase,s.ms,s.count,s.ready],[before.phase,before.ms,before.count,false])
   }
   const click=async p=>{await p.locator('button').click();await delay(360)}
   const modal=async(p,kind)=>{
     const n=(await state()).count
     await p.evaluate(kind=>{
       const box=document.createElement('div')
       box.id='test-credential'
       box.style='position:fixed;inset:0;z-index:99999;background:#ff00ff'
       const input=document.createElement('input')
       if (kind==='password') input.type=kind
       else input.autocomplete=kind
       box.appendChild(input)
       document.body.appendChild(box)
     },kind)
     const hold=await held()
     assert.equal(hold.count,n)
     const field=p.locator('#test-credential input')
     await field.click()
     await field.fill('QA-skipped-field')
     if (kind==='password') await field.evaluate(x=>x.type='text')
     await field.press('Tab')
     await unchanged(hold)
     await p.locator('#test-credential').evaluate(x=>x.remove())
   }
   await pop('start')
   const home=await ready()
   assert(!home.sampled)
   await click(page)
   await modal(page,'password')
   assert(!(await onTab('password modal closed')).sampled)
   await click(page)
   await modal(page,'one-time-code')
   await ready()
   await click(page)
   await page.evaluate(url=>{const a=document.querySelector('a');a.href=url;a.target='_blank';a.rel='noopener'},address('accounts.example.test')+'/login')
   const [child]=await Promise.all([c.waitForEvent('page'),page.locator('a').click()])
   const login=await held()
   await child.locator('input').first().fill('QA-skipped-user')
   await child.locator('input').last().fill('QA-skipped-field')
   await unchanged(login)
   await child.goto(production()+'/after')
   const recovered=await onTab('cross-site after login')
   assert(recovered.sampled)
   await click(child)
   await modal(child,'username')
   assert((await onTab('account switch closed')).sampled)
   await click(child)
   const beforeUpgrade=await state()
   await pop('upgrade',child)
   const upgraded=await onTab('transfer stream')
   assert(!upgraded.sampled && upgraded.epoch>beforeUpgrade.epoch)
   assert.equal(upgraded.count,beforeUpgrade.count)
   await click(child)
   await modal(child,'password')
   await pop('pause',child)
   const paused=await state()
   assert.equal(paused.phase,'paused')
   await child.goto(base+'/back')
   await click(child)
   await unchanged(paused)
   await pop('resume',child)
   await ready()
   await click(child)
   const next=c.waitForEvent('page')
   await pop('stop',child)
   const review=await next
   await review.waitForSelector('#export:enabled')
   const download=review.waitForEvent('download')
   await review.locator('#export').click()
   await (await download).saveAs(path.join(out,'login.zip'))
   const summary=await review.evaluate(async()=>{
     const db=await import('./db.js'),take=await db.meta(),steps=await db.steps()
     const colors=[],videoFrames=[]
     for (const part of take.clips) {
       const data=await db.clip(part.id)
       if (!data.size) throw Error('空视频片段 '+part.id)
       const url=URL.createObjectURL(data),video=document.createElement('video')
       await new Promise((resolve,reject)=>{
         video.onloadeddata=resolve
         video.onerror=()=>reject(Error('视频无法解码 '+part.id))
         video.src=url
       })
       videoFrames.push([video.videoWidth,video.videoHeight])
       URL.revokeObjectURL(url)
     }
     for (const step of steps) {
       const img=await createImageBitmap(await db.shot(step))
       const ctx=new OffscreenCanvas(img.width,img.height).getContext('2d')
       ctx.drawImage(img,0,0)
       colors.push([...ctx.getImageData(10,10,1,1).data].slice(0,3))
       img.close()
     }
     return {leaked:/[.]test|QA-skipped|https?:\/\//.test(JSON.stringify([take,steps])),colors,videoFrames,
       actions:steps.map(s=>s.event.type),clips:take.clips.map(c=>c.capture),
       sizes:take.sizes.map(v=>[v.w,v.h]),sample:steps.findIndex(s=>s.image?.sampled)}
   })
   console.log('login checks',summary)
   assert.equal(summary.leaked,false)
   assert.equal(summary.actions.filter(action=>action==='activate').length,8)
   assert(!summary.actions.some(action=>action==='input'||action==='keydown'))
   assert(summary.colors.every(c=>c[1]>180))
   assert(summary.sizes.every(([w,h])=>w===1240 && h===740))
   assert.equal(summary.videoFrames.length,summary.clips.length)
   assert(summary.videoFrames.every(([w,h])=>w>1000 && h>600))
   assert(summary.sample>=0 && summary.clips.includes('sample') && summary.clips.includes('tab'))
   await review.locator('#rows button').nth(summary.sample).click()
   assert.match(await review.locator('#caption').innerText(),/低帧采样/)
   await review.locator('#footage').click()
   await review.waitForFunction(()=>document.querySelector('video').readyState>=2)
   assert.match(await review.locator('#caption').innerText(),/低帧采样/)
   await writeFile(path.join(out,'login.json'),JSON.stringify(summary,null,2))
   await review.locator('#remove').click()
   await review.locator('dialog button[value=delete]').click()
   await review.waitForFunction(()=>document.querySelector('#summary').textContent.includes('没有本机'))
   await review.close()
   await page.bringToFront()
   await page.goto(base+'/login')
   await pop('start')
   const initial=await held()
   assert.equal(initial.count,0)
   await page.locator('input').last().fill('QA-skipped-field')
   await unchanged(initial)
   await page.goto(production()+'/child')
   await onTab('started during login')
   await click(page)
   await page.goto(base+'/login')
   await held()
   const done=c.waitForEvent('page')
   await pop('stop')
   const last=await done
   await last.waitForSelector('#export:enabled')
   assert.equal(await last.locator('#rows li').count(),1)
   console.log('PASS login')
 }

 async function testCrossSite() {
   const scope=auto?'auto':'mixed'
   const shop=await c.newPage(),other=await c.newPage()
   await shop.goto(auto ? production()+'/existing' : address('shop.store.test')+'/child')
   await other.goto(address('notjourney.test',outside.address().port))
   await page.bringToFront()
   const grants=()=>sw.evaluate(async()=> (await chrome.permissions.getAll()).origins.sort())
   if (mixed) await sw.evaluate(()=>{
     const ask=chrome.permissions.addHostAccessRequest
     globalThis.requests=[]
     if (ask) chrome.permissions.addHostAccessRequest=async request=>{
       try {await ask(request);requests.push('registered')}
       catch (error) {requests.push(error.message);throw error}
     }
   })
   if (auto) await sw.evaluate(()=>{
     globalThis.newGrants=0
     chrome.permissions.onAdded.addListener(()=>globalThis.newGrants++)
   })
   const before=await grants()
   const badge=()=>sw.evaluate(()=>chrome.action.getBadgeText({}))
   const click=async p=>{await p.locator('button').click();await delay(380)}
   async function hold(p,phase,expected) {
     const stopped=await until(async()=>{const s=await state();return s.phase===phase && !s.ready && s},phase)
     if (expected) await until(async()=>await badge()===expected,'图标 '+expected)
     await p.mouse.click(14,14)
     await delay(370)
     const after=await state()
     assert.deepEqual([after.count,after.ms,after.phase],[stopped.count,stopped.ms,phase])
     return after
   }
   await pop('start')
   const home=await onTab('beta')
   assert.equal(home.scope,scope)
   await click(page)
   await page.goto(address('journey.test')+'/main')
   const main=await onTab('apex')
   assert.equal(main.tabId,home.tabId)
   if (auto) assert(!main.sampled)
   assert(main.epoch>home.epoch)
   await click(page)
   await page.evaluate(url=>{const a=document.querySelector('a');a.href=url;a.target='_blank';a.rel='noopener'},
     auto ? address('redirect.gateway.test')+'/redirect' : address('gray.cn.journey.test')+'/child')
   const [child]=await Promise.all([c.waitForEvent('page'),page.locator('a').click()])
   const opened=await onTab(auto ? 'noopener and cross-domain redirect' : 'nested prefix')
   if (auto) {
     assert.equal(new URL(child.url()).origin,production())
     assert(opened.sampled)
   }
   assert.notEqual(opened.tabId,home.tabId)
   await click(child)
   await shop.bringToFront()
   await onTab(auto ? 'another tab on visited production host':'explicit production host')
   await click(shop)
   await page.bringToFront()
   assert.equal((await onTab('back to apex')).tabId,home.tabId)
   await click(page)
   await other.bringToFront()
   assert.equal((await hold(other,'outside','待')).pendingTab,undefined)
   await page.bringToFront()
   await onTab('return from unrelated tab')
   await click(page)
   if (auto) {
     await page.goto(address('gray.cn.journey.test')+'/child')
     await onTab('new subdomain')
     await click(page)
     await page.evaluate(url=>{
       const link=document.querySelector('a')
       link.onclick=e=>{e.preventDefault();window.open(url,'_blank','noopener')}
     },address('checkout.store.test')+'/child')
     const [checkout]=await Promise.all([c.waitForEvent('page'),page.locator('a').click()])
     await onTab('window.open to another site')
     await click(checkout)
     await checkout.goto(address('billing.accounts.test')+'/main')
     await onTab('same tab on another new origin')
     await click(checkout)
     const blank=await c.newPage()
     await blank.goto(address('unrelated.test',outside.address().port))
     await blank.bringToFront()
     await hold(blank,'outside','待')
     await page.bringToFront()
     await onTab('back to gray site')
     await click(page)
   } else {
     await page.goto(address('notjourney.test',outside.address().port)+'/omitted')
     assert.equal((await hold(page,'outside','授')).pendingTab,home.tabId)
     const requests=await sw.evaluate(()=>globalThis.requests)
     console.log('Chrome access request API',requests)
     if (Number(browser.split('.')[0])>=133) assert.deepEqual(requests,['registered'])
     await page.goto(address('prod.journey.test')+'/return')
     assert.equal((await onTab('back to mixed scope')).pendingTab,undefined)
     await click(page)
     await page.goto(address('beta.journey.test',outside.address().port))
     await hold(page,'outside','授')
     await page.goto(address('extra.store.test')+'/child')
     await hold(page,'outside','授')
     await pop('resume',page)
     await onTab('manual explicit addition')
     await click(page)
     await page.goto(base+'/end')
     await onTab('original group retained')
     await click(page)
     await page.goto(address('extra.store.test')+'/child')
     await onTab('new host retained')
     await click(page)
   }
   await pop('pause')
   await shop.bringToFront()
   await hold(shop,'paused')
   await pop('resume',shop)
   await onTab('manual resume')
   await click(shop)
   await shop.goto(address('account.journey.test')+'/login')
   if (auto) {
     await hold(shop,'auth','登')
     await shop.goto(production()+'/business')
     await onTab('after login')
     await click(shop)
     await page.bringToFront()
     await onTab('back from login')
     await click(page)
   } else {
     await hold(shop,'paused')
     await page.bringToFront()
     await hold(page,'paused')
   }
   const next=c.waitForEvent('page')
   await pop('stop')
   const review=await next
   await review.waitForSelector('#export:enabled')
   assert.deepEqual(await grants(),before)
   if (auto) assert.equal(await sw.evaluate(()=>globalThis.newGrants),0)
   const result=await review.evaluate(async()=>{
     const db=await import('./db.js'),take=await db.meta(),steps=await db.steps()
     const {files}=await import('./archive.js')
     const metadata=[],colors=[]
     for await (const [name,blob] of files(take,steps)) {
       if (name.endsWith('.json')) metadata.push(await blob.text())
       if (name.endsWith('.png')) {
         const img=await createImageBitmap(blob)
         const ctx=new OffscreenCanvas(img.width,img.height).getContext('2d')
         ctx.drawImage(img,0,0)
         colors.push([...ctx.getImageData(10,10,1,1).data].slice(0,3))
         img.close()
       }
     }
     return {leaked:/[.]test|demo-secret|https?:\/\//.test(JSON.stringify([metadata,take,steps])),
       steps:steps.length,clicks:steps.filter(s=>s.event.type==='activate').length,colors,
       actions:steps.map(s=>s.event.target),kinds:steps.filter(s=>s.transition).map(s=>s.transition.kind),
       gaps:take.gaps.map(g=>g.reason),scope:take.scope,clips:take.clips.length,
       verified:steps.every(s=>take.tabStates[s.tabState].active===s.tab)}
   })
   console.log(scope+' results',result)
   await writeFile(path.join(out,scope+'.json'),JSON.stringify({browser,...result},null,2))
   assert.equal(result.leaked,false)
   assert.equal(result.scope,scope)
   assert.equal(result.colors.length,result.steps)
   assert(result.colors.every(c=>c[1]>180) && result.colors.some(c=>c[0]<200))
   assert(result.verified && result.clips>=10 && result.gaps.includes('document-change'))
   assert.deepEqual(result.kinds.slice(0,3),['open','switch','back'])
   assert.equal(result.clicks,auto?15:12)
   if (auto) {
     const download=review.waitForEvent('download')
     await review.locator('#export').click()
     const file=path.join(out,'auto.zip'),folder=path.join(temp,'auto-export')
     await (await download).saveAs(file)
     execFileSync('unzip',['-q',file,'-d',folder])
     const dir=path.join(folder,(await readdir(folder))[0])
     const capture=JSON.parse(await readFile(path.join(dir,'capture.json'),'utf8'))
     assert.equal(capture.scope,'auto')
     assert.equal(capture.clips.length,result.clips)
     assert(capture.clips.some(v=>v.capture==='sample') && capture.clips.some(v=>v.capture==='tab'))
     assert(capture.viewports.every(v=>v.w===1240 && v.h===740),'所有文档应保持原测试视口')
     assert(capture.frames.some(f=>f.sampled))
     assert(capture.clips.every(clip=>clip.file))
     assert.equal(capture.frames.length,result.steps)
     assert(capture.frames.every(frame=>frame.source==='live'))
     const library=createArchive(path.join(temp,'auto-library'))
     const stats=await library.importFolder(dir)
     const [item]=await library.list()
     const {report}=await library.open(item.id)
     assert.deepEqual(report.events.map(e=>e.target),result.actions)
     assert(report.events.every(e=>e.view==='周末徒步计划'))
     assert(new Set(report.events.map(e=>e.pageId)).size>1,'同名的不同路由应保留独立编号')
     assert.equal(stats.failed,0)
     assert.equal(stats.addedFrames,result.steps)
     console.log('PASS auto export and import',stats)
   }
   console.log('PASS '+scope,result.steps,'steps',result.clips,'clips')
 }

 async function testSite() {
   const outsideURL='http://127.0.0.1:'+outside.address().port
   const existing=await c.newPage()
   await existing.goto(base+'/child?key=demo-secret')
   const other=await c.newPage()
   await other.goto(outsideURL)
   await page.bringToFront()
   await pop('start')
   const start=await onTab('site root')
   assert.equal(start.scope,'site')
   assert.equal(start.privacy,'design')
   const click=async p=>{await p.locator('button').click();await delay(320)}
   const parked=async p=>{
     const hold=await until(async()=>{const s=await state();return s.phase===p && s},p)
     assert(!hold.ready)
     return hold
   }
   await click(page)
   await existing.bringToFront()
   const old=await onTab('existing')
   await click(existing)
   await page.bringToFront()
   assert.equal((await onTab('home')).tabId,start.tabId)
   await click(page)
   const typed=await c.newPage()
   const blank=await parked('outside')
   await delay(350)
   assert.equal((await state()).ms,blank.ms)
   await typed.goto(base+'/notes')
   const manual=await onTab('manual new tab')
   await click(typed)
   await existing.bringToFront()
   assert.equal((await onTab('return to existing')).tabId,old.tabId)
   await click(existing)
   await other.bringToFront()
   const hold=await parked('outside')
   await other.mouse.click(12,12)
   await delay(500)
   assert.equal((await state()).count,hold.count)
   assert.equal((await state()).ms,hold.ms)
   await typed.bringToFront()
   assert.equal((await onTab('return from external')).tabId,manual.tabId)
   await click(typed)
   await typed.close()
   await page.bringToFront()
   await onTab('close, home')
   await click(page)
   await pop('pause')
   const paused=await parked('paused')
   await existing.bringToFront()
   await click(existing)
   assert.equal((await state()).phase,'paused')
   assert.equal((await state()).count,paused.count)
   await pop('resume',existing)
   await onTab('manual resume')
   await click(existing)
   await existing.goto(outsideURL+'/exit')
   await parked('outside')
   await existing.goto(base+'/child')
   await onTab('same tab returning from outside')
   await click(existing)
   await existing.evaluate(()=>{const a=document.querySelector('a');a.href='/';a.target='_blank'})
   const [duplicate]=await Promise.all([c.waitForEvent('page'),existing.locator('a').click()])
   await onTab('new tab same route as home')
   await click(duplicate)
   await duplicate.close()
   assert.equal((await onTab('close duplicate')).tabId,old.tabId)
   await click(existing)
   await existing.goto(base+'/login')
   const auth=await parked('paused')
   await page.bringToFront()
   await click(page)
   assert.equal((await state()).phase,'paused')
   assert.equal((await state()).count,auth.count)
   const next=c.waitForEvent('page')
   await pop('stop')
   const review=await next
   await review.waitForSelector('#export:enabled')
   await review.waitForSelector('#picture:visible')
   const info=await review.evaluate(async()=>{
     const db=await import('./db.js'),take=await db.meta(),steps=await db.steps()
     const rows=[]
     for (const s of steps) {
       const blob=s.image && await db.shot(s)
       const r={tab:s.tab,ms:s.ms,clip:s.clip,state:s.tabState,kind:s.transition?.kind,target:s.event.target}
       if (blob) {
         const img=await createImageBitmap(blob)
         const ctx=new OffscreenCanvas(img.width,img.height).getContext('2d')
         ctx.drawImage(img,0,0)
         r.corner=[...ctx.getImageData(10,10,1,1).data].slice(0,3)
         r.field=[...ctx.getImageData(180*img.width/s.event.viewportW,45*img.height/s.event.viewportH,1,1).data].slice(0,3)
         img.close()
       }
       rows.push(r)
     }
     return {rows,states:take.tabStates,clips:take.clips,gaps:take.gaps}
   })
   console.table(info.rows)
   await writeFile(path.join(out,'site.json'),JSON.stringify(info,null,2))
   assert.deepEqual(info.rows.filter(s=>s.kind).map(s=>s.kind),['switch','back','open','back','return','close','back','return','open','close'])
   assert(info.rows.every(s=>s.corner && s.corner[1]>180 && info.states[s.state].active===s.tab))
   assert(info.rows.every(s=>s.field.every(x=>x>235)),'跨页签、离站返回和手动继续均应显示普通输入框')
   assert(info.states.every(s=>s.tabs.every(t=>t.n<=4)))
   const same=info.states.find(s=>s.active===4)
   assert.deepEqual(same.tabs.map(t=>t.n),[1,2,4])
   assert.equal(same.tabs[0].view,same.tabs[2].view)
   const verify=async (i,tabs,n)=>{
     await review.locator('#rows button').nth(i).click()
     await review.waitForSelector('#picture:visible')
     assert.deepEqual(await review.locator('#browserTabs button').evaluateAll(nodes=>nodes.map(n=>Number(n.dataset.tab))),tabs)
     assert.equal(await review.locator('#browserTabs [aria-current=true]').getAttribute('data-tab'),String(n))
   }
   await verify(0,[1,2],1)
   await verify(1,[1,2],2)
   await verify(5,[1,2,3],3)
   await review.screenshot({path:path.join(out,'same-site.png')})
   await review.locator('#browserTabs [data-tab="1"]').click()
   assert.equal(await review.locator('#rows button').nth(4).getAttribute('aria-current'),'true')
   const closed=info.rows.findIndex(s=>s.kind==='close')
   await verify(closed,[1,2],1)
   await verify(info.rows.findIndex(s=>s.tab===4),[1,2,4],4)
   await verify(5,[1,2,3],3)
   await review.locator('#footage').click()
   await review.waitForFunction(()=>!document.querySelector('video').hidden && document.querySelector('video').readyState>=2)
   assert.equal(await review.locator('#browserTabs [aria-current=true]').getAttribute('data-tab'),'3')
   await review.screenshot({path:path.join(out,'same-site-video.png')})
   await review.locator('#play').click()
   await review.waitForFunction(()=>document.querySelector('#browserTabs [aria-current=true]').dataset.tab==='2')
   await review.locator('#pictures').click()
   await checkScroll(review,'site')
   const download=review.waitForEvent('download')
   await review.locator('#export').click()
   const file=path.join(out,'site.zip')
   await (await download).saveAs(file)
   execFileSync('unzip',['-q',file,'-d',path.join(temp,'site')])
   const dir=path.join(temp,'site',(await readdir(path.join(temp,'site')))[0])
   const capture=await readFile(path.join(dir,'capture.json'),'utf8')
   const session=await readFile(path.join(dir,'session.json'),'utf8')
   assert(!/demo-secret|127\.0\.0\.1|private|tabId|windowId|\/child|\/notes|OUTSIDE|行程清单/.test(capture+session))
   assert.deepEqual(JSON.parse(capture).tabStates,JSON.parse(JSON.stringify(info.states)))
   assert.equal(JSON.parse(capture).privacy,'design')
   assert.equal(JSON.parse(session).events[0].view,'周末徒步计划')
   const library=createArchive(path.join(temp,'site-library'))
   const stats=await library.importFolder(dir)
   const [item]=await library.list()
   const {report}=await library.open(item.id)
   assert.deepEqual(report.events.map(e=>e.target),info.rows.map(s=>s.target))
   assert.equal(stats.failed,0)
   assert.equal(stats.addedFrames,info.rows.length)
   console.log('PASS same site',stats)
   await testSelection(review,dir,library)
 }
 async function testSelection(review,dir,library) {
   const $=id=>review.locator('#'+id)
   const click=id=>$(id).click()
   const select=async nth=>{
     await review.locator('#rows button').nth(nth-1).click()
     await review.waitForSelector('#picture:visible')
   }
   const applied=async()=>{
     await review.waitForSelector('body[data-view=selected] #picture:visible')
     assert(await $('includeVideo').isHidden())
     assert(await $('footage').isHidden())
   }
   const read=async(folder,file)=>JSON.parse(await readFile(path.join(folder,file),'utf8'))
   const original=await read(dir,'capture.json')
   const raw=await read(dir,'session.json')
   const chosen=[3,4,5,6,8,9,10,11,12,13,14,15,16,17,18]
   const download=async name=>{
     const ready=review.waitForEvent('download')
     await click('export')
     const file=path.join(out,name+'.zip')
     await (await ready).saveAs(file)
     const target=path.join(temp,name)
     execFileSync('unzip',['-q',file,'-d',target])
     return path.join(target,(await readdir(target))[0])
   }
   await click('edit')
   await select(3)
   await click('setStart')
   await select(18)
   await click('setEnd')
   await select(7)
   await click('omit')
   assert.equal(await $('omit').textContent(),'恢复此步')
   await click('undo')
   assert.equal(await $('omit').textContent(),'排除此步')
   await click('omit')
   await click('omit')
   await click('omit')
   assert.match(await $('kept').textContent(),/保留 15 \/ 22 步/)
   assert(await $('export').isDisabled())
   await checkScroll(review,'edit')
   await select(6)
   await review.mouse.move(20,20)
   await delay(180)
   await review.screenshot({path:path.join(out,'edit.png')})
   await click('applyEdit')
   await applied()
   assert.match(await $('caption').textContent(),/原第 6 步/)
   await click('next')
   assert.match(await $('caption').textContent(),/原第 8 步/)
   assert.equal(await review.locator('#browserTabs [aria-current=true]').getAttribute('data-tab'),'2')
   await review.reload()
   await applied()
   assert.equal(await review.locator('#rows li').count(),chosen.length)
   assert.match(await $('moment').textContent(),/1 \/ 15.*00:00\.000/)
   await review.screenshot({path:path.join(out,'selected.png')})
   const filtered=await download('selected')
   const capture=await read(filtered,'capture.json')
   const session=await read(filtered,'session.json')
   assert.deepEqual(session.events,chosen.map(n=>raw.events[n-1]))
   assert.equal(Date.parse(session.startedAt),session.events[0].at)
   assert.equal(Date.parse(session.endedAt),session.events.at(-1).at)
   assert.equal(capture.durationMs,session.events.at(-1).at-session.events[0].at)
   assert.deepEqual(capture.frames.map(f=>f.sourceStep),chosen)
   assert.deepEqual(capture.clips,[])
   assert.deepEqual((await readdir(filtered)).sort(),['capture.json','screenshots','session.json'])
   assert.equal((await readdir(path.join(filtered,'screenshots'))).length,chosen.length)
   const stats=await library.importFolder(filtered)
   assert.equal(stats.failed,0)
   assert.equal(stats.imported,1)
   assert.equal(stats.addedFrames,chosen.length)
   const items=await library.list()
   assert.equal(items.length,2)
   const item=items.find(x=>x.count===chosen.length)
   const {report}=await library.open(item.id)
   assert.deepEqual(report.events.map(e=>e.at),session.events.map(e=>e.at))
   assert.deepEqual(report.events.map(e=>e.nextView || e.view),session.events.map(e=>e.nextView || e.view))
   for(const [i,n] of chosen.entries()) {
     const before=original.frames[n-1],after=capture.frames[i]
     assert.equal(after.step,i+1)
     assert.equal(after.timeMs,before.timeMs-original.frames[2].timeMs)
     assert.equal(after.observedAt,before.observedAt)
     assert.equal(after.clip,null)
     assert.equal(capture.tabStates[after.tabState].active,after.tab)
     if (after.gap!==undefined) assert(capture.gaps[after.gap])
     const png=await readFile(path.join(dir,before.file))
     assert(png.equals(await readFile(path.join(filtered,after.file))))
     assert(png.equals(await library.frame(item.id,i)))
   }
   await click('edit')
   await click('reset')
   assert.match(await $('kept').textContent(),/22 \/ 22/)
   await click('cancelEdit')
   await applied()
   await click('switchView')
   assert.equal(await review.locator('#rows li').count(),raw.events.length)
   await click('footage')
   await review.waitForFunction(()=>document.querySelector('video').readyState>=2)
   const full=await download('after-edit')
   for(const name of ['session.json','capture.json',...original.frames.map(f=>f.file),...original.clips.map(c=>c.file)])
     assert((await readFile(path.join(full,name))).equals(await readFile(path.join(dir,name))),name)
   await click('switchView')
   await applied()
   await click('edit')
   await select(6)
   await click('setStart')
   await click('setEnd')
   assert(await $('omit').isDisabled())
   await click('applyEdit')
   await applied()
   assert.equal(await review.locator('#rows li').count(),1)
   assert(await $('play').isDisabled())
   await click('edit')
   await click('reset')
   await click('applyEdit')
   await applied()
   const all=await download('no-idle')
   const allSession=await read(all,'session.json')
   assert.deepEqual(allSession.events,raw.events)
   assert.equal(Date.parse(allSession.startedAt),raw.events[0].at)
   assert.equal(Date.parse(allSession.endedAt),raw.events.at(-1).at)
   assert(Date.parse(allSession.startedAt)>Date.parse(raw.startedAt))
   assert(Date.parse(allSession.endedAt)<Date.parse(raw.endedAt))
   console.log('PASS selected steps',stats,capture.durationMs)
 }
 async function testTabs() {
   await pop('start',page,{privacy:'strict'})
   const first=await onTab('first')
   assert(first.follow)
   assert.equal(first.privacy,'strict')
   await page.evaluate(()=>{const a=document.querySelector('a');a.href='/child';a.target='_blank';a.rel='noopener noreferrer'})
   const openLink=async p=>{
     const [child]=await Promise.all([c.waitForEvent('page'),p.locator('a').click()])
     await child.waitForLoadState()
     return child
   }
   const child=await openLink(page)
   const second=await onTab('target=_blank')
   assert.notEqual(second.tabId,first.tabId)
   await child.locator('button').click()
   await delay(350)
   await page.bringToFront()
   assert.equal((await onTab('return')).tabId,first.tabId)
   await page.locator('button').click()
   await delay(350)
   await child.bringToFront()
   await onTab('child again')
   await child.reload()
   await onTab('child reload')
   await child.evaluate(()=>document.querySelector('a').onclick=e=>{e.preventDefault();window.open('/grandchild','_blank')})
   const third=await openLink(child)
   await onTab('window.open')
   await third.locator('button').click()
   await delay(350)
   await third.close()
   await onTab('close grandchild')
   await child.close()
   await onTab('close child')
   await page.locator('button').click()
   await delay(450)
   const next=c.waitForEvent('page')
   await pop('stop')
   const review=await next
   await review.waitForSelector('#export:enabled')
   const download=review.waitForEvent('download')
   await review.locator('#export').click()
   await (await download).saveAs(path.join(out,'tabs.zip'))
   const result=await review.evaluate(async()=>{
     const db=await import('./db.js'),take=await db.meta(),steps=await db.steps()
     const rows=[]
     for (const s of steps) {
       const blob=s.image && await db.shot(s)
       const row={tab:s.tab,clip:s.clip,type:s.event.type,target:s.event.target,transition:s.transition,ms:s.ms}
       if (blob) {
         const img=await createImageBitmap(blob),ctx=new OffscreenCanvas(img.width,img.height).getContext('2d')
         ctx.drawImage(img,0,0)
         row.corner=[...ctx.getImageData(10,10,1,1).data].slice(0,3)
         row.mask=[...ctx.getImageData(55*img.width/s.event.viewportW,45*img.height/s.event.viewportH,1,1).data].slice(0,3)
       }
       rows.push(row)
     }
     return {rows,clips:take.clips,gaps:take.gaps}
   })
   console.log('tabs',result)
   assert.deepEqual(result.rows.filter(x=>x.transition).map(x=>x.tab),[2,1,2,3,2,1])
   assert.deepEqual(result.rows.filter(x=>x.transition).map(x=>x.transition.kind),['open','back','back','open','close','close'])
   assert.deepEqual(result.rows.filter(x=>x.type==='activate').map(x=>x.tab),[1,2,1,2,3,1])
   assert.equal(result.clips.length,8)
   assert(result.gaps.filter(g=>g.reason==='tab-switch').length===6)
   for (const [i,row] of result.rows.entries()) {
     assert(i===0 || row.ms>=result.rows[i-1].ms)
     assert.deepEqual(row.mask,[57,58,55])
     if (row.tab===2) assert.deepEqual(row.corner,[171,223,255])
     else assert(row.corner[0]>230)
   }
   const videos=await review.evaluate(async clips=>{
     const db=await import('./db.js'),info=[]
     for (const clip of clips) {
       const v=document.createElement('video')
       v.muted=true
       const data=await db.clip(clip.id)
       document.body.append(v)
       v.src=URL.createObjectURL(data)
       await new Promise((resolve,reject)=>{
         const timeout=setTimeout(()=>reject(Error('视频没有可显示帧 '+clip.id)),2500)
         v.requestVideoFrameCallback(()=>{clearTimeout(timeout);v.pause();resolve()})
         v.play().catch(reject)
       })
       const ctx=new OffscreenCanvas(v.videoWidth,v.videoHeight).getContext('2d')
       ctx.drawImage(v,0,0)
       info.push({w:v.videoWidth,h:v.videoHeight,bytes:data.size,corner:[...ctx.getImageData(10,10,1,1).data].slice(0,3)})
       URL.revokeObjectURL(v.src)
       v.remove()
     }
     return info
   },result.clips)
   for (const [i,video] of videos.entries()) {
     const row=result.rows.find(r=>r.clip===i)
     assert(video.bytes>0 && video.w===result.clips[i].width && video.h===result.clips[i].height)
     // VP8 is lossy. The two fixture backgrounds differ by over 70 levels.
     assert(video.corner.every((n,j)=>Math.abs(row.corner[j]-n)<18),'首帧与对应页签不符 '+i+JSON.stringify(video))
   }
   result.videos=videos
   execFileSync('unzip',['-q',path.join(out,'tabs.zip'),'-d',path.join(temp,'readback')])
   const dir=path.join(temp,'readback',(await readdir(path.join(temp,'readback')))[0])
   const store=createArchive(path.join(temp,'tab-import'))
   const stats=await store.importFolder(dir)
   assert.equal(stats.failed,0)
   assert.equal(stats.addedFrames,result.rows.length)
   for (const name of ['capture.json','session.json']) {
     const data=await readFile(path.join(dir,name),'utf8')
     assert(!/demo-secret|127\.0\.0\.1|private|tabId|windowId|\/child|\/grandchild/.test(data))
   }
   await review.locator('#footage').click()
   await review.waitForFunction(()=>document.querySelector('video').readyState>=2)
   await review.locator('#rows button').nth(1).click()
   await review.waitForFunction(()=>document.querySelector('#part').value==='1' && !document.querySelector('video').hidden && document.querySelector('video').readyState>=2)
   await delay(240)
   await review.screenshot({path:path.join(out,'tabs-review.png')})
   await review.locator('#play').click()
   await review.waitForFunction(()=>Number(document.querySelector('#part').value)>=2 && !document.querySelector('video').paused)
   await review.locator('#pictures').click()
   await review.locator('#remove').click()
   await review.locator('dialog button[value=delete]').click()
   await review.waitForFunction(()=>document.querySelector('#summary').textContent.includes('没有本机'))
   await review.close()
   await page.bringToFront()
   await pop('start',page,{shotsOnly:true})
   await onTab('shots only')
   // Unchanging pixels should not require multiple local blobs.
   for (let i=0;i<16;i++) {await page.mouse.click(12,12);await delay(90)}
   const otherOrigin='http://127.0.0.1:'+outside.address().port
   await page.evaluate(url=>document.querySelector('a').href=url,otherOrigin)
   const different=await openLink(page)
   const paused=await until(async()=>{const s=await state();return s.phase==='paused' && s},'不同端口必须暂停')
   await different.mouse.click(12,12)
   await delay(200)
   assert.equal((await state()).count,paused.count)
   await pop('resume',different)
   await onTab('confirmed new origin')
   await different.mouse.click(12,12)
   await delay(250)
   await different.close()
   await onTab('return from confirmed origin')
   const unrelated=await c.newPage()
   await unrelated.goto(base+'/unrelated')
   const held=await until(async()=>{const s=await state();return s.phase==='paused' && s},'无关页签必须暂停')
   await unrelated.locator('button').click()
   await delay(300)
   assert.equal((await state()).count,held.count)
   await unrelated.close()
   await page.bringToFront()
   assert.equal((await state()).phase,'paused')
   await pop('resume')
   await onTab('original again')
   await page.evaluate(()=>document.querySelector('a').href='/login')
   const auth=await openLink(page)
   await until(async()=>(await state()).phase==='paused','认证页必须暂停')
   await auth.close()
   await page.bringToFront()
   const end=c.waitForEvent('page')
   await pop('stop')
   const last=await end
   await last.waitForSelector('#export:enabled')
   const savings=await last.evaluate(async()=>{
     const db=await import('./db.js'),take=await db.meta(),steps=await db.steps()
     const pngs=steps.filter(s=>s.image).map(s=>s.image)
     const unique=new Map(pngs.map(s=>[s.key,s.bytes]))
     return {clips:take.clips.length,n:steps.length,pngs:pngs.length,unique:unique.size,missing:steps.filter(s=>!s.image).map(s=>s.index+1),
       local:[...unique.values()].reduce((a,b)=>a+b,0),exported:pngs.reduce((a,b)=>a+b.bytes,0),raw:pngs.reduce((a,b)=>a+b.originalBytes,0)}
   })
   console.log('protected, shots only',savings)
   assert.equal(savings.clips,0)
   assert.equal(savings.n,21)
   assert.equal(savings.n,savings.pngs)
   assert(savings.unique<savings.pngs && savings.local<savings.exported && savings.exported<savings.raw)
   assert(await last.locator('#footage').isDisabled())
   result.savings=savings
   await writeFile(path.join(out,'tabs.json'),JSON.stringify(result,null,2))
   console.log('PASS tabs')
 }
} finally {
 await c?.close();server.close();outside.close();tls?.close();await rm(temp,{recursive:true,force:true})
}
