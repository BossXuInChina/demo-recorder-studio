'use strict';

const inputModality = document.documentElement.dataset;
const navigationKeys = new Set(['Tab','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown']);
const activationKeys = new Set(['Escape','Enter',' ']);
inputModality.inputModality = 'pointer';
window.addEventListener('keydown',event => {
  if (navigationKeys.has(event.key) || (inputModality.inputModality === 'keyboard' && activationKeys.has(event.key))) {
    inputModality.inputModality = 'keyboard';
  }
},true);
function markPointerInput() { inputModality.inputModality = 'pointer'; }
window.addEventListener('pointerdown',markPointerInput,true);
window.addEventListener('mousedown',markPointerInput,true);

const api = window.studio;
const byId = id => document.getElementById(id);
const imports = [...document.querySelectorAll('button[data-import]')];
const devices = [...document.querySelectorAll('button[data-device]')];
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const phaseLabels = {empty:'待导入', ready:'就绪', recording:'录制中', stopped:'已停止', review:'查看报告'};
const eventLabels = {activate:'激活', input:'填写', change:'修改', drag:'拖动', scroll:'滚动', zoom:'缩放', tap:'轻触', click:'点击', navigate:'页面切换', switch:'切换 Demo', keydown:'键盘操作'};
const inputLabels = {mouse:'鼠标', pointer:'指针', touch:'触屏', pen:'触笔', keyboard:'键盘', wheel:'滚轮', form:'表单', input:'输入', scroll:'滚动', unknown:'', manual:'手动'};
const filterNames = {all:'全部', hesitation:'犹豫', long:'长停顿', bursts:'连续点击'};
const mobileNames = /mobile|phone|移动|手机|成员权限管理|installation-order-status|安装订单/i;
const reportPageSize = 100;
const recentLimit = 150;
let state = {phase:'empty', title:'', entries:[], entryId:'', events:[]};
let liveState = state;
let archivedReport = null;
const reportHistory = [];
const returnLabels = {library:'返回会话库',preview:'返回录制台',home:'返回首页',report:'返回原报告'};
let busy = false;
let pendingLabel = '';
let localError = '';
let dismissedError = '';
let retryAction = null;
let entrySignature = '';
let device = 'desktop';
let pageIndex = 0;
let viewingSession = false;
let requestBounds = 0;
let lastBounds = '';
let pendingRoomView = null;
const openingDialogs = new Set();
document.addEventListener('close', scheduleBounds, true);
let timelineSignature = '';
let timelineEvents, timelineCount = 0;
let resyncRequest;
let reportSignature = '';
let reportEvents = null;
let prototypeSignature = '';
let timingReportKey = '';
let timingFilter = 'all';
let optionsSignature = '';
let demoTabsSignature = '';
let exportMessage = '';
let nameSuggestionKey = '';

let summaryCollapsed = false;
const summaryPreference = 'studio.review.summaryCollapsed';
try { summaryCollapsed = localStorage.getItem(summaryPreference) === 'true'; } catch {}

function syncSummary() {
  const review = document.body.dataset.phase === 'review';
  const collapsed = review && summaryCollapsed;
  document.body.dataset.summaryCollapsed = String(collapsed);
  const sidebar = byId('session-sidebar');
  sidebar.inert = collapsed;
  sidebar.setAttribute('aria-hidden',String(collapsed));
  byId('collapse-summary').hidden = !review;
  const toggle = byId('toggle-summary');
  toggle.hidden = !review;
  toggle.querySelector('span').textContent = collapsed ? '展开摘要' : '收起摘要';
  for (const button of [byId('collapse-summary'),toggle]) button.setAttribute('aria-expanded',String(!collapsed));
}

// Native WebKit uses an ephemeral data store, so restore its profile copy on launch.
let summaryTouched = false;
api?.getSummaryCollapsed?.().then(saved => {
  if (!summaryTouched && typeof saved === 'boolean') {
    summaryCollapsed = saved;
    syncSummary();
  }
}).catch(() => {});

function toggleSummary() {
  summaryTouched = true;
  summaryCollapsed = !summaryCollapsed;
  try { localStorage.setItem(summaryPreference,String(summaryCollapsed)); } catch {}
  api?.setSummaryCollapsed?.(summaryCollapsed).catch(() => {});
  byId('toggle-summary').focus({preventScroll:true});
  const workspace = document.querySelector('.workspace');
  workspace.classList.add('summary-animating');
  syncSummary();
  const transitions = workspace.getAnimations();
  Promise.allSettled(transitions.map(animation => animation.finished)).then(() => {
    if (!workspace.getAnimations().length) workspace.classList.remove('summary-animating');
  });
}
byId('collapse-summary').addEventListener('click',toggleSummary);
byId('toggle-summary').addEventListener('click',toggleSummary);

let library;
const roomTools = createRoomTools({api,byId,node,getState:() => liveState,perform,openDialog,
  enterRoom() {
    clearArchivedReports();
    state = liveState;
    viewingSession = false;
    setLibraryVisible(false);
    render();
    byId('manage-rooms').focus({preventScroll:true});
  },
  refreshLibrary:() => library.visible && library.refresh(),
});

const player = createStepPlayer({
  api,byId,node,eventText,eventTime,
  onStep:selectReportRow,
  onRebuild:(id,title) => library.rebuildOne(id,title),
  onExportPanoramic:(id,report,options) => library.exportLongshotOne(id,report,options),
  getSessionJob:id => library?.getSessionJob(id),
  onReturn:restoreDetailsOrigin,
});

library = createSessionLibrary({
  api,byId,node,asDate,ask:roomTools.ask,
  canOpen:() => liveState.phase !== 'recording',
  onOpen:(report,fromLibrary) => showArchivedReport(report,fromLibrary || liveState.phase === 'empty' ? 'library' : 'preview'),
  onChanged:refreshArchivedReport,
  onDeleted(removedIds) {
    // Drop deleted reports from the return path, including a report underneath the library.
    for (let i = reportHistory.length - 1; i >= 0; i--) {
      if (removedIds.includes(reportHistory[i].report?.archiveId)) reportHistory.splice(i,1);
    }
    if (archivedReport && removedIds.includes(archivedReport.archiveId)) {
      archivedReport = reportHistory.pop()?.report || null;
      state = archivedReport || liveState;
      reportSignature = '';
      render();
    }
  },
  onJobChange:() => player.refreshJobStatus(),
});

function closeRoomPage() {
  pendingRoomView = null;
  roomTools.setVisible(false);
}

function setLibraryVisible(show) {
  if (show && liveState.phase === 'recording') return;
  closeRoomPage();
  library.setVisible(show);
}

