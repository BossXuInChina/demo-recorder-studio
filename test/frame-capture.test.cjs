'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createFrameCapture} = require('../src/frame-capture.cjs');

function setup({putFrame,drainMs} = {}) {
  const writes=[], frames=[];
  let attached=false;
  const wc={
    isDestroyed:() => false,
    debugger:{
      isAttached:() => attached,
      attach:() => { attached=true; },
      detach:() => { attached=false; },
      sendCommand() { return new Promise(resolve => frames.push(() => resolve({data:'YQ=='}))); },
    },
  };
  const archive={putFrame:putFrame || (async (id,i) => { writes.push([id,i]); })};
  return {capture:createFrameCapture('session',archive,wc,{drainMs}),writes,frames,wc};
}

test('只提交所属步骤的画面，即使上一帧在下一次操作之后才返回',async () => {
  const {capture,frames,writes,wc}=setup();
  capture.take(0);
  capture.invalidate();
  capture.take(1);
  frames[1](); frames[0]();
  assert.deepEqual(await capture.drain(),[1]);
  assert.deepEqual(writes,[['session',1]]);
  assert.equal(wc.debugger.isAttached(),false);
  capture.take(2);
  assert.equal(frames.length,2);
});

test('鼠标按下时请求的画面一经读取即可独立保存，点击后返回的画面作废', async () => {
  const {capture,frames,wc,writes}=setup();
  const surfaces=[];
  wc.capturePage=() => new Promise(resolve => surfaces.push(color => resolve({
    isEmpty:() => false, getSize:() => ({width:10,height:10}), toPNG:() => Buffer.from(color),
  })));
  capture.take(0,true);
  surfaces[0]('input');
  await Promise.resolve();
  capture.invalidate();
  capture.take(1,true);
  capture.invalidate();
  surfaces[1]('later click');
  capture.take(2);
  frames[0]();
  assert.deepEqual(await capture.drain(),[0,2]);
  assert.deepEqual(writes,[['session',0],['session',2]]);
});

test('下一次点击只继承已完成且匹配的预取像素，未就绪或过期时实拍',async () => {
  const {capture,wc,writes} = setup({putFrame:async (_,index,png) => writes.push([index,png.toString()])});
  const surfaces = [];
  wc.capturePage = () => new Promise(resolve => surfaces.push(value => resolve({
    isEmpty:() => false,getSize:() => ({width:10,height:10}),toPNG:() => Buffer.from(value),
  })));
  const ready = capture.prepare(1);
  surfaces[0]('first click');
  await ready;
  capture.invalidate();
  capture.take(0,true,1);
  capture.invalidate();
  assert.equal(surfaces.length,1);

  const pending = capture.prepare(2);
  capture.take(1,true,2);
  surfaces[1]('too late');
  surfaces[2]('new press');
  await pending;

  const mismatched = capture.prepare(3);
  surfaces[3]('different revision');
  await mismatched;
  capture.take(2,true,4);
  surfaces[4]('latest press');
  assert.deepEqual(await capture.drain(),[0,1,2]);
  assert.deepEqual(writes,[[0,'first click'],[1,'new press'],[2,'latest press']]);
});

test('队列满只拒绝新请求，最后一个有效请求仍保存画面', async () => {
  const {capture,frames,writes}=setup();
  for (let i=0;i<=4;i++) capture.take(i);
  assert.equal(frames.length,4);
  assert.equal(capture.diagnostics.get(4),'queue_full');
  frames.forEach(finish=>finish());
  assert.deepEqual(await capture.drain(),[3]);
  assert.deepEqual(writes,[['session',3]]);
  assert.deepEqual([...capture.diagnostics.values()],['superseded','superseded','superseded','queue_full','captured']);
});

test('导航、未取得有效画面、写失败和停止超时各自保留原始步号', async () => {
  const {capture,frames,wc,writes}=setup();
  capture.take(0);
  capture.invalidate('navigating');
  frames[0]();
  capture.mark(1,'interrupted');
  wc.capturePage=async () => ({isEmpty:()=>true});
  capture.take(2,true);
  await Promise.resolve();
  assert.deepEqual(await capture.drain(),[]);
  assert.deepEqual(writes,[]);
  assert.deepEqual([...capture.diagnostics.entries()],[[0,'navigating'],[1,'interrupted'],[2,'empty_or_failed']]);

  const {capture:captureError,frames:rejected}=setup({putFrame:async () => { throw Error('write failed'); }});
  captureError.take(0);
  rejected[0]();
  await captureError.drain();
  assert.equal(captureError.diagnostics.get(0),'empty_or_failed');

  const {capture:captureSlow,frames:slow}=setup({
    putFrame:async () => assert.fail('超时画面不得提交'),drainMs:5,
  });
  captureSlow.take(0);
  assert.deepEqual(await captureSlow.drain(),[]);
  assert.equal(captureSlow.diagnostics.get(0),'drain_timeout');
  slow[0]();
  await Promise.resolve();
  assert.equal(captureSlow.diagnostics.get(0),'drain_timeout');
});
