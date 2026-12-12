'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {runInNewContext} = require('node:vm');
const {readPageIdentity} = require('../src/guest-preload.cjs');
const {buildFlowVisits,FLOW_PAGE_ACCENTS,FLOW_UNKNOWN_STONE,FLOW_UNKNOWN_AMBER,assignVisitAccents} = require('../ui/flow-map.js');
const {normalizePageHint,normalizeReport} = require('../src/report.cjs');
const at = Date.parse('2026-12-01T00:00:00Z');
function identify(hash,{heading='',crumb='',pathname='/index.html',anchor=false}={}) {
  const node = textContent => ({textContent,getClientRects:() => [true],closest:()=>null,querySelector:()=>null,getAttribute:()=>null});
  const document = {
    title:'',querySelector:()=>null,getElementById:()=>anchor ? {} : null,
    querySelectorAll:selector => selector.startsWith('[class*=breadcrumb') && crumb ? [node(crumb)] :
      selector.startsWith('main h1') && heading ? [node(heading)] : [],
  };
  return JSON.parse(JSON.stringify(runInNewContext('('+readPageIdentity.toString()+')()',{document,location:{hash,pathname}})));
}
test('Web 路由归一化区分岗位学习与课程，过滤用户标识、查询与页内锚点',()=>{
  const a=identify('#capability/overview/manager/director/basic?email=private@example.test');
  const b=identify('#capability/overview/sales/enterprise/advanced');
  assert.equal(a.view,'岗位学习概览');
  assert.deepEqual(a,b);
  const course=identify('#capability/course/customer-7?draft=secret',{heading:'林小姐个人学习进度'});
  assert.equal(course.view,'课程详情');
  assert.notEqual(a.pageId,course.pageId);
  assert.doesNotMatch(JSON.stringify(course),/customer|private|林小姐|secret/);
  assert.equal(identify('#settings',{anchor:true,heading:'项目审批中心'}).view,'项目审批中心');
  assert.equal(identify('#capability',{crumb:'能力发展'}).pageSource,'breadcrumb');
  assert.equal(identify('',{heading:'来自 Alice 的私人备注'}).pageId,undefined);
});
test('保留归途与末步到达，转场截图归入目标页面；尚未核验的历史步骤独立显示',()=>{
  const make=(i,view,fields={})=>({at:at+i*1000,type:'activate',view,demoKey:'a',demoName:'原型 A',...fields});
  const events=[make(0,'首页'),make(1,'首页',{nextView:'课程'}),make(2,'课程',{nextView:'首页'}),
    make(3,'首页',{type:'switch',demoKey:'b',demoName:'原型 B'}),make(4,'首页',{demoKey:'b',demoName:'原型 B',nextView:'设置'}),
    make(5,'演示页面',{demoKey:'b',demoName:'原型 B'})];
  const visits=buildFlowVisits({events,frames:[0,1,2,3,4],reconstructed:[1]});
  assert.deepEqual(visits.map(v=>[v.view,v.chapter,v.frame]),[['首页',1,0],['课程',1,1],['首页',1,2],['首页',2,3],['设置',2,4],['页面未识别',2,null]]);
  assert.equal(visits[1].reconstructed,true);
});
test('旧 v4 格式选择性保留作战室、页面及来源元数据，重演推断只接受安全页面标识',()=>{
  const page=identify('#capability/course/417');
  const event={at,type:'navigate',via:'unknown',target:'页面导航',result:'进入课程详情',view:'首页',nextView:page.view,nextPageId:page.pageId,
    nextPageSource:page.pageSource,demoName:'课程演示',demoKey:'scope-1'};
  const report=normalizeReport({schemaVersion:4,sessionTitle:'岗位学习-001',demoId:'课程演示',startedAt:at,events:[event]});
  assert.equal(report.sessionTitle,'岗位学习-001'); assert.deepEqual(report.events[0],event);
  assert.equal(normalizePageHint({index:1,view:'演示页面'}),null);
  assert.equal(normalizePageHint({index:1,...page,pageId:'file:///tmp/abc'}),null);
  assert.equal(normalizePageHint({index:1,...page}).pageOrigin,'inferred');
});
test('同页回访复用统一 6 色强调条，未知页面按是否有图区分灰石与暖琥珀',()=>{
  const make=(i,view,fields={})=>({at:at+i*1000,type:'activate',view,demoKey:'a',demoName:'A',...fields});
  const events=[
    make(0,'首页'),make(1,'列表'),make(2,'详情'),make(3,'列表'),
    make(4,'设置'),make(5,'帮助'),make(6,'关于'),make(7,'扩展'),
    make(8,'演示页面'),make(9,'演示页面'),
  ];
  const visits=buildFlowVisits({events,frames:[0,1,2,3,4,5,6,7,8]});
  // Visit 8 (演示页面 at idx 8-9) has frame 8 present, add one more unknown without frame at end via separate build
  const accents=assignVisitAccents(visits);
  assert.equal(accents[0],FLOW_PAGE_ACCENTS[0]);
  assert.equal(accents[1],FLOW_PAGE_ACCENTS[1]);
  assert.equal(accents[2],FLOW_PAGE_ACCENTS[2]);
  assert.equal(accents[3],FLOW_PAGE_ACCENTS[1]); // 列表回访复用同一色
  assert.equal(accents[7],FLOW_PAGE_ACCENTS[0]); // 第 7 个独立页面循环回到首色
  assert.equal(accents[8],FLOW_UNKNOWN_STONE);
  const missingUnknown=buildFlowVisits({events:[make(0,'演示页面')],frames:[]});
  assert.equal(assignVisitAccents(missingUnknown)[0],FLOW_UNKNOWN_AMBER);
});
