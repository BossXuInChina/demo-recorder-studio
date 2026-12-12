'use strict';

const StepTiming = (() => {
  const hesitationMs = 3000;
  const longPauseMs = 8000;
  const labels = {first:'首步',unknown:'时间未知',regular:'常规',hesitation:'犹豫',long:'长停顿'};
  const number = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:3});
  const cache = new WeakMap();

  function timestamp(value) {
    const t = typeof value === 'number' ? value :
      typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
    return Number.isFinite(t) && Math.abs(t) <= 8.64e15 ? t : null;
  }
  function classify(ms,index) {
    if (index === 0) return 'first';
    if (ms === null) return 'unknown';
    if (ms >= longPauseMs) return 'long';
    return ms >= hesitationMs ? 'hesitation' : 'regular';
  }
  function isBurst(event) {
    return event?.type === 'activate' && Number.isInteger(event.repeatCount) && event.repeatCount >= 2 && event.repeatCount <= 99;
  }
  function burstInfo(event) {
    if (!isBurst(event)) return null;
    const duration = Number.isInteger(event.burstMs) ? (event.burstMs/1000).toFixed(2)+' 秒内' : '';
    return {label:'连点 ×'+event.repeatCount,title:duration+'连续点击同一控件 '+event.repeatCount+' 次'};
  }
  function analyze(events) {
    const previous = cache.get(events);
    if (previous && previous.ms.length === events.length) return previous;
    const result = {ms:[],all:[],hesitation:[],long:[],bursts:[],valid:0,sum:0,longest:null,longestIndex:null};
    let before = null;
    let burstMs = 0;
    events.forEach((event,i) => {
      const current = timestamp(event.at);
      const ms = current !== null && before !== null && current >= before ?
        Math.max(0,current-before-burstMs-(event.backgroundMs || 0)) : null;
      result.ms.push(ms); result.all.push(i);
      before = current;
      const burst = isBurst(event);
      if (burst) result.bursts.push(i);
      burstMs = burst && Number.isInteger(event.burstMs) ? event.burstMs : 0;
      if (ms === null) return;
      result.valid++; result.sum += ms;
      if (result.longest === null || ms > result.longest) {
        result.longest = ms; result.longestIndex = i;
      }
      const bucket = classify(ms,i);
      if (bucket === 'hesitation' || bucket === 'long') result[bucket].push(i);
    });
    cache.set(events,result);
    return result;
  }
  function format(ms) {
    return ms < 1000 ? Math.round(ms)+' 毫秒' : number.format(ms/1000)+' 秒';
  }
  function compact(ms) {
    if (ms < 1000) return Math.round(ms)+' ms';
    if (ms < 60000) return number.format(ms/1000)+' s';
    if (ms < 3600000) return Math.floor(ms/60000)+'分 '+Math.floor(ms%60000/1000)+'秒';
    if (ms < 86400000) return Math.floor(ms/3600000)+'时 '+Math.floor(ms%3600000/60000)+'分';
    return Math.floor(ms/86400000)+'天';
  }
  function describe(ms,index) {
    if (index === 0) return '首步，无上一操作';
    if (ms === null) return '相邻步骤时间缺失或顺序异常';
    return '第 '+index+' → '+(index+1)+' 步，间隔 '+format(ms)+'，'+labels[classify(ms,index)];
  }
  return {hesitationMs,longPauseMs,labels,timestamp,analyze,classify,format,compact,describe,burstInfo};
})();
if (typeof module !== 'undefined' && module.exports) module.exports = StepTiming;