async function openRoomPage() {
  const request = {};
  pendingRoomView = request;
  try {
    // Hide the host's separate preview surface before revealing the page.
    lastBounds = 'null';
    await api.setPreviewBounds(null);
    if (pendingRoomView !== request || busy || liveState.phase === 'recording') return;
    if (library.visible) library.setVisible(false);
    roomTools.setVisible(true);
  } catch (error) {
    if (pendingRoomView === request) {
      lastBounds = '';
      localError = error.message || String(error);
    }
  } finally {
    if (pendingRoomView === request) pendingRoomView = null;
    render();
  }
}

function setupAppearance() {
  const dialog = byId('appearance-dialog');
  const launcher = byId('open-appearance');
  const root = document.documentElement;
  const error = byId('appearance-error');
  const caption = byId('appearance-caption');
  let saved;
  let revision = 0;
  let writes = Promise.resolve();

  function display(value) {
    root.dataset.theme = value.theme;
    root.dataset.glassIntensity = value.intensity;
    for (const radio of dialog.querySelectorAll('input[type=radio]')) {
      radio.checked = value[radio.name] === radio.value;
    }
    for (const radio of dialog.querySelectorAll('input[name=intensity]')) radio.disabled = value.theme === 'paper';
    const mac = api.platform === 'darwin';
    const usesFallback = value.theme !== 'paper' && (!mac || (value.theme === 'glass' && root.dataset.liquidGlass !== 'true'));
    caption.setAttribute('aria-hidden', String(!usesFallback));
    caption.textContent = mac ? '当前宿主使用 macOS 磨砂材质呈现液态折射。' : '当前系统使用暖色半透明界面呈现材质。';
  }
  function showError(reason) {
    error.textContent = reason.message || String(reason);
    error.hidden = false;
  }
  api.getAppearance().then(value => {
    saved = value;
    display(value);
    launcher.hidden = false;
  }).catch(reason => {
    localError = '无法读取外观设置。' + (reason.message || '');
    render();
  });
  launcher.addEventListener('click', () => openDialog(dialog));
  bindBackdropClose(dialog, () => dialog.close());
  byId('appearance-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    launcher.focus({preventScroll:true});
  });
  dialog.addEventListener('change', event => {
    if (!event.target.matches('input[type=radio]')) return;
    const next = {theme:root.dataset.theme, intensity:root.dataset.glassIntensity, [event.target.name]:event.target.value};
    const id = ++revision;
    error.hidden = true;
    display(next);
    writes = writes.then(async () => {
      try { saved = await api.setAppearance(next); }
      catch (reason) {
        if (id === revision) { display(saved); showError(reason); }
      }
    });
  });
}

async function openDialog(dialog) {
  if (openingDialogs.has(dialog) || dialog.open) return false;
  openingDialogs.add(dialog);
  try {
    // Native child views sit above the HTML top layer. Wait for the host to hide
    // the view, including when a resize or import publishes during this IPC.
    lastBounds = 'null';
    await api?.setPreviewBounds(null);
    dialog.showModal();
    return true;
  } catch (reason) {
    lastBounds = '';
    localError = reason.message || String(reason);
    render();
    return false;
  } finally {
    openingDialogs.delete(dialog);
    scheduleBounds();
  }
}

function selectReportRow(index) {
  const timing = StepTiming.analyze(state.events);
  const position = timingFilter === 'all' ? index : timing[timingFilter].indexOf(index);
  if (position >= 0) {
    pageIndex = Math.floor(position / reportPageSize);
    renderReport();
  }
  markSelectedRow();
}

function restoreDetailsOrigin(origin) {
  if (!origin || origin.pane !== 'details') return;
  timingFilter = origin.filter || 'all';
  pageIndex = origin.pageIndex ?? 0;
  reportSignature = '';
  renderReport();
  const scroller = byId('report-detail');
  if (Number.isFinite(origin.scrollTop)) scroller.scrollTop = origin.scrollTop;
  const row = byId('report-rows').querySelector('[data-step="'+origin.step+'"]');
  if (row) {
    row.focus({preventScroll:true});
    row.scrollIntoView({block:'nearest'});
  }
}

function markSelectedRow() {
  const rows = byId('report-rows');
  rows.querySelector('[aria-current="step"]')?.removeAttribute('aria-current');
  rows.querySelector('[data-step="'+player.step+'"]')?.setAttribute('aria-current','step');
  const strip = byId('timing-strip');
  strip.querySelector('[aria-current="step"]')?.removeAttribute('aria-current');
  const current = strip.querySelector('[data-step="'+player.step+'"]');
  for (const button of strip.querySelectorAll('button')) button.tabIndex = -1;
  if (current) current.setAttribute('aria-current','step');
  const first = current || strip.firstElementChild;
  if (first) first.tabIndex = 0;
  byId('timing-description').textContent = current?.title || '';
}

function clearArchivedReports() {
  archivedReport = null;
  reportHistory.length = 0;
}

function currentReportOrigin() {
  if (library.visible) return 'library';
  if (archivedReport || viewingSession || liveState.phase === 'review') return 'report';
  return liveState.phase === 'empty' ? 'home' : 'preview';
}

function showArchivedReport(next,returnTo = currentReportOrigin()) {
  if (liveState.phase === 'recording') return false;
  if (returnTo === 'preview' || returnTo === 'home') {
    clearArchivedReports();
    viewingSession = false;
  }
  reportHistory.push({returnTo,report:archivedReport});
  archivedReport = {...next,events:next.events || [],entries:next.entries || []};
  state = archivedReport;
  if (library.visible) setLibraryVisible(false);
  else closeRoomPage();
  pageIndex = 0;
  reportSignature = '';
  exportMessage = '';
  localError = '';
  dismissedError = '';
  retryAction = null;
  render();
  byId('show-replay').focus({preventScroll:true});
  return true;
}

async function refreshArchivedReport() {
  const previous = archivedReport;
  if (!previous) return;
  const next = await api.openSession(previous.archiveId);
  if (archivedReport !== previous || !next) return;
  archivedReport = {...next,events:next.events || [],entries:next.entries || []};
  state = archivedReport;
  render();
}

function node(tag, className, content) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (content !== undefined) el.textContent = content;
  return el;
}

function toTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value) return null;
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : null;
}

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = n => String(n).padStart(2, '0');
  return (s >= 3600 ? pad(Math.floor(s / 3600)) + ':' : '') + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60);
}

function eventTime(event, precise = false) {
  const raw = toTime(event.at);
  if (raw === null) return '—';
  const start = toTime(state.startedAt);
  if (start !== null) {
    const elapsed = Math.max(0, raw >= 1e11 || raw >= start ? raw - start : raw);
    return duration(elapsed) + (precise ? '.' + String(Math.floor(elapsed % 1000)).padStart(3,'0') : '');
  }
  return raw >= 1e11 ? timestamp.format(raw) : duration(raw);
}

function asDate(value) {
  const t = toTime(value);
  return t !== null ? timestamp.format(t) : '—';
}

