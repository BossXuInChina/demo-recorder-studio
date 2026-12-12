'use strict';

function createSessionLibrary({api,byId,node,asDate,ask,onOpen,onChanged,onDeleted,onJobChange,canOpen = () => true}) {
  const pageSize = 50;
  const batchLog = createBatchLog(byId,node,api);
  let visible = false;
  let loading = false;
  let loadId = 0;
  let openingId = 0;
  let pendingOpen = '';
  let job = '';
  let folderError = '';
  let status = '';
  let sessions = [];
  let filtered = [];
  let page = 0;
  let rooms = [];
  let roomKey = '';
  let activeJob = null;
  let finishedNotice = null;
  let recording = false;
  const sessionJobs = new Map();
  const roomFilter = byId('library-room');
  const selected = new Set();
  const checkbox = byId('select-sessions');
  const empty = byId('library-empty');
  const search = byId('session-search');
  const errorText = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const shortTitle = text => {
    const chars = Array.from(String(text || ''));
    return chars.length > 18 ? chars.slice(0, 17).join('') + '…' : chars.join('');
  };

  function updateJobPill() {
    const pill = byId('job-pill');
    const text = byId('job-status');
    const openBtn = byId('job-open');
    const dismissBtn = byId('job-dismiss');
    if (!pill || !text) return;
    if (job && !visible) {
      let label = job;
      if (activeJob?.ids?.size === 1) {
        const onlyId = [...activeJob.ids][0];
        const name = activeJob.titles.get(onlyId);
        if (name) label = activeJob.verb + '：' + shortTitle(name);
      } else if (activeJob?.ids?.size > 1) {
        label = activeJob.verb + '（' + activeJob.ids.size + ' 场）';
      }
      text.textContent = label;
      pill.dataset.tone = 'running';
      openBtn.hidden = true;
      dismissBtn.hidden = true;
      pill.hidden = false;
      return;
    }
    if (finishedNotice && !visible) {
      text.textContent = finishedNotice.text;
      pill.dataset.tone = finishedNotice.tone || '';
      openBtn.hidden = !finishedNotice.sessionId;
      openBtn.disabled = recording || !!pendingOpen;
      openBtn.textContent = recording ? '停止后查看' : '查看';
      dismissBtn.hidden = finishedNotice.tone === 'running';
      pill.hidden = false;
      return;
    }
    pill.hidden = true;
  }

  function renderActions() {
    const matchingSelected = filtered.reduce((n,session) => n+Number(selected.has(session.id)),0);
    const selectable = filtered.filter(s => !s.unavailable).length;
    checkbox.checked = selectable > 0 && matchingSelected === selectable;
    checkbox.indeterminate = matchingSelected > 0 && matchingSelected < selectable;
    checkbox.disabled = !selectable;
    const hasSelection = selected.size > 0;
    byId('selection-count').textContent = hasSelection
      ? '已选 ' + selected.size + ' 场'
      : (filtered.length ? '勾选访谈可批量补图或导出' : '');
    byId('library-new-group').hidden = !api?.createRoom;
    byId('library-new-group').disabled = !!job;
    byId('archive-move').hidden = !api?.moveSessions || !hasSelection;
    byId('archive-move').disabled = !!job || !hasSelection;
    byId('archive-import').disabled = !!job;
    byId('archive-folders').hidden = !hasSelection;
    byId('archive-folders').disabled = !!job || !hasSelection;
    byId('archive-export').hidden = !hasSelection;
    byId('archive-export').disabled = !!job || !hasSelection;
    byId('archive-rebuild').hidden = !hasSelection;
    byId('archive-rebuild').disabled = !!job || !hasSelection;
    const delBtn = byId('archive-delete');
    if (delBtn) {
      delBtn.hidden = !api?.deleteSessions || !hasSelection;
      delBtn.disabled = !!job || !hasSelection;
    }
    for (const btn of byId('library-rows').querySelectorAll('.session-rename, .session-delete')) {
      btn.disabled = !!job || !!pendingOpen;
    }
    const message = [job || status,folderError].filter(Boolean).join('\n');
    byId('library-status').textContent = message;
    byId('library-status').hidden = !message;
    updateJobPill();
  }

  function renderList() {
    const query = search.value.trim().toLocaleLowerCase();
    const group = roomFilter.value || '*';
    filtered = sessions.filter(s => (group === '*' || (s.roomId || '-') === group) && (!query || s.title.toLocaleLowerCase().includes(query)));
    const matching = new Set(filtered.filter(s => !s.unavailable).map(s => s.id));
    for (const id of selected) if (!matching.has(id)) selected.delete(id);
    const pages = Math.max(1, Math.ceil(filtered.length/pageSize));
    page = Math.min(page,pages-1);
    const fragment = document.createDocumentFragment();
    for (const s of filtered.slice(page*pageSize,(page+1)*pageSize)) {
      const tr = node('tr');
      tr.dataset.id = s.id;
      const choose = node('input');
      choose.type = 'checkbox';
      choose.disabled = !!s.unavailable;
      choose.checked = selected.has(s.id);
      choose.setAttribute('aria-label','选择 '+s.title);
      const selectCell = node('td'); selectCell.append(choose);

      const sessionCell = node('td','session-name');
      const titleLink = node('button','session-title-link',s.title);
      titleLink.type = 'button';
      titleLink.disabled = !!pendingOpen || !!s.unavailable;
      titleLink.setAttribute('aria-label','查看报告，'+s.title);
      sessionCell.append(titleLink);
      if (s.recovered) sessionCell.append(node('span','session-recovered','中断恢复'));
      if (s.archiveWarning) sessionCell.append(node('span','session-warning',s.archiveWarning));
      if (api?.moveSessions && group === '*') sessionCell.append(node('span','session-room',rooms.find(r => r.id === s.roomId)?.name || '未分组'));

      const pictures = node('td','session-frames',s.frameCount+' / '+s.count);
      if (s.lastLongshotExport) {
        const history = node('span','library-export-history','曾导出长图');
        const {at,pages,missing} = s.lastLongshotExport;
        history.title = '最近导出于 '+asDate(at)+'，'+pages+' 页'+(missing ? '，含 '+missing+' 步缺图说明' : '')+'。';
        pictures.append(history);
      }

      const actionWrap = node('div','session-row-actions');
      const openBtn = node('button','session-open', pendingOpen === s.id ? '打开中…' : '查看报告');
      openBtn.type = 'button';
      openBtn.setAttribute('aria-label','查看报告，'+s.title);
      openBtn.disabled = !!pendingOpen || !!s.unavailable;
      actionWrap.append(openBtn);
      if (api?.openSessionFolder) {
        const folderBtn = node('button','quiet-button session-folder','目录');
        folderBtn.type = 'button';
        folderBtn.title = api.platform === 'darwin' ? '在访达中打开该访谈的本地目录' : '打开该访谈的本地目录';
        folderBtn.setAttribute('aria-label','打开本地目录，'+s.title);
        actionWrap.append(folderBtn);
      }
      if (api?.renameSession && !s.unavailable) {
        const renameBtn = node('button','quiet-button session-rename','改名');
        renameBtn.type = 'button';
        renameBtn.disabled = !!job || !!pendingOpen;
        renameBtn.setAttribute('aria-label','重命名访谈 '+s.title);
        actionWrap.append(renameBtn);
      }
      if (api?.deleteSessions && !s.unavailable) {
        const deleteBtn = node('button','quiet-button quiet-danger session-delete','删除');
        deleteBtn.type = 'button';
        deleteBtn.disabled = !!job || !!pendingOpen;
        deleteBtn.setAttribute('aria-label','删除访谈 '+s.title);
        actionWrap.append(deleteBtn);
      }
      const actionCell = node('td'); actionCell.append(actionWrap);
      tr.append(selectCell,sessionCell,node('td','session-date',asDate(s.startedAt)),pictures,actionCell);
      fragment.append(tr);
    }
    byId('library-rows').replaceChildren(fragment);
    byId('library-count').textContent = loading ? '正在读取会话…' : (query || group !== '*') ? '找到 '+filtered.length+' 场，共 '+sessions.length+' 场访谈' : sessions.length+' 场本地访谈';
    empty.hidden = filtered.length > 0 || loading;
    empty.querySelector('h3').textContent = query ? '没有匹配的会话' : group !== '*' ? '本组尚无访谈' : '尚无访谈会话';
    empty.querySelector('p').textContent = query ? '试试其他会话名称。' : group !== '*' ? '可以从全部会话中选取已有访谈，移动到这个分组。' : '停止录制后，会话会出现在这里，也可以导入已有归档。';
    byId('library-pagination').hidden = pages <= 1;
    byId('library-page').textContent = (page+1)+' / '+pages;
    byId('library-prev').disabled = page <= 0;
    byId('library-next').disabled = page >= pages-1;
    renderActions();
  }

  function updateRooms(next) {
    roomFilter.hidden = !api?.moveSessions;
    const key = JSON.stringify(next.map(r => [r.id,r.name]));
    if (roomKey === key) return;
    roomKey = key;
    rooms = next;
    const previous = roomFilter.value;
    roomFilter.replaceChildren(...[['*','全部会话'],['-','未分组'],...rooms.map(r => [r.id,r.name])].map(([id,name]) => {
      const option = node('option','',name);
      option.value = id;
      return option;
    }));
    roomFilter.value = previous === '-' || rooms.some(r => r.id === previous) ? previous : '*';
    if (visible) renderList();
  }

  async function refresh() {
    const request = ++loadId;
    loading = true;
    renderList();
    try {
      const list = await api.listSessions();
      if (request !== loadId) return;
      sessions = list.slice().sort((a,b) => String(b.startedAt).localeCompare(String(a.startedAt)));
      const ids = new Set(sessions.map(s => s.id));
      for (const id of selected) if (!ids.has(id)) selected.delete(id);
    } catch(error) {
      if (request === loadId) status = '会话库读取失败。'+errorText(error);
    } finally {
      if (request === loadId) { loading = false; renderList(); }
    }
  }

  function setVisible(show) {
    visible = show;
    folderError = '';
    byId('library-view').hidden = !show;
    if (show) {
      finishedNotice = null;
      batchLog.refresh();
      void refresh();
      byId('library-title').focus({preventScroll:true});
    } else {
      openingId++;
      pendingOpen = '';
      renderActions();
    }
  }

  async function open(id, allowHidden = false) {
    if (!canOpen() || pendingOpen || (!visible && !allowHidden)) return;
    const request = ++openingId;
    const fromLibrary = visible;
    pendingOpen = id;
    if (visible) renderList();
    try {
      const report = await api.openSession(id);
      if (request === openingId && canOpen() && (visible || allowHidden) && report?.phase === 'review') {
        if (onOpen(report,fromLibrary) !== false && finishedNotice?.sessionId === id) finishedNotice = null;
      }
    } catch(error) {
      if (request === openingId) {
        status = '报告打开失败。'+errorText(error);
        if (!visible) finishedNotice = {text:'报告打开失败，请重试',tone:'failed',sessionId:id};
      }
    } finally {
      if (request === openingId) {
        pendingOpen = '';
        if (visible) renderList();
        else updateJobPill();
      }
    }
  }

  function getSessionJob(id) {
    if (!id) return null;
    const entry = sessionJobs.get(id);
    const otherRunning = !!(activeJob && !activeJob.ids.has(id));
    if (!entry) return otherRunning ? {state:'idle', otherRunning:true, message:''} : null;
    return {...entry, otherRunning};
  }

  const unsubProgress = api?.onBatchProgress?.(({id,task,state,detail,automatic}) => {
    if (!id) return;
    if (automatic && !job) {
      const captions = {running:'手机访谈正在补图',done:'手机访谈补图完成',partial:'手机访谈部分步骤缺图',skipped:'手机访谈画面已齐',failed:'手机访谈补图失败'};
      finishedNotice = {text:captions[state] || '手机访谈等待补图',tone:state === 'skipped' ? 'done' : state,sessionId:state === 'running' ? '' : id};
    }
    const prev = sessionJobs.get(id) || {};
    sessionJobs.set(id, {
      ...prev,
      task,
      state,
      detail: typeof detail === 'string' ? detail : '',
      message: state === 'running' ? '' : (prev.message || (typeof detail === 'string' ? detail : '')),
    });
    updateJobPill();
    onJobChange?.();
  });
  window.addEventListener('unload',() => unsubProgress?.(),{once:true});

  // Native pickers run once at the user's request. Their jobs keep running while this view is closed.
  async function runJob(name,operation,summary,batch,meta = {}) {
    if (job) return;
    job = name;
    finishedNotice = null;
    if (batch) {
      batchLog.begin(batch);
      activeJob = {
        verb: meta.verb || name.replace(/^正在|…$/g,''),
        task: meta.task || 'rebuild',
        ids: new Set(batch.map(b => b.id)),
        titles: new Map(batch.map(b => [b.id, b.title])),
      };
      for (const item of batch) {
        sessionJobs.set(item.id, {task:activeJob.task, state:'queued', detail:'排队中', message:''});
      }
    } else {
      activeJob = null;
    }
    status = '';
    renderActions();
    onJobChange?.();
    let finalSummary = '';
    try {
      const result = await operation();
      if (batch) batchLog.end(result ? 'unreported' : 'canceled',result ? '请参阅任务汇总。' : '本次操作已取消，原报告未作改动。');
      if (result) {
        finalSummary = summary(result);
        status = finalSummary;
        if (activeJob) {
          for (const id of activeJob.ids) {
            const current = sessionJobs.get(id) || {};
            const finalState = current.state === 'queued' || current.state === 'running'
              ? (total(result.failed) ? 'failed' : total(result.unavailable) ? 'partial' : 'done')
              : current.state;
            const msg = activeJob.ids.size === 1
              ? finalSummary
              : (current.detail ? (finalState === 'partial' ? '部分完成 · ' : finalState === 'done' ? '已完成 · ' : '') + current.detail : finalSummary);
            sessionJobs.set(id, {...current, state:finalState, message:msg});
          }
          if (!visible) {
            const onlyId = activeJob.ids.size === 1 ? [...activeJob.ids][0] : '';
            const onlyTitle = onlyId ? activeJob.titles.get(onlyId) : '';
            const tone = total(result.failed) ? 'failed' : total(result.unavailable) ? 'partial' : 'done';
            finishedNotice = {
              sessionId: onlyId,
              tone,
              text: total(result.failed) ? activeJob.verb+'结束，'+total(result.failed)+' 场失败' : onlyTitle
                ? '「' + shortTitle(onlyTitle) + '」' + activeJob.verb + '已结束' + (total(result.unavailable) ? '（' + total(result.unavailable) + ' 步缺图）' : '')
                : activeJob.verb + '已完成（' + activeJob.ids.size + ' 场）',
            };
          }
        }
        await refresh();
        await onChanged();
      } else {
        const cancelMsg = meta.cancelMessage || '本次操作已取消，原报告未作改动。';
        status = cancelMsg;
        finalSummary = cancelMsg;
        if (activeJob) {
          for (const id of activeJob.ids) {
            sessionJobs.set(id, {task:activeJob.task, state:'canceled', detail:'已取消', message:cancelMsg});
          }
        }
      }
    } catch(error) {
      const err = errorText(error);
      status = '操作未完成。'+err;
      finalSummary = status;
      if (batch) batchLog.end('failed',err);
      if (activeJob) {
        for (const id of activeJob.ids) {
          sessionJobs.set(id, {task:activeJob.task, state:'failed', detail:err, message:status});
        }
      }
    } finally {
      job = '';
      activeJob = null;
      renderActions();
      onJobChange?.();
    }
    return finalSummary;
  }

  function total(value) { return Array.isArray(value) ? value.length : Number(value) || 0; }
  function failures(r) { return total(r.failed) ? '，失败 '+total(r.failed)+' 项' : ''; }
  function importRecordings(files) {
    return runJob('正在导入访谈归档…',() => files ? api.importRecordingFiles(files) : api.importSessions(), r => {
      const why = r.errors?.length ? '。'+r.errors[0].reason : '';
      return '已导入 '+total(r.imported)+' 场，跳过 '+total(r.skipped)+' 场，补入 '+total(r.addedFrames)+' 张截图'+failures(r)+why+'。';
    },null,{cancelMessage:'已取消导入归档。'});
  }
  byId('archive-import').addEventListener('click',() => { void importRecordings(); });
  function batchItems(ids,tasksFor,fallbackTitles = new Map()) {
    const known = new Map(sessions.map(s => [s.id,s]));
    return ids.map(id => ({id,title:known.get(id)?.title || fallbackTitles.get(id) || '当前访谈',tasks:tasksFor(id)}));
  }

  async function rebuildSelected(ids,fallbackTitle = '') {
    if (!ids.length) return '';
    if (job) return '已有后台任务正在运行，请在会话库查看进度。';
    const fallbacks = fallbackTitle && ids.length === 1 ? new Map([[ids[0], fallbackTitle]]) : new Map();
    const result = await runJob('正在按操作后台补图…',() => api.rebuildSessions(ids), r => {
      const message='已补 '+total(r.addedFrames)+' 张参考图，跳过 '+total(r.skipped)+' 场完整访谈，'+total(r.unavailable)+' 步缺图'+failures(r)+'。';
      const pages = total(r.addedPages) ? '已为 '+total(r.addedPages)+' 步补入重演推断的页面信息。' : '';
      const details=ids.length === 1 ? (r.details || []).map(d => d.reason) : [];
      return [message,pages,...details].filter(Boolean).join('\n');
    },batchItems(ids,() => ['rebuild'],fallbacks),{verb:'后台补图',task:'rebuild',cancelMessage:'本次后台补图已取消，原报告未作改动。'});
    return result || '本次后台补图已取消，原报告未作改动。';
  }
  byId('archive-rebuild').addEventListener('click',() => { void rebuildSelected([...selected]); });

  async function deleteSelected(ids, singleTitle = '') {
    if (job || !ids.length || !api?.deleteSessions) return;
    const title = ids.length === 1 && singleTitle ? '删除「'+singleTitle+'」？' : '删除所选的 '+ids.length+' 场访谈？';
    const confirmed = await ask({
      title,
      description:'将从本地会话库永久移除这些访谈记录和步骤截图。已导出的文件以及作战室中的 Demo 原型不受影响。',
      confirm:'确认删除',danger:true,
    });
    if (!confirmed) return;
    await runJob('正在删除访谈…',async () => {
      const res = await api.deleteSessions(ids);
      for (const id of res?.removedIds || []) {
        selected.delete(id);
        sessionJobs.delete(id);
        if (finishedNotice?.sessionId === id) finishedNotice = null;
      }
      if (res?.removedIds?.length) onDeleted?.(res.removedIds);
      return res;
    }, r => '已删除 '+total(r.deleted)+' 场访谈'+failures(r)+'。');
  }

  async function renameOne(id, currentTitle) {
    if (job || !api?.renameSession) return;
    const result = await ask({
      title:'重命名访谈',
      fields:[{name:'title',label:'访谈名称',value:currentTitle}],
      confirm:'保存名称',
    });
    if (!result || result.title === currentTitle) return;
    await runJob('正在保存名称…',() => api.renameSession(id, result.title),() => '已重命名为「'+result.title+'」。');
  }

  byId('archive-delete')?.addEventListener('click',() => {
    const ids = [...selected];
    const only = ids.length === 1 ? sessions.find(s => s.id === ids[0])?.title : '';
    void deleteSelected(ids, only);
  });

  byId('archive-move').addEventListener('click',async () => {
    const ids = [...selected];
    if (!ids.length) return;
    const source = roomFilter.value;
    const options = [['-','未分组'],...rooms.map(r => [r.id,r.name])];
    const value = options.find(([id]) => id !== source && id !== '-')?.[0] || '-';
    const result = await ask({title:'移动 '+ids.length+' 场访谈',fields:[{name:'room',type:'select',label:'目标分组',options,value}],confirm:'移动'});
    if (!result) return;
    await runJob('正在移动访谈…',async () => {
      await api.moveSessions(ids,result.room === '-' ? null : result.room);
      selected.clear();
      return true;
    },() => '已移动 '+ids.length+' 场访谈。');
  });
  function formatBytes(bytes) {
    const units = ['B','KB','MB','GB','TB'];
    let unit = 0;
    while (bytes >= 1000 && unit < units.length-1) { bytes /= 1000; unit++; }
    return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:unit ? 1 : 0}).format(bytes)+' '+units[unit];
  }
  let checkingExport = false;
  const archiveLayoutPreference = 'studio:archive-demo-layout';
  async function exportArchive(ids) {
    if (job || checkingExport || !ids.length) return;
    let options;
    if (api?.createRoom) {
      checkingExport = true;
      try {
        const summary = await api.sessionExportSummary?.(ids);
        let description = '归档包含会话记录、行为报告和步骤截图。';
        if (summary) {
          description = '已选 '+summary.sessionCount+' 场访谈，可附上 '+summary.versionCount+' 个离线原型版本，去重后约 '+formatBytes(summary.prototypeBytes)+'。';
          if (summary.unlinkedCount) description += ' '+summary.unlinkedCount+' 场访谈尚未关联原型。';
          if (summary.missingVersionCount) description += ' 本机缺少 '+summary.missingVersionCount+' 个关联版本。';
        }
        const fields = [
          {name:'folderName',label:'归档文件夹名称',value:summary?.suggestedFolderName || '访谈归档'},
          {name:'includeDemos',type:'checkbox',label:'附上已关联的 Demo 离线原型（便于接收端重演补图）',checked:true}
        ];
        if (ids.length > 1) {
          let value = 'shared';
          try { if (localStorage.getItem(archiveLayoutPreference) === 'per-session') value = 'per-session'; } catch {}
          fields.push({name:'demoLayout',type:'select',label:'原型存放方式',value,options:[
            ['shared','同包内共享原型去重（约 '+formatBytes(summary?.prototypeBytes ?? 0)+'，推荐）'],
            ['per-session','每场独立内嵌原型副本（约 '+formatBytes(summary?.perSessionPrototypeBytes ?? 0)+'，便于单独拆发）']
          ]});
        }
        fields.push({name:'where',type:'select',label:'保存位置',options:[['choose','选择保存位置…'],['beside','保存到 Demo 旁边']]});
        const result = await ask({title:'导出 '+ids.length+' 场访谈归档',description,fields,confirm:'导出归档'});
        if (!result) return;
        const {includeDemos,folderName,demoLayout = 'single'} = result;
        if (ids.length > 1) { try { localStorage.setItem(archiveLayoutPreference,demoLayout); } catch {} }
        options = {includeDemos,beside:result.where === 'beside',folderName,demoLayout};
      } catch (error) {
        status = '归档导出未开始。'+errorText(error);
        renderActions();
        return status;
      } finally { checkingExport = false; }
    }
    return runJob('正在导出归档…',() => api.exportSessions(ids,options), r => '已导出 '+total(r.exported)+' 场访谈归档，包含 '+total(r.exportedVersions)+' 个离线原型版本'+failures(r)+'。',
      null,{cancelMessage:'已取消导出归档。'});
  }
  byId('archive-folders').addEventListener('click',() => { void exportArchive([...selected]); });
  async function exportLongshotsFor(ids, options = {}) {
    if (!ids.length) return '';
    if (job) return '已有后台任务正在运行，请在会话库查看进度。';
    const known = new Map(sessions.map(s => [s.id,s]));
    const missingById = options.missingById || new Map();
    const fallbacks = options.fallbackTitle && ids.length === 1 ? new Map([[ids[0],options.fallbackTitle]]) : new Map();
    const incomplete = ids.filter(id => {
      if (missingById.has(id)) return missingById.get(id) > 0;
      const s = known.get(id);
      return s && s.frameCount < s.count;
    });
    let rebuildMissing = false;
    let width = options.width ?? preferredPanoramicWidth();
    if (options.width === undefined) {
      const missing = incomplete.reduce((n,id) => {
        if (missingById.has(id)) return n+missingById.get(id);
        const s = known.get(id);
        return n+Math.max(0,(s?.count || 0)-(s?.frameCount || 0));
      },0);
      const fields = [{name:'width',type:'select',label:'宽度 / 清晰度',value:String(width),options:panoramicWidthOptions}];
      if (missing) fields.push({name:'handling',type:'select',label:'缺图处理方式',value:'rebuild',
        options:[['rebuild','先按操作后台补图，再导出长图'],['keep','保留现有缺图说明，直接导出长图']]});
      const result = await ask({title:'导出 '+ids.length+' 场访谈长图',
        description:missing ? '其中 '+incomplete.length+' 场共有 '+missing+' 步缺少画面。无法重演的步骤会在长图中保留缺图原因说明。' : '',
        fields,confirm:'继续导出'});
      if (!result) return '已取消长图导出。';
      width = rememberPanoramicWidth(result.width);
      rebuildMissing = result.handling === 'rebuild';
    }
    const rebuilding = new Set(rebuildMissing ? incomplete : []);
    return runJob(rebuildMissing ? '正在后台补图并导出长图…' : '正在导出长图…',
      () => api.exportLongshots(ids,{rebuildMissing,width}),
      r => '已导出 '+total(r.exported)+' 场访谈长图'+failures(r)+'。',
      batchItems(ids,id => rebuilding.has(id) ? ['rebuild','longshot'] : ['longshot'],fallbacks),
      {verb:rebuildMissing ? '补图并导出长图' : '导出长图',task:'longshot',cancelMessage:'已取消长图导出。'});
  }
  byId('archive-export').addEventListener('click',() => { void exportLongshotsFor([...selected]); });

  byId('job-open')?.addEventListener('click',() => {
    const id = finishedNotice?.sessionId;
    if (id) void open(id, true);
  });
  byId('job-dismiss')?.addEventListener('click',() => {
    finishedNotice = null;
    updateJobPill();
  });

  checkbox.addEventListener('change',() => {
    for (const s of filtered) {
      if (s.unavailable) continue;
      if (checkbox.checked) selected.add(s.id);
      else selected.delete(s.id);
    }
    renderList();
  });
  byId('library-rows').addEventListener('change',event => {
    const id = event.target.closest('tr')?.dataset.id;
    if (!id || event.target.type !== 'checkbox') return;
    if (event.target.checked) selected.add(id);
    else selected.delete(id);
    renderActions();
  });
  byId('library-rows').addEventListener('click',async event => {
    const row = event.target.closest('tr[data-id]');
    if (!row) return;
    const id = row.dataset.id;
    const session = sessions.find(s => s.id === id);
    if (event.target.closest('.session-open, .session-title-link')) {
      void open(id);
    } else if (event.target.closest('.session-folder')) {
      folderError = '';
      try { await api.openSessionFolder(id); }
      catch (error) { folderError = '无法打开「'+(session?.title || '访谈')+'」的本地目录。'+errorText(error); }
      renderActions();
    } else if (event.target.closest('.session-rename')) {
      void renameOne(id, session?.title || '');
    } else if (event.target.closest('.session-delete')) {
      void deleteSelected([id], session?.title || '');
    }
  });
  roomFilter.addEventListener('change',() => { selected.clear(); page = 0; renderList(); });
  search.addEventListener('input',()=> { page = 0; renderList(); });
  function turnPage(delta) {
    page += delta;
    renderList();
    byId('library-scroll').scrollTop = 0;
  }
  byId('library-prev').addEventListener('click',() => turnPage(-1));
  byId('library-next').addEventListener('click',() => turnPage(1));
  return {
    setVisible,
    refresh,
    updateRooms,
    exportArchive,
    importRecordings,
    rebuildSelected,
    rebuildOne:(id,title) => rebuildSelected([id],title),
    exportLongshotOne:(id,report,options) => exportLongshotsFor([id],{
      width:options?.width,
      fallbackTitle:report?.sessionTitle || report?.title || '当前访谈',
      missingById:new Map([[id,Math.max(0,(report?.events?.length || 0)-new Set(report?.frames || []).size)]]),
    }),
    getSessionJob,
    updateRecording(active) {
      if (active === recording) return;
      recording = active;
      if (active && pendingOpen) { openingId++; pendingOpen = ''; }
      updateJobPill();
    },
    get working() { return !!job; },
    get visible() { return visible; },
  };
}
