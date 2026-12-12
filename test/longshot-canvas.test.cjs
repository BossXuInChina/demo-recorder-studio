'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {launchHidden} = require('./fixtures/launch-hidden.cjs');
const {createArchive} = require('../src/archive.cjs');
const {planLongshotLayout} = require('../src/longshots.cjs');
const {pngDimensions,sheetLayout} = require('../ui/panoramic-sheet.js');

test('Electron 真实长图导出支持两种宽度、原始 PNG 和超高分页', {timeout:120000},async t => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'studio-longshot-canvas-')));
  const profile = path.join(temp,'profile'), directory = path.join(temp,'pages');
  await fs.mkdir(directory);
  const store = createArchive(path.join(profile,'访谈会话'));
  const app = await launchHidden(profile);
  t.after(async () => {
    try {
      const exited = new Promise(resolve => app.process().once('exit',resolve));
      await app.evaluate(({app}) => { setImmediate(() => app.exit(0)); });
      await exited;
    } finally { await fs.rm(temp,{recursive:true,force:true}); }
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  const frame = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1440;
    canvas.height = 2520;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#13a7e2';
    ctx.fillRect(0,0,1440,2520);
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 90px sans-serif';
    for (let y = 180; y < 2350; y += 185) ctx.fillText('原始 PNG · 1440 × 2520',90,y,1120);
    const src = canvas.toDataURL('image/png');
    const original = await PanoramicSheet.createPanoramicThumb(src,false);
    if (original.src !== src || original.width !== 1440 || original.height !== 2520) throw Error('原图被重编码');
    canvas.width = 4200;
    canvas.height = 4;
    const huge = await PanoramicSheet.createPanoramicThumb(canvas.toDataURL(),true);
    if (!huge.src.startsWith('data:image/png;base64,') || !huge.reconstructed ||
        PanoramicSheet.pngDimensions(huge.src.split(',')[1]).width !== 4096) throw Error('超大源图没有按 PNG 缩放');
    return src.split(',')[1];
  });
  const startedAt = '2026-12-07T01:00:00.000Z';
  async function record(title,count) {
    const id = await store.create({title,entryId:'sample',startedAt});
    const events = Array.from({length:count},(_,i) => ({type:'activate',via:'touch',view:'页面 '+Math.floor(i / 4),
      target:'继续 '+(i+1),at:Date.parse(startedAt)+1000*i,viewportW:400,viewportH:700}));
    for (let i = 0; i < (count === 6 ? count : 1); i++) await store.putFrame(id,i,Buffer.from(frame,'base64'));
    await store.finish(id,{schemaVersion:4,demoId:'sample',startedAt,events});
    return id;
  }
  const short = await record('6 步竖屏',6), tall = await record('120 步竖屏',120);
  async function pick(savePath) {
    await app.evaluate(({dialog},{savePath,directory}) => {
      dialog.showSaveDialog = async () => ({canceled:false,filePath:savePath});
      dialog.showOpenDialog = async () => ({canceled:false,filePaths:[directory]});
    },{savePath,directory});
  }
  async function checkPng(file,width,height,sourcePoint) {
    assert.deepEqual(pngDimensions(await fs.readFile(file)),{width,height});
    const pixels = await app.evaluate(({nativeImage},{file,sourcePoint}) => {
      const image = nativeImage.createFromPath(file);
      const at = (x,y) => [...image.crop({x,y,width:1,height:1}).toBitmap()];
      return [at(0,0),sourcePoint && at(sourcePoint.x,sourcePoint.y)];
    },{file,sourcePoint});
    assert.deepEqual(pixels[0],[241,246,247,255],'页面含完整背景');
    if (sourcePoint) assert.deepEqual(pixels[1],[226,167,19,255],'卡片保留原始 PNG 像素');
    t.diagnostic(path.basename(file)+' '+width+'×'+height);
  }
  function sourcePoint(layout) {
    const metrics = sheetLayout({isFirstSheet:true,isPortrait:true,stepCols:layout.stepCols,
      rowCount:layout.slices[0].end,flowCount:layout.flowCount,flowExtra:layout.flowExtra});
    return {x:Math.round((48+metrics.padX+metrics.stageW*0.9)*layout.scale),
      y:Math.round((metrics.stepStartY+11+metrics.stageH/2)*layout.scale)};
  }

  await page.locator('#open-library').click();
  const row = page.locator('#library-rows tr[data-id="'+short+'"]');
  await row.locator('.session-open').click();
  await page.locator('#show-panoramic').click();
  await page.locator('.panoramic-stage canvas').waitFor();
  const widthSelect = page.getByRole('combobox',{name:'导出长图宽度'});
  const selectedPng = path.join(temp,'Electron-3840.png');
  await pick(selectedPng);
  await widthSelect.selectOption('3840');
  await page.waitForFunction(() => document.querySelector('.panoramic-stage canvas')?.width === 3840);
  await page.getByRole('button',{name:'导出 PNG',exact:true}).click();
  await page.locator('.panoramic-status').filter({hasText:'已保存全景长图'}).waitFor();
  const short4k = await planLongshotLayout(store,short,undefined,{width:3840});
  await checkPng(selectedPng,3840,short4k.height,sourcePoint(short4k));

  const hdPng = path.join(temp,'Electron-1920.png');
  await pick(hdPng);
  await page.locator('#show-flow').click();
  await page.getByText('导出全景 PNG',{exact:true}).click();
  const prompt = page.locator('#studio-prompt[open]');
  const dialogWidth = prompt.getByLabel('宽度 / 清晰度');
  await prompt.waitFor();
  assert.equal(await dialogWidth.inputValue(),'3840');
  await dialogWidth.selectOption('1920');
  await prompt.getByRole('button',{name:'继续导出'}).click();
  await page.waitForFunction(() => document.querySelector('.flow-map-status')?.textContent.includes('已导出 1 场'));
  const shortHd = await planLongshotLayout(store,short);
  await checkPng(hdPng,1920,shortHd.height,sourcePoint(shortHd));

  await page.locator('#open-library').click();
  await row.locator('input[type=checkbox]').check();
  const batch = path.join(temp,'Electron-batch.png');
  await pick(batch);
  await page.evaluate(() => {
    window.studio.onBatchProgress(event => {
      if (event.task === 'longshot' && event.state === 'done') window.batchFinished = true;
    });
  });
  await page.locator('#archive-export').click();
  await prompt.waitFor();
  assert.equal(await dialogWidth.inputValue(),'1920');
  assert.equal(await prompt.locator('[name=handling]').count(),0);
  await dialogWidth.selectOption('3840');
  await prompt.getByRole('button',{name:'继续导出'}).click();
  await page.waitForFunction(() => window.batchFinished === true);
  await page.locator('#archive-export:enabled').waitFor();
  await checkPng(batch,3840,short4k.height,sourcePoint(short4k));

  const tallHdLayout = await planLongshotLayout(store,tall);
  const tall4kLayout = await planLongshotLayout(store,tall,undefined,{width:3840});
  assert.equal(tallHdLayout.pages,1);
  assert.equal(tall4kLayout.pages,2);
  assert.equal(tall4kLayout.slices[0].end % tall4kLayout.stepCols,0);
  const tallHd = path.join(temp,'Electron-120steps-1920.png');
  await pick(tallHd);
  assert.deepEqual(await page.evaluate(id => window.studio.exportLongshots([id]),tall),{exported:1,failed:0});
  await checkPng(tallHd,1920,tallHdLayout.height,sourcePoint(tallHdLayout));
  const tallRow = page.locator('#library-rows tr[data-id="'+tall+'"]');
  await tallRow.locator('.session-open').click();
  await page.locator('#show-panoramic').click();
  await page.locator('.panoramic-summary').filter({hasText:'第 1 / 2 页 · 3840×'+tall4kLayout.height}).waitFor();
  await page.locator('.panoramic-stage canvas').waitFor();
  const viewport = page.locator('.panoramic-viewport');
  const preview = page.locator('.panoramic-stage canvas');
  assert.ok(await preview.evaluate(c => c.width*c.height <= 16*1024*1024));
  await widthSelect.selectOption('1920');
  await page.locator('canvas[data-export-width="1920"]').waitFor();
  const y = await viewport.evaluate(v => {
    v.scrollTop = Math.floor((v.scrollHeight-v.clientHeight)*0.88);
    return v.scrollTop;
  });
  await page.waitForFunction(() => parseFloat(document.querySelector('.panoramic-stage canvas')?.style.top)>0);
  const box = await viewport.boundingBox();
  await page.mouse.move(box.x+200,box.y+310);
  await page.mouse.down();
  await page.mouse.move(box.x+200,box.y+200,{steps:5});
  await page.mouse.up();
  const moved = await viewport.evaluate(v => v.scrollTop);
  assert.ok(Math.abs(moved-y-110)<=2,'适合宽度时仍能纵向拖动');
  await widthSelect.selectOption('3840');
  await page.locator('canvas[data-export-width="3840"]').waitFor();
  await page.locator('.panoramic-summary').filter({hasText:'第 2 / 2 页'}).waitFor();
  await widthSelect.selectOption('1920');
  await page.locator('canvas[data-export-width="1920"]').waitFor();
  assert.ok(Math.abs(await viewport.evaluate(v => v.scrollTop)-moved)<=2,'跨页切换宽度后仍在同一行');
  await page.locator('#show-details').click();
  assert.equal(await preview.count(),0);
  await page.locator('#show-panoramic').click();
  await page.locator('canvas[data-export-width="1920"]').waitFor();
  await widthSelect.selectOption('3840');
  await page.locator('canvas[data-export-width="3840"]').waitFor();
  await page.getByRole('button',{name:'导出 PNG',exact:true}).click();
  await page.locator('.panoramic-status').filter({hasText:'已导出 1 场访谈长图'}).waitFor();
  const [folder] = await fs.readdir(directory);
  const tall4k = path.join(directory,folder);
  const pages = (await fs.readdir(tall4k)).sort();
  assert.equal(pages.length,2);
  for (const [index,file] of pages.entries()) {
    await checkPng(path.join(tall4k,file),3840,tall4kLayout.slices[index].height,index === 0 ? sourcePoint(tall4kLayout) : null);
  }
  const artifacts = process.env.STUDIO_LONGSHOT_ARTIFACTS;
  if (artifacts) {
    const target = path.join(artifacts,'Electron');
    await fs.mkdir(target,{recursive:true});
    for (const file of [hdPng,selectedPng,tallHd]) await fs.copyFile(file,path.join(target,path.basename(file)));
    await fs.cp(tall4k,path.join(target,'Electron-120steps-3840'),{recursive:true});
  }
});
