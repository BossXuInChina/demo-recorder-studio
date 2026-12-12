'use strict';

const path = require('node:path');
const {readPageIdentity} = require('../shared/recorder-core.js');
const {desktopLocator} = require('../shared/desktop-recorder.js');
const {createDesktopReplay} = require('../shared/desktop-replay.js');
const {rebuildMobile} = require('./mobile-replay.cjs');
const {burstDuration} = createDesktopReplay();
const replayScript = '('+createDesktopReplay.toString()+')().replayStep';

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
      let estimatedBurstTiming = false;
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
        const burstBudget = burstDuration(e);
        const privateStep = desktopSteps?.get(startIndex+i);
        const trace = privateStep?.versionId === versionId ? privateStep : null;
        const script = replayScript+'(JSON.parse('+payload+'),'+identityScript+
          ',globalThis.studioReplayState ??= {},'+waitMs+','+JSON.stringify(trace || null)+','+locatorScript+
          ','+JSON.stringify(settledRedirectIds(events,i))+')';
        try {
          const outcome = await timeout(evaluate(script),waitMs*3+3000+burstBudget);
          estimatedBurstTiming = outcome?.estimatedBurstTiming === true;
          if (typeof outcome === 'string') problem = outcome;
          else if (typeof outcome?.destination === 'string') {
            // Read the departing pixels while the verified link is still on screen.
            if (!existing.has(i)) departureFrame = outcome.skip ? {issue:outcome.skip} : await captureFrame();
            if (!await followDocumentLink(evaluate,outcome.destination,waitMs,burstBudget)) problem = '操作后未进入对应的离线页面';
          }
          else if (typeof outcome?.skip === 'string') skip = outcome.skip;
          else if (outcome?.verified !== true) problem = '无法核验操作结果';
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
        if (await putFrame(i,png,estimatedBurstTiming) !== false) { result.addedFrames++; result.unavailable--; }
      } catch { result.reason = '第 '+(i+1)+' 步的离屏画面未能保存'; onIssue?.(i,i,'离屏画面未能保存'); }
    }
    return result;
  } finally { await context.dispose(); }
}

module.exports = {chooseEventEntry,rebuildEvents};