function clock() {
  const start = toTime(state.startedAt);
  const last = state.phase === 'recording' ? Date.now() : toTime(state.endedAt) ?? toTime(state.events.at(-1)?.at);
  const elapsed = start === null || last === null ? 0 : Math.max(0,last - start);
  const time = byId('clock');
  time.textContent = elapsed > 0 && elapsed < 1000 && state.phase !== 'recording' ? '< 1 秒' : duration(elapsed);
  time.title = elapsed + ' ms';
}

function eventText(event) {
  const via = inputLabels[event.via] ?? event.via ?? '';
  const action = eventLabels[event.type] ?? event.type ?? '操作';
  if (event.type === 'switch') {
    return {title:'切换 Demo',detail:'',view:[event.fromDemoName,event.demoName].filter(Boolean).join(' → '),result:''};
  }
  const view = [event.view,event.nextView && event.nextView !== event.view ? event.nextView : ''].filter(Boolean).join(' → ');
  const context = [event.demoName,view+(event.pageOrigin === 'inferred' ? '（重演推断）' : '')].filter(Boolean).join(' · ');
  const burst = StepTiming.burstInfo(event);
  const result = stepResult(event);
  return {
    title: event.target || action,
    detail: event.type === 'keydown' ? (event.target ? action : '') : [event.target ? action : '',via].filter(Boolean).join(' · '),
    view: context, burst, result: burst ? result.replace(/^连续点击 \d+ 次(?: · |$)/,'') : result,
  };
}

function renderTimeline() {
  const events = state.events;
  const timeline = byId('timeline');
  const limitInfo = byId('timeline-limit');
  byId('timeline-empty').hidden = events.length > 0;
  byId('empty-heading').textContent = state.phase === 'recording' ? '等待第一个操作' : state.phase === 'stopped' ? '本次没有记录到行为' : '等待录制';
  byId('empty-detail').textContent = state.phase === 'recording' ? '请在左侧 Demo 中进行操作。' : state.phase === 'stopped' ? '可以重新开始录制，或导出这次会话。' : '开始录制后，在 Demo 中的操作会依次显示在这里。';
  limitInfo.hidden = events.length <= recentLimit;
  if (!limitInfo.hidden) limitInfo.textContent = '最近 ' + recentLimit + ' 个行为，完整记录可导出。';
  const signature = JSON.stringify([state.entryId,state.startedAt,events.length,events.at(-1)]);
  if (timelineEvents === events && timelineSignature === signature) return;
  const append = timelineEvents === events && timelineCount > 0 && timelineCount <= events.length;
  timelineSignature = signature;
  timelineEvents = events;
  const follow = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 45;
  // The previous final row can change when a newly mounted Demo reports its page.
  const start = Math.max(0,events.length-recentLimit,append ? timelineCount-1 : 0);
  if (append) {
    timeline.lastElementChild?.remove();
    const keep = recentLimit - (events.length-start);
    while (timeline.childElementCount > keep) timeline.firstElementChild.remove();
  } else timeline.replaceChildren();
  timelineCount = events.length;
  const rows = document.createDocumentFragment();
  for (const event of events.slice(start)) {
    const { title, detail, view, result, burst } = eventText(event);
    const item = node('li');
    item.append(node('time','',eventTime(event)));
    const description = node('div');
    description.append(node('span','event-title',title));
    if (burst) {
      const badge = node('span','click-burst-badge',burst.label);
      badge.title = burst.title;
      description.append(badge);
    }
    [ [detail,view].filter(Boolean).join(' · '), result ].filter(Boolean).forEach(s => description.append(node('span','event-meta',s)));
    item.append(description);
    rows.append(item);
  }
  timeline.append(rows);
  if (follow) timeline.scrollTop = timeline.scrollHeight;
}

function jumpToInterval(mode, stepIndex) {
  if (mode === 'step' && Number.isInteger(stepIndex)) {
    timingFilter = 'all';
    pageIndex = Math.floor(stepIndex / reportPageSize);
    reportSignature = '';
    player.showPane('details', true);
    renderReport();
    player.select(stepIndex, true, 'details');
    const row = byId('report-rows').querySelector('[data-step="'+stepIndex+'"]');
    row?.focus({preventScroll:true});
    row?.scrollIntoView({block:'center'});
    return;
  }
  timingFilter = mode;
  pageIndex = 0;
  reportSignature = '';
  player.showPane('details', true);
  renderReport();
  byId('report-detail').scrollTop = 0;
  const firstRow = byId('report-rows').querySelector('tr[data-step]');
  firstRow?.focus({preventScroll:true});
}

function renderReportStats(events,timing) {
  const counts = {activate:0,scroll:0,drag:0,input:0,navigate:0,switch:0,zoom:0,keydown:0};
  const names = new Set();
  const genericViews = new Set(['演示页面','历史页面','未标记页面']);
  events.forEach(event => {
    if (Object.hasOwn(counts,event.type)) counts[event.type]++;
    for (const [name,pageId] of [[event.view,event.pageId],[event.nextView,event.nextPageId]]) {
      if (name && !genericViews.has(name)) names.add([event.demoKey || event.demoName || '',pageId || name].join('/'));
    }
  });
  function populate(id,metrics) {
    const fragment = document.createDocumentFragment();
    for (const [label,value,action] of metrics) {
      const dt = node('dt','',label);
      if (action?.title) dt.title = action.title;
      const dd = node('dd');
      if (action?.onClick) {
        const btn = node('button','stat-jump',String(value));
        btn.type = 'button';
        if (action.tone) btn.dataset.tone = action.tone;
        btn.title = action.buttonTitle || '定位到对应步骤';
        btn.addEventListener('click',action.onClick);
        dd.append(btn);
      } else {
        dd.textContent = String(value);
      }
      fragment.append(dt,dd);
    }
    byId(id).replaceChildren(fragment);
  }
  const actions = [['激活',counts.activate]];
  if (timing.bursts.length) actions.push(['连续点击',timing.bursts.length+' 组',{
    buttonTitle:'在行为明细中筛选连续点击',tone:'burst',onClick:() => jumpToInterval('bursts'),
  }]);
  actions.push(['滚动',counts.scroll],['拖动',counts.drag],['填写',counts.input]);
  if (counts.zoom) actions.push(['缩放',counts.zoom]);
  if (counts.keydown) actions.push(['键盘',counts.keydown]);
  if (counts.navigate) actions.push(['独立页面切换',counts.navigate]);
  if (counts.switch) actions.push(['切换 Demo',counts.switch]);
  populate('action-stats',[...actions,['识别页面',names.size]]);
  byId('interval-empty').hidden = timing.valid > 0;
  populate('interval-stats',timing.valid ? [
    ['平均间隔',StepTiming.format(timing.sum/timing.valid)],
    ['最长间隔',StepTiming.format(timing.longest)+'（第 '+timing.longestIndex+'–'+(timing.longestIndex+1)+' 步）',{
      buttonTitle:'在行为明细中定位第 '+(timing.longestIndex+1)+' 步',
      onClick:() => jumpToInterval('step',timing.longestIndex),
    }],
    ['3–8 秒（犹豫）',timing.hesitation.length+' 次',timing.hesitation.length ? {
      title:'3 秒至不足 8 秒', tone:'hesitation', buttonTitle:'筛选 3 秒至不足 8 秒的犹豫步骤',
      onClick:() => jumpToInterval('hesitation'),
    } : {title:'3 秒至不足 8 秒'}],
    ['≥8 秒（长停顿）',timing.long.length+' 次',timing.long.length ? {
      title:'8 秒及以上', tone:'long', buttonTitle:'筛选 8 秒及以上的长停顿步骤',
      onClick:() => jumpToInterval('long'),
    } : {title:'8 秒及以上'}],
  ] : []);
}

