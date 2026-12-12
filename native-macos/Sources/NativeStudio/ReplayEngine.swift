import AppKit
import StudioCore
import WebKit

@MainActor
private final class ReplayDocument {
    let guest: GuestEngine
    let surface: GuestOffscreenSurface
    let legacyScript: String
    var size: CGSize

    init(schemes: StudioSchemes, scripts: URL, version: String, path: String, size: CGSize, route: String? = nil) throws {
        let (configuration, entry) = try schemes.demoConfiguration(version: version, path: path, route: route)
        configuration.userContentController.addUserScript(WKUserScript(source: desktopReplayScript + "\n;\n" + mobileReplayScript, injectionTime: .atDocumentStart,
                                                                       forMainFrameOnly: true, in: GuestEngine.recorderWorld))
        legacyScript = try String(contentsOf: scripts.appendingPathComponent("replay-legacy.js"), encoding: .utf8)
        self.size = size
        self.guest = try GuestEngine(configuration: configuration, entryURL: entry, scripts: scripts)
        self.surface = GuestOffscreenSurface(guest.webView, size: size)
    }

    func load() async throws {
        try await guest.load()
        _ = try await call("""
            await document.fonts.ready;
            const style = document.createElement('style');
            style.textContent = '*,*::before,*::after{animation-duration:0s!important;transition-duration:0s!important;scroll-behavior:auto!important;scroll-snap-type:none!important}';
            document.documentElement.append(style);
            return true;
            """)
        try await resize(size)
    }

    func resize(_ next: CGSize) async throws {
        surface.resize(next)
        let result = try await call("""
            for (let i = 0; i < 30; i++) {
              if (innerWidth === width && innerHeight === height) return true;
              await new Promise(resolve => setTimeout(resolve, 25));
            }
            return false;
            """, ["width": Int(next.width), "height": Int(next.height)])
        guard result as? Bool == true else { throw GuestFailure.message("离屏视口未能切换到录制尺寸。") }
        size = next
    }

    func call(_ code: String, _ arguments: JSONObject = [:], seconds: UInt64 = 6) async throws -> Any? {
        try await guest.webView.studioCall(code, arguments: arguments, world: GuestEngine.recorderWorld, seconds: seconds)
    }

    func followDocumentLink(_ destination: String, wait: Int, burstSeconds: Int) async throws -> Bool {
        do {
            let activated = try await call("return await globalThis.studioReplayState?.navigate?.()", seconds:UInt64(3 + burstSeconds))
            guard activated as? Bool == true else { return false }
        } catch {
            // A successful click can unload the old JavaScript context before it replies.
        }
        let deadline = ProcessInfo.processInfo.systemUptime + Double(wait) / 1000 + 2
        repeat {
            if (try? await call("return location.href.split('#')[0]", seconds:1)) as? String == destination { return true }
            try await Task.sleep(for:.milliseconds(60))
        } while ProcessInfo.processInfo.systemUptime < deadline
        return false
    }

    func legacy(_ operation: String, _ payload: Any) async throws -> Bool {
        // Only the old Demo's explicitly published sync hook lives in its page world.
        // The recorder's native message handler belongs exclusively to a different world.
        let result = try await guest.webView.studioCall(legacyScript + "\nreturn await " + operation + "(payload);",
                                                        arguments: ["payload": payload])
        return result as? Bool == true
    }

    func close() { guest.close(); surface.close() }
}

// Mirrors replayStep in src/event-replay.cjs. It runs in the recorder's private world.
private let desktopReplayScript = #"""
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

globalThis.replayStudioStep = (event,waitMs,trace,redirectTargets) =>
  replayStep(event,globalThis.readStudioPage,globalThis.studioReplayState ??= {},waitMs,trace,
    globalThis.StudioDesktopRecorder.desktopLocator(),redirectTargets);
