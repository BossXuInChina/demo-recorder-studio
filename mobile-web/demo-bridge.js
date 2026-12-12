;(function () {
  if (parent===window) return
  const {control,session,demo,samples}=document.currentScript.dataset
  const send=(type,data={})=>parent.postMessage({type,sessionId:session,demoId:demo,...data},control)
  let collector
  function start() {
    collector=StudioRecorder.installRecorder({
      onEvent:(event,stable,step)=>send('studio:event',{event,stable,step}),
      onInterruption:interruption=>send('studio:interruption',{interruption}),
      onVisibility:visibility=>send('studio:visibility',{visibility})
    },{mobile:true,allowSampleInputs:samples==='true',preventInputZoom:true})
    collector.setRecording(true)
    send('studio:ready')
  }
  addEventListener('message',({origin,source,data})=>{
    if (source!==parent||origin!==control||data?.sessionId!==session||data.demoId!==demo) return
    if (data.type==='studio:flush' && collector) {
      if (data.stop) collector.setRecording(false)
      else collector.flush()
      send('studio:flushed',{request:data.request})
    }
    if (data.type==='studio:continue' && collector) {
      collector.setRecording(true)
      send('studio:continued',{request:data.request})
    }
  })
  const apple=/iP(?:hone|ad|od)/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1)
  if (apple) {
    function focus(event) {
      const field=event.target
      send('studio:focus-guard',{locked:!!field?.matches?.('input,textarea,select') && parseFloat(getComputedStyle(field).fontSize)<16})
    }
    addEventListener('touchstart',focus,{capture:true,passive:true})
    addEventListener('focusin',focus,true)
    for (const name of ['focusout','pagehide']) addEventListener(name,()=>send('studio:focus-guard',{locked:false}),true)
  }
  // Block a horizontal screen-edge swipe only after its direction is known.
  let edge=null
  addEventListener('touchstart',e=>{
    const t=e.touches[0]
    edge=e.touches.length===1 && (t.clientX<24 || t.clientX>innerWidth-24)?[t.clientX,t.clientY]:null
  },{passive:true,capture:true})
  addEventListener('touchmove',e=>{
    if (!edge||!e.cancelable||e.touches.length!==1) return
    const t=e.touches[0], dx=Math.abs(t.clientX-edge[0])
    if (dx>5 && dx>Math.abs(t.clientY-edge[1])*1.5) e.preventDefault()
  },{passive:false,capture:true})
  document.addEventListener('DOMContentLoaded',()=>{
    document.documentElement.style.overscrollBehavior='none'; start()
  },{once:true})
})()
