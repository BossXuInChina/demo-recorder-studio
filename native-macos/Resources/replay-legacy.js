// The historical replay hooks live in the Demo page world. No native bridge is installed here.
async function awaitHook(key) {
  const until = Date.now() + 2200;
  while (typeof window[key]?.sync !== 'function' && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  if (typeof window[key]?.sync !== 'function') return false;
  await Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 900))]);
  return true;
}

async function restore({key, payload}) {
  const hook = window[key];
  if (typeof hook?.sync !== 'function') return false;
  await hook.sync(payload);
  // A hidden browser can defer rAF. Keep timers bounded while allowing React's
  // passive effects (including nested overlays) and compositor to commit.
  await new Promise(resolve => setTimeout(resolve, 80));
  return true;
}

// For old sessions without a full sub-state, carry identifiable actions across
// steps. Always confirm the recorded control exists and is visible before saving
// a frame. A generic body screenshot is misleading when builds have drifted.
function inspectStep({event, advance}) {
  const {target, x, y, type} = event;
  const normalize = value => String(value ?? '').replace(/\s+/gu, '').toLowerCase();
  const visible = node => {
    if (!(node instanceof Element) || node === document.body || node === document.documentElement) return false;
    const box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.left < innerWidth && box.right > 0 &&
      box.top < innerHeight && box.bottom > 0 && (!node.checkVisibility || node.checkVisibility({visibilityProperty:true, opacityProperty:true}));
  };
  const hit = Number.isFinite(x) && Number.isFinite(y) ? document.elementFromPoint(x,y) : null;
  const ancestors = [];
  for (let item = hit; item && visible(item); item = item.parentElement) ancestors.push(item);
  const text = normalize(target.text).slice(0,80);
  const textMatches = node => {
    if (!text) return false;
    const value = normalize(node.textContent);
    return value === text || (text.length >= 12 && value.startsWith(text));
  };
  const select = selector => {
    try { return [...document.querySelectorAll(selector)].filter(visible); }
    catch { return []; }
  };
  const unique = candidates => {
    const hitCandidate = candidates.find(node => ancestors.includes(node));
    if (hitCandidate || candidates.length !== 1) return hitCandidate;
    // A matching button can also exist underneath a modal. Only accept a
    // shifted target when it is actually exposed in the current viewport.
    const only = candidates[0];
    const box = only.getBoundingClientRect();
    const cx = (Math.max(0,box.left) + Math.min(innerWidth,box.right)) / 2;
    const cy = (Math.max(0,box.top) + Math.min(innerHeight,box.bottom)) / 2;
    return only.contains(document.elementFromPoint(cx,cy)) ? only : null;
  };
  const scrollable = node => type !== 'scroll' || (event.scroll?.axis === 'horizontal'
    ? node.scrollWidth > node.clientWidth : node.scrollHeight > node.clientHeight);
  let node;
  for (const [attr, value] of [['data-track-id',target.trackId],['data-testid',target.testId],['aria-label',target.ariaLabel]]) {
    if (typeof value === 'string' && value) {
      node = unique(select('[' + attr + '=' + CSS.escape(value) + ']').filter(scrollable));
      if (node) break;
    }
  }
  if (!node && target.domPath) {
    const candidates = select(target.domPath).filter(scrollable);
    // Old domPath values have no nth-child. Never resolve duplicate generic
    // paths from document order; require the recorded text or the actual hit.
    node = text ? unique(candidates.filter(textMatches)) : candidates.find(item => ancestors.includes(item));
  }
  if (!node && text) node = ancestors.find(item => scrollable(item) && textMatches(item));
  if (!node && text && type !== 'scroll') {
    node = unique(select('button, [role="button"], a, label, option').filter(textMatches));
  }
  if (!node) return false;

  if (type === 'scroll') {
    if (!event.scroll || !['vertical','horizontal'].includes(event.scroll.axis) || !Number.isFinite(event.scroll.endScroll)) return false;
    const prop = event.scroll.axis === 'horizontal' ? 'scrollLeft' : 'scrollTop';
    node[prop] = event.scroll.endScroll;
    return Math.abs(node[prop] - event.scroll.endScroll) <= 2;
  }
  if (!advance) return true;
  if (type === 'tap') {
    const control = node.closest('button,a,[role="button"],input,label') || node;
    if (typeof control.click !== 'function') return false;
    control.click();
    return true;
  }
  if (type === 'input') {
    const prototype = node instanceof HTMLInputElement ? HTMLInputElement.prototype :
      node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype :
        node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : null;
    if (!prototype || typeof event.value !== 'string' || node.type === 'password' || node.type === 'file') return false;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node,event.value);
    node.dispatchEvent(new Event('input',{bubbles:true}));
    node.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  }
  // A drag needs pointer capture and trusted movement. Continue only from the
  // next independently restored step, instead of clicking the wrong endpoint.
  return false;
}
