const { contextBridge, ipcRenderer, webUtils } = require('electron');
const call = (name, ...args) => ipcRenderer.invoke('studio:' + name, ...args);
const subscribe = (name,callback) => {
  const listener = (_event,data) => callback(data);
  ipcRenderer.on('studio:'+name,listener);
  return () => ipcRenderer.removeListener('studio:'+name,listener);
};
contextBridge.exposeInMainWorld('studio', {
  platform: process.platform,
  getAppearance: () => call('getAppearance'),
  setAppearance: value => call('setAppearance',value),
  mobileStatus:() => call('mobileStatus'),
  mobileStart:() => call('mobileStart'),
  mobileStop:() => call('mobileStop'),
  mobileConfigure:options => call('mobileConfigure',options),
  mobileCommand:options => call('mobileCommand',options),
  mobileRemoveDevice:code => call('mobileRemoveDevice',code),
  mobileCopy:() => call('mobileCopy'),
  onMobileChanged:callback => subscribe('mobile-changed',callback),
  chooseImport: kind => call('choose', kind),
  importDropped: files => call('import', (Array.isArray(files)?files:[files]).map(file => webUtils.getPathForFile(file))),
  selectEntry: id => call('select', id),
  enterDemoFullscreen: () => call('enterDemoFullscreen'),
  createRoom: (name,options) => call('createRoom',name,options),
  selectRoom: id => call('selectRoom',id),
  goHome: () => call('goHome'),
  renameRoom: (id,name) => call('renameRoom',id,name),
  deleteRoom: id => call('deleteRoom',id),
  deleteRooms: ids => call('deleteRooms',ids),
  setDefaultRoom: id => call('setDefaultRoom',id),
  renameDemo: (id,alias,roomId) => call('renameDemo',id,alias,roomId),
  removeDemo: (id,roomId) => call('removeDemo',id,roomId),
  removeDemos: (ids,roomId) => call('removeDemos',ids,roomId),
  transferDemos: (ids,source,target,mode) => call('transferDemos',ids,source,target,mode),
  reorderDemos: (roomId,orderedIds) => call('reorderDemos',roomId,orderedIds),
  moveSessions: (ids,id) => call('moveSessions',ids,id),
  deleteSessions: ids => call('deleteSessions',ids),
  renameSession: (id,title) => call('renameSession',id,title),
  saveFlowMap: data => call('saveFlowMap',data),
  savePanoramicPng: data => call('savePanoramicPng',data),
  nextParticipant: name => call('nextParticipant',name),
  start: name => call('start',name),
  stop: () => call('stop'),
  exportReport: (format,id) => call('export',format,id),
  listSessions: () => call('listSessions'),
  openSession: id => call('openSession',id),
  openSessionFolder: id => call('openSessionFolder',id),
  previewArchivedDemo: (versionId,entryId,alias) => call('previewArchivedDemo',versionId,entryId,alias),
  openDemoSnapshotFolder: versionId => call('openDemoSnapshotFolder',versionId),
  exportDemoSnapshot: (versionId,alias) => call('exportDemoSnapshot',versionId,alias),
  sessionExportSummary: ids => call('sessionExportSummary',ids),
  loadFrame: (id,index,withSource) => call('loadFrame',id,index,withSource),
  importRecordingFiles: files => call('importRecordingFiles',files.map(file => webUtils.getPathForFile(file))),
  onLibraryChanged: callback => subscribe('library-changed',callback),
  onShowLibrary: callback => subscribe('show-library',callback),
  importSessions: () => call('importSessions'),
  rebuildSessions: ids => call('rebuildSessions',ids),
  exportSessions: (ids,options) => call('exportSessions',ids,options),
  exportLongshots: (ids,options) => call('exportLongshots',ids,options),
  onBatchProgress: callback => {
    const listener = (_event,detail) => callback(detail);
    ipcRenderer.on('studio:batch-progress',listener);
    return () => ipcRenderer.removeListener('studio:batch-progress',listener);
  },
  openReport: options => call('openReport',options),
  getState: () => call('state'),
  setPreviewBounds: bounds => call('bounds', bounds),
  onState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('studio:state', listener);
    return () => ipcRenderer.removeListener('studio:state', listener);
  },
});
