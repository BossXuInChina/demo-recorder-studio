'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeReport, toMarkdown } = require('../src/report.cjs')

const startedAt = '2026-12-01T04:00:00.000Z'
const at = Date.parse(startedAt)

test('旧版会话能读出页面、顺序和相对时间，兼容没有 type 的 v1 点击', () => {
  for (const version of [1, 2, 3]) {
    const input = { schemaVersion: version, meta: { demoId:'test-demo', startTime:startedAt, endTime:null }, events:[
      { ts:1200, type:version === 1 ? undefined : 'tap', pointerType:'touch', page:{view:'members'}, target:{trackId:'open-members'} },
    ] }
    const r = normalizeReport(input)
    assert.equal(r.schemaVersion, 4)
    assert.deepEqual(r.events[0], {at:at+1200, type:'activate', via:'touch', target:'open-members', view:'members', result:''})
    assert.equal(r.endedAt, null)
  }
})

test('旧输入、DOM 文本、个人路径与不受信任的快照均不会重新导出', () => {
  const secret = 'sample.private@example.test'
  const e = {type:'input', pointerType:'mouse', ts:150, input:{value:secret}, target:{label:'私人备注', text:secret, descriptor:secret},
    page:{view:'members', routePath:'/Users/alice/secret/index.html', subState:{draft:secret}}}
  const source = {schemaVersion:3, meta:{demoId:'member-demo',startTime:startedAt},events:[e]}
  const r = normalizeReport(source)
  for (const output of [JSON.stringify(r), toMarkdown(r)]) {
    assert.doesNotMatch(output,/sample\.private|私人备注|Users\/alice|draft/)
  }
  assert.equal(r.events[0].target, '输入字段')
  assert.equal(r.events[0].via, 'unknown')
})

test('当前报告保留最后一步的结果并支持稳定往返', () => {
  const source = {schemaVersion:4, demoId:'交易故事线', startedAt, endedAt:at+1300, events:[
    {at:at+500,type:'activate',via:'keyboard',target:'订单',view:'机会点详情',result:'进入订单'},
    {at:at+1100,type:'activate',via:'mouse',target:'展开物流状态',view:'订单',result:'物流状态已展开',x:12,y:34},
  ]}
  const r = normalizeReport(source)
  assert.deepEqual(normalizeReport(JSON.parse(JSON.stringify(r))),r)
  assert.match(toMarkdown(r),/机会点详情 \| 激活 \| 键盘 \| 订单 \| 进入订单/)
  assert.match(toMarkdown(r),/1\.1 s.*展开物流状态 \| 物流状态已展开/)
})

test('v4 连点次数和耗时可选，校验取值后在 Markdown 操作列显示一次', () => {
  const event = {at,type:'activate',via:'mouse',target:'保存',view:'详情',result:''}
  const events = [
    event,
    {...event,repeatCount:4,burstMs:470,result:'连续点击 4 次 · 已选中'},
    {...event,repeatCount:2,burstMs:0,result:'连续点击 2 次'},
    {...event,repeatCount:99,burstMs:60000},
    {...event,repeatCount:2,burstMs:60001},
    {...event,repeatCount:3,burstMs:-1},
    {...event,repeatCount:2,burstMs:1.5},
    {...event,repeatCount:1,burstMs:20},
    {...event,repeatCount:100,burstMs:20},
    {...event,repeatCount:2.5,burstMs:20},
    {...event,repeatCount:'4',burstMs:20},
    {...event,type:'input',repeatCount:2,burstMs:20},
  ]
  const report = normalizeReport({schemaVersion:4,startedAt,events})
  const extra = {...report,events:report.events.map(e=>({...e,burstGapsMs:[120,150,200],burstDoubleClicks:[2],estimatedBurstTiming:true}))}
  assert.equal(JSON.stringify(normalizeReport(extra)),JSON.stringify(report))
  assert.deepEqual(normalizeReport(JSON.parse(JSON.stringify(report))),report)
  assert.deepEqual(report.events.map(e => [e.repeatCount,e.burstMs]),[
    [undefined,undefined],[4,470],[2,0],[99,60000],[2,undefined],[3,undefined],[2,undefined],
    ...Array.from({length:5},() => [undefined,undefined]),
  ])
  const markdown = toMarkdown(report)
  assert.match(markdown,/\| 连续点击 4 次（0\.47 秒） \| 鼠标 \| 保存 \| 已选中 \|/)
  assert.match(markdown,/\| 连续点击 2 次（0\.00 秒） \| 鼠标 \| 保存 \| — \|/)
  assert.equal(markdown.match(/连续点击 4 次/g).length,1)
})

test('拒绝未知版本、损坏的时间、未知事件类型', () => {
  assert.throws(()=>normalizeReport({schemaVersion:99,events:[]}),/v1 至 v4/)
  assert.throws(()=>normalizeReport({schemaVersion:4,startedAt:'',events:[]}),/时间/)
  assert.throws(()=>normalizeReport({schemaVersion:4,startedAt,events:[{type:'bogus'}]}),/类型/)
})

test('访谈的自定义名称保留日期和 A/B 方案名', () => {
  const at = Date.UTC(2026,11,1);
  const saved = normalizeReport({schemaVersion:4,demoId:'原型',sessionTitle:'20261201 A/B-001',startedAt:at,
    events:[{type:'switch',at,via:'manual',view:'概览',demoName:'A/B 方案',fromDemoName:'旧版 20261130'}]});
  assert.equal(saved.sessionTitle,'20261201 A/B-001');
  assert.equal(saved.events[0].demoName,'A/B 方案');
  assert.equal(saved.events[0].fromDemoName,'旧版 20261130');
});

test('桌面缩放保留实际测得的比例；仅有手势时不生成比例',()=>{
 const at=Date.now(),events=[{zoomFrom:1,zoomTo:1.5},{}].map(extra=>({at,type:'zoom',target:'页面缩放',via:'mouse',view:'首页',...extra}));
 const report=normalizeReport({schemaVersion:4,startedAt:at,demoId:'缩放测试',events});
 assert.equal(report.events[0].zoomTo,1.5);assert.equal(report.events[0].zoomFrom,1);
 assert.equal(report.events[1].zoomTo,undefined);assert.match(toMarkdown(report),/缩放/);
});

test('纯键盘步骤保留按键、长按与快捷键，并可导出 Markdown', () => {
  const events = [
    {at,type:'keydown',via:'keyboard',target:'按键 W',view:'演示页面',result:'长按 0.5 秒'},
    {at:at+500,type:'keydown',via:'keyboard',target:'组合键 Cmd+K',view:'演示页面',result:'键盘操作'},
    {at:at+900,type:'keydown',via:'keyboard',target:'按键 →',view:'演示页面',result:'键盘操作'},
  ]
  const report = normalizeReport({schemaVersion:4,demoId:'键盘 Demo',startedAt,events})
  assert.deepEqual(report.events,events)
  const markdown = toMarkdown(report)
  assert.match(markdown,/键盘操作 \| 键盘 \| 按键 W \| 长按 0\.5 秒/)
  assert.match(markdown,/组合键 Cmd\+K/)
})
