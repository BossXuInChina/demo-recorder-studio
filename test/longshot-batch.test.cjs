'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {createArchive} = require('../src/archive.cjs');
const {writeLongshots,planLongshotLayout,decodePanoramicPages} = require('../src/longshots.cjs');
const {MAX_PNG_BYTES,MAX_PNG_BATCH_PAGES,maxPhysicalHeight,pngDimensions,sheetLayout} = require('../ui/panoramic-sheet.js');

function pngHeader(width,height) {
  const bytes = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a0000000d49484452','hex').copy(bytes);
  bytes.writeUInt32BE(width,16);
  bytes.writeUInt32BE(height,20);
  return bytes;
}

function stubRenderer(inspect) {
  const context = vm.createContext({PanoramicSheet:{
    drawPanoramicSheet(sheet) { inspect(sheet); return {width:sheet.width,height:sheet.height}; },
    encodePanoramicPng(canvas) { return pngHeader(canvas.width,canvas.height).toString('base64'); },
  }});
  return {executeJavaScript:async script => vm.runInContext(script,context)};
}

test('长图按场报告进度和缺图原因，只有已落盘的成果登记导出记录',async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'studio-longshot-'));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const source = path.join(base,'old'), dest = path.join(base,'out'), root = path.join(base,'library');
  await fs.mkdir(source); await fs.mkdir(dest);
  const archive = createArchive(root);
  const start = '2026-12-01T05:00:00.000Z';
  const report = {schemaVersion:3,meta:{demoId:'demo',startTime:start,endTime:start},
    events:[{seq:1,type:'tap',ts:0,page:{view:'home'},target:{testId:'next'}}]};
  const input = path.join(source,'session.json');
  await fs.writeFile(input,JSON.stringify(report));
  const id = await archive.importFile(input);
  await archive.setReplayIssues(id,[{start:0,end:0,reason:'录制版本的 Demo 未找到。'}]);
  const updates = [], sheets = [];
  const renderer = stubRenderer(sheet => sheets.push(sheet));
  const run = (ids,r = renderer) => writeLongshots(archive,ids,dest,r,data=>updates.push(data));
  const failedId = '00000000-0000-4000-8000-000000000000';
  assert.deepEqual(await run([failedId,id]),{exported:1,failed:1});
  assert.deepEqual(updates.filter(u=>u.id===failedId).map(u=>u.state),['running','failed']);
  assert.match(updates.find(u=>u.id===id && u.state==='done').detail,/已保存全景长图。.*1 步.*录制版本/);
  assert.equal(sheets[0].rows[0].missingReason,'录制版本的 Demo 未找到。');
  const [session] = await createArchive(root).list();
  assert.equal(session.lastLongshotExport.missing,1);
  assert.equal(session.lastLongshotExport.pages,1);
  const [file] = await fs.readdir(dest);
  assert.match(file,/^old-2026-12-01-05-00-00-[a-f0-9]{8}\.png$/);
  assert.deepEqual(pngDimensions(await fs.readFile(path.join(dest,file))),{width:1920,height:sheets[0].height});
  await fs.rm(path.join(dest,file));
  assert.deepEqual(await run([id],{async executeJavaScript(){throw Error('无法生成画布');}}),{exported:0,failed:1});
  assert.equal(updates.at(-1).state,'failed');
  assert.match(updates.at(-1).detail,/无法生成画布/);
  assert.deepEqual((await createArchive(root).list())[0].lastLongshotExport,session.lastLongshotExport);
  assert.deepEqual(await fs.readdir(dest),[]);
});

