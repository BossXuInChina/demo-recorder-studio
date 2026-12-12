'use strict';

(function(root,factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./step-timing.js'),require('./step-media.js'),require('./flow-map.js'));
  } else {
    root.PanoramicSheet = factory(StepTiming,
      {gestureDescription,scrollDescription,stepResult,replayIssueAt,formatFrameDiagnostic,stepFrameDiagnostic,unknownStepPage,normalizedStepGesture},
      {buildFlowVisits,assignVisitAccents,FLOW_UNKNOWN_STONE,FLOW_UNKNOWN_AMBER});
  }
})(globalThis,function(StepTiming,stepMedia,flowMap) {
const {gestureDescription,scrollDescription,stepResult,replayIssueAt,formatFrameDiagnostic,stepFrameDiagnostic,unknownStepPage,normalizedStepGesture} = stepMedia;
const {buildFlowVisits,assignVisitAccents,FLOW_UNKNOWN_STONE,FLOW_UNKNOWN_AMBER} = flowMap;
const ALLOWED_EXPORT_WIDTHS = Object.freeze([1920,3840]);
const DEFAULT_EXPORT_WIDTH = ALLOWED_EXPORT_WIDTHS[0];
const MAX_PHYSICAL_HEIGHT = 30000;
const MAX_PHYSICAL_AREA = 115_000_000;
const MAX_PNG_BYTES = 192 * 1024 * 1024;
const MAX_PNG_BATCH_BYTES = 2 * MAX_PNG_BYTES;
const MAX_PNG_BATCH_PAGES = 512;
const MAX_FLOW_CARDS = 25;
const BASE_W = 1520, MX = 48, INNER = BASE_W - MX * 2;
const F_SERIF = '"Source Serif 4", "Songti SC", "STSong", "PingFang SC", Georgia, serif';
const F_SANS = '"Inter", "PingFang SC", "Hiragino Sans GB", -apple-system, BlinkMacSystemFont, sans-serif';
const F_MONO = '"JetBrains Mono", "SFMono-Regular", Menlo, "PingFang SC", monospace';

const verbs = {activate:'激活',drag:'拖动',scroll:'滚动',input:'填写',zoom:'缩放',switch:'切换 Demo',navigate:'页面导航',keydown:'按键'};
const pad = n => String(n).padStart(2,'0');
const genericPages = new Set(['演示页面','历史页面','未标记页面','页面未识别']);

function formatClock(ms) {
  if (ms > 0 && ms < 1000) return '< 1 秒';
  const s = Math.max(0,Math.floor(ms/1000));
  return (s >= 3600 ? pad(Math.floor(s/3600))+':' : '')+pad(Math.floor(s/60)%60)+':'+pad(s%60);
}

function formatDay(startedAt) {
  const t = StepTiming.timestamp(startedAt);
  if (t === null) return '';
  return new Date(t).toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
}

function visitStayText(v) {
  const before = StepTiming.timestamp(v.start), after = StepTiming.timestamp(v.end);
  const ms = before !== null && after !== null ? Math.max(0,after-before) : 0;
  return Number.isFinite(ms) && ms > 0 ? '停留 '+(ms < 1000 ? '< 1 秒' : (ms/1000).toFixed(ms < 10000 ? 1 : 0)+' 秒') : '';
}

function sanitizeLabel(text) {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (!trimmed || /^(https?|file):/i.test(trimmed)) return '';
  return trimmed;
}

function summarizeDemos(events,demoId) {
  const names = [];
  const seen = new Set();
  for (const e of events) {
    const clean = sanitizeLabel(e.demoName);
    if (clean && !seen.has(clean)) { seen.add(clean); names.push(clean); }
  }
  if (names.length) return names.slice(0,3).join(' / ')+(names.length > 3 ? ' 等' : '');
  const cleanId = sanitizeLabel(demoId);
  return cleanId && cleanId !== '本地 Demo' ? cleanId : '';
}

function scrollDirection(event) {
  if (event.type !== 'scroll') return '';
  if (Number.isFinite(event.deltaY) && event.deltaY !== 0) return event.deltaY > 0 ? 'down' : 'up';
  if (Number.isFinite(event.deltaX) && event.deltaX !== 0) return event.deltaX > 0 ? 'right' : 'left';
  return '';
}

function computeKpis(events,timing,durationMs) {
  const counts = {activate:0,scroll:0,drag:0,input:0};
  const pages = new Set();
  for (const e of events) {
    if (Object.hasOwn(counts,e.type)) counts[e.type]++;
    for (const [name,pageId] of [[e.view,e.pageId],[e.nextView,e.nextPageId]]) {
      if (name && !genericPages.has(name)) pages.add([e.demoKey || e.demoName || '',pageId || name].join('/'));
    }
  }
  return [
    {label:'总时长',value:formatClock(durationMs),tone:'neutral'},
    {label:'总步数',value:String(events.length),tone:'neutral'},
    {label:'激活/点击',value:String(counts.activate),tone:'neutral'},
    {label:'滚动',value:String(counts.scroll),tone:'neutral'},
    {label:'拖动',value:String(counts.drag),tone:'neutral'},
    {label:'填写',value:String(counts.input),tone:'neutral'},
    {label:'识别页面',value:String(pages.size),tone:'neutral'},
    {label:'平均间隔',value:timing.valid ? StepTiming.compact(timing.sum/timing.valid) : '—',tone:'neutral'},
    {label:'犹豫 (3–8s)',value:String(timing.hesitation.length),tone:timing.hesitation.length > 0 ? 'hesitation' : 'muted'},
    {label:'长停顿 (≥8s)',value:String(timing.long.length),tone:timing.long.length > 0 ? 'long' : 'muted'},
  ];
}

function sheetLayout({isFirstSheet,isPortrait,stepCols,rowCount,flowCount = 0,flowExtra = 0}) {
  const cols = stepCols;
  const gap = 16;
  const cardW = Math.floor((INNER - (cols - 1) * gap) / cols);
  const padX = cols >= 5 ? 10 : 12;
  const stageW = cardW - padX * 2;
  const stageH = isPortrait ? Math.round(stageW / 0.57) : Math.round(stageW / 1.6);
  const metaH = 104;
  const cardH = 11 + stageH + metaH;

  const flowCols = isPortrait ? 5 : 4;
  const flowGapX = isPortrait ? 56 : 68;
  const flowGapY = 52;
  const flowCardW = Math.floor((INNER - (flowCols - 1) * flowGapX) / flowCols);
  const flowStageH = isPortrait ? 300 : 156;
  const flowCardH = flowStageH + 104;
  const flowRows = flowCount ? Math.ceil(flowCount / flowCols) : 0;

  const headerH = isFirstSheet ? 124 : 74;
  const kpiTop = headerH + 16;
  const kpiH = 66;
  const flowHeadY = kpiTop + kpiH + 28;
  const flowStartY = flowHeadY + 24;
  let flowEndY = flowRows ? flowStartY + flowRows * flowCardH + (flowRows - 1) * flowGapY : flowHeadY + 20;
  if (isFirstSheet && flowExtra > 0) flowEndY += 26;

  const stepHeadY = isFirstSheet ? (flowCount ? flowEndY + 30 : kpiTop + kpiH + 28) : headerH + 20;
  const stepStartY = isFirstSheet ? stepHeadY + 24 : headerH + 20;
  const stepRows = rowCount ? Math.ceil(rowCount / cols) : 0;
  const stepEndY = stepRows ? stepStartY + stepRows * cardH + (stepRows - 1) * gap : stepStartY + 80;
  const totalH = stepEndY + 42;

  return {cols,gap,cardW,padX,stageW,stageH,cardH,flowCols,flowGapX,flowGapY,flowCardW,
    flowStageH,flowCardH,kpiTop,kpiH,flowHeadY,flowStartY,flowEndY,stepHeadY,stepStartY,totalH};
}

function validateExportWidth(width = DEFAULT_EXPORT_WIDTH) {
  if (!ALLOWED_EXPORT_WIDTHS.includes(width)) throw Error('长图宽度必须为 1920 或 3840 像素。');
  return width;
}

function maxPhysicalHeight(width) {
  return Math.min(MAX_PHYSICAL_HEIGHT,Math.floor(MAX_PHYSICAL_AREA / width));
}

async function createPanoramicThumb(source,reconstructed) {
  const image = new Image();
  image.src = source;
  await image.decode();
  const {naturalWidth:width,naturalHeight:height} = image;
  const scale = Math.min(1,4096 / Math.max(width,height));
  if (scale === 1) return {src:source,width,height,reconstructed};
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1,Math.round(width*scale));
  canvas.height = Math.max(1,Math.round(height*scale));
  const g = canvas.getContext('2d');
  try {
    g.imageSmoothingQuality = 'high';
    g.drawImage(image,0,0,canvas.width,canvas.height);
    const png = await encodePanoramicPng(canvas);
    return {src:'data:image/png;base64,'+png,width,height,reconstructed};
  } finally { canvas.width = canvas.height = 1; }
}


function buildSheetSlices(total,isPortrait,stepCols,flowCount,flowExtra,width,scale) {
  const maxLogicalHeight = Math.floor(maxPhysicalHeight(width) / scale);
  const slices = [];
  let start = 0;
  do {
    const isFirstSheet = slices.length === 0;
    const metrics = {isFirstSheet,isPortrait,stepCols,...(isFirstSheet ? {flowCount,flowExtra} : {})};
    const oneRow = sheetLayout({...metrics,rowCount:stepCols});
    const maxRows = 1 + Math.floor((maxLogicalHeight - oneRow.totalH) / (oneRow.cardH + oneRow.gap));
    const end = Math.min(total,start + maxRows * stepCols);
    const {totalH:logicalHeight} = sheetLayout({...metrics,rowCount:end-start});
    slices.push({start,end,logicalHeight,height:Math.round(logicalHeight * scale)});
    start = end;
  } while (start < total);
  return slices;
}

function preparePanoramicSheet(report,frameSize,options = {}) {
  const width = validateExportWidth(options.width);
  const scale = width / BASE_W;
  const {events,frames = [],reconstructed = [],startedAt,endedAt,origin,phase,replayIssues,frameDiagnostics,shareOmitFrom,demoId} = report;
  const total = events.length;
  const vpEvent = events.find(e => Number.isFinite(e.viewportW) && Number.isFinite(e.viewportH) && e.viewportW > 0 && e.viewportH > 0);
  const aspect = frameSize ? frameSize.width / frameSize.height : vpEvent ? vpEvent.viewportW / vpEvent.viewportH : 1.6;
  const isPortrait = aspect < 0.85;
  const stepCols = isPortrait ? (total <= 6 ? 6 : 5) : 4;
  const visits = buildFlowVisits({events,frames,reconstructed});
  const visitAccents = assignVisitAccents(visits);
  const flowCount = Math.min(visits.length,MAX_FLOW_CARDS);
  const flowExtra = visits.length - flowCount;
  const slices = buildSheetSlices(total,isPortrait,stepCols,flowCount,flowExtra,width,scale);
  const timing = StepTiming.analyze(events);
  const startMs = StepTiming.timestamp(startedAt);
  const endMs = StepTiming.timestamp(endedAt) ?? StepTiming.timestamp(events.at(-1)?.at);
  const durationMs = startMs !== null && endMs !== null ? Math.max(0,endMs-startMs) : 0;
  const viewportLabel = vpEvent
    ? Math.round(vpEvent.viewportW)+'×'+Math.round(vpEvent.viewportH)+(isPortrait ? ' 竖屏' : ' 桌面')
    : frameSize ? frameSize.width+'×'+frameSize.height+(isPortrait ? ' 竖屏' : '') : '';
  const title = report.sessionTitle || report.title || sanitizeLabel(demoId) || '访谈复盘';
  const subtitle = [formatDay(startedAt),summarizeDemos(events,demoId),total+' 个步骤','总时长 '+formatClock(durationMs),viewportLabel].filter(Boolean).join('  ·  ');
  const captured = origin === 'recorded' || (phase === 'stopped' && !origin);
  const stepVisitIndex = new Array(total).fill(0);
  visits.forEach((v,vi) => {
    for (let idx = v.first; idx <= v.last && idx < total; idx++) stepVisitIndex[idx] = vi;
  });
  return {width,scale,height:slices[0].height,title,subtitle,events,total,isPortrait,stepCols,slices,pages:slices.length,
    kpis:computeKpis(events,timing,durationMs),timing,visits,visitAccents,stepVisitIndex,flowCount,flowExtra,
    captured,origin,replayIssues,frameDiagnostics,shareOmitFrom,present:new Set(frames)};
}

function pageMetrics(model,pageIndex) {
  const {start,end} = model.slices[pageIndex];
  return sheetLayout({isFirstSheet:pageIndex===0,isPortrait:model.isPortrait,stepCols:model.stepCols,
    rowCount:end-start,flowCount:pageIndex===0 ? model.flowCount : 0,flowExtra:pageIndex===0 ? model.flowExtra : 0});
}

function inBand(band,y,h) {
  return !band || (y+h+2 >= band.top && y-2 <= band.bottom);
}

async function buildPanoramicPage(model,pageIndex,getThumb,isCurrent = () => true,band) {
  const {title,subtitle,total,isPortrait,stepCols,pages,kpis,timing,visits,visitAccents,stepVisitIndex,
    flowCount,flowExtra,captured,origin,replayIssues,frameDiagnostics,shareOmitFrom,present,events} = model;
  const {start,end,height,logicalHeight} = model.slices[pageIndex];
  const isFirstSheet = pageIndex === 0;
  const indices = new Set();
  const m = pageMetrics(model,pageIndex);
  for (let index = start; index < end; index++) {
    const y = m.stepStartY + Math.floor((index-start)/m.cols)*(m.cardH+m.gap);
    if (present.has(index) && inBand(band,y,m.cardH)) indices.add(index);
  }
  if (isFirstSheet) {
    for (const [i,v] of visits.slice(0,flowCount).entries()) {
      const y = m.flowStartY + Math.floor(i/m.flowCols)*(m.flowCardH+m.flowGapY);
      if (v.frame != null && inBand(band,y,m.flowCardH)) indices.add(v.frame);
    }
  }
  const thumbs = new Map();
  const pending = [...indices];
  for (let i = 0; i < pending.length; i += 4) {
    if (!isCurrent()) return null;
    await Promise.all(pending.slice(i,i+4).map(async index => {
      const thumb = await getThumb(index);
      if (thumb) thumbs.set(index,thumb);
    }));
  }
  if (!isCurrent()) return null;

  const flow = isFirstSheet ? {
    summary:visits.length+' 次页面访问'+(visits.at(-1)?.chapter > 1 ? ' · '+visits.at(-1).chapter+' 段 Demo' : ''),
    extraCount:flowExtra,
    visits:visits.slice(0,flowCount).map((v,vi) => {
      const thumb = thumbs.get(v.frame);
      const frameText = !thumb ? '未保存画面' : thumb.reconstructed ? '重演参考图' : captured ? '现场截图' : origin === 'imported' ? '历史截图' : '步骤图';
      const range = '第 '+(v.first+1)+(v.first === v.last ? '' : '–'+(v.last+1))+' 步';
      const gapKind = StepTiming.classify(v.arrivalGap,v.first);
      return {
        view:v.view,
        headerLabel:v.demoName ? pad(vi+1)+' · 第 '+v.chapter+' 段 · '+v.demoName : '第 '+(vi+1)+' 次访问',
        rangeStay:[range,visitStayText(v)].filter(Boolean).join(' · '),
        provenance:[v.missingCount ? '含 '+v.missingCount+' 步缺图' : '',frameText,v.inferred ? '重演推断' : ''].filter(Boolean).join(' · '),
        accent:visitAccents[vi],
        thumb:thumb?.src,
        missingFrame:!thumb,
        reconstructed:thumb?.reconstructed === true,
        gapKind,
        gapCaption:v.arrivalGap === null ? '' : StepTiming.compact(v.arrivalGap),
        gapSeverity:gapKind === 'hesitation' || gapKind === 'long' ? StepTiming.labels[gapKind] : '',
      };
    }),
  } : undefined;
  const rows = events.slice(start,end).map((e,offset) => {
    const index = start + offset;
    const thumb = thumbs.get(index);
    const diagnostic = stepFrameDiagnostic({replayIssues,frameDiagnostics},index);
    const missingSummary = thumb ? '' : present.has(index) ? '这一步的截图无法读取。' :
      Number.isInteger(shareOmitFrom) && index >= shareOmitFrom && diagnostic.replay?.status === 'reconstructed' ?
        '分享时已隐藏可能含模拟输入的画面' : formatFrameDiagnostic(diagnostic,true).summary;
    const ms = timing.ms[index];
    const vi = stepVisitIndex[index];
    return {
      missingReason:thumb ? '' : replayIssueAt(replayIssues,index) || missingSummary,
      missingSummary,
      step:index+1,
      verb:verbs[e.type] || e.type,
      target:e.target,
      result:e.type === 'switch' ? [e.fromDemoName,e.demoName].filter(Boolean).join(' → ') : stepResult(e),
      observation:gestureDescription(e),
      gesture:thumb ? normalizedStepGesture(e,thumb.width/thumb.height) : null,
      image:thumb?.src,
      reconstructed:thumb?.reconstructed === true,
      gapKind:StepTiming.classify(ms,index),
      gapLabel:index === 0 ? '首步' : ms === null ? '—' : StepTiming.compact(ms),
      accent:visits[vi]?.unknown ? (thumb ? FLOW_UNKNOWN_STONE : FLOW_UNKNOWN_AMBER) : visitAccents[vi] || '#2d5a7b',
      pageView:unknownStepPage(e) ? '页面未识别' : (e.nextView && e.nextView !== e.view ? e.view+' → '+e.nextView : e.view),
      originShort:!thumb ? '缺图' : thumb.reconstructed ? '重演参考图' : captured ? '现场' : '历史截图',
      scrollBadge:scrollDescription(e),
      scrollDir:scrollDirection(e),
    };
  });
  const range = '第 '+(start+1)+'–'+end+' 步 · 共 '+total+' 步';
  const rangeLabel = !total ? '0 步' : pages === 1 ? '全部 '+total+' 步' : isFirstSheet ? range : '逐步操作图（'+range+'）';
  return {width:model.width,scale:model.scale,height,logicalHeight,title,subtitle,total,
    page:pageIndex+1,pages,isFirstSheet,isPortrait,stepCols,rangeLabel,kpis,flow,rows};
}

function pngDimensions(input) {
  // Reading the IHDR only avoids decoding a full image just to select a layout.
  const header = typeof input === 'string'
    ? Uint8Array.from(atob(input.slice(0,32)),ch => ch.charCodeAt(0)) : input;
  if (!header || header.length < 24) return null;
  const data = new DataView(header.buffer,header.byteOffset,24);
  if (data.getUint32(0) !== 0x89504e47 || data.getUint32(4) !== 0x0d0a1a0a ||
      data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452) return null;
  const width = data.getUint32(16), height = data.getUint32(20);
  return width && height ? {width,height} : null;
}

async function findFrameSize(frames,readHeader,isCurrent = () => true) {
  for (const index of frames) {
    if (!isCurrent()) return null;
    try {
      const size = pngDimensions(await readHeader(index));
      if (size) return size;
    } catch { /* Try the next frame or use the report's viewport. */ }
  }
  return null;
}

let fontLoad;
function loadPanoramicFonts() {
  fontLoad ??= Promise.all([
    document.fonts.load('700 28px "Source Serif 4"'),
    ...[400,500,600,700].map(weight => document.fonts.load(weight+' 14px "Inter"')),
    ...[400,500,600].map(weight => document.fonts.load(weight+' 14px "JetBrains Mono"')),
  ]).catch(() => {});
  return fontLoad;
}

function encodePanoramicPng(canvas) {
  return new Promise((resolve,reject) => {
    canvas.toBlob(blob => {
      if (!blob) { reject(Error('无法生成 PNG。')); return; }
      if (blob.size > MAX_PNG_BYTES) { reject(Error('单页全景 PNG 超过 192 MiB。')); return; }
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    },'image/png');
  });
}

async function drawPanoramicSheet(sheet, isCurrent = () => true, resolveSource = src => src, band) {
  const {title,subtitle,total,page,pages,isFirstSheet,isPortrait,kpis,flow,rangeLabel,rows} = sheet;
  const flowList = flow?.visits || [];
  const {cols,gap,cardW,padX,stageW,stageH,cardH,flowCols,flowGapX,flowGapY,flowCardW,
    flowStageH,flowCardH,kpiTop,kpiH,flowHeadY,flowStartY,flowEndY,stepHeadY,stepStartY,totalH} =
    sheetLayout({...sheet,rowCount:rows.length,flowCount:flowList.length,flowExtra:flow?.extraCount});
  const isCompact = cols >= 5;
  await loadPanoramicFonts();
  if (!isCurrent()) return null;

  const target = validateExportWidth(sheet.width);
  const width = band?.width || target;
  const scale = width / BASE_W;
  const height = band?.height || Math.round(totalH * scale);
  if (height > maxPhysicalHeight(width) || width > target) throw Error('全景图页超出画布尺寸限制。');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (!g) throw Error('无法创建全景画布。');
  g.fillStyle = '#f7f6f1';
  g.fillRect(0,0,width,height);
  g.setTransform(scale,0,0,scale,0,-(band?.top || 0)*scale);
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';

  function discardCanvas() {
    canvas.width = canvas.height = 1;
    return null;
  }

  function roundRectPath(x,y,w,h,r) {
    const rad = Math.min(r,w/2,h/2);
    g.beginPath();
    g.moveTo(x+rad,y);
    g.arcTo(x+w,y,x+w,y+h,rad);
    g.arcTo(x+w,y+h,x,y+h,rad);
    g.arcTo(x,y+h,x,y,rad);
    g.arcTo(x,y,x+w,y,rad);
    g.closePath();
  }

  function fillRoundRect(x,y,w,h,r,fill,stroke,lineWidth) {
    roundRectPath(x,y,w,h,r);
    if (fill) { g.fillStyle = fill; g.fill(); }
    if (stroke) {
      g.lineWidth = lineWidth || 1;
      g.strokeStyle = stroke;
      g.stroke();
    }
  }

  function fitText(value,maxWidth) {
    const str = String(value || '');
    if (!str || g.measureText(str).width <= maxWidth) return str;
    const chars = Array.from(str);
    let out = '';
    for (const ch of chars) {
      if (g.measureText(out + ch + '…').width > maxWidth) return out + '…';
      out += ch;
    }
    return out;
  }

  function wrapLines(value,maxWidth,maxLines) {
    const chars = Array.from(String(value || ''));
    const lines = [];
    let current = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (current && g.measureText(current + ch).width > maxWidth) {
        if (lines.length + 1 >= maxLines) {
          lines.push(fitText(current + chars.slice(i).join(''),maxWidth));
          return lines;
        }
        lines.push(current);
        current = ch;
      } else {
        current += ch;
      }
    }
    if (current) lines.push(fitText(current,maxWidth));
    return lines;
  }

  function drawRightLegend(segments,rightX,y) {
    let totalW = 0;
    const measured = segments.map(seg => {
      g.font = seg.font || ('400 11.5px ' + F_SANS);
      const swatchW = seg.swatch ? seg.swatchWidth || 16 : 0;
      const textW = g.measureText(seg.text).width;
      totalW += swatchW + textW;
      return {...seg,swatchW,textW};
    });
    let cursorX = rightX - totalW;
    for (const seg of measured) {
      if (seg.swatch) {
        seg.swatch(cursorX,y);
        cursorX += seg.swatchW;
      }
      g.font = seg.font || ('400 11.5px ' + F_SANS);
      g.fillStyle = seg.color || '#646660';
      g.fillText(seg.text,cursorX,y);
      cursorX += seg.textW;
    }
  }

  function drawScrollBadge(stageX,stageY,stageHValue,label,dir) {
    g.font = '500 10.5px ' + F_SANS;
    const textW = g.measureText(label).width;
    const iconW = dir ? 14 : 0;
    const bw = Math.min(stageW - 12,Math.ceil(textW + iconW + 14));
    const bh = 20;
    const bx = stageX + 6;
    const by = stageY + stageHValue - bh - 6;
    fillRoundRect(bx,by,bw,bh,3.5,'#334f50','rgba(255,255,255,0.22)',1);
    if (dir) {
      const cx = bx + 10, cy = by + bh / 2;
      g.strokeStyle = '#ffffff';
      g.lineWidth = 1.4;
      g.lineCap = 'round';
      g.lineJoin = 'round';
      g.beginPath();
      if (dir === 'down') {
        g.moveTo(cx,cy-4); g.lineTo(cx,cy+4);
        g.moveTo(cx-3,cy+1); g.lineTo(cx,cy+4); g.lineTo(cx+3,cy+1);
      } else if (dir === 'up') {
        g.moveTo(cx,cy+4); g.lineTo(cx,cy-4);
        g.moveTo(cx-3,cy-1); g.lineTo(cx,cy-4); g.lineTo(cx+3,cy-1);
      } else if (dir === 'right') {
        g.moveTo(cx-4,cy); g.lineTo(cx+4,cy);
        g.moveTo(cx+1,cy-3); g.lineTo(cx+4,cy); g.lineTo(cx+1,cy+3);
      } else {
        g.moveTo(cx+4,cy); g.lineTo(cx-4,cy);
        g.moveTo(cx-1,cy-3); g.lineTo(cx-4,cy); g.lineTo(cx-1,cy+3);
      }
      g.stroke();
    }
    g.fillStyle = '#ffffff';
    g.fillText(fitText(label,bw - iconW - 10),bx + 7 + iconW,by + 13.5);
  }

  function drawGestureOverlay(stageX,stageY,stageWValue,stageHValue,imgLeft,imgTop,imgW,imgH,row) {
    if (!row.gesture) return;
    const [nx,ny] = row.gesture.point;
    const rawX = imgLeft + nx * imgW;
    const rawY = imgTop + ny * imgH;
    const r = isCompact ? 10 : 11;
    const sx = Math.max(stageX + r + 4,Math.min(stageX + stageWValue - r - 4,rawX));
    const sy = Math.max(stageY + r + 4,Math.min(stageY + stageHValue - r - 4,rawY));

    g.save();
    roundRectPath(stageX,stageY,stageWValue,stageHValue,4);
    g.clip();
    if (row.gesture.end) {
      const [enx,eny] = row.gesture.end;
      const ex = Math.max(stageX + 6,Math.min(stageX + stageWValue - 6,imgLeft + enx * imgW));
      const ey = Math.max(stageY + 6,Math.min(stageY + stageHValue - 6,imgTop + eny * imgH));
      const len = Math.hypot(ex - sx,ey - sy);
      if (len > 1) {
        const dx = (ex - sx) / len, dy = (ey - sy) / len;
        const head = Math.min(11,len * 0.45);
        const traceArrow = () => {
          g.beginPath();
          g.moveTo(sx,sy); g.lineTo(ex,ey);
          g.moveTo(ex - head * dx - head * 0.5 * dy,ey - head * dy + head * 0.5 * dx);
          g.lineTo(ex,ey);
          g.lineTo(ex - head * dx + head * 0.5 * dy,ey - head * dy - head * 0.5 * dx);
        };
        g.lineCap = 'round'; g.lineJoin = 'round';
        traceArrow(); g.strokeStyle = 'rgba(255,255,255,0.95)'; g.lineWidth = 4.6; g.stroke();
        traceArrow(); g.strokeStyle = '#b33425'; g.lineWidth = 2.2; g.stroke();
      }
    }
    g.beginPath();
    g.arc(sx,sy,r,0,Math.PI * 2);
    g.lineWidth = 4;
    g.strokeStyle = 'rgba(255,255,255,0.96)';
    g.stroke();
    g.fillStyle = '#b33425';
    g.fill();

    const numText = String(row.step);
    const numSize = numText.length >= 3 ? (isCompact ? 8.5 : 9) : numText.length === 2 ? (isCompact ? 9.5 : 10.5) : (isCompact ? 10.5 : 11.5);
    g.font = '600 ' + numSize + 'px ' + F_MONO;
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(numText,sx,sy + 0.5);
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
    g.restore();
  }

  async function drawImageContain(src,bx,by,bw,bh) {
    const img = new Image();
    img.src = resolveSource(src);
    await img.decode();
    const scale = Math.min(bw / img.width,bh / img.height);
    const dw = img.width * scale, dh = img.height * scale;
    const left = bx + (bw - dw) / 2, top = by + (bh - dh) / 2;
    g.drawImage(img,left,top,dw,dh);
    return {left,top,w:dw,h:dh};
  }

  function drawPageBadge(label) {
    g.font = '600 12px ' + F_MONO;
    const tw = g.measureText(label).width;
    const pw = Math.ceil(tw + 18);
    const px = BASE_W - MX - pw;
    fillRoundRect(px,28,pw,25,4,'#fffefa','#d4d6cc',1);
    g.fillStyle = '#454740';
    g.textAlign = 'center';
    g.fillText(label,px + pw / 2,44.5);
    g.textAlign = 'left';
  }

  if (isFirstSheet) {
    g.font = '600 11px ' + F_SANS;
    g.fillStyle = '#696b64';
    g.fillText('可用性复盘 · 行为全景图',MX,42);
    drawPageBadge(pages > 1 ? page + ' / ' + pages : '单页全景');

    g.font = '700 28px ' + F_SERIF;
    g.fillStyle = '#22231f';
    g.fillText(fitText(title || '访谈复盘',INNER - 135),MX,78);

    g.font = '400 13px ' + F_SANS;
    g.fillStyle = '#52544e';
    g.fillText(fitText(subtitle || '',INNER),MX,105);

    g.fillStyle = '#d4d6cc';
    g.fillRect(MX,123,INNER,1);

    const kpiList = Array.isArray(kpis) ? kpis : [];
    const kpiGap = 8;
    for (let i = 0; i < kpiList.length; i++) {
      const kpi = kpiList[i];
      const kx = MX + Math.round(i * (INNER + kpiGap) / kpiList.length);
      const kxEnd = MX + Math.round((i + 1) * (INNER + kpiGap) / kpiList.length) - kpiGap;
      const kw = kxEnd - kx;
      const fill = kpi.tone === 'hesitation' ? '#fdf8ee' : kpi.tone === 'long' ? '#fdf3f2' : '#fffefa';
      const stroke = kpi.tone === 'hesitation' ? '#e2cda6' : kpi.tone === 'long' ? '#e2beb9' : '#dadcd4';
      const valColor = kpi.tone === 'hesitation' ? '#88500b' : kpi.tone === 'long' ? '#a03330' : kpi.tone === 'muted' ? '#8a8c84' : '#22231f';
      fillRoundRect(kx,kpiTop,kw,kpiH,6,fill,stroke,1);
      g.font = '500 11px ' + F_SANS;
      g.fillStyle = '#646660';
      g.fillText(kpi.label,kx + 11,kpiTop + 23);
      g.font = '600 19px ' + F_MONO;
      g.fillStyle = valColor;
      g.fillText(fitText(kpi.value,kw - 22),kx + 11,kpiTop + 50);
    }

    if (flowList.length) {
      g.font = '700 17px ' + F_SANS;
      g.fillStyle = '#22231f';
      g.fillText('页面流程图',MX,flowHeadY);
      const titleW = g.measureText('页面流程图').width;
      g.font = '400 12px ' + F_SANS;
      g.fillStyle = '#646660';
      g.fillText(flow.summary || (flowList.length + ' 次页面访问'),MX + titleW + 12,flowHeadY);

      if (flowList.length > 1) {
        drawRightLegend([
          {text:'连线：转场前操作间隔（',color:'#646660'},
          {text:'犹豫 3–8 秒',color:'#975909',font:'600 11.5px ' + F_SANS},
          {text:' · ',color:'#646660'},
          {text:'长停顿 ≥8 秒',color:'#a63534',font:'600 11.5px ' + F_SANS},
          {text:'） · 卡片内：页面总停留时长',color:'#646660'},
        ],BASE_W - MX,flowHeadY);
      }

      const flowPoint = idx => {
        const r = Math.floor(idx / flowCols), c = idx % flowCols;
        const col = r % 2 ? flowCols - 1 - c : c;
        return {x:MX + col * (flowCardW + flowGapX), y:flowStartY + r * (flowCardH + flowGapY)};
      };

      for (let i = 0; i < flowList.length; i++) {
        if (!isCurrent()) return discardCanvas();
        const v = flowList[i];
        const pt = flowPoint(i);
        if (i + 1 < flowList.length) {
          const dest = flowList[i + 1];
          const nextPt = flowPoint(i + 1);
          const vertical = pt.y !== nextPt.y;
          const dir = nextPt.x > pt.x ? 1 : -1;
          const x1 = vertical ? pt.x + flowCardW / 2 : pt.x + (dir > 0 ? flowCardW : 0);
          const y1 = pt.y + (vertical ? flowCardH : flowCardH / 2);
          const x2 = vertical ? x1 : nextPt.x + (dir > 0 ? -3 : flowCardW + 3);
          const y2 = vertical ? nextPt.y - 3 : y1;
          const toneColor = dest.gapKind === 'long' ? '#a63534' : dest.gapKind === 'hesitation' ? '#975909' : (dest.gapKind === 'regular' ? '#53684c' : '#687263');
          g.save();
          g.strokeStyle = toneColor;
          g.lineWidth = dest.gapKind === 'long' ? 2.4 : 1.6;
          g.lineCap = 'round';
          g.lineJoin = 'round';
          g.beginPath();
          g.moveTo(x1,y1); g.lineTo(x2,y2);
          if (vertical) {
            g.moveTo(x2 - 4,y2 - 6); g.lineTo(x2,y2); g.lineTo(x2 + 4,y2 - 6);
          } else if (dir > 0) {
            g.moveTo(x2 - 6,y2 - 4); g.lineTo(x2,y2); g.lineTo(x2 - 6,y2 + 4);
          } else {
            g.moveTo(x2 + 6,y2 - 4); g.lineTo(x2,y2); g.lineTo(x2 + 6,y2 + 4);
          }
          g.stroke();
          const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
          g.fillStyle = toneColor;
          g.textAlign = vertical ? 'left' : 'center';
          const lx = vertical ? mx + 12 : mx;
          if (dest.gapCaption) {
            g.font = '600 11px ' + F_MONO;
            g.fillText(dest.gapCaption,lx,vertical ? my - 2 : my - 8);
          }
          if (dest.gapSeverity) {
            g.font = '600 10.5px ' + F_SANS;
            g.fillText(dest.gapSeverity,lx,vertical ? my + 13 : my + 15);
          }
          g.restore();
        }

        if (!inBand(band,pt.y,flowCardH)) continue;
        const missingVisit = !v.thumb;
        fillRoundRect(pt.x,pt.y,flowCardW,flowCardH,8,'#fffefa',missingVisit ? '#dfd1bc' : '#bfc5b9',1);
        g.beginPath();
        g.arc(pt.x + 14,pt.y + 16.5,3,0,Math.PI * 2);
        g.fillStyle = v.accent;
        g.fill();

        g.font = '600 10.5px ' + F_SANS;
        g.fillStyle = '#53644b';
        g.fillText(fitText(v.headerLabel,flowCardW - 33),pt.x + 22,pt.y + 20);

        const stX = pt.x + 10, stY = pt.y + 28, stW = flowCardW - 20, stH = flowStageH;
        if (v.thumb) {
          fillRoundRect(stX,stY,stW,stH,4,'#eef0e9','#dde0d6',1);
          await drawImageContain(v.thumb,stX + 1,stY + 1,stW - 2,stH - 2);
        } else {
          g.save();
          fillRoundRect(stX,stY,stW,stH,4,'#f5efe4',null,0);
          g.setLineDash([4,3]);
          g.strokeStyle = '#cdb796';
          g.lineWidth = 1;
          roundRectPath(stX + 0.5,stY + 0.5,stW - 1,stH - 1,4);
          g.stroke();
          g.restore();
          g.font = '500 11.5px ' + F_SANS;
          g.fillStyle = '#7c5222';
          g.textAlign = 'center';
          g.fillText('此处缺少截图',stX + stW / 2,stY + stH / 2 + 4);
          g.textAlign = 'left';
        }

        const textBaseY = stY + stH + 22;
        g.font = '700 15px ' + F_SANS;
        g.fillStyle = '#22231f';
        g.fillText(fitText(v.view,flowCardW - 22),pt.x + 11,textBaseY);

        g.font = '400 11px ' + F_SANS;
        g.fillStyle = '#535e50';
        g.fillText(fitText(v.rangeStay,flowCardW - 22),pt.x + 11,textBaseY + 19);

        g.font = '500 10.5px ' + F_SANS;
        g.fillStyle = v.missingFrame ? '#88500b' : v.reconstructed ? '#5f6559' : '#2f5737';
        g.fillText(fitText(v.provenance,flowCardW - 22),pt.x + 11,textBaseY + 37);
      }

      if (flow.extraCount > 0) {
        g.font = '400 11.5px ' + F_SANS;
        g.fillStyle = '#646660';
        g.fillText('其余 ' + flow.extraCount + ' 次页面访问已省略（可在应用内「全流程大图」或导出 SVG 中查看全部）',MX,flowEndY - 8);
      }
    }

    g.font = '700 17px ' + F_SANS;
    g.fillStyle = '#22231f';
    g.fillText('逐步操作图',MX,stepHeadY);
    const sTitleW = g.measureText('逐步操作图').width;
    g.font = '400 12px ' + F_SANS;
    g.fillStyle = '#646660';
    g.fillText(rangeLabel || ('共 ' + total + ' 步'),MX + sTitleW + 12,stepHeadY);

    drawRightLegend([
      {
        text:'编号圆点 = 点击/激活 · ',
        color:'#646660',
        swatchWidth:16,
        swatch:(sx,sy) => {
          g.beginPath(); g.arc(sx + 6,sy - 4,5.5,0,Math.PI * 2);
          g.fillStyle = '#b33425'; g.fill();
        },
      },
      {
        text:'青标 = 滚动 · ',
        color:'#646660',
        swatchWidth:18,
        swatch:(sx,sy) => { fillRoundRect(sx,sy - 9,14,10,2.5,'#334f50',null,0); },
      },
      {
        text:'红箭头 = 拖动 · ',
        color:'#646660',
        swatchWidth:18,
        swatch:(sx,sy) => {
          g.save();
          g.strokeStyle = '#b33425'; g.lineWidth = 1.6; g.lineCap = 'round';
          g.beginPath(); g.moveTo(sx + 1,sy - 1); g.lineTo(sx + 12,sy - 8);
          g.moveTo(sx + 7,sy - 8); g.lineTo(sx + 12,sy - 8); g.lineTo(sx + 11,sy - 3);
          g.stroke();
          g.restore();
        },
      },
      {
        text:'琥珀卡 = 缺图原因',
        color:'#646660',
        swatchWidth:16,
        swatch:(sx,sy) => {
          g.save();
          fillRoundRect(sx,sy - 9,12,10,2,'#f5efe4',null,0);
          g.setLineDash([2,2]); g.strokeStyle = '#c58b3c'; g.lineWidth = 1;
          g.strokeRect(sx + 0.5,sy - 8.5,11,9);
          g.restore();
        },
      },
    ],BASE_W - MX,stepHeadY);
  } else {
    g.font = '700 20px ' + F_SERIF;
    g.fillStyle = '#22231f';
    const contTitle = fitText(title || '访谈复盘',INNER - 390);
    g.fillText(contTitle,MX,47);
    const ctW = g.measureText(contTitle).width;
    g.font = '400 13px ' + F_SANS;
    g.fillStyle = '#52544e';
    g.fillText(fitText('  ·  ' + (rangeLabel || ('逐步操作图（共 ' + total + ' 步）')),INNER - ctW - 110),MX + ctW,47);
    drawPageBadge(page + ' / ' + pages);
    g.fillStyle = '#d4d6cc';
    g.fillRect(MX,66,INNER,1);
  }

  if (!rows.length) {
    g.font = '400 14px ' + F_SANS;
    g.fillStyle = '#646660';
    g.fillText('本次会话没有记录到操作。',MX,stepStartY + 26);
    return canvas;
  }

  for (let i = 0; i < rows.length; i++) {
    if (i % (cols * 4) === 0) await new Promise(resolve => setTimeout(resolve,0));
    if (!isCurrent()) return discardCanvas();
    const row = rows[i];
    const col = i % cols, r = Math.floor(i / cols);
    const cx = MX + col * (cardW + gap);
    const cy = stepStartY + r * (cardH + gap);
    if (!inBand(band,cy,cardH)) continue;
    const isMissing = !row.image;

    fillRoundRect(cx,cy,cardW,cardH,8,isMissing ? '#fdfaf4' : '#fffefa',isMissing ? '#dfd1bc' : '#dadcd4',1);

    const sx = cx + padX, sy = cy + 11;
    if (row.image) {
      fillRoundRect(sx,sy,stageW,stageH,4,'#eeeee7','#d8dad1',1);
      const box = await drawImageContain(row.image,sx + 1,sy + 1,stageW - 2,stageH - 2);
      drawGestureOverlay(sx,sy,stageW,stageH,box.left,box.top,box.w,box.h,row);
      if (row.scrollBadge) drawScrollBadge(sx,sy,stageH,row.scrollBadge,row.scrollDir);
    } else {
      g.save();
      fillRoundRect(sx,sy,stageW,stageH,4,'#f5efe4',null,0);
      g.setLineDash([4,3]);
      g.strokeStyle = '#cdb796';
      g.lineWidth = 1;
      roundRectPath(sx + 0.5,sy + 0.5,stageW - 1,stageH - 1,4);
      g.stroke();
      g.restore();

      g.font = '400 11.5px ' + F_SANS;
      const reasonLines = wrapLines(row.missingSummary || row.missingReason || '此步骤缺少截图。',stageW - 20,isPortrait ? 8 : 5);
      if (reasonLines.length >= 2 && Array.from(reasonLines.at(-1)).length === 1) {
        const prev = Array.from(reasonLines[reasonLines.length - 2]);
        if (prev.length > 4) {
          const moved = prev.pop();
          reasonLines[reasonLines.length - 2] = prev.join('');
          reasonLines[reasonLines.length - 1] = moved + reasonLines.at(-1);
        }
      }
      const blockH = 28 + reasonLines.length * 17;
      const startTextY = sy + Math.max(18,Math.round((stageH - blockH) / 2));

      g.font = '600 11px ' + F_SANS;
      const tagText = '此步骤缺图';
      const tagW = g.measureText(tagText).width + 18;
      fillRoundRect(sx + (stageW - tagW) / 2,startTextY,tagW,21,10,'#f4e6d0',null,0);
      g.fillStyle = '#7c4a12';
      g.textAlign = 'center';
      g.fillText(tagText,sx + stageW / 2,startTextY + 14.5);

      g.font = '400 11.5px ' + F_SANS;
      g.fillStyle = '#6b451b';
      let ly = startTextY + 39;
      for (const line of reasonLines) {
        g.fillText(line,sx + stageW / 2,ly);
        ly += 17;
      }
      g.textAlign = 'left';
    }

    const line1Y = sy + stageH + 22;
    g.font = '600 12.5px ' + F_MONO;
    const stepLabel = '#' + row.step;
    g.fillStyle = '#22231f';
    g.fillText(stepLabel,sx,line1Y);
    const stepW = g.measureText(stepLabel).width;

    g.font = '500 10.5px ' + F_SANS;
    const verbText = row.verb || '';
    const verbPillW = Math.ceil(g.measureText(verbText).width + 12);
    const verbPillX = sx + stepW + 6;
    fillRoundRect(verbPillX,line1Y - 12.5,verbPillW,17,3.5,'#eeeee7','#d8dad1',1);
    g.fillStyle = '#3c3e38';
    g.fillText(verbText,verbPillX + 6,line1Y - 0.5);

    const gapText = row.gapLabel || '';
    if (gapText) {
      g.font = '600 10.5px ' + F_MONO;
      const gapTextW = g.measureText(gapText).width;
      const rightEdge = sx + stageW;
      if (row.gapKind === 'hesitation' || row.gapKind === 'long') {
        const gpW = Math.ceil(gapTextW + 10);
        const gpX = rightEdge - gpW;
        const gpBg = row.gapKind === 'long' ? '#f7e2e1' : '#f7ebd6';
        const gpFg = row.gapKind === 'long' ? '#a03330' : '#88500b';
        fillRoundRect(gpX,line1Y - 12.5,gpW,17,3.5,gpBg,null,0);
        g.fillStyle = gpFg;
        g.fillText(gapText,gpX + 5,line1Y - 0.5);
      } else {
        g.font = '400 10.5px ' + F_MONO;
        g.fillStyle = row.gapKind === 'first' ? '#90928a' : '#767870';
        g.textAlign = 'right';
        g.fillText(gapText,rightEdge,line1Y - 0.5);
        g.textAlign = 'left';
      }
    }

    const line2Y = line1Y + 21;
    const detailText = [row.observation,row.result].filter(Boolean).join(' · ');
    const targetText = row.target || row.verb || '';
    g.font = '600 13px ' + F_SANS;
    const targetW = g.measureText(targetText).width;
    g.font = '400 12px ' + F_SANS;
    const suffixText = detailText ? ' · ' + detailText : '';
    const suffixW = suffixText ? g.measureText(suffixText).width : 0;

    if (targetW + suffixW <= stageW) {
      g.font = '600 13px ' + F_SANS;
      g.fillStyle = '#22231f';
      g.fillText(targetText,sx,line2Y);
      if (suffixText) {
        g.font = '400 12px ' + F_SANS;
        g.fillStyle = '#52544e';
        g.fillText(suffixText,sx + targetW,line2Y);
      }
    } else {
      g.font = '600 13px ' + F_SANS;
      g.fillStyle = '#22231f';
      const targetLines = wrapLines(targetText,stageW,detailText ? 1 : 2);
      g.fillText(targetLines[0] || '',sx,line2Y);
      if (detailText) {
        g.font = '400 12px ' + F_SANS;
        g.fillStyle = '#52544e';
        g.fillText(fitText(detailText,stageW),sx,line2Y + 17);
      } else if (targetLines[1]) {
        g.fillText(targetLines[1],sx,line2Y + 17);
      }
    }

    const line3DividerY = cy + cardH - 28;
    g.fillStyle = '#eceee6';
    g.fillRect(sx,line3DividerY,stageW,1);

    const line3Y = cy + cardH - 10;
    const originText = row.originShort || '';
    g.font = '500 10.5px ' + F_SANS;
    const originW = originText ? g.measureText(originText).width : 0;
    if (originText) {
      g.fillStyle = isMissing ? '#88500b' : row.reconstructed ? '#5f6559' : '#2f5737';
      g.textAlign = 'right';
      g.fillText(originText,sx + stageW,line3Y);
      g.textAlign = 'left';
    }

    g.beginPath();
    g.arc(sx + 3.5,line3Y - 3.5,3,0,Math.PI * 2);
    g.fillStyle = row.accent || '#a6a89e';
    g.fill();

    g.font = '400 11px ' + F_SANS;
    g.fillStyle = '#585b52';
    g.fillText(fitText(row.pageView || '页面未识别',stageW - originW - 18),sx + 11,line3Y);
  }

  return canvas;
}

return {ALLOWED_EXPORT_WIDTHS,DEFAULT_EXPORT_WIDTH,MAX_PHYSICAL_HEIGHT,MAX_PHYSICAL_AREA,
  MAX_PNG_BYTES,MAX_PNG_BATCH_BYTES,MAX_PNG_BATCH_PAGES,validateExportWidth,maxPhysicalHeight,
  preparePanoramicSheet,buildPanoramicPage,sheetLayout,pageMetrics,pngDimensions,findFrameSize,createPanoramicThumb,
  drawPanoramicSheet,encodePanoramicPng};
});
