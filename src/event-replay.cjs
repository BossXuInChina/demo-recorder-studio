'use strict';

const path = require('node:path');
const {readPageIdentity} = require('../shared/recorder-core.js');
const {desktopLocator} = require('../shared/desktop-recorder.js');
const {rebuildMobile} = require('./mobile-replay.cjs');

function chooseEventEntry(report,entries) {
  if (report?.schemaVersion !== 4 || typeof report.demoId !== 'string' || !Array.isArray(entries)) return null;
  const key = value => typeof value === 'string' ? value.trim().normalize('NFC') : '';
  const name = key(report.demoId);
  // A v4 report with only a generic landing filename does not identify its original Demo.
  if (!name || name === '本地 Demo' || /^(?:index|main|app|home|demo|default)\.html?$/i.test(name)) return null;
  const matches = entries.filter(entry => [entry.id,entry.title,entry.path,path.posix.basename(entry.path || '')].some(value => key(value) === name));
  return matches.length === 1 ? matches[0] : null;
}

function viewport(event) {
  const width = event?.viewportW, height = event?.viewportH;
  return Number.isInteger(width) && Number.isInteger(height) && width >= 1 && height >= 1 &&
    width <= 8192 && height <= 8192 && width * height <= 16 * 1024 * 1024 ? {width,height} : null;
}

function timeout(promise,ms) {
  let timer;
  return Promise.race([promise,new Promise((_,reject) => {
    timer = setTimeout(() => reject(new Error('离屏页面响应超时')),ms);
  })]).finally(() => clearTimeout(timer));
}

