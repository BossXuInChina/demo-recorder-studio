// The native document-start hook invokes this function with a mount-scoped configuration.
(function installHarmonyBridge(config) {
  'use strict'
  if (window !== top || location.origin !== config.origin) return
  const documentId = crypto.randomUUID()
  Object.defineProperty(window, '__studioDocumentId', {value:documentId})
  let port, binding, seq = 0, overflow = false, stopped = false
  const pending = []
  function post(message) {
    if (port) port.postMessage(JSON.stringify({...binding,...message}))
    else if (pending.length < 512) pending.push(message)
    else overflow = true
  }
  const recorder = StudioRecorder.installRecorder({
    onEvent(event, stable, step) { post({type:'studio:event',docSeq:++seq,event,step:step ?? null}) },
    onVisibility({hidden,at}) { post({type:'studio:visibility',hidden,at}) }
  }, {mobile:true, allowSampleInputs:config.samples, preventInputZoom:true})
  const awaitingRoot = !document.documentElement
  recorder.setRecording(true)
  function device() {
    if (stopped) return
    // The viewport meta tag and safe-area declarations are available after parsing.
    if (awaitingRoot) { recorder.setRecording(false); recorder.setRecording(true) }
    if (document.documentElement) post({type:'studio:device',device:StudioRecorder.deviceProfile()})
  }
  if (document.readyState !== 'loading') device()
  else addEventListener('DOMContentLoaded', device, {once:true})
  addEventListener('pagehide', () => {
    recorder.setRecording(false)
    stopped = true
    post({type:'studio:departed',finalDocSeq:seq})
  }, {once:true})
  addEventListener('message', e => {
    // Native postMessage may have an opaque sender. Its targetOrigin is exact, and
    // script-originated same-page messages have a WindowProxy source.
    if (!e.isTrusted || port || location.origin !== config.origin || e.source != null ||
        (e.origin && e.origin !== 'null' && e.origin !== config.origin) || e.ports.length !== 1) return
    let hello
    try { hello = JSON.parse(e.data) } catch { return }
    if (hello.type !== 'studio:bind' || hello.origin !== location.origin ||
        hello.documentId !== documentId || hello.mountId !== config.mountId ||
        hello.sessionId !== config.sessionId || hello.demoId !== config.demoId) return
    e.stopImmediatePropagation()
    binding = {sessionId:hello.sessionId,demoId:hello.demoId,mountId:hello.mountId,docGen:hello.docGen}
    port = e.ports[0]
    port.onmessage = ({data}) => {
      let cmd
      try { cmd = JSON.parse(data) } catch { return }
      if (Object.keys(binding).some(k => cmd[k] !== binding[k])) return
      if (cmd.type === 'studio:flush' && typeof cmd.requestId === 'string') {
        if (!stopped && cmd.stop === false) recorder.flush()
        else {
          if (!stopped) recorder.setRecording(false)
          stopped = true
        }
        post({type:'studio:flushed',requestId:cmd.requestId,finalDocSeq:seq})
      }
    }
    post({type:overflow ? 'studio:overflow' : 'studio:bound'})
    if (!overflow) for (const item of pending) post(item)
    pending.length = 0
  }, true)
  if (!config.nativeBackBlocked) {
    let edge
    addEventListener('touchstart', e => {
      const t = e.touches[0]
      edge = e.touches.length === 1 && (t.clientX < 24 || t.clientX > innerWidth-24) ? [t.clientX,t.clientY] : null
    }, {passive:true,capture:true})
    addEventListener('touchmove', e => {
      if (!edge || !e.cancelable || e.touches.length !== 1) return
      const dx = Math.abs(e.touches[0].clientX-edge[0])
      if (dx > 5 && dx > 1.5*Math.abs(e.touches[0].clientY-edge[1])) e.preventDefault()
    }, {passive:false,capture:true})
  }
})
