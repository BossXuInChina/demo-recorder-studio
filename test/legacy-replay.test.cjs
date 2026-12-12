'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {chooseLegacyEntry,rebuildLegacy} = require('../src/legacy-replay.cjs');

const member = {id:'成员权限管理',title:'移动端-成员权限管理',path:'mobile/index.html',surface:'移动端原型'};
const desktop = {id:'web-team-permissions',title:'Web端-成员权限管理',path:'web/index.html',surface:'Web 工作台'};
const session = {schemaVersion:3,meta:{demoId:'sample-members',deviceInfo:{viewportW:390,viewportH:844}},events:[
  {type:'tap',page:{demoId:'sample-members',view:'me'},target:{trackId:'member'}},
  {type:'tap',page:{demoId:'sample-members',view:'members'},target:{trackId:'invite'}},
]};
const pack = {entries:[member,desktop]};

test('只接受唯一对应的移动入口，单入口 HTML 可按发行版标题匹配', () => {
  assert.equal(chooseLegacyEntry(session,pack.entries),member);
  const standalone = {id:'index.html',title:'Demo · 成员权限管理',path:'index.html'};
  assert.equal(chooseLegacyEntry(session,[standalone]),standalone);
  assert.equal(chooseLegacyEntry(session,[desktop]),null);
  assert.equal(chooseLegacyEntry(session,[member,standalone]),null);
  assert.equal(chooseLegacyEntry({...session,meta:{demoId:'constructor'}},[member]),null);
  assert.equal(chooseLegacyEntry({...session,schemaVersion:4},[member]),null);
});

function fixture(options = {}) {
  const calls = {created:0, disposed:0, captured:0, put:[]};
  const work = {
    raw:session, pack, entry:member, existing:new Set(),
    async createView(_pack,_entry,size) {
      calls.created++;
      assert.deepEqual(size,{width:390,height:844});
      return {wc:{
        executeJavaScript(source,userGesture) {
          assert.equal(userGesture,false);
          if (source.includes('(async function awaitHook')) return Promise.resolve(options.hook !== false);
          if (source.includes('(function inspectStep')) {
            options.onInspect?.(source);
            return Promise.resolve(options.target !== false);
          }
          return Promise.resolve(true);
        },
        insertCSS:async () => {},isDestroyed:() => false,
        async capturePage(rect,behavior) {
          calls.captured++;
          assert.equal(rect,undefined);
          assert.equal(behavior.stayHidden,true);
          return {isEmpty:() => false,toPNG:() => Buffer.from('png')};
        },
      },async dispose() { calls.disposed++; }};
    },
    async putFrame(index,buffer) {
      if (options.failure) throw new Error('写入失败');
      assert.equal(buffer.toString(),'png');
      calls.put.push(index);
    },
  };
  return {calls,work};
}

test('后台补图只写缺失步骤，已完整会话不打开工作视图', async () => {
  const {calls,work} = fixture();
  work.existing.add(0);
  assert.deepEqual(await rebuildLegacy(work),{addedFrames:1,unavailable:0});
  assert.deepEqual(calls,{created:1,disposed:1,captured:1,put:[1]});
  work.existing.add(1);
  assert.deepEqual(await rebuildLegacy(work),{addedFrames:0,unavailable:0});
  assert.equal(calls.created,1);
});

test('缺恢复钩子或对应目标时保留缺图，存储失败也关闭离屏视图', async () => {
  for (const option of [{hook:false},{target:false}]) {
    const {calls,work} = fixture(option);
    assert.deepEqual(await rebuildLegacy(work),{addedFrames:0,unavailable:2});
    assert.equal(calls.captured,0);
    assert.equal(calls.disposed,1);
  }
  const {calls,work} = fixture({failure:true});
  await assert.rejects(rebuildLegacy(work),/写入失败/);
  assert.equal(calls.disposed,1);
});

test('按章节读取旧报告时校验本章原始步骤，写入索引仍以章首为零',async () => {
  const inspected=[];
  const {calls,work}=fixture({onInspect:source=>inspected.push(source)});
  const result=await rebuildLegacy({...work,startIndex:1,report:{events:[{}]}});
  assert.deepEqual(result,{addedFrames:1,unavailable:0});
  assert.deepEqual(calls.put,[0]);
  assert.equal(inspected.length,1);
  assert.match(inspected[0],/invite/);
  assert.doesNotMatch(inspected[0],/"member"/);
});
