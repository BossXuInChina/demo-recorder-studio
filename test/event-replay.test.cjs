'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {chooseEventEntry,rebuildEvents} = require('../src/event-replay.cjs');

const entry={id:'job-learning',title:'岗位学习',path:'course/index.html'};
const scroll={type:'scroll',target:'滚动区域',view:'演示页面',via:'mouse',viewportW:1800,viewportH:1169,result:'滚动位置已改变',deltaY:107};
const click={type:'activate',target:'按钮',view:'演示页面',via:'mouse',viewportW:1800,viewportH:1169,result:'已展开',x:65,y:42};
function report(events) {return {schemaVersion:4,demoId:entry.title,events};}
function runner(events,options={}) {
  const controls={opened:false,disposed:false,clicks:0,writes:[],frames:[],captured:[],taps:0,waits:[],estimated:[],doubles:[]};
  const location=new URL('https://demo.test/index.html');
  const visibleElement={
    isConnected:true,checkVisibility:()=>true,
    getBoundingClientRect:()=>({width:90,height:40,left:50,top:20,right:140,bottom:60}),
  };
  const button={...visibleElement,tagName:'BUTTON',textContent:'示例',focus(){},
    getAttribute:attr => attr==='aria-expanded'?String(controls.opened):null,
    matches:()=>false,closest:selector => selector.startsWith('button,')?button:null,
    checkVisibility:()=>!options.hideAt || controls.clicks < options.hideAt,
    click() {controls.clicks++; if (!options.keepClosed && controls.clicks >= (options.openAt || 1)) controls.opened=true;},
    dispatchEvent(event) {
      if (event.type === 'click') this.click();
      else if (event.type === 'dblclick') controls.doubles.push(controls.clicks);
    },
  };
  const scrollers=(options.max || [1200,82]).map(max => ({...visibleElement,clientHeight:200,scrollHeight:200+max,scrollTop:0,scrollLeft:0,
    clientWidth:100,scrollWidth:100,scrollTo({top,left}) {this.scrollTop=top;this.scrollLeft=left;}}));
  class Field {
    get value() { return this.text || ''; }
    set value(value) { this.text=value; }
    focus() { doc.activeElement=this; }
    dispatchEvent() { controls.edits=(controls.edits || 0)+1; }
  }
  const field=Object.assign(new Field(),visibleElement,{
    tagName:'TEXTAREA',getAttribute:k=>k==='autocomplete' && options.privateField ? 'one-time-code' : null,
    matches:selector=>selector.startsWith('textarea'),closest:selector=>selector.startsWith('button,')?field:null,click(){},
  });
  const blank={...visibleElement,tagName:'DIV',
    checkVisibility:() => !options.hiddenBlank,
    closest:selector => options.inertBlank && selector.includes('[inert]') ? blank : null,
    dispatchEvent(event) {
      assert.equal(event.type,'click'); assert.equal(event.clientX,0);
      controls.taps++;
      if (options.blankNavigates) location.hash='#settings';
    }};
  const doc={title:'Demo',fonts:{ready:Promise.resolve()},querySelector:()=>null,getElementById:()=>null,
    querySelectorAll:selector=>selector==='input,textarea' ? [field] : selector==='body *' ? scrollers : [],
    elementFromPoint:x=>options.wrongTarget?null:x===90?field:x===0 && !options.interactiveBlank?blank:button};
  if (options.withField) button.focus=()=>{doc.activeElement=button;};
  if (options.withField) button.click=()=>{
    controls.clicks++;
    if (controls.clicks===2) field.isConnected=false;
    controls.opened=true;
  };
  if (options.documentLink) {
    const hub = location.href;
    const link={...visibleElement,tagName:'A',href:options.linkURL || 'https://demo.test/workbench/index.html',focus(){},
      getAttribute:name=>name === 'data-recorder-label' ? '下一测试环节' : null,
      matches:selector=>selector === 'a[href]',closest:selector=>selector.startsWith('button,')?link:null,
      click() {
        controls.clicks++;
        if (controls.clicks < (options.linkAfter || 1)) return;
        location.href=link.href;
        if (options.redirectHash) location.hash=options.redirectHash;
        throw new Error('Old renderer context was destroyed');
      },
    };
    const hit = doc.elementFromPoint;
    doc.elementFromPoint = x => location.href === hub && hit(x) === button ? link : hit(x);
  }
  return {controls,scrollers,work:{report:report(events),pack:{entries:[entry]},entry,existing:new Set(options.existing || []),
    async createView(pack,item,size) {
      assert.equal(item,entry);assert.deepEqual(size,{width:1800,height:1169});
      let time=0;
      const context=vm.createContext({document:doc,location,Event,URL,innerWidth:1800,innerHeight:1169,
        MouseEvent:class { constructor(type,init) { Object.assign(this,init,{type}); } },
        getComputedStyle:()=>({overflowX:'auto',overflowY:'auto'}),
        performance:{now:() => time},
        setTimeout(fn,ms) { controls.waits.push(ms); time += Math.max(ms,options.timerFloor || 0); queueMicrotask(fn); },
      });
      return {wc:{
        executeJavaScript:async (src,userGesture)=>{
          assert.equal(userGesture,false);
          if (options.blockDocumentLink && src === 'globalThis.studioReplayState?.navigate?.()') return false;
          return vm.runInContext(src,context);
        },
        capturePage:async (_,opts)=>{
          assert.equal(opts.stayHidden,true);
          const url = location.href;
          controls.captured.push(url);
          return {isEmpty:()=>false,toPNG:()=>Buffer.from(url)};
        },
      },dispose:async()=>{controls.disposed=true;}};
    },
    putFrame:async (i,png,estimated)=>{if (estimated) controls.estimated.push(i);controls.writes.push(i);controls.frames.push([i,png.toString(),controls.clicks]);},
  }};
}

