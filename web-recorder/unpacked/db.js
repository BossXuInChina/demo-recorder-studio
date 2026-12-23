// One recoverable local interview. No persistent permissions, URLs or tab IDs.
let connection
function open() {
  return connection ??= new Promise((resolve,reject) => {
    const req = indexedDB.open('studio-web-1',1)
    req.onupgradeneeded = () => {
      for (const name of ['data','shots','chunks','steps']) req.result.createObjectStore(name)
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => resolve(req.result)
  })
}
async function run(stores,mode,fn) {
  const db = await open()
  return new Promise((resolve,reject) => {
    const tx = db.transaction(stores,mode)
    const req = fn(name=>tx.objectStore(name))
    tx.oncomplete = () => resolve(req?.result)
    tx.onabort = () => reject(tx.error || new Error('本地保存中断'))
  })
}
export const meta = () => run('data','readonly',s=>s('data').get('take'))
export const save = data => run('data','readwrite',s=>s('data').put(data,'take'))
export const steps = () => run('steps','readonly',s=>s('steps').getAll())
// Store only the user's selection alongside the take. Never rewrite source
// events, shared PNG blobs or video. Reject stale edits from other windows.
export const selection = id => run('data','readonly',s=>s('data').get(['selection',id]))
export async function saveSelection(id,range,previous) {
  const next={revision:crypto.randomUUID(),range}
  let saved=false
  await run('data','readwrite',s=>{
    const store=s('data')
    const take=store.get('take'),prior=store.get(['selection',id])
    prior.onsuccess=()=>{
      if (take.result?.id!==id || prior.result?.revision!==previous) return
      store.put(next,['selection',id])
      saved=true
    }
  })
  if (!saved) throw Error('本机访谈或整理范围已更改，请刷新后重试')
  return next
}
// Version 0.1 indexed screenshots by step. New takes share identical PNGs.
export const shot = step => run('shots','readonly',s=>s('shots').get(step.image?.key ?? step.index))
export const putStep = step => run('steps','readwrite',s=>s('steps').put(step,step.index))
export const putShot = (step,blob) => run(['shots','steps'],'readwrite',s=>{
  const shots=s('shots'),key=step.image.key
  shots.getKey(key).onsuccess=e=>{if (e.target.result===undefined) shots.put(blob,key)}
  s('steps').put(step,step.index)
})
export const chunk = (id,i,data) => run('chunks','readwrite',s=>s('chunks').put(data,[id,i]))
export async function clip(id) {
  const parts = await run('chunks','readonly',s=>s('chunks').getAll(IDBKeyRange.bound([id,0],[id,Infinity])))
  return new Blob(parts,{type:'video/webm'})
}
export const clear = () => run(['steps','data','shots','chunks'],'readwrite',s=>{
  for (const name of ['steps','data','shots','chunks']) s(name).clear()
})
