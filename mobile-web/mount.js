;(async function () {
  const {entry,reset}=document.currentScript.dataset
  try {
    if (reset==='true') {
      localStorage.clear()
      sessionStorage.clear()
      if (indexedDB.databases) {
        for (const db of await indexedDB.databases()) if (db.name) await new Promise((resolve,reject)=>{
          const job=indexedDB.deleteDatabase(db.name)
          job.onsuccess=resolve; job.onerror=()=>reject(job.error)
          job.onblocked=()=>reject(Error('请关闭其他原型页后再试。'))
        })
      }
      if (globalThis.caches) for (const key of await caches.keys()) await caches.delete(key)
    }
    location.replace(entry)
  } catch(error) { document.body.textContent='原型存储准备失败。'+error.message }
})()
