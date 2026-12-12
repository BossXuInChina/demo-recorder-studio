'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const {rebuildEvents} = require('../src/event-replay.cjs')
const {token,gestureState} = require('../shared/recorder-core.js')
const {anchor} = require('./fixtures/mobile.cjs')
const rect = {left:0,top:0,right:100,bottom:50,width:100,height:50}
const device = {dpr:2,orientation:'portrait',safeArea:[0,0,0,0]}
const page = 'page-'+token('annotation:首页').padStart(7,'0')

function replay(tasks,options={}) {
  const frames=[], issues=[], commands=[]
  const controls = new Map()
  for (const [id,tag,type] of [['edit','input','text'],['other','div'],['list','div'],['confirm','button']]) {
    const attributes = {id,'aria-pressed':'false'}
    const node = {id,type,value:'',localName:tag,isConnected:true,scrollLeft:0,scrollTop:0,
      clientWidth:rect.width,clientHeight:rect.height,scrollWidth:rect.width,scrollHeight:id==='list'?300:rect.height,
      getAttribute:k=>attributes[k] ?? null,closest:()=>null,contains:n=>n===node,
      getBoundingClientRect:()=>rect,getClientRects:()=>[rect],checkVisibility:()=>true,focus(){},
      matches:()=>false,dispatchEvent(){},scrollTo({left,top}){this.scrollLeft=left;this.scrollTop=top}}
    controls.set(id,node)
  }
  const annotation={...controls.get('other'),getAttribute:k=>k==='data-recorder-view'?'首页':null}
  const document={fonts:{ready:Promise.resolve()},elementFromPoint:()=>controls.get('confirm'),
    querySelectorAll:selector=>selector==='[data-recorder-view]'?[annotation]:[...controls.values()]}
  let elapsed=0
  const context=vm.createContext({document,window:{visualViewport:{width:390,height:844,scale:1,offsetLeft:0,offsetTop:0}},
    innerWidth:390,innerHeight:844,getComputedStyle:()=>({direction:'ltr',flexDirection:'row'}),Event,
    setTimeout(done,ms){elapsed+=ms;options.onWait?.(elapsed,controls,document);queueMicrotask(done)}})
  const entry={id:'m',path:'app.html',title:'表单'}
  options.before?.(controls)
  const input={report:{schemaVersion:4,demoId:'表单',events:tasks.map(([type,,event])=>({
    type,via:'touch',view:'首页',pageId:page,viewportW:390,viewportH:844,...event}))},
    mobileTrace:{device,steps:tasks.map(([type,step],index)=>({index,type,...step}))},
    entry,pack:{entries:[entry]},existing:new Set(),putFrame:i=>{frames.push(i);return true},
    onIssue:(start,end,reason)=>issues.push({start,end,reason}),
    createView:async(_pack,_entry,size)=>{
      assert.deepEqual(size,{width:390,height:844,mobile:true,dpr:2,safeArea:device.safeArea})
      return {wc:{insertCSS:async()=>'replay-styles',executeJavaScript:async()=>true,executeJavaScriptInIsolatedWorld:async(world,[{code}])=>{
        assert.equal(world,1001)
        return vm.runInContext(code,context)
      },debugger:{sendCommand:async(name,data)=>{commands.push([name,data]);options.onCommand?.(data,controls,document)}}},
      capturePng:async()=>{
        const buf=Buffer.alloc(24)
        buf.writeUInt32BE(780,16);buf.writeUInt32BE(1688,20)
        return buf
      },dispose:async()=>{}}
    }}
  return {controls,frames,issues,commands,run:()=>rebuildEvents(input)}
}

test('模拟数据显式提供可按原值复演；普通输入占位必须核对下一步页面和控件',async()=>{
  const typed={anchor:anchor('edit','input'),inputMeta:{kind:'text',length:4}}
  const saved=replay([['input',{...typed,inputMeta:{...typed.inputMeta,sample:'ABCD'}}]])
  await saved.run()
  assert.deepEqual(saved.frames,[0])
  assert.equal(saved.controls.get('edit').value,'ABCD')
  const good=replay([['input',typed],['activate',{anchor:anchor('confirm','button')}]])
  await good.run()
  assert.equal(good.controls.get('edit').value,'xxxx')
  assert.deepEqual(good.frames,[1])
  assert.match(good.issues[0].reason,/占位/)
  const missing=replay([['input',typed],['activate',{anchor:anchor('missing','button')}]])
  await missing.run()
  assert.deepEqual(missing.frames,[])
  assert.deepEqual([missing.issues[0].start,missing.issues[0].end],[0,1])
})

