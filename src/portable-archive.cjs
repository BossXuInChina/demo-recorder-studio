'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const {demoReference} = require('./workspaces.cjs')
const {normalizeReport,eventsWithHints,toMarkdown} = require('./report.cjs')
const {makeLegacyPlan} = require('./portable-legacy.cjs')
const {safePath} = require('../shared/demo-discovery.js')
const {archiveName,archiveFolderName,availableName} = require('./archive-names.cjs')
const {publishDirectory} = require('./publish-directory.cjs')

const {portableDiagnostics} = require('./frame-diagnostics.cjs')
const {publicTrace,traceName,sha256,sampleStart} = require('./mobile-trace.cjs')

const manifestName = 'studio-archive.json'
const readable = 'readable-v2'
const screenshotsDir = '截图'
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const hashId = /^[a-f0-9]{64}$/

function roomMetadata(rooms,sessions) {
  const usedRooms = new Set(sessions.map(item => item.roomId))
  const demoIds = new Set(sessions.flatMap(item => item.demos.map(d => d.id)))
  return rooms.filter(room => usedRooms.has(room.id)).map(room => ({...room,demos:room.demos
    .filter(demo => demoIds.has(demo.id)).map(demoReference)}))
}

async function writeManifest(dir,demoLayout,rooms,sessions,versions,versionSources) {
  const manifest = {format:'demo-recorder-studio',version:1,layout:readable,demoLayout,rooms:roomMetadata(rooms,sessions),
    sessions,versions:[...versions].sort(),...(versionSources ? {versionSources} : {})}
  if (sessions.some(item => item.traceDigest)) manifest.mobileExtensionVersion = 1
  await fs.writeFile(path.join(dir,manifestName),JSON.stringify(manifest,null,2),{mode:0o600,flag:'wx'})
}