// Keep this function self-contained for the disposable Electron and WebKit replay views.
async function replayStep(e,readPage,state,waitMs,trace,locator,redirectTargets) {
  const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
  const repeatCount = e.type === 'activate' && Number.isInteger(e.repeatCount) && e.repeatCount >= 2 ? Math.min(99,e.repeatCount) : 1;
  const gap = Math.min(60,Math.max(20,Math.round((e.burstMs || 0)/repeatCount)));
  const result = repeatCount > 1 ? (e.result || '').replace(/^连续点击 \d+ 次(?: · |$)/,'') : e.result;
  async function waitFor(test,interval = 80) {
    // A hidden WebKit view can coalesce short timers. Budget actual elapsed time.
    const deadline = performance.now()+waitMs;
    for (;;) {
      const value = test();
      const remaining = deadline-performance.now();
      if (value || remaining <= 0) return value;
      await pause(Math.min(interval,remaining));
    }
  }
  const legacyView = () => document.querySelector('[data-recorder-view]')?.getAttribute('data-recorder-view') || '演示页面';
  if (innerWidth !== e.viewportW || innerHeight !== e.viewportH) return '离屏视口与录制尺寸不一致';
  const view = () => e.pageId ? readPage().view : legacyView();
  const marker = '［未记录的输入］';
  const inputMissing = '报告只记录了字段被修改，没有保存输入原文';
  const dependentFrame = '此步画面仍受未记录的输入影响';
  const visible = el => {
    if (!el?.isConnected || (el.checkVisibility && !el.checkVisibility({opacityProperty:true,visibilityProperty:true}))) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
      rect.left < innerWidth && rect.top < innerHeight;
  };
  function markerVisible() {
    if (!state.substituted) return false;
    return [...document.querySelectorAll('input,textarea')].some(el => visible(el) && el.value?.includes(marker)) ||
      (document.body?.innerText || '').includes(marker);
  }
  function verified() {
    const observedResult = e.type !== 'activate' || e.nextPageId || result;
    const skip = state.pending || markerVisible() || (state.substituted && !observedResult);
    state.pending = false;
    return skip ? {skip:dependentFrame} : '';
  }
  if (e.type === 'switch') return e.pageId && !await waitFor(() => readPage().pageId === e.pageId) ? '切换后的页面与录制时不一致' : verified();
  if (e.type === 'navigate') {
    const reached = e.nextPageId && await waitFor(() => {
      const pageId = readPage().pageId;
      if (pageId === e.nextPageId || (Array.isArray(redirectTargets) && redirectTargets.includes(pageId))) return pageId;
    });
    if (reached) return reached === e.nextPageId ? verified() : {skip:'页面已自动重定向至后续页面'};
    return '无法独立复现这次页面导航';
  }
  if (!await waitFor(() => e.pageId ? readPage().pageId === e.pageId : e.view === '演示页面' || view() === e.view))
    return '原型未能核对报告中的页面名，无法继续推演该场景';
  if (e.type === 'zoom') return '原型的缩放结果无法根据手势独立复现';
  if (e.type === 'keydown') return '纯键盘操作缺少可独立核验的重演结果';
  if (!['scroll','activate','input'].includes(e.type)) return '缺少还原此类手势所需的完整轨迹';
  if (e.type === 'scroll') {
    const dx = e.deltaX ?? 0, dy = e.deltaY ?? 0;
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) return '报告缺少滚动距离';
    const tolerance = 2;
    const offsets = (el,style) => [dx,dy].map((delta,axis) => {
      const start = axis ? el.scrollTop : el.scrollLeft;
      const extent = Math.max(0,axis ? el.scrollHeight-el.clientHeight : el.scrollWidth-el.clientWidth);
      const flex = style.display === 'flex' || style.display === 'inline-flex';
      const reverse = axis ? flex && style.flexDirection === 'column-reverse' :
        (style.direction === 'rtl') !== (flex && style.flexDirection === 'row-reverse');
      const requested = start+delta;
      const value = reverse ? Math.max(-extent,Math.min(0,requested)) : Math.max(0,Math.min(extent,requested));
      return {value,clamp:Math.abs(value-requested),fits:!delta || (extent > 0 &&
        (el === document.scrollingElement || /^(scroll|auto|overlay|hidden)$/.test(axis ? style.overflowY : style.overflowX)))};
    });
    let candidate;
    if (e.target === '页面') candidate = document.scrollingElement;
    else if (e.target === '滚动区域' && trace?.scrollAnchor) {
      candidate = await waitFor(() => locator.locateScroller(trace.scrollAnchor));
      if (!candidate) return '无法核对录制时的滚动区域';
    } else if (e.target === '滚动区域') {
      const discover = () => [...document.querySelectorAll('body *')].filter(el => {
        if (el === document.scrollingElement || !visible(el)) return false;
        const style = getComputedStyle(el);
        return offsets(el,style).every(axis => axis.fits && axis.clamp <= tolerance);
      });
      candidate = await waitFor(() => {
        const candidates = discover();
        return candidates.length === 1 ? candidates[0] : null;
      });
    }
    if (!candidate) return '无法从滚动距离唯一确定原操作的滚动区域';
    const [horizontal,vertical] = offsets(candidate,getComputedStyle(candidate));
    if ([horizontal,vertical].some(axis => !axis.fits || axis.clamp > tolerance)) return '当前滚动位置无法与原动作对齐';
    const x = horizontal.value, y = vertical.value;
    if (trace?.scrollAnchor && e.target === '滚动区域' && trace.scrollAnchor.to.some((to,i) => Math.abs(to-[x,y][i]) > tolerance))
      return '当前滚动终点无法与原动作对齐';
    candidate.scrollTo({left:x,top:y,behavior:'instant'});
    await pause(100);
    return await waitFor(() => candidate.isConnected && Math.abs(candidate.scrollLeft-x) <= tolerance &&
      Math.abs(candidate.scrollTop-y) <= tolerance) ? verified() : '当前滚动位置无法与原动作对齐';
  }

  const selector = 'button,a[href],input,textarea,select,summary,[role=button],[role=tab],[role=link],[role=checkbox],[role=menuitem],[role=option],[contenteditable=true],[data-recorder-label],[data-track-id]';
  const nativeNames = {BUTTON:'按钮',A:'链接',INPUT:'输入框',TEXTAREA:'文本框',SELECT:'选择框',SUMMARY:'展开控件'};
  const roleNames = {button:'按钮',tab:'页签',link:'链接',checkbox:'复选框',menuitem:'菜单项',option:'选项'};
  const generic = new Set([...Object.values(nativeNames),...Object.values(roleNames),'编辑框','邮箱输入框','密码框']);
  const hasName = el => {
    if (!el) return false;
    const role = roleNames[el.getAttribute('role')];
    const native = el.matches('input[type=email]') ? '邮箱输入框' : el.matches('input[type=password]') ? '密码框' :
      el.matches('input[type=submit],input[type=button]') ? '按钮' :
      nativeNames[el.tagName] || (el.matches('[contenteditable=true]') ? '编辑框' : '');
    if (generic.has(e.target)) return (role || native) === e.target;
    return ['data-recorder-label','data-track-id','aria-label'].some(attr => el.getAttribute(attr) === e.target) ||
      el.textContent.trim() === e.target;
  };
  if (e.type === 'input') {
    const field = state.focused;
    const labels = field && ['autocomplete','aria-label','name','id'].map(attr => field.getAttribute(attr) || '').join(' ');
    if (!visible(field) || document.activeElement !== field || !(trace?.anchor ? locator.matchAnchor(field,trace.anchor,{structure:true}) : hasName(field)) ||
      !field.matches('textarea,input[type=text],input:not([type])') ||
      field.closest('[inert],:disabled,[readonly]') ||
      /password|passcode|credential|one-time|otp|cc-|webauthn|secret|密码|口令|验证码|信用卡/i.test(labels)) return inputMissing;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')?.set;
    if (!setter) return inputMissing;
    if (field.value !== marker) {
      setter.call(field,marker);
      if (field.value !== marker) return inputMissing;
      field.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
      await pause(80);
      if (!field.isConnected || field.value !== marker) return inputMissing;
    }
    state.pending = state.substituted = true;
    return {skip:inputMissing};
  }
  const reject = '记录的位置或名称没有命中相符的可操作控件';
  if (trace?.anchor?.disabled) return '录制时的控件处于禁用状态';
  let target, point, useIdentity = false;
  const hasPoint = Number.isFinite(e.x) && Number.isFinite(e.y);
  const originalPoint = hasPoint && e.x >= 0 && e.x < innerWidth && e.y >= 0 && e.y < innerHeight;
  if (originalPoint && e.target === '页面元素' && !result && !e.nextPageId && !e.nextView && !trace?.anchor?.text &&
      !Object.keys(trace?.anchor?.attrs || {}).length) {
    // An unannotated blank area can advance the chain at its original position.
    // Its screenshot still requires a separately verifiable action result.
    const blankAtPoint = () => {
      const hit = document.elementFromPoint(e.x,e.y);
      return visible(hit) && (!trace?.anchor || locator.matchAnchor(hit,trace.anchor,{structure:true})) &&
        !hit.closest(selector) && !hit.closest(
          '[hidden],[inert],[aria-hidden=true],[aria-disabled=true],:disabled,[tabindex],[contenteditable]:not([contenteditable=false]),label,[onclick],audio[controls],video[controls],iframe,object,embed'
        ) ? hit : null;
    };
    let previous = null;
    const element = await waitFor(() => {
      const candidate = blankAtPoint();
      if (candidate && candidate === previous) return candidate;
      previous = candidate;
      return null;
    },60);
    if (!element) return reject;
    const url = location.href, before = readPage();
    for (let i=0;i<repeatCount;i++) {
      if (i) {
        await pause(gap);
        if (location.href !== url || blankAtPoint() !== element) return reject;
      }
      element.dispatchEvent(new MouseEvent('click',{
        bubbles:true,cancelable:true,composed:true,button:0,detail:1,clientX:e.x,clientY:e.y,
      }));
    }
    await pause(140);
    const after = readPage();
    if (location.href !== url || after.pageId !== before.pageId || after.view !== before.view)
      return '页面元素操作后的页面与报告不一致';
    return verified() || {skip:'页面元素没有可独立核验的操作结果'};
  }
  const explicitSelector = '[data-track-id],[data-recorder-label]';
  const hasExplicitIdentity = !generic.has(e.target) && [...document.querySelectorAll(explicitSelector)].some(el =>
    ['data-track-id','data-recorder-label'].some(key => el.getAttribute(key) === e.target));
  if (trace?.anchor || hasExplicitIdentity) {
    const resolve = () => trace?.anchor ? locator.locate(trace.anchor,e.x,e.y) : locator.locateExplicit(e.target,e.x,e.y);
    let previous = null;
    point = await waitFor(() => {
      const match = resolve();
      const stable = match && previous?.target === match.target && previous.x === match.x && previous.y === match.y;
      previous = match;
      return stable ? match : null;
    },60);
    target = point?.target;
    useIdentity = true;
  } else if (originalPoint) {
    // Earlier reports can only corroborate the control name at the exact point.
    let previous = null;
    target = await waitFor(() => {
      const candidate = document.elementFromPoint(e.x,e.y)?.closest(selector);
      if (candidate && visible(candidate) && hasName(candidate) && !candidate.matches(':disabled,[aria-disabled=true]') &&
          !candidate.closest('[inert]')) {
        if (candidate === previous) return candidate;
        previous = candidate;
      } else previous = null;
      return null;
    },60);
  } else if (!hasPoint && e.via === 'keyboard' && !generic.has(e.target)) {
    const found = [...document.querySelectorAll(selector)].filter(el => visible(el) && hasName(el));
    if (found.length === 1) {
      const rect = found[0].getBoundingClientRect();
      if (found[0].contains(document.elementFromPoint((Math.max(rect.left,0)+Math.min(innerWidth,rect.right))/2,
        (Math.max(rect.top,0)+Math.min(innerHeight,rect.bottom))/2))) target = found[0];
    }
  }
  if (!visible(target) || (!useIdentity && !hasName(target)) || target.matches(':disabled,[aria-disabled=true]') || typeof target.click !== 'function') return reject;
  if (target.closest('[inert]') || target.matches('input[type=file],a[download],a[target=_blank]')) return '该控件依赖外部窗口或本地文件';
  const link = target.matches('a[href]') ? new URL(target.href,location.href) : null;
  if (link && (link.protocol !== location.protocol || link.host !== location.host)) return '该步骤将离开当前离线 Demo';
  target.focus({preventScroll:true});
  state.focused = document.activeElement === target ? target : null;
  function activate() {
    if (point && e.via !== 'keyboard' && (trace?.anchor || point.x !== e.x || point.y !== e.y)) {
      const check = trace?.anchor ? locator.locate(trace.anchor,point.x,point.y) : locator.locateExplicit(e.target,point.x,point.y);
      if (check?.target !== target || check.x !== point.x || check.y !== point.y) return false;
      target.dispatchEvent(new MouseEvent('click',{
        bubbles:true,cancelable:true,composed:true,button:0,detail:1,clientX:point.x,clientY:point.y,
      }));
    } else target.click();
    return true;
  }
  const destination = link?.href.split('#')[0];
  const documentLink = result === '离开当前页面' && destination && destination !== location.href.split('#')[0];
  async function activateBurst() {
    for (let i=0;i<repeatCount;i++) {
      if (i) {
        await pause(gap);
        if (!visible(target) || target.closest('[hidden],[inert],[aria-hidden=true]')) return !!(e.nextPageId || result);
        if (target.matches(':disabled,[aria-disabled=true]') || documentLink && target.href !== link.href) return false;
      }
      if (!activate()) return false;
    }
    return true;
  }
  if (documentLink) {
    // Send the exact link to the host before the click can destroy this document.
    state.navigate = () => {
      delete state.navigate;
      return visible(target) && !target.closest('[inert]') && target.href === link.href && activateBurst();
    };
    return {destination,...verified()};
  }
  if (!await activateBurst()) return reject;
  await pause(140);
  if (e.nextPageId) {
    return await waitFor(() => readPage().pageId === e.nextPageId) ? verified() : '操作后页面与报告不一致';
  }
  if (!result) return verified();
  if (result.startsWith('进入')) return await waitFor(() => view() === result.slice(2)) ? verified() : '操作后页面与报告不一致';
  const checks = {
    '已展开':[['aria-expanded','true']],'已收起':[['aria-expanded','false']],
    '物流状态已展开':[['aria-expanded','true']],'物流状态已收起':[['aria-expanded','false']],
    '已选中':[['aria-pressed','true'],['aria-selected','true']],'已取消选中':[['aria-pressed','false'],['aria-selected','false']],
  };
  const attrs = checks[result];
  if (!attrs) return '报告中的操作结果无法独立核验';
  const matches = await waitFor(() => {
    const node = target.isConnected ? target : trace?.anchor ? locator.locate(trace.anchor,point?.x,point?.y)?.target :
      hasExplicitIdentity ? locator.locateExplicit(e.target,point?.x,point?.y)?.target :
      hasPoint ? document.elementFromPoint(e.x,e.y)?.closest(selector) : null;
    return node && (node === target || useIdentity || hasName(node)) && attrs.some(([attr,value]) => node.getAttribute(attr) === value);
  });
  return matches ? verified() : '重演后的展开或选中状态与原报告不一致';
}

