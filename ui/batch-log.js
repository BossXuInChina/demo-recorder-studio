'use strict';

// Per-session rows survive closing the library and preserve both stages of a combined export.
function createBatchLog(byId,node,api) {
  const detail = byId('library-batch'), title = byId('library-batch-title');
  const rows = byId('library-batch-rows');
  const labels = {queued:'等待',running:'进行中',done:'完成',partial:'部分完成',skipped:'跳过',failed:'失败',canceled:'已取消',unreported:'无逐场回执'};
  const verbs = {rebuild:'补图',longshot:'长图'};
  const pageSize = 25;
  let items = new Map(), ordered = [], page = 0, active = false, completed = 0;
  const countsAsFinished = state => state !== 'queued' && state !== 'running';

  function render() {
    if (!ordered.length) { detail.hidden = true; return; }
    detail.hidden = false;
    title.textContent = '逐场进度　'+completed+' / '+ordered.length+' 场已结束';
    if (!detail.open || byId('library-view').hidden) return;
    const pages = Math.ceil(ordered.length/pageSize);
    const fragment = document.createDocumentFragment();
    for (const item of ordered.slice(page*pageSize,(page+1)*pageSize)) {
      const row = node('li');
      row.append(node('strong','',item.title));
      const stages = node('div');
      for (const [task,p] of Object.entries(item.tasks)) {
        const caption = verbs[task]+' · '+labels[p.state];
        const text = node('span','batch-result',caption+(p.detail ? '　'+p.detail : ''));
        text.dataset.state = p.state;
        stages.append(text);
      }
      row.append(stages); fragment.append(row);
    }
    rows.replaceChildren(fragment);
    byId('library-batch-pager').hidden = pages <= 1;
    byId('batch-prev').disabled = page === 0;
    byId('batch-next').disabled = page >= pages-1;
    byId('batch-page').textContent = (page+1)+' / '+pages;
  }

  function begin(list) {
    ordered = list.map(({id,title,tasks}) => ({id,title,tasks:Object.fromEntries(tasks.map(t => [t,{state:'queued'}]))}));
    items = new Map(ordered.map(item => [item.id,item]));
    completed = 0; page = 0; active = true;
    detail.open = true;
    render();
  }

  function update({id,task,state,detail:message,title:name}) {
    const item = items.get(id);
    if (!active || !item || !verbs[task] || !labels[state]) return;
    const wasFinished = Object.values(item.tasks).every(s => countsAsFinished(s.state));
    item.tasks[task] = {state,detail:typeof message === 'string' ? message : ''};
    if (typeof name === 'string' && name) item.title = name;
    const finished = Object.values(item.tasks).every(s => countsAsFinished(s.state));
    completed += Number(finished)-Number(wasFinished);
    render();
  }

  function end(outcome,reason) {
    if (!active) return;
    for (const item of ordered) {
      for (const [task,p] of Object.entries(item.tasks)) {
        if (!countsAsFinished(p.state)) item.tasks[task] = {state:outcome, detail:reason};
      }
    }
    completed = ordered.length; active = false;
    render();
  }

  detail.addEventListener('toggle',render);
  const unsub = api?.onBatchProgress?.(update);
  window.addEventListener('unload',() => unsub?.(),{once:true});
  byId('batch-prev').addEventListener('click',() => { if (page>0) { page--; render(); } });
  byId('batch-next').addEventListener('click',() => { if ((page+1)*pageSize<ordered.length) { page++; render(); } });
  return {begin,end,refresh:render};
}
