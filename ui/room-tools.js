'use strict';

function bindBackdropClose(dialog, onBackdrop) {
  let downOutside = false;
  const isOutside = event => {
    if (event.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  dialog.addEventListener('pointerdown',event => { downOutside = isOutside(event); });
  dialog.addEventListener('click',event => {
    const outside = downOutside && isOutside(event);
    downOutside = false;
    if (outside) onBackdrop();
  });
}

function createRoomTools({api, byId, node, openDialog, getState, perform, enterRoom, refreshLibrary}) {
  const view = byId('rooms-view');
  const prompt = byId('studio-prompt');
  const form = byId('prompt-form');
  const list = byId('room-list');
  const demoRows = byId('room-demo-rows');
  const search = byId('room-demo-search');
  const batch = byId('room-demo-batch');
  const launcher = byId('manage-rooms');
  const selectedRooms = new Set();
  const selectedDemos = new Set();
  let inspectedId = null;
  let locked = false;
  let resolvePrompt;
  let fieldValues;
  let listKey = '';
  let batchKey = '';
  let tableKey = '';
  let promptOpener = null;

  async function ask({title, description = '', fields = [], confirm = '保存', danger = false}) {
    if (prompt.open || resolvePrompt) return Promise.resolve(null);
    promptOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    byId('prompt-title').textContent = title;
    byId('prompt-description').textContent = description;
    byId('prompt-description').hidden = !description;
    const inputs = new Map();
    const fragment = document.createDocumentFragment();
    for (const field of fields) {
      const label = node('label',field.type === 'checkbox' ? 'prompt-check' : 'prompt-field');
      const input = node(field.type === 'select' ? 'select' : 'input');
      input.name = field.name;
      if (field.type === 'select') {
        for (const [value,text] of field.options) {
          const option = node('option','',text);
          option.value = value;
          input.append(option);
        }
        input.value = field.value ?? field.options[0]?.[0] ?? '';
      } else if (field.type === 'checkbox') {
        input.type = 'checkbox';
        input.checked = !!field.checked;
      } else {
        input.type = 'text';
        input.maxLength = field.maxLength ?? 96;
        input.autocomplete = 'off';
        input.value = field.value || '';
        input.required = true;
        input.pattern = '.*\\S.*';
      }
      const caption = node('span','',field.label);
      if (field.type === 'checkbox') label.append(input,caption);
      else label.append(caption,input);
      inputs.set(field.name,input);
      fragment.append(label);
    }
    byId('prompt-fields').replaceChildren(fragment);
    const submit = byId('prompt-confirm');
    submit.textContent = confirm;
    submit.classList.toggle('danger',danger);
    prompt.returnValue = '';
    fieldValues = () => Object.fromEntries([...inputs].map(([key,input]) => [
      key, input.type === 'checkbox' ? input.checked : input.value.trim(),
    ]));
    const result = new Promise(resolve => { resolvePrompt = resolve; });
    if (!await openDialog(prompt)) {
      resolvePrompt = null;
      fieldValues = null;
      return null;
    }
    const first = inputs.values().next().value;
    if (first) { first.focus(); if (first.type === 'text') first.select(); }
    else byId('prompt-cancel').focus();
    return result;
  }

  bindBackdropClose(prompt,() => prompt.close(''));

  form.addEventListener('submit',event => { event.preventDefault(); prompt.close('apply'); });
  byId('prompt-cancel').addEventListener('click',() => prompt.close(''));
  prompt.addEventListener('close',() => {
    const result = prompt.returnValue === 'apply' ? fieldValues?.() : null;
    const finish = resolvePrompt;
    const opener = promptOpener;
    resolvePrompt = null;
    fieldValues = null;
    promptOpener = null;
    if (opener && opener.isConnected && !opener.disabled && !opener.closest('[hidden]')) {
      requestAnimationFrame(() => opener.focus({preventScroll:true}));
    }
    finish?.(result);
  });

  function roomsFor(state) {
    const quick = state.quickDemos || (!state.roomId ? state.entries : []) || [];
    return [{id:null,name:'快速录制',demos:quick}, ...(state.rooms || [])];
  }
  const roomKey = id => id ?? '';
  const demoName = demo => demo.alias || demo.title || 'Demo';
  const batchName = version => '批次 ' + version.slice(0,8);
  const isCurrent = (room,state) => room.id === (state.roomId ?? null);
  const inspectedRoom = () => roomsFor(getState()).find(room => room.id === inspectedId);

  function checkbox(label) {
    const input = node('input');
    input.type = 'checkbox';
    input.setAttribute('aria-label',label);
    return input;
  }
  function badge(label,tone = '') {
    const indicator = node('span','room-badge',label);
    if (tone) indicator.dataset.tone = tone;
    return indicator;
  }
  function roomBadges(room,state,detailed) {
    const badges = [];
    if (isCurrent(room,state)) badges.push(badge(detailed ? '当前使用中' : '当前','current'));
    if (room.id && room.id === state.defaultRoomId) badges.push(badge(detailed ? '启动默认' : '默认'));
    return badges;
  }
  function updateSelectAll(input,ids,selection) {
    const count = ids.filter(id => selection.has(id)).length;
    input.checked = ids.length > 0 && count === ids.length;
    input.indeterminate = count > 0 && count < ids.length;
    input.disabled = locked || !ids.length;
  }
  function changeSelection(selection,ids,checked) {
    for (const id of ids) {
      if (checked) selection.add(id);
      else selection.delete(id);
    }
  }
  function pruneSelection(selection,ids) {
    const currentIds = new Set(ids);
    for (const id of selection) if (!currentIds.has(id)) selection.delete(id);
  }
  function inspect(id) {
    inspectedId = id;
    selectedDemos.clear();
    search.value = '';
    batch.value = '';
    byId('room-demo-scroll').scrollTop = 0;
  }
  function setVisible(show) {
    if (show === !view.hidden) return;
    view.hidden = !show;
    launcher.setAttribute('aria-expanded',String(show));
    if (show) {
      selectedRooms.clear();
      inspect(getState().roomId ?? null);
      renderRooms(getState());
      byId('rooms-title').focus({preventScroll:true});
    }
  }

  function roomRow(room,state) {
    const item = node('li','room-item');
    item.dataset.room = roomKey(room.id);
    const choice = node('button','room-choice');
    choice.type = 'button';
    choice.setAttribute('aria-controls','room-detail');
    const meta = node('span','room-list-meta');
    meta.append(node('span','',room.demos.length + (room.id ? ' 个 Demo' : ' 个临时 Demo')),...roomBadges(room,state,false));
    choice.append(node('strong','',room.name),meta);
    if (room.id) item.append(checkbox('选择作战室 ' + room.name));
    item.append(choice);
    return item;
  }
  function renderRoomList(rooms,state) {
    const ids = rooms.slice(1).map(room => room.id);
    pruneSelection(selectedRooms,ids);
    const key = JSON.stringify([state.roomId,state.defaultRoomId,rooms.map(room => [room.id,room.name,room.demos.length])]);
    if (key !== listKey) {
      listKey = key;
      list.replaceChildren(...rooms.map(room => roomRow(room,state)));
    }
    for (const item of list.children) {
      const id = item.dataset.room;
      const choice = item.querySelector('button');
      choice.setAttribute('aria-current',String(id === roomKey(inspectedId)));
      choice.disabled = locked;
      const check = item.querySelector('input');
      if (check) { check.checked = selectedRooms.has(id); check.disabled = locked; }
    }
    updateSelectAll(byId('select-rooms'),ids,selectedRooms);
    byId('rooms-count').textContent = ids.length + ' 间作战室';
    byId('rooms-dissolve').hidden = !selectedRooms.size;
    byId('rooms-dissolve').disabled = locked;
  }

  function demoAction(action,label,name) {
    const classes = action === 'remove' ? 'quiet-button quiet-danger' : 'quiet-button';
    const button = node('button',classes,label);
    button.type = 'button';
    button.dataset.demoAction = action;
    button.setAttribute('aria-label',label + ' ' + name);
    if (action === 'rename' || action === 'remove') button.setAttribute('aria-haspopup','dialog');
    return button;
  }
  function demoRow(demo,index,count,batchCount) {
    const row = node('tr');
    row.dataset.demoId = demo.id;
    const name = demoName(demo);
    const check = checkbox('选择 Demo ' + name);
    check.dataset.demoAction = 'check';
    const cell = node('td');
    cell.append(check);
    const detail = node('td');
    const title = node('div','room-demo-name',name);
    const meta = node('div','room-demo-meta');
    if (index === 0) meta.append(badge('首位'));
    if (demo.versionId) {
      const version = batchName(demo.versionId);
      const tag = node('span','room-demo-version',version + ' · ' + batchCount + ' 项');
      tag.title = demo.versionId;
      meta.append(tag);
      if (batchCount > 1) {
        const button = demoAction('batch','选同批次',version + ' · ' + batchCount + ' 项');
        button.classList.add('room-batch-select');
        meta.append(button);
      }
    }
    if (demo.surface) meta.append(badge({desktop:'桌面',mobile:'移动端'}[demo.surface] || demo.surface));
    if (demo.available === false) meta.append(badge('本地缺失','missing'));
    detail.append(title,meta);
    const tools = node('td');
    const actions = node('div','session-row-actions');
    for (const [action,label,disabled] of [['pin','置顶',index === 0],['up','上移',index === 0],
      ['down','下移',index === count - 1],['rename','改名',false],['remove','移除',false]]) {
      const button = demoAction(action,label,name);
      button.dataset.atLimit = String(disabled);
      actions.append(button);
    }
    tools.append(actions);
    row.append(cell,detail,tools);
    return row;
  }
  function focusDemo(id,action = 'check') {
    const row = [...demoRows.children].find(item => item.dataset.demoId === id);
    const preferred = row?.querySelector('[data-demo-action="' + action + '"]:not(:disabled)');
    (preferred || row?.querySelector('input:not(:disabled)') || search).focus();
  }
  function renderDemos(room) {
    const demos = room.demos;
    pruneSelection(selectedDemos,demos.map(demo => demo.id));
    const versions = new Map();
    for (const demo of demos) if (demo.versionId) versions.set(demo.versionId,(versions.get(demo.versionId) || 0) + 1);
    const versionsKey = JSON.stringify([...versions]);
    if (batchKey !== versionsKey) {
      batchKey = versionsKey;
      const previous = batch.value;
      const options = [node('option','','全部批次')];
      options[0].value = '';
      for (const [version,count] of versions) {
        const option = node('option','',batchName(version) + ' · ' + count + ' 项');
        option.value = version;
        options.push(option);
      }
      batch.replaceChildren(...options);
      batch.value = versions.has(previous) ? previous : '';
    }
    batch.hidden = versions.size <= 1;
    batch.disabled = locked;
    search.disabled = locked;
    // A batch can remain selected while its other entries are removed.
    const filter = batch.hidden ? '' : batch.value;
    const query = search.value.trim().toLocaleLowerCase();
    const visible = demos.map((demo,index) => ({demo,index})).filter(({demo}) =>
      (!filter || filter === demo.versionId) && demoName(demo).toLocaleLowerCase().includes(query));
    const key = JSON.stringify([room.id,demos.length,versionsKey,visible]);
    const focused = document.activeElement;
    const focusedDemo = demoRows.contains(focused) ? focused.closest('tr').dataset.demoId : null;
    if (key !== tableKey) {
      tableKey = key;
      demoRows.replaceChildren(...visible.map(({demo,index}) => demoRow(demo,index,demos.length,versions.get(demo.versionId))));
    }
    for (const row of demoRows.children) {
      const check = row.querySelector('input');
      check.checked = selectedDemos.has(row.dataset.demoId);
      check.disabled = locked;
      row.toggleAttribute('data-checked',check.checked);
      for (const button of row.querySelectorAll('button')) button.disabled = locked || button.dataset.atLimit === 'true';
    }
    if (focusedDemo && !focused.isConnected && !locked) focusDemo(focusedDemo,focused.dataset.demoAction);
    updateSelectAll(byId('select-room-demos'),visible.map(({demo}) => demo.id),selectedDemos);
    byId('room-demo-table').hidden = !visible.length;
    const empty = byId('room-demo-empty');
    empty.hidden = !!visible.length;
    if (!visible.length) {
      empty.querySelector('h3').textContent = demos.length ? '没有匹配的 Demo' : '尚未导入 Demo';
      empty.querySelector('p').textContent = demos.length ? '试试其他名称或导入批次。' : '在工作台导入 HTML 或 ZIP，也可以从其他作战室复制 Demo。';
    }
    return visible.map(({demo}) => demo.id);
  }

  let matchedDemoIds = [];
  function renderRooms(state) {
    const rooms = roomsFor(state);
    if (!rooms.some(room => room.id === inspectedId)) inspect(rooms.find(room => isCurrent(room,state))?.id ?? null);
    const room = rooms.find(room => room.id === inspectedId);
    renderRoomList(rooms,state);
    byId('room-detail-title').textContent = room.name;
    byId('room-detail-badges').replaceChildren(...roomBadges(room,state,true));
    byId('room-enter').hidden = isCurrent(room,state);
    byId('room-enter').textContent = room.id ? '进入此作战室' : '进入快速录制';
    for (const id of ['room-default','room-rename','room-dissolve']) byId(id).hidden = !room.id;
    byId('room-default').textContent = room.id && room.id === state.defaultRoomId ? '取消默认' : '设为默认';
    for (const id of ['room-enter','room-default','room-rename','room-dissolve','room-create']) byId(id).disabled = locked;
    matchedDemoIds = renderDemos(room);
    byId('room-demo-selection').textContent = selectedDemos.size ? '已选 ' + selectedDemos.size + ' 项' : '';
    byId('room-demo-copy').disabled = locked || !selectedDemos.size || rooms.length < 2;
    byId('room-demo-move').disabled = byId('room-demo-copy').disabled;
    byId('room-demo-remove').disabled = locked || !selectedDemos.size;
    byId('room-demo-clear').hidden = !room.demos.length;
    byId('room-demo-clear').disabled = locked;
  }
  function update(state,busy) {
    locked = busy || state.phase === 'recording';
    launcher.hidden = !api?.createRoom;
    launcher.disabled = locked;
    if (!view.hidden) renderRooms(state);
  }
  const refresh = () => renderRooms(getState());

  async function mutate(label,action) {
    const next = await perform(label,async () => {
      const result = await action();
      return result?.phase ? result : api.getState();
    });
    if (next?.phase && !next.error) await refreshLibrary();
    return next;
  }
  async function createRoom(asGroup) {
    const choice = await ask({title:asGroup ? '新建会话分组' : '新建作战室',
      fields:[{name:'name',label:asGroup ? '分组名称' : '作战室名称',maxLength:250}],confirm:asGroup ? '创建分组' : '创建'});
    if (!choice) return;
    const next = await mutate('创建中',() => api.createRoom(choice.name,{activate:false}));
    if (!asGroup && next?.createdRoomId) {
      inspect(next.createdRoomId);
      refresh();
      const row = [...list.children].find(item => item.dataset.room === next.createdRoomId);
      row?.querySelector('button').focus();
    }
  }
  async function renameRoom(room) {
    const choice = await ask({title:'重命名作战室',fields:[{name:'name',label:'作战室名称',value:room.name,maxLength:250}]});
    if (choice) await mutate('保存中',() => api.renameRoom(room.id,choice.name));
  }
  async function dissolveRooms(ids,singleRoom) {
    const title = singleRoom ? '解散「' + singleRoom.name + '」？' : '解散选中的 ' + ids.length + ' 间作战室？';
    const choice = await ask({title,description:'已有访谈将归入未分组，步骤、截图和已关联的原型会保留。',
      confirm:singleRoom ? '解散作战室' : '批量解散',danger:true});
    if (!choice) return;
    await mutate('解散中',() => api.deleteRooms(ids));
    if (!view.hidden && document.activeElement === document.body) byId('rooms-title').focus();
  }
  async function removeDemos(room,ids,demo,clear = false) {
    const title = demo ? '从「' + room.name + '」移除「' + demoName(demo) + '」？' : clear
      ? '清空「' + room.name + '」的 ' + ids.length + ' 个 Demo？' : '移除选中的 ' + ids.length + ' 个 Demo？';
    const choice = await ask({title,description:'移除所选 Demo 入口。已录制的访谈和原型快照会保留。',
      confirm:clear ? '清空全部' : demo ? '移除 Demo' : '批量移除',danger:true});
    if (!choice) return;
    await mutate('移除中',() => api.removeDemos(ids,room.id));
    if (!view.hidden && document.activeElement === document.body) search.focus({preventScroll:true});
  }
  async function transferDemos(mode) {
    const room = inspectedRoom();
    const ids = [...selectedDemos];
    const targets = roomsFor(getState()).filter(target => target.id !== room.id);
    if (!ids.length || !targets.length) return;
    const action = mode === 'move' ? '移动' : '复制';
    const choice = await ask({title:action + ' ' + ids.length + ' 个 Demo',
      description:'目标列表中的重复入口会合并，保留目标中的名称和顺序。',
      fields:[{type:'select',name:'target',label:'目标作战室',options:targets.map(target => [roomKey(target.id),target.name])}],
      confirm:action + ' Demo'});
    if (choice) await mutate(action + '中',() => api.transferDemos(ids,room.id,choice.target || null,mode));
  }

  byId('room-create').addEventListener('click',() => { void createRoom(false); });
  byId('library-new-group').addEventListener('click',() => { void createRoom(true); });
  byId('room-default').addEventListener('click',async () => {
    const room = inspectedRoom();
    if (room?.id) {
      const target = getState().defaultRoomId === room.id ? null : room.id;
      await mutate('保存默认作战室',() => api.setDefaultRoom(target));
      if (!view.hidden) byId('room-default').focus({preventScroll:true});
    }
  });
  byId('room-rename').addEventListener('click',() => { void renameRoom(inspectedRoom()); });
  byId('room-dissolve').addEventListener('click',() => {
    const room = inspectedRoom();
    if (room?.id) void dissolveRooms([room.id],room);
  });
  byId('room-enter').addEventListener('click',async () => {
    const room = inspectedRoom();
    const next = await mutate('切换中',() => api.selectRoom(room.id));
    if (next?.phase && next.roomId === room.id) enterRoom();
  });
  byId('rooms-dissolve').addEventListener('click',() => { void dissolveRooms([...selectedRooms]); });
  byId('select-rooms').addEventListener('change',event => {
    changeSelection(selectedRooms,(getState().rooms || []).map(room => room.id),event.target.checked);
    refresh();
  });
  list.addEventListener('click',event => {
    const item = event.target.closest('li[data-room]');
    if (!item || event.target.matches('input') || locked) return;
    const id = item.dataset.room || null;
    if (id !== inspectedId) { inspect(id); refresh(); }
  });
  list.addEventListener('change',event => {
    changeSelection(selectedRooms,[event.target.closest('li').dataset.room],event.target.checked);
    refresh();
  });

  search.addEventListener('input',refresh);
  batch.addEventListener('change',refresh);
  byId('select-room-demos').addEventListener('change',event => {
    changeSelection(selectedDemos,matchedDemoIds,event.target.checked);
    refresh();
  });
  demoRows.addEventListener('change',event => {
    changeSelection(selectedDemos,[event.target.closest('tr').dataset.demoId],event.target.checked);
    refresh();
  });
  byId('room-demo-copy').addEventListener('click',() => { void transferDemos('copy'); });
  byId('room-demo-move').addEventListener('click',() => { void transferDemos('move'); });
  byId('room-demo-remove').addEventListener('click',() => { void removeDemos(inspectedRoom(),[...selectedDemos]); });
  byId('room-demo-clear').addEventListener('click',() => {
    const room = inspectedRoom();
    void removeDemos(room,room.demos.map(demo => demo.id),null,true);
  });
  demoRows.addEventListener('click',async event => {
    const button = event.target.closest('button[data-demo-action]');
    if (!button || locked) return;
    const room = inspectedRoom();
    const id = button.closest('tr').dataset.demoId;
    const demos = room.demos;
    const index = demos.findIndex(demo => demo.id === id);
    const demo = demos[index];
    if (!demo) return;
    const action = button.dataset.demoAction;
    if (action === 'batch') {
      search.value = '';
      batch.value = demo.versionId;
      selectedDemos.clear();
      changeSelection(selectedDemos,demos.filter(item => item.versionId === demo.versionId).map(item => item.id),true);
      refresh();
      return;
    }
    if (action === 'rename') {
      const choice = await ask({title:'重命名 Demo',fields:[{name:'name',label:'Demo 显示名称',value:demoName(demo),maxLength:room.id ? 250 : 100}]});
      if (choice) {
        await mutate('保存中',() => api.renameDemo(id,choice.name,room.id));
        if (!view.hidden && inspectedId === room.id) focusDemo(id,'rename');
      }
      return;
    }
    if (action === 'remove') { await removeDemos(room,[id],demo); return; }
    const order = action === 'pin' ? [id] : demos.map(item => item.id);
    if (action !== 'pin') {
      const other = index + (action === 'up' ? -1 : 1);
      [order[index],order[other]] = [order[other],order[index]];
    }
    await mutate('保存顺序',() => api.reorderDemos(room.id,order));
    if (!view.hidden && inspectedId === room.id) focusDemo(id,action);
  });

  return {ask,update,setVisible,get visible() { return !view.hidden; }};
}
