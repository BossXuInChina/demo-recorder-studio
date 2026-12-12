const { app, BrowserWindow, WebContentsView, dialog, ipcMain, protocol, session, Menu, clipboard, shell } = require('electron');
const { existsSync, readFileSync, writeFileSync, renameSync, rmSync } = require('node:fs');
const { writeFile } = require('node:fs/promises');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');
const { createWorkspaces, demoIdSet, reorderDemoRefs } = require('./workspaces.cjs');
const { normalizeReport, toMarkdown, eventsWithHints, copyClickBurst } = require('./report.cjs');
const {sampleStart} = require('./mobile-trace.cjs');
const { createArchive } = require('./archive.cjs');
const { createRecordingUpdate } = require('./recording-update.cjs');
const { createFrameCapture } = require('./frame-capture.cjs');
const {collectDesktopStep} = require('./desktop-trace.cjs');
const { rebuildSessions } = require('./rebuild-sessions.cjs');
const {exportLongshots,planLongshotLayout,writePanoramicPages,decodePanoramicPages,
  panoramicFileName,panoramicCompletion} = require('./longshots.cjs');
const {validateExportWidth} = require('../ui/panoramic-sheet.js');

const APP_NAME = '原型行为分析';
const LEGACY_APP_NAME = 'Demo 录制台';

protocol.registerSchemesAsPrivileged([{ scheme: 'demofile', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
} }]);
const mime = require('./demo-mime.cjs');
const {createLanBridge} = require('./lan-bridge.cjs');
let mobile;
let win, guest, currentPackage, guestSession, previewBounds, flushing;
let archivedPreview;
let busy = false, quitting = false, unsaved = false;
let lastDemoDirectory, archive, capture, finishing, stopping, libraryTask = 0, quitAfterLibrary = false;
let fullscreenChange = null, workspaces, departure;
let rooms = [], roomId = null, defaultRoomId = null, quickDemos = [], usedDemos = [];
let captureDiagnostics = new Map(), desktopSteps = [], journal;
function sessionCapture(id,wc) {
  const diagnostics = captureDiagnostics, writer = journal;
  return createFrameCapture(id,archive,wc,{onDiagnostic:(index,status) => {
    diagnostics.set(index,{index,capture:{status}});
    writer?.capture(index,status);
  }});
}
const refs = () => roomId ? rooms.find(room => room.id === roomId)?.demos || [] : quickDemos;
const refEntry = demo => ({...demo, title:demo.alias});
const activeDemoAlias = () => !['empty','review'].includes(state.phase) ?
  refs().find(demo => demo.id === state.entryId)?.alias : undefined;
