'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

function recorder(platform, mobile = false, {arriving = false, readyState = 'complete'} = {}) {
  let time = 1000, sequence = 0
  const handlers = new Map(), timers = new Map(), events = [], activities = [], arrivals = [], messages = []
  const prepared = [], observers = new Set()
  class Element {
    constructor(tagName, editable = false) {
      Object.assign(this,{tagName,isContentEditable:editable,isConnected:!mobile,scrollLeft:0,scrollTop:0})
    }
    matches(selector) {
      return selector.split(',').includes(this.tagName.toLowerCase())
    }
    closest(selector) { return this.matches(selector) ? this : null }
    getAttribute() { return null }
    querySelector() { return null }
    hasAttribute() { return false }
  }
  const body = new Element('BODY')
  const document = {title:'概览',readyState,addEventListener(){},documentElement:body,scrollingElement:body,
    elementFromPoint:() => body,getElementById:() => null,querySelector:() => null,querySelectorAll:() => [],
    createTreeWalker:() => ({nextNode:() => false})}
  const save = (event, stable, trace, beforeNextAction, reason, frameId) => {
    events.push({event:{...event},stable,trace,beforeNextAction,reason,frameId})
    messages.push(event.type)
  }
  const activity = () => { activities.push(time); messages.push('activity') }
  const arrived = page => { arrivals.push({...page}); messages.push('arrived') }
  const departed = () => messages.push('departed')
  const window = {
    innerWidth:800,innerHeight:600,
    addEventListener(type, callback) {
      if (!handlers.has(type)) handlers.set(type,[])
      handlers.get(type).push(callback)
    },
    removeEventListener(type, callback) {
      handlers.set(type,(handlers.get(type) || []).filter(listener => listener !== callback))
    },
    webkit:{messageHandlers:{guestRecorder:{postMessage({type,args}) {
      if (type === 'event') {
        const [event,stable,before,reason,trace,frameId] = args
        save(event,stable,trace,before,reason,frameId)
      }
      if (type === 'prepare') prepared.push(args[0])
      if (type === 'activity') activity()
      if (type === 'arrived') arrived(...args)
      if (type === 'departed') departed()
      if (type === 'flushed') messages.push('flushed')
    }}}},
  }
  window.navigation = {addEventListener:(type,callback) => window.addEventListener(type,callback)}
  const location = new URL('https://demo.test/workbench/index.html')
  const world = vm.createContext({window,document,Element,HTMLElement:Element,innerWidth:800,innerHeight:600,navigator:{userAgent:"test"},NodeFilter:{SHOW_TEXT:4},
    location,Date:{now:() => time},
    MutationObserver:class {
      records = []
      observe() { observers.add(this) }
      disconnect() { observers.delete(this); this.records = [] }
      takeRecords() { return this.records.splice(0) }
    },
    setTimeout(callback,delay) { timers.set(++sequence,{at:time+delay,callback}); return sequence },
    clearTimeout(id) { timers.delete(id) },
  })
  function load(file) { vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),world) }
  load('shared/recorder-core.js')
  if (!mobile) load('shared/desktop-recorder.js')
  if (platform === 'Native') load('native-macos/Resources/guest-recorder.js')
  const sink = {onEvent:save,onActivity:activity,onArrived:arrived,onDeparted:departed}
  const desktop = platform === 'Electron' && !mobile && world.StudioDesktopRecorder.installRecorder({
    ...sink,onPrepareFrame:id => prepared.push(id),
    onEvent:(event,stable,before,reason,trace,frameId) => save(event,stable,trace,before,reason,frameId),
  })
  const setRecording = platform === 'Native' ? world.setStudioRecording : mobile
    ? world.StudioRecorder.installRecorder(sink,{mobile:true}).setRecording : desktop.setRecording
  const flush = platform === 'Native' ? () => world.flushStudioRecorder('test') : desktop?.flush
  setRecording(true,arriving)
  function emit(type, data) {
    const event = {isTrusted:true,target:body,composedPath() { return [this.target] },...data}
    for (const callback of handlers.get(type) || []) callback(event)
  }
  function advance(ms) {
    const end = time + ms
    for (;;) {
      const next = [...timers].sort((a,b) => a[1].at-b[1].at)[0]
      if (!next || next[1].at > end) break
      timers.delete(next[0])
      time = next[1].at
      next[1].callback()
    }
    time = end
  }
  function tap(key, data) {
    emit('keydown',{key,...data})
    emit('keyup',{key,...data})
    advance(160)
  }
  function press(target, fields = {}) {
    const data = {target,isPrimary:true,button:0,pointerId:1,pointerType:'mouse',clientX:20,clientY:20,detail:1,...fields}
    emit('pointerdown',data)
    return () => {
      emit('pointerup',data)
      emit('click',data)
    }
  }
  function mutate() { for (const observer of observers) observer.records.push({type:'attributes'}) }
  return {body,document,Element,events,emit,advance,tap,press,mutate,prepared,activities,location,arrivals,messages,setRecording,flush}
}