test('滚动只更新指定容器，起点不符保留缺图；点击锚点缺失绝不点击邻居',async()=>{
  const step={anchor:anchor('list','div'),scroll:{from:[0,0],to:[0,74]}}
  const r=replay([['scroll',step]])
  await r.run()
  assert.equal(r.controls.get('list').scrollTop,74)
  assert.equal(r.controls.get('other').scrollTop,0)
  assert.deepEqual(r.frames,[0])
  const mismatch=replay([['scroll',step]],{before:c=>{c.get('list').scrollTop=20}})
  await mismatch.run(); assert.deepEqual(mismatch.frames,[]); assert.match(mismatch.issues[0].reason,/起点/)
  const absent=replay([['activate',{anchor:anchor('gone','button')}]])
  await absent.run(); assert.deepEqual(absent.commands,[])
})

test('未见状态变化的拖动不派发触控，不相符的软键盘画面只跳过该步',async()=>{
  const d=replay([['drag',{anchor:anchor('confirm','button'),dragTrace:[[0,0,0],[0.5,0.5,300]],before:'abc',after:'abc'}]])
  await d.run(); assert.deepEqual(d.frames,[]); assert.deepEqual(d.commands,[]); assert.match(d.issues[0].reason,/拖动/)
  const k=replay([['activate',{anchor:anchor('confirm','button'),visualViewport:[390,490,1,0,0]}],
    ['activate',{anchor:anchor('confirm','button')}]])
  await k.run(); assert.deepEqual(k.frames,[1]); assert.match(k.issues[0].reason,/可视区域/)
})

test('回弹起点和边界舍入可对齐，不可滚动步留缺图，后续可核验的点击正常出图',async()=>{
  const track=anchor('list','div'), click={anchor:anchor('confirm','button')}
  const r=replay([
    ['scroll',{anchor:track,scroll:{from:[0,0],to:[14,0]}}],
    ['scroll',{anchor:track,scroll:{from:[10,0],to:[375.126,0]}}],
    ['scroll',{anchor:anchor('other','div'),scroll:{from:[0,0],to:[0,20]}}],
    ['activate',click],['activate',{anchor:anchor('gone','button')}],['activate',click],
  ],{before:c=>{c.get('list').scrollWidth=475}})
  await r.run()
  assert.deepEqual(r.frames,[0,1,3])
  assert.equal(r.controls.get('list').scrollLeft,375)
  assert.deepEqual(r.issues.map(i=>[i.start,i.end]),[[2,2],[4,5]])
})

test('仅在下一次滚动确认同一容器的绝对终点时重新对齐，偏离起点的一步仍留缺图',async()=>{
  const track=anchor('list','div')
  const r=replay([
    ['scroll',{anchor:track,scroll:{from:[0,40],to:[0,100.84]}}],
    ['scroll',{anchor:track,scroll:{from:[0,100.84],to:[0,120]}}],
  ],{before:c=>{c.get('list').scrollTop=240}})
  await r.run()
  assert.equal(r.controls.get('list').scrollTop,120)
  assert.deepEqual(r.frames,[1])
  assert.deepEqual(r.issues.map(({start,end})=>[start,end]),[[0,0]])
})

test('等待滚动终点异步更新，只派发一次滚动',async()=>{
  const track=anchor('list','div')
  let dispatched=0
  const r=replay([['scroll',{anchor:track,scroll:{from:[0,0],to:[0,80]}}]],{
    before(c) { c.get('list').scrollTo=()=>{dispatched++} },
    onWait(ms,c) { if (ms>=320) c.get('list').scrollTop=80 },
  })
  await r.run()
  assert.deepEqual(r.frames,[0])
  assert.equal(dispatched,1)
})

test('旧移动报告能用同页唯一的控件做续演核验，结构路径不足以替代页面身份',async()=>{
  const old={pageId:undefined}
  const typed={anchor:anchor('edit','input'),inputMeta:{kind:'text',length:4}}
  const button=anchor('confirm','button')
  const r=replay([['input',typed,old],['activate',{anchor:button},old]])
  await r.run()
  assert.deepEqual(r.frames,[1])
  assert.match(r.issues[0].reason,/占位/)
  const noIdentity=replay([['input',typed,old],['activate',{anchor:{...button,by:'path'}},old]])
  await noIdentity.run()
  assert.equal(noIdentity.controls.get('edit').value,'')
  assert.deepEqual(noIdentity.frames,[])
})

