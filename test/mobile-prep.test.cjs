'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')

test('手机准备页从桌面目录更新，空目录禁录，SSE 刷新后保留有效选择',async()=>{
  const root=path.join(__dirname,'../mobile-web')
  const html=fs.readFileSync(path.join(root,'index.html'),'utf8')
  const elements=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id])=>[id,{
    value:'',classList:{toggle(){}},replaceChildren(...items){this.value=items[0]?.value||''},
  }]))
  assert.equal(elements.has('upload'),false)
  const catalog={demos:[],suggestedTitle:'访谈-001',deviceCode:'M1',platform:'测试'}
  let stream
  const world=vm.createContext({
    document:{getElementById:id=>elements.get(id),querySelector:()=>({content:''}),addEventListener(){}},
    addEventListener(){},MobileWAL:{list:async()=>[]},
    fetch:async url=>{assert.equal(url,'/api/bootstrap');return {ok:true,json:async()=>({...catalog})}},
    EventSource:class {constructor(){stream=this}},
    Option:class {constructor(text,value){Object.assign(this,{text,value})}},
    AbortController,setTimeout,clearTimeout,
  })
  await vm.runInContext(fs.readFileSync(path.join(root,'companion.js'),'utf8'),world)
  stream.onopen()
  await vm.runInContext('operations',world)
  const sync=async demos=>{
    catalog.demos=demos
    stream.onmessage({data:JSON.stringify({type:'roomUpdated'})})
    await vm.runInContext('operations',world)
  }
  const guide=elements.get('demo-guide'), start=elements.get('start'), select=elements.get('demos')
  assert.equal(guide.hidden,false);assert.equal(start.disabled,true)
  const a={id:'a',alias:'甲'}, b={id:'b',alias:'乙'}
  await sync([a,b])
  assert.equal(guide.hidden,true);assert.equal(start.disabled,false);assert.equal(select.value,'a')
  select.value='b';await sync([a,b]);assert.equal(select.value,'b')
  await sync([{...b,available:false}]);assert.equal(start.disabled,true);assert.equal(guide.hidden,false)
})
