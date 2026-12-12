'use strict';
const {mkdtemp,open,rename,rm,writeFile} = require('node:fs/promises');
const {randomUUID} = require('node:crypto');
const path = require('node:path');

const {sampleStart} = require('./mobile-trace.cjs');
const {eventsWithHints} = require('./report.cjs');
const {MAX_PNG_BYTES,MAX_PNG_BATCH_BYTES,MAX_PNG_BATCH_PAGES,validateExportWidth,maxPhysicalHeight,
  pngDimensions,preparePanoramicSheet,findFrameSize,buildPanoramicPage} = require('../ui/panoramic-sheet.js');

async function planLongshotLayout(archive,id,saved,options = {}) {
  const width = validateExportWidth(options.width);
  saved ??= await archive.open(id);
  const omit = sampleStart(saved.mobileTrace);
  const frames = saved.frames.filter(i => i < omit);
  const size = await findFrameSize(frames,async index => (await archive.frameDetails(id,index))?.bytes);
  return preparePanoramicSheet({...saved.report,events:eventsWithHints(saved),sessionTitle:saved.title,
    origin:saved.origin,frames,reconstructed:saved.reconstructed,replayIssues:saved.replayIssues,
    frameDiagnostics:saved.frameDiagnostics,shareOmitFrom:omit},size,{width});
}

