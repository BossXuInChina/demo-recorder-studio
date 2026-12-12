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
      const result=work(tx)
      tx.oncomplete=()=>resolve(result?.result)
      tx.onabort=()=>reject(tx.error||Error('本机存储未完成。'))
      tx.onerror=()=>reject(tx.error)
    })
  }
  const range=(id,after=0)=>IDBKeyRange.bound([id,after],[id,30000],true,false)
  return {
    list:()=>run(['sessions'],'readonly',tx=>tx.objectStore('sessions').getAll()),
    save:meta=>run(['sessions'],'readwrite',tx=>tx.objectStore('sessions').put(meta)),
    rows:(id,after=0,limit)=>after>=30000?Promise.resolve([]):run(['steps'],'readonly',tx=>tx.objectStore('steps').getAll(range(id,after),limit)),
    append:(meta,row)=>run(['steps','sessions'],'readwrite',tx=>{
      tx.objectStore('steps').add({sessionId:meta.sessionId,...row}); tx.objectStore('sessions').put(meta)
    }),
    remove:id=>run(['steps','sessions'],'readwrite',tx=>{
      tx.objectStore('steps').delete(range(id)); tx.objectStore('sessions').delete(id)
    })
  }
})()
