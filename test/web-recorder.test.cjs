'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs/promises')
const path=require('node:path')
const base=path.join(__dirname,'../web-recorder/unpacked')
const manifest=require('../web-recorder/unpacked/manifest.json')
const common=import('../web-recorder/unpacked/common.js')
const {normalizedStepGesture}=require('../ui/step-media.js')

test('单页签版本保留原有权限，接续版本仅额外允许按站申请访问及接收页签画面', async()=>{
  assert.equal(manifest.manifest_version,3)
  const {singleTabManifest}=await import('../web-recorder/variants.js')
  const basic=singleTabManifest(manifest)
  assert.deepEqual(basic.permissions.slice().sort(),['activeTab','offscreen','scripting','tabCapture'])
  assert.equal(basic.optional_host_permissions,undefined)
  assert.deepEqual(manifest.permissions.slice().sort(),['activeTab','debugger','offscreen','scripting','tabCapture'])
  assert.deepEqual(manifest.optional_host_permissions,['https://*/*','http://*/*'])
  for (const key of ['host_permissions','content_scripts','externally_connectable']) {
    assert.equal(basic[key],undefined)
    assert.equal(manifest[key],undefined)
  }
  assert.match(manifest.content_security_policy.extension_pages,/connect-src 'none'/)
  for (const entry of [manifest.background.service_worker,manifest.action.default_popup,...Object.values(manifest.icons)]) await fs.access(path.join(base,entry))
  const script=await fs.readFile(path.join(base,'content.js'),'utf8')
  assert.doesNotMatch(script,/\.value\b|\.innerHTML|\.cookie|\.outerHTML|\.keyCode|localStorage|sessionStorage/)
  const worker=await fs.readFile(path.join(base,'worker.js'),'utf8')
  assert.deepEqual([...worker.matchAll(/chrome\.debugger\.sendCommand\([^,]+,'([^']+)'/g)].map(x=>x[1]),['Page.startScreencast','Page.screencastFrameAck'])
  const {sitePattern}=await common
  assert.equal(sitePattern('https://sub.site.test:9000/work?a=1'),'https://sub.site.test/*')
  assert.equal(sitePattern('http://127.0.0.1:8000/'),'http://127.0.0.1/*')
})
test('Auto 版用前台页签截图接续，无调试器权限，普通版不扩大权限',async()=>{
  const {autoManifest,singleTabManifest}=await import('../web-recorder/variants.js')
  const {automaticBuild}=await import('../web-recorder/unpacked/sites.js')
  const auto=autoManifest(manifest)
  assert(automaticBuild(auto))
  assert(!automaticBuild(manifest))
  assert(!automaticBuild(singleTabManifest(manifest)))
  assert(!automaticBuild({...manifest,host_permissions:['https://*/*','http://*/*']}))
  assert.deepEqual(auto.host_permissions,['<all_urls>'])
  assert.deepEqual(auto.permissions,['activeTab','scripting','tabCapture','offscreen','webNavigation'])
  for (const key of ['optional_host_permissions','content_scripts','externally_connectable']) assert.equal(auto[key],undefined)
  assert.equal(manifest.host_permissions,undefined)
  assert(!manifest.permissions.includes('webNavigation'))
  const worker=await fs.readFile(path.join(base,'worker.js'),'utf8')
  assert.doesNotMatch(worker,/chrome\.permissions\.request\(/)
  assert.match(worker,/onCreatedNavigationTarget/)
})
test('混合站点按公共后缀建议范围，托管租户、内网地址和端口保留边界',async()=>{
  const {suggestedSite,recordingSites,matchesSite}=await import('../web-recorder/unpacked/sites.js')
  assert.equal(suggestedSite('https://beta.shop.example.com.cn:8443'),'https://*.example.com.cn:8443')
  assert.equal(suggestedSite('https://gray.portal.example.co.uk'),'https://*.example.co.uk')
  assert.equal(suggestedSite('https://beta.project.github.io'),'https://*.project.github.io')
  for (const host of ['localhost:4100','127.0.0.1:7890','intranet','beta.private.internal','[::1]:4567']) {
    assert.equal(suggestedSite('http://'+host),'http://'+host)
  }
  const scope=recordingSites('https://beta.shop.example.com.cn:8443','*.shop.example.com.cn:8443，portal.example.org\nHTTPS://PORTAL.EXAMPLE.ORG/')
  assert.deepEqual(scope,['https://*.shop.example.com.cn:8443','https://portal.example.org'])
  for (const origin of ['https://shop.example.com.cn:8443','https://staging.us.shop.example.com.cn:8443','https://portal.example.org'])
    assert(matchesSite(scope,origin))
  for (const origin of ['https://shop.example.com.cn','http://shop.example.com.cn:8443','https://other.example.com.cn:8443',
    'https://notshop.example.com.cn:8443','https://shop.example.com.cn.bad.test:8443','https://beta.portal.example.org',null])
    assert(!matchesSite(scope,origin))
})
test('跨站许可只合并本次所缺的范围，保留已有授权，浏览器覆盖端口时采集范围仍独立',async()=>{
  const {recordingSites,permissionsFor,matchesSite}=await import('../web-recorder/unpacked/sites.js')
  const current='https://beta.example.com'
  const entries=recordingSites(current,'*.example.com, *.shop.example.com, prod.example.com:8443;shop.example.cn;http://demo.example.cn')
  assert.deepEqual(permissionsFor(entries),['https://*.example.com/*','https://shop.example.cn/*','http://demo.example.cn/*'])
  assert.deepEqual(permissionsFor(entries,['https://beta.example.com/*','*://*.example.cn/*']),['https://*.example.com/*'])
  assert.deepEqual(permissionsFor(entries,['https://*/*','http://demo.example.cn/*']),[])
  assert.deepEqual(permissionsFor(entries,['<all_urls>']),[])
  assert.deepEqual(permissionsFor(recordingSites(current),['https://*.example.com/*']),[])
  assert(!matchesSite(entries,'https://abc.example.com:8443'))
  assert(matchesSite(entries,'https://prod.example.com:8443'))
  assert.deepEqual(recordingSites(current,'shop.example.cn'),['https://shop.example.cn',current])
})
test('禁止公共后缀通配、无界权限、带凭据的网址和模糊规则',async()=>{
  const {recordingSites}=await import('../web-recorder/unpacked/sites.js')
  for (const value of ['*','<all_urls>','*://*/*','https://*/*','*.com.cn','*.co.uk','*.github.io','*.127.0.0.1','*.internal',
    'http://*.localhost','a.*.org','*.example..org','https://demo.example.com/login','https://name@domain.test',
    'file:///home','https://%2A.example.org','https://beta.example.org/?s=token','https://example.org#fragment'])
    assert.throws(()=>recordingSites('https://example.com',value),/业务域名/,value)
})
test('录制模式只写入采集说明，旧访谈沿用严格保护标识',async()=>{
  const {privacyName}=await common
  const {files}=await import('../web-recorder/unpacked/archive.js')
  assert.equal(privacyName(undefined),'严格保护')
  for (const privacy of ['design','strict']) {
    assert.equal(privacyName(privacy),privacy==='design'?'设计验证':'严格保护')
    const take={startedAt:0,ms:0,privacy,finished:true,clips:[],sizes:[]}
    const exported={}
    for await (const [file,blob] of files(take,[])) exported[path.basename(file)]=JSON.parse(await blob.text())
    assert.equal(exported['capture.json'].privacy,privacy)
    assert.equal(exported['session.json'].schemaVersion,4)
    assert.equal(exported['session.json'].privacy,undefined)
  }
})
test('逐行解码验证真彩色 PNG 无损、校验和正确，透明图回退',async()=>{
  const {encodePNG}=await import('../web-recorder/unpacked/png.js')
  const {inflateSync,crc32}=require('node:zlib')
  const width=71,height=39,rgba=Uint8Array.from({length:width*height*4},(_,i)=>i%4===3 ? 255 : (i*i>>3)^i)
  const png=Buffer.from(await (await encodePNG(rgba,width,height)).arrayBuffer())
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  let decoded
  for(let i=8;i<png.length;) {
    const len=png.readUInt32BE(i),name=png.toString('ascii',i+4,i+8)
    assert.equal(crc32(png.subarray(i+4,i+8+len)),png.readUInt32BE(i+8+len))
    if (name==='IHDR') {
      assert.equal(png.readUInt32BE(i+8),width)
      assert.equal(png.readUInt32BE(i+12),height)
      assert.equal(png[i+17],2)
    }
    if (name==='IDAT') decoded=inflateSync(png.subarray(i+8,i+8+len))
    i+=12+len
  }
  const rgb=Buffer.alloc(width*height*3)
  for(let y=0,k=0;y<height;y++) {
    const mode=decoded[k++]
    assert([1,2,4].includes(mode))
    for(let x=0;x<width*3;x++) {
      const n=y*width*3+x,a=x<3?0:rgb[n-3],b=y?rgb[n-width*3]:0,c=x>=3 && y?rgb[n-width*3-3]:0
      const p=a+b-c,near=[a,b,c].sort((u,v)=>Math.abs(u-p)-Math.abs(v-p))[0]
      rgb[n]=decoded[k++]+(mode===1?a:mode===2?b:near)
    }
  }
  assert.deepEqual(rgb,Buffer.from(rgba.filter((_,i)=>i%4!==3)))
  rgba[3]=254
  await assert.rejects(encodePNG(rgba,width,height),/透明/)
})
test('受保护的认证页、本地文件、携带账户的 URL 和不可信地址不启动',async()=>{
  const {sensitive}=await common
  for(const url of ['file:///t.html','chrome://extensions','about:blank','https://sso.test/q','https://a.test/auth','https://a.test/#/login?q=name','https://a.test/mfa','https://a.test/登录','https://a:b@test/','invalid']) assert.equal(sensitive(url),true,url)
  for(const url of ['https://work.test/projects?login=1','http://localhost:1234/#/orders']) assert.equal(sensitive(url),false,url)
})
test('录屏含黑边时按当步视口还原，横向、纵向及 125% 缩放沿用客户端坐标',async()=>{
  const {contentBox,fit,ratioFits,matches}=await common
  for (const [w,h] of [[1240,740],[640,800],[512,640],[1365,767],[2560,1080],[390,844]]) {
    const v={w,h,dpr:1,scale:1,revision:0}
    const box=contentBox(1920,1440,v)
    assert(box.x===0||box.y===0)
    assert(box.x+box.w<=1920 && box.y+box.h<=1440)
    const [a,b]=fit(box.w,box.h,1920,1440)
    assert(ratioFits(a,b,v))
    const gesture=normalizedStepGesture({type:'activate',viewportW:w,viewportH:h,x:w*.75,y:h*.5},a/b)
    assert.deepEqual(gesture.point,[.75,.5])
    assert(matches(v,{...v}))
    for(const changed of [{dpr:1.25},{scale:1.25},{revision:1},{w:w+1},{h:h-1}]) assert(!matches(v,{...v,...changed}))
  }
  assert.deepEqual(contentBox(1920,1440,{w:640,h:800}),{x:384,y:0,w:1152,h:1440})
  assert(!ratioFits(1200,800,{w:640,h:800}))
})
test('缺图保留原顺序并与 Studio 目录导入的文件名一致',async()=>{
  const {screenName}=await common
  assert.equal(screenName(0,{view:'页面 1'}),'step-01-1.png')
  assert.equal(screenName(10,{view:'页面 3'}),'step-11-3.png')
  assert.equal(screenName(100,{view:'未命名'}),'step-101-unknown.png')
})
test('异步加载的页面名仅补到本次到达，已操作的页面改名后仍能按时间回看',async()=>{
  const {TabHistory,stateAtTime}=await import('../web-recorder/unpacked/tabs.js')
  const tabs=new TabHistory()
  tabs.enter(300,'伙伴工作台',0)
  const arrival=tabs.states.length
  tabs.enter(300,'伙伴工作台',200,false,true)
  tabs.order.push(301)
  tabs.snapshot(260)
  tabs.rename(300,'审批中心',540,arrival)
  tabs.rename(301,'后台标题',570)
  tabs.rename(300,'待我审批',710)
  tabs.rename(300,'待我审批',790)
  const names=tabs.states.map(s=>s.tabs[0].view)
  assert.deepEqual(names,['伙伴工作台','审批中心','审批中心','待我审批'])
  assert(tabs.states.every(s=>!s.tabs[1]?.view))
  const clip={tabState:0,lastTabState:3}
  assert.equal(names[stateAtTime(tabs.states,180,clip)],'伙伴工作台')
  assert.equal(names[stateAtTime(tabs.states,220,clip)],'审批中心')
  assert.equal(names[stateAtTime(tabs.states,711,clip)],'待我审批')
})
test('带页面名的跳转精简后保留来源与去向，导入 Studio 保持两个不同的页面 ID',async()=>{
  const {selectedRecording}=await import('../web-recorder/unpacked/selection.js')
  const {files}=await import('../web-recorder/unpacked/archive.js')
  const {normalizeReport}=require('../src/report.cjs')
  const take={startedAt:1000,ms:1800,finished:true,privacy:'design',clips:[],sizes:[],
    tabStates:[{ms:500,active:1,tabs:[{n:1,view:'订单详情'}]}]}
  const source={at:1500,type:'navigate',target:'页面导航',via:'unknown',result:'进入订单详情',
    view:'订单列表',pageId:'page-0000001',pageSource:'heading',
    nextView:'订单详情',nextPageId:'page-0000002',nextPageSource:'breadcrumb'}
  const result=selectedRecording(take,[{ms:20},{ms:500,event:source,tabState:0}],{start:1,end:1,omitted:[]})
  const output={}
  for await (const [file,blob] of files(result.take,result.steps)) output[path.basename(file)]=JSON.parse(await blob.text())
  assert.deepEqual(normalizeReport(output['session.json']).events,[source])
  assert.equal(output['capture.json'].tabStates[0].tabs[0].view,'订单详情')
})
test('模拟页签按当时顺序回放，新建、切回、关页返回有独立记录且不泄漏实际页签 ID',async()=>{
  const {TabHistory,stateAtTime}=await import('../web-recorder/unpacked/tabs.js')
  const tabs=new TabHistory(),root=61505,old=65211,child=87900
  tabs.order=[old,root]
  assert.equal(tabs.enter(root,'页面 1',0),undefined)
  assert.deepEqual(tabs.states[0].tabs.map(t=>t.n),[2,1])
  assert.equal(tabs.states[0].tabs[0].view,undefined)
  assert.equal(tabs.enter(old,'页面 1',20).kind,'switch')
  assert.equal(tabs.enter(root,'页面 1',25).kind,'back')
  tabs.created.add(child)
  assert.deepEqual(tabs.enter(child,'页面 2',45),{kind:'open',from:1,to:3})
  tabs.enter(child,'页面 3',60)
  assert.equal(tabs.snapshot(65),false)
  assert.equal(tabs.states[3].tabs.at(-1).view,'页面 2')
  tabs.forget(child)
  assert.deepEqual(tabs.enter(root,'页面 1',100),{kind:'close',from:3,to:1})
  assert.equal(tabs.states.at(-1).tabs.length,2)
  assert.equal(tabs.states[3].tabs.length,3)
  assert.equal(tabs.enter(root,'页面 1',120,true).kind,'return')
  const clip={tabState:3,lastTabState:4}
  assert.equal(stateAtTime(tabs.states,0,clip),3)
  assert.equal(stateAtTime(tabs.states,60,clip),4)
  assert.equal(stateAtTime(tabs.states,100,clip),4)
  assert.equal(stateAtTime(undefined,0,clip),undefined)
  assert.doesNotMatch(JSON.stringify(tabs.states),/61505|65211|87900/)
})
test('后台关闭和移出窗口不冒充当前页签关闭，重复的页面仍可区分页签',async()=>{
  const {TabHistory}=await import('../web-recorder/unpacked/tabs.js')
  const tabs=new TabHistory()
  tabs.enter(50,'页面 1',0)
  tabs.enter(54,'页面 1',1)
  tabs.enter(58,'页面 1',2)
  tabs.forget(54)
  tabs.snapshot(3)
  assert.deepEqual(tabs.states.at(-1).tabs.map(t=>t.n),[1,3])
  assert.equal(tabs.states.at(-1).active,3)
  tabs.forget(58,false)
  assert.equal(tabs.enter(50,'页面 1',5).kind,'back')
})
test('整理范围可向前后扩展，单步排除可恢复且至少保留一步',async()=>{
  const {allSteps,editRange,stepSelection}=await import('../web-recorder/unpacked/selection.js')
  const all=allSteps(6)
  const change=(r,op,i)=>editRange(6,r,op,i)
  const kept=r=>stepSelection(6,r)
  const omit=change(all,'toggle',2)
  const middle=change(change(omit,'start',1),'end',4)
  assert.deepEqual(kept(middle),[1,3,4])
  assert.deepEqual(kept(change(change(middle,'start',0),'end',5)),[0,1,3,4,5])
  assert.deepEqual(kept(change(middle,'toggle',2)),[1,2,3,4])
  assert.deepEqual(change(middle,'reset'),all)
  const one=change(middle,'end',1)
  assert.deepEqual(kept(one),[1])
  assert.throws(()=>change(one,'toggle',1),/至少保留/)
  assert.throws(()=>change(one,'start',3),/终点/)
  assert.throws(()=>stepSelection(0,allSteps(0)),/范围/)
  assert.deepEqual(kept(all),[0,1,2,3,4,5])
})
test('精简导出对齐时间和原始步骤，缺图不挪用，完全隔离视频和未选行为',async()=>{
  const {selectedRecording}=await import('../web-recorder/unpacked/selection.js')
  const {files}=await import('../web-recorder/unpacked/archive.js')
  const take={startedAt:1000,ms:7000,finished:true,clips:[{id:1}],sizes:[{at:0,w:900},{at:800,w:1000},{at:6000,w:1500}],
    tabStates:[{ms:0,active:1},{ms:2000,active:2}],gaps:[{from:1900,duration:300}]}
  const original=[500,1000,1500,2200,3500].map((ms,i)=>({ms,index:i*2,wall:1100+ms,clip:1,tabState:i<3?0:1,gap:i===3?0:undefined,
    event:{at:1000+ms,type:'activate',target:i===2?'不应导出的内容':'保存'}}))
  const before=structuredClone({take,original})
  const result=selectedRecording(take,original,{start:1,end:3,omitted:[2]})
  assert.deepEqual(result.steps.map(s=>[s.sourceStep,s.index,s.ms,s.clip]),[[2,2,0,null],[4,6,1200,null]])
  assert.deepEqual(result.take.sizes,[{at:0,w:1000}])
  assert.deepEqual(result.take.gaps,[{from:900,duration:300}])
  assert.deepEqual(result.take.tabStates,[{ms:0,active:1},{ms:1000,active:2}])
  const output={}
  for await (const [file,blob] of files(result.take,result.steps,true)) output[path.basename(file)]=JSON.parse(await blob.text())
  assert.deepEqual(Object.keys(output),['session.json','capture.json'])
  assert.doesNotMatch(JSON.stringify(output),/不应导出的内容/)
  assert.deepEqual(output['capture.json'].frames.map(f=>f.source),['missing','missing'])
  assert.equal(Date.parse(output['session.json'].startedAt),2000)
  assert.equal(Date.parse(output['session.json'].endedAt),3200)
  assert.deepEqual({take,original},before)
  const single=selectedRecording(take,original,{start:3,end:3,omitted:[]})
  assert.equal(single.take.ms,0)
  assert.equal(single.steps[0].tabState,0)
  assert.equal(single.steps[0].gap,undefined)
})
test('扩展打包和访谈下载在有无进度回调时都写入正确的 ZIP 目录',async()=>{
  const {zip}=await import('../web-recorder/unpacked/archive.js')
  const entries=[['a.txt',new Blob(['alpha'])],['b.txt',new Blob(['beta'])]]
  let seen=0
  for (const progress of [undefined,n=>{seen=n}]) {
    const data=Buffer.from(await (await zip(entries,progress)).arrayBuffer())
    assert.equal(data.readUInt16LE(data.length-12),entries.length)
    const first=data.readUInt32LE(data.length-6)
    assert.equal(data.readUInt32LE(first),0x02014b50)
  }
  assert.equal(seen,entries.length)
})