test('全景按实际高度合为单页，超高时沿整行分页',async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'studio-longshot-panoramic-'));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const root = path.join(base,'library'), source = path.join(base,'source'), dest = path.join(base,'out');
  await fs.mkdir(source); await fs.mkdir(dest);
  const archive = createArchive(root);
  const start = Date.parse('2026-12-01T08:00:00.000Z');
  const makeEvents = (count,vw,vh) => {
    const out = [];
    let at = start;
    for (let i = 0; i < count; i++) {
      at += i === 0 ? 0 : i === 2 ? 4200 : i === 4 ? 9100 : 1200;
      const view = i < 4 ? '首页' : i < 12 ? '列表页' : '详情页';
      out.push({
        at, type: i % 3 === 1 ? 'scroll' : 'activate', via: 'mouse',
        target: i % 3 === 1 ? '滚动区域' : '按钮 ' + (i + 1),
        view, result: '', viewportW: vw, viewportH: vh,
        ...(i % 3 === 1 ? {deltaY: 120} : {x: 100, y: 120}),
      });
    }
    return out;
  };
  let seq = 0;
  const saveReport = async (name,events) => {
    const file = path.join(source,`session-${++seq}.json`);
    await fs.writeFile(file,JSON.stringify({
      schemaVersion:4,demoId:'测试原型',sessionTitle:name,startedAt:new Date(start).toISOString(),
      endedAt:new Date(events.at(-1).at).toISOString(),events,
    }));
    const id = await archive.importFile(file);
    await archive.rename(id,name);
    return id;
  };

  // 1) 6 步竖屏 -> 单页 6 列
  const id6 = await saveReport('6步竖屏',makeEvents(6,360,792));
  // 2) 24 步竖屏 -> 单页 5 列
  const id24 = await saveReport('24步竖屏',makeEvents(24,360,792));
  const id45 = await saveReport('45步桌面',makeEvents(45,1440,900));
  const id60 = await saveReport('60步竖屏',makeEvents(60,360,792));
  const id300 = await saveReport('300步桌面',makeEvents(300,1440,900));

  const sheetsBySession = new Map();
  let currentId = null;
  const renderer = stubRenderer(sheet => {
    if (!sheetsBySession.has(currentId)) sheetsBySession.set(currentId,[]);
    sheetsBySession.get(currentId).push(sheet);
  });

  const singleFilePath = path.join(base,'指定文件.png');
  const updates = [];
  for (const id of [id6,id24,id45,id60,id300]) {
    currentId = id;
    const res = await writeLongshots(archive,[id],id === id45 ? null : dest,renderer,
      update => updates.push(update),id === id45 ? {singleFilePath} : {});
    assert.equal(res.exported,1);
    assert.equal(res.failed,0);
  }

  const s6 = sheetsBySession.get(id6);
  assert.equal(s6.length,1);
  assert.equal(s6[0].isPortrait,true);
  assert.equal(s6[0].stepCols,6);
  assert.equal(s6[0].rows.length,6);
  assert.equal(s6[0].flow.visits.length,2); // 0..3 首页, 4..5 列表页
  assert.equal(s6[0].rows[0].accent,s6[0].flow.visits[0].accent);
  assert.equal(s6[0].rows[4].accent,s6[0].flow.visits[1].accent);
  assert.equal(s6[0].rows[2].gapKind,'hesitation');
  assert.equal(s6[0].rows[4].gapKind,'long');
  assert.equal(s6[0].kpis.find(k => k.label === '犹豫 (3–8s)').value,'1');
  assert.equal(s6[0].kpis.find(k => k.label === '长停顿 (≥8s)').value,'1');
  assert.equal(s6[0].kpis.find(k => k.label === '识别页面').value,'2');

  const s24 = sheetsBySession.get(id24);
  assert.equal(s24.length,1);
  assert.equal(s24[0].isPortrait,true);
  assert.equal(s24[0].stepCols,5);
  assert.equal(s24[0].rows.length,24);

  for (const [id,total,cols,isPortrait] of [[id45,45,4,false],[id60,60,5,true]]) {
    const [sheet,...rest] = sheetsBySession.get(id);
    assert.equal(rest.length,0);
    assert.equal(sheet.isPortrait,isPortrait);
    assert.equal(sheet.stepCols,cols);
    assert.equal(sheet.rows.length,total);
    assert.equal(sheet.rows.at(-1).accent,sheet.flow.visits[2].accent);
  }
  assert.equal(pngDimensions(await fs.readFile(singleFilePath)).width,1920);
  const files = await fs.readdir(dest);
  assert.equal(files.filter(file => file.endsWith('.png')).length,3);
  const folder = files.find(file => file.startsWith('300步桌面-'));
  assert.deepEqual(await fs.readdir(path.join(dest,folder)),['01-访谈长图.png','02-访谈长图.png']);
  assert.match(updates.find(update => update.id === id300 && update.state === 'done').detail,/已保存 2 页长图/);

  const layout = await planLongshotLayout(archive,id300);
  const pages = sheetsBySession.get(id300);
  assert.equal(layout.pages,2);
  assert.equal(pages[0].rows.length % layout.stepCols,0);
  assert.deepEqual(pages.flatMap(p => p.rows.map(row => row.step)),Array.from({length:300},(_,i) => i+1));
  for (const [i,sheet] of pages.entries()) {
    const metrics = sheetLayout({...sheet,rowCount:sheet.rows.length,
      flowCount:sheet.flow?.visits.length,flowExtra:sheet.flow?.extraCount});
    assert.equal(layout.slices[i].logicalHeight,metrics.totalH);
    assert.equal(layout.slices[i].height,Math.round(metrics.totalH * layout.scale));
    assert.ok(layout.slices[i].height <= maxPhysicalHeight(layout.width));
    if (i === 0) assert.ok(metrics.totalH + metrics.cardH + metrics.gap > Math.floor(maxPhysicalHeight(layout.width) / layout.scale));
  }
  const id120 = await saveReport('120步竖屏',makeEvents(120,360,792));
  const hd = await planLongshotLayout(archive,id120);
  const uhd = await planLongshotLayout(archive,id120,undefined,{width:3840});
  assert.equal(hd.pages,1);
  assert.equal(uhd.pages,2);
  assert.equal(uhd.slices[0].end % uhd.stepCols,0);
  assert.equal(uhd.slices[0].end,uhd.slices[1].start);
  assert.equal(uhd.slices[1].end,120);
  assert.ok(uhd.slices.every(slice => slice.height === Math.round(slice.logicalHeight * uhd.scale) &&
    3840 * slice.height <= 115_000_000));
  await assert.rejects(planLongshotLayout(archive,id120,undefined,{width:1520}),/宽度必须/);

  const original = await fs.readFile(singleFilePath);
  assert.deepEqual(await writeLongshots(archive,[id45],null,{async executeJavaScript() { throw Error('无法生成画布'); }},
    undefined,{singleFilePath}),{exported:0,failed:1});
  assert.deepEqual(await fs.readFile(singleFilePath),original);
  assert.deepEqual((await fs.readdir(base)).sort(),['library','out','source','指定文件.png']);

  let calls = 0;
  assert.deepEqual(await writeLongshots(archive,[id300],dest,stubRenderer(() => {
    if (++calls === 2) throw Error('第二页渲染失败');
  })),{exported:0,failed:1});
  assert.deepEqual(await fs.readdir(dest),files);
});

test('预览导出校验 PNG IHDR、每页像素和字节上限以及批量上限',() => {
  const png = pngHeader(1920,100), png4k = pngHeader(3840,100);
  const encoded = png.toString('base64');
  assert.deepEqual(decodePanoramicPages([encoded,encoded]),[png,png]);
  assert.deepEqual(decodePanoramicPages([png4k.toString('base64')],{width:3840}),[png4k]);
  for (const pages of [[],[''],['invalid!'],['dGVzdA=='],['iVBORw=='],[null],
    [png4k.toString('base64')],[pngHeader(1920,30001).toString('base64')],
    [pngHeader(1920,0).toString('base64')],[png.subarray(0,24).toString('base64')],
    Array(MAX_PNG_BATCH_PAGES+1).fill(encoded),['A'.repeat(MAX_PNG_BYTES/3*4+4)],
    Array(3).fill('A'.repeat(MAX_PNG_BYTES/3*4))]) {
    assert.throws(() => decodePanoramicPages(pages),/PNG 格式无效/);
  }
});
