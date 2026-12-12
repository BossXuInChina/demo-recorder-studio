'use strict'

// The session preloads install page identity and the desktop collector in this world.
if (typeof window === 'undefined') module.exports = require('../shared/recorder-core.js')
else if (process.isMainFrame) {
  const {ipcRenderer} = require('electron')
  const recorder = globalThis.StudioDesktopRecorder.installRecorder({
    onActivity: () => ipcRenderer.send('capture:activity'),
    onDeparted: page => ipcRenderer.send('capture:departed',page),
    onArrived: page => ipcRenderer.send('capture:arrived',page),
    onPrepareFrame: id => ipcRenderer.send('capture:prepare',id),
    onEvent: (event,stable,beforeNextAction,reason,trace,frameId) => ipcRenderer.send('capture:event',event,stable,beforeNextAction,reason,trace,frameId),
  })
  ipcRenderer.on('capture:set', (_,enabled,arriving) => recorder.setRecording(enabled,arriving))
  ipcRenderer.on('capture:flush', (_,token) => {
    recorder.flush()
    ipcRenderer.send('capture:flushed',token)
  })
}
