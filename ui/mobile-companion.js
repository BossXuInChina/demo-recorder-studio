function createMobileCompanion({api,openDialog,onReport,canOpen = () => true}) {
  const $=id=>document.getElementById(id), dialog=$('mobile-companion-dialog')
  $('open-mobile').hidden=false
  let state, revision=0
  let lastQr, lastInterfacesKey
  const deviceCards = new Map()
  const selected=new Map()
  function setText(id, value) {
    const el = $(id)
    if (el.textContent !== value) el.textContent = value
  }
  function setHidden(id, value) {
    const el = $(id)
    if (el.hidden !== value) el.hidden = value
  }
  function button(label,fn,disabled=false) {
    const b=document.createElement('button');b.textContent=label;b.disabled=disabled;b.onclick=()=>run(fn);return b
  }
  function element(tag,text) {const el=document.createElement(tag);el.textContent=text;return el}
  async function run(fn) {
    try {setText('mobile-feedback','');await fn?.();await refresh()}
    catch(error){$('mobile-feedback').textContent=error.message.replace(/^Error invoking remote method .*?Error: /,'')}
  }
  function card(d, items) {
    const el=document.createElement('article');el.className='mobile-device'
    const heading=element('div','');heading.className='mobile-section-heading'
    const remove=button('移除',()=>api.mobileRemoveDevice(d.code),!!d.sessionId)
    remove.className='mobile-remove'
    remove.setAttribute('aria-label','移除设备 '+d.code)
    if (d.sessionId) remove.title='请先结束当前访谈后再移除'
    heading.append(element('strong',d.code+' · '+d.platform),element('small',d.connected?'已连接':'离线'),remove)
    const current=items.find(r=>r.id===d.demoId)
    el.append(heading,element('p',d.sessionId?d.title+' · '+(current?.alias||'原型')+' · 已落盘 '+d.count+' 步':'等待开始访谈'))
    if (d.recent?.length) {
      const ol=document.createElement('ol');ol.className='mobile-recent'
      ol.start=d.count-d.recent.length+1
      for(const text of d.recent) ol.append(element('li',text))
      el.append(ol)
    }
    const select=document.createElement('select');select.setAttribute('aria-label',d.code+' 录制原型')
    for (const item of items) select.add(new Option(item.alias,item.id))
    const choice=selected.get(d.code)||d.demoId
    if (items.some(r=>r.id===choice)) select.value=choice
    select.onchange=()=>selected.set(d.code,select.value)
    el.append(select)
    const controls=document.createElement('div');controls.className='mobile-controls'
    const command=type=>api.mobileCommand({code:d.code,type,sessionId:d.sessionId||null,demoId:select.value})
    if (d.sessionId) controls.append(button('切换 Demo',()=>command('switchDemo'),!d.connected||items.length<2),
      button('结束并入库',()=>command('stop'),!d.connected),button('结束并开始下一位',()=>command('nextParticipant'),!d.connected))
    else controls.append(button('开始录制',()=>command('start'),!d.connected||!items.length))
    if (d.last) controls.append(button('查看报告',async()=>{
      const message = '桌面正在录制，停止后可查看手机报告。'
      if (!canOpen()) throw Error(message)
      const report = await api.openSession(d.last.id)
      if (!canOpen()) throw Error(message)
      dialog.close()
      onReport(report)
    }))
    el.append(controls);return el
  }
  function updateDevices() {
    const list = $('mobile-devices')
    const catalog = state.demos.filter(demo => demo.available !== false)
    const codes = new Set(state.devices.map(d => d.code))
    for (const [code, cached] of deviceCards) {
      if (!codes.has(code)) {
        cached.node.remove()
        deviceCards.delete(code)
        selected.delete(code)
      }
    }
    if (!codes.size) {
      if (!list.firstChild) list.append(element('p','配对后可在这里开始、切换和结束访谈。'))
      return
    }
    if (list.firstChild?.tagName === 'P') list.firstChild.remove()
    for (const [index, device] of state.devices.entries()) {
      const items = device.demos || catalog
      const key = JSON.stringify([device.connected,device.platform,device.sessionId,device.demoId,
        device.title,device.count,device.recent,device.last?.id,items.map(item => [item.id,item.alias])])
      let cached = deviceCards.get(device.code)
      if (cached?.key !== key) {
        const node = card(device, items)
        cached?.node.replaceWith(node)
        cached = {key,node}
        deviceCards.set(device.code, cached)
      }
      if (list.children[index] !== cached.node) list.insertBefore(cached.node, list.children[index] || null)
    }
  }
  async function refresh() {
    const rev=++revision, next=await api.mobileStatus()
    if (rev!==revision) return
    state=next
    const count = state.devices.filter(d => d.connected).length
    setHidden('mobile-online',count === 0)
    if (!dialog.open) return
    setText('mobile-power',state.running?'关闭服务':'开启服务')
    const power = $('mobile-power')
    if (power.getAttribute('aria-pressed') !== String(state.running)) power.setAttribute('aria-pressed',String(state.running))
    setHidden('mobile-address-row',!state.running||state.interfaces.length<2)
    const address = $('mobile-address')
    const interfacesKey = JSON.stringify(state.interfaces.map(i => [i.name,i.address]))
    if (interfacesKey !== lastInterfacesKey) {
      address.replaceChildren(...state.interfaces.map(i=>new Option(i.name+' · '+i.address,i.address)))
      lastInterfacesKey = interfacesKey
    }
    if (address.value !== state.address) address.value = state.address
    setHidden('mobile-pair',!state.running)
    setText('mobile-hint',state.running?'在电脑端导入 Demo，再用手机扫码选择并录制。':'开启后，用手机相机扫码配对。')
    if (state.qr !== lastQr) {
      if (state.qr) $('mobile-qr').src='data:image/svg+xml;base64,'+btoa(state.qr)
      else $('mobile-qr').removeAttribute('src')
      lastQr = state.qr
    }
    if ($('mobile-samples').checked !== state.allowSampleInputs) $('mobile-samples').checked = state.allowSampleInputs
    setText('mobile-count',count+' 台在线')
    updateDevices()
  }
  $('open-mobile').onclick=async()=>{
    if (await openDialog(dialog)) await run()
  }
  $('mobile-close').onclick=()=>dialog.close()
  dialog.addEventListener('click',e=>{
    const r=dialog.getBoundingClientRect()
    if(e.target===dialog&&(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom))dialog.close()
  })
  $('mobile-power').onclick=()=>run(()=>state.running?api.mobileStop():api.mobileStart())
  $('mobile-copy').onclick=()=>run(async()=>{await api.mobileCopy();$('mobile-feedback').textContent='配对链接已复制。'})
  $('mobile-samples').onchange=e=>run(()=>api.mobileConfigure({allowSampleInputs:e.target.checked}))
  $('mobile-address').onchange=e=>run(()=>api.mobileConfigure({address:e.target.value}))
  api.onMobileChanged(refresh);void refresh()
}
