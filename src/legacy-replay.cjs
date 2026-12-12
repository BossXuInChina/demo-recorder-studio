'use strict';

// Explicitly allowlisted legacy demo hooks. Keep this list in sync across hosts.
const scenes = new Map([
  ['sample-members', ['__SAMPLE_MEMBERS_REPLAY__', '成员权限管理']],
]);

function chooseLegacyEntry(raw, entries) {
  const id = raw?.meta?.demoId;
  if (![1,2,3].includes(raw?.schemaVersion) || !scenes.has(id)) return null;
  const [, name] = scenes.get(id);
  const titles = name ? [name, '移动端-' + name, 'Demo · ' + name] : [];
  const matches = entries.filter(entry => {
    if (/web|桌面/i.test(entry.surface || '')) return false;
    return entry.id === id || (name && entry.id === name) || titles.includes(entry.title);
  });
  return matches.length === 1 ? matches[0] : null;
}

function bounded(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Payloads are ordinary JSON data inside the isolated demo. In particular,
// "__proto__" is parsed as data, never as a JavaScript object-literal setter.
function evaluate(wc, fn, payload) {
  const argument = JSON.stringify(JSON.stringify(payload));
  return bounded(wc.executeJavaScript('(' + fn.toString() + ')(JSON.parse(' + argument + '))', false),
    6000, '后台回放页未响应。');
}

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

function viewport(event,device) {
  const width = Math.round(event.viewportW ?? device?.viewportW ?? 390);
  const height = Math.round(event.viewportH ?? device?.viewportH ?? 844);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 ||
      width > 4096 || height > 4096 || width * height > 8388608) return null;
  return {width,height};
}

async function rebuildLegacy({raw, report, startIndex = 0, pack, entry, existing, putFrame, createView, onIssue, onVerified}) {
  const steps = Array.isArray(raw?.events) ? raw.events : [];
  const events = report ? steps.slice(startIndex,startIndex+report.events.length) : steps;
  const pending = events.flatMap((_,i) => existing.has(i) ? [] : [i]);
  const result = {addedFrames:0, unavailable:pending.length};
  if (!pending.length || !entry) return result;
  const expected = chooseLegacyEntry(raw,pack.entries);
  if (!expected || expected.id !== entry.id || expected.path !== entry.path) return result;
  const key = scenes.get(raw.meta.demoId)[0];
  let context, geometry, previousView;
  try {
    for (let i = 0; i <= pending.at(-1); i++) {
      const step = events[i];
      const page = step?.page;
      const size = step && viewport(step,raw.meta.deviceInfo);
      if (!size || !page?.view || (page.demoId && page.demoId !== raw.meta.demoId)) {
        onIssue?.(i,i,'历史报告缺少可核验的页面或视口');
        previousView = null;
        continue;
      }
      if (!context || geometry.width !== size.width || geometry.height !== size.height) {
        if (context) { await context.dispose(); context = null; }
        context = await createView(pack,entry,size);
        geometry = size;
        previousView = null;
        if (!(await evaluate(context.wc,awaitHook,key))) {
          onIssue?.(i,events.length-1,'此版本未提供历史场景回放接口','session_prerequisite');
          break;
        }
        await context.wc.insertCSS('*,*::before,*::after { animation-duration: 0s !important; transition-duration: 0s !important; scroll-behavior: auto !important }');
      }
      const wc = context.wc;
      const target = {};
      for (const field of ['trackId','testId','ariaLabel','text','domPath']) {
        const value = step.target?.[field];
        if (typeof value === 'string' && value.length <= 1024) target[field] = value;
      }
      const event = {type:step.type ?? 'tap',target,x:step.x,y:step.y,scroll:step.scroll};
      const payload = {view:page.view, history:page.historySnapshot || [], subState:page.subState};
      const needsSync = previousView !== page.view || (page.subState && Object.keys(page.subState).length > 0);
      let valid = false;
      if (!needsSync) valid = await evaluate(wc,inspectStep,{event,advance:false});
      if (!valid) {
        try {
          valid = await evaluate(wc,restore,{key,payload}) &&
            await evaluate(wc,inspectStep,{event,advance:false});
        } catch (error) {
          if (wc.isDestroyed() || /未响应/.test(error.message)) throw error;
          // A hook can reject a view/subState from a different build.
          onIssue?.(i,i,'历史页面状态无法在此原型中恢复');
          previousView = null;
          continue;
        }
      }
      if (!valid) {
        onIssue?.(i,i,'历史页面中的操作目标或滚动终点无法核验');
        previousView = null;
        continue;
      }
      onVerified?.(i);
      if (!existing.has(i)) {
        // For scrolling, endScroll has already been restored. Let it paint.
        if (event.type === 'scroll') await new Promise(resolve => setTimeout(resolve,40));
        const image = await bounded(wc.capturePage(undefined,{stayHidden:true}),6000,'后台回放画面超时。');
        if (image.isEmpty()) onIssue?.(i,i,'没有取得离屏画面');
        else if (await putFrame(i,image.toPNG()) !== false) {
          result.addedFrames++;
          result.unavailable--;
        }
      }
      previousView = null;
      const next = events[i + 1]?.page;
      if (next?.view === page.view && !Object.keys(next.subState || {}).length) {
        event.value = step.input?.value;
        if (await evaluate(wc,inspectStep,{event,advance:true})) {
          previousView = page.view;
          await new Promise(resolve => setTimeout(resolve,40));
        }
      }
    }
  } finally { if (context) await context.dispose(); }
  return result;
}

module.exports = {chooseLegacyEntry,rebuildLegacy};
