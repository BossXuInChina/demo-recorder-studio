// Event and target validation from src/event-replay.cjs, private WKContentWorld.
async function replayStep(e,readPage) {
  const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
  const legacyView = () => document.querySelector('[data-recorder-view]')?.getAttribute('data-recorder-view') || '演示页面';
  if (innerWidth !== e.viewportW || innerHeight !== e.viewportH) return '离屏视口与录制尺寸不一致';
  const view = () => e.pageId ? readPage().view : legacyView();
  if (e.type === 'switch') return e.pageId && readPage().pageId !== e.pageId ? '切换后的页面与录制时不一致' : '';
  if (e.type === 'navigate') {
    if (e.nextPageId && readPage().pageId === e.nextPageId) return '';
    return '无法独立复现这次页面导航';
  }
  if (e.pageId ? readPage().pageId !== e.pageId : e.view !== '演示页面' && view() !== e.view) return '原型未能核对报告中的页面名，无法继续推演该场景';
  if (e.type === 'zoom') return '原型的缩放结果无法根据手势独立复现'
  if (e.type === 'input') return '报告只记录了字段被修改，没有保存输入原文';
  if (e.type !== 'scroll' && e.type !== 'activate') return '缺少还原此类手势所需的完整轨迹';

  const visible = el => {
    if (!el?.isConnected || (el.checkVisibility && !el.checkVisibility({opacityProperty:true,visibilityProperty:true}))) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
      rect.left < innerWidth && rect.top < innerHeight;
  };
  if (e.type === 'scroll') {
    const dx = e.deltaX ?? 0, dy = e.deltaY ?? 0;
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) return '报告缺少滚动距离';
    let candidate;
    if (e.target === '页面') candidate = document.scrollingElement;
    else if (e.target === '滚动区域') {
      const candidates = [...document.querySelectorAll('body *')].filter(el => {
        if (el === document.scrollingElement || !visible(el)) return false;
        const style = getComputedStyle(el);
        const fits = (delta,start,maximum,overflow) => !delta || (/^(scroll|auto|overlay)$/.test(overflow) &&
          maximum > 0 && start + delta >= -1 && start + delta <= maximum + 1);
        return fits(dx,el.scrollLeft,el.scrollWidth-el.clientWidth,style.overflowX) &&
          fits(dy,el.scrollTop,el.scrollHeight-el.clientHeight,style.overflowY);
      });
      if (candidates.length === 1) candidate = candidates[0];
    }
    if (!candidate) return '无法从滚动距离唯一确定原操作的滚动区域';
    const x = candidate.scrollLeft + dx, y = candidate.scrollTop + dy;
    candidate.scrollTo({left:x,top:y,behavior:'instant'});
    await pause(100);
    return Math.abs(candidate.scrollLeft-x) <= 1 && Math.abs(candidate.scrollTop-y) <= 1 ? '' : '当前滚动位置无法与原动作对齐';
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
  const reject = '记录的位置或名称没有命中相符的可操作控件';
  let target;
  const hasPoint = Number.isFinite(e.x) && Number.isFinite(e.y);
  if (hasPoint && e.x >= 0 && e.x < innerWidth && e.y >= 0 && e.y < innerHeight) {
    // A Vue transition can briefly expose a different layer at exactly the same point.
    // Wait for the same interactive control in two samples before applying this action once.
    let previous = null;
    for (let attempt=0; attempt<12; attempt++) {
      const candidate = document.elementFromPoint(e.x,e.y)?.closest(selector);
      if (candidate && visible(candidate) && hasName(candidate)) {
        if (candidate === previous) { target = candidate; break; }
        previous = candidate;
      } else previous = null;
      if (attempt < 11) await pause(60);
    }
  } else if (!hasPoint && e.via === 'keyboard' && !generic.has(e.target)) {
    const found = [...document.querySelectorAll(selector)].filter(el => visible(el) && hasName(el));
    if (found.length === 1) {
      const rect = found[0].getBoundingClientRect();
      if (found[0].contains(document.elementFromPoint((Math.max(rect.left,0)+Math.min(innerWidth,rect.right))/2,
        (Math.max(rect.top,0)+Math.min(innerHeight,rect.bottom))/2))) target = found[0];
    }
  }
  if (!visible(target) || !hasName(target) || target.matches(':disabled,[aria-disabled=true]') || typeof target.click !== 'function') return reject;
  if (target.closest('[inert]') || target.matches('input[type=file],a[download],a[target=_blank]')) return '该控件依赖外部窗口或本地文件';
  if (target.matches('a[href]')) {
    const link = new URL(target.href,location.href);
    if (link.protocol !== location.protocol || link.host !== location.host) return '该步骤将离开当前离线 Demo';
  }
  target.focus({preventScroll:true});
  target.click();
  await pause(140);
  if (e.nextPageId) {
    for (let attempt=0; attempt<6; attempt++) {
      if (readPage().pageId === e.nextPageId) return '';
      await pause(90);
    }
    return '操作后页面与报告不一致';
  }
  if (!e.result) return '';
  if (e.result.startsWith('进入')) return view() === e.result.slice(2) ? '' : '操作后页面与报告不一致';
  const checks = {
    '已展开':[['aria-expanded','true']],'已收起':[['aria-expanded','false']],
    '已选中':[['aria-pressed','true'],['aria-selected','true']],'已取消选中':[['aria-pressed','false'],['aria-selected','false']],
  };
  const attrs = checks[e.result];
  if (!attrs) return '报告中的操作结果无法独立核验';
  for (let attempt=0; attempt<4; attempt++) {
    const node = target.isConnected ? target : hasPoint ? document.elementFromPoint(e.x,e.y)?.closest(selector) : null;
    if (node && (node === target || hasName(node)) && attrs.some(([attr,value]) => node.getAttribute(attr) === value)) return '';
    if (attempt < 3) await pause(80);
  }
  return '重演后的展开或选中状态与原报告不一致';
}
globalThis.replayStudioStep = event => replayStep(event, globalThis.readStudioPage);