function renderReport() {
  const events = state.events;
  const key = JSON.stringify([state.archiveId,state.entryId,state.startedAt]);
  if (timingReportKey !== key) { timingReportKey = key; timingFilter = 'all'; pageIndex = 0; }
  const timing = StepTiming.analyze(events);
  const matching = timing[timingFilter];
  const pages = Math.max(1, Math.ceil(matching.length / reportPageSize));
  pageIndex = Math.max(0,Math.min(pageIndex, pages - 1));
  const signature = JSON.stringify([key,state.endedAt,events.length,pageIndex,timingFilter,state.provenance,state.demos]);
  if (reportSignature === signature && reportEvents === events) return;
  const changedEvents = reportEvents !== events;
  reportEvents = events; reportSignature = signature;
  byId('report-count').textContent = events.length.toLocaleString('zh-CN') + ' 条记录';
  byId('report-empty').hidden = matching.length > 0;
  byId('report-empty').textContent = events.length ? '本场没有符合筛选条件的操作。' : '这份报告没有行为记录。';
  byId('step-timing').hidden = events.length === 0;
  const rows = document.createDocumentFragment();
  const ticks = document.createDocumentFragment();
  const start = pageIndex * reportPageSize;
  const visible = matching.slice(start,start+reportPageSize);
  for (const filter of byId('timing-filters').querySelectorAll('button')) {
    const type = filter.dataset.gapFilter;
    filter.hidden = type === 'bursts' && timing.bursts.length === 0;
    filter.setAttribute('aria-pressed',String(timingFilter === type));
    filter.textContent = filterNames[type]+' '+timing[type].length;
  }
  byId('timing-range').textContent = visible.length ?
    '第 '+(visible[0]+1)+(visible.length > 1 ? '–'+(visible.at(-1)+1) : '')+' 步'+(timingFilter === 'all' ? '' : ' · '+visible.length+' 个命中') : '';
  for (const index of visible) {
    const event = events[index];
    const ms = timing.ms[index], kind = StepTiming.classify(ms,index);
    const info = eventText(event);
    const gesture = gestureDescription(event);
    const tick = node('button','timing-tick');
    tick.dataset.step = index;
    tick.dataset.tone = kind;
    tick.title = '第 '+(index+1)+' 步 · '+info.title+' · '+StepTiming.describe(ms,index);
    tick.setAttribute('aria-label',tick.title); tick.tabIndex = -1;
    ticks.append(tick);
    const tr = node('tr');
    tr.dataset.step = index;
    tr.tabIndex = -1;
    const target = node('td');
    const select = node('button','report-step-link',info.title);
    select.type = 'button';
    select.setAttribute('aria-label','查看第 '+(index+1)+' 步，'+info.title+(info.burst ? '，'+info.burst.title : ''));
    target.append(select);
    if (info.burst) {
      const badge = node('span','click-burst-badge',info.burst.label);
      badge.title = info.burst.title;
      target.append(badge);
    }
    target.append(node('span','event-meta',[info.detail,gesture].filter(Boolean).join(' · ')));
    const result = node('td');
    result.append(node('span','event-result',info.result || info.view || '—'));
    if (info.result && info.view) result.append(node('span','event-meta',info.view));
    const stepCell = node('td','table-time');
    stepCell.append(node('span','timing-step-no','第 '+(index+1)+' 步'),node('time','',eventTime(event,true)));
    const gap = node('td','timing-value');
    gap.dataset.tone = kind;
    gap.title = StepTiming.describe(ms,index);
    gap.append(node('span','timing-gap',ms === null ? StepTiming.labels[kind] : StepTiming.format(ms)));
    if (kind === 'hesitation' || kind === 'long') gap.append(node('span','timing-severity',StepTiming.labels[kind]));
    tr.append(stepCell,gap,target,result);
    rows.append(tr);
  }
  byId('report-rows').replaceChildren(rows);
  byId('timing-strip').replaceChildren(ticks);
  markSelectedRow();
  byId('report-pagination').hidden = pages <= 1;
  byId('previous-page').disabled = pageIndex === 0;
  byId('next-page').disabled = pageIndex === pages - 1;
  byId('page-label').textContent = (pageIndex + 1) + ' / ' + pages;
  byId('summary-start').textContent = asDate(state.startedAt);
  byId('summary-end').textContent = asDate(state.endedAt);
  if (changedEvents) renderReportStats(events,timing);
}

function renderArchivedPrototypes() {
  const {archiveId,provenance} = state;
  const demos = Array.isArray(state.demos) ? state.demos : [];
  const list = byId('prototype-versions');
  const section = byId('prototype-summary');
  section.hidden = !archiveId && !Array.isArray(state.demos);
  const signature = JSON.stringify([archiveId,provenance,demos]);
  if (prototypeSignature !== signature) {
    prototypeSignature = signature;
    byId('prototype-source').textContent = !demos.length ? '尚未关联原型'
      : provenance === 'associated' ? '录制后补充关联' : provenance === 'recorded' ? '录制时保存' : '已关联';
    list.replaceChildren(...demos.map(({alias,entryId,versionId,available}) => {
      const item = node('li');
      const version = node('span','prototype-version','版本 '+String(versionId || '').slice(0,8));
      version.title = versionId || '';
      item.append(node('strong','',alias),version);
      if (available === false) {
        item.append(node('p','prototype-missing','本机缺少此版本，请导入对应的 Demo。'));
        return item;
      }
      const actions = node('div','prototype-actions');
      for (const [label,method,task] of [
        ['预览','previewArchivedDemo',() => api.previewArchivedDemo(versionId,entryId,alias)],
        ['位置','openDemoSnapshotFolder',() => api.openDemoSnapshotFolder(versionId)],
        ['导出','exportDemoSnapshot',async () => {
          const result = await api.exportDemoSnapshot(versionId,alias);
          if (result && state.archiveId === archiveId) exportMessage = '已导出归档原型「'+result.folder+'」。';
        }],
      ]) {
        if (!api?.[method]) continue;
        const button = node('button','quiet-button',label);
        button.type = 'button';
        button.setAttribute('aria-label',label+' '+alias);
        if (method === 'openDemoSnapshotFolder') button.title = api.platform === 'darwin' ? '在访达中显示快照' : '打开快照目录';
        button.addEventListener('click',() => perform(label+'归档原型',task));
        actions.append(button);
      }
      if (actions.childElementCount) item.append(actions);
      return item;
    }));
  }
  for (const button of list.querySelectorAll('button')) button.disabled = busy;
}

