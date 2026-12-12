'use strict';

const flowTiming = typeof module !== 'undefined' && module.exports ? require('./step-timing.js') : StepTiming;

// A screenshot belongs to the page visible *after* the action. Keep the outgoing
// action on its source visit, including a final navigation with no later action.
function buildFlowVisits(report) {
  const visits = [];
  const intervals = flowTiming.analyze(report.events).ms;
  const frames = new Set(report.frames || []);
  const missingAt = [0];
  report.events.forEach((_,i) => missingAt.push(missingAt[i]+Number(!frames.has(i))));
  const references = new Set(report.reconstructed || []);
  let chapter = 1;
  let demoKey = '';
  let demoName = '';
  const unknown = label => !label || ['历史页面','演示页面'].includes(label);
  function visit(view,pageId,inferred,index,force = false) {
    const key = pageId || (unknown(view) ? 'unknown' : view);
    let item = visits.at(-1);
    if (force || !item || item.key !== key || item.demoKey !== demoKey || item.chapter !== chapter) {
      item = {key,view:unknown(view) ? '页面未识别' : view,unknown:unknown(view),inferred,first:index,last:index,
        start:report.events[index].at,end:report.events[index].at,arrivalGap:intervals[index],demoKey,demoName,chapter,frame:null};
      visits.push(item);
    }
    item.last = index;
    item.end = report.events[index].at;
    return item;
  }
  function addFrame(item,index) {
    if (!frames.has(index)) return;
    const inferred = references.has(index);
    if (item.frame === null || (item.reconstructed && !inferred)) {
      item.frame = index;
      item.reconstructed = inferred;
    }
  }
  report.events.forEach((e,i) => {
    const previousDemo = demoKey;
    demoKey = e.demoKey || demoKey;
    demoName = e.demoName || demoName;
    if ((e.type === 'switch' || (previousDemo && previousDemo !== demoKey)) && visits.length) chapter++;
    const next = report.events[i+1];
    if (e.type === 'switch') {
      const nextSameDemo = next && next.type !== 'switch' && next.demoKey === demoKey ? next : null;
      const page = e.nextView ? {view:e.nextView,pageId:e.nextPageId} : !unknown(e.view) ? e : nextSameDemo || e;
      const item = visit(page.view,page.pageId,e.pageOrigin === 'inferred',i,true);
      addFrame(item,i);
      return;
    }
    const inferred = e.pageOrigin === 'inferred';
    let item = visit(e.view,e.pageId,inferred,i);
    if (e.nextView) item = visit(e.nextView,e.nextPageId,inferred,i);
    else if (!e.pageId && !unknown(e.view) && /^进入.+/.test(e.result || '') &&
        (!next || next.view === e.result.slice(2))) {
      item = visit(e.result.slice(2),'',inferred,i);
    }
    addFrame(item,i);
  });
  // The last action may precede stop by a long time. Only use the next visit
  // as a boundary where the recording actually provides one.
  visits.forEach((v,i) => {
    v.missingCount = missingAt[v.last+1]-missingAt[v.first];
    if (visits[i+1]) v.end = visits[i+1].start;
  });
  return visits;
}

const FLOW_PAGE_ACCENTS = ['#2d5a7b', '#3b6b4c', '#694a7a', '#3d6d73', '#a33c32', '#9a6424'];
const FLOW_UNKNOWN_STONE = '#a6a89e';
const FLOW_UNKNOWN_AMBER = '#c58b3c';

