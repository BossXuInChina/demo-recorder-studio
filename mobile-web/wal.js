const MobileWAL=(()=>{
  const opening=new Promise((resolve,reject)=>{
    const req=indexedDB.open('studio-mobile-recordings',1)
    req.onupgradeneeded=()=>{
      req.result.createObjectStore('sessions',{keyPath:'sessionId'})
      req.result.createObjectStore('steps',{keyPath:['sessionId','seq']})
    }
    req.onsuccess=()=>resolve(req.result); req.onerror=()=>reject(req.error)
  })
  async function run(stores,mode,work) {
    const db=await opening
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(stores,mode)
      let failure
      const result=work(tx,error=>{failure=error;tx.abort()})
      tx.oncomplete=()=>resolve(result?.result)
      tx.onabort=()=>reject(failure||tx.error||Error('本机存储未完成。'))
    })
  }
  const range=(id,after=0)=>IDBKeyRange.bound([id,after],[id,30000],true,false)
  function sameData(a,b) {
    if (a===b) return true
    if (!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b)) return false
    const keys=Object.keys(a)
    return keys.length===Object.keys(b).length && keys.every(key=>Object.hasOwn(b,key)&&sameData(a[key],b[key]))
  }
  return {
    list:()=>run(['sessions'],'readonly',tx=>tx.objectStore('sessions').getAll()),
    save:meta=>run(['sessions'],'readwrite',tx=>tx.objectStore('sessions').put(meta)),
    rows:(id,after=0,limit)=>after>=30000?Promise.resolve([]):run(['steps'],'readonly',tx=>tx.objectStore('steps').getAll(range(id,after),limit)),
    append:(meta,row)=>run(['steps','sessions'],'readwrite',(tx,abort)=>{
      const steps=tx.objectStore('steps'), next={...row,sessionId:meta.sessionId}
      const prior=steps.get([meta.sessionId,row.seq])
      prior.onsuccess=()=>{
        // A lost completion may replay a committed transaction. Never rewind
        // session metadata, or silently replace a different step at this key.
        if (prior.result) {
          if (!sameData(prior.result,next)) abort(Error('第 '+row.seq+' 步与本机记录冲突，已保留原记录。'))
          return
        }
        steps.add(next)
        tx.objectStore('sessions').put(meta)
      }
    }),
    remove:id=>run(['steps','sessions'],'readwrite',tx=>{
      tx.objectStore('steps').delete(range(id)); tx.objectStore('sessions').delete(id)
    })
  }
})()
