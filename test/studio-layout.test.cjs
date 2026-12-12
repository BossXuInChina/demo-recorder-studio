'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {launchHidden} = require('./fixtures/launch-hidden.cjs');
const { createArchive } = require('../src/archive.cjs');

test('主题切换与外观入口、报告原路返回、摘要动画和图表适配', {skip:process.platform !== 'darwin',timeout:90000}, async t => {
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'studio-layout-')));
  t.after(() => fs.rm(profile,{recursive:true,force:true}));
  const store = createArchive(path.join(profile,'访谈会话'));
  const startedAt = '2026-12-01T09:00:00.000Z';
  const id = await store.create({title:'四页访谈',entryId:'sample',startedAt});
  const events = ['首页','详情','设置','结果'].map((view,i) => ({
    view,type:'activate',via:'mouse',target:'继续',at:Date.parse(startedAt)+i*1000,
  }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNIEREBAAFsAI008bMsAAAAAElFTkSuQmCC','base64');
  for (let i=0;i<events.length;i++) await store.putFrame(id,i,png);
  await store.finish(id,{schemaVersion:4,demoId:'sample',startedAt,events});
  const demo = path.join(profile,'demo.html');
  await fs.writeFile(demo,'<!doctype html><title>预览验收</title><input><button>继续</button>');
  const file = path.join(profile,'外部访谈.json');
  await fs.writeFile(file,JSON.stringify({schemaVersion:4,demoId:'外部原型',sessionTitle:'外部访谈',startedAt,events}));
  const svgFile = path.join(profile,'flow.svg');
  const app = await launchHidden(profile);
  try {
    await app.evaluate(({shell,dialog},{demo,svgFile,file}) => {
      dialog.showOpenDialog = async (_,options) => ({canceled:false,filePaths:[options.title === '打开录制报告' ? file : demo]});
      dialog.showSaveDialog = async () => ({canceled:false,filePath:svgFile});
      // Intercept the final OS call so automated tests never leave a Finder window open.
      shell.openPath = async dir => { global.openedSessionPath = dir; return global.folderFailure || ''; };
    },{demo,svgFile,file});
    const page = await app.firstWindow();
    page.setDefaultTimeout(7000);
    async function resize(width) {
      await app.evaluate(({BrowserWindow},w) => BrowserWindow.getAllWindows()[0].setContentSize(w,760),width);
      await page.waitForFunction(w => innerWidth === w,width);
    }
    async function checkAppearancePosition() {
      assert.ok(await page.locator('#open-appearance').evaluate(el => el === el.parentElement.lastElementChild &&
        el.getBoundingClientRect().right === el.parentElement.getBoundingClientRect().right));
    }
    async function verifyThemes(selectors) {
      await checkAppearancePosition();
      await page.locator('#open-appearance').click();
      const dialog = page.locator('#appearance-dialog[open]');
      await dialog.waitFor();
      await dialog.evaluate(async el => {
        await document.fonts.ready;
        await Promise.all(el.getAnimations().map(animation => animation.finished));
        window.themeAnimations = 0;
        el.onanimationstart = () => window.themeAnimations++;
      });
      let baseline;
      for (const theme of ['paper','frosted','glass','paper']) {
        await dialog.locator('input[name=theme][value='+theme+']').check();
        await page.waitForFunction(async theme => (await window.studio.getAppearance()).theme === theme,theme);
        const rects = await page.evaluate(selectors => selectors.flatMap(selector => {
          const nodes = [...document.querySelectorAll(selector)];
          if (!nodes.length) throw Error('缺少元素 '+selector);
          return nodes.map(el => {
            const {x,y,width,height} = el.getBoundingClientRect();
            if (!width || !height) throw Error('元素不可见 '+selector);
            return {x,y,width,height};
          });
        }),['#appearance-dialog','#appearance-intensity','#open-appearance',...selectors]);
        if (baseline) assert.deepEqual(rects,baseline,theme+' '+selectors.join(','));
        baseline = rects;
        assert.equal(await dialog.locator('input[name=intensity]:disabled').count(),theme === 'paper' ? 2 : 0);
        assert.equal(await page.evaluate(() => window.themeAnimations),0);
      }
      await page.locator('#appearance-close').click();
      await dialog.waitFor({state:'hidden'});
    }
    async function back(label,phase) {
      await page.locator('#back-to-preview').getByText(label,{exact:true}).click();
      await page.locator('body[data-phase='+phase+']').waitFor();
    }
    async function external() {
      await page.locator('#open-report').click();
      await page.locator('#workspace-title').filter({hasText:'外部访谈'}).waitFor();
    }
    async function jobReport() {
      await app.evaluate(({BrowserWindow},id) => BrowserWindow.getAllWindows()[0].webContents.send(
        'studio:batch-progress',{id,task:'rebuild',state:'done',automatic:true}),id);
      await page.locator('#job-open').click();
      await page.locator('#workspace-title').filter({hasText:'四页访谈'}).waitFor();
    }
    async function animateSummary(control,collapse) {
      const frames = await page.evaluate(async control => {
        const sidebar = document.getElementById('session-sidebar');
        const panel = sidebar.firstElementChild;
        const width = el => el.getBoundingClientRect().width;
        const sample = () => ({width:width(sidebar),inner:panel.offsetWidth,opacity:Number(getComputedStyle(panel).opacity)});
        const frames = [sample()];
        document.getElementById(control).click();
        do {
          await new Promise(requestAnimationFrame);
          frames.push(sample());
        } while (panel.getAnimations().length || document.querySelector('.workspace').getAnimations().length);
        return frames;
      },control);
      const full = frames[0].inner;
      assert.equal(frames[0].width,collapse ? full : 0);
      assert.equal(frames.at(-1).width,collapse ? 0 : full);
      assert.ok(frames.every(f => f.inner === full));
      assert.ok(new Set(frames.filter(f => f.width > 0 && f.width < full && f.opacity > 0 && f.opacity < 1)
        .map(f => f.width)).size >= 2,'至少两帧同时改变宽度和透明度');
      assert.equal(await page.locator('#toggle-summary').textContent(),collapse ? '展开摘要' : '收起摘要');
      assert.equal(await page.locator('#toggle-summary').getAttribute('aria-expanded'),String(!collapse));
      assert.equal(await page.locator('#session-sidebar').getAttribute('aria-hidden'),String(collapse));
      assert.equal(await page.locator('#session-sidebar').evaluate(el => el.inert),collapse);
      if (collapse) {
        assert.ok(await page.locator('#collapse-summary').evaluate(el => {
          el.focus();
          return document.activeElement.id === 'toggle-summary';
        }));
      }
      t.diagnostic((collapse ? '收起' : '展开')+'摘要宽度 '+frames.map(f => Math.round(f.width)).join(' → '));
    }
    await resize(1400);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await verifyThemes(['.format-guide','.import-panel','#gesture-plate','.preview-shell']);
    await external();
    await back('返回首页','empty');
    await jobReport();
    await back('返回会话库','library');
    await page.getByRole('button',{name:'返回首页',exact:true}).click();
    await page.locator('#drop-zone [data-import=file]').click();
    await page.waitForSelector('body[data-phase=ready]');
    await verifyThemes(['.preview-shell','#preview-host']);
    const guest = app.context().pages().find(p => p.url().startsWith('demofile:'));
    await guest.locator('input').fill('保留我的输入');
    await external();
    await back('返回录制台','ready');
    assert.equal(await guest.locator('input').inputValue(),'保留我的输入');
    await jobReport();
    await back('返回录制台','ready');
    await page.locator('#open-library').click();
    await page.locator('#session-search').fill('四页');
    await page.locator('#library-room').selectOption('-');
    const row = page.locator('#library-rows tr[data-id="'+id+'"]');
    for (const width of [1400,1040]) {
      await resize(width);
      await verifyThemes(['#library-view .library-table th']);
      const boxes = await row.locator('.session-row-actions button').evaluateAll(buttons =>
        buttons.map(button => {
          const {y,height,right,left} = button.getBoundingClientRect();
          const cell = button.closest('td').getBoundingClientRect();
          return {y,height,inside:left >= cell.left && right <= cell.right};
        }));
      assert.equal(boxes.length,4);
      assert.ok(boxes.every(b => b.inside && b.y === boxes[0].y && b.height === boxes[0].height));
    }
    await app.evaluate(({dialog}) => {
      dialog.showOpenDialog = () => new Promise(resolve => { global.cancelImport = () => resolve({canceled:true}); });
    });
    await page.locator('#archive-import').click();
    await page.getByText('正在导入访谈归档…',{exact:true}).first().waitFor();
    assert.ok(await row.locator('.session-rename').isDisabled());
    await row.locator('.session-folder').click();
    assert.equal(await app.evaluate(() => global.openedSessionPath),await store.sessionDir(id));
    await app.evaluate(() => { global.folderFailure = 'test failure'; });
    await row.locator('.session-folder').click();
    await page.locator('#library-status').filter({hasText:'无法打开「四页访谈」的本地目录'}).waitFor();
    await app.evaluate(() => global.cancelImport());
    await app.evaluate(({dialog},file) => {
      dialog.showOpenDialog = async () => ({canceled:false,filePaths:[file]});
    },file);
    await row.locator('.session-open').click();
    await external();
    await back('返回原报告','review');
    assert.equal(await page.locator('#workspace-title').textContent(),'四页访谈');
    await page.locator('#show-details').click();
    await verifyThemes(['#report-detail th','#toggle-summary','#collapse-summary','#back-to-preview','#session-sidebar']);
    await page.locator('#show-flow').click();
    const cards = page.locator('.flow-map-viewport g[data-index]');
    const images = cards.locator('image');
    await images.nth(3).waitFor();
    await images.evaluateAll(els => { window.originalFlowImages = els; });
    async function checkFlow(rows) {
      await page.waitForFunction(rows => {
        const cards = [...document.querySelectorAll('.flow-map-viewport g[data-index]')];
        return cards.length === 4 && new Set(cards.map(el => el.transform.baseVal[0].matrix.f)).size === rows;
      },rows);
      const metrics = await page.evaluate(() => ({
        width:document.querySelector('.flow-map-viewport').clientWidth,
        zoom:document.querySelector('.flow-zoom').textContent,
        ys:[...document.querySelectorAll('.flow-map-viewport g[data-index]')].map(el => el.transform.baseVal[0].matrix.f),
      }));
      assert.ok(await images.evaluateAll(els => els.length === 4 && els.every((el,i) => el === window.originalFlowImages[i])));
      t.diagnostic(JSON.stringify(metrics));
    }
    await checkFlow(2);
    await animateSummary('collapse-summary',true);
    await checkFlow(1);
    await page.getByRole('button',{name:'导出包含全部访问和缩略图的 SVG 图片'}).click();
    await page.getByText('全流程图已导出').waitFor();
    const exported = await fs.readFile(svgFile,'utf8');
    assert.equal((exported.match(/<image\b/g) || []).length,4);
    assert.match(exported,/viewBox="0 0 1288 279"/);
    await verifyThemes(['#toggle-summary','#back-to-preview','.flow-map-viewport']);
    await animateSummary('toggle-summary',false);
    await checkFlow(2);
    await resize(1400);
    await checkFlow(1);
    await page.locator('#show-panoramic').click();
    const canvas = page.locator('.panoramic-stage canvas');
    await canvas.waitFor();
    const widthSelect = page.getByRole('combobox',{name:'导出长图宽度'});
    assert.equal(await widthSelect.inputValue(),'1920');
    const fitWidth = await canvas.evaluate(el => el.getBoundingClientRect().width);
    await widthSelect.selectOption('3840');
    await page.waitForFunction(() => document.querySelector('.panoramic-stage canvas')?.width === 3840);
    assert.equal(await canvas.evaluate(el => el.getBoundingClientRect().width),fitWidth);
    const before = await canvas.evaluate(el => el.getBoundingClientRect().width);
    await animateSummary('toggle-summary',true);
    await page.waitForFunction(before => document.querySelector('.panoramic-stage canvas').getBoundingClientRect().width > before,before);
    const gutter = await canvas.evaluate(el => el.closest('.panoramic-viewport').clientWidth - el.getBoundingClientRect().width);
    assert.equal(gutter,32);
    await verifyThemes(['.panoramic-bar','.panoramic-tools button:not([hidden])','.panoramic-width','.panoramic-viewport']);
    await page.locator('#open-library').click();
    await page.getByRole('button',{name:'返回报告',exact:true}).click();
    await back('返回会话库','library');
    assert.equal(await page.locator('#session-search').inputValue(),'四页');
    assert.equal(await page.locator('#library-room').inputValue(),'-');
    assert.equal(await page.locator('#open-library').getAttribute('aria-expanded'),'true');
    await page.getByRole('button',{name:'返回录制台',exact:true}).click();
    await page.locator('body[data-phase=ready] #session-sidebar').waitFor();
    await page.locator('#record').click();
    await page.locator('body[data-phase=recording] #session-sidebar').waitFor();
    await checkAppearancePosition();
    assert.ok(await page.locator('#session-sidebar').evaluate(el => !el.inert &&
      el.clientWidth === el.firstElementChild.offsetWidth && !document.querySelector('.workspace').getAnimations().length));
    await page.locator('#record').click();
    await page.locator('body[data-phase=stopped] #session-sidebar').waitFor();
    await page.locator('#view-session').click();
    const title = await page.locator('#workspace-title').textContent();
    await external();
    await back('返回原报告','review');
    assert.equal(await page.locator('#workspace-title').textContent(),title);
    await app.evaluate(({dialog}) => { dialog.showOpenDialog = async () => ({canceled:true}); });
    await page.locator('#open-report').click();
    // The stubbed picker was cancelled. The current report keeps its return destination.
    await page.locator('#open-report:enabled').waitFor();
    assert.equal(await page.locator('#workspace-title').textContent(),title);
    await back('返回录制台','stopped');
    await page.reload();
    await page.locator('#open-library').click();
    await row.locator('.session-open').click();
    await page.getByRole('button',{name:'展开摘要',exact:true}).waitFor();
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.locator('#toggle-summary').click();
    assert.ok(await page.locator('#session-sidebar').evaluate(el => !el.inert && el.clientWidth === el.firstElementChild.offsetWidth &&
      !document.querySelector('.workspace').getAnimations().length));
  } finally {
    const exited = new Promise(resolve => app.process().once('exit',resolve));
    await app.evaluate(({app}) => { setImmediate(() => app.exit(0)); });
    await exited;
  }
});
