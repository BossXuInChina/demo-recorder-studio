'use strict'
const {randomUUID} = require('node:crypto')
const {normalizeReport} = require('../../src/report.cjs')
const {sha256} = require('../../src/mobile-trace.cjs')
const {token} = require('../../shared/recorder-core.js')
const {zipFixture} = require('./zip.cjs')

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>移动交互样例</title>
<style>*{box-sizing:border-box}body{margin:16px;font:16px sans-serif;background:white}input,select,button{font:inherit}#note{font-size:14px}section{display:flex;gap:12px;margin:10px 0}.list{height:92px;width:140px;overflow:auto;overscroll-behavior:contain}.list div{height:480px;background:linear-gradient(#dfe7ff,#d1dd67)}#pad{width:220px;height:68px;background:#eed2a2;touch-action:none}#pad[aria-valuenow="1"]{background:#578ce0}button{min-height:36px}#confirm[aria-pressed="true"]{background:#20a068}#result{position:fixed;right:0;bottom:0;width:32px;height:32px;background:#9a5040}#result.ok{background:#28aa66}</style></head>
<body><main data-recorder-view="首页"><h1>移动交互样例</h1><button id="confirm" aria-pressed="false" onclick="this.setAttribute('aria-pressed','true')">确认</button>
<section><label><input type="checkbox" id="box">选项</label><select id="choices" size="2"><option selected>甲</option><option>乙</option></select><input type="range" id="level" min="0" max="10" value="2" style="width:70px"></section>
<section><div class="list" id="left"><div>列表甲</div></div><div class="list" id="right"><div>列表乙</div></div></section>
<div id="pad" role="slider" aria-valuenow="0">横向拖动</div>
<p><label>备注 <input id="note" maxlength="128"></label></p><button id="save" aria-pressed="false">保存</button>
<p><label>口令 <input type="password" id="guard"></label></p><a id="navigate" href="#settings">设置</a><div id="result"></div></main>
<script>
const pad=document.querySelector('#pad');let startX;
pad.onpointerdown=e=>{startX=e.clientX;pad.setPointerCapture(e.pointerId)};
pad.onpointermove=e=>{if(startX!=null && e.clientX-startX>44)pad.setAttribute('aria-valuenow','1')};
pad.onpointerup=()=>{startX=null};
save.onclick=()=>{const ok=note.value.length===4 && box.checked && choices.selectedIndex===1 && level.value==='3' && pad.getAttribute('aria-valuenow')==='1' && right.scrollTop>20 && left.scrollTop===0;
save.setAttribute('aria-pressed',String(ok));result.classList.toggle('ok',ok)};
function route(){if(location.hash==='#settings')document.querySelector('main').innerHTML='<h1>设置</h1><button id="finish" aria-pressed="false">完成</button>',document.querySelector('main').dataset.recorderView='设置',finish.onclick=()=>finish.setAttribute('aria-pressed','true')};
addEventListener('hashchange',route);route();
</script></body></html>`

const anchor = (id,tag,role='') => ({by:'id',key:token(id),tag,role})
const at = Date.parse('2026-12-02T00:00:00Z')
function fixture() {
  const id=randomUUID(), demoKey=randomUUID()
  const event = {at:at+1000,type:'input',via:'unknown',target:'输入框',view:'首页',result:'字段已修改',viewportW:390,viewportH:844,demoKey}
  const report = normalizeReport({schemaVersion:4,startedAt:at,endedAt:at+20000,demoId:'移动交互样例',sessionTitle:'移动访谈-001',events:[event]})
  const trace = {version:1,sessionId:id,device:{dpr:2,orientation:'portrait',safeArea:[0,0,0,0]},interruptions:[],
    steps:[{index:0,type:'input',anchor:anchor('note','input'),inputMeta:{kind:'text',length:4}}]}
  return {id,demoKey,report,trace}
}
function bundle({id,demoKey,report,trace,raw=Buffer.from(html),includeRaw=true,traceDigest,selectedEntryId='sample.html',
    entryPath='sample.html',name='sample.html',rawHash=sha256(raw)}) {
  const data = JSON.stringify(trace)
  const item = {id,roomId:null,provenance:'recorded',demos:[],folder:'recording',title:report.sessionTitle || '测试访谈',
    digest:sha256(JSON.stringify(normalizeReport(report))),traceDigest:traceDigest || sha256(data),
    rawDemos:[{id:demoKey,originalFileName:name,rawFileSha256:rawHash,selectedEntryId,entryPath}]}
  const manifest = {format:'demo-recorder-studio',version:1,mobileExtensionVersion:1,rooms:[],versions:[],sessions:[item]}
  return zipFixture([['studio-archive.json',JSON.stringify(manifest)],['sessions/recording/session.json',JSON.stringify(report)],
    ['sessions/recording/mobile-trace.json',data],...(includeRaw ? [['raw-demos/'+rawHash+'/'+name,raw]] : [])])
}
module.exports={fixture,bundle,html,at,anchor}