"""#

// Mirrors src/mobile-replay.cjs:pageAction in the recorder's isolated world.
private let mobileReplayScript = #"""
async function mobilePageAction(mode,e,step,next,waitMs) {
  const {readPageIdentity,resolveAnchor,gestureState,inputState} = globalThis.StudioRecorder;
  let anchor;
  const pause = ms => new Promise(done => setTimeout(done,ms));
  async function waitFor(check) {
    const deadline = performance.now() + Math.max(0, waitMs || 0);
    for (;;) {
      const problem = check();
      const remaining = deadline - performance.now();
      if (!problem || remaining <= 0) return problem;
      await pause(Math.min(80, remaining));
    }
  }
  function visible(node) {
    return !!node?.isConnected && (!node.checkVisibility || node.checkVisibility({opacityProperty:true,visibilityProperty:true})) && !!node.getClientRects().length;
  }
  function hit(node,x,y) { return node.contains(document.elementFromPoint(x,y)); }
  function targetPoint(x,y) {
    if (!visible(anchor)) return null;
    if (Number.isFinite(x) && Number.isFinite(y) && hit(anchor,x,y)) return [x,y];
    const r = anchor.getBoundingClientRect();
    const cx = (Math.max(r.left,0)+Math.min(r.right,innerWidth))/2;
    const cy = (Math.max(r.top,0)+Math.min(r.bottom,innerHeight))/2;
    return hit(anchor,cx,cy) ? [cx,cy] : null;
  }
  function matchesPage(current = readPageIdentity()) {
    return e.pageId ? current.pageId === e.pageId : e.view === '演示页面' || e.view === current.view;
  }
  function sameInput(expected) {
    if (!anchor?.isConnected) return false;
    const actual = inputState(anchor,false);
    if (actual.kind !== expected.kind) return false;
    if ('indices' in expected) return JSON.stringify(expected.indices) === JSON.stringify(actual.indices);
    if ('value' in expected || 'checked' in expected) return expected.value === actual.value && expected.checked === actual.checked;
    return true;
  }
  function nextControlMatches(current) {
    if (!next?.anchor || (next.pageId ? current.pageId !== next.pageId :
      next.view !== e.view || !matchesPage(current))) return false;
    const control = resolveAnchor(next.anchor);
    if (!next.pageId && ['path','root'].includes(next.anchor.by)) return false;
    return visible(control);
  }
  if (mode === 'checkpoint') return !!e.pageId && matchesPage() && visible(resolveAnchor(step.anchor));
  if (mode === 'visual') {
    const v = window.visualViewport, original = step.visualViewport;
    if (original && (!v || Math.abs(v.width-original[0]) > 2 || Math.abs(v.height-original[1]) > 2 ||
      Math.abs(v.scale-original[2]) > 0.015 || Math.abs(v.offsetLeft-original[3]) > 2 || Math.abs(v.offsetTop-original[4]) > 2)) {
      return '软键盘或缩放后的可视区域与真机记录不同';
    }
    return '';
  }
  if (mode === 'after') {
    return waitFor(() => {
      anchor = resolveAnchor(step.anchor);
      const now = readPageIdentity();
      const transitioned = e.nextPageId && e.nextPageId !== e.pageId && now.pageId === e.nextPageId;
      const samePage = e.nextPageId ? now.pageId === e.nextPageId : !e.pageId || now.pageId === e.pageId;
      if (samePage) {
        if (e.type === 'drag') {
          if (transitioned || (step.after && gestureState(anchor) === step.after)) return '';
        } else if (e.type === 'input') {
          const meta = step.inputMeta;
          const placeholder = meta.length > 0 && meta.sample === undefined;
          if (placeholder) {
            if (nextControlMatches(now)) return '';
          } else if (transitioned || sameInput(meta) && (!('length' in meta) ||
            (anchor.isContentEditable ? anchor.textContent : anchor.value) === (meta.sample ?? ''))) return '';
        } else if (e.type === 'activate') {
          if (transitioned || !e.result) return '';
          const states = {'已展开':['aria-expanded','true'],'已收起':['aria-expanded','false'],'物流状态已展开':['aria-expanded','true'],
            '物流状态已收起':['aria-expanded','false'],'已选中':['aria-selected','true'],'已取消选中':['aria-selected','false']};
          const state = states[e.result];
          if ((state && (anchor?.getAttribute(state[0]) === state[1] ||
              (state[0] === 'aria-selected' && anchor?.getAttribute('aria-pressed') === state[1]))) ||
              (e.result === '进入'+now.view && e.nextPageId && now.pageId === e.nextPageId)) return '';
        } else return '';
      }
      return e.type === 'input' ? '录入后无法核对字段状态或下一步的页面与控件' :
        e.type === 'drag' ? '拖动结果与录制的控件状态不一致' : '触控后的页面或控件状态无法核验';
    });
  }

  if (innerWidth !== e.viewportW || innerHeight !== e.viewportH) return {problem:'离屏视口与录制尺寸不一致'};
  const needsPoint = e.type === 'drag' || e.type === 'activate';
  let point;
  const problem = await waitFor(() => {
    const current = readPageIdentity();
    if (e.type === 'navigate') return e.nextPageId && current.pageId === e.nextPageId ? '' : '无法核对此次页面导航';
    if (!matchesPage(current)) return '当前页面与录制时不一致';
    if (e.type === 'switch') return '';
    anchor = resolveAnchor(step.anchor);
    if (!anchor) return '原型中找不到唯一的录制控件';
    if (needsPoint) {
      if (anchor.closest('[inert],:disabled,[aria-disabled=true]')) return '原操作目标尚未启用';
      point = targetPoint(e.x,e.y);
      if (!point) return '原操作目标不可见或已被遮挡';
    }
    if (e.type === 'input' && !visible(anchor)) return '录入目标不可见';
    return '';
  });
  if (problem) return {problem};
  if (e.type === 'navigate' || e.type === 'switch') return {};
  if (e.type === 'scroll') {
    const scroll = step.scroll;
    if (!scroll) return {problem:'缺少可核验的滚动位置'};
    const tolerance = Math.max(2,Math.ceil(window.devicePixelRatio || 1));
    const rebound = Math.max(12,4*tolerance);
    const style = getComputedStyle(anchor);
    const ranges = [anchor.scrollWidth-anchor.clientWidth,anchor.scrollHeight-anchor.clientHeight];
    const flex = style.display === 'flex' || style.display === 'inline-flex';
    const reversed = [(style.direction === 'rtl') !== (flex && style.flexDirection === 'row-reverse'),flex && style.flexDirection === 'column-reverse'];
    const target = [], current = [anchor.scrollLeft,anchor.scrollTop];
    let outsideRange = false, startMismatch = false;
    for (let axis=0;axis<2;axis++) {
      const extent = Math.max(0,ranges[axis]);
      const clamp = v => reversed[axis] ? Math.max(-extent,Math.min(0,v)) : Math.max(0,Math.min(extent,v));
      target.push(clamp(scroll.to[axis]));
      if ((!extent && scroll.to[axis] !== scroll.from[axis]) || Math.abs(target[axis]-scroll.to[axis]) > rebound) outsideRange = true;
      if (Math.abs(current[axis]-clamp(scroll.from[axis])) > rebound) startMismatch = true;
    }
    if (startMismatch) {
      const a = step.anchor, b = next?.anchor;
      const continues = b && a.by === b.by && a.key === b.key && a.tag === b.tag && a.role === b.role &&
        next.pageId === e.pageId && next.view === e.view &&
        next.scroll?.from.every((value,axis) => Math.abs(value-scroll.to[axis]) <= tolerance);
      if (!continues || outsideRange) return {skip:'滚动起点超出可核验的回弹范围'};
    }
    anchor.scrollTo({left:target[0],top:target[1],behavior:'instant'});
    await pause(80);
    const endpoint = await waitFor(() => anchor.isConnected && Math.abs(anchor.scrollLeft-target[0]) <= tolerance &&
      Math.abs(anchor.scrollTop-target[1]) <= tolerance ? '' : '无法核验滚动终点');
    const skip = endpoint || (startMismatch ? '滚动起点超出可核验的回弹范围' :
      outsideRange ? '滚动容器的可达范围与录制时不一致' : '');
    return skip ? {skip} : {};
  }
  if (e.type === 'input') {
    const meta = step.inputMeta;
    if (!visible(anchor) || anchor.matches(':disabled,[readonly]') || !meta || meta.kind === 'private' ||
      inputState(anchor,false).kind !== meta.kind) return {problem:'此字段未记录可复演的输入状态'};
    if (!('length' in meta) && sameInput(meta)) return {};
    const placeholder = meta.length > 0 && meta.sample === undefined;
    if (placeholder && (!next?.anchor || (!next.pageId && (!next.view || ['path','root'].includes(next.anchor.by)))))
      return {problem:'输入原文未记录，缺少下一步页面和控件的核验依据'};
    anchor.focus({preventScroll:true});
    const set = (name,value) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(anchor),name)?.set;
      if (setter) setter.call(anchor,value);
      else anchor[name] = value;
    };
    if (meta.kind === 'select') {
      if (meta.indices.some(i => i >= anchor.options.length) || (!anchor.multiple && meta.indices.length > 1)) return {problem:'选项与录制时不一致'};
      if (!anchor.multiple) set('selectedIndex',meta.indices[0] ?? -1);
      else {
        const indices = new Set(meta.indices);
        for (const o of anchor.options) o.selected = indices.has(o.index);
      }
    } else if ('checked' in meta) set('checked',meta.checked);
    else if (meta.kind === 'range') set('value',String(meta.value));
    else {
      let value = meta.sample ?? 'x'.repeat(meta.length);
      if (placeholder && meta.kind === 'email') value = meta.length >= 6 ? 'x'.repeat(meta.length-5)+'@a.co' : value;
      if (placeholder && ['number','tel'].includes(meta.kind)) value = '1'.repeat(meta.length);
      if (placeholder && meta.kind === 'url') value = 'https://example.invalid/';
      if (meta.kind === 'contenteditable') anchor.textContent = value;
      else set('value',value);
      if ((anchor.isContentEditable ? anchor.textContent : anchor.value) !== value) return {problem:'字段未接受复演输入'};
    }
    anchor.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
    anchor.dispatchEvent(new Event('change',{bubbles:true,composed:true}));
    return placeholder ? {skip:'此步使用占位输入续演，未保存原文画面'} : {};
  }
  if (e.type !== 'activate' && e.type !== 'drag') return {problem:'缺少还原此手势的状态依据'};
  if (anchor.closest('input[type=file],a[download],a[target=_blank]')) return {problem:'此操作依赖外部文件或窗口'};
  const link = anchor.closest('a[href]');
  if (link && new URL(link.href,location.href).origin !== location.origin) return {problem:'此操作离开冻结的原型'};
  if (e.type === 'drag' && (!e.nextPageId || e.nextPageId === e.pageId) &&
      step.before && step.before === step.after && gestureState(anchor) === step.before) {
    return {};
  }
  if (e.type === 'drag' && (!step.dragTrace || ((!e.nextPageId || e.nextPageId === e.pageId) &&
      (!step.before || !step.after || step.before === step.after || gestureState(anchor) !== step.before)))) {
    return {problem:'缺少可核对的拖动起点或结果'};
  }
  if (e.type === 'activate' && e.via === 'keyboard') {
    if (typeof anchor.click !== 'function') return {problem:'无法激活键盘操作的控件'};
    anchor.focus({preventScroll:true}); anchor.click(); return {};
  }
  if (e.type === 'activate') {
    const hitEl = document.elementFromPoint(point[0], point[1]) || anchor;
    const pOpts = {bubbles:true,cancelable:true,composed:true,clientX:point[0],clientY:point[1],pointerId:1,pointerType:e.via==='mouse'?'mouse':'touch',isPrimary:true,button:0,buttons:1};
    hitEl.dispatchEvent(new PointerEvent('pointerdown', pOpts));
    hitEl.dispatchEvent(new MouseEvent('mousedown', pOpts));
    if (typeof anchor.focus === 'function') anchor.focus({preventScroll:true});
    hitEl.dispatchEvent(new PointerEvent('pointerup', {...pOpts, buttons:0}));
    hitEl.dispatchEvent(new MouseEvent('mouseup', {...pOpts, buttons:0}));
    if (typeof hitEl.click === 'function') hitEl.click();
    else if (typeof anchor.click === 'function') anchor.click();
    return {};
  }
  const start = step.dragTrace[0];
  const points = step.dragTrace.map(([x,y,t]) => [point[0]+(x-start[0])*innerWidth,point[1]+(y-start[1])*innerHeight,t]);
  if (points.some(([x,y]) => x < 0 || y < 0 || x >= innerWidth || y >= innerHeight)) return {problem:'拖动轨迹超出可核对的视口'};
  const pType = e.via === 'mouse' ? 'mouse' : 'touch';
  const startEl = document.elementFromPoint(points[0][0], points[0][1]) || anchor;
  const makeOpts = (x,y,buttons) => ({bubbles:true,cancelable:true,composed:true,clientX:x,clientY:y,pointerId:1,pointerType:pType,isPrimary:true,button:0,buttons});
  startEl.dispatchEvent(new PointerEvent('pointerdown', makeOpts(points[0][0], points[0][1], 1)));
  startEl.dispatchEvent(new MouseEvent('mousedown', makeOpts(points[0][0], points[0][1], 1)));
  for (let i = 1; i < points.length; i++) {
    const dt = Math.min(2000, Math.max(0, points[i][2] - points[i-1][2]));
    if (dt > 0) await pause(dt);
    const el = document.elementFromPoint(points[i][0], points[i][1]) || startEl;
    el.dispatchEvent(new PointerEvent('pointermove', makeOpts(points[i][0], points[i][1], 1)));
    el.dispatchEvent(new MouseEvent('mousemove', makeOpts(points[i][0], points[i][1], 1)));
  }
  const last = points[points.length - 1];
  const endEl = document.elementFromPoint(last[0], last[1]) || startEl;
  endEl.dispatchEvent(new PointerEvent('pointerup', makeOpts(last[0], last[1], 0)));
  endEl.dispatchEvent(new MouseEvent('mouseup', makeOpts(last[0], last[1], 0)));
  return {};
}
globalThis.replayMobileStep = (mode,event,step,next,wait) => mobilePageAction(mode,event,step,next,wait);
"""#

private let legacyScenes = [
    "sample-members": ("__SAMPLE_MEMBERS_REPLAY__", "成员权限管理")
]

private func replayWait(_ before: JSONObject?, _ after: JSONObject?) -> Int {
    guard let start = (before?["at"] as? NSNumber)?.doubleValue,
          let end = (after?["at"] as? NSNumber)?.doubleValue, (end - start).isFinite else { return 900 }
    return Int(min(10000, max(900, end - start + 800)))
}

private func settledRedirectIds(_ events: [JSONObject], _ index: Int, _ end: Int) -> [String] {
    guard events[index]["type"] as? String == "navigate",
          var previous = events[index]["nextPageId"] as? String, !previous.isEmpty else { return [] }
    var ids: [String] = []
    for i in (index + 1)..<min(index + 9,end) {
        let next = events[i]
        guard next["type"] as? String == "navigate", next["pageId"] as? String == previous,
              let id = next["nextPageId"] as? String, !id.isEmpty else { break }
        ids.append(id)
        previous = id
    }
    return ids
}

private func replaySize(_ event: JSONObject, legacyDevice device: JSONObject? = nil) -> CGSize? {
    let width = (event["viewportW"] as? NSNumber)?.doubleValue ?? (device?["viewportW"] as? NSNumber)?.doubleValue
    let height = (event["viewportH"] as? NSNumber)?.doubleValue ?? (device?["viewportH"] as? NSNumber)?.doubleValue
    let legacy = device != nil
    guard var width = width ?? (legacy ? 390 : nil), var height = height ?? (legacy ? 844 : nil) else { return nil }
    if legacy { width.round(); height.round() }
    let limit = legacy ? 4096.0 : 8192.0
    let area = Double((legacy ? 8 : 16) * 1024 * 1024)
    guard width.isFinite, height.isFinite, width.rounded() == width, height.rounded() == height,
          width >= 1, height >= 1, width <= limit, height <= limit, width * height <= area else { return nil }
    return CGSize(width: width, height: height)
}

private final class ReplaySessionResult {
    var frames: Set<Int>
    var hints: [Int: JSONObject] = [:]
    var issues: [Int: String] = [:]
    var diagnostics: [Int: JSONObject] = [:]
    var reasons: [String] = []
    var added = 0
    var addedPages = 0
    var failed = false
    var canceled = false

    init(frames: [Int], hints: [JSONObject], previousIssues: [JSONObject]) {
        self.frames = Set(frames)
        for hint in hints { if let index = hint["index"] as? Int { self.hints[index] = hint } }
        for span in previousIssues {
            guard let start = span["start"] as? Int, let end = span["end"] as? Int,
                  start <= end, let reason = span["reason"] as? String else { continue }
            for index in start...end { issues[index] = reason }
        }
    }

    func reject(_ range: Range<Int>, _ why: String, prerequisite: Bool = false, failed: Bool = false) {
        let message = "第 \(range.lowerBound + 1) 步：" + why
        if !reasons.contains(message) { reasons.append(message) }
        for index in range {
            if !frames.contains(index) { issues[index] = message }
            var replay: JSONObject
            if prerequisite { replay = ["status":"session_prerequisite","reason":why] }
            else if index == range.lowerBound { replay = ["status":"step_unreproducible","reason":why] }
            else { replay = ["status":"blocked_upstream","blockedByStep":range.lowerBound,"blockedReason":why] }
            diagnostics[index] = ["index":index,"replay":replay]
        }
        if failed { self.failed = true }
    }

    func verified(_ index: Int, reconstructed: Bool = false) {
        diagnostics[index] = ["index":index,"replay":["status":reconstructed ? "reconstructed" : "not_run"]]
        issues[index] = nil
    }

    func missingSpans(_ count: Int) -> [JSONObject] {
        var spans: [JSONObject] = []
        for i in 0..<count where !frames.contains(i) {
            guard let why = issues[i] else { continue }
            if let previous = spans.last, previous["end"] as? Int == i - 1, previous["reason"] as? String == why {
                spans[spans.count - 1]["end"] = i
            } else {
                spans.append(["start": i, "end": i, "reason": why])
            }
        }
        return spans
    }
}

@MainActor
final class ReplayEngine {
    private let store: StudioStore
    private let schemes: StudioSchemes
    private let scripts: URL
    private struct Entry {
        let ref: JSONObject
        let path: String
        let version: String
    }

    init(store: StudioStore, schemes: StudioSchemes, scripts: URL) {
        self.store = store; self.schemes = schemes; self.scripts = scripts
    }

    private func selectEntry(ref: JSONObject?, candidates: [JSONObject], report: JSONObject, raw: JSONObject?) throws -> Entry? {
        var matches: [Entry] = []
        var seen = Set<String>()
        for candidate in candidates {
            guard let version = candidate["versionId"] as? String, let entryID = candidate["entryId"] as? String else { continue }
            if let ref, ref["versionId"] as? String != version || ref["entryId"] as? String != entryID { continue }
            guard seen.insert(version + "/" + entryID).inserted,
                  let entry = try store.snapshotEntries(version).first(where: { $0["id"] as? String == entryID }),
                  let path = entry["path"] as? String else { continue }
            if let raw {
                let meta = raw["meta"] as? JSONObject ?? [:], id = meta["demoId"] as? String ?? ""
                guard let schema = raw["schemaVersion"] as? Int, (1...3).contains(schema),
                      let (_, name) = legacyScenes[id],
                      !((entry["surface"] as? String ?? "").localizedCaseInsensitiveContains("web")),
                      !((entry["surface"] as? String ?? "").contains("桌面")) else { continue }
                let aliases = name.isEmpty ? [] : [name, "移动端-" + name, "Demo · " + name]
                guard entryID == id || (!name.isEmpty && entryID == name) || aliases.contains(entry["title"] as? String ?? "") else { continue }
            } else if ref == nil {
                let title = (report["demoId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).precomposedStringWithCanonicalMapping
                guard !title.isEmpty, title != "本地 Demo",
                      title.range(of: #"^(index|main|app|home|demo|default)\.html?$"#, options: [.regularExpression, .caseInsensitive]) == nil else { continue }
                let names = [entryID, entry["title"] as? String ?? "", path, (path as NSString).lastPathComponent]
                guard names.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines).precomposedStringWithCanonicalMapping == title }) else { continue }
            }
            matches.append(Entry(ref: candidate, path: path, version: version))
        }
        return matches.count == 1 ? matches[0] : nil
    }

    private func saveFrame(_ id: String, _ index: Int, _ document: ReplayDocument, _ result: ReplaySessionResult,
                           captured: Data? = nil) async throws {
        guard !result.frames.contains(index) else { return }
        let image: Data
        if let captured { image = captured }
        else { image = try await document.guest.snapshotPNG() }
        if try store.writeFrame(id, index: index, data: image, reconstructed: true) {
            result.added += 1
            result.verified(index,reconstructed:true)
        }
        result.frames.insert(index)
    }

    private func replayEvents(id: String, events: [JSONObject], range: Range<Int>, entry: Entry,
                              trace: [Int:JSONObject], result: ReplaySessionResult) async throws {
        guard let size = replaySize(events[range.lowerBound]) else { result.reject(range, "第一步未记录可用的视口尺寸", prerequisite:true); return }
        let document = try ReplayDocument(schemes: schemes, scripts: scripts, version: entry.version, path: entry.path, size: size)
        defer { document.close() }
        try await document.load()
        let last = range.last(where: { index in
            !result.frames.contains(index) || (events[index]["view"] as? String == "演示页面" && events[index]["pageId"] == nil && result.hints[index] == nil)
        }) ?? range.lowerBound
        let playbackStart = ProcessInfo.processInfo.systemUptime
        for index in range.lowerBound...last {
            let event = events[index]
            guard let next = replaySize(event) else {
                result.reject(index..<range.upperBound, "无法匹配此步骤的录制视口尺寸")
                return
            }
            if next != document.size {
                do { try await document.resize(next) }
                catch { result.reject(index..<range.upperBound,"离屏视口未能切换到录制尺寸"); return }
            }
            let wantsHint = event["pageId"] == nil && event["view"] as? String == "演示页面" && result.hints[index] == nil
            let before = wantsHint ? (try? await document.call("return readStudioPage()")) as? JSONObject : nil
            let previous: JSONObject? = index > range.lowerBound ? events[index - 1] : nil
            let following: JSONObject? = index + 1 < range.upperBound ? events[index + 1] : nil
            let elapsed = (ProcessInfo.processInfo.systemUptime-playbackStart)*1000
            let recordedTime = (event["at"] as? Double ?? 0)-(events[range.lowerBound]["at"] as? Double ?? 0)-elapsed
            let wait = max(replayWait(previous,event),replayWait(event,following),Int(max(0,min(10000,recordedTime))))
            let burstSeconds = (max(0,min(99,event["repeatCount"] as? Int ?? 1)-1)*60 + 999)/1000
            var departureFrame: Data?
            var frameIssue: String?
            do {
                let evidence: Any
                if let step = trace[index], step["versionId"] as? String == entry.version { evidence = step }
                else { evidence = NSNull() }
                let outcome = try await document.call("return await replayStudioStep(event,wait,trace,redirectTargets)",
                    ["event":event,"wait":wait,"trace":evidence,"redirectTargets":settledRedirectIds(events,index,range.upperBound)],
                    seconds:UInt64(wait * 3 / 1000 + 4 + burstSeconds))
                let verification = outcome as? JSONObject
                if let destination = verification?["destination"] as? String {
                    // Read the departing pixels while the verified link is still on screen.
                    if !result.frames.contains(index) {
                        if let skip = verification?["skip"] as? String { frameIssue = skip }
                        else {
                            do { departureFrame = try await document.guest.snapshotPNG() }
                            catch { frameIssue = "离屏画面未能保存" }
                        }
                    }
                    guard try await document.followDocumentLink(destination,wait:wait,burstSeconds:burstSeconds) else {
                        result.reject(index..<range.upperBound,"操作后未进入对应的离线页面")
                        return
                    }
                } else if let skip = verification?["skip"] as? String {
                    if !result.frames.contains(index) { result.reject(index..<(index + 1), skip) }
                    else { result.verified(index) }
                    continue
                } else if (outcome as? String) != "" {
                    result.reject(index..<range.upperBound, outcome as? String ?? "无法核验操作结果")
                    return
                }
            } catch {
                result.reject(index..<range.upperBound, "离屏页面跳转或响应中断，无法核验后续状态")
                return
            }
            if var hint = before, hint["pageId"] is String, hint["view"] as? String != "演示页面" {
                hint["index"] = index; hint["pageOrigin"] = "inferred"
                if let after = (try? await document.call("return readStudioPage()")) as? JSONObject,
                   let nextID = after["pageId"] as? String, hint["pageId"] as? String != nextID {
                    hint["nextPageId"] = nextID; hint["nextView"] = after["view"]; hint["nextPageSource"] = after["pageSource"]
                }
                result.hints[index] = hint; result.addedPages += 1
            }
            result.verified(index)
            if let frameIssue {
                result.reject(index..<(index+1),frameIssue)
                continue
            }
            do { try await saveFrame(id,index,document,result,captured:departureFrame) }
            catch { result.reject(index..<(index+1),"离屏画面未能保存") }
        }
    }

    private func replayLegacy(id: String, raw: JSONObject, range: Range<Int>, entry: Entry, result: ReplaySessionResult) async throws {
        guard let steps = raw["events"] as? [JSONObject], range.upperBound <= steps.count,
              let meta = raw["meta"] as? JSONObject, let demoID = meta["demoId"] as? String, let (key, _) = legacyScenes[demoID],
              let last = range.last(where: { !result.frames.contains($0) }) else { return }
        let device = meta["deviceInfo"] as? JSONObject ?? [:]
        var document: ReplayDocument?, previousPage: String?
        defer { document?.close() }
        for index in range.lowerBound...last {
            let step = steps[index]
            guard let page = step["page"] as? JSONObject, let view = page["view"] as? String, !view.isEmpty,
                  (page["demoId"] as? String ?? demoID) == demoID, let size = replaySize(step, legacyDevice: device) else {
                result.reject(index..<(index + 1), "历史报告缺少可核验的页面或视口")
                previousPage = nil; continue
            }
            if document?.size != size {
                document?.close()
                document = try ReplayDocument(schemes: schemes, scripts: scripts, version: entry.version, path: entry.path, size: size)
                try await document?.load()
                guard try await document?.legacy("awaitHook", key) == true else {
                    result.reject(index..<range.upperBound, "此版本未提供历史场景回放接口。", prerequisite:true)
                    return
                }
                previousPage = nil
            }
            guard let document else { break }
            let rawTarget = step["target"] as? JSONObject ?? [:]
            var target: JSONObject = [:]
            for field in ["trackId", "testId", "ariaLabel", "text", "domPath"] {
                if let value = rawTarget[field] as? String, value.count <= 1024 { target[field] = value }
            }
            var event: JSONObject = ["type": step["type"] ?? "tap", "target": target]
            for field in ["x", "y", "scroll"] { event[field] = step[field] }
            let subState = page["subState"] as? JSONObject ?? [:]
            var valid = false
            if previousPage == view && subState.isEmpty {
                valid = try await document.legacy("inspectStep", ["event": event, "advance": false])
            }
            if !valid {
                var payload: JSONObject = ["view": view, "history": page["historySnapshot"] ?? []]
                payload["subState"] = page["subState"]
                if try await document.legacy("restore", ["key": key, "payload": payload]) {
                    valid = try await document.legacy("inspectStep", ["event": event, "advance": false])
                }
            }
            guard valid else {
                result.reject(index..<(index + 1), "历史页面中的操作目标或滚动终点无法核验")
                previousPage = nil
                continue
            }
            result.verified(index)
            if event["type"] as? String == "scroll" { try await Task.sleep(nanoseconds: 40_000_000) }
            try await saveFrame(id, index, document, result)
            previousPage = nil
            if index + 1 < range.upperBound, let next = steps[index + 1]["page"] as? JSONObject,
               next["view"] as? String == view, (next["subState"] as? JSONObject ?? [:]).isEmpty {
                event["value"] = (step["input"] as? JSONObject)?["value"]
                if try await document.legacy("inspectStep", ["event": event, "advance": true]) {
                    previousPage = view
                    try await Task.sleep(nanoseconds: 40_000_000)
                }
            }
        }
    }

    private func mobileWaitWindow(_ dt: Double?) -> Int {
        guard let dt, dt.isFinite else { return 1500 }
        return min(10000, max(1500, Int(dt.rounded()) + 800))
    }

    private func replayMobile(id: String, events: [JSONObject], range: Range<Int>, entry: Entry,
                              mobileTrace: JSONObject, result: ReplaySessionResult) async throws {
        let traceSteps = mobileTrace["steps"] as? [JSONObject] ?? []
        let details: [Int: JSONObject] = Dictionary(uniqueKeysWithValues: traceSteps.compactMap { s in
            (s["index"] as? Int).map { ($0, s) }
        })
        let device = mobileTrace["device"] as? JSONObject ?? [:]
        let defaultDPR = (device["dpr"] as? NSNumber)?.doubleValue ?? 2
        let last = range.last(where: { !result.frames.contains($0) }) ?? range.lowerBound
        var document: ReplayDocument?
        var gap: (start: Int, reason: String)?
        var lastRoute: String?
        defer { document?.close() }

        func reset(size: CGSize, route: String?) async throws -> ReplayDocument {
            document?.close()
            document = nil
            let nextDoc = try ReplayDocument(schemes: schemes, scripts: scripts, version: entry.version, path: entry.path, size: size, route: route)
            try await nextDoc.load()
            document = nextDoc
            return nextDoc
        }

        for index in range.lowerBound...last {
            let e = events[index]
            let step = details[index] ?? [:]
            let route = step["route"] as? String
            do {
                guard let size = replaySize(e) else {
                    if gap == nil { gap = (index, "录制视口不可用或超过单张参考图尺寸限制") }
                    continue
                }
                let dpr = (step["dpr"] as? NSNumber)?.doubleValue ?? defaultDPR
                guard Double(size.width) * Double(size.height) * dpr * dpr <= 40_000_000 else {
                    if gap == nil { gap = (index, "录制视口不可用或超过单张参考图尺寸限制") }
                    continue
                }
                if let activeGap = gap {
                    let boundary: JSONObject? = index > range.lowerBound ? events[index - 1] : nil
                    let ePageId = e["pageId"] as? String
                    guard let route, !route.isEmpty, route != lastRoute,
                          step["anchor"] != nil, let ePageId, !ePageId.isEmpty,
                          e["type"] as? String != "navigate",
                          boundary?["nextPageId"] as? String == ePageId,
                          boundary?["pageId"] as? String != ePageId else { continue }
                    let doc = try await reset(size: size, route: route)
                    let ok = (try? await doc.call("return await replayMobileStep('checkpoint',e,step,null,0)",
                                                  ["e": e, "step": step], seconds: 4)) as? Bool == true
                    guard ok else { continue }
                    result.reject(activeGap.start..<index, activeGap.reason)
                    gap = nil
                } else if document == nil {
                    _ = try await reset(size: size, route: nil)
                } else if document!.size != size {
                    try await document!.resize(size)
                }
                guard let doc = document else { continue }
                lastRoute = route
                let nextStep = details[index + 1]
                let nextEvent: JSONObject? = index + 1 < range.upperBound ? events[index + 1] : nil
                var nextPayload: Any = NSNull()
                if let nextStep, let nextEvent {
                    var nObj: JSONObject = ["view": nextEvent["view"] ?? ""]
                    if let pid = nextEvent["pageId"] { nObj["pageId"] = pid }
                    if let anc = nextStep["anchor"] { nObj["anchor"] = anc }
                    if let scr = nextStep["scroll"] { nObj["scroll"] = scr }
                    nextPayload = nObj
                }
                let prevAt = index > range.lowerBound ? (events[index - 1]["at"] as? Double) : nil
                let curAt = e["at"] as? Double
                let nextAt = nextEvent?["at"] as? Double
                let waitMs = mobileWaitWindow(curAt != nil && prevAt != nil ? curAt! - prevAt! : nil)
                let actionRaw = try await doc.call("return await replayMobileStep('apply',e,step,next,wait)",
                    ["e": e, "step": step, "next": nextPayload, "wait": waitMs], seconds: UInt64(waitMs / 1000 + 8))
                let action = actionRaw as? JSONObject ?? [:]
                if let problem = action["problem"] as? String, !problem.isEmpty {
                    if gap == nil { gap = (index, problem) }
                    continue
                }
                let type = e["type"] as? String ?? ""
                if ["drag","activate","input"].contains(type) {
                    let afterMs = mobileWaitWindow(nextAt != nil && curAt != nil ? nextAt! - curAt! : nil)
                    let afterProblem = try await doc.call("return await replayMobileStep('after',e,step,next,wait)",
                        ["e": e, "step": step, "next": nextPayload, "wait": afterMs], seconds: UInt64(afterMs / 1000 + 8)) as? String ?? ""
                    if !afterProblem.isEmpty {
                        if gap == nil { gap = (index, afterProblem) }
                        continue
                    }
                }
                if result.frames.contains(index) {
                    if let skip = action["skip"] as? String, !skip.isEmpty {
                        result.reject(index..<(index + 1), skip)
                    } else {
                        result.verified(index)
                    }
                    continue
                }
                let visualSkip: String
                if let s = action["skip"] as? String, !s.isEmpty {
                    visualSkip = s
                } else {
                    visualSkip = (try? await doc.call("return await replayMobileStep('visual',e,step,null,0)",
                        ["e": e, "step": step], seconds: 4)) as? String ?? ""
                }
                if !visualSkip.isEmpty {
                    result.reject(index..<(index + 1), visualSkip)
                    continue
                }
                result.verified(index)
                do { try await saveFrame(id, index, doc, result) }
                catch { result.reject(index..<(index + 1), "离屏画面未能保存") }
            } catch {
                if gap == nil { gap = (index, "移动端重演中断，无法核对此步状态") }
            }
        }
        if let activeGap = gap {
            result.reject(activeGap.start..<range.upperBound, activeGap.reason)
        }
    }

    func rebuild(_ ids: [String], automatic: Bool = false, chooseDemos: () async throws -> [JSONObject]?,
                 progress: (JSONObject) -> Void) async throws -> JSONObject? {
        var added = 0, addedPages = 0, skipped = 0, failed = 0, unavailable = 0, canceled = false, waitingForDemo = false
        var details: [JSONObject] = [], selected: [JSONObject]?, prompted = false
        for id in ids {
            func notify(_ state: String, _ detail: String) { progress(["task": "rebuild", "id": id, "state": state, "detail": detail]) }
            notify("running", "正在检查步骤画面")
            do {
                let saved = try store.openSession(id)
                guard let report = saved["report"] as? JSONObject, let events = report["events"] as? [JSONObject] else {
                    throw GuestFailure.message("访谈报告缺少步骤。")
                }
                let refs = saved["demos"] as? [JSONObject] ?? []
                let mobileTrace = saved["mobileTrace"] as? JSONObject
                let result = ReplaySessionResult(frames:saved["frames"] as? [Int] ?? [], hints:saved["pageHints"] as? [JSONObject] ?? [],
                    previousIssues:saved["replayIssues"] as? [JSONObject] ?? [])
                func needsWork(_ index: Int) -> Bool {
                    !result.frames.contains(index) || (events[index]["pageId"] == nil && events[index]["view"] as? String == "演示页面" && result.hints[index] == nil)
                }
                if !events.indices.contains(where: needsWork) { skipped += 1; notify("skipped", "画面已齐"); continue }
                let raw = try store.legacyReport(id)
                let trace: [Int:JSONObject] = mobileTrace != nil ? [:] : Dictionary(uniqueKeysWithValues: store.desktopReplayTrace(id,report:report).compactMap { step in
                    (step["index"] as? Int).map { ($0,step) }
                })
                var boundaries = events.indices.filter { i in
                    i == 0 || events[i]["type"] as? String == "switch" || events[i]["demoKey"] as? String != events[i-1]["demoKey"] as? String
                }
                boundaries.append(events.count)
                var association: JSONObject?
                for (start, end) in zip(boundaries, boundaries.dropFirst()) {
                    let range = start..<end
                    guard range.contains(where: needsWork) else { continue }
                    let key = events[start]["demoKey"] as? String
                    let ref = key.flatMap { key in refs.first { $0["id"] as? String == key } } ?? (key == nil && refs.count == 1 ? refs.first : nil)
                    var candidates: [JSONObject]
                    if let ref, ref["available"] as? Bool != false { candidates = [ref] }
                    else {
                        if automatic {
                            result.reject(range, "此设备缺少录制时的原型版本，请导入配套原型后补图。", prerequisite:true)
                            waitingForDemo = true
                            continue
                        }
                        if !prompted { selected = try await chooseDemos(); prompted = true }
                        guard let selected else { result.canceled = true; continue }
                        candidates = selected
                    }
                    guard let entry = try selectEntry(ref: ref, candidates: candidates, report: report, raw: raw) else {
                        result.reject(range, ref == nil ? "当前原型无法与报告入口唯一匹配。" : "所选 Demo 与录制时的版本或入口不一致。", prerequisite:true)
                        continue
                    }
                    let knownBefore = result.added + result.addedPages
                    notify("running", "正在核对第 \(start + 1)–\(end) 步")
                    do {
                        if let raw { try await replayLegacy(id: id, raw: raw, range: range, entry: entry, result: result) }
                        else if let mobileTrace { try await replayMobile(id: id, events: events, range: range, entry: entry, mobileTrace: mobileTrace, result: result) }
                        else { try await replayEvents(id: id, events: events, range:range,entry:entry,trace:trace,result:result) }
                    } catch {
                        let first = range.first { result.diagnostics[$0] == nil } ?? end
                        if first < end { result.reject(first..<end,"后台重演中断，无法核对此段画面。",prerequisite:first == start,failed:true) }
                    }
                    if ref == nil && knownBefore < result.added + result.addedPages { association = entry.ref }
                }
                if result.addedPages > 0 { try store.setPageHints(id, hints: result.hints.keys.sorted().compactMap { result.hints[$0] }) }
                if refs.isEmpty, let association {
                    try store.bindSession(id, roomId: saved["roomId"] as? String, demos: [association], provenance: "associated")
                }
                if !result.diagnostics.isEmpty {
                    try store.mergeFrameDiagnostics(id,updates:Array(result.diagnostics.values))
                    try store.setReplayIssues(id,issues:result.missingSpans(events.count))
                }
                let remaining = events.indices.filter { !result.frames.contains($0) }.count
                unavailable += remaining; added += result.added; addedPages += result.addedPages
                if result.failed { failed += 1 }
                canceled = canceled || result.canceled
                if !result.reasons.isEmpty { details.append(["title": saved["title"] ?? id, "reason": result.reasons.joined(separator: " ")]) }
                let status = result.failed ? "failed" : result.canceled ? "skipped" : remaining > 0 ? "partial" : "done"
                let message = result.canceled ? "已取消选择原型" : "补充 \(result.added) 张参考图，\(remaining) 步缺图。"
                notify(status, ([message] + result.reasons).joined(separator: " "))
            } catch {
                failed += 1; details.append(["title": id, "reason": error.localizedDescription]); notify("failed", error.localizedDescription)
            }
        }
        if canceled && added + addedPages + failed + skipped == 0 && details.isEmpty { return nil }
        var stats: JSONObject = ["addedFrames": added, "skipped": skipped, "failed": failed, "unavailable": unavailable, "details": details]
        if addedPages > 0 { stats["addedPages"] = addedPages }
        if canceled { stats["canceled"] = true }
        if waitingForDemo { stats["waitingForDemo"] = true }
        return stats
    }
}
