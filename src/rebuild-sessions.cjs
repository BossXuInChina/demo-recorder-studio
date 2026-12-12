'use strict';
const {chooseLegacyEntry,rebuildLegacy} = require('./legacy-replay.cjs');
const {chooseEventEntry,rebuildEvents} = require('./event-replay.cjs');

// Each switch opens a fresh page. Returning to a previous Demo starts a new visit.
function chapters(events,demos) {
  const segments=[];
  for (const [index,event] of events.entries()) {
    if (!segments.length || event.type === 'switch' || event.demoKey !== events[index-1].demoKey) {
      const ref = event.demoKey ? demos.find(d => d.id === event.demoKey) : demos.length === 1 ? demos[0] : null;
      segments.push({ref,start:index,events:[]});
    }
    segments.at(-1).events.push(event);
  }
  return segments;
}

async function rebuildSessions({archive,ids,choosePackage,createView,workspaces,onProgress,automatic=false}) {
  const stats={addedFrames:0,skipped:0,failed:0,unavailable:0,details:[]};
  let selected;
  async function rebuildSession(id) {
    const notify = (state,detail) => onProgress?.({task:'rebuild',id,state,detail});
    notify('running','正在检查步骤画面');
    const {report,frames,reconstructed = [],title,demos = [],pageHints = [],replayIssues = [],roomId,mobileTrace} = await archive.open(id);
    const framed = new Set(frames), hints = new Map(pageHints.map(h => [h.index,h]));
    const needsHint = (e,i) => !!archive.setPageHints && !e.pageId && e.view === '演示页面' && !hints.has(i);
    if (report.events.length === frames.length && !report.events.some(needsHint)) {
      stats.skipped++; notify('skipped','画面已齐'); return;
    }
    const raw=await archive.legacy?.(id);
    const mobileSteps = mobileTrace && new Map(mobileTrace.steps.map(step => [step.index,step]));
    const desktopTrace = !mobileTrace && await archive.desktopReplayTrace?.(id,report);
    const desktopSteps = desktopTrace && new Map(desktopTrace.steps.map(step => [step.index,step]));
    const diagnostics = new Map(), issues = [], reasons = new Set();
    let needsAssociation, added = 0, failed = false, canceled = false;
    for (const {ref,start,events} of chapters(report.events,demos)) {
      const infer = !raw && events.some((e,i) => needsHint(e,start+i));
      const existing = new Set(events.flatMap((_,i) => framed.has(i+start) ? [i] : []));
      if (existing.size === events.length && !infer) continue;
      const issue = (first,last,why,status) => {
        // A recorded action with a saved image can still break the causal chain for a later step.
        const reason = '第 '+(start+first+1)+' 步：'+why;
        issues.push({start:start+first,end:start+last,reason});
        reasons.add(reason);
        const blocker = start+first;
        for (let i=blocker;i<=start+last;i++) {
          const replay = status === 'session_prerequisite' ? {status,reason:why} :
            i === blocker ? {status:'step_unreproducible',reason:why} :
            {status:'blocked_upstream',blockedByStep:blocker,blockedReason:why};
          diagnostics.set(i,{index:i,replay});
        }
      };
      let pack;
      try {
        if (ref && ref.available !== false && workspaces) pack = await workspaces.openPack(ref.versionId);
        else {
          if (automatic) {
            issue(0,events.length-1,'此设备缺少录制时的原型版本，请导入配套原型后补图。','session_prerequisite')
            stats.waitingForDemo = true
            continue
          }
          if (selected === undefined) selected = await choosePackage();
          if (!selected) { canceled = true; continue; }
          if (ref && !selected.demoRefs?.some(demo => demo.versionId === ref.versionId)) {
            issue(0,events.length-1,'所选 Demo 与录制时的版本指纹不一致。','session_prerequisite'); continue;
          }
          pack = selected;
        }
        const entry = ref ? pack.entries.find(e => e.id === ref.entryId) :
          raw ? chooseLegacyEntry(raw,pack.entries) : chooseEventEntry(report,pack.entries);
        if (!entry) { issue(0,events.length-1,'当前原型无法与报告「'+report.demoId+'」的入口唯一匹配。','session_prerequisite'); continue; }
        let verified = false;
        notify('running','正在核对第 '+(start+1)+'–'+(start+events.length)+' 步');
        const result=await (raw ? rebuildLegacy : rebuildEvents)({
          raw,mobileTrace,mobileSteps,desktopSteps,versionId:ref?.versionId,startIndex:start,report:{...report,events},pack,entry,verifiedEntry:!!ref,createView,existing,onIssue:issue,
          onVerified:i => diagnostics.set(start+i,{index:start+i,replay:{status:'not_run'}}),
          onPage:infer ? hint => {
            const index = start+hint.index;
            if (!hints.has(index)) { hints.set(index,{...hint,index}); stats.addedPages=(stats.addedPages || 0)+1; verified=true; }
          } : undefined,
          putFrame:async(i,bytes,estimatedBurstTiming = false) => {
            const stored=await archive.putReconstructedFrame(id,start+i,bytes);
            if (stored) {
              added++; stats.addedFrames++; verified=true; framed.add(start+i);
              diagnostics.set(start+i,{index:start+i,replay:{status:'reconstructed',...(estimatedBurstTiming ? {estimatedBurstTiming} : {})}});
            }
            return stored;
          }
        });
        if (result.reason && !issues.some(x => x.start >= start)) reasons.add(result.reason);
        if (!ref && verified && pack.demoRefs) needsAssociation = pack.demoRefs.find(d => d.entryId === entry.id);
      } catch (error) {
        failed = true;
        // Keep error paths and source data out of portable diagnostic records.
        const first=events.findIndex((_,i) => !diagnostics.has(start+i));
        if (first >= 0) issue(first,events.length-1,'后台重演中断，无法核对此段画面。',first === 0 ? 'session_prerequisite' : undefined);
        reasons.add('后台重演中断。'+error.message);
      } finally { if (pack && pack !== selected) await pack.dispose(); }
    }
    if (failed) stats.failed++;
    if (hints.size > pageHints.length) await archive.setPageHints(id,[...hints.values()]);
    if (needsAssociation && !demos.length) {
      await workspaces?.bindSession(id,roomId,[needsAssociation],'associated');
      await archive.refreshDemoNote?.(id).catch(() => {});
    }
    const available=new Set((await archive.open(id)).frames);
    if (diagnostics.size && archive.mergeDiagnostics) {
      // Replaying a prefix for a later gap must not revise the provenance of a previously saved reference.
      const prior = new Set(reconstructed);
      await archive.mergeDiagnostics(id,[...diagnostics.values()].filter(step => !prior.has(step.index)));
    }
    if (archive.setReplayIssues && diagnostics.size) {
      // Persist only unresolved spans. Preserve exact causes after retries and after a chapter switch.
      const relevant=[];
      let cursor=0, previous=0;
      for (let i=0;i<report.events.length;i++) {
        while (cursor < issues.length && issues[cursor].end < i) cursor++;
        const current=issues[cursor];
        if (available.has(i)) continue;
        while (previous < replayIssues.length && replayIssues[previous].end < i) previous++;
        const historical = replayIssues[previous];
        const why = current && current.start <= i ? current.reason :
          !diagnostics.has(i) && historical?.start <= i ? historical.reason : '';
        if (!why) continue;
        const last=relevant.at(-1);
        if (last && last.end === i-1 && last.reason === why) last.end=i;
        else relevant.push({start:i,end:i,reason:why});
      }
      await archive.setReplayIssues(id,relevant);
    }
    const remaining=report.events.length-available.size;
    stats.unavailable+=remaining;
    if (canceled) stats.canceled=true;
    const detail=[added ? '补充 '+added+' 张参考图' : '',remaining ? remaining+' 步缺图' : '', canceled ? '已取消选择原型' : '', ...reasons].filter(Boolean).join(' · ');
    if (reasons.size) stats.details.push({title,reason:[...reasons].join(' ')});
    notify(failed?'failed':remaining?'partial':canceled?'skipped':'done',detail || '已完成');
  }
  try {
    for (const id of ids) {
      try { await rebuildSession(id); }
      catch (error) { stats.failed++;stats.details.push({title:id,reason:error.message}); onProgress?.({task:'rebuild',id,state:'failed',detail:error.message}); }
    }
  } finally { await selected?.dispose(); }
  return stats.canceled && !stats.addedFrames && !stats.addedPages && !stats.failed && !stats.skipped && !stats.details.length ? null : stats;
}
module.exports={rebuildSessions};
