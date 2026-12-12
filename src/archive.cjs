'use strict'

const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const { createHash, randomUUID } = require('node:crypto')
const path = require('node:path')
const {withSessionPackage,SessionRawIntegrityError} = require('./session-package.cjs')
const {validateTrace,publicTrace,sampleStart,maxTraceBytes,traceName,sha256} = require('./mobile-trace.cjs')
const { crc32 } = require('node:zlib')
const { normalizeReport, normalizePageHint } = require('./report.cjs')
const { makeLegacyPlan, restoreLegacyPlan } = require('./portable-legacy.cjs')
const {diagnosticsName,checkedDiagnostics,resolvedDiagnostics,portableDiagnostics} = require('./frame-diagnostics.cjs')
const {desktopTraceName,maxDesktopTraceBytes,desktopTrace,validateDesktopTrace} = require('./desktop-trace.cjs')
const {publishDirectory} = require('./publish-directory.cjs')
const {journalName,maxJournalBytes,createJournal,journalDraft} = require('./desktop-journal.cjs')

const MiB = 1024 * 1024
const maxJson = 64 * MiB
const maxPng = 24 * MiB
const maxSteps = 30000
const validId = /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

async function directory(dir) {
  const entry = await fs.lstat(dir)
  if (!entry.isDirectory()) throw new Error('归档路径不是可读文件夹。')
}

async function readFile(file, limit) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > limit) throw new Error('归档文件类型或大小超限。')
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error('归档文件在读取时发生变化。')
      offset += bytesRead
    }
    return bytes
  } finally {
    await handle.close()
  }
}

async function readJson(file, limit = maxJson) {
  return JSON.parse(await readFile(file, limit))
}

async function writeAtomic(file, data, exclusive = false, shouldCommit) {
  const temp = path.join(path.dirname(file), '.' + randomUUID() + '.tmp')
  try {
    await fs.writeFile(temp, data, {mode:0o600, flag:'wx'})
    if (shouldCommit && !shouldCommit()) return false
    if (exclusive) {
      try { await fs.link(temp, file) }
      catch (error) { if (error.code === 'EEXIST') return false; throw error }
    } else {
      await fs.rename(temp, file)
    }
    return true
  } finally {
    await fs.rm(temp, {force:true})
  }
}

function checkIndex(index) {
  if (!Number.isInteger(index) || index < 0 || index >= maxSteps) throw new Error('步骤编号无效。')
}

function checkPng(data) {
  if (!Buffer.isBuffer(data) || data.length < 45 || data.length > maxPng ||
      !data.subarray(0, 8).equals(pngSignature) || data.readUInt32BE(8) !== 13 ||
      data.toString('ascii', 12, 16) !== 'IHDR' || data.toString('ascii', data.length - 8, data.length - 4) !== 'IEND') {
    throw new Error('步骤画面不是有效的 PNG。')
  }
  const width = data.readUInt32BE(16)
  const height = data.readUInt32BE(20)
  if (!width || !height || width * height > 40000000) throw new Error('步骤画面尺寸超限。')
  let foundPixels = false
  let offset = 8
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset)
    const end = offset + 8 + length
    if (end + 4 > data.length || crc32(data.subarray(offset + 4,end)) !== data.readUInt32BE(end)) break
    const type = data.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT' && length) foundPixels = true
    if (type === 'IEND' && !length && end + 4 === data.length && foundPixels) return
    offset = end + 4
  }
  throw new Error('步骤画面的 PNG 数据损坏。')
}

function digest(value, sortKeys = false) {
  const order = (_, field) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) return field
    return Object.fromEntries(Object.keys(field).sort().map(key => [key, field[key]]))
  }
  return createHash('sha256').update(JSON.stringify(value, sortKeys ? order : undefined)).digest('hex')
}

function immutableSourceDigest(report) {
  const {sessionTitle,...source} = report
  return digest(source)
}

function reportFingerprint(raw, report) {
  return raw.schemaVersion < 4 ? digest(raw, true) : digest(report)
}

function isReport(value) {
  return value && typeof value === 'object' && Number.isInteger(value.schemaVersion) && Array.isArray(value.events)
}

