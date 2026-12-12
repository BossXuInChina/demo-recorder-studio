'use strict';

const {burstEvidence} = require('../shared/desktop-replay.js').createDesktopReplay();
const desktopTraceName = 'desktop-trace.json';
const maxDesktopTraceBytes = 32 * 1024 * 1024;
const types = new Set(['activate','input','scroll','keydown']);
const attributes = ['data-track-id','data-recorder-label','data-testid','id','name','aria-label','placeholder'];
const token = /^[a-z][a-z0-9-]{0,47}$/i;
const structuralPath = /^(?:[a-z][a-z0-9-]{0,47}:[1-9][0-9]{0,5})(?:\/[a-z][a-z0-9-]{0,47}:[1-9][0-9]{0,5}){0,63}$/i;
const safeSignal = /^[\p{L}\p{N}_][\p{L}\p{N}_.: -]{0,79}$/u;
const isPath = value => typeof value === 'string' && structuralPath.test(value);
const vector = (value,length,max) => Array.isArray(value) && value.length === length &&
  value.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= max);

function shape(input) {
  if (!input || typeof input.tag !== 'string' || !token.test(input.tag)) return null;
  const out = {tag:input.tag,role:'',type:''};
  for (const key of ['role','type']) {
    if (input[key] && (typeof input[key] !== 'string' || !token.test(input[key]))) return null;
    out[key] = input[key] || '';
  }
  out.attrs = Object.fromEntries(attributes.flatMap(key => {
    const value = input.attrs?.[key];
    return typeof value === 'string' && safeSignal.test(value) && (/^fp-[a-f0-9]{8}$/.test(value) || !/\d{7,}/.test(value)) ? [[key,value]] : [];
  }));
  if (input.path !== '' && !isPath(input.path)) return null;
  out.path = input.path;
  return out;
}

function anchor(input) {
  const out = shape(input);
  if (!out || !vector(input.rect,4,1e7)) return null;
  out.rect = input.rect;
  if (typeof input.text === 'string' && safeSignal.test(input.text)) out.text = input.text;
  if (input.scope) {
    out.scope = shape(input.scope);
    if (!out.scope) return null;
  }
  if (vector([input.rx,input.ry],2,1) && input.rx >= 0 && input.ry >= 0) {
    out.rx = input.rx;
    out.ry = input.ry;
  }
  return out;
}

function scroller(input) {
  if (!input || typeof input.tag !== 'string' || !token.test(input.tag) || !isPath(input.path) ||
      !['x','y','both'].includes(input.axis) || !Array.isArray(input.chain) || input.chain.length > 8 ||
      !input.chain.every(isPath) || !vector(input.rect,4,1e7) || !vector(input.from,2,1e7) ||
      !vector(input.to,2,1e7) || !vector(input.ratio,2,1e7) || input.ratio.some(n => n < 0)) return null;
  const {tag,path,axis,chain,rect,from,to,ratio} = input;
  const out = {tag,path,axis,chain,rect,from,to,ratio};
  if (input.scope) {
    out.scope = shape(input.scope);
    if (!out.scope) return null;
  }
  return out;
}

function collectDesktopStep(index,event,versionId,raw) {
  if (!raw || !Number.isInteger(index) || index < 0 || index >= 30000 || !types.has(event.type) ||
      !Number.isSafeInteger(event.at) || !/^[a-f0-9]{64}$/.test(versionId || '') ||
      typeof event.demoKey !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(event.demoKey)) return null;
  const target = anchor(raw.anchor);
  const scrollAnchor = event.type === 'scroll' && event.target === '滚动区域' ? scroller(raw.scrollAnchor) : null;
  const burst = burstEvidence(event,raw);
  if (!target && !scrollAnchor && !burst) return null;
  return {index,at:event.at,type:event.type,demoKey:event.demoKey,versionId,
    ...(target ? {anchor:target} : {}),...(scrollAnchor ? {scrollAnchor} : {}),...burst};
}

function desktopTrace(id,report,steps) {
  const checked = {version:1,sessionId:id,steps:[]};
  let last = -1, bytes = 120;
  for (const step of steps) {
    const event = report.events[step?.index];
    if (!event || step.index <= last || event.at !== step.at || event.type !== step.type || event.demoKey !== step.demoKey) continue;
    const safe = collectDesktopStep(step.index,event,step.versionId,step);
    if (!safe) continue;
    bytes += Buffer.byteLength(JSON.stringify(safe))+1;
    if (bytes > maxDesktopTraceBytes) break;
    checked.steps.push(safe);
    last = safe.index;
  }
  return checked;
}

function validateDesktopTrace(raw,id,report) {
  if (raw?.version !== 1 || raw.sessionId !== id || !Array.isArray(raw.steps) || raw.steps.length > report.events.length) return null;
  const checked = desktopTrace(id,report,raw.steps);
  return checked.steps.length === raw.steps.length ? checked : null;
}

module.exports = {desktopTraceName,maxDesktopTraceBytes,collectDesktopStep,desktopTrace,validateDesktopTrace};
