import {screenName,clipName} from './common.js'
import * as db from './db.js'
import {updateCRC} from './png.js'

// Uncompressed ZIP32. PNG and WebM are already compressed. Stream the CRCs
// rather than copying the whole recording into a single JS buffer.
async function crc(blob) {
  let value=-1
  const reader=blob.stream().getReader()
  for (;;) {
    const chunk=await reader.read()
    if (chunk.done) break
    value=updateCRC(chunk.value,value)
  }
  return (value^-1)>>>0
}
const u16=(...values)=>new Uint8Array(values.flatMap(x=>[x,x>>>8]))
const u32=(...values)=>new Uint8Array(values.flatMap(x=>[x,x>>>8,x>>>16,x>>>24]))
export async function zip(entries,progress) {
  const body=[],central=[]
  let offset=0, count=0
  const date=new Date(), time=date.getHours()*2048+date.getMinutes()*32+(date.getSeconds()>>1)
  const day=(date.getFullYear()-1980)*512+(date.getMonth()+1)*32+date.getDate()
  for await (const [path,blob] of entries) {
    const name=new TextEncoder().encode(path)
    if (blob.size+offset>0xf0000000 || count>=65534) throw Error('文件超出单包上限，请取消附带视频再试')
    const fields=[u16(20,2048,0,time,day),u32(await crc(blob),blob.size,blob.size),u16(name.length,0)]
    central.push(u32(0x02014b50),u16(20),...fields,u16(0,0,0),u32(0,offset),name)
    body.push(u32(0x04034b50),...fields,name,blob)
    offset+=30+name.length+blob.size
    count++
    progress?.(count)
  }
  const length=central.reduce((n,bytes)=>n+bytes.length,0)
  return new Blob([...body,...central,u32(0x06054b50),u16(0,0,count,count),u32(length,offset),u16(0)],{type:'application/zip'})
}
export function folderName(take) {
  const d=new Date(take.startedAt)
  return 'Web-'+new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,19).replace(/[T:]/g,'-')+(take.selection?'-steps':'')
}
const json = value=>new Blob([JSON.stringify(value,null,2)],{type:'application/json'})
export async function* files(take,steps,includeVideo=true) {
  const title=folderName(take)
  const report={schemaVersion:4,demoId:'网页现场',sessionTitle:take.selection ? title+' · 精简' : title,
    startedAt:new Date(take.startedAt).toISOString(),endedAt:new Date(take.startedAt+take.ms).toISOString(),
    events:steps.map(s=>s.event)}
  yield [title+'/session.json',json(report)]
  const frames=[]
  for (const [i,step] of steps.entries()) {
    const shot=step.image && await db.shot(step)
    const name=shot ? 'screenshots/'+screenName(i,step.event) : null
    if (shot) yield [title+'/'+name,shot]
    const {key,...info}=step.image || {}
    frames.push({step:i+1,sourceStep:step.sourceStep,timeMs:step.ms,observedAt:step.wall,clip:step.clip,tab:step.tab,tabState:step.tabState,transition:step.transition,gap:step.gap,devicePixelRatio:step.dpr,visualScale:step.scale,
      file:name,source:shot ? 'live' : 'missing',...info})
  }
  const clips=[]
  if (includeVideo && !take.selection) for (const entry of take.clips) {
    const blob=await db.clip(entry.id)
    const name=blob.size ? clipName(entry.id) : null
    if (name) yield [title+'/'+name,blob]
    clips.push({...entry,file:name})
  }
  yield [title+'/capture.json',json({version:1,finished:!!take.finished,source:'chrome-tab',audio:false,
    timebase:'active-ms',durationMs:take.ms,selection:take.selection,scope:take.scope,privacy:take.privacy,tabStates:take.tabStates,clips,frames,viewports:take.sizes,gaps:take.gaps})]
}
