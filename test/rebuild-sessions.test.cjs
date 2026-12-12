'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {rebuildSessions} = require('../src/rebuild-sessions.cjs');

const report = {schemaVersion:4, demoId:'访谈原型', events:[{type:'activate'}]};
const session = {report,frames:[],title:'访谈'};

test('通用 v4 缺图会选择 Demo，并在选错包时给出原因',async () => {
  let disposed = false, picked = 0;
  const result = await rebuildSessions({
    ids:['session'],
    archive:{open:async () => session,legacy:async () => null},
    choosePackage:async () => {
      picked++;
      return {entries:[{title:'其他原型',path:'index.html',id:'other'}],dispose:async () => { disposed=true; }};
    },
    createView:async () => { throw new Error('不匹配的 Demo 不应被打开'); },
  });
  assert.equal(picked,1);
  assert.equal(result.unavailable,1);
  assert.equal(result.failed,0);
  assert.match(result.details[0].reason,/访谈原型/);
  assert.equal(disposed,true);
});

test('完整访谈跳过文件选择；取消缺图任务保留原报告',async () => {
  let picks=0;
  const options = {ids:['session'],choosePackage:async () => { picks++; return null; }};
  const complete = await rebuildSessions({...options,archive:{open:async () => ({...session,frames:[0]})}});
  assert.equal(complete.skipped,1);
  assert.equal(picks,0);
  assert.equal(await rebuildSessions({...options,archive:{open:async () => session}}),null);
  assert.equal(picks,1);
});