// The old recorder uses each event's explicit seq (not its array position) and
// ASCII page slug. A duplicate seq is ambiguous and never gets a shared image.
function stepName(seq, view) {
  const safe = String(view || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown'
  return 'step-' + String(seq).padStart(2, '0') + '-' + safe + '.png'
}

function legacyNames(raw) {
  const names = new Map()
  const counts = new Map()
  for (const [i,event] of raw.events.entries()) {
    const seq = event.seq ?? i + 1
    if (!Number.isInteger(seq) || seq < 1) continue
    counts.set(seq, (counts.get(seq) || 0) + 1)
    names.set(stepName(seq, event.page?.view ?? event.view), {seq, index:i})
  }
  return new Map([...names].filter(([,v]) => counts.get(v.seq) === 1).map(([k,v]) => [k, v.index]))
}

const referenceSuffix = '.reconstructed.png'

async function frameIndex(dir, count) {
  await directory(dir)
  const originals = new Set()
  const references = []
  for (const entry of await fs.readdir(dir, {withFileTypes:true})) {
    if (!entry.isFile()) continue
    const match = /^(0|[1-9]\d{0,4})(\.reconstructed)?\.png$/.exec(entry.name)
    if (!match) continue
    const index = Number(match[1])
    if (index >= count) continue
    if (match[2]) references.push(index)
    else originals.add(index)
  }
  const reconstructed = references.filter(index => !originals.has(index)).sort((a,b) => a-b)
  const frames = [...originals, ...reconstructed].sort((a,b) => a-b)
  return {frames, reconstructed, originals}
}

function createArchive(rootPath, workspaces = null) {
  const root = path.resolve(rootPath)
  const rootReady = async () => {
    await fs.mkdir(root, {recursive:true, mode:0o700})
    await directory(root)
  }
  async function sessionPath(id) {
    if (typeof id !== 'string' || !validId.test(id)) throw new Error('会话编号无效。')
    const dir = path.join(root, id)
    await directory(root)
    await directory(dir)
    return dir
  }

  async function refreshDemoNote(id) {
    if (!workspaces) return
    const dir = await sessionPath(id)
    const {demos,provenance} = workspaces.sessionInfo(id)
    const lines = ['归档原型']
    if (!demos.length) lines.push('尚未关联原型')
    else {
      lines.push({recorded:'录制时保存',associated:'录制后补充关联'}[provenance] || '已关联')
      lines.push('共享快照路径相对于应用的用户数据目录。')
      for (const {alias,versionId,entryId} of demos) {
        lines.push('',alias,'版本 '+versionId.slice(0,8)+' ('+versionId+')','入口 '+JSON.stringify(entryId),
          '作战室/versions/'+versionId+'/files')
      }
    }
    // The derived note is an ordinary file. Rename replaces an existing note
    // without following it or modifying a hard-linked file elsewhere.
    await writeAtomic(path.join(dir,'关联原型说明.txt'),lines.join('\n')+'\n')
  }

  async function readSummary(dir,report) {
    try {
      const item = await readJson(path.join(dir,'summary.json'),16 * 1024)
      if (typeof item?.title !== 'string' || typeof item.startedAt !== 'string' || !Number.isFinite(Date.parse(item.startedAt)) ||
          !Number.isInteger(item.count) || item.count < 0 || item.count > maxSteps) throw Error('会话摘要不完整。')
      return item
    } catch (error) {
      // A missing summary is an unpublished draft. A damaged one can be
      // reconstructed for display, without overwriting a rename or receipt.
      if (error.code === 'ENOENT') throw error
      const saved = normalizeReport(report || await readJson(path.join(dir,'session.json')))
      let title = saved.sessionTitle || saved.demoId
      try { title = (await readJson(path.join(dir,'recording.json'),16384)).title || title } catch {}
      return {...summary(String(title),saved,digest(saved)),archiveWarning:'摘要损坏，按原报告显示'}
    }
  }

  async function summaries(includeUnavailable = false) {
    await rootReady()
    const result = []
    for (const entry of await fs.readdir(root, {withFileTypes:true})) {
      if (!entry.isDirectory() || !validId.test(entry.name)) continue
      try {
        const item = await readSummary(path.join(root,entry.name))
        result.push({...item, id:entry.name})
      } catch (error) {
        if (includeUnavailable && error.code !== 'ENOENT') result.push({id:entry.name,title:'无法读取的访谈 · '+entry.name.slice(0,8),
          startedAt:'',count:0,unavailable:true,archiveWarning:'摘要和原报告均无法读取，请检查目录'})
      }
    }
    return result
  }

  function summary(title, report, fingerprint) {
    return {title, startedAt:report.startedAt, endedAt:report.endedAt, count:report.events.length, fingerprint, immutableSourceDigest:immutableSourceDigest(report)}
  }

  async function create({title, entryId, startedAt}) {
    await rootReady()
    const id = randomUUID()
    const dir = path.join(root, id)
    await fs.mkdir(dir, {mode:0o700})
    await fs.mkdir(path.join(dir, 'frames'), {mode:0o700})
    await writeAtomic(path.join(dir, 'recording.json'), JSON.stringify({title:String(title || entryId || '本地 Demo').slice(0,250), startedAt}))
    return id
  }

  async function startJournal(id,metadata,onError) {
    return createJournal(path.join(await sessionPath(id),journalName),id,metadata,onError)
  }

  async function finish(id, input, {frameDiagnostics = [],desktopSteps = [],recovered = false} = {}) {
    const dir = await sessionPath(id)
    const report = normalizeReport(input)
    const draft = await readJson(path.join(dir, 'recording.json'), 16 * 1024)
    const fingerprint = digest(report)
    if (!await writeAtomic(path.join(dir, 'session.json'), JSON.stringify(report), true)) {
      const stored = await readJson(path.join(dir,'session.json'))
      if (digest(recovered ? normalizeReport(stored) : stored) !== fingerprint) throw new Error('已归档的会话不能被另一次录制覆盖。')
    }
    if (frameDiagnostics.length) {
      await writeAtomic(path.join(dir,diagnosticsName),JSON.stringify({version:1,steps:checkedDiagnostics(frameDiagnostics,report.events.length)}),true)
    }
    if (desktopSteps.length) {
      const trace = desktopTrace(id,report,desktopSteps)
      if (trace.steps.length) await writeAtomic(path.join(dir,desktopTraceName),JSON.stringify(trace),true)
    }
    const info = summary(draft.title,report,fingerprint)
    if (recovered) info.recovered = true
    const published = await writeAtomic(path.join(dir,'summary.json'),JSON.stringify(info),true)
    if (!recovered) await fs.unlink(path.join(dir,journalName)).catch(() => {})
    await refreshDemoNote(id).catch(() => {})
    return published
  }

  async function recoverRecordings() {
    await rootReady()
    let sessions = 0, steps = 0, failed = 0
    for (const entry of await fs.readdir(root,{withFileTypes:true})) {
      const id = entry.name
      if (!entry.isDirectory() || id.length !== 36 || !validId.test(id)) continue
      const dir = path.join(root,id)
      try {
        try { await fs.lstat(path.join(dir,'summary.json')); continue }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        let bytes
        try { bytes = await readFile(path.join(dir,journalName),maxJournalBytes) }
        catch (error) { if (error.code === 'ENOENT') continue; throw error }
        const draft = journalDraft(bytes,id,await readJson(path.join(dir,'recording.json'),16384))
        if (!draft) continue
        // An interruption during finish may have left a complete report.
        // It is authoritative, even if the journal has a shorter tail.
        let report = draft.report
        try { report = normalizeReport(await readJson(path.join(dir,'session.json'))) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        if (!report.events.length) continue
        const framesDir = path.join(dir,'frames')
        const {frames,originals} = await frameIndex(framesDir,report.events.length)
        for (const index of frames) {
          const file = path.join(framesDir,index+(originals.has(index) ? '.png' : referenceSuffix))
          try { checkPng(await readFile(file,maxPng)) }
          catch (error) {
            if (error.code) throw error
            // Keep broken bytes for inspection, outside the PNG index.
            try { await fs.link(file,file+'.damaged') }
            catch (conflict) {
              if (conflict.code !== 'EEXIST') throw conflict
              await fs.link(file,file+'.damaged-'+randomUUID())
            }
            await fs.unlink(file)
          }
        }
        if (await finish(id,report,{desktopSteps:draft.desktopSteps,recovered:true,frameDiagnostics:draft.frameDiagnostics.filter(s => s.index < report.events.length)})) {
          sessions++
          steps += report.events.length
        }
      } catch { failed++ }
    }
    return {sessions,steps,failed}
  }

  async function storeFrame(id, index, bytes, reconstructed, shouldCommit) {
    checkIndex(index)
    checkPng(bytes)
    const dir = path.join(await sessionPath(id), 'frames')
    await directory(dir)
    if (reconstructed) {
      try { await fs.lstat(path.join(dir, index + '.png')); return false }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    // Keep each source immutable. An original arriving in another process can
    // always win without replacing bytes or racing a provenance metadata write.
    return writeAtomic(path.join(dir, index + (reconstructed ? referenceSuffix : '.png')), bytes, true, shouldCommit)
  }

  function putFrame(id, index, bytes, shouldCommit) {
    return storeFrame(id, index, bytes, false, shouldCommit)
  }

  function putReconstructedFrame(id, index, bytes) {
    return storeFrame(id, index, bytes, true)
  }

  async function frameDetails(id, index) {
    checkIndex(index)
    const dir = path.join(await sessionPath(id), 'frames')
    await directory(dir)
    for (const suffix of ['.png', referenceSuffix]) {
      try {
        const bytes = await readFile(path.join(dir, index + suffix), maxPng)
        return {bytes, reconstructed:suffix === referenceSuffix}
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    return null
  }

  async function frame(id,index) {
    return (await frameDetails(id,index))?.bytes ?? null
  }

  function checkedIssues(items,count) {
    if (!Array.isArray(items) || items.length > maxSteps) throw new Error('步骤补图说明无效。')
    let last = -1
    return items.map(item => {
      if (!item || !Number.isInteger(item.start) || !Number.isInteger(item.end) ||
          item.start <= last || item.end < item.start || item.end >= count || typeof item.reason !== 'string' ||
          !item.reason.trim() || item.reason.length > 300 || /[\x00-\x1f]/.test(item.reason)) throw new Error('步骤补图范围无效。')
      last = item.end
      return {start:item.start,end:item.end,reason:item.reason.trim()}
    })
  }

  async function setReplayIssues(id,issues) {
    const dir = await sessionPath(id)
    const {count} = await readJson(path.join(dir,'summary.json'),16 * 1024)
    await writeAtomic(path.join(dir,'replay-issues.json'),JSON.stringify(checkedIssues(issues,count)))
  }

  async function readDiagnostics(dir,count) {
    try {
      const raw = await readJson(path.join(dir,diagnosticsName),24 * MiB)
      return raw?.version === 1 ? checkedDiagnostics(raw.steps,count) : []
    } catch (error) {
      // A damaged optional sidecar must never make the raw interview unreadable.
      if (error.code !== 'ENOENT') console.warn('步骤截图诊断无法读取')
      return []
    }
  }

  async function mergeDiagnostics(id,updates) {
    const dir = await sessionPath(id)
    const {count} = await readJson(path.join(dir,'summary.json'),16 * 1024)
    const stored = new Map((await readDiagnostics(dir,count)).map(step => [step.index,step]))
    for (const step of checkedDiagnostics(updates,count)) stored.set(step.index,{...stored.get(step.index),...step})
    await writeAtomic(path.join(dir,diagnosticsName),JSON.stringify({version:1,steps:[...stored.values()].sort((a,b) => a.index-b.index)}))
  }

  async function desktopReplayTrace(id,report) {
    try { return validateDesktopTrace(await readJson(path.join(await sessionPath(id),desktopTraceName),maxDesktopTraceBytes),id,report) }
    catch (error) {
      if (error.code !== 'ENOENT') console.warn('桌面重演轨迹无法读取')
      return null
    }
  }

  async function open(id) {
    const dir = await sessionPath(id)
    const report = await readJson(path.join(dir, 'session.json'))
    const info = await readSummary(dir,report)
    const {frames, reconstructed} = await frameIndex(path.join(dir, 'frames'), report.events.length)
    let replayIssues = []
    try { replayIssues = checkedIssues(await readJson(path.join(dir,'replay-issues.json'),24 * MiB),report.events.length) }
    catch (error) { if (error.code !== 'ENOENT') console.warn('补图说明无法读取') }
    let pageHints = []
    try { pageHints = (await readJson(path.join(dir,'pages-inferred.json'),24 * MiB)).map(normalizePageHint).filter(Boolean) }
    catch (error) { if (error.code !== 'ENOENT') console.warn('推断页面信息无法读取') }
    const mobileTrace = await readTrace(dir,id,report)
    const configured = await readDiagnostics(dir,report.events.length)
    const frameDiagnostics = resolvedDiagnostics(report.events,frames,reconstructed,configured,replayIssues,!!mobileTrace)
    if (info.renamed) report.sessionTitle = info.title
    return {...(mobileTrace ? {mobileTrace} : {}),...(info.recovered ? {recovered:true} : {}),...(info.archiveWarning ? {archiveWarning:info.archiveWarning} : {}),
      title:info.title, origin:info.origin || (id.length === 36 ? 'recorded' : 'imported'), report, frames, reconstructed, frameDiagnostics,
      ...(workspaces ? workspaces.sessionInfo(id) : {}), ...(pageHints.length ? {pageHints} : {}), ...(replayIssues.length ? {replayIssues} : {})}
  }

  async function readTrace(dir,id,report) {
    try { return validateTrace(await readJson(path.join(dir,traceName),maxTraceBytes),id,report) }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }

  async function list() {
    const records = []
    for (const {fingerprint, immutableSourceDigest:source, renamed, ...item} of await summaries(true)) {
      const warnings = [item.archiveWarning]
      let frameCount = 0
      try {
        frameCount = (await frameIndex(path.join(root,item.id,'frames'),item.count)).frames.length
        if (workspaces) Object.assign(item,workspaces.sessionInfo(item.id))
      } catch { item.unavailable = true; warnings.push('无法读取画面或关联原型，请检查目录') }
      try {
        const last = await readJson(path.join(root,item.id,'last-longshot.json'),1024)
        if (typeof last?.at !== 'string' || !Number.isFinite(Date.parse(last.at)) || !Number.isInteger(last.pages) ||
            last.pages < 1 || !Number.isInteger(last.missing) || last.missing < 0) throw Error()
        item.lastLongshotExport = last
      } catch (error) { if (error.code !== 'ENOENT') warnings.push('长图导出时间未知') }
      const archiveWarning = warnings.filter(Boolean).join(' · ')
      records.push({...item,frameCount,...(archiveWarning ? {archiveWarning} : {})})
    }
    return records.sort((a,b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id))
  }

  async function markLongshotExported(id, {at, pages, missing}) {
    const dir = await sessionPath(id)
    if (!Number.isSafeInteger(pages) || pages < 1 || !Number.isSafeInteger(missing) || missing < 0) {
      throw new Error('导出记录无效。')
    }
    await writeAtomic(path.join(dir, 'last-longshot.json'), JSON.stringify({at:new Date(at).toISOString(), pages, missing}))
  }

  async function setPageHints(id, hints) {
    if (!Array.isArray(hints) || hints.length > maxSteps) throw new Error('推断页面信息无效。')
    const dir = await sessionPath(id)
    const {frames,pageHints = []} = await open(id)
    const available = new Set(frames)
    const clean = new Map()
    for (const raw of [...pageHints,...hints]) {
      const hint = normalizePageHint(raw)
      if (hint && available.has(hint.index)) clean.set(hint.index,hint)
    }
    await writeAtomic(path.join(dir,'pages-inferred.json'), JSON.stringify([...clean.values()]))
  }

  async function hasLegacy(id) {
    const dir = await sessionPath(id)
    for (const filename of ['legacy-source.json','legacy-replay.json']) {
      try { if ((await fs.lstat(path.join(dir,filename))).isFile()) return true }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    return false
  }

  async function legacy(id) {
    const dir = await sessionPath(id)
    try { return await readJson(path.join(dir,'legacy-source.json')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    try {
      const plan = await readJson(path.join(dir,'legacy-replay.json'))
      return restoreLegacyPlan(plan,await readJson(path.join(dir,'session.json')))
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }

  // Build outside the visible collection and publish via one rename. Duplicate
  // concurrent imports both have complete directories; only one can win.
  async function publishImport(id, title, report, raw, fingerprint = id, portable = false, mobile) {
    const stage = await fs.mkdtemp(path.join(root, '.import-'))
    try {
      await fs.mkdir(path.join(stage, 'frames'), {mode:0o700})
      await fs.writeFile(path.join(stage, 'session.json'), JSON.stringify(report), {mode:0o600})
      if (mobile) {
        if (mobile.sourceReceipt) await fs.writeFile(path.join(stage,'source-receipt.json'),JSON.stringify(mobile.sourceReceipt),{mode:0o600})
        await fs.writeFile(path.join(stage,traceName),JSON.stringify(mobile.trace),{mode:0o600})
        await fs.writeFile(path.join(stage,'mobile-import.json'),JSON.stringify(mobile.binding),{mode:0o600})
        const steps = report.events.map((_,index) => ({index,capture:{status:'mobile_trace_only'}}))
        await fs.writeFile(path.join(stage,diagnosticsName),JSON.stringify({version:1,steps}),{mode:0o600})
      }
      if (raw.schemaVersion < 4) await fs.writeFile(path.join(stage, 'legacy-source.json'), JSON.stringify(raw), {mode:0o600})
      await fs.writeFile(path.join(stage, 'summary.json'), JSON.stringify({...summary(title, report, fingerprint), ...(portable ? {origin:'imported'} : {})}), {mode:0o600})
      return await publishDirectory(stage,path.join(root,id),{reserve:false})
    } finally {
      await fs.rm(stage, {recursive:true, force:true})
    }
  }

  async function ingest(source, onProgress, selectedFile, mobileOnly = false, verifiedRaw) {
    await rootReady()
    await directory(source)
    const start = await fs.realpath(source)
    const library = await fs.realpath(root)
    if (start === library || start.startsWith(library + path.sep) || workspaces?.containsWorkspacePath?.(start)) {
      throw new Error('请选择本地会话库和作战室以外的访谈归档目录。')
    }
    const fingerprints = new Map((await summaries()).map(item => [item.fingerprint, item.id]))
    const stats = {imported:0, skipped:0, addedFrames:0, failed:0}
    let remainingEntries = 100000
    let remainingBytes = 4096 * MiB

    function checkReadBudget(length) {
      if (length > remainingBytes) throw new Error('本次归档超出 4 GiB，请分目录导入。')
    }
    function countPortableEntry() {
      if (--remainingEntries < 0) throw new Error('归档条目过多，请分批导入。')
    }
    function chargeRaw(length) {
      countPortableEntry()
      checkReadBudget(length)
      remainingBytes -= length
    }
    async function sourceDirectory(dir, optional = false) {
      const relative = path.relative(start,dir)
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..'+path.sep)) throw new Error('归档路径越过所选目录。')
      try {
        await directory(dir)
        if ((await fs.realpath(dir)).normalize('NFC') !== dir.normalize('NFC')) throw new Error('归档路径包含链接目录。')
      } catch (error) {
        if (optional && error.code === 'ENOENT') return
        throw error
      }
    }
    async function sourceFile(file, limit) {
      // Revalidate the parent in case a directory was replaced since scanning.
      const parent = path.dirname(file)
      await sourceDirectory(parent)
      const info = await fs.lstat(file)
      if (!info.isFile()) throw new Error('归档成员必须是普通文件。')
      checkReadBudget(info.size)
      const bytes = await readFile(file, limit)
      checkReadBudget(bytes.length)
      remainingBytes -= bytes.length
      return bytes
    }

    async function collectFrames(id, raw, directories) {
      const names = legacyNames(raw)
      const {originals, reconstructed} = await frameIndex(path.join(root, id, 'frames'), raw.events.length)
      const references = new Set(reconstructed)
      for (const dir of directories) {
        let entries
        try {
          await directory(dir)
          if ((await fs.realpath(dir)).normalize('NFC') !== dir.normalize('NFC')) continue
          entries = await fs.opendir(dir)
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
          // A symlink in place of a screenshot folder is not a supported source.
          if ((await fs.lstat(dir)).isSymbolicLink()) continue
          throw error
        }
        for await (const entry of entries) {
          if (--remainingEntries < 0) throw new Error('归档条目过多，请分目录导入。')
          if (!entry.isFile()) continue
          const reference = entry.name.endsWith(referenceSuffix)
          const standardName = reference ? entry.name.slice(0, -referenceSuffix.length) + '.png' : entry.name
          const index = names.get(standardName)
          if (index === undefined || originals.has(index) || (reference && references.has(index))) continue
          try {
            const image = await sourceFile(path.join(dir, entry.name), maxPng)
            if (await storeFrame(id, index, image, reference)) stats.addedFrames++
            if (reference) references.add(index)
            else originals.add(index)
          } catch {
            stats.failed++
          }
        }
      }
    }

    async function importReport(dir, filename, singleJson, portable) {
      const isSession = filename.toLowerCase() === 'session.json'
      const file = path.join(dir, filename)
      let raw, reportBytes
      try { reportBytes = await sourceFile(file,maxJson); raw = JSON.parse(reportBytes) }
      catch (error) {
        if (!(error instanceof SyntaxError) || isSession) stats.failed++
        return
      }
      if (!isReport(raw)) return
      const report = normalizeReport(raw)
      const fingerprint = reportFingerprint(raw, report)
      if (portable && digest(report) !== portable.digest && !(portable.traceDigest && sha256(reportBytes) === portable.digest)) throw new Error('归档会话报告的指纹与清单不一致。')
      const sourceDigest = immutableSourceDigest(report)
      if (portable?.immutableSourceDigest && portable.immutableSourceDigest !== sourceDigest) throw new Error('归档来源摘要不符。')
      const id = portable?.id || fingerprints.get(fingerprint) || fingerprint
      const stem = path.basename(filename, path.extname(filename))
      const title = portable?.title || (isSession ? path.basename(dir) : stem) || report.demoId
      let mobile
      if (portable?.traceDigest) {
        if (raw.schemaVersion !== 4) throw new Error('移动录制需要 v4 会话。')
        const bytes = await sourceFile(path.join(dir,traceName),maxTraceBytes)
        if (sha256(bytes) !== portable.traceDigest) throw new Error('移动录制轨迹校验失败。')
        const trace = validateTrace(JSON.parse(bytes),id,report)
        if (portable.replayIssues) checkedIssues(portable.replayIssues,report.events.length)
        if (portable.pageHints && (!Array.isArray(portable.pageHints) || portable.pageHints.length > maxSteps)) throw new Error('推断页面信息无效。')
        if (portable.legacyPlan) throw new Error('移动录制与历史重演格式不相容。')
        const {roomId,demos,provenance} = portable
        if (report.events.some(e => e.demoKey && !demos.some(d => d.id === e.demoKey))) throw new Error('录制步骤引用了未知 Demo。')
        mobile = {trace,binding:{roomId,demos,provenance},sourceReceipt:{digest:portable.digest,reportDigests:[...new Set([digest(report),sha256(reportBytes)])],traceDigest:portable.traceDigest,count:report.events.length,title}}
      }
      const received = portable?.frameDiagnostics ? checkedDiagnostics(portable.frameDiagnostics,report.events.length) : []
      const duplicate = (!portable && fingerprints.has(fingerprint)) ||
        !await publishImport(id,title.slice(0,250),report,raw,fingerprint,!!portable,mobile)
      if (duplicate) {
        if (portable) {
          const stored = await open(id)
          if (immutableSourceDigest(stored.report) !== sourceDigest) throw new Error('同一编号已有不同的会话。')
          if (mobile) {
            const local = await sessionPath(id)
            const prior = stored.mobileTrace
            if (prior && digest(publicTrace(prior),true) !== digest(publicTrace(mobile.trace),true)) throw new Error('同一编号已有不同的移动轨迹。')
            const bindingFile = path.join(local,'mobile-import.json')
            await writeAtomic(bindingFile,JSON.stringify(mobile.binding),true)
            const receipt = await readJson(bindingFile)
            const versions = items => items.map(d => [d.id,d.versionId,d.entryId]).sort((a,b) => a[0].localeCompare(b[0]))
            if (digest(versions(receipt.demos)) !== digest(versions(mobile.binding.demos))) throw new Error('同一编号的录制关联了不同的原型版本。')
            if (!prior) await writeAtomic(path.join(local,traceName),JSON.stringify(mobile.trace),true)
            if (sampleStart(mobile.trace) !== Infinity) {
              const privateDigest = digest(mobile.trace,true)
              const lock = path.join(local,'.sample-digest')
              if (prior && sampleStart(prior) !== Infinity && digest(prior,true) !== privateDigest) throw new Error('同一编号已有不同的模拟输入。')
              await writeAtomic(lock,privateDigest,true)
              if (String(await readFile(lock,64)) !== privateDigest) throw new Error('录制的模拟输入冲突。')
              if (!prior || sampleStart(prior) === Infinity) {
                await writeAtomic(path.join(local,'.mobile-upgrade'),JSON.stringify({from:sampleStart(mobile.trace),privateDigest}))
                await writeAtomic(path.join(local,traceName),JSON.stringify(mobile.trace))
              }
            }
          }
        }
        stats.skipped++
      } else stats.imported++
      if (portable?.legacyPlan) {
        // Validate and canonicalize before saving metadata supplied by a portable archive.
        const safe = makeLegacyPlan(restoreLegacyPlan(portable.legacyPlan,report),report)
        await writeAtomic(path.join(await sessionPath(id),'legacy-replay.json'),JSON.stringify(safe),true)
      } else if (raw.schemaVersion < 4 && id === fingerprint) {
        // A later explicit import of the source can enrich a sanitized portable copy.
        await writeAtomic(path.join(await sessionPath(id),'legacy-source.json'),JSON.stringify(raw),true)
      }
      fingerprints.set(fingerprint, id)
      const dirs = []
      if (portable?.screenshotsDir) dirs.push(path.join(dir,portable.screenshotsDir))
      else if (isSession || singleJson) dirs.push(path.join(dir,'screenshots'),path.join(dir,'截图'),dir)
      if (!isSession) {
        const paired = path.join(dir, stem)
        // Some earlier exports used <stem>.json beside <stem>/step-*.png.
        // When both forms coexist, borrow pictures only if the paired folder
        // contains the exact same session or predates session.json archives.
        let matched = false
        try {
          const sibling = JSON.parse(await sourceFile(path.join(paired, 'session.json'), maxJson))
          matched = isReport(sibling) && reportFingerprint(sibling, normalizeReport(sibling)) === fingerprint
        } catch (error) {
          matched = error.code === 'ENOENT' || error.code === 'ENOTDIR'
        }
        if (matched) dirs.push(path.join(paired,'screenshots'),path.join(paired,'截图'),paired)
      }
      await collectFrames(id, raw, dirs)
      const stored = await open(id)
      const storedDiagnostics = await readDiagnostics(await sessionPath(id),report.events.length)
      const known = new Map(storedDiagnostics.map(step => [step.index,step]))
      const portableSteps = new Map(received.map(step => [step.index,step]))
      const available = new Set(stored.frames), reconstructed = new Set(stored.reconstructed)
      const updates = report.events.flatMap((_,index) => {
        const previous = known.get(index), shared = portableSteps.get(index)
        if (shared && !previous) return portableDiagnostics([{...shared,replay:shared.replay || {status:'not_run'}}])
        if (previous?.capture || duplicate) return []
        return [{index,capture:{status:available.has(index) && !reconstructed.has(index) ? 'captured' :
          mobile ? 'mobile_trace_only' : 'imported_without_frame'}}]
      })
      if (updates.length) await mergeDiagnostics(id,updates)
      if (portable?.replayIssues?.length && !(await open(id)).replayIssues?.length) await setReplayIssues(id,portable.replayIssues)
      if (portable?.pageHints?.length) await setPageHints(id,portable.pageHints)
      if (mobile) {
        workspaces.acceptMobile(id,mobile.binding,true)
        await refreshDemoNote(id).catch(() => {})
        await finishMobileUpgrade(id)
      }
      if (typeof onProgress === 'function') onProgress({...stats})
      return id
    }

    if (selectedFile) {
      const filename = path.basename(selectedFile)
      let singleJson = true
      for await (const entry of await fs.opendir(start)) {
        if (--remainingEntries < 0) throw new Error('归档条目过多，请选择独立访谈目录。')
        if (entry.name !== filename && entry.isFile() && /\.json$/i.test(entry.name)) { singleJson = false; break }
      }
      const id = await importReport(start, filename, singleJson)
      if (!id) throw new Error('请选择受支持且完整的 v1 至 v4 录制报告。')
      return id
    }

    const queue = [[start,0]]
    while (queue.length) {
      const [dir,depth] = queue.pop()
      if (dir === library || workspaces?.containsWorkspacePath?.(dir) || (await fs.realpath(dir)).normalize('NFC') !== dir.normalize('NFC')) continue
      const manifest = path.join(dir, 'studio-archive.json')
      const marker = workspaces && await fs.lstat(manifest).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (marker) {
        const {importPortable} = require('./portable-archive.cjs')
        try {
          if (!marker.isFile()) throw new Error('归档清单必须是普通文件。')
          await importPortable(workspaces,dir,{read:async (file,limit) => {
            countPortableEntry()
            return sourceFile(file,limit)
          },directory:sourceDirectory,consume:(sub,item) => importReport(sub,'session.json',true,item),
          stats,mobileOnly,rawOptions:{verified:verifiedRaw,charge:chargeRaw,onBound:id => refreshDemoNote(id).catch(() => {})}})
        }
        catch (error) { if (dir === start) throw error; stats.failed++ }
        continue
      }
      if (mobileOnly) throw new Error('手机录制包根目录缺少 studio-archive.json。')
      const json = []
      for await (const entry of await fs.opendir(dir)) {
        if (--remainingEntries < 0) throw new Error('归档条目过多，请分目录导入。')
        if (entry.name.startsWith('.')) continue
        if (entry.isFile() && /\.json$/i.test(entry.name)) json.push(entry.name)
        if (entry.isDirectory() && !['screenshots','截图','node_modules','.git'].includes(entry.name)) {
          if (depth >= 24) { stats.failed++; continue }
          queue.push([path.join(dir,entry.name), depth + 1])
        }
      }
      for (const filename of json) {
        try { await importReport(dir, filename, json.length === 1) }
        catch { stats.failed++ }
      }
    }
    return stats
  }

  function fileHash(bytes) {
    return createHash('sha256').update(bytes).digest('hex')
  }

  async function sameExport(dir, files) {
    try {
      await directory(dir)
      await directory(path.join(dir, 'screenshots'))
      const images = await fs.readdir(path.join(dir, 'screenshots'))
      if (images.length !== files.size - 1) return false
      for (const [name, hash] of files) {
        const bytes = await readFile(path.join(dir, name), name === 'session.json' ? maxJson : maxPng)
        if (fileHash(bytes) !== hash) return false
      }
      return true
    } catch {
      return false
    }
  }

  async function writeExportFiles(id, dir, {report,frames,mobileTrace}, screenshotsDir, hashes) {
    const json = Buffer.from(JSON.stringify(report, null, 2) + '\n')
    hashes?.set('session.json',fileHash(json))
    await fs.writeFile(path.join(dir,'session.json'),json,{mode:0o600})
    await fs.mkdir(path.join(dir,screenshotsDir),{mode:0o700})
    const privateFrom = sampleStart(mobileTrace)
    for (const index of frames) {
      if (index >= privateFrom) continue
      const stored = await frameDetails(id,index)
      if (!stored) throw new Error('导出过程中步骤图已变动。')
      const {bytes,reconstructed} = stored
      const filename = stepName(index+1,report.events[index].view)
      const name = path.join(screenshotsDir,reconstructed ? filename.slice(0,-4)+referenceSuffix : filename)
      await fs.writeFile(path.join(dir,name),bytes,{mode:0o600})
      hashes?.set(name,fileHash(bytes))
    }
  }

  async function exportOne(id, destination) {
    const saved = await open(id)
    const {title,report} = saved
    // Leave space for the stable timestamp, id, and collision suffix even with
    // four-byte characters on filesystems with a 255-byte component limit.
    const label = [...String(title).normalize('NFC').replace(/[^\p{L}\p{N} _-]+/gu, ' ').trim()].slice(0, 40).join('') || '访谈'
    const stem = label + '-' + report.startedAt.slice(0,19).replace(/[T:]/g, '-') + '-' + id.slice(0,8)
    const stage = await fs.mkdtemp(path.join(destination, '.studio-export-'))
    try {
      const files = new Map()
      await writeExportFiles(id,stage,saved,'screenshots',files)
      for (let suffix = 0; suffix < 1000; suffix++) {
        const target = path.join(destination, suffix ? stem + ' (' + (suffix + 1) + ')' : stem)
        if (await publishDirectory(stage,target) || await sameExport(target,files)) return path.basename(target)
      }
      throw new Error('导出目录内同名文件夹过多。')
    } finally {
      await fs.rm(stage, {force:true, recursive:true})
    }
  }

  async function exportFolders(ids, destination, options = {}) {
    await directory(destination)
    const target = await fs.realpath(destination)
    const library = await fs.realpath(root)
    if (target === library || target.startsWith(library + path.sep) || workspaces?.containsWorkspacePath?.(target)) {
      throw new Error('请选择会话库和作战室以外的导出目录。')
    }
    if (workspaces) {
      const {exportPortable} = require('./portable-archive.cjs')
      return exportPortable(workspaces,ids,target,options,{open,writeExportFiles,legacy})
    }
    const stats = {exported:0, failed:0}
    for (const id of new Set(ids)) {
      try {
        await exportOne(id, target)
        stats.exported++
      } catch { stats.failed++ }
    }
    return stats
  }

  async function remove(id) {
    const dir = await sessionPath(id)
    const realRoot = await fs.realpath(root)
    const realDir = await fs.realpath(dir)
    if (path.dirname(realDir) !== realRoot) throw new Error('会话路径无效。')
    await fs.rm(dir, {recursive:true, force:true})
    if (workspaces?.removeSessions) workspaces.removeSessions([id])
    return true
  }

  async function rename(id, title) {
    const clean = typeof title === 'string' ? title.trim() : ''
    if (!clean || clean.length > 250 || /[\x00-\x1f\x7f]/.test(clean)) throw new Error('请输入 1 至 250 字的会话名称。')
    const dir = await sessionPath(id)
    const info = await readJson(path.join(dir, 'summary.json'), 16 * 1024)
    await writeAtomic(path.join(dir, 'summary.json'), JSON.stringify({...info, title:clean,renamed:true}))
    return clean
  }

  function importFolder(source, onProgress) {
    return ingest(source, onProgress)
  }

  async function importSource(source) {
    if ((await fs.lstat(source)).isDirectory()) return importFolder(source)
    if (!/\.drsession$/i.test(source) || !workspaces) throw new Error('请选择访谈归档目录或 .drsession 录制包。')
    try {
      return await withSessionPackage(source,(dir,verified) => ingest(dir,null,null,true,verified))
    } catch (error) {
      if (!(error instanceof SessionRawIntegrityError) || !error.sessionIds.length ||
          !error.sessionIds.every(id => typeof id === 'string' && validId.test(id))) throw error
      return {imported:0,skipped:0,addedFrames:0,failed:error.sessionIds.length,
        errors:error.sessionIds.map(id => ({id,reason:error.message}))}
    }
  }

  async function finishMobileUpgrade(id) {
    const dir = path.join(root,id)
    const marker = path.join(dir,'.mobile-upgrade')
    let upgrade
    try { upgrade = await readJson(marker,512) }
    catch (error) { if (error.code === 'ENOENT') return; throw error }
    const trace = await readJson(path.join(dir,traceName),maxTraceBytes)
    if (sampleStart(trace) === upgrade.from && digest(trace,true) === upgrade.privateDigest) {
      const frames = path.join(dir,'frames')
      for (const name of await fs.readdir(frames)) {
        const match = /^(\d+)\.reconstructed\.png$/.exec(name)
        if (match && Number(match[1]) >= upgrade.from) await fs.rm(path.join(frames,name),{force:true})
      }
      workspaces.queueRebuild(id,true)
    }
    await fs.rm(marker,{force:true})
  }

  async function sourceReceipt(id) {
    try {
      const dir = await sessionPath(id)
      try { return await readJson(path.join(dir,'source-receipt.json'),16384) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      const info = await readJson(path.join(dir,'summary.json'),16384)
      const trace = await readFile(path.join(dir,traceName),maxTraceBytes).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      return {legacy:true,title:info.title,count:info.count,digest:info.fingerprint,traceDigest:trace && sha256(trace)}
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }

  async function commitMobile(id, raw, trace, binding, sourceReceipt) {
    await rootReady()
    const report = normalizeReport(raw)
    validateTrace(trace,id,report)
    if (!await publishImport(id,report.sessionTitle,report,raw,reportFingerprint(raw,report),false,{trace,binding,sourceReceipt})) {
      const prior = await open(id)
      const receipt = await readJson(path.join(await sessionPath(id),'mobile-import.json'))
      const versions = items => items.map(d => [d.id,d.versionId,d.entryId]).sort((a,b) => a[0].localeCompare(b[0]))
      if (digest(versions(receipt.demos)) !== digest(versions(binding.demos))) throw new Error('同一编号已关联不同原型。')
      if (immutableSourceDigest(prior.report) !== immutableSourceDigest(report) ||
          digest(prior.mobileTrace,true) !== digest(trace,true)) throw new Error('同一编号已有不同的访谈内容。')
      if (sourceReceipt) await writeAtomic(path.join(await sessionPath(id),'source-receipt.json'),JSON.stringify(sourceReceipt),true)
    }
    workspaces.acceptMobile(id,binding)
    await refreshDemoNote(id).catch(() => {})
  }

  async function recoverMobileImports() {
    if (!workspaces) return
    for (const {id} of await summaries()) {
      try {
        const binding = await readJson(path.join(root,id,'mobile-import.json'))
        workspaces.acceptMobile(id,binding)
        await finishMobileUpgrade(id)
      } catch (error) { if (error.code !== 'ENOENT') console.warn('有一场手机访谈无法恢复关联，原记录已保留。') }
    }
  }

  function importFile(file) {
    if (/\.drsession$/i.test(file)) return importSource(file)
    return ingest(path.dirname(path.resolve(file)), null, path.basename(file))
  }

  return {create, startJournal, recoverRecordings, sessionDir:sessionPath, refreshDemoNote, sourceReceipt, commitMobile, finish, markLongshotExported, setPageHints, setReplayIssues, mergeDiagnostics, desktopReplayTrace, putFrame, putReconstructedFrame, frame, frameDetails, open, list, legacy, hasLegacy, importFolder, importFile, importSource, recoverMobileImports, exportFolders, remove, rename}
}

module.exports = {createArchive}