function scheduleBounds() {
  if (!api || requestBounds) return;
  requestBounds = requestAnimationFrame(() => {
    requestBounds = 0;
    const host = byId('preview-host');
    const rect = host.getBoundingClientRect();
    const bounds = !library.visible && !roomTools.visible && !pendingRoomView && !openingDialogs.size &&
      !document.querySelector('dialog[open]') && !host.hidden && rect.width > 0 && rect.height > 0
      ? {x:Math.round(rect.x), y:Math.round(rect.y), width:Math.round(rect.width), height:Math.round(rect.height)} : null;
    const key = JSON.stringify(bounds);
    if (key === lastBounds) return;
    lastBounds = key;
    api.setPreviewBounds(bounds).catch(() => { lastBounds = ''; });
  });
}

function renderDemoTabs(entries, activeId, disabled) {
  const tabs = byId('demo-tabs');
  const picker = byId('entry-picker');
  if (!tabs || !picker) return;
  const useTabs = entries.length >= 2 && entries.length <= 4;
  const singleDemo = entries.length <= 1;
  tabs.hidden = !useTabs;
  picker.classList.toggle('sr-only', useTabs || singleDemo);
  if (!useTabs) return;
  const key = JSON.stringify([activeId, disabled, entries.map(e => [e.id, e.title, e.available])]);
  if (key === demoTabsSignature) return;
  demoTabsSignature = key;
  const frag = document.createDocumentFragment();
  entries.forEach((item, idx) => {
    const title = item.title || item.path || item.id;
    const btn = node('button', 'demo-tab', (idx + 1) + '. ' + title);
    btn.type = 'button';
    btn.dataset.entryId = item.id;
    btn.title = title + (item.available === false ? '（未附原型）' : '');
    btn.setAttribute('aria-pressed', String(item.id === activeId));
    btn.disabled = disabled || item.available === false;
    frag.append(btn);
  });
  tabs.replaceChildren(frag);
}