test('估算间隔标记随重演参考图保存、重试和分享，连点停点不修改公开报告',async t=>{
  const {createArchive}=require('../src/archive.cjs');
  const {createWorkspaces}=require('../src/workspaces.cjs');
  const {toMarkdown}=require('../src/report.cjs');
  const {formatFrameDiagnostic}=require('../ui/step-media.js');
  const fs=require('node:fs/promises'),path=require('node:path'),{tmpdir}=require('node:os');
  const root=await fs.mkdtemp(path.join(tmpdir(),'rebuild-burst-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const archive=createArchive(path.join(root,'sessions'),createWorkspaces(path.join(root,'rooms')));
  const entry={id:'fixture',path:'fixture.html',title:'连点'};
  const id=await archive.create({title:entry.title,startedAt:1000});
  const events=['连续点击 4 次 · 已展开','连续点击 4 次','连续点击 4 次 · 已收起'].map((result,i)=>({
    at:1000+i*1000,type:'activate',target:'按钮',view:'列表',viewportW:390,viewportH:500,
    repeatCount:4,burstMs:540,x:12,y:12,result,
  }));
  await archive.finish(id,{schemaVersion:4,demoId:entry.title,startedAt:1000,events});
  const sessionFile=path.join(root,'sessions',id,'session.json');
  const original=await fs.readFile(sessionFile);
  const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNIEREBAAFsAI008bMsAAAAAElFTkSuQmCC','base64');
  const options={archive,ids:[id],choosePackage:async()=>({entries:[entry],dispose:async()=>{}}),
    createView:async()=>{
      let index=0;
      return {wc:{
        executeJavaScript:async()=>true,
        executeJavaScriptInIsolatedWorld:async()=>index++===0 ? {verified:true,estimatedBurstTiming:true} :
          '连点重演结果未核实，录制时未记录可对照的操作结果（点击间隔为估算值）',
        capturePage:async()=>({isEmpty:()=>false,toPNG:()=>pixel}),
      },dispose:async()=>{}};
    },
  };
  assert.equal((await rebuildSessions(options)).addedFrames,1);
  assert.equal((await rebuildSessions(options)).addedFrames,0);
  const originalSession=await archive.open(id);
  assert.deepEqual(await fs.readFile(sessionFile),original);
  const share=path.join(root,'share');
  await fs.mkdir(share);
  assert.equal((await archive.exportFolders([id],share)).exported,1);
  const copy=createArchive(path.join(root,'copy'),createWorkspaces(path.join(root,'copy-rooms')));
  assert.equal((await copy.importFolder(share)).imported,1);
  for (const saved of [originalSession,await copy.open(id)]) {
    assert.deepEqual(saved.reconstructed,[0]);
    assert.deepEqual(saved.frames,[0]);
    const [verified,unverified,next]=saved.frameDiagnostics;
    assert.deepEqual(verified.replay,{status:'reconstructed',estimatedBurstTiming:true});
    assert.match(formatFrameDiagnostic(verified).replay,/点击间隔为估算值/);
    assert.match(unverified.replay.reason,/连点重演结果未核实.*估算/);
    assert.equal(next.replay.blockedByStep,1);
    assert.match(toMarkdown(saved.report,saved),/重演参考图（点击间隔为估算值）/);
  }
});

test('分章保存准确缺图原因，跳过已有图片，并为每场返回进度',async () => {
  const {createArchive}=require('../src/archive.cjs');
  const {createWorkspaces}=require('../src/workspaces.cjs');
  const fs=require('node:fs/promises'),path=require('node:path'),{tmpdir}=require('node:os');
  const root=await fs.mkdtemp(path.join(tmpdir(),'rebuild-diagnosis-'));
  try {
    const library=createWorkspaces(path.join(root,'workspaces'));
    const store=createArchive(path.join(root,'sessions'),library);
    const id=await store.create({title:'双方案',startedAt:new Date().toISOString()});
    const events=['first','first','other'].map((key,i)=>({demoKey:key,at:1000+i*1000,type:i===2?'switch':'input',view:'首页'}));
    await store.finish(id,{schemaVersion:4,demoId:'双方案',startedAt:1000,endedAt:4000,events});
    const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNIEREBAAFsAI008bMsAAAAAElFTkSuQmCC','base64');
    await store.putFrame(id,1,pixel);
    const progress=[];
    const stats=await rebuildSessions({archive:store,ids:[id],choosePackage:async()=>({entries:[],dispose:async()=>{}}),onProgress:p=>progress.push(p)});
    assert.equal(stats.unavailable,2);
    const saved=await store.open(id);assert.deepEqual(saved.replayIssues.map(i=>[i.start,i.end]),[[0,0],[2,2]]);
    assert.match(saved.replayIssues[1].reason,/第 3 步/);
    assert.deepEqual(progress.map(x=>x.state),['running','partial']);
    await assert.rejects(store.setReplayIssues(id,[{start:0,end:5,reason:'超出范围'}]));
    const destination=path.join(root,'portable');await fs.mkdir(destination);
    assert.equal((await store.exportFolders([id],destination)).exported,1);
    const copy=createArchive(path.join(root,'copy'),createWorkspaces(path.join(root,'copy-workspaces')));
    const imported=await copy.importFolder(destination);assert.equal(imported.imported,1);
    assert.deepEqual((await copy.open(id)).replayIssues,saved.replayIssues);
    assert.deepEqual((await copy.open(id)).frames,[1]);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('第 28 步有现场图仍可构成停点，取消与重试保留下游的现场漏图原因',async t=>{
  const {createArchive}=require('../src/archive.cjs');
  const {toMarkdown}=require('../src/report.cjs');
  const fs=require('node:fs/promises'), path=require('node:path'),{tmpdir}=require('node:os');
  const root=await fs.mkdtemp(path.join(tmpdir(),'studio-frame-diagnostics-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=createArchive(root), id=await store.create({title:'访谈原型',startedAt:'2026-12-01T00:00:00.000Z'});
  const entry={id:'fixture',path:'fixture.html',title:'访谈原型'};
  const missing=new Map([[39,'interrupted'],[42,'unknown_legacy'],[47,'navigating'],[68,'queue_full']]);
  const events=Array.from({length:69},(_,i)=>({at:1000+i*100,type:'activate',target:'确定',view:'列表',
    viewportW:390,viewportH:500,x:12,y:12}));
  const raw={schemaVersion:4,demoId:entry.title,startedAt:1000,endedAt:9000,events};
  const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNIEREBAAFsAI008bMsAAAAAElFTkSuQmCC','base64');
  await store.finish(id,raw,{frameDiagnostics:[...missing].filter(([,status])=>status!=='unknown_legacy')
    .map(([index,status])=>({index,capture:{status}}))});
  for (let index=0;index<events.length;index++) if (!missing.has(index)) await store.putFrame(id,index,pixel);
  await store.setReplayIssues(id,[{start:39,end:39,reason:'第 28 步：记录的位置或名称没有命中相符的可操作控件'}]);
  const legacy=await store.open(id);
  assert.equal(legacy.frameDiagnostics[27].replay.status,'step_unreproducible');
  assert.equal(legacy.frameDiagnostics[39].replay.blockedByStep,27);
  assert.equal(legacy.frameDiagnostics[42].capture.status,'unknown_legacy');
  const stateFile=path.join(root,id,'session.json');
  const originalReport=await fs.readFile(stateFile);
  let stopAt=27, ownSkip=-1, executed=[];
  const options={archive:store,ids:[id],choosePackage:async()=>({entries:[entry],dispose:async()=>{}}),
    createView:async()=>({
      wc:{
        executeJavaScript:async()=>true,
        executeJavaScriptInIsolatedWorld:async()=>{
          const index=executed.length;
          executed.push(index);
          if (index===stopAt) return '记录的位置或名称没有命中相符的可操作控件';
          if (index===ownSkip) return {skip:'报告只记录了字段被修改，没有保存输入原文'};
          return '';
        },
        capturePage:async()=>({isEmpty:()=>false,toPNG:()=>pixel}),
      },
      dispose:async()=>{},
    }),
  };
  assert.equal((await rebuildSessions(options)).addedFrames,0);
  assert.equal(executed.at(-1),27);
  const blocked=await store.open(id);
  assert.equal(blocked.frameDiagnostics[27].capture.status,'captured');
  assert.equal(blocked.frameDiagnostics[27].replay.status,'step_unreproducible');
  for (const [index,status] of missing) {
    assert.deepEqual(blocked.frameDiagnostics[index],{index,capture:{status},replay:{status:'blocked_upstream',
      blockedByStep:27,blockedReason:'记录的位置或名称没有命中相符的可操作控件'}});
  }
  assert.match(toMarkdown(blocked.report,blocked),/快速连操打断.*补图止于第 28 步/);
  assert.equal(await rebuildSessions({...options,choosePackage:async()=>null}),null);
  assert.deepEqual((await store.open(id)).frameDiagnostics,blocked.frameDiagnostics);
  stopAt=-1; ownSkip=42; executed=[];
  assert.equal((await rebuildSessions(options)).addedFrames,3);
  const after=await store.open(id);
  assert.deepEqual(after.reconstructed,[39,47,68]);
  assert.equal(after.frameDiagnostics[27].replay.status,'not_run');
  assert.equal(after.frameDiagnostics[42].replay.status,'step_unreproducible');
  for (const [index,status] of missing) assert.equal(after.frameDiagnostics[index].capture.status,status);
  assert.deepEqual(await fs.readFile(stateFile),originalReport);
});
