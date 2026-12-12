'use strict';

function eventMillis(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function playbackDelay(current, next, mode) {
  const delta = eventMillis(next?.at) - eventMillis(current?.at);
  if (mode === 'quick' || !Number.isFinite(delta) || delta < 0) return 1800;
  const speed = ['2','4'].includes(mode) ? Number(mode) : 1;
  return Math.max(0,delta-(next?.backgroundMs || 0)) / speed;
}

function scrollDescription(event) {
  if (event.type !== 'scroll') return '';
  const axes = [[event.deltaX,'左','右'],[event.deltaY,'上','下']];
  const distances = axes.filter(([n]) => Number.isFinite(n) && n !== 0);
  return distances.map(([n,negative,positive]) =>
    '向'+(n < 0 ? negative : positive)+' '+Number(Math.abs(n).toFixed(2))+' px'
  ).join(' · ');
}

function scrollBadgeDescription(event) {
  const description = scrollDescription(event);
  if (!description) return '';
  const x = Number.isFinite(event.deltaX) ? event.deltaX : 0;
  const y = Number.isFinite(event.deltaY) ? event.deltaY : 0;
  const arrow = Math.abs(x) > Math.abs(y) ? (x < 0 ? '←' : '→') : (y < 0 ? '↑' : '↓');
  return arrow + ' ' + description;
}

function gestureDescription(event) {
  if (event.type === 'scroll') return scrollDescription(event);
  if (event.type === 'zoom' && Number.isFinite(event.zoomFrom) && Number.isFinite(event.zoomTo)) {
    return '缩放 '+Math.round(event.zoomFrom*100)+'% → '+Math.round(event.zoomTo*100)+'%';
  }
  if (event.type === 'drag' && [event.x,event.y,event.endX,event.endY].every(Number.isFinite)) {
    const point = (x,y) => '('+Math.round(x)+', '+Math.round(y)+')';
    return '拖动 '+point(event.x,event.y)+' → '+point(event.endX,event.endY)+' px';
  }
  return '';
}

function stepResult(event) {
  return event.type === 'keydown' && event.result === '键盘操作' ? '' : event.result || '';
}

function stepFrameOrigin(report, reconstructed, diagnostic, compact = false) {
  if (reconstructed && diagnostic?.replay?.estimatedBurstTiming === true) return '重演参考图（点击间隔为估算值）';
  if (compact) return reconstructed ? '重演参考图' : '';
  if (reconstructed) return '根据操作重演的参考图';
  if (report.origin === 'recorded' || (report.phase === 'stopped' && !report.origin)) return '录制现场截图';
  return report.origin === 'imported' ? '历史步骤截图' : '步骤截图';
}

function replayIssueAt(issues,index) {
  if (!Array.isArray(issues)) return '';
  const reasons = issues.filter(issue => issue && index >= issue.start && index <= issue.end && typeof issue.reason === 'string')
    .map(issue => issue.reason.trim()).filter(Boolean);
  return [...new Set(reasons)].join(' ');
}

const captureDescriptions = Object.freeze({
  captured: '已保存现场截图',
  interrupted: '快速连操打断了截图等待，未拍到当步画面',
  navigating: '页面正在跳转，未能取得当步稳定画面',
  superseded: '截图返回前已发生新操作，为避免错帧已丢弃',
  queue_full: '连续操作过密，截图队列已满',
  empty_or_failed: '录制视图未返回有效画面或未能保存截图',
  drain_timeout: '结束录制时，该步截图等待超时',
  mobile_trace_only: '手机录制仅保存操作轨迹',
  imported_without_frame: '导入的归档或报告未附带此步截图',
  unknown_legacy: '历史记录未注明原因',
});

function publicReplayReason(reason) {
  if (!reason) return '';
  const known = [
    [/输入原文|未记录的输入|私密字段|密码|隐私输入/,'缺少录制时的输入'],
    [/连点重演结果未核实.*点击间隔为估算值/,'连点重演结果未核实（点击间隔为估算值）'],
    [/连点重演结果未核实/,'连点重演结果未核实'],
    [/可操作控件|操作目标|控件/,'未能确认原操作控件'],
    [/滚动区域|滚动位置|滚动距离/,'未能核验滚动位置'],
    [/页面元素没有可独立核验/,'页面元素的操作结果无法核验'],
    [/手势|键盘/,'缺少可核验的手势轨迹'],
    [/视口|画面尺寸/,'未能核对录制视口'],
    [/版本指纹|版本或入口不一致/,'原型版本或入口不一致'],
    [/原型版本|入口唯一匹配/,'缺少可匹配的原型版本'],
    [/支持移动端重演/,'需要支持移动端重演的版本'],
    [/画面未能保存|没有取得离屏画面/,'未取得可保存的重演画面'],
  ];
  return known.find(([pattern,description]) => reason === description || pattern.test(reason))?.[1] || '未能核对页面状态或操作结果';
}

function formatFrameDiagnostic(diagnostic = {}, publicSummary = false) {
  const status = diagnostic.capture?.status || 'unknown_legacy';
  const capture = captureDescriptions[status] || captureDescriptions.unknown_legacy;
  const replay = diagnostic.replay || {status:'not_run'};
  const reason = replay.reason ? '（'+replay.reason+'）' : '';
  const compactReason = publicSummary ? publicReplayReason(replay.reason) : replay.reason;
  const shortReason = compactReason ? '（'+compactReason+'）' : '';
  const blocker = Number.isInteger(replay.blockedByStep) ? replay.blockedByStep+1 : 0;
  const timingNote = replay.estimatedBurstTiming === true ? '（点击间隔为估算值）' : '';
  const explanations = {
    not_run:'尚未运行后台补图',
    step_unreproducible:'本步无法还原'+reason,
    blocked_upstream:'重演到第 '+blocker+' 步时受阻'+(replay.blockedReason ? '（'+replay.blockedReason+'）' : '')+'，尚未执行到本步',
    session_prerequisite:'会话补图前置条件未满足'+reason,
    reconstructed:'已补出重演参考图'+timingNote,
  };
  const shortCapture = {
    captured:'已保存现场图',interrupted:'快速连操打断',navigating:'页面跳转',superseded:'新操作先发生',
    queue_full:'截图队列已满',empty_or_failed:'画面无效或保存失败',drain_timeout:'截图等待超时',
    mobile_trace_only:'手机仅录轨迹',imported_without_frame:'归档未附图',unknown_legacy:'原记录未注明原因',
  }[status] || '原记录未注明原因';
  const shortReplay = {
    not_run:'尚未补图',step_unreproducible:'本步无法还原'+shortReason,blocked_upstream:'补图止于第 '+blocker+' 步（前序重演受阻，未能继续补到本步）',
    session_prerequisite:compactReason || '补图前置条件未满足',reconstructed:'已有重演参考图'+timingNote,
  }[replay.status] || '尚未补图';
  return {capture,replay:explanations[replay.status] || explanations.not_run,blocker:replay.status === 'blocked_upstream' ? blocker : 0,
    summary:(status === 'captured' ? shortCapture : '本步无现场图（'+shortCapture+'）')+'；'+shortReplay};
}

function stepFrameDiagnostic(report,index) {
  const step = report.frameDiagnostics?.[index];
  if (step?.index === index) return step;
  const old = replayIssueAt(report.replayIssues,index);
  return {index,capture:{status:'unknown_legacy'},replay:old ? {status:'step_unreproducible',reason:old} : {status:'not_run'}};
}

function precedingChapterFrame(report,frames,index) {
  const events = report.events;
  const omitFrom = Number.isInteger(report.shareOmitFrom) ? report.shareOmitFrom : Infinity;
  for (let i=index-1;i>=0;i--) {
    if (events[i+1].type === 'switch' || events[i+1].demoKey !== events[i].demoKey) break;
    if (i < omitFrom && frames.has(i)) return i;
  }
  return null;
}

async function stepFrameSource(api,id,index,reconstructed,width = 0) {
  if (api.frameURL) return {src:api.frameURL(id,index,width,reconstructed),reconstructed};
  const frame = await api.loadFrame(id,index,true);
  const src = typeof frame === 'string' ? frame : frame?.src;
  if (typeof src !== 'string' || !src.startsWith('data:image/png;base64,')) throw Error('无法读取步骤截图');
  return {src,reconstructed:typeof frame === 'string' ? reconstructed : frame.reconstructed};
}

function unknownStepPage(event) {
  return !event.view || ['演示页面','历史页面','未标记页面','页面未识别'].includes(event.view);
}

// The SVG and the image both use centered "contain" sizing. A cropped legacy
// screenshot has no verified coordinate origin, so show only its caption.
function normalizedStepGesture(event,aspect) {
  const {viewportW:w,viewportH:h,x,y,endX,endY} = event;
  const valid = (a,b) => Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0 && a <= w && b <= h;
  if (!Number.isFinite(w) || !Number.isFinite(h) || !(w > 0 && h > 0) || event.via === 'keyboard' ||
      !valid(x,y) || !['activate','tap','click','drag'].includes(event.type) ||
      !Number.isFinite(aspect) || Math.abs(aspect/(w/h)-1) > .04) return null;
  return {point:[x/w,y/h],end:event.type === 'drag' && valid(endX,endY) ? [endX/w,endY/h] : null};
}

function drawStepGesture(svg,image,event,options = {}) {
  svg.setAttribute('hidden','');
  svg.replaceChildren();
  const gesture = normalizedStepGesture(event,image.naturalWidth/image.naturalHeight);
  if (!gesture) return;
  const el = (tag,attrs) => {
    const child = document.createElementNS('http://www.w3.org/2000/svg',tag);
    for (const [name,value] of Object.entries(attrs)) child.setAttribute(name,value);
    return child;
  };
  const {x,y,endX,endY,viewportW:w,viewportH:h} = event;
  const r = Math.max(10,Math.min(w,h)*.026);
  svg.setAttribute('viewBox','0 0 '+w+' '+h);
  if (gesture.end) {
    const length = Math.hypot(endX-x,endY-y);
    if (length) {
      const dx = (endX-x)/length, dy = (endY-y)/length;
      const head = Math.min(r*2,length*.45);
      const bx = endX-head*dx, by = endY-head*dy;
      const line = {x1:x,y1:y,x2:endX,y2:endY};
      const arrow = {d:'M'+(bx-head*.5*dy)+' '+(by+head*.5*dx)+' L'+endX+' '+endY+' L'+(bx+head*.5*dy)+' '+(by-head*.5*dx)};
      svg.append(el('line',{...line,class:'gesture-line-halo'}), el('path',{...arrow,class:'gesture-line-halo'}),
        el('line',{...line,class:'gesture-line'}), el('path',{...arrow,class:'gesture-arrow'}));
    }
  }
  const circle = (className, radius = r) => el('circle',{cx:x,cy:y,r:radius,class:className});
  if (options.animate !== false) {
    svg.append(circle('gesture-ripple'),circle('gesture-ripple-2'),circle('gesture-pulse',r*1.15));
  }
  svg.append(circle('gesture-halo'),circle('gesture-point'),circle('gesture-core',r*.34));
  svg.removeAttribute('hidden');
}

if (typeof module === 'object' && module.exports) {
  module.exports = {playbackDelay,scrollDescription,gestureDescription,stepResult,replayIssueAt,unknownStepPage,normalizedStepGesture,captureDescriptions,formatFrameDiagnostic,publicReplayReason,stepFrameDiagnostic,precedingChapterFrame,stepFrameSource};
}
