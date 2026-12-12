'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {setTimeout:wait} = require('node:timers/promises');
const {launchHidden} = require('./fixtures/launch-hidden.cjs');

async function frameColors(app,profile,id,frames) {
  return app.evaluate(async ({nativeImage},{profile,id,frames}) => {
    const {readFile} = process.getBuiltinModule('fs/promises');
    const path = process.getBuiltinModule('path');
    const colors = [];
    for (const i of frames) {
      const png = await readFile(path.join(profile,'访谈会话',id,'frames',i+'.png'));
      const image = nativeImage.createFromBuffer(png);
      const offset = 8*image.getSize().width*4+8*4;
      const pixel = image.toBitmap().subarray(offset,offset+3);
      colors.push([...pixel].reverse());
    }
    return colors;
  },{profile,id,frames});
}

function assertColor(actual,hex,index) {
  // Compositors can differ by a couple of channel values.
  const expected = hex.match(/../g).map(channel => Number.parseInt(channel,16));
  assert.ok(actual?.every((channel,j) => Math.abs(channel-expected[j]) <= 3),
    '第 '+(index+1)+' 步像素为 '+actual+'，预期 '+expected);
}

test('Electron 快速操作的现场截图各自保留对应像素，报告可打开和导出冻结原型', {timeout:45000},async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'studio-desktop-capture-')));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const file = path.join(root,'demo.html');
  const destination = path.join(root,'out');
  await fs.mkdir(destination);
  const fixture = `<!doctype html><title>截图验证 Demo</title>
    <div id="signal" style="position:fixed;top:0;left:0;width:32px;height:32px;background:#111;z-index:3"></div>
    <main style="margin:60px">
      <label>名称 <input id="name"></label><button id="add">Add</button> <button id="changeOnPress">Save</button>
      <div id="scroller" style="margin-top:24px;width:170px;height:80px;overflow:auto">
        <div style="height:400px">可滚动的原型</div>
      </div>
    </main>
    <script>
      const paint = color => { signal.style.background = color; signal.dataset.color = color; };
      const field = document.getElementById('name');
      let clicks = 0;
      field.addEventListener('focus', () => paint('#aa2030'));
      field.addEventListener('input', () => paint('#209050'));
      add.addEventListener('click', () => paint(++clicks === 1 ? '#2050b0' : '#209090'));
      changeOnPress.addEventListener('pointerdown', () => paint('#b05020'));
      scroller.addEventListener('scroll', () => paint('#902090'));
      addEventListener('keydown', event => {
        const colors = {1:'#905020',2:'#607020',3:'#283840'};
        if (colors[event.key]) paint(colors[event.key]);
      });
    </script>`;
  await fs.writeFile(file,fixture);
  const profile = path.join(root,'profile');
  const app = await launchHidden(profile);
  try {
    await app.evaluate(({dialog,shell},{file,destination}) => {
      dialog.showMessageBoxSync = () => 1;
      dialog.showOpenDialog = async (_,options) => ({canceled:false,filePaths:[
        options.title.startsWith('导入 HTML') ? file : destination,
      ]});
      shell.openPath = async dir => { global.openedSnapshot = dir; return ''; };
    },{file,destination});
    const page = await app.firstWindow();
    page.setDefaultTimeout(6000);
    await page.locator('button[data-import=file]').filter({visible:true}).first().click();
    await page.locator('#preview-host').waitFor();
    const guest = app.context().pages().find(item => item.url().startsWith('demofile:'));
    assert.ok(guest);
    const box = async selector => {
      const bounds = await guest.locator(selector).boundingBox();
      assert.ok(bounds);
      return [bounds.x+bounds.width/2,bounds.y+bounds.height/2];
    };
    const field = await box('#name'), add = await box('#add'), scroller = await box('#scroller');
    const changeOnPress = await box('#changeOnPress');
    await page.locator('#record').click();
    await page.locator('body[data-phase=recording]').waitFor();
    await guest.mouse.click(...field);
    await wait(95);
    await guest.keyboard.type('Demo');
    await wait(45);
    async function clickWithPress(point = add) {
      await guest.mouse.move(...point);
      await guest.mouse.down();
      await wait(65);
      await guest.mouse.up();
      await wait(410);
    }
    await clickWithPress();
    await guest.mouse.move(...scroller);
    await guest.mouse.wheel(0,85);
    await guest.waitForFunction(() => document.querySelector('#signal').dataset.color === '#902090');
    await clickWithPress();
    for (const key of ['1','2','3']) {
      await guest.keyboard.press(key,{delay:24});
      await wait(105);
    }
    await guest.mouse.click(...field);
    await wait(95);
    await guest.keyboard.type('Again');
    await wait(45);
    await clickWithPress(changeOnPress);
    await page.locator('#record').click();
    await page.locator('#stopped-session-banner').filter({hasText:'已保存'}).waitFor();
    const recorded = await page.evaluate(() => window.studio.getState());
    assert.deepEqual(recorded.events.map(e => e.type),[
      'activate','input','activate','scroll','activate','keydown','keydown','keydown','activate','input','activate',
    ]);
    assert.deepEqual(recorded.frames,[0,1,2,3,4,5,6,7,8,10],recorded.error);
    assert.equal(recorded.frameDiagnostics[9].capture.status,'superseded');
    assert.equal(recorded.frameDiagnostics[9].replay.status,'not_run');
    const trace = JSON.parse(await fs.readFile(path.join(profile,'访谈会话',recorded.archiveId,'desktop-trace.json'),'utf8'));
    assert.deepEqual(trace.steps.map(step=>step.index),recorded.events.map((_,i)=>i));
    assert.equal(trace.sessionId,recorded.archiveId);
    assert.equal(trace.steps[2].anchor.attrs.id,'add');
    assert.equal(trace.steps[3].scrollAnchor.axis,'y');
    assert.equal(trace.steps[3].scrollAnchor.to[1]-trace.steps[3].scrollAnchor.from[1],recorded.events[3].deltaY);
    assert.ok(trace.steps.every(step=>/^[a-f0-9]{64}$/.test(step.versionId)));
    assert.doesNotMatch(JSON.stringify(trace),/Again|inputValue|privateValue/);
    assert.equal(recorded.desktopTrace,undefined);
    const results = await frameColors(app,profile,recorded.archiveId,recorded.frames);
    const expected = ['aa2030','209050','2050b0','902090','209090','905020','607020','283840','aa2030','b05020'];
    results.forEach((color,i) => assertColor(color,expected[i],recorded.frames[i]));

    await page.locator('#view-session').click();
    const info = page.locator('#prototype-summary');
    await info.waitFor();
    assert.match(await info.innerText(),/录制时保存/);
    const {versionId} = recorded.demos[0];
    const [preview] = await Promise.all([
      app.waitForEvent('window'), info.getByRole('button',{name:/^预览 /}).click(),
    ]);
    await preview.locator('#scroller').waitFor();
    assert.equal(await preview.locator('#name').inputValue(),'');
    assert.equal(await page.locator('body').getAttribute('data-phase'),'review');
    const previewWindow = await app.browserWindow(preview);
    await previewWindow.evaluate(window => window.close());
    await info.getByRole('button',{name:/^位置 /}).click();
    await info.locator('button:enabled').first().waitFor();
    assert.equal(await app.evaluate(() => global.openedSnapshot),path.join(profile,'作战室','versions',versionId,'files'));
    await info.getByRole('button',{name:/^导出 /}).click();
    await page.locator('#export-result').filter({hasText:'已导出归档原型'}).waitFor();
    const snapshot = (await fs.readdir(destination))[0];
    assert.equal(await fs.readFile(path.join(destination,snapshot,'demo.html'),'utf8'),fixture);
    await page.locator('#export-session').click();
    const prompt = page.locator('#studio-prompt[open]');
    await prompt.waitFor();
    assert.match(await prompt.locator('#prompt-description').textContent(),/已选 1 场访谈，可附上 1 个离线原型版本，去重后约 [\d.]+ KB。/);
    assert.ok(await prompt.getByRole('checkbox').isChecked());
    await prompt.locator('#prompt-confirm').click();
    await page.locator('#export-result').filter({hasText:'包含 1 个离线原型版本'}).waitFor();
  } finally {
    const deadline = setTimeout(() => app.process().kill(),2000);
    try { await app.close(); } finally { clearTimeout(deadline); }
  }
});