async function reserveName(parent,names,stem,version = false) {
  for (;;) {
    const name = availableName(names,stem,version)
    try { await fs.mkdir(path.join(parent,name),{mode:0o700}); return name }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
}

async function exportVersions(workspaces,dir,demos) {
  const names = new Set(), sources = {}
  const prototypes = path.join(dir,'原型')
  if (demos.size) await fs.mkdir(prototypes,{mode:0o700})
  for (const {alias,bindingAlias,entryId,versionId} of demos.values()) {
    let name = archiveName(alias,'') || archiveName(bindingAlias,'')
    if (!name) {
      const entry = (await workspaces.snapshotEntries(versionId)).find(entry => entry.id === entryId)
      name = archiveName(entry?.title,'原型')
    }
    const folder = await reserveName(prototypes,names,name,true)
    const source = {files:'原型/'+folder,manifest:'.studio/snapshots/'+versionId+'.json'}
    await workspaces.exportVersion(versionId,path.join(dir,source.files),path.join(dir,source.manifest))
    sources[versionId] = source
  }
  return sources
}

async function publishFolder(stage,parent,stem) {
  for (let n = 1; n <= 1000; n++) {
    const dest = path.join(parent,n === 1 ? stem : stem+' ('+n+')')
    if (await publishDirectory(stage,dest)) return
  }
  throw new Error('导出目录内同名文件夹过多。')
}

async function exportPortable(workspaces,ids,target,options,{open,writeExportFiles,legacy}) {
  const selection = [...new Set(ids)]
  const demoLayout = selection.length === 1 ? 'single' : options.demoLayout === 'per-session' ? 'per-session' : 'shared'
  const rooms = workspaces.listRooms(), roomAliases = new Map(), aliases = new Map()
  for (const room of rooms) {
    const inRoom = new Map()
    for (const demo of room.demos) {
      inRoom.set(demo.id,demo.alias)
      if (!aliases.has(demo.id)) aliases.set(demo.id,demo.alias)
    }
    roomAliases.set(room.id,inRoom)
  }
  const stage = await fs.mkdtemp(path.join(target,'.studio-export-'))
  try {
    const sessions = [], allDemos = new Map(), sessionVersions = new Map(), names = new Set([manifestName])
    if (demoLayout === 'shared') await fs.mkdir(path.join(stage,'访谈记录'),{mode:0o700})
    let failed = 0
    for (const id of selection) {
      let dir
      try {
        const saved = await open(id)
        const {title,roomId,demos,provenance,pageHints,replayIssues,frameDiagnostics,mobileTrace} = saved
        const report = normalizeReport({...saved.report,sessionTitle:title})
        const prefix = demoLayout === 'shared' ? '访谈记录' : ''
        const folder = demoLayout === 'single' ? '.' :
          path.posix.join(prefix,await reserveName(path.join(stage,prefix),names,archiveName(title)))
        dir = path.join(stage,folder)
        await writeExportFiles(id,dir,{...saved,report},screenshotsDir)
        const omitFrom = sampleStart(mobileTrace)
        const displayReport = {...report,events:eventsWithHints({...saved,report})}
        await fs.writeFile(path.join(dir,'行为报告.md'),toMarkdown(displayReport,{...saved,shareOmitFrom:omitFrom},true),{mode:0o600,flag:'wx'})
        const current = demos.map(d => ({...d,bindingAlias:d.alias,alias:roomAliases.get(roomId)?.get(d.id) ?? aliases.get(d.id) ?? d.alias}))
        const item = {id,title,folder,screenshotsDir,digest:sha256(JSON.stringify(report)),roomId,provenance,demos:current.map(demoReference)}
        if (mobileTrace) {
          const bytes = Buffer.from(JSON.stringify(publicTrace(mobileTrace)))
          await fs.writeFile(path.join(dir,traceName),bytes,{mode:0o600,flag:'wx'})
          item.traceDigest = sha256(bytes)
        }
        const {sessionTitle,...source} = report
        item.immutableSourceDigest = sha256(JSON.stringify(source))
        const legacyPlan = makeLegacyPlan(await legacy(id),report)
        if (legacyPlan) item.legacyPlan = legacyPlan
        if (replayIssues?.length) item.replayIssues = replayIssues
        if (frameDiagnostics?.length) item.frameDiagnostics = portableDiagnostics(frameDiagnostics,omitFrom)
        if (pageHints?.length) item.pageHints = pageHints
        const linked = new Map()
        for (const demo of current) {
          if (options.includeDemos === false || !demo.available) continue
          if (!linked.has(demo.versionId)) linked.set(demo.versionId,demo)
          if (!allDemos.has(demo.versionId)) allDemos.set(demo.versionId,demo)
        }
        sessionVersions.set(id,linked)
        sessions.push(item)
      } catch {
        failed++
        if (dir && dir !== stage) {
          await fs.rm(dir,{recursive:true,force:true})
          names.delete(path.basename(dir).toLowerCase())
        }
      }
    }
    if (!sessions.length) return {exported:0,failed,exportedVersions:0}
    let sources
    if (demoLayout === 'per-session') {
      for (const item of sessions) {
        const dir = path.join(stage,item.folder), demos = sessionVersions.get(item.id)
        const embedded = await exportVersions(workspaces,dir,demos)
        await writeManifest(dir,'single',rooms,[{...item,folder:'.'}],demos.keys(),embedded)
        item.versionSources = embedded
      }
    } else {
      sources = await exportVersions(workspaces,stage,allDemos)
      if (demoLayout === 'shared') for (const {folder,demos} of sessions) {
        const lines = ['关联原型',...(demos.length ? [] : ['尚未关联原型'])]
        for (const {alias,versionId} of demos) {
          const source = sources[versionId]
          lines.push('',alias+'（'+versionId.slice(0,8)+'）',source ? '../../'+source.files : '此归档未附上该版本。')
        }
        await fs.writeFile(path.join(stage,folder,'关联原型说明.txt'),lines.join('\n')+'\n',{mode:0o600,flag:'wx'})
      }
    }
    await writeManifest(stage,demoLayout,rooms,sessions,allDemos.keys(),sources)
    const sameRoom = sessions.length === selection.length && sessions.every(item => item.roomId === sessions[0].roomId)
    const roomName = sameRoom ? rooms.find(room => room.id === sessions[0].roomId)?.name : null
    const folderName = options.folderName == null ? archiveFolderName(selection.length,sessions[0].title,roomName) : archiveName(options.folderName)
    await publishFolder(stage,target,folderName)
    return {exported:sessions.length,failed,exportedVersions:allDemos.size}
  } finally { await fs.rm(stage,{recursive:true,force:true}) }
}

const validHash = value => typeof value === 'string' && hashId.test(value)
const validUuid = value => typeof value === 'string' && uuid.test(value)
const validName = value => typeof value === 'string' && !!value.trim() && value.length <= 250 && !/[\x00-\x1f\x7f]/.test(value)
const object = value => value && typeof value === 'object' && !Array.isArray(value)
function relative(value) {
  const safe = safePath(value)
  if (/[\x80-\x9f]/.test(safe)) throw new Error('归档路径包含无效的控制字符。')
  return safe
}

function resolveSources(sources,allowed,folder = '') {
  if (sources === undefined) return []
  if (!object(sources) || Object.keys(sources).length > 12000) throw new Error('归档原型路径清单无效。')
  return Object.entries(sources).map(([id,source]) => {
    if (!allowed.has(id) || !object(source)) throw new Error('归档包含未引用或无效的原型版本。')
    const files = relative(source.files), manifest = relative(source.manifest)
    return [id,{files:path.join(folder,files),manifest:path.join(folder,manifest)}]
  })
}

async function importPortable(workspaces,start,{read,directory,consume,stats,mobileOnly,rawOptions}) {
  const manifest = JSON.parse(await read(path.join(start,manifestName),48 * 1024 * 1024))
  const invalid = () => new Error('录制台归档清单无效。')
  if (!object(manifest) || manifest.format !== 'demo-recorder-studio' || manifest.version !== 1 ||
      !Array.isArray(manifest.sessions) || manifest.sessions.length > 30000 ||
      !Array.isArray(manifest.rooms) || manifest.rooms.length > 30000 ||
      !Array.isArray(manifest.versions) || manifest.versions.length > 12000) throw invalid()
  if (manifest.mobileExtensionVersion !== undefined && manifest.mobileExtensionVersion !== 1) throw new Error('不支持此移动录制协议版本。')
  if (mobileOnly && (manifest.mobileExtensionVersion !== 1 || !manifest.sessions.length ||
      manifest.sessions.some(item => !item?.traceDigest))) throw new Error('手机录制包缺少场次或轨迹清单。')
  const demoLayout = manifest.layout === readable ? manifest.demoLayout : 'legacy'
  if ((manifest.layout !== undefined && manifest.layout !== readable) ||
      (manifest.layout === readable && !['single','shared','per-session'].includes(demoLayout)) ||
      (demoLayout === 'single' && manifest.sessions.length !== 1)) throw invalid()
  const groupIds = new Set(), usedVersions = new Set(), ids = new Set(), folders = new Set()
  const versions = new Set(manifest.versions)
  if ([...versions].some(id => !validHash(id))) throw invalid()
  const embedded = []
  const sessions = manifest.sessions.map(item => {
    if (!object(item) || !(validUuid(item.id) || validHash(item.id)) || ids.has(item.id) || !validHash(item.digest) ||
        !validName(item.title) || (item.roomId !== null && !validUuid(item.roomId)) || ![null,'recorded','associated'].includes(item.provenance) ||
        !Array.isArray(item.demos) || item.demos.length > 2000) throw new Error('归档的会话关联无效。')
    ids.add(item.id)
    let folder
    if (demoLayout === 'legacy') {
      const leaf = relative(item.folder)
      if (leaf.length > 250 || leaf.startsWith('.') || leaf.includes('/')) throw invalid()
      folder = 'sessions/'+leaf
    } else if (demoLayout === 'single') {
      if (item.folder !== '.') throw invalid()
      folder = ''
    } else folder = relative(item.folder)
    if (demoLayout !== 'legacy') {
      const folderKey = folder.toLowerCase()
      if (folders.has(folderKey)) throw invalid()
      folders.add(folderKey)
    }
    const shots = item.screenshotsDir === undefined ? (demoLayout === 'legacy' ? undefined : screenshotsDir) : relative(item.screenshotsDir)
    if (item.immutableSourceDigest !== undefined && !validHash(item.immutableSourceDigest)) throw new Error('归档来源摘要无效。')
    if (item.traceDigest !== undefined && (manifest.mobileExtensionVersion !== 1 || !validUuid(item.id) || !validHash(item.traceDigest))) throw new Error('移动录制轨迹清单无效。')
    if (item.rawDemos !== undefined && (!item.traceDigest || !Array.isArray(item.rawDemos) || item.rawDemos.length > 100)) throw new Error('离线原型清单无效。')
    const demos = item.demos.map(demoReference)
    const linked = new Set(demos.map(d => d.versionId))
    for (const version of linked) usedVersions.add(version)
    if (demoLayout === 'per-session') {
      const allowed = new Set([...linked].filter(id => versions.has(id)))
      const sources = resolveSources(item.versionSources,allowed,folder)
      if (sources.length !== allowed.size) throw invalid()
      embedded.push(...sources)
    } else if (item.versionSources !== undefined) throw invalid()
    if (item.roomId) groupIds.add(item.roomId)
    return {...item,folder,demos,screenshotsDir:shots}
  })
  const represented = new Set()
  for (const room of manifest.rooms) {
    if (!object(room) || !groupIds.has(room.id) || represented.has(room.id) || !validName(room.name) || !validName(room.prefix) ||
        !Number.isSafeInteger(room.nextNumber) || room.nextNumber < 1 || room.nextNumber > 1e9 ||
        !Array.isArray(room.demos) || room.demos.length > 2000) throw invalid()
    room.demos.forEach(demoReference)
    represented.add(room.id)
  }
  if (represented.size !== groupIds.size || [...versions].some(id => !usedVersions.has(id))) throw invalid()
  let sources
  if (demoLayout === 'legacy' || demoLayout === 'per-session') {
    if (manifest.versionSources !== undefined) throw invalid()
    sources = demoLayout === 'legacy' ? [...versions].map(id => [id,undefined]) : embedded
  } else sources = resolveSources(manifest.versionSources,versions)
  if (new Set(sources.map(([id]) => id)).size !== versions.size) throw invalid()
  for (const item of sessions) {
    if (!item.screenshotsDir) continue
    const dir = path.join(start,item.folder)
    await directory(dir)
    await directory(path.join(dir,item.screenshotsDir),true)
  }
  for (const [id,source] of sources) await workspaces.restoreVersion(id,start,read,source)
  for (const group of manifest.rooms) {
    workspaces.importRoom(group,group.demos)
  }
  // Cache raw member reads, including failures, while validating each entry reference independently.
  const rawSources = {...rawOptions,pending:new Map()}
  for (const item of sessions) {
    try {
      for (const raw of item.rawDemos || []) item.demos.push(await workspaces.resolveRawDemo(raw,start,read,rawSources))
      if (new Set(item.demos.map(d => d.id)).size !== item.demos.length) throw new Error('会话重复引用了同一原型编号。')
      const id = await consume(path.join(start,item.folder),item)
      if (!id) throw new Error('归档缺少可用的会话报告。')
      if (item.traceDigest) {
        stats.mobileIds ??= []
        stats.mobileIds.push(id)
      } else {
        workspaces.restoreBinding(id,item.roomId,item.demos,item.provenance)
        await rawOptions?.onBound?.(id)
      }
    } catch (error) {
      stats.failed++
      if (item.traceDigest) (stats.errors ??= []).push({id:item.id,reason:error.message})
    }
  }
}
module.exports = {manifestName,exportPortable,importPortable}
