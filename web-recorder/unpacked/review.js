import {stamp,pad,worker,privacyName} from './common.js'
import {files,folderName,zip} from './archive.js'
import * as db from './db.js'
import {stateAtTime} from './tabs.js'
import {allSteps,stepSelection,editRange,selectedRecording} from './selection.js'
const $=id=>document.getElementById(id)
const video=$('video'), frame=$('frame'), surface=document.querySelector('.media')
const names={activate:'点击',drag:'拖动',scroll:'滚动',input:'修改',keydown:'按键',navigate:'进入'}
function describe({event:e,transition:t}) {
  if (t) return e.target
  return e.type==='navigate' ? (e.target==='切换页签'?'切换页签 · ':'进入 ')+e.nextView : e.type==='scroll' ? '滚动页面' : names[e.type]+' '+e.target
}
const clock=ms=>stamp(ms)+'.'+String(Math.floor(ms%1000)).padStart(3,'0')
let take,steps=[],index=-1,videoMode=false,part=-1,task=0,imageURL,videoURL,timer
let source,saved,draft,returnToSelection,kept,includeOriginalVideo
const undoStack=[]
const warn=(msg,kind='warn')=>{ $('notice').textContent=msg; $('notice').dataset.kind=kind }
const rows=[]
const strip=$('browserTabs'), visits=new Map()
let shownState
function tabStep(n) {
  const indices=visits.get(n)
  if (!indices) return
  let lo=0,hi=indices.length
  while (lo<hi) {
    const mid=(lo+hi)>>1
    if (indices[mid]<=index) lo=mid+1
    else hi=mid
  }
  return indices[Math.max(0,lo-1)]
}
function alignTabs() {
  const current=strip.querySelector('[aria-current=true]')
  if (!current) return
  const overflow=strip.scrollWidth>strip.clientWidth+1
  $('earlierTabs').hidden=$('laterTabs').hidden=!overflow
  if (current.offsetLeft<strip.scrollLeft || current.offsetLeft+current.offsetWidth>strip.scrollLeft+strip.clientWidth)
    strip.scrollLeft=current.offsetLeft-(strip.clientWidth-current.offsetWidth)/2
}
new ResizeObserver(alignTabs).observe($('browserStrip'))
for (const [id,direction] of [['earlierTabs',-1],['laterTabs',1]]) {
  $(id).onclick=()=>{strip.scrollLeft+=direction*Math.max(100,strip.clientWidth*.7)}
}
function showTabs(key) {
  if (shownState===key) return
  shownState=key
  const state=take.tabStates?.[key]
  $('browserStrip').hidden=!state
  if (!state) return
  const focus=strip.contains(document.activeElement)
  const buttons=state.tabs.map(({n,view})=>{
    const active=n===state.active
    const button=document.createElement('button')
    const number=document.createElement('span'),name=document.createElement('span')
    button.dataset.tab=n
    number.className='tab-number'
    number.textContent=pad(n)
    name.className='tab-name'
    name.textContent=!view?'尚未访问':n===1 && view==='页面 1'?'起始页':view
    button.append(number,name)
    button.setAttribute('aria-label','页签 '+n+' · '+name.textContent)
    if (active) button.setAttribute('aria-current','true')
    button.disabled=!active && (!view || !visits.has(n))
    const hint=active?'当前回放的页签':button.disabled?'此时还没有可定位的步骤':'定位到页签 '+n+' 最近的操作'
    button.title=name.textContent+' · '+hint
    button.onclick=()=>{
      const target=tabStep(n)
      if (!active && target!==undefined) seek(target)
    }
    return button
  })
  strip.replaceChildren(...buttons)
  $('tabStatus').textContent='模拟页签 · '+buttons.length
  alignTabs()
  if (focus) strip.querySelector('[aria-current=true]')?.focus({preventScroll:true})
}
function contain() {
  if (!frame.naturalWidth) return
  const scale=Math.min(surface.clientWidth/frame.naturalWidth,surface.clientHeight/frame.naturalHeight)
  $('picture').style.width=frame.naturalWidth*scale+'px'
  $('picture').style.height=frame.naturalHeight*scale+'px'
}
new ResizeObserver(contain).observe(surface)
function reveal() {
  const parent=$('rows'),row=rows[index]
  if (!row || !$('follow').hidden) return
  const delta=row.getBoundingClientRect().top-parent.getBoundingClientRect().top
  if (delta<0 || delta+row.offsetHeight>parent.clientHeight) parent.scrollTop+=delta-(parent.clientHeight-row.offsetHeight)/2
}
function browse() {
  if (timer || !video.paused) $('follow').hidden=false
}
for (const type of ['wheel','touchmove','pointerdown']) $('rows').addEventListener(type,browse,{passive:true})
$('rows').onkeydown=e=>{if (['PageUp','PageDown','Home','End','ArrowDown','ArrowUp'].includes(e.key)) browse()}
$('follow').onclick=()=>{$('follow').hidden=true;reveal()}
$('help').onclick=()=>$('guide').showModal()
function select(i) {
  const s=steps[i]
  rows[index]?.removeAttribute('aria-current')
  index=i
  showTabs(s?.tabState ?? (videoMode ? take.clips[part]?.tabState : undefined))
  if (s) {
    rows[i].setAttribute('aria-current','true')
    reveal()
  }
  $('moment').textContent=s ? (i+1)+' / '+steps.length+'  ·  '+clock(s.ms) : '暂无操作'
  $('back').disabled=i<=0
  $('next').disabled=i>=steps.length-1
  $('play').disabled=!videoMode && steps.length<2
  if (draft) {
    $('play').disabled=true
    syncTools()
  }
  $('size').textContent=s ? s.event.viewportW+' × '+s.event.viewportH+' CSS px' : ''
  $('caption').textContent=s ? describe(s)+' · '+(videoMode?'现场视频，时间定位为近似值':!s.image?'未取得对应画面':s.event.type==='navigate'?'页面进入后的现场图':s.event.type==='activate'||s.event.type==='drag'?'操作前最近的现场图':'操作附近的现场图') : ''
  if (videoMode ? take.clips[s?.clip ?? part]?.capture==='sample' : s?.image?.sampled)
    $('caption').textContent+=' · 低帧采样（最多 2 帧/秒）'
  if (s?.sourceStep) $('caption').textContent='原第 '+s.sourceStep+' 步 · '+$('caption').textContent
  const gap=take.gaps?.[s?.gap]
  if (gap?.duration) $('caption').textContent+=' · 画面间隔 '+(gap.duration/1000).toFixed(2)+' 秒'
  $('caption').title=$('caption').textContent
}
function playLabel() { $('play').textContent=(videoMode ? !video.paused : !!timer) ? '暂停' : '播放' }
function stop() { clearTimeout(timer); timer=null;video.pause();playLabel() }
function missing(note) { $('empty').textContent=note; $('empty').hidden=false }
async function showImage(i,token) {
  const s=steps[i]
  $('picture').hidden=true
  if (!s?.image) return missing(s ? '本步没有现场图。'+(take.clips[s.clip]?'可查看对应时段的视频。':'') : '暂无操作')
  const blob=await db.shot(s)
  if (token!==task) return
  if (!blob) return missing('现场图未保存')
  URL.revokeObjectURL(imageURL)
  frame.src=imageURL=URL.createObjectURL(blob)
  try {await frame.decode()} catch {if (token===task) missing('现场图读取失败');return}
  if (token!==task) return
  const {x,y,viewportW:w,viewportH:h}=s.event
  const dot=$('dot')
  dot.hidden=!(x>=0 && y>=0 && x<=w && y<=h && Math.abs(frame.naturalWidth/frame.naturalHeight/(w/h)-1)<.02)
  if (!dot.hidden) {dot.style.left=(100*x/w)+'%';dot.style.top=(100*y/h)+'%'}
  $('picture').hidden=false
  contain()
}
async function loadVideo(id,ms,play=false) {
  const token=++task
  const entry=take.clips[id]
  if (!entry) { video.hidden=true; return missing('这段操作没有对应的视频') }
  showTabs(stateAtTime(take.tabStates,entry.from+Math.max(0,ms),entry))
  $('part').value=String(id)
  if (id!==part) {
    video.hidden=true
    const data=await db.clip(id)
    if (task!==token) return
    if (!data.size) return missing('这段视频没有完整写入')
    URL.revokeObjectURL(videoURL)
    video.src=videoURL=URL.createObjectURL(data)
    part=id
  }
  $('empty').hidden=true
  video.hidden=false
  video.currentTime=Math.max(0,Math.min(ms,entry.duration-1))/1000
  if(play) video.play().catch(()=>{})
}
function show(i) {
  const token=++task
  $('empty').hidden=true
  select(i)
  if (!videoMode) return showImage(i,token)
  const s=steps[i],id=s ? s.clip : 0
  return loadVideo(id,(s?.ms || 0)-(take.clips[id]?.from || 0))
}
function seek(i) {stop();$('follow').hidden=true;show(i)}
function mode(flag) {
  stop()
  videoMode=flag
  $('pictures').setAttribute('aria-pressed',String(!flag))
  $('footage').setAttribute('aria-pressed',String(flag))
  $('parts').hidden=!flag || take.clips.length<2
  video.hidden=true;$('picture').hidden=true
  show(index)
}
$('pictures').onclick=()=>mode(false)
$('footage').onclick=()=>mode(true)
$('back').onclick=()=>seek(index-1)
$('next').onclick=()=>seek(index+1)
$('part').onchange=()=>{stop();loadVideo(Number($('part').value),0)}
$('play').onclick=()=>{
  if (videoMode) { if(video.paused) video.play().catch(()=>{});else stop();return }
  if (timer) return stop()
  if (index===steps.length-1) show(0)
  function advance() {
    if (index===steps.length-1) return stop()
    timer=setTimeout(()=>{show(index+1);advance()},Math.min(3000,Math.max(700,steps[index+1].ms-steps[index].ms)))
    playLabel()
  }
  advance()
}
video.onplay=video.onpause=playLabel
video.onended=()=>{ if(videoMode && part<take.clips.length-1) loadVideo(part+1,0,true) }
video.onerror=()=>{ if (videoMode) {video.hidden=true;missing('当前片段无法播放，请查看步骤图')} }
video.onloadedmetadata=video.ontimeupdate=()=>{
  if (!videoMode || part<0 || video.hidden) return
  const clip=take.clips[part],ms=clip.from+Math.round(video.currentTime*1000)
  let lo=0,hi=steps.length
  while (lo<hi) {const m=(lo+hi)>>1;if (steps[m].ms<=ms+1) lo=m+1; else hi=m}
  const i=steps[lo-1]?.clip===part ? lo-1 : -1
  if (i!==index) select(i)
  showTabs(stateAtTime(take.tabStates,ms,clip))
}
document.addEventListener('keydown',e=>{
  if ($('confirmDelete').open || $('guide').open || ['VIDEO','INPUT','SELECT'].includes(e.target.tagName)) return
  if (e.key==='ArrowLeft' && index>0) seek(index-1)
  if (e.key==='ArrowRight' && index+1<steps.length) seek(index+1)
})
async function check() {
  if ((await db.meta())?.id!==take.id) throw Error('本机副本已更改，请重新打开')
}
function originalPosition() {
  return Math.max(0,take.selection ? steps[index].sourceStep-1 : index)
}
function changeView(selected,position) {
  render(selected ? selectedRecording(source.take,source.steps,saved.range) : source,position)
}
$('switchView').onclick=()=>changeView(!take.selection,originalPosition())
$('edit').onclick=()=>{
  returnToSelection=!!take.selection
  draft=saved?.range || allSteps(source.steps.length)
  undoStack.length=0
  changeView(false,originalPosition())
}
function syncTools() {
  const outside=index<draft.start || index>draft.end
  const removed=draft.omitted.includes(index)
  $('setStart').disabled=index>draft.end || index===draft.start && !removed
  $('setEnd').disabled=index<draft.start || index===draft.end && !removed
  $('omit').disabled=outside || !removed && kept.length===1
  $('omit').textContent=removed && !outside?'恢复此步':'排除此步'
  $('omit').toggleAttribute('data-restore',removed && !outside)
}
function markSteps() {
  kept=stepSelection(steps.length,draft)
  const omitted=new Set(draft.omitted)
  for (const [i,row] of rows.entries()) {
    const outside=i<draft.start || i>draft.end
    const skip=outside || omitted.has(i)
    const label=outside?'范围外':skip?'已排除':i===kept[0]?(kept.length===1?'唯一保留':'起点'):i===kept.at(-1)?'终点':''
    const detail=row.lastElementChild
    if (detail.dataset.label===label) continue
    row.toggleAttribute('data-skip',skip)
    detail.dataset.label=label
  }
  $('kept').textContent='保留 '+kept.length+' / '+steps.length+' 步'
  $('undo').disabled=!undoStack.length
  $('reset').disabled=kept.length===steps.length
  syncTools()
}
function adjust(op) {
  if (op==='undo') draft=undoStack.pop()
  else {
    const next=editRange(steps.length,draft,op,index)
    undoStack.push(draft)
    if (undoStack.length>30) undoStack.shift()
    draft=next
  }
  markSteps()
  reveal()
}
for (const [id,op] of Object.entries({setStart:'start',setEnd:'end',omit:'toggle',undo:'undo',reset:'reset'}))
  $(id).onclick=()=>adjust(op)
