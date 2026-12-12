'use strict';

function detectOrientation(events) {
  let portrait = 0;
  let landscape = 0;
  for (const {viewportW,viewportH} of events) {
    if (!(viewportW > 0 && viewportH > 0)) continue;
    if (viewportW / viewportH < 0.85) portrait++;
    else landscape++;
  }
  if (portrait > 0 && portrait >= landscape) return 'portrait';
  return landscape > 0 ? 'landscape' : null;
}

function createStepGallery({api,byId,node,eventText,eventTime,select}) {
  const list = byId('gallery-list');
  const scroller = list.parentElement;
  const filterBar = byId('gallery-filters');
  const chunkSize = 120;
  const thumbCache = new Map();
  const thumbnailOrientations = new Map();
  const waiting = new Map();
  const pending = new Map();
  const sentinel = node('li','gallery-sentinel');
  sentinel.setAttribute('aria-hidden','true');
  let report, frames, references, sessionKey = '', selected = 0, version = 0, reading = 0;
  let shown = false;
  let indices = [];
  let rendered = 0;
  let timing;
  let orientation = null;
  let filter = 'all';
  let savedScroll = null;
  const filterNames = {all:'全部',missing:'缺图',pauses:'犹豫与停顿',bursts:'连续点击'};
  const thumbObserver = new IntersectionObserver(entries => {
    if (!shown) return;
    for (const {target,isIntersecting} of entries) {
      const task = waiting.get(target);
      if (isIntersecting && task) pending.set(target,task);
      else pending.delete(target);
    }
    pump();
  },{root:scroller,rootMargin:'280px'});
  const chunkObserver = new IntersectionObserver(entries => {
    if (shown && entries.some(entry => entry.isIntersecting)) appendCards();
  },{root:scroller,rootMargin:'280px'});

  function frameOriginKind(index) {
    if (references.has(index)) return 'reconstructed';
    if (report.origin === 'recorded' || (report.phase === 'stopped' && !report.origin)) return 'live';
    return 'imported';
  }

  function matchingIndices() {
    const events = report.events || [];
    if (filter === 'missing') {
      const out = [];
      for (let i = 0; i < events.length; i++) if (!frames.has(i)) out.push(i);
      return out;
    }
    if (filter === 'pauses') {
      return [...timing.hesitation, ...timing.long].sort((a,b) => a - b);
    }
    return timing[filter];
  }

  function renderThumbnail({card,stage,origin,event,index},thumb,decoded) {
    const image = decoded || node('img');
    image.alt = '';
    if (!decoded) image.src = thumb.src;
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('aria-hidden','true');
    svg.setAttribute('class','step-gesture');
    drawStepGesture(svg,thumb,event,{animate:false});
    stage.replaceChildren(image,svg);
    const distance = scrollBadgeDescription(event);
    if (distance) stage.append(node('span','scroll-badge',distance));
    origin.textContent = stepFrameOrigin(report,thumb.reconstructed,stepFrameDiagnostic(report,index),true);
    origin.dataset.origin = thumb.reconstructed ? 'reconstructed' : frameOriginKind(index);
    card.dataset.frameState = thumb.reconstructed ? 'reconstructed' : 'live';
  }

  async function loadCard(task) {
    const {id,index,card,stage,note,origin,ticket} = task;
    try {
      const {src,reconstructed} = await stepFrameSource(api,id,index,references.has(index),640);
      if (ticket !== version) return;
      if (!src) throw Error('无法读取步骤截图');
      const original = new Image();
      original.src = src;
      await original.decode();
      if (ticket !== version) return;
      if (!orientation) {
        orientation = original.naturalWidth / original.naturalHeight < 0.85 ? 'portrait' : 'landscape';
        thumbnailOrientations.set(sessionKey,orientation);
        list.dataset.orientation = orientation;
        if (orientation === 'portrait') {
          for (const pill of list.querySelectorAll('.gallery-card-top-right > .gallery-gap-pill')) {
            pill.closest('.gallery-card').querySelector('.gallery-stage').after(pill);
          }
        }
      }
      if (api.frameURL) {
        const thumb = {src,naturalWidth:original.naturalWidth,naturalHeight:original.naturalHeight,reconstructed};
        thumbCache.set(index,thumb);
        if (thumbCache.size > 240) thumbCache.delete(thumbCache.keys().next().value);
        renderThumbnail(task,thumb,original);
        return;
      }
      const factor = Math.min(1,640/Math.max(original.naturalWidth,original.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1,Math.round(original.naturalWidth*factor));
      canvas.height = Math.max(1,Math.round(original.naturalHeight*factor));
      const ctx = canvas.getContext('2d',{alpha:false});
      ctx.fillStyle = '#fff'; ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(original,0,0,canvas.width,canvas.height);
      const thumb = {
        src:canvas.toDataURL('image/jpeg',.80),
        naturalWidth:original.naturalWidth,
        naturalHeight:original.naturalHeight,
        reconstructed,
      };
      thumbCache.set(index,thumb);
      if (thumbCache.size > 240) thumbCache.delete(thumbCache.keys().next().value);
      renderThumbnail(task,thumb);
    } catch {
      if (ticket !== version) return;
      stage.replaceChildren(node('span','gallery-missing','截图无法读取'));
      note.hidden = false;
      note.textContent = '可进入逐步回放查看这一步的操作。';
      origin.textContent = '';
      card.classList.add('gallery-unavailable');
      card.dataset.frameState = 'missing';
    }
  }

  function pump() {
    while (shown && reading < 3 && pending.size) {
      const [card,task] = pending.entries().next().value;
      pending.delete(card);
      waiting.delete(card);
      thumbObserver.unobserve(card);
      const cached = thumbCache.get(task.index);
      if (cached) {
        thumbCache.delete(task.index);
        thumbCache.set(task.index,cached);
        renderThumbnail(task,cached);
        continue;
      }
      reading++;
      loadCard(task).finally(() => { reading--; pump(); });
    }
  }

  function renderFilters(total,missingCount,pauseCount,burstCount) {
    if (!filterBar) return;
    if (!missingCount && !pauseCount && !burstCount) {
      filterBar.hidden = true;
      filterBar.replaceChildren();
      return;
    }
    const items = [['all',total],['missing',missingCount],['pauses',pauseCount],['bursts',burstCount]];
    const frag = document.createDocumentFragment();
    for (const [id,count] of items) {
      if (id !== 'all' && !count) continue;
      const btn = node('button','',filterNames[id]+' '+count);
      btn.type = 'button';
      btn.dataset.galleryFilter = id;
      btn.setAttribute('aria-pressed',String(filter === id));
      frag.append(btn);
    }
    filterBar.replaceChildren(frag);
    filterBar.hidden = false;
  }

  function stopObserving() {
    thumbObserver.disconnect();
    chunkObserver.disconnect();
    pending.clear();
  }

  function paint() {
    version++;
    stopObserving();
    waiting.clear();
    list.replaceChildren();
    orientation = detectOrientation(report.events) || thumbnailOrientations.get(sessionKey) || null;
    list.dataset.orientation = orientation || 'landscape';
    rendered = 0;
    const total = report.events.length;
    timing = StepTiming.analyze(report.events);
    const pauseCount = timing.hesitation.length + timing.long.length;
    const missingCount = Math.max(0,total - frames.size);
    let refCount = 0;
    for (const idx of frames) if (references.has(idx)) refCount++;
    const directCount = Math.max(0,frames.size - refCount);
    const burstCount = timing.bursts.length;
    if ((filter === 'missing' && !missingCount) || (filter === 'pauses' && !pauseCount) ||
        (filter === 'bursts' && !burstCount)) filter = 'all';
    indices = matchingIndices();
    let coverage = '有图 '+frames.size+' 步 · 缺图 '+missingCount+' 步';
    if (frames.size > 0) {
      if (refCount > 0 && directCount > 0) coverage += '（现场 '+directCount+' · 参考 '+refCount+'）';
      else if (refCount > 0) coverage += '（重演参考图）';
      else if (report.origin === 'recorded' || (report.phase === 'stopped' && !report.origin)) coverage += '（现场截图）';
      else if (report.origin === 'imported') coverage += '（历史步骤截图）';
    }
    byId('gallery-coverage').textContent = coverage;
    renderFilters(total,missingCount,pauseCount,burstCount);
    byId('gallery-empty').hidden = indices.length > 0;
    byId('gallery-empty').textContent = total ? '当前筛选下没有步骤。' : '这次访谈没有可查看的步骤。';
    appendCards();
  }

  function appendCards() {
    chunkObserver.unobserve(sentinel);
    sentinel.remove();
    const count = report.events.length > 300 ? chunkSize : indices.length;
    const slice = indices.slice(rendered,rendered+count);
    rendered += slice.length;
    const cards = document.createDocumentFragment();
    for (const i of slice) {
      const event = report.events[i];
      const info = eventText(event);
      const available = frames.has(i);
      const diagnostic = stepFrameDiagnostic(report,i);
      const originText = stepFrameOrigin(report,available && references.has(i),diagnostic,true);
      const infoText = formatFrameDiagnostic(diagnostic);
      const missing = diagnostic.replay?.status === 'not_run' ? infoText.capture : infoText.summary;
      const ms = timing.ms[i];
      const gapKind = StepTiming.classify(ms,i);
      const card = node('button','gallery-card');
      card.dataset.step = i;
      card.dataset.frameState = available ? (references.has(i) ? 'reconstructed' : 'live') : 'missing';
      card.type = 'button';
      card.setAttribute('aria-label',['回放第 '+(i+1)+' 步',info.title,info.burst?.title,available ? originText : missing].filter(Boolean).join('，'));
      if (i === selected) card.setAttribute('aria-current','step');
      const stage = node('span','gallery-stage');
      stage.append(node('span','gallery-missing', available ? '正在读取截图…' : missing));
      const heading = node('span','gallery-card-top');
      const rightMeta = node('span','gallery-card-top-right');
      let pill;
      if (gapKind === 'hesitation' || gapKind === 'long') {
        pill = node('span','gallery-gap-pill',StepTiming.labels[gapKind]+' '+StepTiming.compact(ms));
        pill.dataset.tone = gapKind;
        pill.title = StepTiming.describe(ms,i);
        if (orientation !== 'portrait') rightMeta.append(pill);
      }
      rightMeta.append(node('time','',eventTime(event,true)));
      heading.append(node('strong','','第 '+(i+1)+' 步'),rightMeta);
      const meta = node('span','gallery-card-meta',[info.detail,info.view].filter(Boolean).join(' · '));
      const observation = node('span','gallery-detail',gestureDescription(event));
      const origin = node('span','gallery-origin',originText);
      if (available) origin.dataset.origin = frameOriginKind(i);
      const note = node('span','gallery-note',available && unknownStepPage(event) ? replayIssueAt(report.replayIssues,i) : '');
      note.hidden = !note.textContent;
      const result = node('span','gallery-detail',info.result);
      card.append(heading,stage);
      if (pill && orientation === 'portrait') card.append(pill);
      const caption = node('span','gallery-caption');
      caption.append(node('strong','gallery-title',info.title));
      if (info.burst) {
        const badge = node('span','click-burst-badge',info.burst.label);
        badge.title = info.burst.title;
        caption.append(badge);
      }
      card.append(caption,meta,result,observation,note,origin);
      const li = node('li'); li.append(card); cards.append(li);
      if (available && report.archiveId && api?.loadFrame) {
        waiting.set(card,{id:report.archiveId,index:i,card,stage,note,origin,event,ticket:version});
        if (shown) thumbObserver.observe(card);
      } else if (available) stage.firstChild.textContent = '截图无法读取';
    }
    list.append(cards);
    if (rendered < indices.length) {
      list.append(sentinel);
      if (shown) chunkObserver.observe(sentinel);
    }
  }

  filterBar?.addEventListener('click',e => {
    const btn = e.target.closest('button[data-gallery-filter]');
    if (!btn || btn.dataset.galleryFilter === filter) return;
    filter = btn.dataset.galleryFilter;
    savedScroll = null;
    paint();
    scroller.scrollTop = 0;
    filterBar.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
  });
  list.addEventListener('click',e => {
    const card = e.target.closest('button[data-step]');
    if (!card) return;
    const stepIndex = Number(card.dataset.step);
    savedScroll = {top:scroller.scrollTop};
    const filterName = filter === 'all' ? '' : filterNames[filter];
    const label = '返回操作截图墙'+(filterName ? '（'+filterName+'）' : '');
    select(stepIndex,true,'replay',{pane:'gallery',step:stepIndex,label});
    byId('show-replay').focus({preventScroll:true});
  });

  return {
    update(next,newFrames,newReferences,step) {
      const nextSessionKey = JSON.stringify([next.archiveId,next.entryId,next.startedAt,next.endedAt]);
      const newSession = nextSessionKey !== sessionKey;
      const changed = !report || newSession || frames !== newFrames || references !== newReferences ||
        report.events !== next.events || report.replayIssues !== next.replayIssues || report.frameDiagnostics !== next.frameDiagnostics;
      const firstShown = !shown;
      const priorScroll = scroller.scrollTop;
      const priorRendered = rendered;
      if (newSession) {
        thumbCache.clear();
        filter = 'all';
        savedScroll = null;
      } else if (frames !== newFrames || references !== newReferences) {
        for (const index of thumbCache.keys()) {
          if (!newFrames.has(index) || references.has(index) !== newReferences.has(index)) thumbCache.delete(index);
        }
      }
      sessionKey = nextSessionKey;
      selected = step;
      report = next; frames = newFrames; references = newReferences;
      shown = true;
      if (changed) {
        paint();
        if (!newSession) {
          while (rendered < Math.min(priorRendered,indices.length)) appendCards();
          scroller.scrollTop = priorScroll;
        }
      } else {
        list.querySelector('[aria-current=step]')?.removeAttribute('aria-current');
        list.querySelector('button[data-step="'+selected+'"]')?.setAttribute('aria-current','step');
      }
      if (firstShown) {
        for (const card of waiting.keys()) thumbObserver.observe(card);
        if (sentinel.isConnected) chunkObserver.observe(sentinel);
        if (savedScroll) scroller.scrollTop = savedScroll.top;
        else list.querySelector('button[data-step="'+selected+'"]')?.scrollIntoView({block:'nearest'});
      }
    },
    restoreFocus(stepIndex) {
      const target = list.querySelector('button[data-step="'+(stepIndex ?? selected)+'"]');
      if (savedScroll) scroller.scrollTop = savedScroll.top;
      (target || scroller).focus({preventScroll:true});
      savedScroll = null;
    },
    suspend(clearSession = false) {
      if (shown) stopObserving();
      shown = false;
      if (!clearSession) return;
      version++;
      report = null;
      waiting.clear();
      thumbCache.clear();
      list.replaceChildren();
      savedScroll = null; sessionKey = ''; filter = 'all';
    },
  };
}
