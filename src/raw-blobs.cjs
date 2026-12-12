'use strict'

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const {createHash,randomUUID} = require('node:crypto')
const {Transform} = require('node:stream')
const {pipeline} = require('node:stream/promises')
const {limits,safePath} = require('../shared/demo-discovery.js')

const hashId = /^[a-f0-9]{64}$/
const zipName = /\.zip$/i

function rawDemoPath({rawFileSha256:hash,originalFileName:name} = {}) {
  if (typeof hash !== 'string' || !hashId.test(hash) || typeof name !== 'string' || !name ||
      name.length > 240 || name.includes('/') || name.startsWith('.') || !/\.(?:zip|html?)$/i.test(name)) return
  try {
    if (safePath(name) === name) return 'raw-demos/' + hash + '/' + name
  } catch {}
}

function createRawBlobs(root, db, transaction) {
  const dir = path.resolve(root,'raw-blobs')
  const find = db.prepare('SELECT size,rel_path FROM raw_blobs WHERE hash=?')
  const insert = db.prepare('INSERT INTO raw_blobs VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET size=excluded.size,rel_path=excluded.rel_path')

  function getRawBlob(hash) {
    if (typeof hash !== 'string' || !hashId.test(hash)) return
    const row = find.get(hash)
    if (!row || row.rel_path !== 'raw-blobs/' + hash ||
        !fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return
    const file = path.join(dir,hash)
    const info = fs.lstatSync(file,{throwIfNoEntry:false})
    if (info?.isFile() && info.size === row.size) return {file,size:row.size}
  }

  async function storeRawBlobFromFile(file, hash, {limit = limits.zip, verified, charge, identity} = {}) {
    if (typeof hash !== 'string' || !hashId.test(hash)) throw new Error('离线原型原包指纹无效。')
    await fsp.mkdir(dir,{recursive:true,mode:0o700})
    if (!(await fsp.lstat(dir)).isDirectory()) throw new Error('离线原型原包目录无效。')
    const temp = path.join(dir,'.' + randomUUID() + '.part')
    const handle = await fsp.open(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > limit) throw new Error('离线原型原包类型或大小超限。')
      if (identity && (info.dev !== identity.dev || info.ino !== identity.ino)) throw new Error('离线原型原包路径已更改。')
      if (verified && (info.dev !== verified.dev || info.ino !== verified.ino ||
          info.size !== verified.size || info.mtimeMs !== verified.mtimeMs || info.ctimeMs !== verified.ctimeMs)) {
        throw new Error('离线原型原包在校验后发生变化。')
      }
      charge?.(info.size)
      // The private .drsession stage already verified SHA-256 during extraction.
      const digest = !verified && createHash('sha256')
      let written = 0
      await pipeline(handle.createReadStream({autoClose:false}),new Transform({
        transform(chunk, encoding, next) {
          written += chunk.length
          if (written > info.size) return next(new Error('离线原型原包大小发生变化。'))
          if (digest) digest.update(chunk)
          next(null,chunk)
        }
      }),fs.createWriteStream(temp,{flag:'wx',mode:0o600,flush:true}))
      if (written !== info.size) throw new Error('离线原型原包大小发生变化。')
      if (digest && digest.digest('hex') !== hash) throw new Error('离线原型原包校验失败。')
      if (verified) {
        const after = await handle.stat()
        if (after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new Error('离线原型原包在复制时发生变化。')
      }

      return transaction(() => {
        const existing = getRawBlob(hash)
        if (existing) return existing
        const file = path.join(dir,hash)
        fs.renameSync(temp,file)
        insert.run(hash,written,'raw-blobs/' + hash)
        return {file,size:written}
      })
    } finally {
      try { await handle.close() }
      finally { await fsp.rm(temp,{force:true}) }
    }
  }

  return {getRawBlob,storeRawBlobFromFile}
}

module.exports = {rawDemoPath,zipName,createRawBlobs}
