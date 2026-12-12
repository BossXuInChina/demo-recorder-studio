const {test} = require('node:test');
const assert = require('node:assert/strict');
const {playbackDelay,scrollDescription,gestureDescription,stepResult,replayIssueAt} = require('../ui/step-media.js');

test('逐步播放遵循原始时间与倍率，快速浏览独立于停顿', () => {
  const start = {at:'2026-01-01T10:00:00.000Z'};
  const end = {at:Date.parse(start.at)+12345};
  assert.equal(playbackDelay(start,end,'1'),12345);
  assert.equal(playbackDelay(start,end,'4'),3086.25);
  assert.equal(playbackDelay(start,end,'quick'),1800);
  assert.equal(playbackDelay(start,start,'1'),0);
  assert.equal(playbackDelay({},end,'1'),1800);
  assert.equal(playbackDelay(end,start,'1'),1800);
});

test('真实的双轴滚动、拖动端点和可测缩放可读；资料缺失不猜测', () => {
  assert.equal(scrollDescription({type:'scroll',deltaX:-15.5,deltaY:90}),'向左 15.5 px · 向下 90 px');
  assert.equal(scrollDescription({type:'scroll',deltaX:0}),'');
  assert.equal(gestureDescription({type:'drag',x:0,y:10,endX:80,endY:95}),'拖动 (0, 10) → (80, 95) px');
  assert.equal(gestureDescription({type:'drag',x:0,y:10}),'');
  assert.equal(gestureDescription({type:'zoom',zoomFrom:1,zoomTo:1.25}),'缩放 100% → 125%');
  assert.equal(gestureDescription({type:'zoom',result:'放大手势'}),'');
});

test('缺图原因以报告中的原始零基步号匹配，包括区间两端', () => {
  const issues = [{start:3,end:7,reason:'缺少起始页面。'},{start:7,end:7,reason:'找不到该控件。'}];
  assert.equal(replayIssueAt(issues,2),'');
  assert.equal(replayIssueAt(issues,3),'缺少起始页面。');
  assert.equal(replayIssueAt(issues,7),'缺少起始页面。 找不到该控件。');
  assert.equal(replayIssueAt(undefined,7),'');
});

test('截图裁切不匹配和键盘激活不画坐标，合法触点及拖拽端点归一化', () => {
  const {normalizedStepGesture} = require('../ui/step-media.js');
  const drag = {type:'drag',viewportW:400,viewportH:800,x:0,y:80,endX:300,endY:400};
  assert.deepEqual(normalizedStepGesture(drag,.5),{point:[0,.1],end:[.75,.5]});
  assert.equal(normalizedStepGesture(drag,1),null);
  assert.equal(normalizedStepGesture({...drag,type:'activate',via:'keyboard'},.5),null);
  const key = {...drag,type:'keydown',via:'keyboard',target:'按键 W',result:'长按 0.5 秒'};
  assert.equal(normalizedStepGesture(key,.5),null);
  assert.equal(gestureDescription(key),'');
  assert.equal(stepResult(key),'长按 0.5 秒');
  assert.equal(stepResult({...key,result:'键盘操作'}),'');
  assert.equal(normalizedStepGesture({...drag,type:'scroll'},.5),null);
});
