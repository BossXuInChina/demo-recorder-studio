'use strict';

const panoramicWidthKey = 'studio.panoramic.width';
const panoramicWidthOptions = PanoramicSheet.ALLOWED_EXPORT_WIDTHS.map(width =>
  [String(width),width === 3840 ? '3840 px（4K 超清）' : '1920 px（高清）']);
let rememberedPanoramicWidth;

function preferredPanoramicWidth() {
  if (rememberedPanoramicWidth !== undefined) return rememberedPanoramicWidth;
  try {
    const saved = document.documentElement.dataset.panoramicWidth ?? localStorage.getItem(panoramicWidthKey);
    return PanoramicSheet.validateExportWidth(Number(saved));
  }
  catch { return PanoramicSheet.DEFAULT_EXPORT_WIDTH; }
}

function rememberPanoramicWidth(width) {
  const validated = PanoramicSheet.validateExportWidth(Number(width));
  rememberedPanoramicWidth = validated;
  try { localStorage.setItem(panoramicWidthKey,String(validated)); }
  catch { /* The chosen width still applies to the current export. */ }
  // Native WebKit uses an ephemeral data store. Keep its preference with the Native profile.
  window.studio?.setPanoramicWidth?.(validated).catch(() => {});
  return validated;
}

function createPanoramicView({api,root,onRebuild,onExportPanoramic}) {
  const {preparePanoramicSheet,buildPanoramicPage,findFrameSize,
    createPanoramicThumb,drawPanoramicSheet,encodePanoramicPng} = PanoramicSheet;
  const pngPrefix = 'data:image/png;base64,';
  const cacheLimit = 24 * 1024 * 1024;
  const sessions = new Map();
  const inset = 16;
  let report, model, cache, canvas, renderedPage;
  let sessionKey = '', reportKey = '', ticket = 0, page = 0;
  let active = false, loading = false, jobBusy = false, exporting = false;
  let zoom = 1, fitMode = true, drag;
  let width = preferredPanoramicWidth();

  function el(tag,cls,text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  function button(label,aria,handler) {
    const node = el('button','',label);
    node.type = 'button';
    node.setAttribute('aria-label',aria);
    node.addEventListener('click',handler);
    return node;
  }

  const bar = el('div','panoramic-bar');
  const summary = el('strong','panoramic-summary');
  const tools = el('div','panoramic-tools');
  const zoomLabel = el('output','panoramic-zoom');
  zoomLabel.setAttribute('aria-label','缩放比例');
  const smaller = button('−','缩小全景长图',() => zoomTo(zoom/1.25));
  const larger = button('＋','放大全景长图',() => zoomTo(zoom*1.25));
  const fit = button('适合宽度','适合宽度',() => zoomTo(fitZoom(),true));
  const actual = button('100%','原始尺寸 100%',() => zoomTo(1));
  const rebuild = button('后台补图','后台补图',async () => {
    try { await onRebuild?.(); }
    catch (error) { if (active) status.textContent = error.message || '无法开始后台补图。'; }
  });
  const save = button('导出 PNG','导出 PNG',exportPng);
  save.className = 'primary';
  const widthSelect = el('select','panoramic-width');
  widthSelect.setAttribute('aria-label','导出长图宽度');
  for (const [value,label] of panoramicWidthOptions) {
    const option = el('option','',label);
    option.value = value;
    widthSelect.append(option);
  }
  widthSelect.value = String(width);
  widthSelect.addEventListener('change',() => {
    changeWidth(rememberPanoramicWidth(widthSelect.value));
    if (active) void renderPage();
  });
  tools.append(smaller,zoomLabel,larger,fit,actual,rebuild,widthSelect,save);
  bar.append(summary,tools);

  const viewport = el('div','panoramic-viewport');
  viewport.tabIndex = 0;
  viewport.setAttribute('aria-label','全景长图，可滚动或按加号和减号缩放');
  const stage = el('div','panoramic-stage');
  viewport.append(stage);
  const paging = el('div','panoramic-pages');
  const prev = button('上一页','上一页',() => changePage(-1));
  const next = button('下一页','下一页',() => changePage(1));
  const pageLabel = el('span');
  paging.append(prev,pageLabel,next);
  const status = el('p','panoramic-status');
  status.setAttribute('role','status');
  root.replaceChildren(bar,viewport,paging,status);

  function syncControls() {
    rebuild.hidden = !(report?.archiveId && onRebuild && report.frames.length < report.events.length);
    rebuild.disabled = jobBusy || exporting;
    save.disabled = jobBusy || exporting || !report?.archiveId ||
      !(canvas && api?.savePanoramicPng || onExportPanoramic);
    widthSelect.disabled = exporting;
    smaller.disabled = larger.disabled = fit.disabled = actual.disabled = !canvas;
    fit.setAttribute('aria-pressed',String(fitMode));
    actual.setAttribute('aria-pressed',String(!fitMode && zoom === 1));
    zoomLabel.textContent = canvas ? Math.round(zoom * 100)+'%' : '—';
    paging.hidden = !(model?.pages > 1);
    if (model) {
      const {pages,total,width,slices} = model;
      summary.textContent = pages === 1
        ? '单页全景 · '+total+' 步 · '+width+'×'+slices[0].height
        : '第 '+(page+1)+' / '+pages+' 页 · '+width+'×'+slices[page].height+' · 共 '+total+' 步';
      summary.title = summary.textContent;
      pageLabel.textContent = (page+1)+' / '+pages+' 页';
      prev.disabled = exporting || page === 0;
      next.disabled = exporting || page === pages-1;
    } else {
      summary.textContent = '全景长图';
      summary.title = '';
    }
    viewport.setAttribute('aria-busy',String(loading));
  }

  function fitZoom() {
    return Math.max(0.05,(viewport.clientWidth - inset * 2)/canvas.width);
  }

  function zoomTo(value,fitWidth = false,anchor) {
    if (!canvas) return;
    fitMode = fitWidth;
    zoom = fitWidth ? value : Math.min(3,Math.max(0.1,value));
    const rect = canvas.getBoundingClientRect();
    const view = viewport.getBoundingClientRect();
    const x = anchor?.clientX ?? view.left + viewport.clientWidth/2;
    const y = anchor?.clientY ?? view.top + viewport.clientHeight/2;
    const ratioX = Math.max(0,Math.min(1,(x-rect.left)/rect.width));
    const ratioY = Math.max(0,Math.min(1,(y-rect.top)/rect.height));
    canvas.style.width = (canvas.width * zoom)+'px';
    const scaled = canvas.getBoundingClientRect();
    viewport.scrollLeft += scaled.left + scaled.width*ratioX - x;
    viewport.scrollTop += scaled.top + scaled.height*ratioY - y;
    viewport.classList.toggle('can-pan',viewport.scrollWidth > viewport.clientWidth);
    syncControls();
  }

  function applyZoom() {
    if (canvas) zoomTo(fitMode ? fitZoom() : zoom,fitMode);
  }

  function clearCanvas() {
    if (canvas) {
      canvas.remove();
      canvas.width = canvas.height = 1;
    }
    canvas = null;
    renderedPage = null;
    viewport.classList.remove('can-pan');
  }

  function changeWidth(nextWidth) {
    if (width === nextWidth) return;
    zoom *= width / nextWidth;
    width = nextWidth;
    widthSelect.value = String(width);
    model = null;
    clearCanvas();
  }

  async function loadFrame(id,index) {
    const frame = await api.loadFrame(id,index,true);
    if (!frame?.src?.startsWith(pngPrefix)) return null;
    return frame;
  }

  function getThumb(reader,index,store) {
    if (store.thumbs.has(index)) return store.thumbs.get(index);
    const pending = reader(index)
      .then(frame => frame && createPanoramicThumb(frame.src,frame.reconstructed))
      .catch(() => null);
    store.thumbs.set(index,pending);
    void pending.then(thumb => {
      const size = thumb?.src.length || 0;
      if (store.size + size > cacheLimit) store.thumbs.delete(index);
      else store.size += size;
    });
    return pending;
  }

  async function makePage(layout,index,isCurrent,reader,store) {
    const sheet = await buildPanoramicPage(layout,index,i => getThumb(reader,i,store),isCurrent);
    if (!sheet) return null;
    const drawn = await drawPanoramicSheet(sheet,isCurrent);
    return drawn && {canvas:drawn,missing:sheet.rows.filter(row => !row.image).length};
  }

  async function renderPage() {
    const generation = ++ticket;
    const isCurrent = () => active && ticket === generation;
    const current = report, store = cache;
    const reader = index => loadFrame(current.archiveId,index);
    loading = true;
    status.textContent = '正在生成全景预览…';
    syncControls();
    try {
      if (!model) {
        const frameSize = store.frameSize === undefined
          ? await findFrameSize(current.frames,async i => (await reader(i))?.src.slice(pngPrefix.length,pngPrefix.length+32),isCurrent)
          : store.frameSize;
        if (!isCurrent()) return;
        store.frameSize = frameSize;
        model = preparePanoramicSheet({...current,demoId:current.demoId || current.entryId},frameSize,{width});
        page = Math.min(page,model.pages-1);
        syncControls();
      }
      const drawn = await makePage(model,page,isCurrent,reader,store);
      if (!drawn) return;
      if (!isCurrent()) {
        drawn.canvas.width = drawn.canvas.height = 1;
        return;
      }
      canvas = drawn.canvas;
      renderedPage = drawn;
      canvas.setAttribute('role','img');
      canvas.setAttribute('aria-label',summary.textContent);
      stage.replaceChildren(canvas);
      applyZoom();
      viewport.scrollTo(0,0);
      status.textContent = '';
    } catch (error) {
      if (isCurrent()) status.textContent = error.message || '无法生成全景预览。';
    } finally {
      if (isCurrent()) { loading = false; syncControls(); }
    }
  }

  function changePage(delta) {
    if (!model || exporting || page+delta < 0 || page+delta >= model.pages) return;
    page += delta;
    clearCanvas();
    void renderPage();
  }

  async function exportPng() {
    if (!report?.archiveId || exporting || jobBusy) return;
    const current = report, layout = model, shown = renderedPage, targetWidth = width;
    const generation = ticket;
    const isCurrent = () => active && ticket === generation;
    async function exportInBackground() {
      const result = await onExportPanoramic?.(current.archiveId,current,{width:targetWidth});
      if (isCurrent() && typeof result === 'string') status.textContent = result;
    }
    exporting = true;
    syncControls();
    try {
      // The offscreen host saves multipage exports one page at a time.
      if (!shown || !api?.savePanoramicPng || layout.pages > 1 || Number.isInteger(current.shareOmitFrom)) {
        await exportInBackground();
        return;
      }
      status.textContent = '正在准备 PNG…';
      const encoded = await encodePanoramicPng(shown.canvas);
      if (!isCurrent()) return;
      const result = await api.savePanoramicPng({archiveId:current.archiveId,title:layout.title,
        pages:[encoded],missing:shown.missing,width:targetWidth});
      if (isCurrent()) status.textContent = result?.detail || '已取消长图导出。';
    } catch (error) {
      if (isCurrent()) status.textContent = error.message || '无法导出全景长图。';
    } finally {
      exporting = false;
      syncControls();
    }
  }

  viewport.addEventListener('wheel',event => {
    if ((!event.ctrlKey && !event.metaKey) || !canvas || !event.deltaY) return;
    event.preventDefault();
    zoomTo(zoom * (event.deltaY < 0 ? 1.12 : 1/1.12),false,event);
  },{passive:false});
  root.addEventListener('keydown',event => {
    if (!canvas || event.ctrlKey || event.metaKey || !['+','=','-'].includes(event.key)) return;
    event.preventDefault();
    zoomTo(zoom * (event.key === '-' ? 1/1.25 : 1.25));
  });
  viewport.addEventListener('pointerdown',event => {
    if (event.button !== 0 || event.target !== canvas || viewport.scrollWidth <= viewport.clientWidth) return;
    drag = {id:event.pointerId,x:event.clientX,y:event.clientY,left:viewport.scrollLeft,top:viewport.scrollTop};
    viewport.setPointerCapture(event.pointerId);
    viewport.classList.add('is-panning');
  });
  viewport.addEventListener('pointermove',event => {
    if (drag?.id !== event.pointerId) return;
    viewport.scrollTo(drag.left + drag.x - event.clientX,drag.top + drag.y - event.clientY);
  });
  viewport.addEventListener('lostpointercapture',() => {
    drag = null;
    viewport.classList.remove('is-panning');
  });
  new ResizeObserver(() => { if (active && fitMode) applyZoom(); }).observe(viewport);

  return {
    update(nextReport) {
      const wasActive = active;
      active = true;
      if (!wasActive) changeWidth(preferredPanoramicWidth());
      const frames = nextReport.frames || [];
      const reconstructed = nextReport.reconstructed || [];
      const id = JSON.stringify([nextReport.archiveId,nextReport.startedAt,nextReport.endedAt]);
      const mediaKey = JSON.stringify([frames,reconstructed]);
      const key = JSON.stringify([id,mediaKey,nextReport.events,nextReport.replayIssues,nextReport.frameDiagnostics,nextReport.sessionTitle,
        nextReport.title,nextReport.demoId,nextReport.origin,nextReport.phase]);
      if (key !== reportKey) {
        if (id !== sessionKey) {
          page = 0;
          fitMode = true;
        }
        sessionKey = id;
        reportKey = key;
        report = {...nextReport,frames};
        cache = sessions.get(id);
        if (cache?.mediaKey !== mediaKey) cache = {mediaKey,thumbs:new Map(),size:0};
        sessions.delete(id);
        sessions.set(id,cache);
        if (sessions.size > 3) sessions.delete(sessions.keys().next().value);
        model = null;
        clearCanvas();
        void renderPage();
      } else if (!wasActive) {
        if (canvas) applyZoom();
        else void renderPage();
      }
    },
    setJobBusy(busy) {
      jobBusy = busy;
      if (report) syncControls();
    },
    suspend() {
      if (!active) return;
      active = false;
      loading = false;
      ticket++;
      if (canvas) status.textContent = '';
    },
  };
}
