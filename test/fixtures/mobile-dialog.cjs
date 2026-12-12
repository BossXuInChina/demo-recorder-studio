'use strict';
const {app,BrowserWindow,ipcMain} = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const {html} = require('./mobile.cjs');
const {createLanBridge} = require('../../src/lan-bridge.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(path.basename(profile).startsWith('studio-dialog-test-'));
app.setPath('userData',profile);
app.whenReady().then(() => app.setActivationPolicy('prohibited'));

let host, guest, blocked = false, holdHide;
const premature = [], materialChanges = [];
class TestWindow extends BrowserWindow {
  constructor(options) {
    assert.equal(options.vibrancy,'popover');
    assert.equal(options.visualEffectState,'active');
    super({...options,focusable:false,webPreferences:{...options.webPreferences,backgroundThrottling:false}});
    host = this;
    const parent = this.contentView;
    const attach = parent.addChildView.bind(parent);
    parent.addChildView = view => {
      assert.equal(view.getVisible(),false);
      assert.deepEqual(view.getBounds(),{x:0,y:0,width:0,height:0});
      guest = view;
      const setVisible = view.setVisible.bind(view);
      view.setVisible = visible => {
        if (blocked && visible) premature.push('show');
        setVisible(visible);
      };
      attach(view);
    };
  }
  show() {}
  setVibrancy(material) { materialChanges.push(material); super.setVibrancy(material); }
}
const register = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, action) => register(channel, channel === 'studio:bounds' ? async (event,bounds) => {
  if (blocked && bounds) premature.push('bounds');
  if (holdHide && !bounds) await holdHide;
  return action(event,bounds);
} : action);
const electron = Object.create(require('electron'));
Object.defineProperty(electron,'BrowserWindow',{value:TestWindow});
const load = Module._load;
Module._load = function(request,...args) {
  if (request === 'electron') return electron;
  if (request === './lan-bridge.cjs') return {createLanBridge:options => createLanBridge({...options,
    bind:'127.0.0.1',getInterfaces:() => [{name:'Loopback',address:'127.0.0.1'}]})};
  return load.call(this,request,...args);
};
require('../../src/main.cjs');
const js = source => host.webContents.executeJavaScript(source);
async function until(label, read) {
  const end = Date.now()+9000;
  do {
    if (await read()) return;
    await delay(30);
  } while (Date.now()<end);
  throw Error('Timeout: '+label);
}
async function run() {
  await until('saved appearance',() => host && js("document.documentElement.dataset.theme === 'glass'"));
  await js("document.getElementById('open-mobile').click()");
  await until('open dialog',()=>js("document.getElementById('mobile-companion-dialog').open"));
  blocked = true;
  await js("document.getElementById('mobile-power').click()");
  await until('pairing',()=>js("window.studio.mobileStatus().then(s=>!!s.pairUrl)"));
  const {pairUrl} = await js('window.studio.mobileStatus()');
  const origin = new URL(pairUrl).origin;
  const paired = await fetch(pairUrl,{redirect:'manual',headers:{'User-Agent':'iPhone'}});
  assert.equal(paired.status,303);
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  const headers = {Cookie:cookie};
  const bootstrap = await (await fetch(origin+'/api/bootstrap',{headers})).json();
  const stream = new AbortController();
  try {
    const events = await fetch(origin+'/api/events?key='+bootstrap.eventsKey,{headers,signal:stream.signal});
    assert.equal(events.status,200);
    await until('connected',()=>js("document.getElementById('mobile-count').textContent === '1 台在线'"));
    const imported = await fetch(origin+'/api/demos/upload?name=sample.html',{method:'POST',
      headers:{...headers,Origin:origin,'X-Studio-Request':'companion','Content-Type':'application/octet-stream'},body:Buffer.from(html)});
    assert.equal(imported.status,200,await imported.text());
    await until('ready',()=>guest && js("document.body.dataset.phase==='ready' && !!document.querySelector('.mobile-device option')"));
    assert.equal(guest.getVisible(),false);

    await js(`window.qaMutations=0;
      const dialog=document.getElementById('mobile-companion-dialog');
      new MutationObserver(changes=>qaMutations+=changes.length).observe(dialog,{subtree:true,attributes:true,childList:true,characterData:true});
      window.qaTicks=0;window.studio.onMobileChanged(()=>qaTicks++);true;`);
    for (let tick=0; tick<4; tick++) {
      await js("window.studio.mobileConfigure({allowSampleInputs:false})");
      await until('status tick',()=>js('qaTicks >= '+(tick+1)));
    }
    await delay(150);
    assert.equal(await js('qaMutations'),0);
    assert.equal(guest.getVisible(),false);
    assert.deepEqual(premature,[]);

    blocked = false;
    await js("document.getElementById('mobile-close').click()");
    await until('visible preview',()=>guest.getVisible());
    const bounds = await js(`(()=>{const {x,y,width,height}=document.getElementById('preview-host').getBoundingClientRect();
      return {x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height)}})()`);
    assert.deepEqual(guest.getBounds(),bounds);
    assert.equal(await guest.webContents.executeJavaScript('document.title'),'移动交互样例');

    for (const [theme,intensity] of [['glass','soft'],['frosted','soft'],['glass','clear']]) {
      await js("document.getElementById('open-appearance').click()");
      await until('appearance dialog',()=>js("document.getElementById('appearance-dialog').open"));
      for (const [name,value] of Object.entries({theme,intensity})) {
        await js("document.querySelector('#appearance-dialog input[name="+name+"][value="+value+"]').click()");
      }
      await until('saved theme',()=>js("window.studio.getAppearance().then(a=>a.theme==='"+theme+"' && a.intensity==='"+intensity+"')"));
      await js("document.getElementById('appearance-close').click()");
      await until('preview before opening mobile',()=>guest.getVisible());
      let release;
      holdHide = new Promise(resolve => { release = resolve; });
      await js("document.getElementById('open-mobile').click();window.dispatchEvent(new Event('resize'))");
      await delay(100);
      assert.equal(await js("document.getElementById('mobile-companion-dialog').open"),false);
      blocked = true;
      release(); holdHide = null;
      await until('acknowledged hide',()=>js("document.getElementById('mobile-companion-dialog').open"));
      assert.equal(guest.getVisible(),false);
      const material = await js(`(()=>{const panel=document.getElementById('mobile-companion-dialog');
        return [getComputedStyle(panel).backgroundColor,getComputedStyle(panel).backdropFilter,
          getComputedStyle(panel,'::backdrop').backdropFilter]})()`);
      assert.deepEqual(material,['rgb(250, 249, 245)','none','none']);
      blocked = false;
      await js("document.getElementById('mobile-close').click()");
      await until('restored preview',()=>guest.getVisible());
    }
    assert.deepEqual(materialChanges,['under-window','popover']);
    assert.deepEqual(premature,[]);
  } finally {
    stream.abort();
    await js('window.studio.mobileStop()');
  }
}
run().then(()=>app.exit(0),error=>{console.error(error);app.exit(1)});