test('等待异步挂载并解除遮挡，长录制间隔内等待禁用控件就绪，只派发一次点击',async()=>{
  const click={anchor:anchor('confirm','button')}
  let removed
  const r=replay([['activate',click,{at:1000}],['activate',click,{at:7400}]],{
    onCommand(data,c) {
      if (data.type==='touchEnd' && !removed) {
        removed=c.get('confirm')
        c.delete('confirm')
      }
    },
    onWait(ms,c,doc) {
      if (ms>=2800) {
        c.set('confirm',removed)
        c.get('confirm').closest=selector=>selector.includes(':disabled') && ms<5600 ? c.get('confirm') : null
        doc.elementFromPoint=()=>ms<6000 ? c.get('other') : c.get('confirm')
      }
    },
  })
  await r.run()
  assert.deepEqual(r.frames,[0,1])
  assert.deepEqual(r.commands.map(c=>c[1].type),['touchStart','touchEnd','touchStart','touchEnd'])
})

test('页面延迟切换以及点击后控件重挂载，可核验新节点上的录制结果',async()=>{
  const click={anchor:anchor('confirm','button')}
  const settings='page-'+token('annotation:设置').padStart(7,'0')
  const r=replay([['activate',click,{pageId:settings,result:'已选中'}]],{
    onWait(ms,c,doc){
      const select=doc.querySelectorAll.bind(doc)
      if(ms===80) doc.querySelectorAll=q=>q==='[data-recorder-view]'?
        [{...c.get('other'),getAttribute:()=>'设置'}]:select(q)
      if(ms===960) {
        const old=c.get('confirm'),read=old.getAttribute
        old.isConnected=false
        c.set('confirm',{...old,isConnected:true,getAttribute:key=>key==='aria-pressed'?'true':read(key)})
      }
    }
  })
  await r.run()
  assert.deepEqual(r.frames,[0])
  assert.equal(r.commands.length,2)
})

test('等待超时保持缺图并截断，不能激活仍禁用的控件',async()=>{
  const click={anchor:anchor('confirm','button')}
  let waited
  const r=replay([['activate',click],['activate',click]],{
    before:c=>{c.get('confirm').closest=q=>q.includes(':disabled')?c.get('confirm'):null},
    onWait:ms=>{waited=ms}
  })
  await r.run()
  assert.equal(waited,1500)
  assert.deepEqual(r.frames,[])
  assert.deepEqual(r.commands,[])
  assert.deepEqual(r.issues,[{start:0,end:1,reason:'原操作目标尚未启用'}])
})

test('同页拖动的录制前后状态与现场三者一致才保留参考图，继续下一步',async()=>{
  const click={anchor:anchor('confirm','button')}
  const step={...click,dragTrace:[[0.1,0.1,0],[0.13,0.108,67]]}
  const r=replay([['drag',step],['activate',click]],{before:c=>{
    step.before=step.after=gestureState(c.get('confirm'))
  }})
  await r.run()
  assert.deepEqual(r.frames,[0,1])
  assert.deepEqual(r.commands.map(c=>c[1].type),['touchStart','touchEnd'])
  const changed=replay([['drag',{...step,after:'different'}],['activate',click]])
  await changed.run()
  assert.deepEqual(changed.frames,[])
  assert.deepEqual(changed.commands.map(c=>c[1].type),['touchStart','touchMove','touchEnd'])
  assert.match(changed.issues[0].reason,/拖动结果/)
})

test('跨页拖动即使指纹相同也要派发轨迹并核验到达页',async()=>{
  const click={anchor:anchor('confirm','button')}
  const step={...click,dragTrace:[[0.1,0.1,0],[0.13,0.108,67]]}
  const r=replay([['drag',step,{nextPageId:'page-missing'}],['activate',click]],{before:c=>{
    step.before=step.after=gestureState(c.get('confirm'))
  }})
  await r.run()
  assert.deepEqual(r.frames,[])
  assert.deepEqual(r.commands.map(c=>c[1].type),['touchStart','touchMove','touchEnd'])
})
