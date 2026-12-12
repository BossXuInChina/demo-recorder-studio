'use strict';

// Electron serializes this factory into an isolated world. WebKit loads this
// same file in the recorder world, with no dependency on Demo page scripts.
function createDesktopReplay() {
  // Bind private timing to the public count and duration. Neither a guessed
  // interval nor a pair of adjacent clicks authorizes a synthetic dblclick.
  function burstEvidence(event,raw) {
    const {repeatCount,burstMs} = event;
    const gaps = raw?.burstGapsMs;
    if (event.type !== 'activate' || !Number.isInteger(repeatCount) || repeatCount < 2 || repeatCount > 99 ||
        !Array.isArray(gaps) || gaps.length !== repeatCount-1 || gaps.includes(undefined) ||
        !gaps.every(ms => Number.isInteger(ms) && ms >= 0 && ms <= 450) ||
        gaps.reduce((sum,ms) => sum+ms,0) !== burstMs) return null;
    const indices = raw.burstDoubleClicks;
    const evidence = {burstGapsMs:gaps};
    if (Array.isArray(indices) && indices.length > 0 && indices.length < repeatCount && !indices.includes(undefined) &&
        indices.every((n,i) => Number.isInteger(n) && n > (i ? indices[i-1] : 1) && n <= repeatCount)) {
      evidence.burstDoubleClicks = indices;
    }
    return evidence;
  }

  function burstDuration(e) {
    if (e.type !== 'activate' || !Number.isInteger(e.repeatCount) || e.repeatCount < 2) return 0;
    return Number.isInteger(e.burstMs) && e.burstMs >= 0 && e.burstMs <= 60000 ?
      e.burstMs : (Math.min(99,e.repeatCount)-1)*20;
  }

  async function replayStep(e,readPage,state,waitMs,trace,locator,redirectTargets) {
    const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
    const repeatCount = e.type === 'activate' && Number.isInteger(e.repeatCount) && e.repeatCount >= 2 ? Math.min(99,e.repeatCount) : 1;
    const burst = burstEvidence(e,trace);
    const estimatedBurstTiming = repeatCount > 1 && !burst;
    // Round cumulative offsets so that an uneven quotient still sums to the recorded duration.
    const offset = i => Math.round(i*burstDuration(e)/(repeatCount-1));
    const gapBefore = i => burst ? burst.burstGapsMs[i-1] : offset(i)-offset(i-1);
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
      // A click count proves delivery, not what the Demo actually accepted.
      // Stop this chapter before any later step can inherit an unknown state.
      if (repeatCount > 1 && !observedResult) {
        return '连点重演结果未核实，录制时未记录可对照的操作结果'+(estimatedBurstTiming ? '（点击间隔为估算值）' : '');
      }
      const skip = state.pending || markerVisible() || (state.substituted && !observedResult);
      state.pending = false;
      if (skip) return {skip:dependentFrame};
      return estimatedBurstTiming ? {verified:true,estimatedBurstTiming:true} : '';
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
    function dispatchClick(node,i,x,y) {
      const double = burst?.burstDoubleClicks?.includes(i+1);
      const init = {bubbles:true,cancelable:true,composed:true,button:0,detail:double ? 2 : 1,clientX:x,clientY:y};
      node.dispatchEvent(new MouseEvent('click',init));
      if (double && visible(node) && !node.closest('[hidden],[inert],[aria-hidden=true],[aria-disabled=true],:disabled')) {
        node.dispatchEvent(new MouseEvent('dblclick',init));
      }
    }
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
          await pause(gapBefore(i));
          if (location.href !== url || blankAtPoint() !== element) return reject;
        }
        dispatchClick(element,i,e.x,e.y);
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
    function activate(i) {
      if (point && e.via !== 'keyboard' && (trace?.anchor || point.x !== e.x || point.y !== e.y)) {
        const check = trace?.anchor ? locator.locate(trace.anchor,point.x,point.y) : locator.locateExplicit(e.target,point.x,point.y);
        if (check?.target !== target || check.x !== point.x || check.y !== point.y) return false;
        dispatchClick(target,i,point.x,point.y);
      } else if (burst?.burstDoubleClicks) dispatchClick(target,i,e.x,e.y);
      else target.click();
      return true;
    }
    const destination = link?.href.split('#')[0];
    const documentLink = result === '离开当前页面' && destination && destination !== location.href.split('#')[0];
    async function activateBurst() {
      for (let i=0;i<repeatCount;i++) {
        if (i) {
          await pause(gapBefore(i));
          if (!visible(target) || target.closest('[hidden],[inert],[aria-hidden=true]')) return !!(e.nextPageId || result);
          if (target.matches(':disabled,[aria-disabled=true]') || documentLink && target.href !== link.href) return false;
        }
        if (!activate(i)) return false;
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

  return {replayStep,burstEvidence,burstDuration};
}

if (typeof module === 'object' && module.exports) {
  module.exports = {createDesktopReplay};
} else {
  const {replayStep} = createDesktopReplay();
  globalThis.replayStudioStep = (event,waitMs,trace,redirectTargets) =>
    replayStep(event,globalThis.readStudioPage,globalThis.studioReplayState ??= {},waitMs,trace,
      globalThis.StudioDesktopRecorder.desktopLocator(),redirectTargets);
}
