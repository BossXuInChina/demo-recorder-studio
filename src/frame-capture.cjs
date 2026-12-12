'use strict';

// Both paths capture the Demo's own Chromium surface.
function createFrameCapture(id, archive, wc, {onDiagnostic,drainMs = 8000} = {}) {
  const pending = new Map(), diagnostics = new Map(), frames = [];
  let attached = false, closed = false, generation = 0;
  let prepared = null, preparing = false;
  if (!wc.debugger.isAttached()) {
    try { wc.debugger.attach('1.3'); attached = true; } catch { /* native surface is also available */ }
  }
  function mark(index,status) {
    if (diagnostics.get(index) === status || diagnostics.get(index) === 'captured') return;
    diagnostics.set(index,status);
    onDiagnostic?.(index,status);
  }
  function invalidate(reason = 'superseded') {
    if (reason === 'navigating') prepared = null;
    generation++;
    for (const [index,item] of pending) {
      if (!item.pixels && !diagnostics.has(index)) mark(index,reason);
    }
  }
  const current = item => !closed && generation === item.revision && !wc.isDestroyed();
  async function readPixels(current,beforeNextAction) {
    let png;
    if (!beforeNextAction && attached && wc.debugger.isAttached()) {
      try {
        const {data} = await wc.debugger.sendCommand('Page.captureScreenshot',{
          format:'png',fromSurface:true,captureBeyondViewport:false,optimizeForSpeed:true,
        });
        if (!current()) return;
        if (data) png = Buffer.from(data,'base64');
      } catch { /* The renderer may have navigated or detached. */ }
    }
    if (!png?.length && current()) {
      let shot = await wc.capturePage(undefined,{stayHidden:true,stayAwake:false});
      if (!current()) return;
      if (!shot.isEmpty()) {
        const {width,height} = shot.getSize();
        const scale = Math.min(1,1440/width,1600/height);
        if (scale < 1) shot = shot.resize({width:Math.max(1,Math.round(width*scale)),height:Math.max(1,Math.round(height*scale))});
        png = shot.toPNG();
      }
    }
    return png;
  }
  async function snapshot(index,item,beforeNextAction,preparedPixels) {
    const png = preparedPixels || await readPixels(() => current(item),beforeNextAction);
    if (!png?.length) return;
    // Pixels have an owner once the surface responds. Later activity can no
    // longer invalidate encoding or the write for this exact step.
    item.pixels = true;
    await archive.putFrame(id,index,png,() => !closed);
    if (closed) return;
    frames.push(index);
    mark(index,'captured');
  }
  return {
    id, invalidate, mark, diagnostics,
    prepare(frameId) {
      if (closed || preparing || wc.isDestroyed()) return;
      const item = {id:frameId,png:null};
      prepared = item;
      preparing = true;
      const valid = () => !closed && prepared === item && !wc.isDestroyed();
      return readPixels(valid,true).then(png => { if (valid()) item.png = png; })
        .catch(() => {}).finally(() => { preparing = false; });
    },
    take(index,beforeNextAction = false,frameId) {
      if (closed) return;
      if (wc.isDestroyed()) { mark(index,'empty_or_failed'); return; }
      // A rejected request does not supersede an accepted in-flight request.
      if (pending.size >= 4) { mark(index,'queue_full'); return; }
      invalidate();
      const png = beforeNextAction && prepared?.id === frameId ? prepared?.png : null;
      prepared = null;
      const item = {revision:generation,pixels:false};
      pending.set(index,item);
      item.task = snapshot(index,item,beforeNextAction,png)
        .catch(() => {})
        .finally(() => {
          if (!diagnostics.has(index)) mark(index,'empty_or_failed');
          pending.delete(index);
        });
    },
    async drain() {
      let timeout;
      try {
        await Promise.race([Promise.all([...pending.values()].map(item => item.task)),new Promise(resolve => {
          timeout=setTimeout(resolve,drainMs);
        })]);
      } finally {
        closed = true;
        prepared = null;
        clearTimeout(timeout);
        for (const index of pending.keys()) if (!diagnostics.has(index)) mark(index,'drain_timeout');
        if (attached && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
      }
      return frames.slice().sort((a,b) => a-b);
    },
  };
}

module.exports = {createFrameCapture};