function waitWindow(before,after) {
  const elapsed = after?.at-before?.at;
  return Math.min(10000,Math.max(900,Number.isFinite(elapsed) ? elapsed+800 : 0));
}

function settledRedirectIds(events,index) {
  const ids = [];
  if (events[index].type !== 'navigate') return ids;
  let previous = events[index].nextPageId;
  for (let i=index+1; previous && i<=index+8 && i<events.length; i++) {
    const next = events[i];
    if (next.type !== 'navigate' || next.pageId !== previous || !next.nextPageId) break;
    ids.push(next.nextPageId);
    previous = next.nextPageId;
  }
  return ids;
}

async function followDocumentLink(evaluate,destination,waitMs,burstBudget) {
  try {
    const activated = await timeout(evaluate('globalThis.studioReplayState?.navigate?.()'),3000+burstBudget);
    if (activated !== true) return false;
  } catch {
    // The click can invalidate the old execution context before it replies.
  }
  const deadline = performance.now()+waitMs+2000;
  do {
    try {
      if (await timeout(evaluate("location.href.split('#')[0]"),500) === destination) return true;
    } catch {
      // The new renderer document may still be committing.
    }
    await new Promise(resolve => setTimeout(resolve,60));
  } while (performance.now() < deadline);
  return false;
}

