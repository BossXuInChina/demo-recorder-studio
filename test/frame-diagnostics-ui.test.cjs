'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {launchHidden} = require('./fixtures/launch-hidden.cjs');
const {createArchive} = require('../src/archive.cjs');
const {precedingChapterFrame} = require('../ui/step-media.js');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNIEREBAAFsAI008bMsAAAAAElFTkSuQmCC','base64');
const startedAt='2026-12-01T09:00:00.000Z';
const events=Array.from({length:7},(_,i)=>({
  at:Date.parse(startedAt)+i*1000,view:i<4?'首页':i===4?'查看详情':'第二个 Demo',demoKey:i<5?'first':'second',
  type:i===5?'switch':'activate',target:'继续',via:'mouse',x:20,y:20,viewportW:390,viewportH:500,
}));

test('上一张上下文遵守 Demo 章节、分享截止步号和原始步号',()=>{
  const frames=new Set([0,1,4]);
  assert.equal(precedingChapterFrame({events},frames,2),1);
  assert.equal(precedingChapterFrame({events,shareOmitFrom:1},frames,2),0);
  assert.equal(precedingChapterFrame({events},frames,5),null);
  assert.equal(precedingChapterFrame({events},frames,6),null);
});

test('缺图五个视图和 Markdown 保留原始步骤、上游跳转与独立参考画面',{timeout:60000},async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'studio-diagnostics-ui-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const archive=createArchive(path.join(root,'访谈会话'));
  const id=await archive.create({title:'缺图诊断样例',startedAt});
  const report={schemaVersion:4,demoId:'双方案',startedAt,events:events.map((event,i)=>i===4 ?
    {...event,repeatCount:4,burstMs:540,result:'连续点击 4 次 · 已展开'} : event)};
  const frameDiagnostics=[
    {index:1,replay:{status:'step_unreproducible',reason:'未能确认原操作控件'}},
    {index:2,capture:{status:'interrupted'},replay:{status:'blocked_upstream',blockedByStep:1,blockedReason:'未能确认原操作控件'}},
    {index:3,capture:{status:'navigating'},replay:{status:'step_unreproducible',reason:'内部路径 /Users/example/PRIVATE-TRACE-DETAIL'}},
    {index:4,replay:{status:'reconstructed',estimatedBurstTiming:true}},
    {index:5,capture:{status:'empty_or_failed'}},
  ];
  await archive.finish(id,report,{frameDiagnostics});
  await archive.putFrame(id,0,png);
  await archive.putFrame(id,1,png);
  await archive.putReconstructedFrame(id,4,png);
  const svg=path.join(root,'flow.svg'), markdown=path.join(root,'report.md');
  const app = await launchHidden(root);
  try {
    await app.evaluate(({dialog},{svg,markdown})=>{
      dialog.showSaveDialog=async (_,options)=>({canceled:false,filePath:options.defaultPath.endsWith('.md')?markdown:svg});
    },{svg,markdown});
    const page=await app.firstWindow();
    page.setDefaultTimeout(7000);
    await page.locator('#open-library').click();
    await page.locator('.session-title-link').filter({hasText:'缺图诊断样例'}).click();
    await page.locator('body[data-phase=review]').waitFor();
    await page.locator('#show-gallery').click();
    const card=page.locator('.gallery-card[data-step="2"]');
    assert.match(await card.textContent(),/快速连操打断.*补图止于第 2 步/);
    assert.match(await page.locator('.gallery-card[data-step="5"]').textContent(),/未返回有效画面/);
    assert.match(await page.locator('.gallery-card[data-step="4"] .gallery-origin').textContent(),/点击间隔为估算值/);
    assert.equal(await page.locator('.gallery-card').count(),events.length);
    await card.click();
    const diagnostic=page.locator('#frame-diagnostics');
    await diagnostic.waitFor();
    assert.match(await diagnostic.textContent(),/第 3 步 · 已保留用户操作/);
    assert.match(await page.locator('#frame-capture-reason').textContent(),/快速连操打断/);
    assert.match(await page.locator('#frame-replay-reason').textContent(),/第 2 步时受阻.*尚未执行到本步/);
    assert.equal(await page.locator('#frame-rebuild').isVisible(),true);
    await page.locator('#frame-context-toggle').click();
    await page.locator('#frame-context-image img').waitFor();
    assert.equal(await page.locator('#frame-context-caption').textContent(),'参考上下文：第 2 步 · 现场截图');
    assert.equal(await page.locator('#frame-context-preview svg').count(),0);
    assert.equal(await page.locator('#step-image').isHidden(),true);
    assert.equal(await page.locator('#gesture-overlay').isHidden(),true);

    await page.locator('#expand-frame').click();
    const viewer=page.locator('#frame-viewer[open]');
    await viewer.locator('#frame-diagnostics').waitFor();
    assert.equal(await viewer.locator('#frame-size').isDisabled(),true);
    await viewer.getByRole('button',{name:'跳到第 2 步'}).click();
    await viewer.locator('#step-image').waitFor();
    assert.equal(await viewer.locator('#frame-size').isEnabled(),true);
    assert.match(await viewer.locator('#viewer-replay-note').textContent(),/未能确认原操作控件/);
    await viewer.locator('#viewer-next').click();
    await viewer.locator('#frame-diagnostics').waitFor();
    assert.equal(await viewer.locator('#frame-size').isDisabled(),true);
    await viewer.locator('#close-frame').click();
    await page.locator('#step-seek').fill('5');
    await page.locator('#frame-origin').filter({hasText:'点击间隔为估算值'}).waitFor();
    await page.locator('#step-seek').fill('6');
    assert.match(await page.locator('#frame-step-status').textContent(),/第 6 步/);
    assert.equal(await page.locator('#frame-context-toggle').isDisabled(),true);

    await page.locator('#show-flow').click();
    const visit=page.locator('#flow-view g[data-index][role=button]').first();
    assert.match(await visit.textContent(),/含 2 步缺图/);
    await page.getByRole('button',{name:'导出包含全部访问和缩略图的 SVG 图片'}).click();
    await page.locator('.flow-map-status').filter({hasText:'全流程图已导出'}).waitFor();
    assert.match(await fs.readFile(svg,'utf8'),/含 2 步缺图/);

    await page.evaluate(()=>{
      const fill=CanvasRenderingContext2D.prototype.fillText;
      window.panoramaLabels=[];
      CanvasRenderingContext2D.prototype.fillText=function(text,...args) {
        window.panoramaLabels.push(text);
        return fill.call(this,text,...args);
      };
    });
    await page.locator('#show-panoramic').click();
    await page.locator('#panoramic-view canvas[role=img]').waitFor();
    const labels=await page.evaluate(()=>window.panoramaLabels.join(''));
    assert.match(labels,/本步无现场图（快速连操打断）.*补图止于第 2 步/);
    assert.match(labels,/尚未补图/);

    assert.equal(await page.evaluate(id=>window.studio.exportReport('md',id),id),true);
    const md=await fs.readFile(markdown,'utf8');
    assert.match(md,/重演参考图（点击间隔为估算值）/);
    assert.match(md,/快速连操打断.*补图止于第 2 步/);
    assert.match(md,/操作数：7/);
    assert.doesNotMatch(md,/PRIVATE-TRACE-DETAIL|\/Users\/|desktop-trace/);
  } finally {
    await app.evaluate(({app})=>{setImmediate(()=>app.exit(0));}).catch(()=>{});
    await app.close().catch(()=>{});
  }
});
