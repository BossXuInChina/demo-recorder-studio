'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {createWorkspaces} = require('../src/workspaces.cjs')
const {createArchive} = require('../src/archive.cjs')
const {validateTrace,publicTrace,sha256} = require('../src/mobile-trace.cjs')
const {eventsWithHints,normalizeReport} = require('../src/report.cjs')
const {analyze} = require('../ui/step-timing.js')
const {playbackDelay} = require('../ui/step-media.js')
const {fixture,bundle,at} = require('./fixtures/mobile.cjs')
const {zipFixture} = require('./fixtures/zip.cjs')

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'dr-mobile-test-'))
  t.after(() => fs.rm(dir,{recursive:true,force:true}))
  function library(n='a') {
    const ws = createWorkspaces(path.join(dir,n,'work'))
    return {ws,archive:createArchive(path.join(dir,n,'sessions'),ws)}
  }
  const {ws,archive} = library()
  async function send(item,store=archive) {
    const file=path.join(dir,'录制.drsession')
    await fs.writeFile(file,bundle(item))
    return store.importSource(file)
  }
  return {dir,library,ws,archive,send}
}

test('移动录制包从原文件冻结，桌面改名或老版本已改写标题后仍可重传，内容冲突不会覆盖',async t => {
  const {send,archive,dir} = await temp(t)
  const item = fixture()
  assert.equal((await send(item)).imported,1)
  const saved = await archive.open(item.id)
  assert.equal(saved.demos[0].available,true)
  assert.deepEqual(saved.mobileTrace,item.trace)
  assert.equal(saved.frameDiagnostics.length,item.report.events.length)
  assert.ok(saved.frameDiagnostics.every(step=>step.capture.status==='mobile_trace_only' && step.replay.status==='not_run'))
  const capture = JSON.parse(await fs.readFile(path.join(dir,'a','sessions',item.id,'frame-diagnostics.json'),'utf8'))
  assert.equal(capture.steps[0].capture.status,'mobile_trace_only')
  await archive.rename(item.id,'我的访谈')
  assert.equal((await send({...item,includeRaw:false})).skipped,1)
  const file = path.join(dir,'a','sessions',item.id,'session.json')
  await fs.writeFile(file,JSON.stringify({...saved.report,sessionTitle:'旧版改写的标题'}))
  assert.equal((await send(item)).skipped,1)
  const conflict = structuredClone(item)
  conflict.report.events[0].at++
  assert.equal((await send(conflict)).failed,1)
  conflict.report = item.report
  conflict.trace.steps[0].inputMeta.length++
  assert.equal((await send(conflict)).failed,1)
  assert.equal((await archive.open(item.id)).title,'我的访谈')
})

test('轨迹校验、离线入口和原包指纹先于会话入库；没有清单的 ZIP 不能伪装成录制包',async t => {
  const {send,archive,dir} = await temp(t)
  const item = fixture()
  assert.equal((await send({...item,traceDigest:'0'.repeat(64)})).failed,1)
  assert.equal((await send({...item,entryPath:'other.html'})).failed,1)
  assert.equal((await send({...item,rawHash:'1'.repeat(64)})).failed,1)
  for (const change of [s=>s.index++,s=>s.type='drag',s=>s.inputMeta.sample='text',s=>s.inputMeta.unused='data',s=>s.anchor.key='[unknown]']) {
    const bad=structuredClone(item)
    change(bad.trace.steps[0])
    assert.equal((await send(bad)).failed,1)
  }
  assert.deepEqual(await archive.list(),[])
  const file=path.join(dir,'no-manifest.drsession')
  await fs.writeFile(file,zipFixture([['session.json',JSON.stringify(item.report)]]))
  await assert.rejects(archive.importFile(file),/清单|studio-archive/)
})

test('离线 ZIP 的原包哈希与所选 catalog 入口分别核验，同文件选择不同入口',async t => {
  const {send,archive} = await temp(t)
  const zip=zipFixture([['catalog.json',JSON.stringify([{id:'first',htmlPath:'a.html'},{id:'second',htmlPath:'b.html'}])],
    ['a.html','<title>甲</title>'],['b.html','<title>乙</title>']])
  const a=fixture(), b=fixture()
  assert.equal((await send({...a,name:'catalog.zip',raw:zip,selectedEntryId:'first',entryPath:'a.html'})).imported,1)
  assert.equal((await send({...b,name:'catalog.zip',raw:zip,includeRaw:false,selectedEntryId:'second',entryPath:'b.html'})).imported,1)
  const da=(await archive.open(a.id)).demos[0], db=(await archive.open(b.id)).demos[0]
  assert.equal(da.versionId,db.versionId)
  assert.equal(db.entryId,'second')
})