function render() {
  const { phase, entries, events } = state;
  const recording = phase === 'recording';
  const review = phase === 'review' || (phase === 'stopped' && viewingSession);
  const libraryOpen = library.visible;
  const roomsOpen = roomTools.visible;
  const workspaceHidden = libraryOpen || roomsOpen;
  document.documentElement.dataset.platform = api?.platform || '';
  document.documentElement.dataset.fullscreen = String(!!liveState.windowFullscreen);
  document.body.dataset.phase = libraryOpen ? 'library' : roomsOpen ? 'rooms' : review ? 'review' : phase;
  syncSummary();
  document.querySelector('.workspace').hidden = workspaceHidden;
  const empty = phase === 'empty';
  const locked = busy || !!state.loading;
  byId('brand-home').disabled = locked || liveState.phase === 'recording';
  document.querySelector('.appbar').inert = !!state.demoFullscreen;
  document.querySelector('.workspace').inert = !!state.demoFullscreen;
  byId('notice').inert = !!state.demoFullscreen;
  const entry = entries.find(item => item.id === state.entryId);
  const activeRoom = (liveState.rooms || []).find(r => r.id === liveState.roomId);
  const fileTitle = (review ? state.sessionTitle : '') || state.title || entry?.title || entry?.path || '本地 Demo';
  roomTools.update(liveState,locked);
  library.updateRooms(liveState.rooms || []);
  library.updateRecording(liveState.phase === 'recording');
  const signature = JSON.stringify([state.entryId,entry?.path ?? '',state.title]);
  if (!archivedReport && entrySignature !== signature) {
    entrySignature = signature;
    const hint = entry?.surface || [entry?.path,state.title,state.entryId].filter(Boolean).join(' ');
    device = mobileNames.test(hint) ? 'mobile' : 'desktop';
  }
  const section = byId('section-name');
  section.hidden = empty && !workspaceHidden && !activeRoom;
  section.textContent = libraryOpen
    ? '会话库'
    : roomsOpen ? '作战室管理'
    : review
      ? '行为报告'
      : recording
        ? '录制中 · ' + (state.sessionTitle || '访谈')
        : activeRoom
          ? '作战室 · ' + activeRoom.name
          : '录制工作区';
  byId('workspace-title').textContent = empty ? '导入本地 Demo' : fileTitle;
  byId('workspace-title').title = fileTitle;
  byId('workspace-title').classList.toggle('long-title',Array.from(fileTitle).length>22);
  const emptyBadge = byId('empty-room-badge');
  if (emptyBadge) {
    emptyBadge.hidden = !empty || !activeRoom;
    emptyBadge.textContent = activeRoom ? '作战室 · ' + activeRoom.name : '';
  }
  const description = byId('entry-description');
  const start = toTime(state.startedAt);
  if (review) {
    description.textContent = start === null ? '' : new Date(start).toLocaleDateString('zh-CN',{year:'numeric',month:'long',day:'numeric'});
    if (state.recovered) description.textContent = '中断恢复 · '+description.textContent;
    if (state.archiveWarning) description.textContent += ' · '+state.archiveWarning;
    if (state.sessionTitle) {
      const demoNames = [...new Set(events.map(e => e.demoName).filter(Boolean))];
      if (!demoNames.length && state.demos?.length) demoNames.push(...state.demos.map(d => d.alias));
      if (!demoNames.length) {
        const fallback = archivedReport || phase === 'review' ? state.entryId : state.title;
        if (fallback && fallback !== state.sessionTitle) demoNames.push(fallback);
      }
      if (demoNames.length) description.textContent = [description.textContent,demoNames.join(' / ')].filter(Boolean).join(' · ');
    }
  } else {
    const scopeLabel = activeRoom ? '作战室：' + activeRoom.name : '快速录制';
    const countLabel = entries.length ? '共 ' + entries.length + ' 个 Demo' : '';
    const pathLabel = entry?.path || entry?.entryId || '';
    description.textContent = [scopeLabel, countLabel, pathLabel].filter(Boolean).join(' · ');
  }
  description.title = description.textContent;
  description.hidden = !description.textContent;
  byId('device-switch').hidden = review || empty;
  const back = byId('back-to-preview');
  back.hidden = !review || (!archivedReport && phase !== 'stopped');
  back.querySelector('span').textContent = returnLabels[reportHistory.at(-1)?.returnTo || 'preview'];
  byId('view-session').hidden = phase !== 'stopped' || review;
  byId('view-session').disabled = locked;
  byId('import-status').hidden = !empty || !locked;
  byId('import-status').textContent = pendingLabel || (state.loading ? '载入中…' : '');
  const fullscreen = byId('demo-fullscreen');
  fullscreen.hidden = device !== 'desktop' || review || empty;
  fullscreen.disabled = locked || state.previewReady === false || !!state.demoFullscreen;
  byId('file-tools').hidden = empty || !!archivedReport || (review && phase !== 'review');
  byId('entry-wrap').hidden = review || !entries.length || (!api?.renameDemo && !api?.removeDemo && entries.length <= 1);
  byId('rename-demo').hidden = !api?.renameDemo || recording;
  byId('rename-demo').disabled = locked;
  const removeDemoBtn = byId('remove-demo');
  if (removeDemoBtn) {
    removeDemoBtn.hidden = !api?.removeDemo || recording || !entries.length;
    removeDemoBtn.disabled = locked;
  }
  const switchHint = byId('recording-switch-hint');
  if (switchHint) switchHint.hidden = !recording || entries.length < 2;
  const replaceTools = byId('replace-tools');
  if (replaceTools) replaceTools.hidden = recording;
  const optsKey = JSON.stringify(entries);
  if (optsKey !== optionsSignature) {
    optionsSignature = optsKey;
    byId('entry-picker').replaceChildren(...entries.map(item => {
      const title = item.title || item.path || item.id;
      const opt = node('option','',item.available === false ? title+' · 未附原型' : title);
      opt.value = item.id;
      opt.disabled = item.available === false;
      return opt;
    }));
  }
  const pickerDisabled = locked || entries.length < 2 || (recording && !api?.nextParticipant);
  byId('entry-picker').value = state.entryId;
  byId('entry-picker').disabled = pickerDisabled;
  renderDemoTabs(entries, state.entryId, pickerDisabled);
  imports.forEach(button => { button.disabled = locked || recording; });
  devices.forEach(button => {
    button.disabled = locked || recording || empty;
    button.setAttribute('aria-pressed',String(button.dataset.device === device));
  });
  byId('preview-shell').classList.toggle('mobile', device === 'mobile');
  byId('preview-shell').hidden = review;
  byId('drop-zone').hidden = !empty;
  byId('preview-host').hidden = workspaceHidden || empty || review || state.previewReady === false;
  const libButton = byId('open-library');
  libButton.hidden = !api?.listSessions;
  libButton.disabled = locked || liveState.phase === 'recording';
  libButton.setAttribute('aria-expanded',String(libraryOpen));
  libButton.querySelector('span').textContent = libraryOpen ? (review ? '返回报告' : empty ? '返回首页' : '返回录制台') : '会话库';
  byId('open-report').hidden = workspaceHidden;
  byId('open-report').disabled = locked || liveState.phase === 'recording';
  byId('report-view').hidden = !review;
  byId('timeline-section').hidden = review;
  byId('summary-section').hidden = !review;
  byId('session-heading').textContent = review ? '会话摘要' : '录制会话';
  byId('phase').hidden = review;
  byId('phase').textContent = pendingLabel || (state.loading ? '载入中' : phaseLabels[phase] || '');
  byId('phase').dataset.phase = phase;
  const stoppedBanner = byId('stopped-session-banner');
  if (stoppedBanner) {
    stoppedBanner.hidden = phase !== 'stopped' || review;
    if (!stoppedBanner.hidden) {
      const endedTitle = state.sessionTitle || fileTitle;
      stoppedBanner.textContent = state.archiveId
        ? '已保存「' + endedTitle + '」至会话库'
        : '刚结束：' + endedTitle;
    }
  }
  const inputName = byId('session-name-input');
  const fieldName = byId('session-name-field');
  fieldName.hidden = !api?.createRoom || review || empty;
  fieldName.querySelector('label').textContent = phase === 'stopped' ? '下一位访谈名称' : recording ? '当前访谈' : '访谈名称';
  inputName.readOnly = recording;
  inputName.disabled = locked;
  const nextName = recording ? state.sessionTitle || '' : state.suggestedTitle || '';
  const nameKey = JSON.stringify([state.roomId,phase,nextName,state.startedAt]);
  if (nameKey !== nameSuggestionKey) { nameSuggestionKey = nameKey; inputName.value = nextName; }
  byId('next-participant').hidden = !api?.nextParticipant || !recording || review;
  byId('next-participant').disabled = locked;
  byId('count').textContent = events.length.toLocaleString('zh-CN');
  clock();
  const record = byId('record');
  record.hidden = review;
  const firstAvailable = entries.find(d => d.available !== false);
  const captureNote = byId('capture-note');
  captureNote.hidden = review || empty;
  if (recording) {
    captureNote.textContent = entries.length >= 2
      ? '切 Demo 记入本场；点「下一位」将保存并重置到首个 Demo'
      : '点「下一位」会保存当前场次并开始新编号';
  } else if (phase === 'stopped' && entries.length >= 2 && firstAvailable) {
    captureNote.textContent = '开始下一位将重置到首个 Demo「' + (firstAvailable.title || firstAvailable.alias) + '」';
  } else {
    captureNote.textContent = '同时保存 Demo 画面';
  }
  record.disabled = locked || empty || (!recording && state.previewReady === false);
  record.classList.toggle('recording', recording);
  byId('record-label').textContent = recording ? '停止录制' : phase === 'stopped' ? (api?.nextParticipant ? '开始下一位' : '重新录制') : '开始录制';
  byId('record-icon').setAttribute('href', recording ? '#i-stop' : '#i-play');
  const canExport = (phase === 'stopped' || review) && !locked;
  byId('export-session').hidden = !api?.exportSessions || !state.archiveId || (!review && phase !== 'stopped');
  byId('export-session').disabled = !canExport || library.working;
  byId('export-json').disabled = !canExport;
  byId('export-md').disabled = !canExport;
  byId('export-result').hidden = !exportMessage;
  byId('export-result').textContent = exportMessage;
  if (review && !workspaceHidden) {
    player.update(state);
    renderReport();
    renderArchivedPrototypes();
  } else {
    player.suspend();
    if (!workspaceHidden) renderTimeline();
  }
  const error = currentNotice();
  byId('notice').hidden = !error || error === dismissedError;
  byId('notice-text').textContent = error || '';
  byId('retry').hidden = !retryAction || (recording && retryAction !== resyncRecording) || !(localError || state.error);
  byId('retry').disabled = locked;
  scheduleBounds();
}

function currentNotice() {
  return localError || (roomTools.visible ? liveState.error : state.error) ||
    (liveState.phase === 'recording' && liveState.draftWarning) || (!archivedReport && liveState.recoveryNotice) || '';
}

function resyncRecording() {
  if (resyncRequest) return;
  const request = resyncRequest = {};
  api.getState().then(snapshot => {
    if (resyncRequest === request) applyState(snapshot);
  }).catch(() => {
    if (resyncRequest !== request) return;
    resyncRequest = null;
    localError = '录制时间轴暂时无法同步，请重试。';
    retryAction = resyncRecording;
    render();
  });
}