async function rebuildEvents({report,pack,entry,existing,putFrame,createView,verifiedEntry = false,onPage,onIssue,onVerified,mobileTrace,mobileSteps,desktopSteps,versionId,startIndex = 0}) {
  const events = Array.isArray(report?.events) ? report.events : [];
  const missing = events.flatMap((_,i) => existing.has(i) ? [] : [i]);
  const result = {addedFrames:0,unavailable:missing.length};
  if (!missing.length && !onPage || !events.length) return result;
  const matched = chooseEventEntry(report,pack.entries);
  if (!entry || !verifiedEntry && (!matched || matched.id !== entry.id || matched.path !== entry.path)) return {...result,reason:'请选择与报告场景名称一致且入口唯一的 Demo'};
  if (mobileTrace) return rebuildMobile({report,pack,entry,existing,createView,putFrame,onIssue,onPage,onVerified,mobileTrace,mobileSteps,startIndex,timeout,viewport});
  let size = viewport(events[0]);
  if (!size) { onIssue?.(0,events.length-1,'第一步未记录可用的视口尺寸','session_prerequisite'); return {...result,reason:'第一步未记录可用的视口尺寸'}; }
  const context = await createView(pack,entry,size);
  try {
    const wc = context.wc;
    const evaluate = code => wc.executeJavaScriptInIsolatedWorld ?
      wc.executeJavaScriptInIsolatedWorld(1001,[{code}]) : wc.executeJavaScript(code,false);
    await timeout(wc.executeJavaScript("document.fonts.ready.then(() => true)",false),6000);
    if (wc.insertCSS) {
      await wc.insertCSS('*,*::before,*::after { transition-duration:0s !important; animation-duration:0s !important; scroll-behavior:auto !important; scroll-snap-type:none !important }');
    }
    const identityScript = '('+readPageIdentity.toString()+')';
    const locatorScript = '('+desktopLocator.toString()+')()';
    const identify = async () => {
      try { return await timeout(evaluate(identityScript+'()'),3000); }
      catch { return null; }
    };
    const captureFrame = async () => {
      try {
        const image = await timeout(wc.capturePage(undefined,{stayHidden:true,stayAwake:false}),6000);
        return image.isEmpty() ? {issue:'没有取得离屏画面'} : {png:image.toPNG()};
      } catch { return {issue:'离屏画面未能保存'}; }
    };
    const playbackStart = performance.now();
    const last = onPage ? events.length-1 : missing.at(-1);
    for (let i=0; i<=last; i++) {
      const e = events[i];
      const wantsHint = onPage && !e.pageId && e.view === '演示页面';
      let problem, skip, departureFrame;
      if (e.viewportW !== size.width || e.viewportH !== size.height) {
        const next = viewport(e);
        if (!next || !context.resize) problem = '无法匹配此步骤的录制视口尺寸';
        else {
          try { await timeout(context.resize(next),6000); size = next; }
          catch { problem = '离屏视口未能切换到录制尺寸'; }
        }
      }
      const before = !problem && wantsHint && await identify();
      if (!problem) {
        const payload = JSON.stringify(JSON.stringify(e));
        // Fast replay can reach asynchronously enabled controls earlier than
        // the recording did. Allow that measured time to settle when needed.
        const recordedTime = e.at-events[0].at-(performance.now()-playbackStart);
        const waitMs = Math.max(waitWindow(events[i-1],e),waitWindow(e,events[i+1]),
          Number.isFinite(recordedTime) ? Math.min(10000,recordedTime) : 0);
        const burstBudget = Number.isInteger(e.repeatCount) ? Math.max(0,Math.min(99,e.repeatCount)-1)*60 : 0;
        const privateStep = desktopSteps?.get(startIndex+i);
        const trace = privateStep?.versionId === versionId ? privateStep : null;
        const script = '('+replayStep.toString()+')(JSON.parse('+payload+'),'+identityScript+
          ',globalThis.studioReplayState ??= {},'+waitMs+','+JSON.stringify(trace || null)+','+locatorScript+
          ','+JSON.stringify(settledRedirectIds(events,i))+')';
        try {
          const outcome = await timeout(evaluate(script),waitMs*3+3000+burstBudget);
          if (typeof outcome === 'string') problem = outcome;
          else if (typeof outcome?.destination === 'string') {
            // Read the departing pixels while the verified link is still on screen.
            if (!existing.has(i)) departureFrame = outcome.skip ? {issue:outcome.skip} : await captureFrame();
            if (!await followDocumentLink(evaluate,outcome.destination,waitMs,burstBudget)) problem = '操作后未进入对应的离线页面';
          }
          else if (typeof outcome?.skip === 'string') skip = outcome.skip;
          else problem = '无法核验操作结果';
        }
        catch { problem = '离屏页面跳转或响应中断，无法核验后续状态'; }
      }
      if (skip) {
        onIssue?.(i,i,skip);
        if (!existing.has(i)) result.reason ||= '第 '+(i+1)+' 步：'+skip;
        continue;
      }
      if (problem) {
        result.reason = '第 '+(i+1)+' 步：'+problem;
        onIssue?.(i,events.length-1,problem);
        break;
      }
      if (before?.pageId && before.view !== '演示页面') {
        const after = await identify();
        const hint = {index:i,...before,pageOrigin:'inferred'};
        if (after?.pageId && before.pageId !== after.pageId) {
          Object.assign(hint,{nextView:after.view,nextPageId:after.pageId,nextPageSource:after.pageSource});
        }
        onPage(hint);
      }
      onVerified?.(i);
      if (existing.has(i)) continue;
      const {png,issue} = departureFrame ?? await captureFrame();
      if (issue) {
        result.reason = '第 '+(i+1)+' 步：'+issue;
        onIssue?.(i,i,issue);
        continue;
      }
      try {
        if (await putFrame(i,png) !== false) { result.addedFrames++; result.unavailable--; }
      } catch { result.reason = '第 '+(i+1)+' 步的离屏画面未能保存'; onIssue?.(i,i,'离屏画面未能保存'); }
    }
    return result;
  } finally { await context.dispose(); }
}

module.exports = {chooseEventEntry,rebuildEvents};