test('通用事件只可匹配唯一的明确场景名或文件名',()=>{
  assert.equal(chooseEventEntry(report([]),[entry]),entry);
  assert.equal(chooseEventEntry(report([]),[entry,{...entry,path:'copy/index.html'}]),null);
  assert.equal(chooseEventEntry({...report([]),demoId:'other'},[entry]),null);
  assert.equal(chooseEventEntry({...report([]),demoId:'index.html'},[entry]),null);
  const titledFile={id:'index.html',path:'课程演示.html',title:'课程演示'};
  assert.equal(chooseEventEntry({...report([]),demoId:'课程演示.html'},[titledFile]),titledFile);
  assert.equal(chooseEventEntry({...report([]),demoId:'本地 Demo'},[{...entry,title:'本地 Demo'}]),null);
});

test('重演已存步骤推进页面，只为随后核验的缺图写入；缺少输入值时有明确停点',async()=>{
  const missingInput={...click,type:'input',target:'文本框',result:'字段已修改'};
  const {controls,scrollers,work}=runner([click,scroll,missingInput,click],{existing:[0]});
  const result=await rebuildEvents(work);
  assert.equal(controls.clicks,1);
  assert.deepEqual(controls.writes,[1]);
  assert.equal(scrollers[0].scrollTop,107);assert.equal(scrollers[1].scrollTop,0);
  assert.equal(result.addedFrames,1);assert.equal(result.unavailable,2);assert.match(result.reason,/第 3 步.+输入原文/);
  assert.equal(controls.disposed,true);
});

test('坐标命中错误、结果不符和滚动歧义均保留缺图，不继续猜测',async()=>{
  for (const [events,options,reason] of [
    [[click],{wrongTarget:true},/可操作控件/],
    [[click],{keepClosed:true},/选中状态/],
    [[scroll],{max:[240,1000]},/唯一确定/],
  ]) {
    const {controls,work}=runner(events,options);
    const result=await rebuildEvents(work);
    assert.deepEqual(controls.writes,[]);assert.match(result.reason,reason);assert.equal(controls.disposed,true);
  }
});

