'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const timing = require('../ui/step-timing.js');
const {buildFlowVisits} = require('../ui/flow-map.js');

test('相邻步骤停顿边界、首步、零间隔和异常时间与统计采用同一口径',() => {
  const start = Date.UTC(2026,11,2);
  const from = t => new Date(start+t).toISOString();
  const events = [from(0),from(2999),from(5999),from(13998),from(21998),from(21998),from(20000),null,from(30000),'broken'].map(at => ({at}));
  const r = timing.analyze(events);
  assert.deepEqual(r.ms,[null,2999,3000,7999,8000,0,null,null,null,null]);
  assert.deepEqual(r.hesitation,[2,3]);
  assert.deepEqual(r.long,[4]);
  assert.equal(r.valid,5);
  assert.equal(r.longestIndex,4);
  assert.equal(r.sum,21998);
  assert.deepEqual(r.ms.map(timing.classify),['first','regular','hesitation','hesitation','long','regular','unknown','unknown','unknown','unknown']);
  assert.equal(timing.compact(7999),'7.999 s');
  assert.match(timing.describe(8000,4),/第 4 → 5 步，间隔 8 秒，长停顿/);
});

test('跨 Demo 箭头显示紧邻切换动作的间隔，与之前在该 Demo 停留多久无关',() => {
  const make = (at,view,fields={}) => ({at,type:'activate',view,demoKey:'a',demoName:'A',...fields});
  const events = [make(0,'首页'),make(80000,'首页'),make(80123,'客服',{type:'switch',demoKey:'b',demoName:'B'}),
    make(84123,'客服',{nextView:'帮助',demoKey:'b',demoName:'B'})];
  const visits = buildFlowVisits({events});
  assert.deepEqual(visits.map(v=>[v.view,v.first,v.arrivalGap]),[['首页',0,null],['客服',2,123],['帮助',3,4000]]);
  assert.equal(visits[0].end-visits[0].start,80123);
  assert.equal(buildFlowVisits({events:[make(0,'首页',{nextView:'帮助'})]})[1].arrivalGap,null);
});

test('三万步的筛选结果保留原始步号，翻页和导航可复用统计',() => {
  let at = 50000;
  const events = Array.from({length:30000},(_,i) => ({at:at+=(i%997===0 ? 8000 : 3000)}));
  const r = timing.analyze(events);
  assert.equal(r.all.length,30000);
  assert.equal(r.valid,29999);
  assert.equal(r.long.at(-1),29910);
  assert.equal(r.hesitation.length+r.long.length,29999);
  assert.equal(timing.analyze(events),r);
});

test('连点按组筛选，下一步的间隔从上一组最后一次点击算起',() => {
  const first = {at:0,type:'activate',repeatCount:4,burstMs:470};
  const second = {at:3200,type:'activate',repeatCount:2};
  const events = [first,second,{at:11500,type:'activate'},{at:11600,type:'keydown',repeatCount:4}];
  const {ms,bursts,hesitation,long} = timing.analyze(events);
  assert.deepEqual(ms,[null,2730,8300,100]);
  assert.deepEqual(bursts,[0,1]);
  assert.deepEqual(hesitation,[]);
  assert.deepEqual(long,[2]);
  assert.deepEqual(timing.burstInfo(first),{label:'连点 ×4',title:'0.47 秒内连续点击同一控件 4 次'});
  assert.equal(timing.burstInfo(second).title,'连续点击同一控件 2 次');
  assert.equal(timing.burstInfo(events[3]),null);
});
