'use strict'

const fs = require('node:fs/promises')
const {createWriteStream} = require('node:fs')
const {createHash} = require('node:crypto')
const {Transform} = require('node:stream')
const {pipeline} = require('node:stream/promises')
const {crc32} = require('node:zlib')
const os = require('node:os')
const path = require('node:path')
const {openArchive,limits} = require('./importer.cjs')
const {rawDemoPath,zipName} = require('./raw-blobs.cjs')

const MiB = 1024 * 1024
const containerLimit = 2048 * MiB
const manifestName = 'studio-archive.json'
const rawMember = /^raw-demos\/([a-f0-9]{64})\/[^/]+$/

class SessionRawIntegrityError extends Error {
  constructor(key, sessions) {
    super('离线原型原包校验失败：' + key)
    this.sessionIds = sessions.map(item => item?.id)
  }
}

async function extract(zip, record, target, key, expectedHash, sessions) {
  let size = 0, crc = 0
  const digest = expectedHash && createHash('sha256')
  await pipeline(await zip.stream(record),new Transform({
    transform(chunk, encoding, next) {
      size += chunk.length
      if (size > record.size) return next(new Error('ZIP 成员大小超出声明：' + key))
      crc = crc32(chunk,crc)
      if (digest) digest.update(chunk)
      next(null,chunk)
    },
    flush(next) {
      if (size !== record.size) return next(new Error('ZIP 成员大小与声明不符：' + key))
      if (crc !== record.source.crc32) return next(new Error('ZIP 资源校验失败：' + key))
      if (digest && digest.digest('hex') !== expectedHash) return next(new SessionRawIntegrityError(key,sessions))
      next()
    }
  }),createWriteStream(target,{flag:'wx',mode:0o600}))
}

// Use a private stage so directory and ZIP transports use the same importer.
async function withSessionPackage(file, consume) {
  const info = await fs.lstat(file)
  if (!info.isFile()) throw new Error('请选择 .drsession 录制文件。')
  const zip = await openArchive(file,info.size,{
    zipLimit:containerLimit,
    totalLimit:containerLimit,
    includeIgnored:true,
    fileLimit(key) {
      if (key === manifestName) return 48 * MiB
      // Grant the larger limit only after validating the manifest below.
      return rawMember.test(key) && zipName.test(key) ? limits.zip : limits.file
    }
  })
  try {
    const manifestRecord = zip.files.get(manifestName)
    if (!manifestRecord) throw new Error('录制包根目录缺少 studio-archive.json。')
    const manifest = JSON.parse(await zip.load(manifestRecord))
    const sessions = manifest?.sessions
    if (!Array.isArray(sessions) || sessions.length > 30000) throw new Error('录制台归档清单无效。')
    const allowed = new Set()
    for (const item of sessions) {
      if (item?.rawDemos === undefined) continue
      if (!Array.isArray(item.rawDemos) || item.rawDemos.length > 100) throw new Error('离线原型清单无效。')
      for (const raw of item.rawDemos) {
        const key = rawDemoPath(raw || {})
        if (key && zip.files.has(key)) allowed.add(key)
      }
    }
    for (const [key,record] of zip.files) {
      if (record.size > limits.file && !(zipName.test(key) && allowed.has(key))) {
        throw new Error('ZIP 成员超过 128 MiB：' + key)
      }
      if (key.startsWith('raw-demos/') && !rawMember.test(key)) throw new Error('离线原型原包路径无效：' + key)
    }

    const temp = await fs.mkdtemp(path.join(os.tmpdir(),'drsession-'))
    const verified = new Map()
    try {
      for (const [key,record] of zip.files) {
        const target = path.join(temp,key)
        const hash = rawMember.exec(key)?.[1]
        await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700})
        await extract(zip,record,target,key,hash,sessions)
        if (hash) verified.set(key,await fs.lstat(target))
      }
      return await consume(temp,verified)
    } finally { await fs.rm(temp,{recursive:true,force:true}) }
  } finally { await zip.close() }
}

module.exports = {withSessionPackage,SessionRawIntegrityError}