test('旧连点按 N−1 个间隔分配总时长，只有核验成功才写入带估算标记的参考图',async()=>{
  const burst = {...click,repeatCount:4,burstMs:541};
  for (const result of ['连续点击 4 次 · 已展开','已展开']) {
    const {controls,work} = runner([{...burst,result}],{openAt:4});
    assert.deepEqual(await rebuildEvents(work),{addedFrames:1,unavailable:0});
    assert.deepEqual(controls.frames,[[0,'https://demo.test/index.html',4]]);
    assert.deepEqual(controls.waits.slice(-4),[180,181,180,140]);
    assert.deepEqual(controls.estimated,[0]);
    assert.deepEqual(controls.doubles,[]);
  }
  const capped = runner([{...burst,repeatCount:110,burstMs:undefined,result:'连续点击 110 次'}]);
  await rebuildEvents(capped.work);
  assert.equal(capped.controls.clicks,99);
  assert.equal(capped.controls.waits.filter(ms=>ms===20).length,98);
});

test('连点重演仅用匹配版本的私有轨迹，双击需有浏览器事件证据',async()=>{
  const burst = {...click,repeatCount:4,burstMs:540,result:'连续点击 4 次 · 已展开'};
  const versionId = 'a'.repeat(64);
  for (const [raw,estimated,doubles] of [
    [{burstGapsMs:[160,120,260],burstDoubleClicks:[2,4]},false,[2,4]],
    [{burstGapsMs:[160,120,260]},false,[]],
    [{burstGapsMs:[160,120,260],burstDoubleClicks:[2,2]},false,[]],
    [{burstGapsMs:[160,120,260],burstDoubleClicks:[2],versionId:'b'.repeat(64)},true,[]],
    [{burstGapsMs:[160,120,261],burstDoubleClicks:[2]},true,[]],
  ]) {
    const {work,controls} = runner([burst],{openAt:4});
    const outcome = await rebuildEvents({...work,versionId,desktopSteps:new Map([[0,{versionId,...raw}]])});
    assert.deepEqual(outcome,{addedFrames:1,unavailable:0});
    assert.deepEqual(controls.waits.slice(-4),estimated ? [180,180,180,140] : [160,120,260,140]);
    assert.deepEqual(controls.estimated,estimated ? [0] : []);
    assert.deepEqual(controls.doubles,doubles);
  }
});

test('只记录次数的连点即使已派发也不算核验成功，同一场景的后续步骤不得沿用未知状态',async()=>{
  for (const existing of [[],[0]]) {
    const {work,controls} = runner([{...click,repeatCount:4,burstMs:540,result:'连续点击 4 次'},click],{keepClosed:true,existing});
    const verified=[], issues=[];
    const outcome=await rebuildEvents({...work,onVerified:i=>verified.push(i),onIssue:(...issue)=>issues.push(issue)});
    assert.equal(controls.clicks,4);
    assert.equal(outcome.addedFrames,0);
    assert.equal(outcome.unavailable,2-existing.length);
    assert.match(outcome.reason,/连点重演结果未核实.*估算/);
    assert.deepEqual(verified,[]);
    assert.deepEqual(issues.map(([first,last])=>[first,last]),[[0,1]]);
    assert.deepEqual(controls.captured,[]);
    assert.deepEqual(controls.writes,[]);
  }
});

test('连点的控件提前消失时，只有匹配原结果才保存画面',async()=>{
  for (const [result,opens,frame] of [
    ['连续点击 4 次 · 已展开',true,true],
    ['连续点击 4 次 · 已展开',false,false],
    ['连续点击 4 次',true,false],
  ]) {
    const {controls,work} = runner([{...click,repeatCount:4,burstMs:480,result}],{hideAt:2,keepClosed:!opens});
    const outcome = await rebuildEvents(work);
    assert.equal(controls.clicks,2);
    assert.equal(outcome.addedFrames,Number(frame));
  }
});

test('页面元素只允许精确命中的普通容器续演，缺失的该步不生成参考图',async()=>{
  const tap={...click,target:'页面元素',x:0,result:''};
  const {controls,work}=runner([tap,click,scroll]);
  const issues=[];
  const result=await rebuildEvents({...work,onIssue:(...args)=>issues.push(args)});
  assert.equal(controls.taps,1);
  assert.equal(controls.clicks,1);
  assert.deepEqual(controls.writes,[1,2]);
  assert.equal(result.unavailable,1);
  assert.deepEqual(issues,[[0,0,'页面元素没有可独立核验的操作结果']]);
  for (const [step,options] of [
    [{...tap,target:'按钮'},{}],[{...tap,x:-1},{}],[{...tap,result:'已展开'},{}],
    [{...tap,nextPageId:'page-next'},{}],[tap,{wrongTarget:true}],[tap,{interactiveBlank:true}],
    [tap,{hiddenBlank:true}],[tap,{inertBlank:true}],[tap,{blankNavigates:true}],
  ]) {
    const rejected=runner([step,click],options);
    await rebuildEvents(rejected.work);
    assert.equal(rejected.controls.clicks,0);
    assert.deepEqual(rejected.controls.writes,[]);
  }
});

