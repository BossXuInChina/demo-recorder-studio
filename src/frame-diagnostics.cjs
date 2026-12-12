'use strict';

const {captureDescriptions,formatFrameDiagnostic,publicReplayReason} = require('../ui/step-media.js');

const diagnosticsName = 'frame-diagnostics.json';
const replayStates = new Set(['not_run','step_unreproducible','blocked_upstream','session_prerequisite','reconstructed']);
const captureStates = new Set(Object.keys(captureDescriptions));
const cleanReason = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,270) : '';

function checkedDiagnostics(items,count) {
  if (!Array.isArray(items) || items.length > count) throw Error('步骤截图诊断无效。');
  const seen = new Set();
  return items.map(item => {
    const index = item?.index;
    if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index)) throw Error('截图诊断步骤编号无效。');
    seen.add(index);
    const step = {index};
    if (item.capture !== undefined) {
      if (!captureStates.has(item.capture?.status)) throw Error('现场截图状态无效。');
      step.capture = {status:item.capture.status};
    }
    if (item.replay !== undefined) {
      const {status,blockedByStep} = item.replay || {};
      if (!replayStates.has(status)) throw Error('后台补图状态无效。');
      step.replay = {status};
      if (status === 'reconstructed' && item.replay.estimatedBurstTiming === true) step.replay.estimatedBurstTiming = true;
      if (status === 'blocked_upstream') {
        if (!Number.isInteger(blockedByStep) || blockedByStep < 0 || blockedByStep >= index) throw Error('补图受阻步骤编号无效。');
        Object.assign(step.replay,{blockedByStep,blockedReason:cleanReason(item.replay.blockedReason)});
      } else if (['step_unreproducible','session_prerequisite'].includes(status)) {
        step.replay.reason = cleanReason(item.replay.reason);
      }
    }
    return step;
  }).sort((a,b) => a.index-b.index);
}

function legacyReplay(issue,index,chapterStart) {
  const match = /^第 (\d+) 步[：:]\s*(.*)$/.exec(issue.reason);
  const reason = match?.[2] || issue.reason;
  if (/原型版本|录制版本的 Demo|版本指纹|入口唯一匹配|历史场景回放接口|支持移动端重演|第一步未记录/.test(reason)) {
    return {status:'session_prerequisite',reason};
  }
  const blocker = Number(match?.[1])-1;
  if (Number.isInteger(blocker) && blocker >= chapterStart && blocker < index) {
    return {status:'blocked_upstream',blockedByStep:blocker,blockedReason:reason};
  }
  return {status:'step_unreproducible',reason};
}

function resolvedDiagnostics(events,frames,reconstructed,configured,issues = [],mobile = false) {
  const live = new Set(frames), reference = new Set(reconstructed), stored = new Map(configured.map(step => [step.index,step]));
  let chapterStart = 0;
  const chapters = events.map((event,index) => {
    if (index && (event.type === 'switch' || event.demoKey !== events[index-1].demoKey)) chapterStart = index;
    return chapterStart;
  });
  const legacyBlockers = new Map();
  for (const issue of issues) {
    const old = legacyReplay(issue,issue.start,chapters[issue.start]);
    if (old.status === 'blocked_upstream' && !legacyBlockers.has(old.blockedByStep)) {
      legacyBlockers.set(old.blockedByStep,{status:'step_unreproducible',reason:old.blockedReason});
    }
  }
  let cursor = 0;
  return events.map((_,index) => {
    while (cursor < issues.length && issues[cursor].end < index) cursor++;
    const step = stored.get(index);
    const captured = live.has(index) && !reference.has(index);
    const capture = captured ? 'captured' : step?.capture?.status;
    const issue = issues[cursor];
    let replay = step?.replay?.status === 'reconstructed' ? undefined : step?.replay;
    if (reference.has(index)) replay = step?.replay?.status === 'reconstructed' ? step.replay : {status:'reconstructed'};
    if (!replay && issue?.start <= index) replay = legacyReplay(issue,index,chapters[index]);
    if (!replay) replay = legacyBlockers.get(index);
    return {index,
      capture:{status:capture && (captured || capture !== 'captured') ? capture : mobile ? 'mobile_trace_only' : 'unknown_legacy'},
      replay:replay || {status:'not_run'}};
  });
}

// Portable copies omit arbitrary diagnostic text. Only built-in descriptions cross the share boundary.
function portableDiagnostics(steps,omitFrom = Infinity) {
  return steps.map(step => {
    const {index,capture,replay} = step;
    const out = {index,capture};
    if (index >= omitFrom) return out;
    if (replay.status === 'blocked_upstream') {
      const {blockedByStep,blockedReason} = replay;
      out.replay = {status:replay.status,blockedByStep,blockedReason:publicReplayReason(blockedReason)};
    } else out.replay = {...replay,...(replay.reason ? {reason:publicReplayReason(replay.reason)} : {})};
    return out;
  });
}

function markdownFrameNote(saved,index) {
  const frame = saved.frameDiagnostics?.[index];
  if (!frame) return '';
  if (Number.isInteger(saved.shareOmitFrom) && index >= saved.shareOmitFrom && saved.frames?.includes(index)) {
    return '分享时已隐藏可能含模拟输入的画面';
  }
  if (frame.replay?.status === 'reconstructed' && frame.replay.estimatedBurstTiming) return '重演参考图（点击间隔为估算值）';
  if (frame.capture.status === 'captured' || frame.replay?.status === 'reconstructed') return '';
  const diagnostic = {...frame,replay:{...frame.replay,reason:publicReplayReason(frame.replay?.reason),blockedReason:publicReplayReason(frame.replay?.blockedReason)}};
  return formatFrameDiagnostic(diagnostic).summary;
}

module.exports = {diagnosticsName,checkedDiagnostics,resolvedDiagnostics,portableDiagnostics,markdownFrameNote};
