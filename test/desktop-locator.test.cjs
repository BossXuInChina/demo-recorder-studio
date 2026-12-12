'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {launchHidden} = require('./fixtures/launch-hidden.cjs');
const {desktopLocator} = require('../shared/desktop-recorder.js');
const {rebuildEvents} = require('../src/event-replay.cjs');
const {createArchive} = require('../src/archive.cjs');
const {createWorkspaces} = require('../src/workspaces.cjs');
const {collectDesktopStep} = require('../src/desktop-trace.cjs');
const {toMarkdown} = require('../src/report.cjs');

const versionId='a'.repeat(64);
const entry={id:'locator-demo',title:'定位验证',path:'index.html'};
const base={at:1000,type:'activate',via:'mouse',view:'演示页面',target:'按钮',result:'已展开',viewportW:390,viewportH:500};
const demoKey='first';

test('Chromium 重演用无标注控件指纹和独立滚动容器，拒绝等证据、覆盖和禁用',{timeout:60000},async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'studio-locator-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const app = await launchHidden(root);
  const create=async html=>app.evaluate(async ({BrowserWindow},html)=>{
    const window=new BrowserWindow({width:390,height:500,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false}});
    await window.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));
    window.webContents.enableDeviceEmulation({screenPosition:'desktop',screenSize:{width:390,height:500},
      viewPosition:{x:0,y:0},viewSize:{width:390,height:500},deviceScaleFactor:1,scale:1});
    return window.id;
  },html);
  const evaluate=(id,code)=>app.evaluate(({BrowserWindow},{id,code})=>BrowserWindow.fromId(id).webContents.executeJavaScriptInIsolatedWorld(1001,[{code}]),{id,code});
  const dispose=id=>app.evaluate(({BrowserWindow},id)=>BrowserWindow.fromId(id)?.destroy(),id);
  const locator='('+desktopLocator.toString()+')()';
  const button=(extra='',tag='button')=>`<${tag} aria-expanded="false" ${extra}>确定</${tag}>`;
  const controls=`<script>
    window.addEventListener('click', e => {
      const node=e.target.closest('button,[role=tab]');
      if (!node || node.disabled) return;
      document.body.dataset.clicks=Number(document.body.dataset.clicks||0)+1;
      document.body.dataset.point=JSON.stringify([e.clientX,e.clientY]);
      node.setAttribute('aria-expanded','true');
    });
  </script>`;
  function html(contents,more='') {
    return '<!doctype html><meta charset="utf-8"><title>定位验证</title><style>'+
      'body{margin:0} main,form{position:absolute;inset:0} button,[role=tab]{display:block;position:absolute;left:42px;top:45px;width:80px;height:24px}'+
      '.moved button,.moved [role=tab]{left:78px;top:74px}'+more+'</style>'+contents+controls;
  }
  async function evidence(fixture,expression) {
    const id=await create(fixture);
    try { return await evaluate(id,expression); }
    finally { await dispose(id); }
  }
  async function replay(fixture,event,step) {
    const id=await create(fixture);
    const writes=[];
    try {
      const result=await rebuildEvents({report:{schemaVersion:4,demoId:entry.title,events:[event]},pack:{entries:[entry]},
        entry,existing:new Set(),desktopSteps:step && new Map([[0,step]]),versionId,
        createView:async()=>({wc:{
          executeJavaScript:code=>evaluate(id,code),
          executeJavaScriptInIsolatedWorld:(_,scripts)=>evaluate(id,scripts[0].code),
          capturePage:async()=>({isEmpty:()=>false,toPNG:()=>Buffer.from('verified')}),
        },dispose:async()=>{}}),
        putFrame:async index=>{writes.push(index);},
      });
      const state=await evaluate(id,`({clicks:Number(document.body.dataset.clicks||0),point:JSON.parse(document.body.dataset.point||'null'),
        scroll:[...document.querySelectorAll('.scroller')].map(el=>el.scrollTop)})`);
      return {result,writes,state};
    } finally { await dispose(id); }
  }
  try {
    const event={...base,x:60,y:50};
    const anchor=await evidence(html('<main>'+button()+'</main>'),locator+".anchorFor(document.querySelector('button'),60,50)");
    assert.deepEqual({text:anchor.text,path:anchor.path,scope:anchor.scope.tag},{text:'确定',path:'button:1',scope:'main'});
    assert.deepEqual(anchor.attrs,{});
    assert.deepEqual([anchor.rx,anchor.ry],[.225,.208]);
    const step={versionId,anchor};
    const counter=html('<main>'+button()+'</main>').replace(controls,`<script>
      let last=-1000;
      document.querySelector('button').onclick=event=>{
        const now=performance.now();
        if (now-last<110) return;
        last=now;
        document.body.dataset.clicks=Number(document.body.dataset.clicks||0)+1;
        if (document.body.dataset.clicks==='4') event.target.setAttribute('aria-expanded','true');
      }
    </script>`);
    const burst={...event,repeatCount:4,burstMs:540,result:'连续点击 4 次'};
    const measured={...step,burstGapsMs:[150,170,220]};
    const unverified=await replay(counter,burst,measured);
    assert.equal(unverified.state.clicks,4);
    assert.deepEqual(unverified.writes,[]);
    assert.equal(unverified.result.addedFrames,0);
    assert.equal(unverified.result.unavailable,1);
    assert.match(unverified.result.reason,/连点重演结果未核实/);
    assert.doesNotMatch(unverified.result.reason,/估算/);
    const verified=await replay(counter,{...burst,result:'连续点击 4 次 · 已展开'},measured);
    assert.equal(verified.state.clicks,4);
    assert.deepEqual(verified.writes,[0]);
    for (const fixture of [
      html('<main class="moved">'+button()+'</main>'),
      html('<main class="moved"></main><script>setTimeout(()=>document.querySelector("main").innerHTML='+JSON.stringify(button())+',150)</script>'),
    ]) {
      const {state,writes}=await replay(fixture,event,step);
      assert.deepEqual(writes,[0]);
      assert.equal(state.clicks,1);
      assert.deepEqual(state.point,[96,78]);
    }
    const cases=[
      html('<main class="moved">'+button()+button('style="top:120px"')+'</main>'),
      html('<main class="moved">'+button()+'<div style="position:absolute;inset:0;background:#fff" role="dialog" aria-modal="true"></div></main>'),
      html('<main class="moved">'+button('disabled')+'</main>'),
    ];
    for (const fixture of cases) {
      const {state,writes,result}=await replay(fixture,event,step);
      assert.deepEqual(writes,[]);
      assert.equal(state.clicks,0);
      assert.match(result.reason,/没有命中相符的可操作控件/);
    }
    const old={...event,target:'historical-button'};
    const migrated=await replay(html('<main class="moved">'+button('data-track-id="historical-button"')+'</main>'),old);
    assert.deepEqual(migrated.writes,[0]);
    assert.equal(migrated.state.clicks,1);
    assert.deepEqual(migrated.state.point,[118,86]);
    const legacyDuplicate=await replay(html('<main class="moved">'+button('data-track-id="historical-button"')+
      button('data-track-id="historical-button" style="top:120px"')+'</main>'),old);
    assert.equal(legacyDuplicate.state.clicks,0);
    assert.deepEqual(legacyDuplicate.writes,[]);

    const scoped=await evidence(html('<form><span role="tab" aria-expanded="false">确定</span></form>'),
      locator+".anchorFor(document.querySelector('[role=tab]'),60,50)");
    const tab=await replay(html('<main>'+button()+'</main><form class="moved"><span role="tab" aria-expanded="false">确定</span></form>'),
      {...event,target:'页签'},{versionId,anchor:scoped});
    assert.deepEqual(tab.state.point,[96,78]);

    const scrollHtml=html('<main><div class="scroller"><div></div></div><div class="scroller"><div></div></div></main>',
      '.scroller{width:120px;height:100px;overflow:auto}.scroller>div{height:400px}');
    const scrollAnchor=await evidence(scrollHtml,`(() => {const el=document.querySelectorAll('.scroller')[1]; el.scrollTop=88; return ${locator}.scrollAnchorFor(el,[0,0]);})()`);
    const scrollEvent={...base,type:'scroll',target:'滚动区域',deltaX:0,deltaY:88,result:'滚动位置已改变'};
    assert.equal(scrollAnchor.path,'div:2');
    const shiftedScroll=scrollHtml.replace('.scroller{width', '.scroller{margin-top:29px;width');
    const scrolled=await replay(shiftedScroll,scrollEvent,{versionId,scrollAnchor});
    assert.deepEqual(scrolled.writes,[0]);
    assert.deepEqual(scrolled.state.scroll,[0,88]);
    const withoutTrace=await replay(scrollHtml,scrollEvent);
    assert.deepEqual(withoutTrace.writes,[]);
    assert.deepEqual(withoutTrace.state.scroll,[0,0]);
  } finally {
    await app.evaluate(({app})=>{setImmediate(()=>app.exit(0));}).catch(()=>{});
    await app.close().catch(()=>{});
  }
});