function refreshSuggestion() {
  state.suggestedTitle = workspaces.suggestedTitle(roomId,activeDemoAlias());
}
async function refreshRooms() {
  rooms = await workspaces.listRooms();
  defaultRoomId = workspaces.getDefaultRoom();
  Object.assign(state,{rooms,roomId,defaultRoomId,quickDemos,entries:refs().map(refEntry)});
  refreshSuggestion();
  mobile?.roomUpdated();
}
function requireIdleRoom() {
  if (state.phase === 'recording') throw new Error('请先结束当前访谈，再调整作战室。录制期间可以切换室内的 Demo。');
}
function workspacePath() { return path.join(app.getPath('userData'),'作战室'); }
const fresh = () => ({ phase:'empty', title:'', sessionTitle:'', rooms:[], roomId:null, defaultRoomId, quickDemos, suggestedTitle:'访谈-001', entryId:'', entries:[], events:[], startedAt:null, endedAt:null, error:'', previewReady:false, demoFullscreen:false, windowFullscreen:false });
let state = fresh();
const recordingUpdate = createRecordingUpdate();
const publish = () => { if (win && !win.isDestroyed()) win.webContents.send('studio:state',recordingUpdate(state)); };
const failed = message => { state.error = message; publish(); };
function trustedHost(event) {
  return win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
}
let appearance = {theme:'paper', intensity:'soft'};
function appearanceFile() { return path.join(app.getPath('userData'),'appearance.json'); }
function checkedAppearance(value) {
  if (!['paper','frosted','glass'].includes(value?.theme) || !['soft','clear'].includes(value?.intensity)) {
    throw new Error('窗口材质或折射强度无效。');
  }
  return {theme:value.theme, intensity:value.intensity};
}
function windowMaterial(value) {
  return process.platform === 'darwin' ? {paper:null, frosted:'under-window', glass:'popover'}[value.theme] : null;
}
function applyWindowAppearance(value) {
  const material = windowMaterial(value);
  const previous = windowMaterial(appearance);
  if (material === previous) return;
  win.setVibrancy(material);
  if (!material || !previous) win.setBackgroundColor(material ? '#00000000' : '#f6f5f0');
}
function setAppearance(value) {
  const next = checkedAppearance(value);
  const file = appearanceFile();
  const temp = file + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(next), {flag:'wx', mode:0o600});
    renameSync(temp, file);
  } finally { rmSync(temp, {force:true}); }
  applyWindowAppearance(next);
  appearance = next;
  return next;
}
function closeGuest() {
  departure = null;
  leaveDemoFullscreen();
  const old = guest;
  guest = null;
  if (old && !old.webContents.isDestroyed()) {
    win?.contentView.removeChildView(old);
    old.webContents.close();
  }
  if (guestSession) {
    guestSession.protocol.unhandle('demofile');
    guestSession.clearStorageData().catch(() => {});
    guestSession = null;
  }
}
const guestViewportSizes = new WeakMap();
function applyBounds() {
  if (!guest || !win) return;
  const [w,h] = win.getContentSize();
  const full = state.demoFullscreen;
  const preview = previewBounds;
  if (!preview || state.phase === 'review' || state.phase === 'empty') return guest.setVisible(false);
  const x = full ? 0 : Math.min(w,Math.max(0,Math.round(preview.x)));
  const y = full ? 0 : Math.min(h,Math.max(0,Math.round(preview.y)));
  const width = full ? w : Math.max(0,Math.min(w-x,Math.round(preview.width)));
  const height = full ? h : Math.max(0,Math.min(h-y,Math.round(preview.height)));
  if (!width || !height) return guest.setVisible(false);
  guest.setBounds({x,y,width,height});
  const previous = guestViewportSizes.get(guest);
  if (previous?.width !== width || previous?.height !== height) {
    // An inactive macOS window can update native bounds before Chromium receives a resize.
    // Align its CSS layout and screenshot surface while retaining the display's actual pixel ratio.
    const size = {width,height};
    guest.webContents.enableDeviceEmulation({
      screenPosition:'desktop', screenSize:size, viewPosition:{x:0,y:0},
      viewSize:size, deviceScaleFactor:0, scale:1,
    });
    guestViewportSizes.set(guest,size);
  }
  guest.setVisible(true);
}
function enterDemoFullscreen() {
  if (!guest || !state.previewReady || state.demoFullscreen) return;
  const mac = process.platform === 'darwin';
  state.demoFullscreen = true;
  // Preserve an OS fullscreen session the user had already entered.
  if (!win.isFullScreen() && !(mac && win.isSimpleFullScreen())) {
    fullscreenChange = mac ? 'simple' : 'native';
    if (mac) win.setSimpleFullScreen(true);
    else win.setFullScreen(true);
  }
  applyBounds();
  guest.webContents.focus();
}
function leaveDemoFullscreen(restoreWindow = true) {
  if (!state.demoFullscreen) return;
  state.demoFullscreen = false;
  const change = fullscreenChange;
  fullscreenChange = null;
  if (restoreWindow && change === 'simple') win.setSimpleFullScreen(false);
  if (restoreWindow && change === 'native') win.setFullScreen(false);
  applyBounds();
  win.webContents.focus();
  publish();
}
function handleFullscreenEscape(event,input) {
  if (state.demoFullscreen && input.type === 'keyDown' && input.key === 'Escape') {
    event.preventDefault();
    leaveDemoFullscreen();
  }
}
function createDemoSession(pack) {
  const origin = randomUUID();
  const ses = session.fromPartition('demo-' + origin);
  const allowed = raw => {
    try { const u = new URL(raw); return u.protocol === 'demofile:' && u.hostname === origin; } catch { return false; }
  };
  ses.setPermissionRequestHandler((_wc,_name,cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', event => event.preventDefault());
  ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !allowed(details.url) && !/^(data|blob|about):/.test(details.url) }));
  ses.protocol.handle('demofile', async request => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null,{status:405});
    try {
      if (!allowed(request.url)) return new Response(null,{status:403});
      const relative = decodeURIComponent(new URL(request.url).pathname.slice(1));
      const data = await pack.read(relative);
      const type = mime[path.extname(relative).slice(1).toLowerCase()] || 'application/octet-stream';
      return new Response(request.method === 'HEAD' ? null : data,{headers:{
        'Content-Type':type, 'X-Content-Type-Options':'nosniff',
        'Content-Security-Policy': "object-src 'none'; frame-src 'self' data: blob:; form-action 'self'; connect-src 'self' data: blob:",
      }});
    } catch { return new Response('Resource unavailable',{status:404}); }
  });
  return {ses, origin, allowed};
}
function guestPreferences(ses) {
  return {session:ses, sandbox:true,
    contextIsolation:true, nodeIntegration:false, webSecurity:true, webviewTag:false,
    navigateOnDragDrop:false, backgroundThrottling:false, spellcheck:false,
  };
}
function prepareGuest(wc, allowed) {
  wc.setWindowOpenHandler(() => ({ action:'deny' }));
  wc.on('will-navigate',event => { if (!allowed(event.url)) event.preventDefault(); });
  wc.on('will-attach-webview', event => event.preventDefault());
}
function entryUrl(origin, entry) {
  return 'demofile://' + origin + '/' + entry.path.split('/').map(encodeURIComponent).join('/');
}
async function createReplayView(pack, entry, initial, route = '') {
  const {width,height} = initial;
  const {ses,origin,allowed} = createDemoSession(pack);
  const hidden = new BrowserWindow({
    width,height,useContentSize:true,enableLargerThanScreen:true,show:false,focusable:false,skipTaskbar:true,
    webPreferences:{...guestPreferences(ses),offscreen:true,disableDialogs:true},
  });
  const wc = hidden.webContents;
  wc.setFrameRate(15);
  wc.setAudioMuted(true);
  prepareGuest(wc,allowed);
  async function dispose() {
    if (!hidden.isDestroyed()) hidden.destroy();
    ses.protocol.unhandle('demofile');
    await ses.clearStorageData();
  }
  async function applySize(size) {
    const {width,height} = size;
    const surface = {width,height};
    hidden.setContentSize(width,height);
    wc.enableDeviceEmulation({screenPosition:size.mobile ? 'mobile' : 'desktop',screenSize:surface,viewPosition:{x:0,y:0},
      viewSize:surface,deviceScaleFactor:size.mobile ? size.dpr : 0,scale:1});
    if (size.mobile) {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride',{width,height,mobile:true,deviceScaleFactor:size.dpr,
        screenWidth:width,screenHeight:height,screenOrientation:width > height ? {type:'landscapePrimary',angle:90} : {type:'portraitPrimary',angle:0}});
      await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
      await wc.debugger.sendCommand('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
      const [top,right,bottom,left] = size.safeArea;
      if (top || right || bottom || left) await wc.debugger.sendCommand('Emulation.setSafeAreaInsetsOverride',{insets:{top,right,bottom,left}});
    }
  }
  const timeout = setTimeout(() => wc.isDestroyed() || wc.stop(),15000);
  try {
    if (initial.mobile) {
      // The DevTools target needs a committed document before it can acknowledge
      // a metrics change. Apply the profile before the Demo executes its scripts.
      await wc.loadURL('about:blank');
      await applySize(initial);
    }
    await wc.loadURL(entryUrl(origin,entry)+route);
  } catch (err) { await dispose(); throw err; }
  finally { clearTimeout(timeout); }
  async function resize(size) {
    await applySize(size);
    await wc.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',false);
  }
  async function capturePng() {
    const shot = await wc.debugger.sendCommand('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false});
    return Buffer.from(shot.data,'base64');
  }
  return {wc,dispose,resize,capturePng};
}
async function openEntry(pack, entry, beforeSwap) {
  const {ses,origin,allowed} = createDemoSession(pack);
  ses.registerPreloadScript({type:'frame',filePath:path.join(__dirname,'../shared/recorder-core.js')});
  ses.registerPreloadScript({type:'frame',filePath:path.join(__dirname,'../shared/desktop-recorder.js')});
  const view = new WebContentsView({webPreferences:{...guestPreferences(ses),preload:path.join(__dirname,'guest-preload.cjs')}});
  const wc = view.webContents;
  prepareGuest(wc,allowed);
  wc.on('before-input-event',handleFullscreenEscape);
  wc.on('render-process-gone', (_event, details) => {
    if (guest !== view) return;
    leaveDemoFullscreen();
    if (state.phase === 'recording') {
      void finishRecording();
    }
    state.previewReady = false; view.setVisible(false);
    failed('预览已退出（' + details.reason + '），可以导出已有记录并重新导入场景。');
  });
  wc.on('dom-ready', () => { if (guest === view) wc.send('capture:set', state.phase === 'recording', true); });
  const timeout = setTimeout(() => wc.isDestroyed() || wc.stop(),15000);
  try {
    try { await wc.loadURL(entryUrl(origin,entry)); }
    finally { clearTimeout(timeout); }
    await beforeSwap?.();
  }
  catch (error) { wc.close(); ses.protocol.unhandle('demofile'); await ses.clearStorageData(); throw new Error('无法打开场景入口：' + error.message); }
  closeGuest();
  guestSession = ses; guest = view;
  view.setVisible(false);
  view.setBounds({x:0,y:0,width:0,height:0});
  view.setBackgroundColor('#ffffff');
  win.contentView.addChildView(view);
}
async function discard() {
  if (state.phase === 'recording') throw new Error('请先停止本次录制。');
  if (!unsaved) return true;
  const answer = await dialog.showMessageBox(win,{type:'question',message:'当前录制尚未导出，要继续吗？',
    buttons:['保留当前录制','继续'],defaultId:0,cancelId:0});
  return answer.response === 1;
}
async function showDemo(ref, force = false) {
  if (!force && ref.id === state.entryId && state.previewReady) return;
  const pack = await workspaces.openPack(ref.versionId);
  const entry = pack.entries.find(item => item.id === ref.entryId);
  const recording = state.phase === 'recording';
  const previous = refs().find(item => item.id === state.entryId);
  const oldCapture = capture, oldPackage = currentPackage;
  const nextUsed = usedDemos.some(item => item.id === ref.id) ? usedDemos : [...usedDemos,ref];
  try {
    if (!entry) throw new Error('此版本中没有找到保存的 Demo 入口。');
    if (recording && (!oldCapture || state.events.length >= 29999)) throw new Error('请先结束当前访谈再切换 Demo。');
    await openEntry(pack,entry,recording ? async () => {
      if (state.phase !== 'recording' || capture !== oldCapture) throw new Error('访谈已结束，请重新选择 Demo。');
      await workspaces.bindSession(oldCapture.id,roomId,nextUsed);
      await flushGuest();
      await oldCapture.drain();
      await archive.refreshDemoNote(oldCapture.id).catch(() => {});
    } : null);
  } catch (error) { await pack.dispose(); throw error; }
  currentPackage = pack;
  if (!recording) {
    state = {...fresh(),rooms,roomId,suggestedTitle:state.suggestedTitle,phase:'ready',entries:refs().map(refEntry),windowFullscreen:!!win?.isFullScreen()};
    unsaved = false;
  }
  Object.assign(state,{entryId:ref.id,title:ref.alias,previewReady:true});
  const previousSuggestion = state.suggestedTitle;
  refreshSuggestion();
  if (!roomId && previousSuggestion !== state.suggestedTitle) mobile?.roomUpdated();
  applyBounds();
  if (recording) {
    usedDemos = nextUsed;
    capture = sessionCapture(oldCapture.id,guest.webContents);
    const {width,height} = guest.getBounds();
    const boundary = {type:'switch',at:Date.now(),via:'manual',fromDemoKey:previous?.id,fromDemoName:previous?.alias,
      demoKey:ref.id,demoName:ref.alias,view:'演示页面',target:ref.alias,result:'切换 Demo',viewportW:width,viewportH:height};
    const index = state.events.push(boundary)-1;
    journal.append(index,boundary);
    guest.webContents.send('capture:set',true);
    capture.take(index);
  }
  await oldPackage?.dispose();
}
async function loadInput(files) {
  const inputs = Array.isArray(files) ? files : [files];
  requireIdleRoom();
  if (!inputs.length || !(await discard())) return;
  const added = roomId ? await workspaces.addDemos(roomId,inputs) : await workspaces.importDemos(inputs);
  if (!added.length) return;
  if (!roomId) quickDemos = [...new Map([...quickDemos,...added].map(demo => [demo.id,demo])).values()];
  lastDemoDirectory = path.dirname(inputs[0]);
  await refreshRooms();
  await showDemo(added[0]);
  scheduleRebuilds();
}
async function openFirstRoomDemo() {
  let error;
  for (const ref of refs()) {
    if (ref.available === false) continue;
    try {
      await showDemo(ref,true);
      return;
    } catch (reason) { error ??= reason; }
  }
  closeGuest();
  const oldPackage = currentPackage;
  currentPackage = null;
  usedDemos = [];
  unsaved = false;
  state = {...fresh(),windowFullscreen:!!win?.isFullScreen(),error:error?.message || ''};
  await oldPackage?.dispose();
}
async function switchRoom(id) {
  requireIdleRoom();
  if (!(await discard())) return;
  if (id !== null && !rooms.some(room => room.id === id)) throw new Error('找不到作战室，请刷新后重试。');
  roomId = id;
  await openFirstRoomDemo();
  await refreshRooms();
  return state;
}
async function reconcileRoomMutation(previewChanged = false) {
  await refreshRooms();
  if (previewChanged) {
    await openFirstRoomDemo();
    await refreshRooms();
  }
  return state;
}
async function dissolveRooms(ids) {
  requireIdleRoom();
  const active = roomId !== null && Array.isArray(ids) && ids.includes(roomId);
  if (active && !(await discard())) return;
  workspaces.deleteRooms(ids);
  if (active) roomId = null;
  return reconcileRoomMutation(active);
}
async function removeRoomDemos(demoIds,target = roomId,single = false) {
  requireIdleRoom();
  const ids = demoIdSet(demoIds);
  const activeRemoved = target === roomId && ids.has(state.entryId);
  if (activeRemoved && !(await discard())) return;
  if (target !== null) {
    if (single) workspaces.removeDemo(target,demoIds[0]);
    else workspaces.removeDemos(target,demoIds);
  } else {
    const next = quickDemos.filter(demo => !ids.has(demo.id));
    if (single && next.length === quickDemos.length) throw new Error('当前列表中没有这个 Demo。');
    quickDemos = next;
  }
  return reconcileRoomMutation(activeRemoved);
}
function recordEvent(event, record, stableFrame = true, beforeNextAction = false, reason, trace, frameId) {
  if (state.phase !== 'recording' || event.sender !== guest?.webContents || !record ||
      !['activate','input','scroll','drag','zoom','navigate','keydown'].includes(record.type)) return;
  if (state.events.length >= 30000) {
    guest.webContents.send('capture:set',false);
    void finishRecording();
    failed('已达到单次录制的 30,000 个动作，请导出后开始新一轮。'); return;
  }
  const out = {at:Number.isFinite(record.at) ? record.at : Date.now(),type:record.type};
  for (const key of ['via','target','view','result']) out[key] = typeof record[key] === 'string' ? record[key].slice(0,300) : '';
  for (const key of ['x','y','viewportW','viewportH','endX','endY','deltaX','deltaY','zoomFrom','zoomTo']) if (Number.isFinite(record[key])) out[key] = record[key];
  for (const key of ['pageId','pageSource','nextView','nextPageId','nextPageSource']) {
    if (typeof record[key] === 'string' && record[key]) out[key] = record[key].slice(0,128);
  }
  copyClickBurst(out,record);
  out.demoKey = state.entryId;
  out.demoName = state.title;
  const index = state.events.push(out) - 1;
  const versionId = usedDemos.find(ref => ref.id === out.demoKey)?.versionId;
  const evidence = collectDesktopStep(index,out,versionId,trace);
  journal.append(index,out,evidence);
  if (stableFrame) capture?.take(index,beforeNextAction === true,frameId);
  else capture?.mark(index,reason === 'navigating' ? 'navigating' : 'interrupted');
  if (evidence) desktopSteps.push(evidence);
  unsaved = true; publish();
}
ipcMain.on('capture:event', recordEvent);
ipcMain.on('capture:prepare',(event,id) => {
  if (state.phase === 'recording' && event.sender === guest?.webContents && Number.isSafeInteger(id)) capture?.prepare(id);
});
ipcMain.on('capture:departed',(event,page) => {
  if (state.phase === 'recording' && event.sender === guest?.webContents) {
    capture?.invalidate('navigating');
    departure = {page,wc:event.sender};
  }
});
ipcMain.on('capture:arrived',(event,page) => {
  if (state.phase !== 'recording' || event.sender !== guest?.webContents || !page) return;
  const previous = departure;
  departure = null;
  if (previous?.wc === event.sender && previous.page && (page.pageId !== previous.page.pageId || page.view !== previous.page.view)) {
    recordEvent(event,{...previous.page,at:Date.now(),type:'navigate',target:'页面',via:'unknown',
      nextView:page.view,nextPageId:page.pageId,nextPageSource:page.pageSource,result:'进入'+page.view});
  } else {
    const latest = state.events.at(-1);
    if (latest?.type === 'switch' && latest.demoKey === state.entryId) {
      latest.view = page.view; latest.pageId = page.pageId; latest.pageSource = page.pageSource;
      if (page.viewportW > 0 && page.viewportH > 0) Object.assign(latest,{viewportW:page.viewportW,viewportH:page.viewportH});
      journal.append(state.events.length-1,latest);
      publish();
    }
  }
});
ipcMain.on('capture:activity',event => {
  if (state.phase === 'recording' && event.sender === guest?.webContents) capture?.invalidate();
});
ipcMain.on('capture:flushed',(e,token) => { if (e.sender === guest?.webContents && flushing?.token === token) flushing.done(); });
async function finishRecording() {
  if (finishing) return finishing;
  if (state.phase !== 'recording') return;
  const savedState = state, job = capture, diagnostics = captureDiagnostics, trace = desktopSteps, writer = journal;
  journal = null;
  capture = null;
  departure = null;
  savedState.phase = 'stopped';
  savedState.endedAt = new Date().toISOString();
  const recorded = report();
  finishing = (async () => {
    try {
      try { await job.drain(); } finally { await writer.close(); }
      await archive.finish(job.id,recorded,{frameDiagnostics:[...diagnostics.values()],desktopSteps:trace});
      const {frames,demos,provenance,frameDiagnostics} = await archive.open(job.id);
      Object.assign(savedState,{demos,provenance,frameDiagnostics,demoId:recorded.demoId,events:recorded.events});
      savedState.archiveId = job.id;
      savedState.frames = frames;
      unsaved = false;
      if (frames.length < savedState.events.length) {
        savedState.error = '已保存本次访谈。' + (savedState.events.length-frames.length) + ' 个步骤未取得画面，行为记录已保留。';
      }
    } catch (error) {
      savedState.error = '自动归档未完成，请导出本次记录。' + error.message;
    } finally { finishing = null; publish(); }
  })();
  return finishing;
}
function stop() {
  if (finishing) return finishing;
  if (!stopping) stopping = flushAndStop().finally(() => { stopping = null; });
  return stopping;
}
async function flushAndStop() {
  if (state.phase !== 'recording') return;
  await flushGuest();
  return finishRecording();
}
async function flushGuest() {
  const wc = guest?.webContents;
  if (wc && !wc.isDestroyed()) {
    await new Promise(resolve => {
      const token = randomUUID();
      const done = () => { clearTimeout(timer); flushing = null; resolve(); };
      const timer = setTimeout(done,1200);
      flushing = {token,done}; wc.send('capture:flush',token);
    });
    if (!wc.isDestroyed()) wc.send('capture:set',false);
  }
}
function report() {
  return normalizeReport({schemaVersion:4,demoId:usedDemos[0]?.alias || state.title,sessionTitle:state.sessionTitle,
    startedAt:state.startedAt,endedAt:state.endedAt,events:state.events});
}
async function beginRecording(inputName,suggestedAlias) {
  if (finishing) await finishing;
  if (!guest || !state.previewReady || !['ready','stopped'].includes(state.phase) || !(await discard())) return;
  const ref = refs().find(demo => demo.id === state.entryId);
  if (!ref) throw new Error('请先选择一个可录制的 Demo。');
  const startedAt = new Date().toISOString();
  const {id,title} = await workspaces.beginSession(roomId,inputName,async title => {
    const id = await archive.create({title,entryId:ref.entryId,startedAt});
    await workspaces.bindSession(id,roomId,[ref]);
    await archive.refreshDemoNote(id).catch(() => {});
    return id;
  },suggestedAlias ?? ref.alias);
  try {
    journal = await archive.startJournal(id,{startedAt,demoId:ref.alias},() => {
      if (state.phase === 'recording' && state.startedAt === startedAt) {
        state.draftWarning = '无法继续暂存访谈，请尽快停止录制并导出记录。';
        publish();
      }
    });
  } catch {
    await archive.remove(id).catch(() => {});
    throw Error('无法创建访谈草稿，请检查可用空间和目录权限后重试。');
  }
  captureDiagnostics = new Map(); desktopSteps = [];
  capture = sessionCapture(id,guest.webContents);
  usedDemos = [ref];
  Object.assign(state,{phase:'recording',events:[],startedAt,endedAt:null,sessionTitle:title,archiveId:null,frames:[],reconstructed:[],frameDiagnostics:[],replayIssues:[],draftWarning:'',recoveryNotice:''});
  unsaved = true; guest.webContents.send('capture:set',true);
  await refreshRooms();
}
const actions = {
  enterDemoFullscreen,
  async goHome() {
    requireIdleRoom();
    if (!(await discard())) return;
    closeGuest();
    await currentPackage?.dispose();
    currentPackage = null;
    roomId = null;
    quickDemos = [];
    usedDemos = [];
    unsaved = false;
    state = {...fresh(),rooms,windowFullscreen:!!win?.isFullScreen()};
    await refreshRooms();
    return state;
  },
  async choose(kind) {
    requireIdleRoom();
    const folder = kind === 'directory';
    const pick = await dialog.showOpenDialog(win,{title:folder?'选择 Demo 目录（可多选）':'导入 HTML 或 ZIP（可多选）',
      properties:[folder?'openDirectory':'openFile','multiSelections'],...(folder?{}:{filters:[{name:'离线 Demo',extensions:['html','htm','zip']}]})});
    if (!pick.canceled) await loadInput(pick.filePaths);
  },
  async import(files) {
    if (files.some(isSessionFile)) return importRecordingFiles(files);
    return loadInput(files);
  },
  async select(id) {
    const ref = refs().find(item => item.id === id);
    if (ref && (state.phase === 'recording' || await discard())) await showDemo(ref);
  },
  async createRoom(name,options) {
    requireIdleRoom();
    if (options?.activate === false) {
      const {id} = workspaces.createRoom(name);
      await refreshRooms();
      return {...state,createdRoomId:id};
    }
    if (!(await discard())) return;
    const room = await workspaces.createRoom(name,roomId ? [] : quickDemos);
    rooms = await workspaces.listRooms();
    await switchRoom(room.id);
  },
  selectRoom:switchRoom,
  async renameRoom(id,name) {
    requireIdleRoom();
    workspaces.renameRoom(id,name);
    return reconcileRoomMutation();
  },
  deleteRoom:id => dissolveRooms([id]),
  deleteRooms:dissolveRooms,
  async renameDemo(id,alias,target = roomId) {
    requireIdleRoom();
    if (target !== null) workspaces.renameDemo(target,id,alias);
    else {
      const name = typeof alias === 'string' && alias.trim().slice(0,100);
      if (!name || !quickDemos.some(demo => demo.id === id)) throw new Error('请输入有效的 Demo 名称。');
      quickDemos = quickDemos.map(demo => demo.id === id ? {...demo,alias:name} : demo);
    }
    await refreshRooms();
    if (target === roomId && state.entryId === id) state.title = refs().find(item => item.id === id)?.alias || state.title;
    return state;
  },
  removeDemo:(id,target) => removeRoomDemos([id],target,true),
  removeDemos:removeRoomDemos,
  async transferDemos(demoIds,source,target,mode) {
    requireIdleRoom();
    const ids = demoIdSet(demoIds);
    const activeRemoved = mode === 'move' && source === roomId && ids.has(state.entryId);
    if (activeRemoved && !(await discard())) return;
    const nextQuick = workspaces.transferDemos(source,target,demoIds,mode,quickDemos);
    if (nextQuick !== null) quickDemos = nextQuick;
    return reconcileRoomMutation(activeRemoved || (target === roomId && state.phase === 'empty'));
  },
  async reorderDemos(target,orderedIds) {
    requireIdleRoom();
    if (target === null) quickDemos = reorderDemoRefs(quickDemos,orderedIds);
    else workspaces.reorderDemos(target,orderedIds);
    return reconcileRoomMutation();
  },
  async setDefaultRoom(id) {
    requireIdleRoom();
    workspaces.setDefaultRoom(id);
    return reconcileRoomMutation();
  },
  start:name => beginRecording(name),
  async nextParticipant(name) {
    const alias = activeDemoAlias();
    if (state.phase === 'recording') await stop();
    if (unsaved) throw new Error('请先保存当前访谈。');
    const first = refs().find(d => d.available !== false);
    if (first) { await showDemo(first,true); await beginRecording(name,alias); }
  },
  stop,
  async export(format, archiveId) {
    if (!['json','md'].includes(format) || (!archiveId && !['stopped','review'].includes(state.phase))) return;
    const sourceId = archiveId || state.archiveId;
    const saved = sourceId ? await archive.open(sourceId) : null;
    const r = saved ? {...saved.report,sessionTitle:saved.report.sessionTitle || saved.title,events:eventsWithHints(saved)} : report();
    const media = saved ? {...saved,shareOmitFrom:sampleStart(saved.mobileTrace)} :
      {...state,frameDiagnostics:r.events.map((_,index) => captureDiagnostics.get(index) || {index,capture:{status:'unknown_legacy'},replay:{status:'not_run'}})};
    const name = (saved?.title || state.sessionTitle || state.title || 'Demo').replace(/[\\/:*?"<>|]/g,'-').slice(0,70);
    const file = await dialog.showSaveDialog(win,{defaultPath:name+'-行为记录.'+format,filters:[{name:'访谈报告',extensions:[format]}]});
    if (!file.canceled && file.filePath) {
      await writeFile(file.filePath,format === 'json'?JSON.stringify(normalizeReport(r),null,2)+'\n':toMarkdown(r,media),'utf8');
      if (!saved) unsaved = false;
      return true;
    }
    return false;
  },
  async openReport(options) {
    const pick = await dialog.showOpenDialog(win,{title:'打开录制报告',properties:['openFile'],filters:[{name:'访谈报告或手机录制包',extensions:['json','drsession']}]});
    if (pick.canceled) return;
    const preserveWorkspace = options?.preserveWorkspace === true;
    if (preserveWorkspace && state.phase === 'recording') throw new Error('请先停止本次录制。');
    if (!preserveWorkspace && !(await discard())) return;
    const file = pick.filePaths[0];
    const id = /\.drsession$/i.test(file) ? (await runLibraryTask(() => importArchive(file))).mobileIds?.[0] : await archive.importFile(file);
    if (!id) throw new Error('录制包没有可打开的场次。');
    lastDemoDirectory = path.dirname(file);
    const next = await archivedState(id);
    if (preserveWorkspace) return next;
    closeGuest(); await currentPackage?.dispose(); currentPackage = null; unsaved = false;
    state = next; await refreshRooms();
  },
};
for (const [name,action] of Object.entries(actions)) ipcMain.handle('studio:'+name, async (event,...args) => {
  if (!trustedHost(event) || busy || finishing) return;
  busy = true; state.error = '';
  try { return await action(...args); }
  catch (error) {
    if (name === 'export') {
      if (error.code === 'ENOSPC') throw Error('磁盘空间不足，请腾出空间或重试并选择其他目录。');
      if (error.code) throw Error('报告写入失败，请重试并选择可写入的目录。');
      throw error;
    }
    state.error = error.message;
  }
  finally { busy = false; publish(); }
});
const mobileActions = {
  mobileStatus:() => mobile.status(),
  mobileStart:() => mobile.start(),
  mobileStop:() => mobile.stop(),
  mobileConfigure:options => mobile.configure(options),
  mobileCommand:options => mobile.command(options),
  mobileRemoveDevice:code => mobile.removeDevice(code),
  mobileCopy:() => { const url=mobile.status().pairUrl; if (url) clipboard.writeText(url); }
};
for (const [name,action] of Object.entries(mobileActions)) ipcMain.handle('studio:'+name,(event,...args) => {
  if (!trustedHost(event)) throw Error('需要桌面控制台。');
  return action(...args);
});
function libraryPath() { return path.join(app.getPath('userData'),'访谈会话'); }
async function archivedState(id) {
  const saved = await archive.open(id);
  const {report,frames,title,origin,reconstructed,demos,roomId:group,provenance} = saved;
  const events = eventsWithHints(saved);
  return {...fresh(),rooms,roomId:group,phase:'review',shareOmitFrom:Number.isFinite(sampleStart(saved.mobileTrace)) ? sampleStart(saved.mobileTrace) : null,archiveId:id,frames,title,sessionTitle:title,origin,reconstructed,demos,provenance,frameDiagnostics:saved.frameDiagnostics,replayIssues:saved.replayIssues || [],
    entryId:report.demoId,startedAt:report.startedAt,endedAt:report.endedAt,events,recovered:saved.recovered,archiveWarning:saved.archiveWarning};
}
function selectedIds(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string')) throw new Error('请先选择访谈会话。');
  return [...new Set(ids)];
}
let libraryTail = Promise.resolve(), pumpScheduled = false;
function runLibraryTask(work) {
  libraryTask++;
  const result = libraryTail.then(work);
  libraryTail = result.catch(() => {});
  return result.finally(() => {
    libraryTask--;
    if (quitAfterLibrary && !libraryTask) setImmediate(() => { if (quitAfterLibrary && !win.isDestroyed()) win.close(); });
    else scheduleRebuilds();
  });
}
function libraryChanged(ids) {
  if (win && !win.isDestroyed()) win.webContents.send('studio:library-changed',ids);
}
function scheduleRebuilds() {
  if (pumpScheduled || libraryTask || !win || quitting || quitAfterLibrary) return;
  pumpScheduled = true;
  setImmediate(() => {
    pumpScheduled = false;
    if (libraryTask || quitting || quitAfterLibrary) return;
    const id = workspaces.pendingRebuild();
    if (!id) return;
    void runLibraryTask(async () => {
      try {
        const result = await rebuildSelection([id],true);
        workspaces.finishRebuild(id,result?.failed ? 'failed' : result?.waitingForDemo ? 'waiting' : 'done');
      } catch (error) {
        workspaces.finishRebuild(id,'failed');
        batchProgress({task:'rebuild',id,automatic:true,state:'failed',detail:error.message});
      }
      libraryChanged([id]);
    }).catch(error => failed(error.message));
  });
}
async function refreshActiveFrames(ids) {
  const current=state;
  const id=current.archiveId;
  if (!id || (ids && !ids.includes(id))) return;
  const saved=await archive.open(id);
  if (current!==state || current.archiveId!==id) return;
  current.frames=saved.frames;
  current.reconstructed=saved.reconstructed;
  current.shareOmitFrom=Number.isFinite(sampleStart(saved.mobileTrace)) ? sampleStart(saved.mobileTrace) : null;
  current.replayIssues=saved.replayIssues || [];
  current.frameDiagnostics=saved.frameDiagnostics;
  current.demos=saved.demos; current.provenance=saved.provenance;
  current.events=eventsWithHints(saved);
  publish();
}
async function pickFolder(title,defaultPath) {
  const choice = await dialog.showOpenDialog(win,{title,defaultPath:defaultPath || undefined,properties:['openDirectory','createDirectory']});
  return choice.canceled ? null : choice.filePaths[0];
}
async function previewArchivedDemo(versionId,entryId,alias) {
  requireIdleRoom();
  workspaces.demoSnapshotFolder(versionId);
  const pack = await workspaces.openPack(versionId);
  let preview;
  try {
    const entry = pack.entries.find(item => item.id === entryId);
    if (!entry) throw new Error('此版本中没有找到保存的 Demo 入口。');
    const {ses,origin,allowed} = createDemoSession(pack);
    try {
      preview = new BrowserWindow({parent:win,show:false,width:1100,height:800,minWidth:340,minHeight:340,
        title:'归档原型预览 · '+(typeof alias === 'string' && alias.slice(0,250) || entry.title),
        webPreferences:{...guestPreferences(ses),disableDialogs:true}});
    } catch (error) { ses.protocol.unhandle('demofile'); throw error; }
    preview.on('closed',() => {
      if (archivedPreview === preview) archivedPreview = null;
      ses.protocol.unhandle('demofile');
      void ses.clearStorageData().catch(() => {});
      void pack.dispose();
    });
    preview.on('page-title-updated',event => event.preventDefault());
    preview.setMenu(null);
    prepareGuest(preview.webContents,allowed);
    await preview.loadURL(entryUrl(origin,entry));
    requireIdleRoom();
    archivedPreview?.destroy();
    archivedPreview = preview;
    preview.show();
    return true;
  } catch (error) {
    if (preview && !preview.isDestroyed()) preview.destroy();
    else if (!preview) await pack.dispose();
    throw error;
  }
}
async function pickPanoramicFile(title) {
  const pick = await dialog.showSaveDialog(win,{title:'导出全景长图',defaultPath:panoramicFileName(title),
    filters:[{name:'全景复盘图',extensions:['png']}]});
  return pick.canceled ? null : pick.filePath;
}
function batchProgress(detail) {
  if (win && !win.isDestroyed()) win.webContents.send('studio:batch-progress',detail);
}
async function rebuildSelection(selection,automatic = false) {
  const result=await rebuildSessions({
    archive,ids:selection,workspaces,createView:createReplayView,automatic,onProgress:detail => {
      batchProgress({...detail,automatic});
      if (!automatic && detail.state !== 'running') workspaces.finishRebuild(detail.id,detail.state === 'failed' ? 'failed' : 'done');
    },
    choosePackage:async () => {
      const pick=await dialog.showOpenDialog(win,{title:'选择录制时使用的 Demo HTML、ZIP 或文件夹',
        defaultPath:lastDemoDirectory,properties:['openFile','openDirectory'],filters:[{name:'Demo',extensions:['zip','html','htm']}]});
      if (pick.canceled) return null;
      const file=pick.filePaths[0];
      const demos=await workspaces.importDemos([file]);
      const pack=await workspaces.openPack(demos[0].versionId);
      pack.demoRefs = demos;
      lastDemoDirectory=path.dirname(file);
      return pack;
    },
  });
  await refreshActiveFrames(selection);
  return result;
}
const isSessionFile = file => typeof file === 'string' && /\.drsession$/i.test(file);
async function importArchive(source) {
  const result = await new Promise((resolve,reject) => {
    const worker = new Worker(path.join(__dirname,'archive-import-worker.cjs'),{workerData:{root:libraryPath(),source,workspacePath:workspacePath()}});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',code => { if (code) reject(new Error('归档导入中断，请重试。')); });
  });
  await refreshActiveFrames(); await refreshRooms(); publish();
  libraryChanged(result.mobileIds || []);
  return result;
}
async function importRecordingFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > 100 || !files.every(isSessionFile))
    throw new Error('请单独选择要导入的 .drsession 文件。');
  return runLibraryTask(async () => {
    const total = {imported:0,skipped:0,addedFrames:0,failed:0,errors:[],mobileIds:[]};
    for (const file of new Set(files)) {
      try {
        const result = await importArchive(file);
        for (const key of ['imported','skipped','addedFrames','failed']) total[key] += result[key];
        total.mobileIds.push(...(result.mobileIds || []));
        total.errors.push(...(result.errors || []));
      } catch (error) { total.failed++; total.errors.push({reason:error.message}); }
    }
    return total;
  });
}
const libraryActions = {
  listSessions: () => archive.list(),
  openSession: archivedState,
  openSessionFolder: async id => {
    const dir = await archive.sessionDir(id);
    await archive.refreshDemoNote(id);
    if (await shell.openPath(dir)) throw new Error('系统无法打开该访谈的本地目录。');
  },
  previewArchivedDemo,
  async openDemoSnapshotFolder(versionId) {
    const dir = workspaces.demoSnapshotFolder(versionId);
    if (await shell.openPath(dir)) throw new Error('系统无法打开该原型的快照目录。');
  },
  exportDemoSnapshot: (versionId,alias) => runLibraryTask(async () => {
    workspaces.demoSnapshotFolder(versionId);
    const destination = await pickFolder('选择保存归档原型的位置');
    return destination ? workspaces.exportDemoSnapshot(versionId,alias,destination) : null;
  }),
  sessionExportSummary: ids => workspaces.sessionExportSummary(selectedIds(ids),{sessionsRoot:libraryPath()}),
  async moveSessions(ids,id) { await workspaces.moveSessions(selectedIds(ids),id); await refreshRooms(); publish(); },
  deleteSessions: ids => runLibraryTask(async () => {
    const selection = selectedIds(ids);
    const activeCaptureId = capture?.id || null;
    const stats = {deleted:0, failed:0, removedIds:[]};
    for (const id of selection) {
      if (id === activeCaptureId) { stats.failed++; continue; }
      try {
        await archive.remove(id);
        stats.deleted++;
        stats.removedIds.push(id);
      } catch {
        stats.failed++;
      }
    }
    if (state.archiveId && stats.removedIds.includes(state.archiveId)) {
      if (state.phase === 'review') {
        closeGuest(); await currentPackage?.dispose(); currentPackage = null; unsaved = false;
        state = fresh();
        await refreshRooms();
      } else {
        state.archiveId = null;
        state.frames = [];
        state.reconstructed = [];
      }
      publish();
    }
    return stats;
  }),
  async renameSession(id, title) {
    if (typeof id !== 'string') throw new Error('请选择要重命名的访谈会话。');
    const clean = await archive.rename(id, title);
    if (state.archiveId === id) {
      state.sessionTitle = clean;
      if (state.phase === 'review') state.title = clean;
      publish();
    }
    return clean;
  },
  async saveFlowMap({title,svg}) {
    if (typeof svg !== 'string' || !svg.startsWith('<svg') || Buffer.byteLength(svg) > 96*1024*1024) throw new Error('全流程图太大或格式无效。');
    const name = String(title || '访谈').replace(/[^\p{L}\p{N} _-]/gu,'').slice(0,80);
    const pick = await dialog.showSaveDialog(win,{title:'导出全流程图',defaultPath:name+'-全流程.svg',filters:[{name:'全流程图',extensions:['svg']}]});
    if (pick.canceled || !pick.filePath) return false;
    await writeFile(pick.filePath,svg); return true;
  },
  savePanoramicPng: ({archiveId,title,pages,missing,width} = {}) => runLibraryTask(async () => {
    const pngs = decodePanoramicPages(pages,{width});
    const saved = await archive.open(archiveId);
    if (!Number.isSafeInteger(missing) || missing < 0 || missing > saved.report.events.length) throw Error('缺图步数无效。');
    const name = typeof title === 'string' && title.trim() ? title : saved.title;
    const singleFilePath = pngs.length === 1 ? await pickPanoramicFile(name) : null;
    const destination = pngs.length > 1 ? await pickFolder('选择保存访谈长图的位置') : null;
    if (!singleFilePath && !destination) return null;
    await writePanoramicPages(destination,{title:name,startedAt:saved.report.startedAt,pages:pngs.length,singleFilePath},page => pngs[page]);
    let detail = panoramicCompletion(pngs.length,missing);
    try { await archive.markLongshotExported(archiveId,{at:new Date().toISOString(),pages:pngs.length,missing}); }
    catch { detail += '本次导出记录未能写入会话库。'; }
    return {detail};
  }),
  async loadFrame(id,index,withSource) {
    const frame = await archive.frameDetails(id,index);
    if (!frame) return null;
    const src = 'data:image/png;base64,' + frame.bytes.toString('base64');
    return withSource ? {src,reconstructed:frame.reconstructed} : src;
  },
  importSessions: () => runLibraryTask(async () => {
    const pick = await dialog.showOpenDialog(win,{title:'导入访谈归档目录或手机录制包',
      properties:['openFile','openDirectory'],filters:[{name:'手机录制包',extensions:['drsession']}]});
    return pick.canceled ? null : importArchive(pick.filePaths[0]);
  }),
  importRecordingFiles,
  rebuildSessions: ids => {
    const selection = selectedIds(ids);
    selection.forEach(id => workspaces.queueRebuild(id,true));
    return runLibraryTask(() => rebuildSelection(selection));
  },
  exportSessions: (ids,options = {}) => runLibraryTask(async () => {
    const selection = selectedIds(ids);
    const beside = options.beside ? await workspaces.suggestedDirectory(selection) : null;
    const destination = await pickFolder(beside ? '确认在 Demo 旁保存访谈归档' : '选择保存访谈归档的位置',beside);
    return destination ? archive.exportFolders(selection,destination,options) : null;
  }),
  exportLongshots: (ids,options = {}) => runLibraryTask(async () => {
    const selection = selectedIds(ids);
    const width = validateExportWidth(options.width);
    let destination = selection.length > 1 ? await pickFolder('选择保存访谈长图的位置') : null;
    if (selection.length > 1 && !destination) return null;
    let rebuild;
    if (options.rebuildMissing === true) {
      const missing=[];
      for (const id of selection) {
        try {
          const saved=await archive.open(id);
          if (saved.frames.length < saved.report.events.length) missing.push(id);
        } catch { missing.push(id); } // The batch reports unreadable sessions individually.
      }
      if (missing.length) {
        rebuild=await rebuildSelection(missing);
        if (!rebuild || rebuild.canceled) return null;
      }
    }
    const layout = selection.length === 1 ? await planLongshotLayout(archive,selection[0],undefined,{width}) : null;
    const singleFilePath = layout?.pages === 1 ? await pickPanoramicFile(layout.title) : null;
    if (layout?.pages > 1) destination = await pickFolder('选择保存访谈长图的位置');
    if (!singleFilePath && !destination) return null;
    const result=await exportLongshots(archive,selection,destination,batchProgress,{singleFilePath,width});
    return rebuild ? {...result,rebuild} : result;
  }),
};
for (const [name,action] of Object.entries({...libraryActions, getAppearance:() => appearance, setAppearance})) {
  ipcMain.handle('studio:'+name, (event,...args) => {
    if (!trustedHost(event)) throw new Error('无效的录制台请求。');
    return action(...args);
  });
}
ipcMain.handle('studio:state',e => trustedHost(e)?state:null);
ipcMain.handle('studio:bounds',(e,b) => {
  if (!trustedHost(e)) return;
  previewBounds = b && ['x','y','width','height'].every(key => Number.isFinite(b[key])) ? b : null;
  applyBounds();
});
app.setName(APP_NAME);
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const appData = app.getPath('appData');
  const dataDir = path.join(appData, APP_NAME);
  const legacyDataDir = path.join(appData, LEGACY_APP_NAME);
  const hasStudioData = dir => ['作战室', '访谈会话'].some(name => existsSync(path.join(dir, name)));
  app.setPath('userData', !hasStudioData(dataDir) && hasStudioData(legacyDataDir) ? legacyDataDir : dataDir);
}
const incomingFiles = new Set(process.argv.filter(isSessionFile));
let hostReady = false;
function receiveFile(file) {
  if (!isSessionFile(file)) return;
  incomingFiles.add(path.resolve(file));
  if (hostReady) void receivePending();
}
async function receivePending() {
  const files = [...incomingFiles];
  incomingFiles.clear();
  if (!files.length) return;
  try {
    const result = await importRecordingFiles(files);
    if (result.errors.length) failed(result.errors[0].reason);
    win.webContents.send('studio:show-library');
  } catch (error) { failed(error.message); }
}
app.on('open-file',(event,file) => { if (isSessionFile(file)) { event.preventDefault(); receiveFile(file); } });
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();
app.on('second-instance',(_event,argv) => { argv.filter(isSessionFile).forEach(receiveFile); if (win) win.show(); });
if (primary) app.whenReady().then(async () => {
  workspaces = createWorkspaces(workspacePath());
  archive = createArchive(libraryPath(),workspaces);
  const recovering = archive.recoverRecordings().catch(() => ({failed:1}));
  mobile = createLanBridge({
    root:app.getPath('userData'),workspaces,archive,
    getContext:() => {
      const group=rooms.find(r=>r.id===roomId);
      const room=group ? {id:group.id,name:group.name,prefix:group.prefix,nextNumber:group.nextNumber} : null;
      return {roomId,room,demos:refs(),activeDemoAlias:activeDemoAlias()};
    },
    async onImported(group,added) {
      if (!group) quickDemos.push(...added);
      await refreshRooms();
      if (group===roomId && state.phase==='empty' && added[0] && !busy) await showDemo(added[0]);
      publish();
    },
    async onNaming() { await refreshRooms(); publish(); },
    onCommitted(id) { libraryChanged([id]); scheduleRebuilds(); },
    onChanged() { if (win && !win.isDestroyed()) win.webContents.send('studio:mobile-changed'); }
  });
  roomId = workspaces.getDefaultRoom();
  await refreshRooms();
  if (roomId) { busy = true; state.loading = true; }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{role:'appMenu'}] : []),
    {label:'编辑',submenu:[{role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'}]},
    {label:'窗口',submenu:[{role:'minimize'},{role:'togglefullscreen'},{role:'close'}]},
  ]));
  const isMac = process.platform === 'darwin';
  try { appearance = checkedAppearance(JSON.parse(readFileSync(appearanceFile(), 'utf8'))); }
  catch { /* A new or invalid profile starts with paper. */ }
  const material = windowMaterial(appearance);
  win = new BrowserWindow({
    show:false, width:1440,height:940,minWidth:940,minHeight:650,title:APP_NAME,backgroundColor:material ? '#00000000' : '#f6f5f0',
    ...(isMac ? {visualEffectState:'active', ...(material ? {vibrancy:material} : {}), titleBarStyle:'hiddenInset',trafficLightPosition:{x:19,y:19}} : {}),
    webPreferences:{preload:path.join(__dirname,'host-preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,webviewTag:false}
  });
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  win.webContents.on('before-input-event',handleFullscreenEscape);
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.on('enter-full-screen',() => { state.windowFullscreen = true; applyBounds(); publish(); });
  win.on('leave-full-screen',() => { state.windowFullscreen = false; leaveDemoFullscreen(false); applyBounds(); publish(); });
  win.on('resize',applyBounds);
  win.on('close',e => {
    if (!quitting && (state.phase === 'recording' || finishing)) {
      e.preventDefault();
      if (finishing) return;
      const answer = dialog.showMessageBoxSync(win,{type:'question',message:'正在录制，保存本次访谈并退出？',buttons:['继续录制','保存并退出'],defaultId:0,cancelId:0});
      if (answer === 1) void stop().then(() => { if (!unsaved && !win.isDestroyed()) win.close(); });
      return;
    }
    if (!quitting && unsaved && dialog.showMessageBoxSync(win,{type:'question',message:'当前录制尚未导出，确定退出？',buttons:['留下','退出'],defaultId:0,cancelId:0}) === 0) return e.preventDefault();
    if (libraryTask) {
      e.preventDefault();
      quitAfterLibrary = true;
      win.hide();
      return;
    }
    quitting = true; archivedPreview?.destroy(); closeGuest(); currentPackage?.dispose().catch(()=>{}); currentPackage = null;
  });
  await win.loadFile(path.join(__dirname,'../ui/index.html'));
  win.show();
  if (roomId) {
    try { await reconcileRoomMutation(true); }
    catch (error) { state.error = error.message; }
    finally { busy = false; delete state.loading; publish(); }
  }
  void recovering.then(recovery => {
    if (!recovery.sessions && !recovery.failed) return;
    state.recoveryNotice = [
      recovery.sessions && '已从中断的 '+recovery.sessions+' 场访谈中找回 '+recovery.steps+' 步，可在会话库查看或删除。',
      recovery.failed && '有访谈草稿未能恢复，原文件已保留。',
    ].filter(Boolean).join(' ');
    publish();
    if (recovery.sessions) libraryChanged([]);
  });
  await archive.recoverMobileImports();
  hostReady = true;
  await receivePending();
  scheduleRebuilds();
});
app.on('activate',() => {
  if (quitAfterLibrary && win && !win.isDestroyed()) { quitAfterLibrary = false; win.show(); }
});
let bridgeClosed=false;
app.on('will-quit',event=>{
  if (!mobile || bridgeClosed) return;
  event.preventDefault();
  mobile.stop().finally(()=>{bridgeClosed=true;app.quit();});
});
app.on('window-all-closed',() => app.quit());