function panoramicFileName(title) {
  const name = String(title || '').replace(/[\x00-\x1f<>:"/\\|?*]/g,'_').replace(/^\.+/u,'').trim().slice(0,80);
  return (name || '访谈')+'-全景复盘.png';
}

async function writePanoramicPages(destination,{title,startedAt,pages,singleFilePath},render) {
  const label = String(title || '').replace(/[^\p{L}\p{N}_.-]+/gu,'_').replace(/^\.+/u,'').slice(0,45) || '访谈';
  const stamp = startedAt.slice(0,19).replace(/[T:]/g,'-');
  const name = label+'-'+stamp+'-'+randomUUID().slice(0,8);
  if (pages === 1) {
    const final = singleFilePath || path.join(destination,name+'.png');
    const png = await render(0);
    const temp = path.join(path.dirname(final),'.studio-longshot-'+randomUUID()+'.tmp');
    const file = await open(temp,'wx');
    try {
      try { await file.writeFile(png); }
      finally { await file.close(); }
      await rename(temp,final);
    } finally { await rm(temp,{force:true}); }
    return;
  }

  const stage = await mkdtemp(path.join(destination,'.studio-longshots-'));
  try {
    for (let page = 0; page < pages; page++) {
      const file = String(page+1).padStart(2,'0')+'-访谈长图.png';
      await writeFile(path.join(stage,file),await render(page));
    }
    await rename(stage,path.join(destination,name));
  } finally { await rm(stage,{recursive:true,force:true}); }
}

const invalidPng = () => Error('全景长图太大或 PNG 格式无效。');

function encodedPngSize(page) {
  if (typeof page !== 'string' || page.length % 4 !== 0 || page.length < 44 ||
      page.length > Math.ceil(MAX_PNG_BYTES/3)*4) throw invalidPng();
  const size = page.length / 4 * 3 - (page.endsWith('==') ? 2 : page.endsWith('=') ? 1 : 0);
  if (size < 33 || size > MAX_PNG_BYTES) throw invalidPng();
  return size;
}

function decodePanoramicPng(page,width,height) {
  const size = encodedPngSize(page);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(page)) throw invalidPng();
  const png = Buffer.from(page,'base64');
  const dimensions = pngDimensions(png);
  if (png.length !== size || dimensions?.width !== width || dimensions.height > maxPhysicalHeight(width) ||
      (height !== undefined && dimensions.height !== height)) throw invalidPng();
  return png;
}

function decodePanoramicPages(pages,options = {}) {
  const width = validateExportWidth(options.width);
  if (!Array.isArray(pages) || !pages.length || pages.length > MAX_PNG_BATCH_PAGES) throw invalidPng();
  const total = pages.reduce((sum,page) => sum + encodedPngSize(page),0);
  if (total > MAX_PNG_BATCH_BYTES) throw invalidPng();
  return pages.map(page => decodePanoramicPng(page,width));
}

function panoramicCompletion(pages,missing) {
  return (pages === 1 ? '已保存全景长图。' : '已保存 '+pages+' 页长图。') +
    (missing ? '其中 '+missing+' 步保留缺图说明。' : '');
}

async function exportLongshots(archive,ids,destination,onProgress,options) {
  const {BrowserWindow} = require('electron');
  const hidden = new BrowserWindow({show:false,focusable:false,skipTaskbar:true,width:64,height:64,
    webPreferences:{offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  try {
    await hidden.loadFile(path.join(__dirname,'../ui/export-canvas.html'));
    return await writeLongshots(archive,ids,destination,hidden.webContents,onProgress,options);
  } finally { if (!hidden.isDestroyed()) hidden.destroy(); }
}

async function writeLongshots(archive,ids,destination,renderer,onProgress = () => {},options = {}) {
  const width = validateExportWidth(options.width);
  const stats = {exported:0,failed:0};
  for (const id of ids) {
    const progress = (state,detail) => onProgress({task:'longshot',id,state,detail});
    progress('running','正在读取步骤和截图。');
    try {
      const saved = await archive.open(id);
      const model = await planLongshotLayout(archive,id,saved,{width});
      const {pages} = model;
      const singleFilePath = ids.length === 1 && pages === 1 ? options.singleFilePath : undefined;
      if (options.singleFilePath && !singleFilePath && !destination) throw Error('会话需要分页保存，请重新选择导出位置。');
      let missing = 0;
      const missingReasons = new Set();
      const omit = sampleStart(saved.mobileTrace);
      async function getThumb(index) {
        if (index >= omit) return null;
        const frame = await archive.frameDetails(id,index).catch(() => null);
        if (!frame) return null;
        const source = 'data:image/png;base64,'+frame.bytes.toString('base64');
        // Keep each source in the hidden renderer so a full page of originals never crosses IPC as one script.
        return renderer.executeJavaScript(`(async () => {
          const thumb = await PanoramicSheet.createPanoramicThumb(${JSON.stringify(source)},${frame.reconstructed === true}).catch(() => null);
          if (!thumb) return null;
          const key = 'frame:${index}';
          globalThis.exportFrames.set(key,thumb.src);
          return {...thumb,src:key};
        })()`);
      }
      await writePanoramicPages(destination,{title:model.title,startedAt:saved.report.startedAt,pages,singleFilePath},async page => {
        progress('running','正在生成第 '+(page+1)+' / '+pages+' 页。');
        await renderer.executeJavaScript('globalThis.exportFrames = new Map(); undefined');
        const sheet = await buildPanoramicPage(model,page,getThumb);
        for (const row of sheet.rows) {
          if (row.image) continue;
          missing++;
          missingReasons.add(row.missingReason);
        }
        const png = await renderer.executeJavaScript(`(async () => {
          let canvas;
          try {
            canvas = await PanoramicSheet.drawPanoramicSheet(${JSON.stringify(sheet)},undefined,key => globalThis.exportFrames.get(key));
            return await PanoramicSheet.encodePanoramicPng(canvas);
          } finally {
            if (canvas) canvas.width = canvas.height = 1;
            globalThis.exportFrames.clear();
          }
        })()`);
        return decodePanoramicPng(png,width,sheet.height);
      });

      stats.exported++;
      let note = panoramicCompletion(pages,missing)+[...missingReasons].slice(0,2).join(' ');
      try { await archive.markLongshotExported(id,{at:new Date().toISOString(),pages,missing}); }
      catch { note += '本次导出记录未能写入会话库。'; }
      progress('done',note);
    } catch (error) {
      stats.failed++;
      progress('failed',error.message || '无法导出长图。');
    }
  }
  return stats;
}

module.exports={exportLongshots,writeLongshots,planLongshotLayout,writePanoramicPages,
  decodePanoramicPages,panoramicFileName,panoramicCompletion};