for (const platform of ['Electron','Native']) {
  test(platform + ' 跨文档在 load 与初始路由稳定后只报告最终落地页', () => {
    const {document,location,emit,advance,arrivals,events} = recorder(platform,false,{arriving:true,readyState:'interactive'})
    advance(140)
    assert.deepEqual(arrivals,[])
    document.readyState = 'complete'
    emit('load')
    advance(120)
    location.hash = '#/sites'
    emit('hashchange')
    advance(75)
    assert.deepEqual(arrivals,[])
    emit('popstate')
    advance(105)
    assert.deepEqual(arrivals.map(page=>page.pageId),['page-14pgv6e'])
    advance(180)
    assert.deepEqual(events,[])

    location.hash = '#/settings'
    emit('currententrychange')
    advance(120)
    assert.deepEqual(events.map(({event})=>[event.type,event.pageId,event.nextView]),[['navigate','page-14pgv6e','设置']])
  })

  test(platform + ' 开始录制时立即提供已加载页，跨文档等不到 load 时有等待上限', () => {
    const ready = recorder(platform)
    assert.deepEqual(ready.arrivals.map(page=>page.pageId),['page-0gk7ujm'])
    assert.deepEqual(ready.events,[])
    const stalled = recorder(platform,false,{arriving:true,readyState:'interactive'})
    stalled.advance(579)
    assert.deepEqual(stalled.arrivals,[])
    stalled.advance(1)
    assert.deepEqual(stalled.arrivals.map(page=>page.pageId),['page-0gk7ujm'])
    stalled.emit('load')
    stalled.advance(600)
    assert.equal(stalled.arrivals.length,1)
  })

  test(platform + ' 用户输入、离开及停止均先结算等待中的落地', () => {
    const mouse = {isPrimary:true,button:0,pointerId:1,pointerType:'mouse',clientX:0,clientY:0,detail:1}
    for (const [act, expected] of [
      [r => { r.emit('pointerdown',mouse); r.emit('click',mouse) }, ['arrived','activity','activity','activate']],
      [r => r.emit('click',mouse), ['arrived','activity','activate']],
      [r => r.tap('w'), ['arrived','activity','keydown']],
      [r => { r.emit('wheel',{deltaY:80}); r.body.scrollTop=80; r.emit('scroll',{target:r.document}) }, ['arrived','activity','activity','scroll']],
      [r => r.emit('pagehide'), ['arrived','departed']],
      [r => r.setRecording(false), ['arrived']],
      [r => r.flush(), platform === 'Native' ? ['arrived','flushed'] : ['arrived']],
    ]) {
      const r = recorder(platform,false,{arriving:true,readyState:'interactive'})
      r.location.hash = '#/sites'
      act(r)
      assert.deepEqual(r.arrivals.map(page=>page.pageId),['page-14pgv6e'])
      r.emit('load')
      r.advance(600)
      assert.deepEqual(r.messages,expected)
    }
  })

  test(platform + ' 录制纯按键和快捷键，长按等松开后才请求截图', () => {
    const {events,emit,advance,tap} = recorder(platform)
    emit('keydown',{key:'w',code:'KeyW'})
    advance(500)
    emit('keydown',{key:'w',code:'KeyW',repeat:true})
    assert.equal(events.length,0)
    emit('keyup',{key:'W',code:'KeyW'})
    advance(139)
    assert.equal(events.length,0)
    advance(1)
    for (const [key,data] of [['Shift',{shiftKey:true}],['v'],[' '],['ArrowRight'],['Escape'],['k',{metaKey:true}],['/',{ctrlKey:true}]]) {
      tap(key,data)
    }
    assert.deepEqual(events.map(({event,stable}) => [event.type,event.via,event.target,event.result,stable]),[
      ['keydown','keyboard','按键 W','长按 0.5 秒',true],
      ...['按键 Shift','按键 V','按键 空格','按键 →','按键 Esc','组合键 Cmd+K','组合键 Ctrl+斜杠']
        .map(label => ['keydown','keyboard',label,'键盘操作',true]),
    ])
  })

  test(platform + ' 保护可编辑字段，并保留键盘激活、缩放及实际滚动语义', () => {
    const {body,document,Element,events,emit,advance,tap} = recorder(platform)
    tap('x',{target:new Element('INPUT')})
    tap('v',{target:new Element('SPAN',true)})
    tap('k',{target:new Element('TEXTAREA'),metaKey:true})
    tap('w',{isComposing:true})
    tap('a',{isTrusted:false})
    const input = new Element('INPUT')
    input.value = 'secret'
    emit('input',{target:input})
    advance(500)
    const button = new Element('BUTTON')
    tap('Enter',{target:button})
    tap(' ',{target:button})
    tap('+',{ctrlKey:true})
    advance(500)
    emit('keydown',{key:'ArrowDown',code:'ArrowDown'})
    body.scrollTop = 100
    emit('scroll',{target:document})
    emit('keyup',{key:'ArrowDown',code:'ArrowDown'})
    advance(160)
    assert.deepEqual(events.map(({event}) => event.type),['input','activate','activate','zoom','scroll'])
    assert.equal(events[0].event.result,'字段已修改')
    assert.doesNotMatch(JSON.stringify(events),/secret/)
    assert.equal(events.at(-1).event.via,'keyboard')
    assert.equal(events.at(-1).event.deltaY,100)
  })

  test(platform + ' 在下一次点击前结算填写和滚动，快速聚焦与短按仍保留独立步骤', () => {
    const {body,document,Element,events,emit,advance,activities} = recorder(platform)
    const input = new Element('TEXTAREA'), button = new Element('BUTTON')
    const mouse = {isPrimary:true,button:0,pointerId:1,pointerType:'mouse',clientX:0,clientY:0,detail:1}
    const press = target => emit('pointerdown',{...mouse,target})
    const click = target => emit('click',{...mouse,target})
    press(input); click(input); advance(50)
    assert.deepEqual(events.map(e => [e.event.type,e.stable]),[['activate',true]])
    emit('beforeinput',{target:input}); emit('input',{target:input}); advance(80)
    press(button)
    assert.deepEqual(events.slice(1).map(e => [e.event.type,e.stable]),[['input',true]])
    click(button); advance(380)
    emit('wheel',{target:body,deltaY:80}); body.scrollTop=80; emit('scroll',{target:document})
    body.scrollTop=104; advance(40)
    press(button)
    assert.deepEqual([events.at(-1).event.type,events.at(-1).stable,events.at(-1).event.deltaY],['scroll',true,104])
    click(button); advance(380)
    for (const key of ['1','2','3']) {
      emit('keydown',{key}); advance(30)
      assert.notEqual(events.at(-1).event.target,'按键 '+key)
      emit('keyup',{key}); advance(50)
      assert.deepEqual([events.at(-1).event.target,events.at(-1).stable],['按键 '+key,true])
    }
    press(input); click(input); advance(14)
    const beforeInput = activities.length
    emit('beforeinput',{target:input}); emit('input',{target:input})
    assert.ok(activities.length > beforeInput)
    assert.deepEqual([events.at(-1).event.type,events.at(-1).stable],['activate',false])
  })

  test(platform + ' 鼠标、触屏与触控笔的四次连点只结算一张最终画面', () => {
    for (const pointerType of ['mouse','touch','pen']) {
      const {Element,events,activities,press,advance,emit} = recorder(platform)
      const button = new Element('BUTTON')
      let expanded = false
      button.getAttribute = key => key === 'aria-expanded' ? String(expanded) : null
      button.hasAttribute = key => key === 'aria-expanded'
      for (let index = 0; index < 4; index++) {
        if (index) advance([0,120,150,210][index])
        press(button,{pointerType,clientX:20+index})()
        if (index === 1 && pointerType === 'mouse') emit('dblclick',{target:button,button:0})
        if (index === 3) emit('dblclick',{target:button,button:0,isTrusted:false})
        expanded = !expanded
        assert.equal(events.length,0)
      }
      assert.equal(activities.length,2)
      advance(379)
      assert.equal(events.length,0)
      advance(1)
      assert.equal(events.length,1)
      const [{event,stable,beforeNextAction,reason}] = events
      assert.deepEqual([event.type,event.via,event.repeatCount,event.burstMs,event.result],[
        'activate',pointerType,4,480,'连续点击 4 次 · 已收起',
      ])
      assert.deepEqual(Array.from(events[0].trace.burstGapsMs),[120,150,210])
      assert.deepEqual(Array.from(events[0].trace.burstDoubleClicks || []),pointerType === 'mouse' ? [2] : [])
      assert.ok(!('burstGapsMs' in event) && !('burstDoubleClicks' in event))
      assert.equal(stable,true)
      assert.equal(beforeNextAction,false)
      assert.equal(reason,null)
    }
  })

  test(platform + ' 相隔 100ms 切换控件，在第二次点击前请求上一张现场图', () => {
    const {Element,events,press,advance,prepared} = recorder(platform)
    const first = new Element('BUTTON'), second = new Element('BUTTON')
    first.getAttribute = key => key === 'data-track-id' ? 'First' : key === 'aria-pressed' ? 'true' : null
    first.hasAttribute = key => key === 'aria-pressed'
    second.getAttribute = key => key === 'data-track-id' ? 'Second' : null
    press(first)()
    advance(100)
    assert.equal(events.length,0)
    assert.equal(prepared.length,1)
    const clickSecond = press(second)
    assert.deepEqual(events.map(({event,stable,beforeNextAction,reason})=>[
      event.target,event.result,event.repeatCount,stable,beforeNextAction,reason,
    ]),[['First','已选中',undefined,true,true,null]])
    assert.equal(events[0].frameId,prepared[0])
    clickSecond()
    advance(380)
    assert.deepEqual(events.map(({event,stable,beforeNextAction})=>[
      event.target,event.repeatCount,stable,beforeNextAction,
    ]),[['First',undefined,true,true],['Second',undefined,true,false]])
  })

  test(platform + ' 紧接的 DOM 改动使预取画面过期，仍请求按下时的实拍', () => {
    const {Element,events,press,advance,prepared,mutate} = recorder(platform)
    press(new Element('BUTTON'))()
    advance(100)
    assert.equal(prepared.length,1)
    mutate()
    press(new Element('BUTTON'))
    assert.deepEqual([events[0].stable,events[0].beforeNextAction,events[0].frameId],[true,true,null])
  })

  test(platform + ' 跨页面、远距离和键盘激活各自结算，导航与中断保留各自原因', () => {
    const {Element,events,press,emit,advance,location} = recorder(platform)
    const button = new Element('BUTTON')
    press(button)()
    advance(100)
    press(button,{clientX:69})()
    advance(100)
    location.hash = '#/sites'
    press(button,{clientX:69})()
    advance(100)
    emit('keydown',{key:'Enter',target:button})
    emit('click',{target:button,detail:0,button:0})
    advance(120)
    press(button)()
    advance(100)
    press(button)()
    emit('pagehide')
    assert.deepEqual(events.map(({event,stable,beforeNextAction,reason})=>[
      event.via,event.repeatCount,event.nextPageId,stable,beforeNextAction,reason,
    ]),[
      ['mouse',undefined,undefined,true,true,null],
      ['mouse',undefined,'page-14pgv6e',true,true,null],
      ['mouse',undefined,undefined,false,false,'interrupted'],
      ['keyboard',undefined,undefined,true,false,null],
      ['mouse',2,undefined,false,false,'navigating'],
    ])
    assert.equal(events.at(-1).event.result,'连续点击 2 次 · 离开当前页面')
  })
}