test('分享归档保留可移植轨迹与校验，剥离模拟原文和可能回显原文的图片',async t => {
  const {send,archive,dir,library} = await temp(t)
  const item=fixture(), meta=item.trace.steps[0].inputMeta
  item.trace.allowSampleInputs=true; meta.sample='SAMP'
  await send(item)
  const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ocADAAKoAPWIFWfYAAAAAElFTkSuQmCC','base64')
  await archive.putReconstructedFrame(item.id,0,pixel)
  assert.equal((await archive.open(item.id)).mobileTrace.steps[0].inputMeta.sample,'SAMP')
  const dest=path.join(dir,'share')
  await fs.mkdir(dest)
  assert.deepEqual(await archive.exportFolders([item.id],dest),{exported:1,failed:0,exportedVersions:1})
  const root=path.join(dest,(await fs.readdir(dest))[0])
  const manifest=JSON.parse(await fs.readFile(path.join(root,'studio-archive.json')))
  const record=manifest.sessions[0], folder=path.join(root,record.folder)
  assert.equal(record.folder,'.')
  assert.equal(manifest.mobileExtensionVersion,1)
  const bytes=await fs.readFile(path.join(folder,'mobile-trace.json'))
  assert.equal(sha256(bytes),record.traceDigest)
  assert.doesNotMatch(bytes.toString(),/SAMP|sample/i)
  assert.doesNotMatch(await fs.readFile(path.join(folder,'session.json'),'utf8'),/SAMP/)
  assert.deepEqual(await fs.readdir(path.join(folder,record.screenshotsDir)),[])
  const markdown=await fs.readFile(path.join(folder,'行为报告.md'),'utf8')
  assert.match(markdown,/分享时已隐藏可能含模拟输入的画面/)
  assert.doesNotMatch(markdown,/SAMP/)
  const {archive:reader,ws:receiving}=library('b')
  assert.equal((await reader.importFolder(root)).imported,1)
  assert.deepEqual((await reader.open(item.id)).mobileTrace,publicTrace(item.trace))
  receiving.finishRebuild(item.id,'done')
  await reader.putReconstructedFrame(item.id,0,pixel)
  assert.equal((await send(item,reader)).skipped,1)
  assert.deepEqual((await reader.open(item.id)).frames,[])
  assert.equal(receiving.pendingRebuild(),item.id)
  assert.equal((await reader.open(item.id)).mobileTrace.steps[0].inputMeta.sample,'SAMP')
})

test('补图串行取号，未完成任务跨进程重开，从已发布但未写数据库的收据恢复绑定',async t => {
  const {send,dir,ws,library}=await temp(t)
  const a=fixture(), b=fixture()
  await send(a); await send(b)
  assert.equal(ws.pendingRebuild(),a.id)
  const restarted=library()
  assert.equal(restarted.ws.pendingRebuild(),a.id)
  restarted.ws.finishRebuild(a.id,'done')
  assert.equal(restarted.ws.pendingRebuild(),b.id)
  restarted.ws.finishRebuild(b.id,'waiting')
  assert.equal(restarted.ws.pendingRebuild(),undefined)
  await send(b)
  assert.equal(ws.pendingRebuild(),b.id)
  const fresh=library('recovery')
  await fs.cp(path.join(dir,'a','sessions'),path.join(dir,'recovery','sessions'),{recursive:true})
  await fresh.archive.recoverMobileImports()
  assert.ok([a.id,b.id].includes(fresh.ws.pendingRebuild()))
  assert.equal(fresh.ws.sessionInfo(a.id).demos[0].entryId,'sample.html')
})

test('后台区间按每个相邻间隔的实际重叠扣除，原始绝对时间保持可导出',() => {
  const item=fixture()
  item.report.events=[0,4000,15000,18000].map(ms=>({...item.report.events[0],at:at+ms}))
  item.trace.interruptions=[[at+3000,at+12000],[at+14000,at+15500]]
  validateTrace(item.trace,item.id,item.report)
  const events=eventsWithHints({report:item.report,mobileTrace:item.trace})
  assert.deepEqual(analyze(events).ms,[null,3000,2000,2500])
  assert.equal(playbackDelay(events[1],events[2],'2'),1000)
  assert.deepEqual(normalizeReport({...item.report,events}),item.report)
})