test('离屏定时器受节流时按真实时间结束等待并保留具体的核验失败原因',async()=>{
  const {controls,work}=runner([click],{wrongTarget:true,timerFloor:1000});
  const result=await rebuildEvents(work);
  assert.match(result.reason,/没有命中相符的可操作控件/);
  assert.deepEqual(controls.waits,[60]);
});

test('跨文档链接核验成功后才保存原页截图，到达事件拥有目的地截图',async()=>{
  const link={...click,target:'下一测试环节',result:'离开当前页面',at:1000};
  const arrival={...click,type:'navigate',target:'页面',nextPageId:'page-0gk7ujm',result:'进入工作台',at:1300};
  const {controls,work}=runner([link,arrival],{documentLink:true});
  const verified=[],issues=[];
  const result=await rebuildEvents({...work,onVerified:index=>verified.push(index),onIssue:(...issue)=>issues.push(issue)});
  assert.equal(controls.clicks,1);
  assert.deepEqual(verified,[0,1]);
  assert.deepEqual(issues,[]);
  assert.deepEqual(controls.writes,[0,1]);
  assert.deepEqual(controls.frames,[[0,'https://demo.test/index.html',1],[1,'https://demo.test/workbench/index.html',1]]);
  assert.deepEqual(result,{addedFrames:2,unavailable:0});

  const blocked = runner([link,arrival],{documentLink:true,blockDocumentLink:true});
  const failed = await rebuildEvents(blocked.work);
  assert.deepEqual(blocked.controls.captured,['https://demo.test/index.html']);
  assert.deepEqual(blocked.controls.writes,[]);
  assert.match(failed.reason,/第 1 步.+未进入对应的离线页面/);
});

test('跨文档连点延后交给宿主核验链接，目标提前离开时验证确切目的地',async()=>{
  const link={...click,target:'下一测试环节',repeatCount:4,burstMs:480,result:'连续点击 4 次 · 离开当前页面',at:1000};
  for (const linkAfter of [2,4]) {
    const {controls,work}=runner([link],{documentLink:true,linkAfter});
    assert.deepEqual(await rebuildEvents(work),{addedFrames:1,unavailable:0});
    assert.equal(controls.clicks,linkAfter);
    assert.deepEqual(controls.captured,['https://demo.test/index.html']);
  }
});

test('跨文档链接直达 #/sites 时，历史导航链只跳过已越过的中间页',async()=>{
  const link={...click,target:'下一测试环节',result:'离开当前页面',at:1000};
  const initial={...click,type:'navigate',target:'页面',nextPageId:'page-05yoe0f',at:1044};
  const redirect={...initial,target:'页面导航',pageId:'page-05yoe0f',nextPageId:'page-1nbwoet',at:1166};
  const extraHop={...redirect,nextPageId:'page-intermediate',at:1100};
  const settled={...initial,nextPageId:'page-1nbwoet',at:1166};
  const expand={...click,pageId:'page-1nbwoet',at:1600};
  const linkURL=new URL('https://demo.test/demos/Web端-示例工作台/html/index.html').href;
  const options={documentLink:true,linkURL,redirectHash:'#/sites'};
  for (const [events,existing,expected,skipped] of [
    [[link,settled,expand],[],[0,1,2],[]],
    [[link,initial,redirect,expand],[1],[0,2,3],[[1,1,'页面已自动重定向至后续页面']]],
    [[link,initial,redirect,expand],[],[0,2,3],[[1,1,'页面已自动重定向至后续页面']]],
    [[link,initial,extraHop,{...redirect,pageId:extraHop.nextPageId},expand],[],[0,3,4],
      [[1,1,'页面已自动重定向至后续页面'],[2,2,'页面已自动重定向至后续页面']]],
  ]) {
    const {controls,work}=runner(events,{...options,existing});
    const verified=[],issues=[];
    const result=await rebuildEvents({...work,onVerified:i=>verified.push(i),onIssue:(...issue)=>issues.push(issue)});
    assert.equal(controls.clicks,2);
    assert.deepEqual(verified,expected);
    assert.deepEqual(controls.writes,expected);
    assert.deepEqual(controls.frames.map(([,url])=>url),['https://demo.test/index.html',linkURL+'#/sites',linkURL+'#/sites']);
    assert.deepEqual(issues,skipped);
    assert.equal(result.unavailable,events.length-expected.length-existing.length);
  }
  for (const events of [[link,initial,{...redirect,pageId:'page-unrelated'},expand], [link,initial,expand,redirect]]) {
    const {controls,work}=runner(events,options);
    const result=await rebuildEvents(work);
    assert.deepEqual(controls.writes,[0]);
    assert.match(result.reason,/第 2 步：无法独立复现这次页面导航/);
  }
});