function applyState(next) {
  if (!next || !phaseLabels[next.phase]) return;
  if (next.eventOffset !== undefined) {
    const {eventOffset:offset,eventCount:count,events} = next;
    const previous = liveState.events;
    if (next.phase !== 'recording' || liveState.phase !== 'recording' || liveState.startedAt !== next.startedAt ||
        !Number.isInteger(offset) || offset < 0 || offset > previous.length || !Array.isArray(events) ||
        count !== offset+events.length || count < previous.length || count > 30000) {
      resyncRecording();
      return;
    }
    for (let i=0; i<events.length; i++) previous[offset+i] = events[i];
    next = {...next,events:previous};
  }
  resyncRequest = null;
  if (retryAction === resyncRecording) {
    localError = '';
    retryAction = null;
  }
  const leftFullscreen = liveState.demoFullscreen && !next.demoFullscreen;
  const changed = liveState.phase !== next.phase || liveState.startedAt !== next.startedAt || liveState.entryId !== next.entryId;
  if (liveState.error !== next.error) dismissedError = '';
  liveState = {...next, entries:Array.isArray(next.entries) ? next.entries : [], events:Array.isArray(next.events) ? next.events : []};
  if (changed) viewingSession = false;
  if (liveState.phase === 'recording') {
    clearArchivedReports();
    if (library.visible) setLibraryVisible(false);
    else closeRoomPage();
  }
  if (!archivedReport && changed) {
    localError = '';
    retryAction = null;
    exportMessage = '';
    pageIndex = 0;
    reportSignature = '';
  }
  state = archivedReport || liveState;
  render();
  if (leftFullscreen) requestAnimationFrame(() => byId('demo-fullscreen').focus({preventScroll:true}));
}

async function perform(label, action, success) {
  if (busy) return;
  busy = true;
  pendingLabel = label;
  localError = '';
  dismissedError = '';
  exportMessage = '';
  retryAction = () => perform(label, action, success);
  render();
  try {
    const result = await action();
    if (result?.phase) applyState(result);
    if (result === true && success) exportMessage = success;
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    localError = message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || '操作未完成，请重试。';
  } finally {
    busy = false;
    pendingLabel = '';
    render();
  }
}

byId('brand-home').addEventListener('click', () => {
  if (roomTools.visible || pendingRoomView) {
    closeRoomPage();
    render();
    return;
  }
  setLibraryVisible(false);
  clearArchivedReports();
  viewingSession = false;
  state = liveState;
  if (liveState.phase !== 'empty' || liveState.roomId) {
    void perform('返回首页', () => api.goHome());
  } else {
    render();
  }
});
imports.forEach(button => button.addEventListener('click', () => {
  const kind = button.dataset.import;
  perform('导入中', () => api.chooseImport(kind));
}));
devices.forEach(button => button.addEventListener('click', () => {
  device = button.dataset.device;
  render();
}));
byId('demo-fullscreen').addEventListener('click', () => perform('进入全屏', () => api.enterDemoFullscreen()));
byId('entry-picker').addEventListener('change', event => {
  const id = event.target.value;
  perform('切换中', () => api.selectEntry(id));
});
byId('demo-tabs')?.addEventListener('click', event => {
  const tab = event.target.closest('button[data-entry-id]');
  if (!tab || tab.disabled || tab.dataset.entryId === state.entryId) return;
  perform('切换中', () => api.selectEntry(tab.dataset.entryId));
});
byId('record').addEventListener('click', () => {
  if (state.phase === 'recording') perform('正在停止', () => api.stop());
  else {
    const name = byId('session-name-input').value.trim();
    perform('正在开始',() => state.phase === 'stopped' && api.nextParticipant ? api.nextParticipant(name) : api.start(name));
  }
});
byId('next-participant').addEventListener('click',async () => {
  const firstDemo = liveState.entries.find(d => d.available !== false);
  const firstLabel = firstDemo ? '首个 Demo「' + (firstDemo.title || firstDemo.alias) + '」' : '第一个 Demo';
  const currentTitle = liveState.sessionTitle || '当前访谈';
  const name = await roomTools.ask({
    title:'结束并开始下一位访谈？',
    description:'「' + currentTitle + '」（已录 ' + liveState.events.length + ' 步）会自动保存到会话库；下一位将重置到' + firstLabel + '并重新计时。',
    fields:[{name:'title',label:'下一位访谈名称',value:liveState.suggestedTitle}],
    confirm:'保存并开始下一位',
  });
  if (name) await perform('切换访谈',() => api.nextParticipant(name.title));
});
byId('rename-demo').addEventListener('click',async () => {
  const id = state.entryId;
  const choice = await roomTools.ask({title:'重命名 Demo',fields:[{name:'name',label:'Demo 显示名称',value:state.title}]});
  if (choice) await perform('保存中',() => api.renameDemo(id,choice.name));
});
byId('remove-demo')?.addEventListener('click',async () => {
  const id = state.entryId;
  if (!id || !api?.removeDemo) return;
  const activeRoom = (liveState.rooms || []).find(r => r.id === liveState.roomId);
  const scope = activeRoom ? activeRoom.name : '快速录制';
  const confirmed = await roomTools.ask({
    title:'从「' + scope + '」移除「' + (state.title || '当前 Demo') + '」？',
    description:'仅移除当前工作区中的 Demo 入口，已录制的访谈记录和关联原型快照都会保留。',
    confirm:'移除 Demo',danger:true,
  });
  if (confirmed) await perform('移除中',() => api.removeDemo(id));
});
byId('view-session').addEventListener('click', () => {
  viewingSession = true;
  pageIndex = 0;
  render();
  byId('back-to-preview').focus({preventScroll:true});
});
byId('back-to-preview').addEventListener('click', () => {
  const {returnTo,report} = reportHistory.pop() || {returnTo:'preview'};
  archivedReport = report || null;
  state = archivedReport || liveState;
  if (returnTo === 'preview' || returnTo === 'home') viewingSession = false;
  exportMessage = '';
  localError = '';
  retryAction = null;
  reportSignature = '';
  pageIndex = 0;
  if (returnTo === 'library') setLibraryVisible(true);
  render();
  if (returnTo === 'library') return;
  const focusId = returnTo === 'report' || returnTo === 'home' ? 'open-report'
    : liveState.phase === 'stopped' ? 'view-session' : 'record';
  byId(focusId).focus({preventScroll:true});
});
byId('open-library').addEventListener('click',() => {
  if (liveState.phase === 'recording' || busy) return;
  setLibraryVisible(!library.visible);
  render();
  if (!library.visible) byId('open-library').focus({preventScroll:true});
});
function returnFromRooms() {
  closeRoomPage();
  render();
  byId('manage-rooms').focus({preventScroll:true});
}
byId('rooms-close').addEventListener('click',returnFromRooms);
byId('manage-rooms').addEventListener('click',() => {
  if (roomTools.visible || pendingRoomView) returnFromRooms();
  else void openRoomPage();
});
byId('timing-filters').addEventListener('click',event => {
  const choice = event.target.closest('button[data-gap-filter]');
  if (!choice || timingFilter === choice.dataset.gapFilter) return;
  timingFilter = choice.dataset.gapFilter;
  pageIndex = 0;
  renderReport();
});
const timingStrip = byId('timing-strip');
timingStrip.addEventListener('click',event => {
  const button = event.target.closest('button[data-step]');
  if (!button) return;
  const index = Number(button.dataset.step);
  player.select(index,true,'details');
  const row = byId('report-rows').querySelector('[data-step="'+index+'"]');
  row?.focus({preventScroll:true});
  row?.scrollIntoView({block:'nearest'});
});
for (const eventName of ['pointerover','focusin']) timingStrip.addEventListener(eventName,event => {
  const button = event.target.closest('button[data-step]');
  if (button) byId('timing-description').textContent = button.title;
});
timingStrip.addEventListener('keydown',event => {
  if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
  const button = event.target.closest('button[data-step]');
  if (!button) return;
  event.preventDefault();
  const next = ({ArrowLeft:button.previousElementSibling,ArrowRight:button.nextElementSibling,
    Home:timingStrip.firstElementChild,End:timingStrip.lastElementChild})[event.key];
  if (next) { button.tabIndex = -1; next.tabIndex = 0; next.focus(); }
});
function openDetailRow(row) {
  const stepIndex = Number(row.dataset.step);
  const label = '返回行为明细' + (timingFilter === 'all' ? '' : '（' + filterNames[timingFilter] + '）');
  const origin = {
    pane:'details',
    step:stepIndex,
    filter:timingFilter,
    pageIndex,
    scrollTop:byId('report-detail').scrollTop,
    label,
  };
  player.select(stepIndex,true,'replay',origin);
  byId('show-replay').focus({preventScroll:true});
}
byId('report-rows').addEventListener('click',event => {
  const row = event.target.closest('tr[data-step]');
  if (row) openDetailRow(row);
});
byId('report-rows').addEventListener('keydown',event => {
  const row = event.target.closest('tr[data-step]');
  if (!row) return;
  if (event.key === 'Enter' || event.key === ' ') {
    if (event.target === row) {
      event.preventDefault();
      openDetailRow(row);
    }
  } else if (event.key === 'ArrowDown' && row.nextElementSibling) {
    event.preventDefault();
    row.nextElementSibling.focus({preventScroll:true});
    row.nextElementSibling.scrollIntoView({block:'nearest'});
  } else if (event.key === 'ArrowUp' && row.previousElementSibling) {
    event.preventDefault();
    row.previousElementSibling.focus({preventScroll:true});
    row.previousElementSibling.scrollIntoView({block:'nearest'});
  }
});
byId('open-report').addEventListener('click', () => perform('打开中', async () => {
  const origin = currentReportOrigin();
  const report = await api.openReport({preserveWorkspace:true});
  if (report?.phase === 'review') showArchivedReport(report,origin);
}));
byId('export-session').addEventListener('click',async () => {
  const archiveId = state.archiveId;
  if (!archiveId) return;
  const message = await library.exportArchive([archiveId]);
  if (message && state.archiveId === archiveId) { exportMessage = message; render(); }
});
for (const [id, format, name] of [['export-json','json','JSON'],['export-md','md','Markdown']]) {
  byId(id).addEventListener('click', () => perform('导出中', () => api.exportReport(format, archivedReport?.archiveId), name + ' 报告已导出。'));
}
byId('retry').addEventListener('click', () => retryAction?.());
byId('dismiss-error').addEventListener('click', () => {
  dismissedError = currentNotice();
  render();
});
function turnPage(delta) {
  pageIndex += delta;
  renderReport();
  byId('report-detail').scrollTop = 0;
}
byId('previous-page').addEventListener('click', () => turnPage(-1));
byId('next-page').addEventListener('click', () => turnPage(1));