test('移动触控按容器合并交错回弹，scrollend 提前结算，旧浏览器 260ms 后结算',()=>{
  const {body,document,Element,events,emit,advance}=recorder('Electron',true)
  const inner=new Element('DIV')
  function beginGesture(){
    emit('pointerdown',{isPrimary:true,button:0,pointerId:1,pointerType:'touch',clientX:0,clientY:0,timeStamp:0})
    emit('pointermove',{pointerId:1,clientX:15,clientY:0,timeStamp:10})
    emit('pointercancel',{})
  }
  function scroll(node,x,y){
    node.scrollLeft=x;node.scrollTop=y
    emit('scroll',{target:node===body?document:node})
  }
  beginGesture()
  scroll(body,14,0);advance(170);scroll(inner,0,18);scroll(body,1,0)
  emit('scrollend',{target:document});assert.equal(events.length,0)
  emit('scrollend',{target:inner})
  assert.deepEqual(events.map(e=>[e.event.deltaX,e.event.deltaY]),[[0,18]])
  beginGesture()
  scroll(body,15,0);advance(250);scroll(body,42,0);advance(259)
  assert.equal(events.length,1);advance(1)
  assert.deepEqual(Array.from(events[1].trace.scroll.from),[1,0])
  assert.deepEqual(Array.from(events[1].trace.scroll.to),[42,0])
})


test('触屏位移满18像素才录拖动，鼠标和笔保留10像素边界',()=>{
  for(const [kind,threshold] of [['touch',18],['mouse',10],['pen',10]]) {
    const {emit,advance,events}=recorder('Electron',true)
    const event={isPrimary:true,button:0,pointerId:1,pointerType:kind,clientX:0,clientY:0,timeStamp:0}
    for(const distance of [threshold-1,threshold]) {
      emit('pointerdown',event)
      const end={...event,clientX:distance,timeStamp:67}
      emit('pointerup',end)
      emit('click',{...end,detail:1})
      advance(200)
    }
    assert.deepEqual(events.map(e=>[e.event.type,e.event.via]),[['activate',kind],['drag',kind]])
  }
})
