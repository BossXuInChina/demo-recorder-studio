(() => {
  'use strict';
  const port = window.webkit.messageHandlers.studio;
  const call = (method,...args) => port.postMessage({method,args:args.map(x => x === undefined ? null : x)});
  let frameRevision = 0;
  const subscribers = {state:new Set(), batch:new Set(), mobile:new Set(), library:new Set(), showLibrary:new Set()};
  const subscribe = (kind, callback) => {
    if (typeof callback !== 'function') throw new TypeError('需要事件回调。');
    subscribers[kind].add(callback);
    return () => subscribers[kind].delete(callback);
  };
  const api = {platform:'darwin'};
  for (const method of ['chooseImport','selectEntry','enterDemoFullscreen','goHome','createRoom','selectRoom','renameRoom',
    'deleteRoom','deleteRooms','renameDemo','removeDemos','transferDemos','reorderDemos','setDefaultRoom',
    'moveSessions','deleteSessions','renameSession','saveFlowMap','savePanoramicPng',
    'nextParticipant','start','stop','exportReport','listSessions','openSession','openSessionFolder','loadFrame','importSessions',
    'previewArchivedDemo','openDemoSnapshotFolder','exportDemoSnapshot','sessionExportSummary',
    'rebuildSessions','exportSessions','exportLongshots','openReport','getState','getAppearance','setAppearance','getSummaryCollapsed','setSummaryCollapsed','setPanoramicWidth','setPreviewBounds',
    'mobileStatus','mobileStart','mobileStop','mobileConfigure','mobileCommand','mobileRemoveDevice','mobileCopy']) {
    api[method] = (...args) => call(method,...args);
  }
  // Preserve the difference between an omitted target room and an explicit null (quick room).
  api.removeDemo = (id,roomId) => roomId === undefined ? call('removeDemo',id) : call('removeDemo',id,roomId);
  api.importDropped = files => call('importDropped',(Array.isArray(files)?files:[files]).map(f => f?.name || ''));
  api.onState = callback => subscribe('state',callback);
  api.onBatchProgress = callback => subscribe('batch',callback);
  api.onMobileChanged = callback => subscribe('mobile',callback);
  api.onLibraryChanged = callback => subscribe('library',callback);
  api.onShowLibrary = callback => subscribe('showLibrary',callback);
  api.frameURL = (id,index,width=0,reconstructed=false) => {
    if (!/^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(id) ||
        !Number.isSafeInteger(index) || index<0 || index>=30000) return '';
    const revision = (reconstructed ? 'r' : 'o')+frameRevision;
    return width ? 'studioframe://thumb/'+id+'/'+index+'?w='+width+'&v='+revision :
      'studioframe://frame/'+id+'/'+index+'?v='+revision;
  };
  Object.defineProperty(window,'studio',{value:Object.freeze(api)});
  Object.defineProperty(window,'__studioDeliver',{value:(kind,detail) => {
    if (kind === 'framesChanged') { frameRevision++; return; }
    for (const callback of subscribers[kind] || []) callback(detail);
  }});
})();

window.addEventListener('DOMContentLoaded', () => {
  const bar = document.querySelector('.appbar'), actions = document.querySelector('.header-actions');
  const brand = document.getElementById('brand-home');
  if (!bar || !actions || !brand) return;
  let previous = '';
  const update = () => {
    const args = document.querySelector('dialog[open]') ? [0,0,0] : [brand.getBoundingClientRect().right, actions.getBoundingClientRect().left, bar.getBoundingClientRect().height];
    const key = args.join();
    if (key === previous) return;
    previous = key;
    window.webkit.messageHandlers.studio.postMessage({method:'_titlebar',args}).catch(() => {});
  };
  const observer = new ResizeObserver(update);
  for (const element of [actions,bar,brand]) observer.observe(element);
  const changes = new MutationObserver(update);
  changes.observe(document.documentElement,{attributeFilter:['data-fullscreen','data-platform']});
  changes.observe(document.body,{attributes:true,subtree:true,attributeFilter:['open']});
  update();
}, {once:true});
