'use strict';

// A report owns its step selection. Loading a frame must never change the live Demo.
function createStepPlayer({api, byId, node, eventText, eventTime, onStep, onRebuild, onExportPanoramic, getSessionJob, onReturn}) {
  const paneButtons = [...document.querySelectorAll('[data-report-pane]')];
  const image = byId('step-image');
  const overlay = byId('gesture-overlay');
  const stage = image.parentElement;
  const viewer = byId('frame-viewer');
  const viewerArea = byId('viewer-area');
  let report = null;
  let key = '';
  let pane = 'details';
  let step = 0;
  let frameSet = new Set();
  let references = new Set();
  let frameKey = '';
  let generation = 0;
  let playTimer = 0;
  let feedbackTimer = 0;
  let loadingTimer = 0;
  let noticeTimer = 0;
  let playing = false;
  let active = false;
  let loadingFrame = false;
  let progress = 0;
  let since = 0;
  let returnOrigin = null;
  let speedNotice = '';
  let contextGeneration = 0;
  let contextIndex = null;
  let blockerIndex = null;
  const decoded = new Map();
  const diagnosticCard = byId('frame-diagnostics');
  const contextToggle = byId('frame-context-toggle');
  const contextPanel = byId('frame-context-preview');
  const contextCaption = byId('frame-context-caption');
  const contextImage = byId('frame-context-image');
  const jump = byId('frame-jump-blocker');
  const speed = byId('playback-speed');
  const viewerSpeed = byId('viewer-speed');
  viewerSpeed.replaceChildren(...Array.from(speed.options, option => option.cloneNode(true)));
  const playButtons = [byId('play-steps'),byId('viewer-play')];
  const gallery = createStepGallery({api,byId,node,eventText,eventTime,select});
  const flow = createFlowMap({api,root:byId('flow-view'),select,eventTime,onExportPanoramic});
  const panoramic = createPanoramicView({api,root:byId('panoramic-view'),onRebuild:onRebuild && rebuild,onExportPanoramic});

  function speedLabel(value) {
    if (value === 'quick') return '快速浏览 · 每步 1.8 秒';
    return '原始间隔 · ' + value + '×';
  }

  function updatePlaybackFeedback() {
    const wrap = byId('playback-progress');
    const text = byId('playback-feedback');
    const bar = byId('playback-bar-fill');
    if (!wrap || !report) return;
    if (playing && active) {
      const hasNext = step < report.events.length - 1;
      const delay = hasNext ? playbackDelay(report.events[step], report.events[step + 1], speed.value) : 0;
      const elapsed = progress + (loadingFrame ? 0 : Math.max(0, performance.now() - since));
      const remaining = Math.max(0, delay - elapsed);
      const pct = delay > 0 ? Math.min(100, Math.round((elapsed / delay) * 100)) : 100;
      const modeText = speed.value === 'quick' ? '快速浏览中（每步 1.8 秒）' : '按步骤截图播放中 · ' + speed.value + '× 原间隔';
      text.textContent = loadingFrame
        ? modeText + ' · 正在读取画面…'
        : hasNext
          ? modeText + ' · 距下一步 ' + (remaining >= 1000 ? (remaining / 1000).toFixed(1) + ' 秒' : Math.round(remaining) + ' ms')
          : modeText + ' · 已到末步';
      bar.style.width = pct + '%';
      wrap.hidden = false;
      return;
    }
    if (speedNotice) {
      text.textContent = speedNotice;
      bar.style.width = '0%';
      wrap.hidden = false;
      return;
    }
    wrap.hidden = true;
  }

  function stopFeedbackLoop() {
    clearInterval(feedbackTimer);
    feedbackTimer = 0;
  }

  function startFeedbackLoop() {
    stopFeedbackLoop();
    updatePlaybackFeedback();
    feedbackTimer = setInterval(updatePlaybackFeedback, 100);
  }

  function pause() {
    if (playing && !loadingFrame) progress += Math.max(0,performance.now()-since);
    playing = false;
    clearTimeout(playTimer);
    stopFeedbackLoop();
    for (const button of playButtons) button.textContent = '播放';
    updatePlaybackFeedback();
  }

  function scheduleNext() {
    clearTimeout(playTimer);
    if (!playing || !active || loadingFrame) { updatePlaybackFeedback(); return; }
    if (step >= report.events.length - 1) return pause();
    const delay = playbackDelay(report.events[step],report.events[step+1],speed.value);
    const remaining = Math.max(0,delay-progress-(performance.now()-since));
    updatePlaybackFeedback();
    playTimer = remaining > 2147483647
      ? setTimeout(scheduleNext,2147483647)
      : setTimeout(() => select(step + 1,false,'replay'),remaining);
  }

  function updateRebuildButtons() {
    if (!report) return;
    const allowed = !!(onRebuild && report?.archiveId);
    const current = byId('frame-rebuild');
    const all = byId('gallery-rebuild');
    current.hidden = !allowed || !report.events.length || frameSet.has(step);
    all.hidden = !allowed || frameSet.size >= report.events.length;
    const jobInfo = getSessionJob ? getSessionJob(report.archiveId) : null;
    const ownRunning = jobInfo?.state === 'running' || jobInfo?.state === 'queued';
    const anyRunning = !!jobInfo?.otherRunning;
    const isLongshot = jobInfo?.task === 'longshot';
    current.disabled = all.disabled = ownRunning || anyRunning;
    current.textContent = all.textContent = ownRunning && !isLongshot ? '正在后台补图…' : '后台补图';
    flow.setJobBusy?.(ownRunning || anyRunning);
    panoramic.setJobBusy(ownRunning || anyRunning);
    const status = byId('report-rebuild-status');
    const message = ownRunning
      ? (jobInfo.detail ? (isLongshot ? '正在导出长图：' : '正在按操作重演补图：') + jobInfo.detail : (isLongshot ? '正在导出本次访谈长图…' : '正在为本次访谈按操作后台重演补图…'))
      : (jobInfo?.message || '');
    if (status.textContent !== message) status.textContent = message;
    status.dataset.tone = ownRunning ? 'running' : (jobInfo?.state || '');
    status.hidden = !message;
  }

  async function rebuild() {
    if (!active || !report?.archiveId || !onRebuild) return;
    const id = report.archiveId;
    pause();
    await onRebuild(id, report.sessionTitle || report.title || '当前访谈');
    if (active) updateRebuildButtons();
  }

  function setActualSize(actual) {
    byId('frame-size').setAttribute('aria-pressed',String(actual));
    byId('frame-size').textContent = actual ? '适合窗口' : '原始尺寸';
    resizeStage(actual ? image : null);
    viewerArea.scrollTop = viewerArea.scrollLeft = 0;
  }

  function resizeStage(source) {
    stage.style.width = source ? source.naturalWidth+'px' : '';
    stage.style.height = source ? source.naturalHeight+'px' : '';
  }

  function restoreFrame() {
    if (viewer.open || stage.parentElement !== viewerArea) return;
    setActualSize(false);
    const playerSection = byId('step-player');
    const context = byId('player-context');
    if (context && context.parentElement === playerSection) context.after(stage);
    else playerSection.prepend(stage);
    if (active && !byId('expand-frame').hidden) byId('expand-frame').focus({preventScroll:true});
  }

  function closeViewer() {
    if (viewer.open) viewer.close();
    restoreFrame();
  }

  function openViewer() {
    if (!active || !report?.events.length || viewer.open) return;
    viewerArea.append(stage);
    setActualSize(false);
    viewer.showModal();
    renderControls();
    byId('close-frame').focus({preventScroll:true});
  }

  function syncViewerFrame() {
    const origin = byId('frame-origin');
    const viewerOrigin = byId('viewer-origin');
    viewerOrigin.hidden = origin.hidden;
    viewerOrigin.textContent = origin.hidden ? '' : origin.textContent;
    viewerOrigin.dataset.origin = origin.dataset.origin || '';
    byId('frame-size').disabled = image.hidden;
  }

  function closeContext() {
    contextGeneration++;
    contextPanel.hidden = true;
    contextImage.replaceChildren();
    contextToggle.setAttribute('aria-expanded','false');
    contextToggle.textContent = '查看上一张可用画面';
  }

  function showMessage(text,isMissing = false) {
    closeContext();
    byId('expand-frame').hidden = !report?.events.length || (!isMissing && !active);
    byId('frame-origin').hidden = true;
    byId('step-scroll-badge').hidden = true;
    image.hidden = true;
    image.removeAttribute('src');
    overlay.setAttribute('hidden','');
    if (viewer.open) {
      setActualSize(false);
      syncViewerFrame();
    }
    diagnosticCard.hidden = !isMissing;
    const message = byId('frame-message');
    message.hidden = !text;
    message.textContent = text;
    if (!isMissing) return;
    const info = formatFrameDiagnostic(stepFrameDiagnostic(report,step));
    byId('frame-step-status').textContent = '第 '+(step+1)+' 步 · 已保留用户操作';
    byId('frame-capture-reason').textContent = info.capture;
    byId('frame-replay-reason').textContent = info.replay;
    blockerIndex = info.blocker && info.blocker <= step ? info.blocker-1 : null;
    jump.hidden = blockerIndex === null;
    jump.textContent = blockerIndex === null ? '' : '跳到第 '+info.blocker+' 步';
    contextIndex = report.archiveId && (api?.loadFrame || api?.frameURL) ? precedingChapterFrame(report,frameSet,step) : null;
    contextToggle.disabled = contextIndex === null;
  }

  async function readImage(index) {
    const frame = await stepFrameSource(api,report.archiveId,index,references.has(index));
    if (!frame.src) throw Error('无法读取步骤截图');
    let ready = api.frameURL && decoded.get(frame.src);
    if (!ready) {
      const incoming = new Image();
      incoming.src = frame.src;
      ready = incoming.decode().then(() => incoming);
      if (api.frameURL) {
        decoded.set(frame.src,ready);
        if (decoded.size > 4) decoded.delete(decoded.keys().next().value);
        ready.catch(() => { if (decoded.get(frame.src) === ready) decoded.delete(frame.src); });
      }
    }
    return {...frame,incoming:await ready};
  }

  async function toggleContext() {
    if (!contextPanel.hidden) { closeContext(); return; }
    if (contextIndex === null) return;
    const index = contextIndex, revision = ++contextGeneration;
    contextPanel.hidden = false;
    contextToggle.setAttribute('aria-expanded','true');
    contextToggle.textContent = '收起上一张可用画面';
    const caption = '参考上下文：第 '+(index+1)+' 步 · ';
    const source = reconstructed => reconstructed ? '重演参考图' : report.origin === 'imported' ? '历史截图' : '现场截图';
    contextCaption.textContent = caption+source(references.has(index));
    contextImage.textContent = '正在读取截图…';
    try {
      const {src,reconstructed} = await readImage(index);
      if (revision !== contextGeneration) return;
      contextCaption.textContent = caption+source(reconstructed);
      const preview = new Image();
      preview.alt = '第 '+(index+1)+' 步的参考画面';
      preview.src = src;
      contextImage.replaceChildren(preview);
    } catch {
      if (revision === contextGeneration) contextImage.textContent = '无法读取这张参考画面';
    }
  }

  async function loadFrame() {
    const index = step;
    const available = frameSet.has(index);
    const diagnostic = stepFrameDiagnostic(report,index);
    const nextKey = JSON.stringify([key,index,available,references.has(index),diagnostic,report.shareOmitFrom,
      available ? null : precedingChapterFrame(report,frameSet,index)]);
    if (frameKey === nextKey) return;
    frameKey = nextKey;
    const ticket = ++generation;
    clearTimeout(loadingTimer);
    loadingFrame = false;
    if (!report.events.length || !available || !report.archiveId || !(api?.loadFrame || api?.frameURL)) {
      showMessage(report.events.length ? '' : '这次访谈没有可回放的步骤。',report.events.length > 0);
      scheduleNext();
      return;
    }
    loadingFrame = true;
    closeContext();
    diagnosticCard.hidden = true;
    if (image.hidden) showMessage('');
    loadingTimer = setTimeout(() => showMessage('正在读取步骤截图…'),160);
    const event = report.events[index];
    try {
      const {src,reconstructed,incoming} = await readImage(index);
      if (ticket !== generation) return;
      if (api.frameURL && incoming.naturalWidth*incoming.naturalHeight <= 4000000) {
        for (const adjacent of [index+1,index+2]) {
          if (frameSet.has(adjacent)) void readImage(adjacent).catch(() => {});
        }
      }
      const origin = stepFrameOrigin(report,reconstructed,diagnostic);
      const originEl = byId('frame-origin');
      image.src = src;
      originEl.textContent = origin;
      originEl.dataset.origin = reconstructed ? 'reconstructed' : (report.origin === 'recorded' || (report.phase === 'stopped' && !report.origin) ? 'live' : 'imported');
      originEl.hidden = false;
      image.alt = '第 '+(index+1)+' 步，'+(event.view || eventText(event).title)+'，'+origin;
      image.hidden = false;
      byId('expand-frame').hidden = false;
      byId('frame-message').hidden = true;
      diagnosticCard.hidden = true;
      drawStepGesture(overlay,incoming,event,{animate:true});
      const badge = byId('step-scroll-badge');
      badge.textContent = scrollBadgeDescription(event);
      badge.hidden = !badge.textContent;
      if (viewer.open) {
        if (byId('frame-size').getAttribute('aria-pressed') === 'true') resizeStage(incoming);
        syncViewerFrame();
      }
    } catch {
      if (ticket === generation) showMessage('截图无法读取，可在行为明细中查看操作。',true);
    } finally {
      if (ticket === generation) {
        clearTimeout(loadingTimer);
        loadingFrame = false;
        if (playing) since = performance.now();
        scheduleNext();
      }
    }
  }

  function nearbyPauses() {
    const timing = StepTiming.analyze(report.events);
    const pauses = [...timing.hesitation, ...timing.long].sort((a,b) => a - b);
    return {
      timing,
      prev:pauses.findLast(i => i < step),
      next:pauses.find(i => i > step),
      hasPauses:pauses.length > 0,
    };
  }

  function renderTiming({timing,prev,next,hasPauses},prefix) {
    const ms = timing.ms[step];
    const kind = StepTiming.classify(ms,step);
    const gapBadge = byId(prefix+'-gap-badge');
    gapBadge.hidden = !(step > 0 && ms != null);
    if (!gapBadge.hidden) {
      const label = kind === 'hesitation' || kind === 'long' ? ' · ' + StepTiming.labels[kind] : '';
      gapBadge.textContent = '操作前间隔 ' + StepTiming.format(ms) + label;
      gapBadge.dataset.tone = kind;
      gapBadge.title = StepTiming.describe(ms, step);
    }
    const pausePrefix = prefix === 'player' ? 'pause' : 'viewer-pause';
    byId(prefix+'-pause-nav').hidden = !hasPauses;
    byId(pausePrefix+'-prev').disabled = prev === undefined;
    byId(pausePrefix+'-next').disabled = next === undefined;
  }

  function renderTransport(prefix,play,number) {
    const n = report.events.length;
    byId(prefix+'-prev').disabled = step === 0;
    byId(prefix+'-next').disabled = !n || step >= n-1;
    play.disabled = n < 2;
    play.textContent = playing ? '暂停' : '播放';
    number.textContent = n ? '第 '+(step+1)+' / '+n+' 步' : '0 步';
    const seek = byId(prefix+'-seek');
    seek.max = Math.max(1,n);
    seek.value = step+1;
    seek.disabled = n < 2;
  }

  function renderBurst(burst,prefix) {
    const badge = byId(prefix+'-burst-badge');
    badge.hidden = !burst;
    badge.textContent = burst?.label || '';
    badge.title = burst?.title || '';
  }

  function renderControls() {
    const event = report.events[step];
    const info = event && eventText(event);
    const pauses = nearbyPauses();
    renderTransport('step',playButtons[0],byId('step-number'));
    renderTiming(pauses,'player');
    renderBurst(info?.burst,'player');
    const returnBtn = byId('player-return');
    returnBtn.hidden = !returnOrigin;
    if (returnOrigin) returnBtn.textContent = '← ' + returnOrigin.label;
    if (event) {
      byId('step-title').textContent = info.title;
      byId('step-meta').textContent = [eventTime(event,true), info.detail, info.view, info.result].filter(Boolean).join(' · ');
    } else {
      byId('step-title').textContent = '';
      byId('step-meta').textContent = '';
    }
    const observation = byId('step-observation');
    const diagnostic = event && stepFrameDiagnostic(report,step);
    const hasReplayFailure = frameSet.has(step) && ['step_unreproducible','blocked_upstream','session_prerequisite'].includes(diagnostic?.replay?.status);
    const issue = hasReplayFailure ? '后台补图：'+formatFrameDiagnostic(diagnostic).replay : '';
    observation.textContent = event ? [gestureDescription(event),issue].filter(Boolean).join(' · ') : '';
    observation.classList.toggle('has-replay-reason',!!issue);
    observation.title = observation.textContent;
    const viewerNote = byId('viewer-replay-note');
    viewerNote.hidden = !issue;
    viewerNote.textContent = issue;
    if (viewer.open) {
      const title = byId('viewer-title');
      title.textContent = info ? '第 '+(step+1)+' 步 · '+info.title : '逐步回放';
      title.title = title.textContent;
      renderTransport('viewer',playButtons[1],byId('viewer-step-number'));
      renderTiming(pauses,'viewer');
      renderBurst(info?.burst,'viewer');
      viewerSpeed.value = speed.value;
      syncViewerFrame();
    }
    updatePlaybackFeedback();
    void loadFrame();
  }

  function display() {
    for (const button of paneButtons) button.setAttribute('aria-pressed',String(button.dataset.reportPane === pane));
    byId('report-detail').hidden = pane !== 'details';
    byId('step-player').hidden = pane !== 'replay';
    byId('flow-view').hidden = pane !== 'flow';
    byId('panoramic-view').hidden = pane !== 'panoramic';
    byId('step-gallery').hidden = pane !== 'gallery';
    updateRebuildButtons();
    if (pane === 'gallery') gallery.update(report,frameSet,references,step);
    else gallery.suspend(false);
    if (pane === 'replay') renderControls();
    if (pane === 'flow') flow.update(report);
    if (pane === 'panoramic') panoramic.update(report);
    else panoramic.suspend();
  }

  function showPane(next, clearOrigin = true) {
    if (!active) return;
    if (next !== 'replay') {
      pause();
      closeViewer();
      if (clearOrigin) returnOrigin = null;
    }
    pane = next;
    display();
  }

  function returnToSource() {
    if (!active || !returnOrigin) return;
    const origin = returnOrigin;
    returnOrigin = null;
    pause();
    pane = origin.pane;
    display();
    if (origin.pane === 'gallery') gallery.restoreFocus(origin.step);
    else if (origin.pane === 'flow') flow.restoreFocus(origin.selector);
    else onReturn?.(origin);
  }

  function select(index,manual = true,targetPane = 'replay',origin = undefined) {
    if (!active || !Number.isInteger(index) || index < 0 || index >= report.events.length) return;
    if (manual) pause();
    if (index !== step || manual) progress = 0;
    if (playing) since = performance.now();
    step = index;
    if (origin !== undefined) returnOrigin = origin;
    onStep(step);
    showPane(targetPane, false);
  }

  function update(next) {
    const nextKey = JSON.stringify([next.archiveId,next.entryId,next.startedAt,next.endedAt]);
    if (key !== nextKey || report?.events !== next.events) {
      frameSet = new Set(next.frames || []);
    } else if (report?.frames !== next.frames) {
      frameSet = new Set(next.frames || []);
    }
    if (nextKey !== key || report?.reconstructed !== next.reconstructed) references = new Set(next.reconstructed || []);
    if (nextKey !== key) {
      pause();
      closeViewer();
      key = nextKey;
      step = 0;
      progress = 0;
      returnOrigin = null;
      speedNotice = '';
      pane = frameSet.size ? 'replay' : 'details';
      decoded.clear();
      frameKey = '';
      generation++;
      clearTimeout(loadingTimer);
      loadingFrame = false;
      showMessage('');
    }
    report = next;
    active = true;
    step = Math.min(step, Math.max(0,next.events.length-1));
    display();
  }

  function suspend() {
    decoded.clear();
    if (!active) return;
    active = false;
    pause();
    closeViewer();
    returnOrigin = null;
    flow.suspend();
    panoramic.suspend();
    gallery.suspend(true);
    generation++;
    clearTimeout(loadingTimer);
    frameKey = '';
    loadingFrame = false;
    showMessage('');
  }

  jump.addEventListener('click',() => {
    if (blockerIndex === null) return;
    select(blockerIndex);
    byId(viewer.open ? 'viewer-seek' : 'step-seek').focus({preventScroll:true});
  });
  contextToggle.addEventListener('click',toggleContext);
  byId('frame-rebuild').addEventListener('click',rebuild);
  byId('gallery-rebuild').addEventListener('click',rebuild);
  byId('player-return')?.addEventListener('click',returnToSource);
  for (const direction of ['prev','next']) {
    for (const prefix of ['pause','viewer-pause']) {
      byId(prefix+'-'+direction).addEventListener('click',() => {
        const target = report && nearbyPauses()[direction];
        if (Number.isInteger(target)) select(target);
      });
    }
  }

  let previousMode = speed.value;
  function changeSpeed(mode) {
    speed.value = viewerSpeed.value = mode;
    const prior = playbackDelay(report?.events[step],report?.events[step+1],previousMode);
    const elapsed = progress+(playing && !loadingFrame ? Math.max(0,performance.now()-since) : 0);
    const changed = playbackDelay(report?.events[step],report?.events[step+1],mode);
    progress = prior > 0 ? Math.min(1,elapsed/prior)*changed : 0;
    previousMode = mode;
    since = performance.now();
    clearTimeout(noticeTimer);
    speedNotice = '已切换节奏：' + speedLabel(mode) + '（按步骤截图播放）';
    noticeTimer = setTimeout(() => { speedNotice = ''; updatePlaybackFeedback(); }, 3500);
    scheduleNext();
  }
  for (const selectSpeed of [speed,viewerSpeed]) selectSpeed.addEventListener('change',() => changeSpeed(selectSpeed.value));
  byId('expand-frame').addEventListener('click',openViewer);
  byId('close-frame').addEventListener('click',closeViewer);
  byId('frame-size').addEventListener('click',() => setActualSize(byId('frame-size').getAttribute('aria-pressed') !== 'true'));
  viewer.addEventListener('cancel',event => {
    event.preventDefault();
    closeViewer();
  });
  viewer.addEventListener('close',restoreFrame);
  let viewerDownOutside = false;
  viewer.addEventListener('pointerdown',event => {
    if (event.target !== viewer) { viewerDownOutside = false; return; }
    const rect = viewer.getBoundingClientRect();
    viewerDownOutside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  });
  viewer.addEventListener('click',event => {
    if (!viewerDownOutside || event.target !== viewer) { viewerDownOutside = false; return; }
    const rect = viewer.getBoundingClientRect();
    const outside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
    viewerDownOutside = false;
    if (outside) closeViewer();
  });
  paneButtons.forEach(button => button.addEventListener('click',() => {
    const target = button.dataset.reportPane;
    if (target !== 'replay' && returnOrigin && returnOrigin.pane === target) {
      returnToSource();
    } else {
      showPane(target, true);
    }
  }));
  for (const prefix of ['step','viewer']) {
    byId(prefix+'-prev').addEventListener('click',() => select(step-1));
    byId(prefix+'-next').addEventListener('click',() => select(step+1));
    byId(prefix+'-seek').addEventListener('input',event => select(Number(event.target.value)-1));
  }
  function togglePlayback() {
    if (!active || report.events.length < 2) return;
    if (playing) return pause();
    playing = true;
    since = performance.now();
    startFeedbackLoop();
    select(step >= report.events.length-1 ? 0 : step, false, 'replay');
    scheduleNext();
  }
  for (const button of playButtons) button.addEventListener('click',togglePlayback);

  window.addEventListener('keydown',event => {
    if (!active || pane !== 'replay' || event.defaultPrevented) return;
    const openDialog = document.querySelector('dialog[open]');
    if (openDialog && openDialog !== viewer) return;
    if (viewer.open && event.key === 'Escape') {
      event.preventDefault();
      closeViewer();
      return;
    }
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (event.key === 'ArrowLeft' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (step > 0) { event.preventDefault(); select(step-1,true,'replay'); }
    } else if (event.key === 'ArrowRight' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (report && step < report.events.length - 1) { event.preventDefault(); select(step+1,true,'replay'); }
    } else if (event.key === ' ' && tag !== 'BUTTON') {
      if (report && report.events.length >= 2) {
        event.preventDefault();
        togglePlayback();
      }
    } else if (event.key === 'Escape' && returnOrigin) {
      event.preventDefault();
      returnToSource();
    }
  });

  return {
    update,
    suspend,
    select,
    showPane,
    refreshJobStatus: updateRebuildButtons,
    get step() { return step; },
    get pane() { return pane; },
  };
}
