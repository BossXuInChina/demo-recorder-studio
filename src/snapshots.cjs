'use strict'

const fs = require('node:fs/promises')
const {constants,lstatSync,realpathSync} = require('node:fs')
const path = require('node:path')
const {createHash} = require('node:crypto')
const {getFileNameLowLevel} = require('yauzl')
const {importDemo, limits, safePath} = require('./importer.cjs')
const {publishDirectory} = require('./publish-directory.cjs')

const fingerprint = /^[a-f0-9]{64}$/
const hash = value => createHash('sha256').update(value).digest('hex')

async function localFile(root, name, limit) {
  const file = path.join(root, safePath(name))
  if ((await fs.realpath(file)).normalize('NFC') !== file.normalize('NFC')) throw new Error('原型快照含有链接文件。')
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) throw new Error('原型快照资源类型或大小无效。')
    return await handle.readFile()
  } finally { await handle.close() }
}

function validateManifest(value, expectedId) {
  if (!value || value.format !== 1 || !Array.isArray(value.files) || !value.files.length || value.files.length > limits.count ||
      !Array.isArray(value.entries) || !value.entries.length || value.entries.length > value.files.length) throw new Error('原型快照清单无效。')
  const names = new Set()
  let size = 0
  const files = value.files.map(item => {
    const name = safePath(item.path)
    if (name !== item.path || names.has(name) || !Number.isSafeInteger(item.size) || item.size < 0 || item.size > limits.file ||
        !fingerprint.test(item.hash) || (size += item.size) > limits.total) throw new Error('原型快照资源清单无效。')
    names.add(name)
    return {path:name, size:item.size, hash:item.hash}
  })
  const ids = new Set()
  const entries = value.entries.map(item => {
    if (!names.has(item.path) || !/\.html?$/i.test(item.path) || typeof item.id !== 'string' || !item.id || item.id.length > 4096 ||
        ids.has(item.id) || typeof item.title !== 'string' || item.title.length > 4096) throw new Error('原型快照入口无效。')
    ids.add(item.id)
    const entry = {id:item.id, title:item.title, path:item.path}
    if (typeof item.surface === 'string' && item.surface.length <= 100) entry.surface = item.surface
    return entry
  })
  const manifest = {format:1, entries, files}
  const id = hash(JSON.stringify(manifest))
  if (expectedId && id !== expectedId) throw new Error('原型快照与归档的版本指纹不一致。')
  return {manifest,id}
}