window.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  if (roomTools.visible || pendingRoomView) {
    event.preventDefault();
    returnFromRooms();
    return;
  }
  if (!library.visible) return;
  if (event.target === byId('session-search') && byId('session-search').value) return;
  event.preventDefault();
  setLibraryVisible(false);
  render();
  byId('open-library').focus({preventScroll:true});
});

let entered = 0;
function hasFiles(event) { return Array.from(event.dataTransfer?.types || []).includes('Files'); }
window.addEventListener('dragenter', event => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  entered++;
  if (!busy && !library.visible && !roomTools.visible && !archivedReport && state.phase !== 'recording') document.body.classList.add('dragging');
});
window.addEventListener('dragover', event => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  const outsideWorkspace = library.visible || roomTools.visible || archivedReport;
  event.dataTransfer.dropEffect = busy || library.working || state.phase === 'recording' || (!api?.importRecordingFiles && outsideWorkspace) ? 'none' : 'copy';
});
window.addEventListener('dragleave', event => {
  if (!hasFiles(event)) return;
  entered = Math.max(0, entered - 1);
  if (!entered) document.body.classList.remove('dragging');
});
window.addEventListener('drop', event => {
  event.preventDefault();
  entered = 0;
  document.body.classList.remove('dragging');
  if (busy || library.working || state.phase === 'recording') return;
  const files = Array.from(event.dataTransfer?.files || []);
  if (!files.length) return;
  if (api?.importRecordingFiles && files.some(file => /\.drsession$/i.test(file.name))) {
    setLibraryVisible(true);
    render();
    void library.importRecordings(files);
    return;
  }
  if (library.visible || roomTools.visible || archivedReport) return;
  perform('导入中', () => api.importDropped(files.length === 1 ? files[0] : files));
});

new ResizeObserver(scheduleBounds).observe(byId('preview-host'));
window.addEventListener('resize', scheduleBounds);
setInterval(() => { if (state.phase === 'recording') clock(); }, 500);
if (api) {
  api.onLibraryChanged?.(ids => {
    if (library.visible) void library.refresh();
    if (ids.includes(archivedReport?.archiveId)) void refreshArchivedReport();
  });
  api.onShowLibrary?.(() => { setLibraryVisible(true); render(); });
  let received = false;
  const unsubscribe = api.onState(next => { received = true; applyState(next); });
  window.addEventListener('unload', () => unsubscribe?.(), {once:true});
  api.getState().then(initial => { if (!received) applyState(initial); }).catch(error => {
    localError = '无法读取录制台状态。' + (error.message || '');
    render();
  });
} else {
  localError = '请从桌面应用启动录制台。';
  busy = true;
}
render();

if (api?.getAppearance && api?.setAppearance) setupAppearance();
if (api?.mobileStatus) createMobileCompanion({api,openDialog,onReport:showArchivedReport,canOpen:() => liveState.phase !== 'recording'});
