'use strict'
// Only WebKit's private recorder world owns this message handler.
;(function () {
const send = (type, ...args) => window.webkit.messageHandlers.guestRecorder.postMessage({type,args})
const recorder = globalThis.StudioDesktopRecorder.installRecorder({
  onActivity: () => send('activity'),
  onPrepareFrame: id => send('prepare',id),
  onEvent: (event,stable,beforeNextAction,reason,trace,frameId) => send('event',event,stable,beforeNextAction ?? false,reason ?? null,trace ?? null,frameId ?? null),
  onDeparted: page => send('departed',page),
  onArrived: page => send('arrived',page),
  onReady: () => send('ready'),
  onEscape: at => send('escape',at),
},{webkit:true})
globalThis.readStudioPage = globalThis.StudioRecorder.readPageIdentity
globalThis.setStudioRecording = recorder.setRecording
globalThis.flushStudioRecorder = token => {
  recorder.flush()
  send('flushed',token)
}

// Some WebKit versions route drag destinations through an internal content
// view. The private world can report only the OS gesture; paths are resolved
// natively from Finder's drag pasteboard, never from Demo JavaScript.
for (const type of ['dragover','drop']) window.addEventListener(type, e => {
  if (!e.isTrusted || !Array.from(e.dataTransfer?.types || []).includes('Files')) return
  e.preventDefault()
  if (type === 'drop') { e.stopImmediatePropagation(); send('drop-files') }
}, {capture:true})
})()
