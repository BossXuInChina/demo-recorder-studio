// Positions refer to the sorted original records. A step's IndexedDB key can
// differ from its position after an interrupted recording and must not change.
export function allSteps(length) {
  return {start:0,end:length-1,omitted:[]}
}
export function stepSelection(length,range) {
  const {start,end,omitted}=range
  if (!Number.isInteger(start) || !Number.isInteger(end) || start<0 || end>=length ||
      end<start || !Array.isArray(omitted) || omitted.some(i=>!Number.isInteger(i) || i<0 || i>=length))
    throw Error('步骤范围无效，请重新整理')
  const skip=new Set(omitted),kept=[]
  for (let i=start;i<=end;i++) if (!skip.has(i)) kept.push(i)
  if (!kept.length) throw Error('请至少保留一个步骤')
  return kept
}

// Change the inclusive boundaries independently of individual exclusions.
// Moving a boundary back restores the intervening steps except explicit skips.
export function editRange(length,range,op,i) {
  if (op==='reset') return allSteps(length)
  if (!Number.isInteger(i) || i<0 || i>=length) throw Error('请先选择一个步骤')
  const skip=new Set(range.omitted)
  let {start,end}=range
  if (op==='toggle') {
    if (i<start || i>end) throw Error('请先调整起点或终点')
    if (skip.has(i)) skip.delete(i)
    else skip.add(i)
  } else if (op==='start' || op==='end') {
    if (op==='start') start=i
    else end=i
    if (start>end) throw Error('起点不能晚于终点')
    skip.delete(i)
  } else throw Error('未知的整理操作')
  const next={start,end,omitted:[...skip]}
  stepSelection(length,next)
  return next
}

// This is a second view over immutable steps. The first kept event is time 0.
// Keep actual intervals between events, including across an omitted step.
export function selectedRecording(source,original,range) {
  const kept=stepSelection(original.length,range)
  const from=original[kept[0]].ms,to=original[kept.at(-1)].ms
  const tabStates=[],tabMap=new Map(),gaps=[],sizes=[]
  const steps=kept.map(i=>{
    const s=original[i],ms=s.ms-from
    let tabState,gap
    const state=source.tabStates?.[s.tabState]
    if (state) {
      if (!tabMap.has(s.tabState)) {
        tabMap.set(s.tabState,tabStates.length)
        tabStates.push({...state,ms:Math.min(ms,Math.max(0,state.ms-from))})
      }
      tabState=tabMap.get(s.tabState)
    }
    const pause=source.gaps?.[s.gap]
    if (pause) {
      const left=Math.max(from,pause.from),right=Math.min(to,pause.from+pause.duration)
      if (right>left) {
        gap=gaps.length
        gaps.push({...pause,from:left-from,duration:right-left})
      }
    }
    return {...s,sourceStep:i+1,ms,clip:null,tabState,gap}
  })
  for (const size of source.sizes || []) {
    if (size.at>to) break
    if (size.at<=from) sizes.length=0
    sizes.push({...size,at:Math.max(0,size.at-from)})
  }
  const take={...source,startedAt:source.startedAt+from,endedAt:source.startedAt+to,
    ms:to-from,count:steps.length,withVideo:false,clips:[],gaps,sizes,
    tabStates:tabStates.length ? tabStates : undefined,
    selection:{originalCount:original.length,fromMs:from,toMs:to}}
  return {take,steps}
}