test('私有桌面轨迹只读独立 sidecar，版本、会话及原始步号对齐，分享 JSON 与 Markdown 均剥离',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'studio-locator-archive-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const archive=createArchive(path.join(root,'sessions'),createWorkspaces(path.join(root,'rooms')));
  const id=await archive.create({title:'私有轨迹',startedAt:1000});
  const event={...base,demoKey,repeatCount:4,burstMs:540};
  const report={schemaVersion:4,demoId:entry.title,startedAt:1000,events:[event]};
  const witness={tag:'button',role:'',type:'',attrs:{id:'PRIVATE-LOCATOR-SIGNAL'},text:'确定',path:'button:1',rect:[0,0,80,24],rx:.25,ry:.5,
    inputValue:'PRIVATE-INPUT',documentPath:'/Users/private'};
  const step=collectDesktopStep(0,event,versionId,{anchor:witness,inputValue:'PRIVATE-INPUT',
    burstGapsMs:[150,170,220],burstDoubleClicks:[2,4]});
  assert.ok(step);
  assert.equal(collectDesktopStep(0,event,'bad-version',{anchor:witness}),null);
  await archive.finish(id,report,{desktopSteps:[step],frameDiagnostics:[{index:0,capture:{status:'interrupted'}}]});
  const saved=await archive.open(id);
  assert.doesNotMatch(JSON.stringify(saved),/desktopTrace|PRIVATE-LOCATOR-SIGNAL|burstGapsMs|burstDoubleClicks/);
  const loaded=await archive.desktopReplayTrace(id,saved.report);
  assert.equal(loaded.steps[0].anchor.attrs.id,'PRIVATE-LOCATOR-SIGNAL');
  assert.deepEqual(loaded.steps[0].burstGapsMs,[150,170,220]);
  assert.deepEqual(loaded.steps[0].burstDoubleClicks,[2,4]);
  for (const burstGapsMs of [[1,539],[451,89,0],[150.5,169.5,220],[150,170,221],[-1,221,320],[true,219,320]]) {
    assert.equal(collectDesktopStep(0,event,versionId,{burstGapsMs}),null);
    assert.ok(collectDesktopStep(0,event,versionId,{anchor:witness,burstGapsMs}).anchor);
  }
  assert.doesNotMatch(JSON.stringify(loaded),/PRIVATE-INPUT|documentPath/);
  assert.equal(await archive.desktopReplayTrace(id,{...saved.report,events:[{...event,at:1001}]}),null);
  assert.equal(await archive.desktopReplayTrace(id,{...saved.report,events:[{...event,demoKey:'other'}]}),null);
  const published=path.join(root,'shared'); await fs.mkdir(published);
  assert.equal((await archive.exportFolders([id],published)).exported,1);
  for (const member of await fs.readdir(published,{recursive:true})) {
    assert.doesNotMatch(member,/desktop-trace/);
    if (member.endsWith('.json')) assert.doesNotMatch(await fs.readFile(path.join(published,member),'utf8'),/PRIVATE-LOCATOR-SIGNAL|PRIVATE-INPUT|scrollAnchor|burstGapsMs|burstDoubleClicks/);
  }
  assert.match(toMarkdown(saved.report,saved),/快速连操打断/);
  assert.doesNotMatch(toMarkdown(saved.report,saved),/PRIVATE-LOCATOR-SIGNAL|PRIVATE-INPUT|desktop-trace/);
});
