'use strict'

const fs = require('node:fs')
const path = require('node:path')
const {randomUUID} = require('node:crypto')
const {safePath,limits} = require('../shared/demo-discovery.js')
const fsp = require('node:fs/promises')
const os = require('node:os')
const {DatabaseSync} = require('node:sqlite')
const {createSnapshots} = require('./snapshots.cjs')
const {rawDemoPath,zipName,createRawBlobs} = require('./raw-blobs.cjs')
const {archiveName,archiveFolderName} = require('./archive-names.cjs')

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const hashId = /^[a-f0-9]{64}$/
const quick = 'quick'
const refKey = demo => demo.versionId + '/' + demo.entryId
function persistentRoomId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('作战室编号无效。')
  return id
}
function demoIdSet(ids, allowEmpty = false) {
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || ids.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('请选择有效的 Demo。')
  }
  return new Set(ids)
}
function reorderDemoRefs(demos, orderedIds) {
  const ids = demoIdSet(orderedIds, true)
  const byId = new Map(demos.map(demo => [demo.id,demo]))
  if ([...ids].some(id => !byId.has(id))) throw new Error('此作战室没有这个 Demo。')
  return [...[...ids].map(id => byId.get(id)),...demos.filter(demo => !ids.has(demo.id))]
}
function label(value, fallback) {
  if (value == null || value === '') value = fallback
  if (typeof value !== 'string' || !value.trim() || value.length > 250 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('请输入 1 至 250 字的名称。')
  return value.trim()
}
function validSession(id) {
  if (typeof id !== 'string' || !(uuid.test(id) || hashId.test(id))) throw new Error('会话编号无效。')
  return id
}
function demoReference(item) {
  if (!item || !uuid.test(item.id) || !hashId.test(item.versionId) || typeof item.entryId !== 'string' || !item.entryId || item.entryId.length > 4096) throw new Error('Demo 关联无效。')
  return {id:item.id,alias:label(item.alias),versionId:item.versionId,entryId:item.entryId,...(typeof item.surface === 'string' && item.surface.length <= 100 ? {surface:item.surface} : {})}
}
function refs(items) {
  if (!Array.isArray(items) || items.length > 2000) throw new Error('Demo 数量无效。')
  return [...new Map(items.map(demoReference).map(d => [d.id,d])).values()]
}

function createWorkspaces(root) {
  fs.mkdirSync(root,{recursive:true,mode:0o700})
  const workspacePath = fs.realpathSync(root).normalize('NFC')
  const db = new DatabaseSync(path.join(root,'studio.sqlite'))
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY,name TEXT NOT NULL,prefix TEXT NOT NULL,next INTEGER NOT NULL,demos TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY,room TEXT,demos TEXT NOT NULL,provenance TEXT);
    CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY,dir TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mobile_sources (hash TEXT, filename TEXT, version TEXT NOT NULL, PRIMARY KEY(hash,filename));
    CREATE TABLE IF NOT EXISTS raw_blobs (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, rel_path TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rebuild_jobs (id TEXT PRIMARY KEY,status TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mobile_receipts (id TEXT PRIMARY KEY);`)
  db.prepare('INSERT OR IGNORE INTO rooms VALUES(?,?,?,?,?)').run(quick,'访谈','访谈',1,'[]')
  const snapshots = createSnapshots(path.join(root,'versions'))
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); db.exec('COMMIT'); return result }
    catch (error) { db.exec('ROLLBACK'); throw error }
  }
  const rawBlobs = createRawBlobs(root,db,transaction)
  const rawBlobSize = hash => rawBlobs.getRawBlob(hash)?.size
  const hasRawBlob = hash => !!rawBlobs.getRawBlob(hash)
  const storeRawBlobFromFile = (file,hash) => rawBlobs.storeRawBlobFromFile(file,hash)
  function get(id) {
    if (id != null && !uuid.test(id)) throw new Error('作战室编号无效。')
    const row = db.prepare('SELECT * FROM rooms WHERE id=?').get(id || quick)
    if (!row) throw new Error('作战室不存在。')
    return row
  }
  function availability(demos) {
    const present = db.prepare('SELECT id FROM versions WHERE id=?')
    const available = new Map()
    return demos.map(d => {
      if (!available.has(d.versionId)) {
        let local = false
        if (present.get(d.versionId)) {
          try { local = !!snapshots.snapshotFolder(d.versionId) } catch {}
        }
        available.set(d.versionId,local)
      }
      return {...d,available:available.get(d.versionId)}
    })
  }
  function room(row) {
    return {id:row.id,name:row.name,prefix:row.prefix,nextNumber:row.next,demos:availability(JSON.parse(row.demos))}
  }
  function listRooms() {
    return db.prepare('SELECT * FROM rooms WHERE id<>? ORDER BY rowid').all(quick).map(room)
  }
  function getDefaultRoom() {
    const id = db.prepare("SELECT rooms.id FROM settings JOIN rooms ON rooms.id=settings.value WHERE settings.key='default_room'").get()?.id
    return typeof id === 'string' && uuid.test(id) ? id : null
  }
  function setDefaultRoom(id) {
    transaction(() => {
      if (id === null) {
        db.prepare("DELETE FROM settings WHERE key='default_room'").run()
      } else {
        get(persistentRoomId(id))
        db.prepare("INSERT INTO settings VALUES('default_room',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(id)
      }
    })
  }
  function createRoom(name,initial = []) {
    const title = label(name)
    const id = randomUUID()
    db.prepare('INSERT INTO rooms VALUES(?,?,?,?,?)').run(id,title,title,1,JSON.stringify(refs(initial)))
    return room(get(id))
  }
  function renameRoom(id,name) {
    if (!id) throw new Error('请选择作战室。')
    const title = label(name)
    return transaction(() => {
      const row = get(id)
      db.prepare('UPDATE rooms SET name=?,prefix=? WHERE id=?').run(title,row.name === row.prefix ? title : row.prefix,id)
      return room(get(id))
    })
  }
  function deleteRoom(id) {
    deleteRooms([id])
  }
  function deleteRooms(ids) {
    if (!Array.isArray(ids) || !ids.length) throw new Error('请先选择作战室。')
    const selection = new Set(ids.map(persistentRoomId))
    transaction(() => {
      for (const id of selection) get(id)
      const unbind = db.prepare('UPDATE sessions SET room=NULL WHERE room=?')
      const remove = db.prepare('DELETE FROM rooms WHERE id=?')
      const clearDefault = db.prepare("DELETE FROM settings WHERE key='default_room' AND value=?")
      for (const id of selection) {
        unbind.run(id)
        remove.run(id)
        clearDefault.run(id)
      }
    })
  }
  function rememberVersion(versionId) {
    db.prepare('INSERT OR IGNORE INTO versions VALUES(?)').run(versionId)
    db.prepare(`UPDATE rebuild_jobs SET status='pending' WHERE status='waiting' AND id IN
      (SELECT s.id FROM sessions s,json_each(s.demos) d WHERE json_extract(d.value,'$.versionId')=?)`).run(versionId)
  }
  async function importDemos(paths,roomId = null) {
    if (!Array.isArray(paths) || !paths.length || paths.length > 100) throw new Error('每次可选择 1 至 100 个原型。')
    const items = []
    for (const source of [...new Set(paths)]) {
      const {versionId,entries} = await snapshots.importPath(source)
      const folder = path.dirname(path.resolve(source))
      const directory = fs.statSync(source).isDirectory() ? path.basename(source) : path.basename(folder)
      rememberVersion(versionId)
      for (const entry of entries) {
        const fallback = path.basename(entry.path).toLowerCase().match(/^index\.html?$/) ? directory : path.basename(entry.path,path.extname(entry.path))
        const alias = (entry.title && !/^index\.html?$/i.test(entry.title) ? entry.title : fallback).slice(0,250).trim() || '本地 Demo'
        items.push({folder,alias,entryId:entry.id,versionId,...(entry.surface ? {surface:entry.surface} : {})})
      }
    }
    return transaction(() => {
      const demos = roomId ? JSON.parse(get(roomId).demos) : []
      const existing = new Map()
      // Keep the first existing entry and its alias. Historical room IDs still
      // belong to their original sessions.
      if (roomId) for (const demo of demos) if (!existing.has(refKey(demo))) existing.set(refKey(demo),demo)
      const result = new Map()
      for (const {folder,...item} of items) {
        let entry = existing.get(refKey(item))
        if (!entry) {
          entry = {id:randomUUID(),...item}
          if (roomId) { demos.push(entry); existing.set(refKey(entry),entry) }
        }
        db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?)').run(entry.id,folder)
        result.set(entry.id,{...entry,available:true})
      }
      if (roomId) db.prepare('UPDATE rooms SET demos=? WHERE id=?').run(JSON.stringify(refs(demos)),roomId)
      return [...result.values()]
    })
  }
  async function addDemos(id,paths) {
    if (!id) throw new Error('请选择作战室。')
    get(id)
    return importDemos(paths,id)
  }
  function saveRoomDemos(id,demos) {
    db.prepare('UPDATE rooms SET demos=? WHERE id=?').run(JSON.stringify(refs(demos)),id)
  }
  function updateRoomDemos(id,change) {
    return transaction(() => {
      const demos = JSON.parse(get(persistentRoomId(id)).demos)
      saveRoomDemos(id,change(demos))
      return room(get(id))
    })
  }
  function renameDemo(id,demoId,alias) {
    const name = label(alias)
    return updateRoomDemos(id,demos => {
      const found = demos.find(d => d.id === demoId)
      if (!found) throw new Error('此作战室没有这个 Demo。')
      found.alias = name
      return demos
    })
  }
  function removeDemo(id,demoId) {
    return removeRoomDemos(id,[demoId],true)
  }
  function removeDemos(id,demoIds) {
    return removeRoomDemos(id,demoIds,false)
  }
  function removeRoomDemos(id,demoIds,requireMatch) {
    const ids = demoIdSet(demoIds)
    return updateRoomDemos(id,demos => {
      const next = demos.filter(d => !ids.has(d.id))
      if (requireMatch && next.length === demos.length) throw new Error('此作战室没有这个 Demo。')
      return next
    })
  }
  function reorderDemos(id,orderedIds) {
    return updateRoomDemos(id,demos => reorderDemoRefs(demos,orderedIds))
  }
  function addDemoRefs(target,incoming) {
    const keys = new Set(target.map(refKey))
    const copySource = db.prepare('INSERT INTO sources(id,dir) SELECT ?,dir FROM sources WHERE id=?')
    const next = [...target]
    for (const demo of incoming) {
      const key = refKey(demo)
      if (keys.has(key)) continue
      keys.add(key)
      const copy = {...demoReference(demo),id:randomUUID()}
      copySource.run(copy.id,demo.id)
      next.push(copy)
    }
    return next
  }
  function transferDemos(source,target,demoIds,mode,quickDemos = []) {
    if (source === target) throw new Error('请选择另一个作战室。')
    if (mode !== 'copy' && mode !== 'move') throw new Error('请选择复制或移动 Demo。')
    const ids = demoIdSet(demoIds)
    return transaction(() => {
      const demos = id => id === null ? quickDemos : JSON.parse(get(persistentRoomId(id)).demos)
      const original = demos(source)
      const selected = original.filter(demo => ids.has(demo.id))
      if (new Set(selected.map(demo => demo.id)).size !== ids.size) throw new Error('此作战室没有这个 Demo。')
      const destination = addDemoRefs(demos(target),selected)
      if (target !== null) saveRoomDemos(target,destination)
      if (mode === 'move') {
        const remaining = original.filter(demo => !ids.has(demo.id))
        if (source === null) return remaining
        saveRoomDemos(source,remaining)
      }
      // The host replaces its in-memory list only after the database commit.
      return target === null ? availability(destination) : null
    })
  }
  function removeSessions(ids) {
    return transaction(() => {
      const query = db.prepare('DELETE FROM sessions WHERE id=?')
      for (const id of new Set(ids.map(validSession))) {
        query.run(id)
        db.prepare('DELETE FROM rebuild_jobs WHERE id=?').run(id)
        db.prepare('DELETE FROM mobile_receipts WHERE id=?').run(id)
      }
    })
  }
  function getNaming(roomId) {
    const row = get(roomId)
    return {prefix:row.prefix,nextNumber:row.next}
  }
  function namingPrefix(roomId, prefix, activeAlias) {
    return roomId == null && prefix === '访谈' ? archiveName(activeAlias,prefix) : prefix
  }
  const numbered = (prefix,next) => prefix + '-' + String(next).padStart(3,'0')
  function suggestedTitle(roomId,activeAlias) {
    const {prefix,nextNumber} = getNaming(roomId)
    return numbered(namingPrefix(roomId,prefix,activeAlias),nextNumber)
  }
  // Serialize starts within the recorder while the draft directory is created.
  // SQLite compare-and-set also protects independent recorder instances.
  let starting = Promise.resolve()
  function beginSession(roomId,inputName,create,activeAlias) {
    const result = starting.then(async () => {
      const row = get(roomId)
      const input = inputName?.trim() || ''
      const defaultPrefix = namingPrefix(roomId,row.prefix,activeAlias)
      const stripped = input.replace(/-\d{3,}$/,'').trim()
      // Recording with the suggested name leaves the saved prefix in place.
      const useDefault = !input || input === numbered(defaultPrefix,row.next) ||
        (defaultPrefix !== row.prefix && stripped === defaultPrefix)
      const prefix = useDefault ? row.prefix : label(stripped || input)
      const title = numbered(useDefault ? defaultPrefix : prefix,row.next)
      const id = validSession(await create(title))
      const changed = db.prepare('UPDATE rooms SET prefix=?,next=next+1 WHERE id=? AND next=?').run(prefix,row.id,row.next)
      if (!changed.changes) throw new Error('作战室编号已变更，请重新开始访谈。')
      return {id,title}
    })
    starting = result.catch(() => {})
    return result
  }
  function sessionInfo(id) {
    const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(validSession(id))
    return row ? {roomId:row.room,demos:availability(JSON.parse(row.demos)),provenance:row.provenance} : {roomId:null,demos:[],provenance:null}
  }
  async function sessionExportSummary(ids, {sessionsRoot = path.join(root,'..','访谈会话')} = {}) {
    const selection = [...new Set(ids)]
    const versions = new Map()
    const copies = new Map(), rooms = new Set()
    let unlinkedCount = 0, prototypeBytes = 0, perSessionPrototypeBytes = 0, versionCount = 0, missingVersionCount = 0
    for (const id of selection) {
      const {demos,roomId} = sessionInfo(id)
      rooms.add(roomId)
      if (!demos.length) unlinkedCount++
      for (const demo of demos) versions.set(demo.versionId,demo.available)
      for (const version of new Set(demos.map(d => d.versionId))) copies.set(version,(copies.get(version) || 0) + 1)
    }
    for (const [id,available] of versions) {
      let bytes = null
      if (available) bytes = await snapshots.snapshotSize(id).catch(() => null)
      if (bytes === null) missingVersionCount++
      else { versionCount++; prototypeBytes += bytes; perSessionPrototypeBytes += bytes*copies.get(id) }
    }
    let title
    if (selection.length === 1) {
      const file = path.join(sessionsRoot,selection[0],'summary.json')
      try {
        const handle = await fsp.open(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
        try {
          const info = await handle.stat()
          if (info.isFile() && info.size <= 16*1024) title = JSON.parse(await handle.readFile()).title
        } finally { await handle.close() }
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    const roomId = rooms.size === 1 ? rooms.values().next().value : null
    const roomName = roomId && db.prepare('SELECT name FROM rooms WHERE id=?').get(roomId)?.name
    const suggestedFolderName = archiveFolderName(selection.length,title,roomName)
    return {sessionCount:selection.length,versionCount,prototypeBytes,perSessionPrototypeBytes,unlinkedCount,missingVersionCount,suggestedFolderName}
  }
  function bindSession(id,roomId,demos,provenance = 'recorded') {
    validSession(id)
    if (roomId) get(roomId)
    if (!['recorded','associated',null].includes(provenance)) throw new Error('此原型关联来源无效。')
    const items = refs(demos)
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET room=excluded.room,demos=excluded.demos,provenance=excluded.provenance')
      .run(id,roomId || null,JSON.stringify(items),items.length ? provenance : null)
    return sessionInfo(id)
  }
  function restore(id,roomId,demos,provenance) {
    const prior = db.prepare('SELECT room,demos FROM sessions WHERE id=?').get(validSession(id))
    if (!prior) return bindSession(id,roomId,demos,provenance)
    // Preserve local regrouping, including an explicit move to unassigned.
    if (!JSON.parse(prior.demos).length && demos.length) bindSession(id,prior.room,demos,provenance)
  }
  function restoreBinding(id,roomId,demos,provenance) {
    return transaction(() => restore(id,roomId,demos,provenance))
  }
  function moveSessions(ids,roomId) {
    return transaction(() => {
      if (roomId) get(roomId)
      const query = db.prepare("INSERT INTO sessions VALUES(?,?,'[]',NULL) ON CONFLICT(id) DO UPDATE SET room=excluded.room")
      for (const id of new Set(ids.map(validSession))) query.run(id,roomId || null)
    })
  }
  function suggestedDirectory(ids) {
    const find = db.prepare('SELECT dir FROM sources WHERE id=?')
    const dirs = new Set()
    for (const id of ids) {
      const {demos} = sessionInfo(id)
      if (!demos.length) return null
      for (const demo of demos) {
        const dir = find.get(demo.id)?.dir
        if (!dir || !fs.statSync(dir,{throwIfNoEntry:false})?.isDirectory()) return null
        dirs.add(dir)
      }
    }
    return dirs.size === 1 ? [...dirs][0] : null
  }
  function containsWorkspacePath(target) {
    const normalized = target.normalize('NFC')
    return normalized === workspacePath || normalized.startsWith(workspacePath + path.sep)
  }
  function importRoom(data, demos) {
    if (!uuid.test(data.id) || !Number.isSafeInteger(data.nextNumber) || data.nextNumber < 1 || data.nextNumber > 1e9) throw new Error('归档的作战室信息无效。')
    const name = label(data.name), prefix = label(data.prefix)
    transaction(() => {
      const existing = db.prepare('SELECT * FROM rooms WHERE id=?').get(data.id)
      const combined = refs([...(demos || []),...(existing ? JSON.parse(existing.demos) : [])])
      db.prepare('INSERT INTO rooms VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET next=max(rooms.next,excluded.next),demos=excluded.demos')
        .run(data.id,name,prefix,data.nextNumber,JSON.stringify(combined))
    })
  }
  async function restoreVersion(id,root,sourceFile,source) {
    await snapshots.restore(id,root,sourceFile,source)
    rememberVersion(id)
  }
  function queueRebuild(id,force = false) {
    validSession(id)
    db.prepare("INSERT INTO rebuild_jobs VALUES(?,'pending') ON CONFLICT(id) DO UPDATE SET status='pending' WHERE ? OR rebuild_jobs.status IN ('waiting','failed')").run(id,Number(force))
  }
  function pendingRebuild() {
    return db.prepare("SELECT id FROM rebuild_jobs WHERE status='pending' ORDER BY rowid LIMIT 1").get()?.id
  }
  function finishRebuild(id,status) {
    if (!['done','failed','waiting'].includes(status)) throw new Error('无效的补图状态。')
    db.prepare('UPDATE rebuild_jobs SET status=? WHERE id=?').run(status,validSession(id))
  }
  // Bind and enqueue in the same commit. The import receipt in the atomically
  // published session directory lets startup finish this commit after a crash.
  function acceptMobile(id,binding,retry = false) {
    transaction(() => {
      const inserted = db.prepare('INSERT OR IGNORE INTO mobile_receipts VALUES(?)').run(validSession(id))
      if (!inserted.changes && !retry) return
      const {roomId,demos,provenance} = binding
      restore(id,roomId,demos,provenance)
      queueRebuild(id)
    })
  }
  async function loadRawBlob(start,key,hash,limit,sourceFile,{verified,charge} = {}) {
    const file = path.join(start,key)
    const info = await fsp.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    const cached = rawBlobs.getRawBlob(hash)
    if (cached && cached.size > limit) throw new Error('离线原型原包类型或大小超限。')
    if (info) {
      const root = await fsp.realpath(start)
      if (!info.isFile() || (await fsp.realpath(file)).normalize('NFC') !== path.join(root,key).normalize('NFC')) {
        throw new Error('离线原型原包路径无效。')
      }
      return rawBlobs.storeRawBlobFromFile(file,hash,{limit,verified:verified?.get(key),charge,identity:info})
    }
    if (cached) return cached

    // Alternate portable readers can supply a virtual member with no disk path.
    if (!sourceFile) throw new Error('录制包缺少离线原型原包：' + key)
    const bytes = await sourceFile(file,limit)
    if (bytes.length > limit) throw new Error('离线原型原包类型或大小超限。')
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(),'dr-raw-source-'))
    try {
      const temp = path.join(dir,'source')
      await fsp.writeFile(temp,bytes,{flag:'wx',mode:0o600})
      return await rawBlobs.storeRawBlobFromFile(temp,hash,{limit})
    } finally { await fsp.rm(dir,{recursive:true,force:true}) }
  }
  const rawVersion = (hash,name) => db.prepare('SELECT version FROM mobile_sources WHERE hash=? AND filename=?').get(hash,name)?.version
  async function resolveRawDemo(raw,start,sourceFile,rawSources) {
    const {id,originalFileName:name,selectedEntryId,entryPath,rawFileSha256:hash} = raw || {}
    const key = rawDemoPath(raw || {})
    if (!uuid.test(id) || !key || typeof selectedEntryId !== 'string' ||
        !selectedEntryId || selectedEntryId.length > 4096 || safePath(entryPath) !== entryPath) throw new Error('离线原型的文件名或入口无效。')
    let version = rawVersion(hash,name)
    if (!version) {
      const pending = rawSources?.pending
      let blob = pending?.get(key)
      if (!blob) {
        const limit = zipName.test(name) ? limits.zip : limits.file
        if (start == null) {
          blob = rawBlobs.getRawBlob(hash)
          if (!blob || blob.size > limit) throw Error('尚未上传匹配的原包。')
        } else blob = loadRawBlob(start,key,hash,limit,sourceFile,rawSources)
        pending?.set(key,blob)
      }
      const {file:source} = await blob
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(),'dr-raw-'))
      try {
        const file = path.join(dir,name)
        await fsp.copyFile(source,file,fs.constants.COPYFILE_EXCL)
        const snapshot = await snapshots.importPath(file)
        version = snapshot.versionId
        rememberVersion(version)
        db.prepare('INSERT OR IGNORE INTO mobile_sources VALUES(?,?,?)').run(hash,name,version)
      } finally { await fsp.rm(dir,{recursive:true,force:true}) }
    }
    const pack = await snapshots.openPack(version)
    try {
      const entry = pack.entries.find(e => e.id === selectedEntryId && e.path === entryPath)
      if (!entry) throw new Error('离线原型与录制时选择的入口不一致。')
      return demoReference({id,alias:entry.title || name,versionId:version,entryId:entry.id,surface:entry.surface})
    } finally { await pack.dispose() }
  }
  return {listRooms,createRoom,renameRoom,deleteRoom,deleteRooms,getDefaultRoom,setDefaultRoom,
    addDemos,importDemos,renameDemo,removeDemo,removeDemos,transferDemos,reorderDemos,getNaming,suggestedTitle,beginSession,bindSession,sessionInfo,moveSessions,removeSessions,
    resolveRawDemo,rawVersion,rawBlobSize,hasRawBlob,storeRawBlobFromFile,queueRebuild,pendingRebuild,finishRebuild,acceptMobile,suggestedDirectory,openPack:snapshots.openPack,exportVersion:snapshots.exportVersion,restoreVersion,importRoom,restoreBinding,
    sessionExportSummary,containsWorkspacePath,demoSnapshotFolder:snapshots.snapshotFolder,snapshotEntries:snapshots.snapshotEntries,
    exportDemoSnapshot:(id,alias,destination) => snapshots.exportSnapshot(id,label(alias,'原型'),destination)}
}
module.exports = {createWorkspaces, demoReference, demoIdSet, reorderDemoRefs}