function assignVisitAccents(visits) {
  const pageColor = new Map();
  let nextSlot = 0;
  return visits.map(v => {
    if (v.unknown) return v.frame === null ? FLOW_UNKNOWN_AMBER : FLOW_UNKNOWN_STONE;
    const identity = [v.demoKey || '', v.key || v.view || ''].join('/');
    if (!pageColor.has(identity)) {
      pageColor.set(identity, FLOW_PAGE_ACCENTS[nextSlot % FLOW_PAGE_ACCENTS.length]);
      nextSlot++;
    }
    return pageColor.get(identity);
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {buildFlowVisits, FLOW_PAGE_ACCENTS, FLOW_UNKNOWN_STONE, FLOW_UNKNOWN_AMBER, assignVisitAccents};
}

function createFlowMap({api,root,select,eventTime,onExportPanoramic}) {
  const NS = 'http://www.w3.org/2000/svg';
  const limit = 120;
  const W = 235, H = 211, gapX = 104, gapY = 66, pad = 18, headerH = 32;
  const thumbBounds = {x:10,y:32,width:W-20,height:106};
  let report = null, visits = [], visitAccents = [], page = 0, zoom = 1, fitMode = true, generation = 0;
  let drawing = null, layout = null, drag = null, skipClick = false, exporting = false, externalBusy = false;
  let cards = [], visibleTasks = [], loading = 0;
  const queuedCards = new Set();
  let savedView = null, activeSelector = '';
  const thumbnails = new Map();
  function element(tag,attributes = {},text) {
    const el = document.createElementNS(NS,tag);
    for (const [key,val] of Object.entries(attributes)) el.setAttribute(key,String(val));
    if (text != null) el.textContent = text;
    return el;
  }
  function html(tag,cls,text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function button(label,aria,handler) {
    const el = html('button','',label);
    el.type = 'button'; el.setAttribute('aria-label',aria); el.title = aria;
    el.addEventListener('click',handler);
    return el;
  }
  const bar = html('div','flow-map-bar');
  const summary = html('strong','flow-map-summary');
  const zoomLabel = html('output','flow-zoom');
  const controls = html('div','flow-map-tools');
  const smaller = button('−','缩小流程图',() => setZoom(zoom/1.25));
  const larger = button('＋','放大流程图',() => setZoom(zoom*1.25));
  const fit = button('适应窗口','适应窗口',fitDrawing);
  const save = button('导出整图','导出包含全部访问和缩略图的 SVG 图片',exportMap);
  const savePng = button('导出全景 PNG','导出全景 PNG，可选择 1920 或 3840 像素宽度',exportPanoramic);
  savePng.hidden = !onExportPanoramic;
  controls.append(smaller,zoomLabel,larger,fit,save,savePng);
  bar.append(summary,controls);
  const viewport = html('div','flow-map-viewport');
  viewport.setAttribute('aria-label','页面访问流程图，可拖动画布或使用缩放按钮');
  viewport.tabIndex = 0;
  const empty = html('p','flow-map-empty','这次访谈没有页面操作。');
  const status = html('p','flow-map-status');
  status.setAttribute('role','status');
  const paging = html('div','flow-map-pages');
  const prev = button('上一段','查看上一段流程',() => changePage(-1));
  const next = button('下一段','查看下一段流程',() => changePage(1));
  const pageText = html('span');
  paging.append(prev,pageText,next);
  root.replaceChildren(bar,viewport,empty,paging,status);

  function dimensions(count) {
    const available = Math.max(0,viewport.clientWidth - 12);
    const minAutoScale = .72;
    const capacity = available ? Math.floor((available/minAutoScale - 2*pad + gapX)/(W+gapX)) : 4;
    const cols = Math.max(1,Math.min(count,8,capacity));
    return {cols,width:Math.max(visits.length > 1 ? 460 : 0,pad*2+cols*(W+gapX)-gapX),height:(visits.length > 1 ? headerH : 0)+pad*2+Math.ceil(count/cols)*(H+gapY)-gapY};
  }
  function coord(i,cols) {
    const row = Math.floor(i/cols), idx = i%cols;
    return {x:pad+(row%2 ? cols-1-idx : idx)*(W+gapX), y:(visits.length > 1 ? headerH : 0)+pad+row*(H+gapY)};
  }
  function positionArrow(connection,a,b) {
    const vertical = a.y !== b.y;
    const direction = b.x > a.x ? 1 : -1;
    const x1 = vertical ? a.x+W/2 : a.x+(direction > 0 ? W : 0);
    const y1 = a.y+(vertical ? H : H/2);
    const x2 = vertical ? x1 : b.x+(direction > 0 ? -4 : W+4);
    const y2 = vertical ? b.y-4 : y1;
    const head = vertical ? 'm-4 -6 4 6 4 -6' : (direction > 0 ? 'm-6 -4 6 4 -6 4' : 'm6 -4 -6 4 6 4');
    const cx = (x1+x2)/2, cy = (y1+y2)/2;
    connection.querySelector('path').setAttribute('d','M'+x1+' '+y1+' L'+x2+' '+y2+' '+head);
    connection.querySelectorAll('text').forEach((label,i) => {
      label.setAttribute('x',vertical ? cx+13 : cx);
      label.setAttribute('y',cy + (i ? (vertical ? 13 : 15) : (vertical ? -1 : -7)));
      label.setAttribute('text-anchor',vertical ? 'start' : 'middle');
    });
  }
  function arrow(a,b,destination) {
    const ms = destination.arrivalGap;
    const kind = flowTiming.classify(ms,destination.first);
    const palette = {regular:'#53684c',first:'#687263',unknown:'#687263',hesitation:'#975909',long:'#a63534'};
    const color = palette[kind];
    const description = '转场前操作间隔：'+flowTiming.describe(ms,destination.first)+'（点击查看当时画面）';
    const connection = element('g',{'data-transition':destination.first,'data-tone':kind,role:'button',tabindex:'0','aria-label':description});
    const caption = ms === null ? flowTiming.labels[kind] : flowTiming.compact(ms);
    const severity = kind === 'hesitation' || kind === 'long' ? flowTiming.labels[kind] : '';
    const attrs = {fill:color,'font-size':11};
    connection.append(element('title',{},description),
      element('path',{stroke:color,'stroke-width':kind === 'long' ? 2.5 : 1.6,fill:'none'}),
      element('text',{...attrs,'font-weight':600},caption));
    if (severity) connection.append(element('text',attrs,severity));
    positionArrow(connection,a,b);
    return connection;
  }
  const shorten = (value,len) => [...value].length <= len ? value : [...value].slice(0,len-1).join('')+'…';
  const textAt = (x,y,value,size,color,weight = 400) => element('text',{x,y,fill:color,'font-size':size,'font-weight':weight},value);
  function summaryRange(v) {
    return '第 '+(v.first+1)+(v.first === v.last ? '' : '–'+(v.last+1))+' 步';
  }
  function duration(v) {
    const before = flowTiming.timestamp(v.start), after = flowTiming.timestamp(v.end);
    const ms = before !== null && after !== null ? Math.max(0,after-before) : 0;
    return Number.isFinite(ms) && ms > 0 ? (ms < 1000 ? '< 1 秒' : (ms/1000).toFixed(ms < 10000 ? 1 : 0)+' 秒') : '';
  }
  function card(v,index,point) {
    const captured = report.origin === 'recorded' || (report.phase === 'stopped' && !report.origin);
    const frameText = v.frame === null ? '未保存画面' : v.reconstructed ? '重演参考图' : captured ? '现场步骤图' : report.origin === 'imported' ? '历史步骤图' : '步骤图';
    const gap = v.missingCount ? '含 '+v.missingCount+' 步缺图' : '';
    const provenance = [gap,v.frame === null || v.reconstructed ? frameText : '',v.inferred ? '页面由重演推断' : ''].filter(Boolean).join(' · ');
    const accent = visitAccents[index] || (v.unknown ? (v.frame === null ? FLOW_UNKNOWN_AMBER : FLOW_UNKNOWN_STONE) : FLOW_PAGE_ACCENTS[0]);
    const g = element('g',{transform:'translate('+point.x+','+point.y+')','data-index':index,'role':'button',tabindex:'0',
      'aria-label':(index+1)+'. '+v.view+'，'+summaryRange(v)+'，'+frameText+(gap ? '，'+gap : '')});
    const placeholder = element('text',{x:W/2,y:90,fill:v.frame === null ? '#8a5b24' : '#646660',
      'font-size':12,'text-anchor':'middle','data-placeholder':true},v.frame === null ? '此处缺少截图' : '读取缩略图…');
    g.append(element('title',{},[v.view,summaryRange(v),frameText,gap].filter(Boolean).join(' · ')),
      element('rect',{width:W,height:H,rx:12,fill:'#ffffff',stroke:'rgba(34,35,31,0.07)','stroke-width':1,filter:'url(#flow-card-shadow)'}),
      element('circle',{cx:15,cy:18.5,r:3,fill:accent}),
      textAt(24,22,v.demoName ? String(index+1).padStart(2,'0')+' · 第 '+v.chapter+' 段 · '+shorten(v.demoName,13) : '第 '+(index+1)+' 次访问',11,'#646660',500),
      element('rect',{...thumbBounds,rx:8,fill:v.frame === null ? '#f5efe4' : '#eae9e1'}),
      placeholder,
      textAt(12,160,shorten(v.view,15),15,'#22231f',600),
      textAt(12,180,[summaryRange(v),eventTime(report.events[v.first]),duration(v) && '停留 '+duration(v)].filter(Boolean).join(' · '),11.5,'#646660'));
    if (provenance) g.append(textAt(12,198,provenance,11,v.missingCount ? '#8a5b24' : '#7a7d75'));
    return g;
  }
  function sheet(dim) {
    const svg = element('svg',{xmlns:NS,viewBox:'0 0 '+dim.width+' '+dim.height,width:dim.width,height:dim.height,
      'font-family':'"Inter","PingFang SC",-apple-system,BlinkMacSystemFont,sans-serif','aria-label':'全流程大图','role':'group'});
    const defs = element('defs');
    for (const [id,dy,stdDeviation,opacity] of [['flow-card-shadow',2,4,.06],['flow-card-shadow-active',5,8,.11]]) {
      const shadow = element('filter',{id,x:'-20%',y:'-20%',width:'140%',height:'140%','color-interpolation-filters':'sRGB'});
      shadow.append(element('feDropShadow',{dx:0,dy,stdDeviation,'flood-color':'#22231f','flood-opacity':opacity}));
      defs.append(shadow);
    }
    const clip = element('clipPath',{id:'flow-thumb-clip'});
    clip.append(element('rect',{...thumbBounds,rx:8}));
    defs.append(clip);
    svg.append(defs,element('rect',{width:'100%',height:'100%',fill:'#f1f0ea'}));
    if (visits.length > 1) svg.append(
      textAt(pad,23,'连线：转场前操作间隔',12,'#43503f',600),
      textAt(pad+132,23,'犹豫 3–8 秒',11,'#975909'),
      textAt(pad+204,23,'长停顿 ≥8 秒',11,'#a63534'),
      textAt(pad+282,23,'·  卡片内：该页总停留时长',11,'#5e695a'));
    return svg;
  }
  function draw(slice,first) {
    const dim = dimensions(slice.length);
    const svg = sheet(dim);
    slice.forEach((visit,i) => {
      const point = coord(i,dim.cols);
      if (i+1 < slice.length) svg.append(arrow(point,coord(i+1,dim.cols),slice[i+1]));
      svg.append(card(visit,first+i,point));
    });
    return {svg,dim};
  }
  function applySize() {
    if (!layout || !drawing) return;
    drawing.setAttribute('width',Math.round(layout.width*zoom));
    drawing.setAttribute('height',Math.round(layout.height*zoom));
    zoomLabel.textContent = Math.round(zoom*100)+'%';
    smaller.disabled = zoom <= .035; larger.disabled = zoom >= 4;
    scheduleVisibleThumbnails();
  }
  function fitDrawing() {
    if (!layout || !viewport.clientWidth || !viewport.clientHeight) return;
    fitMode = true;
    zoom = Math.min(1.22,Math.max(.035,Math.min((viewport.clientWidth-12)/layout.width,(viewport.clientHeight-12)/layout.height)));
    applySize(); viewport.scrollTo(0,0);
    scheduleVisibleThumbnails();
  }
  function setZoom(value,point) {
    if (!layout) return;
    const px = point?.x ?? viewport.clientWidth/2, py = point?.y ?? viewport.clientHeight/2;
    const x = (viewport.scrollLeft+px)/zoom, y = (viewport.scrollTop+py)/zoom;
    fitMode = false; zoom = Math.min(4,Math.max(.035,value));
    applySize();
    viewport.scrollLeft = x*zoom-px; viewport.scrollTop = y*zoom-py;
    scheduleVisibleThumbnails();
  }
  function placeThumbnail(g,src) {
    const placeholder = g.querySelector('text[data-placeholder="true"]');
    if (!placeholder) return;
    if (src) placeholder.replaceWith(element('image',{...thumbBounds,'clip-path':'url(#flow-thumb-clip)',preserveAspectRatio:'xMidYMid meet',href:src}));
    else placeholder.textContent = '截图无法读取';
  }
  async function thumbnail(id,index,maxWidth=400,embedDataUrl=false,reconstructed=false) {
    const native = !embedDataUrl && typeof api?.frameURL === 'function';
    const url = native ? api.frameURL(id,index,maxWidth,Boolean(reconstructed)) : '';
    const key = native ? url : [id,index,maxWidth,Boolean(reconstructed)].join(':');
    if (thumbnails.has(key)) return thumbnails.get(key);
    const task = (async () => {
      const frame = native ? url : await api.loadFrame(id,index,true);
      const src = typeof frame === 'string' ? frame : frame?.src;
      if (!src || (!native && !src.startsWith('data:image/png;base64,'))) return '';
      const img = new Image();
      img.src = src;
      await img.decode();
      if (native) return src;
      const factor = Math.min(1,maxWidth/Math.max(img.width,img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1,Math.round(img.width*factor)); c.height = Math.max(1,Math.round(img.height*factor));
      c.getContext('2d').drawImage(img,0,0,c.width,c.height);
      return c.toDataURL('image/jpeg',.75);
    })().catch(() => '');
    if (thumbnails.size >= 160) thumbnails.delete(thumbnails.keys().next().value);
    thumbnails.set(key,task);
    return task;
  }
  function pump() {
    while (loading < 2 && visibleTasks.length) {
      const {g,v,ticket,id} = visibleTasks.shift();
      if (ticket !== generation || !g.isConnected) continue;
      loading++;
      thumbnail(id,v.frame,400,false,v.reconstructed).then(src => {
        if (ticket === generation && g.isConnected) placeThumbnail(g,src);
      }).finally(() => { loading--; pump(); });
    }
  }
  function scheduleVisibleThumbnails() {
    const id = report?.archiveId;
    if (!layout || !id || (!api?.frameURL && !api?.loadFrame)) return;
    const {clientWidth,clientHeight,scrollLeft,scrollTop} = viewport;
    const hasBounds = clientWidth > 0 && clientHeight > 0;
    const margin = 160;
    const left = scrollLeft - margin, right = scrollLeft + clientWidth + margin;
    const top = scrollTop - margin, bottom = scrollTop + clientHeight + margin;
    const first = page*limit;
    for (let i=0; i < (hasBounds ? cards.length : Math.min(cards.length,12)); i++) {
      const index = first+i, v = visits[index];
      if (queuedCards.has(index) || v.frame == null) continue;
      if (hasBounds) {
        const {x,y} = coord(i,layout.cols);
        if (x*zoom > right || (x+W)*zoom < left || y*zoom > bottom || (y+H)*zoom < top) continue;
      }
      queuedCards.add(index);
      visibleTasks.push({g:cards[i],v,ticket:generation,id});
    }
    pump();
  }
  function paint() {
    const ticket = ++generation;
    cards = []; visibleTasks = []; queuedCards.clear();
    const first = page*limit, slice = visits.slice(first,first+limit);
    const hasVisits = !!slice.length;
    empty.hidden = hasVisits; viewport.hidden = !hasVisits; controls.hidden = !hasVisits;
    paging.hidden = visits.length <= limit || !hasVisits;
    summary.textContent = visits.length+' 次页面访问';
    if (hasVisits && visits.at(-1).chapter > 1) summary.textContent += ' · '+visits.at(-1).chapter+' 段 Demo';
    if (!hasVisits) { viewport.replaceChildren(); drawing = layout = null; return; }
    const {svg,dim} = draw(slice,first); drawing = svg; layout = dim;
    cards = svg.querySelectorAll('g[data-index]');
    viewport.replaceChildren(svg);
    prev.disabled = page === 0; next.disabled = first+limit >= visits.length;
    pageText.textContent = (first+1)+'–'+(first+slice.length)+' / '+visits.length+' 次访问';
    if (fitMode) fitDrawing(); else applySize();
    scheduleVisibleThumbnails();
    requestAnimationFrame(() => { if (ticket === generation) scheduleVisibleThumbnails(); });
  }
  function changePage(delta) { page += delta; fitMode = true; paint(); }
  function markActive(selector) {
    activeSelector = selector || '';
    if (!drawing) return;
    drawing.querySelector('[data-selected="true"]')?.removeAttribute('data-selected');
    if (activeSelector) drawing.querySelector(activeSelector)?.setAttribute('data-selected','true');
  }
  function openCard(target) {
    savedView = {left:viewport.scrollLeft,top:viewport.scrollTop,zoom,fitMode,page};
    const transition = target.closest('[data-transition]');
    if (transition) {
      const step = Number(transition.dataset.transition);
      const selector = '[data-transition="'+step+'"]';
      markActive(selector);
      select(step,true,'replay',{pane:'flow',selector,label:'返回全流程大图'});
      return;
    }
    const g = target.closest('[data-index]');
    const v = g && visits[Number(g.dataset.index)];
    if (v) {
      const selector = '[data-index="'+g.dataset.index+'"]';
      markActive(selector);
      select(v.frame ?? v.first,true,'replay',{pane:'flow',selector,label:'返回全流程大图（'+v.view+'）'});
    }
  }
  viewport.addEventListener('click',e => { if (!skipClick) openCard(e.target); skipClick = false; });
  viewport.addEventListener('keydown',e => {
    if (e.key === 'Enter' || e.key === ' ') {
      if (e.target.closest('[data-index],[data-transition]')) { e.preventDefault(); openCard(e.target); }
    } else if (e.key === '+' || e.key === '=') setZoom(zoom*1.25);
    else if (e.key === '-') setZoom(zoom/1.25);
  });
  viewport.addEventListener('pointerdown',e => {
    if (e.button !== 0) return;
    skipClick = false;
    drag = {x:e.clientX,y:e.clientY,left:viewport.scrollLeft,top:viewport.scrollTop,id:e.pointerId};
  });
  viewport.addEventListener('pointermove',e => {
    if (!drag || e.pointerId !== drag.id || !(e.buttons & 1)) return;
    const dx = e.clientX-drag.x, dy = e.clientY-drag.y;
    if (!skipClick && Math.hypot(dx,dy) < 4) return;
    if (!skipClick) viewport.setPointerCapture(e.pointerId);
    skipClick = true;
    viewport.scrollTo(drag.left-dx,drag.top-dy);
  });
  for (const name of ['pointerup','pointercancel','lostpointercapture']) viewport.addEventListener(name,() => { drag = null; });
  viewport.addEventListener('wheel',e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const bounds = viewport.getBoundingClientRect();
    setZoom(zoom*Math.exp(-e.deltaY*.012),{x:e.clientX-bounds.left,y:e.clientY-bounds.top});
  },{passive:false});
  viewport.addEventListener('scroll',scheduleVisibleThumbnails,{passive:true});
  new ResizeObserver(() => {
    if (!cards.length || !viewport.clientWidth || root.hidden) return;
    const dim = dimensions(cards.length);
    if (dim.cols !== layout.cols) {
      layout = dim;
      drawing.setAttribute('viewBox','0 0 '+dim.width+' '+dim.height);
      cards.forEach((g,i) => {
        const {x,y} = coord(i,dim.cols);
        g.setAttribute('transform','translate('+x+','+y+')');
      });
      drawing.querySelectorAll('g[data-transition]').forEach((g,i) =>
        positionArrow(g,coord(i,dim.cols),coord(i+1,dim.cols)));
    }
    if (fitMode) fitDrawing(); else applySize();
  }).observe(viewport);

  function syncExportButtons() {
    save.disabled = exporting;
    const canPng = !!(onExportPanoramic && report?.archiveId);
    savePng.hidden = !canPng;
    savePng.disabled = !canPng || exporting || externalBusy;
  }

  async function exportPanoramic() {
    if (!visits.length || exporting || externalBusy || !onExportPanoramic || !report?.archiveId) return;
    exporting = true;
    syncExportButtons();
    status.textContent = '正在准备导出全景 PNG…';
    try {
      const result = await onExportPanoramic(report.archiveId,report);
      status.textContent = typeof result === 'string' ? result : '';
    } catch (e) {
      status.textContent = '导出失败，'+(e.message || '请重试');
    } finally {
      exporting = false;
      syncExportButtons();
    }
  }

  async function exportMap() {
    if (!visits.length || exporting) return;
    if (!api?.saveFlowMap) { status.textContent = '当前客户端无法保存流程图。'; return; }
    exporting = true; syncExportButtons();
    const original = report;
    try {
      // Serialize cards individually. A 30,000-step session can have a visit at
      // every step, and building the entire SVG DOM would stall the renderer.
      const sharedVisits = Number.isInteger(original.shareOmitFrom) ? buildFlowVisits({
        ...original,frames:(original.frames || []).filter(index => index < original.shareOmitFrom),
      }) : visits;
      const count = sharedVisits.length, dim = dimensions(count);
      const serializer = new XMLSerializer();
      const parts = [serializer.serializeToString(sheet(dim)).replace(/<\/svg>$/,'')];
      const maxWidth = Math.max(48,Math.min(400,Math.floor(4096/Math.sqrt(count))));
      const encoder = new TextEncoder();
      let bytes = parts[0].length, yieldedAt = performance.now();
      function appendSvg(el) {
        el.removeAttribute('tabindex'); el.removeAttribute('role');
        const fragment = serializer.serializeToString(el).replace(' xmlns="'+NS+'"','');
        bytes += encoder.encode(fragment).length;
        if (bytes >= 96*1024*1024-6) throw Error('含截图的整图超出 96 MB');
        parts.push(fragment);
      }
      for (let i=0;i<count;i++) {
        if (original !== report) return;
        const v = sharedVisits[i], point = coord(i,dim.cols);
        if (!(i%8)) status.textContent = '正在整理全图 '+(i+1)+' / '+count;
        if (i+1 < count) appendSvg(arrow(point,coord(i+1,dim.cols),visits[i+1]));
        const g = card(v,i,point);
        if (v.frame != null && original.archiveId && api?.loadFrame) {
          placeThumbnail(g,await thumbnail(original.archiveId,v.frame,maxWidth,true,v.reconstructed));
        }
        appendSvg(g);
        if (performance.now()-yieldedAt > 32) {
          await new Promise(resolve => setTimeout(resolve,0));
          yieldedAt = performance.now();
        }
      }
      if (original !== report) return;
      parts.push('</svg>');
      const result = await api.saveFlowMap({title:original.title || original.sessionTitle || '访谈',svg:parts.join('')});
      status.textContent = result?.canceled || result === false ? '' : '全流程图已导出';
    } catch (e) { status.textContent = '导出失败，'+(e.message || '请重试'); }
    finally { exporting = false; syncExportButtons(); }
  }

  return {
    update(nextReport) {
      const sameSession = report && report.archiveId === nextReport.archiveId && report.startedAt === nextReport.startedAt;
      const sameData = sameSession && report.events === nextReport.events && report.frames === nextReport.frames &&
        report.reconstructed === nextReport.reconstructed;
      report = nextReport;
      syncExportButtons();
      if (sameData) {
        if (savedView && savedView.page === page) {
          fitMode = savedView.fitMode;
          zoom = savedView.zoom;
          if (fitMode) fitDrawing(); else applySize();
          viewport.scrollTo(savedView.left,savedView.top);
          scheduleVisibleThumbnails();
          markActive(activeSelector);
          savedView = null;
        } else if (fitMode) fitDrawing();
        return;
      }
      if (!sameSession) { thumbnails.clear(); page = 0; fitMode = true; savedView = null; activeSelector = ''; }
      visits = buildFlowVisits(report);
      visitAccents = assignVisitAccents(visits);
      page = Math.min(page,Math.max(0,Math.ceil(visits.length/limit)-1));
      status.textContent = ''; paint();
    },
    setJobBusy(busy) {
      externalBusy = !!busy;
      syncExportButtons();
    },
    restoreFocus(selector) {
      const target = drawing?.querySelector(selector || activeSelector);
      if (target) { markActive(selector || activeSelector); target.focus({preventScroll:true}); }
    },
    suspend() { generation++; cards=[]; visibleTasks=[]; queuedCards.clear(); report=null; visitAccents=[]; thumbnails.clear(); savedView = null; activeSelector = ''; }
  };
}