test('隐藏 Electron 窗口保留快速切换控件和连点的真实像素，报告可筛选与回放',{timeout:45000},async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'studio-capture-reasons-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const demo=path.join(root,'demo');
  await fs.mkdir(demo);
  await fs.writeFile(path.join(demo,'catalog.json'),JSON.stringify([{id:'capture',htmlPath:'index.html'}]));
  await fs.writeFile(path.join(demo,'index.html'),`<!doctype html><title>现场诊断</title>
    <style>main{margin:44px}html{background:#252525}</style>
    <main><button id="add" aria-pressed="false">Add</button><button id="save">Save</button><a href="next.html">继续</a></main>
    <script>
      const paint = color => {document.documentElement.style.background = color;};
      const colors = ['#2050b0','#602010','#b06020','#208050','#8820a0'];
      let hits = 0;
      document.getElementById('add').onclick = event => {
        event.target.setAttribute('aria-pressed',String(++hits % 2 === 1));
        paint(colors[hits-1]);
      };
      document.getElementById('save').onpointerdown = () => paint('#303060');
      document.getElementById('save').onclick = () => paint('#209090');
    </script>`);
  await fs.writeFile(path.join(demo,'next.html'),'<title>到达页</title><h1>到达页</h1>');
  const profile=path.join(root,'profile');
  const app=await launchHidden(profile);
  try {
    await app.evaluate(({dialog},demo)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[demo]});
      dialog.showMessageBoxSync=()=>1;
    },demo);
    const page=await app.firstWindow();
    await page.locator('button[data-import=directory]').filter({visible:true}).first().click();
    await page.locator('#preview-host').waitFor();
    const guest=app.context().pages().find(p=>p.url().startsWith('demofile:'));
    assert.ok(guest);
    const targets=await guest.locator('main').evaluate(main=>Array.from(main.children,el=>{
      const r=el.getBoundingClientRect(); return [r.left+r.width/2,r.top+r.height/2];
    }));
    await page.locator('#record').click();
    await page.locator('body[data-phase=recording]').waitFor();
    await guest.mouse.click(...targets[0]);
    await wait(100);
    await guest.mouse.click(...targets[1]);
    await wait(430);
    for (let i=0;i<4;i++) {
      if (i) await wait(160);
      await guest.mouse.click(...targets[0]);
    }
    await wait(430);
    await guest.mouse.click(...targets[2]);
    await guest.waitForURL('**/next.html');
    await page.locator('#record').click();
    await page.locator('#stopped-session-banner').filter({hasText:'已保存'}).waitFor();
    const session=await page.evaluate(()=>window.studio.getState());
    assert.deepEqual(session.events.slice(0,4).map(event=>event.target),['Add','Save','Add','继续']);
    assert.equal(session.events[2].repeatCount,4);
    assert.ok(session.events[2].burstMs >= 450);
    assert.equal(session.events[2].result,'连续点击 4 次 · 已选中');
    assert.equal(session.events[2].burstGapsMs,undefined);
    const trace = JSON.parse(await fs.readFile(path.join(profile,'访谈会话',session.archiveId,'desktop-trace.json'),'utf8'));
    const gaps = trace.steps.find(step=>step.index===2).burstGapsMs;
    assert.equal(gaps.length,3);
    assert.equal(gaps.reduce((a,b)=>a+b,0),session.events[2].burstMs);
    assert.deepEqual(session.frames.slice(0,3),[0,1,2]);
    assert.ok(!session.frames.includes(3));
    assert.equal(session.frameDiagnostics[3].capture.status,'navigating');
    const colors = await frameColors(app,profile,session.archiveId,[0,1,2]);
    ['2050b0','209090','8820a0'].forEach((hex,i)=>assertColor(colors[i],hex,i));
    assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().some(window=>window.isVisible())),false);

    await page.locator('#view-session').click();
    await page.locator('#show-gallery').click();
    await page.locator('#gallery-filters').getByRole('button',{name:'连续点击 1'}).click();
    const cards = page.locator('#gallery-list .gallery-card');
    assert.equal(await cards.count(),1);
    assert.equal(await cards.locator('.click-burst-badge').textContent(),'连点 ×4');
    assert.match(await cards.locator('.click-burst-badge').getAttribute('title'),/秒内连续点击同一控件 4 次/);
    assert.notEqual(await cards.getAttribute('data-frame-state'),'missing');
    await cards.click();
    assert.equal(await page.locator('#player-burst-badge').textContent(),'连点 ×4');
    await page.locator('#action-stats button[data-tone=burst]').click();
    assert.equal(await page.locator('button[data-gap-filter=bursts]').getAttribute('aria-pressed'),'true');
    assert.deepEqual(await page.locator('#report-rows tr').evaluateAll(rows=>rows.map(row=>row.dataset.step)),['2']);
    assert.equal(await page.locator('#report-rows .click-burst-badge').textContent(),'连点 ×4');
    const reopened=await page.evaluate(id=>window.studio.openSession(id),session.archiveId);
    assert.deepEqual(reopened.frameDiagnostics,session.frameDiagnostics);
  } finally {
    await app.evaluate(({app})=>{setImmediate(()=>app.exit(0));}).catch(()=>{});
    await app.close().catch(()=>{});
  }
});