$('cancelEdit').onclick=()=>{
  draft=null
  changeView(returnToSelection,index)
}
$('applyEdit').onclick=async()=>{
  $('organize').inert=true
  try {
    saved=await db.saveSelection(source.take.id,draft,saved?.revision)
    draft=null
    changeView(true,index)
  } catch(e) {warn(e.message)}
  finally {$('organize').inert=false}
}
function exportLabel() {
  return take.selection?'导出精简 ZIP ↓':saved?'导出原始 ZIP ↓':'导出访谈 ZIP ↓'
}
function lockExport(locked) {
  for (const id of ['export','remove','switchView','edit']) $(id).disabled=locked
}
$('export').onclick=async()=>{
  if (draft) return
  lockExport(true)
  try {
    await check()
    const blob=await zip(files(take,steps,$('includeVideo').checked),n=>{$('export').textContent='正在打包 '+n})
    await check()
    const a=document.createElement('a')
    a.href=URL.createObjectURL(blob); a.download=folderName(take)+'.zip'
    a.click()
    setTimeout(()=>URL.revokeObjectURL(a.href),60000)
    warn(take.selection?'已请求下载精简包。需要原视频时，请切回原始记录单独导出。':'已请求下载，请确认 ZIP 保存成功后再删除本机副本。','info')
  } catch (e) {warn('导出失败，'+e.message)}
  finally {lockExport(false);$('export').textContent=exportLabel()}
}
$('remove').onclick=()=>{$('confirmDelete').returnValue='';$('confirmDelete').showModal()}
$('confirmDelete').onclose=async()=>{
  if ($('confirmDelete').returnValue!=='delete') return
  stop()
  const r=await worker('remove',{id:take.id})
  if (r.error) return warn(r.error)
  new BroadcastChannel('studio-delete').postMessage(take.id)
  location.reload()
}
const channel=new BroadcastChannel('studio-delete')
channel.onmessage=e=>{if(e.data===take?.id) location.reload()}
async function boot() {
  const status=await worker('status')
  if (status?.phase!=='saved') {
    $('remove').hidden=$('export').hidden=document.querySelector('.instructions').hidden=true
    $('summary').textContent=status.phase==='idle'?'当前没有本机副本，请在业务页开启录制。':'请在扩展中停止录制后再回放。'
    return
  }
  source={take:await db.meta(),steps:await db.steps()}
  if (source.take?.id!==status.id) throw Error('会话已更新，请刷新')
  source.take.ms=Math.max(source.take.ms,source.steps.at(-1)?.ms || 0)
  includeOriginalVideo=!!source.take.clips.length
  $('includeVideo').onchange=()=>{includeOriginalVideo=$('includeVideo').checked}
  saved=await db.selection(source.take.id)
  changeView(!!saved,0)
}
function render(data,position) {
  stop()
  task++
  videoMode=false
  if (videoURL) {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(videoURL)
    videoURL=null
  }
  part=index=-1
  shownState=null
  rows.length=0
  visits.clear()
  $('rows').replaceChildren()
  $('part').replaceChildren()
  $('follow').hidden=true
  take=data.take
  steps=data.steps
  const filtered=!!take.selection
  document.body.dataset.view=draft?'editing':filtered?'selected':'original'
  warn(take.reason || (!take.finished?'上次录制意外中断，末段视频可能不完整。':''))
  $('title').textContent=filtered?'精简回放':saved?'原始记录':'现场回放'
  $('edit').hidden=!steps.length
  $('edit').textContent=saved?'调整范围':'整理步骤'
  $('timelineHead').hidden=!!draft
  $('organize').hidden=!draft
  $('switchView').hidden=!!draft || !saved
  $('switchView').textContent=filtered?'查看原始记录':'返回精简版'
  $('selectionNote').hidden=!draft && !saved
  $('selectionNote').textContent=draft?'按保留的首末步骤计时，原始记录不变':filtered?'仅导出所选操作和截图，不含原视频':'原始记录包含所有步骤'
  $('volume').hidden=!!draft || !!saved
  $('export').textContent=exportLabel()
  $('remove').disabled=$('export').disabled=!!draft
  $('footage').hidden=filtered || !!draft
  const n=steps.filter(s=>s.image).length
  const bytes=steps.reduce((sum,s)=>sum+(s.image?.bytes || 0),0)
  const original=steps.reduce((sum,s)=>sum+(s.image?.originalBytes || 0),0)
  const unique=new Map(steps.filter(s=>s.image).map(s=>[s.image.key ?? s.index,s.image.bytes]))
  const local=Array.from(unique.values()).reduce((sum,size)=>sum+size,0)
  const size=b=>(b/1048576).toFixed(1)+' MB'
  if (original) {
    $('volume').textContent='本机截图 '+size(local)+' · 节省 '+Math.round(100*(1-local/original))+'%'
    $('volume').title='原始截图 '+size(original)+'，导出 PNG '+size(bytes)+'，本机复用 '+(n-unique.size)+' 张相同画面'
  }
  $('summary').textContent=[filtered?clock(take.ms):stamp(take.ms),steps.length+' 步',n+' 张现场图',(steps.length-n)+' 步缺图',filtered?'已排除 '+(source.steps.length-steps.length)+' 步':take.clips.length+' 段视频'].join('　·　')
  $('date').textContent=new Date(take.startedAt).toLocaleString('zh-CN')+'  /  本机访谈  /  '+privacyName(take.privacy)
  if (take.privacy==='design') $('export').title='本场画面未加遮罩，分享前请检查页面名、截图和视频'
  $('count').textContent=steps.length+' 步'
  $('footage').disabled=$('includeVideo').disabled=!take.clips.length
  $('includeVideo').checked=!filtered && includeOriginalVideo
  $('includeVideo').parentElement.hidden=!take.clips.length || !!draft
  $('pictures').disabled=!steps.length
  for (const clip of take.clips) $('part').add(new Option(pad(clip.id+1)+' · '+stamp(clip.duration)+(clip.capture==='sample'?' · 低帧':''),clip.id))
  for (const [i,s] of steps.entries()) {
    if (s.tab) {
      if (!visits.has(s.tab)) visits.set(s.tab,[])
      visits.get(s.tab).push(i)
    }
    const row=document.createElement('li'),button=document.createElement('button')
    const page=s.event.nextView || s.event.view
    const size=s.event.viewportW+' × '+s.event.viewportH+(s.image ? '' : ' · 缺图')
    button.title=(s.event.nextView ? s.event.view+' → '+page : page)+' · '+size
    for (const [tag,text] of [['span',pad(i+1)],['b',describe(s)],['span',stamp(s.ms)]]) {
      const el=document.createElement(tag)
      el.textContent=text
      if (tag==='span') el.className='mono'
      button.append(el)
    }
    const detail=document.createElement('small')
    if (s.tab && !s.transition) detail.append('页签 '+s.tab+' · ')
    if (s.event.type!=='navigate' || s.transition) {
      const label=document.createElement('span')
      label.textContent=page
      detail.append(label,' · ')
    }
    detail.append(size)
    button.append(detail)
    button.onclick=()=>seek(i)
    rows.push(button)
    row.append(button)
    $('rows').append(row)
  }
  document.querySelector('.desk').hidden=false
  index=filtered?steps.findIndex(s=>s.sourceStep>position):position
  if (index<0 || index>=steps.length) index=steps.length-1
  if (draft) markSteps()
  mode(!steps.length && !!take.clips.length)
}
boot().catch(e=>warn(e.message))