function createSnapshots(root) {
  function snapshotFolder(id) {
    if (typeof id !== 'string' || !fingerprint.test(id)) throw new Error('原型版本无效。')
    const workspace = path.dirname(root)
    if (!lstatSync(workspace,{throwIfNoEntry:false})?.isDirectory()) throw new Error('作战室目录无效。')
    const versions = path.join(realpathSync(workspace),path.basename(root))
    const base = path.join(versions,id)
    const folder = path.join(base,'files')
    if (![versions,base,folder].every(dir => lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) ||
        !lstatSync(path.join(base,'snapshot.json'),{throwIfNoEntry:false})?.isFile() ||
        realpathSync(folder).normalize('NFC') !== folder.normalize('NFC')) throw new Error('本机缺少可用的原型快照目录。')
    return folder
  }

  async function snapshotSize(id) {
    snapshotFolder(id)
    const manifest = await fetchManifest(id)
    return manifest.files.reduce((total,file) => total+file.size,0)
  }

  async function fetchManifest(versionId) {
    if (!fingerprint.test(versionId)) throw new Error('原型版本无效。')
    if (!(await fs.lstat(root)).isDirectory()) throw new Error('原型快照目录无效。')
    const dir = path.join(await fs.realpath(root), versionId)
    const content = await localFile(dir,'snapshot.json',32 * 1024 * 1024)
    return validateManifest(JSON.parse(content), versionId).manifest
  }
  const snapshotEntries = async id => (await fetchManifest(id)).entries

  async function capture(entries, names, read, expectedId) {
    await fs.mkdir(root, {recursive:true, mode:0o700})
    const stage = await fs.mkdtemp(path.join(root,'.snapshot-'))
    try {
      const files = []
      let total = 0
      if (names.length > limits.count) throw new Error('原型资源数超限。')
      for (const name of names.sort()) {
        safePath(name)
        const bytes = await read(name)
        if (bytes.length > limits.file || (total += bytes.length) > limits.total) throw new Error('原型资源超出快照大小限制。')
        const filename = path.join(stage, 'files', name)
        await fs.mkdir(path.dirname(filename), {recursive:true, mode:0o700})
        await fs.writeFile(filename, bytes, {mode:0o600, flag:'wx'})
        files.push({path:name, size:bytes.length, hash:hash(bytes)})
      }
      const {manifest,id} = validateManifest({format:1, entries, files}, expectedId)
      await fs.writeFile(path.join(stage, 'snapshot.json'), JSON.stringify(manifest), {mode:0o600})
      if (!await publishDirectory(stage,path.join(root,id),{reserve:false})) await fetchManifest(id)
      return {versionId:id, entries:manifest.entries}
    } finally { await fs.rm(stage, {recursive:true, force:true}) }
  }

  async function importPath(source) {
    const pack = await importDemo(source)
    try { return await capture(pack.entries, await pack.listFiles(), name => pack.read(name)) }
    finally { await pack.dispose() }
  }

  async function openPack(id) {
    const manifest = await fetchManifest(id)
    const files = new Set(manifest.files.map(file => file.path))
    // Older snapshots froze unflagged UTF-8 ZIP names as CP437. Resolve only
    // listed members, leaving the manifest, entry IDs and version hash intact.
    const directories = new Set()
    for (const file of files) {
      let end=file.lastIndexOf('/')
      while (end>=0 && !directories.has(file.slice(0,end))) {
        directories.add(file.slice(0,end))
        end=file.lastIndexOf('/',end-1)
      }
    }
    function memberPath(name) {
      if (files.has(name)) return name
      let resolved=''
      const parts=name.split('/')
      for (const [i,part] of parts.entries()) {
        const prefix=resolved ? resolved+'/' : ''
        const known=i===parts.length-1 ? files : directories
        resolved=prefix+part
        if (known.has(resolved)) continue
        resolved=prefix+getFileNameLowLevel(0,Buffer.from(part),[],true).normalize('NFC')
        if (!known.has(resolved)) return null
      }
      return resolved
    }
    const base = path.join(await fs.realpath(root), id, 'files')
    let closed = false
    return {
      entries:manifest.entries,
      files:manifest.files,
      async openFile(name) {
        if (closed || !files.has(safePath(name))) throw Error('快照资源不存在。')
        const file = path.join(base,name)
        if ((await fs.realpath(file)).normalize('NFC') !== file.normalize('NFC')) throw Error('快照路径无效。')
        return fs.open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      },
      listFiles:() => [...files],
      async read(name) {
        const key = memberPath(safePath(name))
        if (closed || !key) throw new Error('原型快照中找不到这个资源。')
        return localFile(base,key,limits.file)
      },
      async dispose() { closed = true },
    }
  }

  async function restore(id,root,sourceFile,source) {
    if (!fingerprint.test(id)) throw new Error('原型版本无效。')
    const manifestPath = source?.manifest ?? 'demos/'+id+'/snapshot.json'
    const filesPath = source?.files ?? 'demos/'+id+'/files'
    const bytes = await sourceFile(path.join(root,manifestPath),32 * 1024 * 1024)
    // Legacy archives address the canonical JSON. Readable archives carry those exact bytes.
    if (source && hash(bytes) !== id) throw new Error('原型快照与归档的版本指纹不一致。')
    const {manifest} = validateManifest(JSON.parse(bytes),id)
    const files = new Map(manifest.files.map(item => [item.path,item]))
    const base = path.join(root,filesPath)
    await capture(manifest.entries,[...files.keys()], async name => {
      const bytes = await sourceFile(path.join(base,name),limits.file)
      if (bytes.length !== files.get(name).size || hash(bytes) !== files.get(name).hash) throw new Error('原型资源校验失败。')
      return bytes
    }, id)
  }

  async function exportVersion(id,target,manifestPath) {
    const manifest = await fetchManifest(id)
    await copyFiles(id,manifest,target)
    await fs.mkdir(path.dirname(manifestPath),{recursive:true,mode:0o700})
    await fs.writeFile(manifestPath,JSON.stringify(manifest),{mode:0o600,flag:'wx'})
  }

  async function copyFiles(id,manifest,target) {
    const base = snapshotFolder(id)
    for (const item of manifest.files) {
      const name = path.join(target,item.path)
      await fs.mkdir(path.dirname(name),{recursive:true,mode:0o700})
      const bytes = await localFile(base,item.path,limits.file)
      if (bytes.length !== item.size || hash(bytes) !== item.hash) throw new Error('原型快照资源已损坏。')
      await fs.writeFile(name,bytes,{flag:'wx',mode:0o600})
    }
  }

  async function exportSnapshot(id,alias,destination) {
    snapshotFolder(id)
    const manifest = await fetchManifest(id)
    if (!(await fs.lstat(destination)).isDirectory()) throw new Error('请选择有效的导出目录。')
    const parent = await fs.realpath(destination)
    const workspace = await fs.realpath(path.dirname(root))
    const library = path.join(path.dirname(workspace),'访谈会话')
    if ([workspace,library].some(dir => parent === dir || parent.startsWith(dir+path.sep)))
      throw new Error('请选择访谈库和作战室以外的导出位置。')
    const name = [...alias.normalize('NFC').replace(/[^\p{L}\p{N} _-]+/gu,' ').replace(/ +/g,' ').trim()].slice(0,40).join('') || '原型'
    const stem = name+'-'+id.slice(0,8)
    const stage = await fs.mkdtemp(path.join(parent,'.studio-demo-'))
    try {
      await copyFiles(id,manifest,stage)
      for (let suffix=0; suffix<1000; suffix++) {
        const folder = suffix ? stem+' ('+(suffix+1)+')' : stem
        const target = path.join(parent,folder)
        if (await publishDirectory(stage,target)) return {folder}
      }
      throw new Error('导出目录内同名文件夹过多。')
    } finally { await fs.rm(stage,{recursive:true,force:true}) }
  }

  return {importPath,openPack,exportVersion,restore,snapshotFolder,snapshotSize,snapshotEntries,exportSnapshot}
}
module.exports = {createSnapshots}