test('可定位的历史文本输入仅用于续演，直到后续画面与代填内容无关才保存',async()=>{
  const focus={...click,target:'文本框',result:'',x:90};
  const edit={...focus,type:'input',x:undefined,y:undefined,result:'字段已修改'};
  const {controls,work}=runner([focus,edit,edit,click,click],{existing:[0],withField:true});
  const issues=[];
  const result=await rebuildEvents({...work,onIssue:(start,end,why)=>issues.push([start,end,why])});
  assert.equal(controls.edits,1);
  assert.equal(controls.clicks,2);
  assert.deepEqual(controls.writes,[4]);
  assert.deepEqual(issues.map(issue=>issue.slice(0,2)),[[1,1],[2,2],[3,3]]);
  assert.match(issues[2][2],/受未记录的输入影响/);
  assert.equal(result.unavailable,3);
  const privateReplay=runner([focus,edit,click],{existing:[0],withField:true,privateField:true});
  await rebuildEvents(privateReplay.work);
  assert.equal(privateReplay.controls.edits,undefined);
  assert.deepEqual(privateReplay.controls.writes,[]);
});

test('WebKit 从打包的共享回放脚本加载，与 Electron 对同一连点使用相同的间隔与核验结果',async()=>{
  const source=fs.readFileSync(require.resolve('../shared/desktop-replay.js'),'utf8');
  const native=fs.readFileSync(path.join(__dirname,'../native-macos/Sources/NativeStudio/ReplayEngine.swift'),'utf8');
  const pack=fs.readFileSync(path.join(__dirname,'../native-macos/package-native.sh'),'utf8');
  assert.match(native,/scripts\.appendingPathComponent\("desktop-replay\.js"\)/);
  assert.doesNotMatch(native,/async function replayStep/);
  assert.match(pack,/shared\/.*desktop-replay/);
  const trace={versionId:'a'.repeat(64),burstGapsMs:[110,155,275]};
  for (const result of ['连续点击 4 次 · 已展开','连续点击 4 次']) {
    const burst={...click,repeatCount:4,burstMs:540,result};
    const electron=runner([burst],{openAt:4}), webkit=runner([burst],{openAt:4});
    const output=await rebuildEvents({...electron.work,desktopSteps:new Map([[0,trace]]),versionId:trace.versionId});
    const {wc}=await webkit.work.createView({},entry,{width:1800,height:1169});
    await wc.executeJavaScript(source,false);
    await wc.executeJavaScript('globalThis.StudioDesktopRecorder={desktopLocator:()=>({})};',false);
    const answer=await wc.executeJavaScript('replayStudioStep('+JSON.stringify(burst)+',900,'+JSON.stringify(trace)+',[])',false);
    assert.equal(webkit.controls.clicks,4);
    assert.deepEqual(webkit.controls.waits,electron.controls.waits);
    assert.deepEqual(webkit.controls.waits.slice(-4),[110,155,275,140]);
    assert.equal(answer,result.endsWith('已展开') ? '' : '连点重演结果未核实，录制时未记录可对照的操作结果');
    assert.equal(output.addedFrames,answer ? 0 : 1);
  }
});
