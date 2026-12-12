'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const {createReadStream,createWriteStream} = require('node:fs')
const {createHash} = require('node:crypto')
const {pipeline} = require('node:stream/promises')
const {crc32} = require('node:zlib')
const {DatabaseSync} = require('node:sqlite')
const {execFileSync} = require('node:child_process')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const {createWorkspaces} = require('../src/workspaces.cjs')
const {createArchive} = require('../src/archive.cjs')
const {withSessionPackage} = require('../src/session-package.cjs')
const {importDemo,injectRecorderScripts} = require('../src/importer.cjs')
const {normalizeReport} = require('../src/report.cjs')
const {fixture,bundle} = require('./fixtures/mobile.cjs')
const {zipFixture} = require('./fixtures/zip.cjs')

const MiB = 1024 * 1024
const root = path.resolve(__dirname,'..')
const generated = path.join(root,'native-harmony/entry/src/main/resources/rawfile/studio')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function library(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'dr-harmony-test-'))
  t.after(() => fs.rm(dir,{recursive:true,force:true}))
  const work = path.join(dir,'work')
  const ws = createWorkspaces(work)
  return {dir,work,ws,archive:createArchive(path.join(dir,'sessions'),ws)}
}

function sessionMembers(items, name, hash, entries) {
  const documents = []
  const sessions = items.map(({id,demoKey,report,trace}, index) => {
    const folder = 'recording-' + index
    const reportJson = JSON.stringify(normalizeReport(report))
    const traceJson = JSON.stringify(trace)
    documents.push(['sessions/' + folder + '/session.json',reportJson],
      ['sessions/' + folder + '/mobile-trace.json',traceJson])
    return {id,folder,title:report.sessionTitle,digest:sha256(reportJson),traceDigest:sha256(traceJson),
      roomId:null,provenance:'recorded',demos:[],rawDemos:[{id:demoKey,originalFileName:name,rawFileSha256:hash,...entries[index]}]}
  })
  const manifest = {format:'demo-recorder-studio',version:1,mobileExtensionVersion:1,rooms:[],versions:[],sessions}
  return [['studio-archive.json',JSON.stringify(manifest)],...documents]
}

// Stream ZIP STORE fixtures using the small-fixture writer for record layouts.
// Large members have real ZIP sizes and CRCs without a large JS allocation.
async function writeStoreZip(file, members) {
  async function* chunks() {
    const directory = []
    let offset = 0
    for (const [name,value] of members) {
      const inMemory = typeof value === 'string' || Buffer.isBuffer(value)
      const bytes = inMemory && Buffer.from(value)
      const {size,checksum} = inMemory ? {size:bytes.length,checksum:crc32(bytes)} : value
      const empty = zipFixture([[name,'']])
      const localLength = 30 + Buffer.byteLength(name)
      const local = empty.subarray(0,localLength)
      const central = empty.subarray(localLength,empty.length - 22)
      local.writeUInt32LE(checksum,14)
      local.writeUInt32LE(size,18)
      local.writeUInt32LE(size,22)
      local.copy(central,6,4,30)
      central.writeUInt32LE(offset,42)
      directory.push(central)
      offset += local.length + size
      yield local
      if (inMemory) yield bytes
      else yield* value.chunks()
    }
    yield* directory
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50)
    end.writeUInt16LE(members.length,8)
    end.writeUInt16LE(members.length,10)
    end.writeUInt32LE(directory.reduce((sum,part) => sum + part.length,0),12)
    end.writeUInt32LE(offset,16)
    yield end
  }
  await pipeline(chunks(),createWriteStream(file,{flag:'wx'}))
}

function zeroAsset(mib) {
  const block = Buffer.alloc(MiB)
  function* chunks() { for (let i = 0; i < mib; i++) yield block }
  let checksum = 0
  for (const chunk of chunks()) checksum = crc32(chunk,checksum)
  return {size:mib * MiB,checksum,chunks}
}

async function fileMember(file) {
  let size = 0, checksum = 0
  const hash = createHash('sha256')
  const chunks = () => createReadStream(file,{highWaterMark:MiB})
  for await (const chunk of chunks()) {
    size += chunk.length
    checksum = crc32(chunk,checksum)
    hash.update(chunk)
  }
  return {size,checksum,hash:hash.digest('hex'),chunks}
}

test('同一份 HTML 改名后从原包缓存解析独立入口，且只存一份原始字节',async t => {
  const {dir,work,ws,archive} = await library(t)
  const raw = Buffer.from('<title>同一份 Demo</title>')
  const hash = sha256(raw)
  const ids = []
  for (const [index,name] of ['a.html','b.html'].entries()) {
    const item = fixture(), file = path.join(dir,name + '.drsession')
    await fs.writeFile(file,bundle({...item,raw,name,selectedEntryId:name,entryPath:name,includeRaw:index === 0}))
    assert.equal((await archive.importSource(file)).imported,1)
    assert.equal(ws.hasRawBlob(hash),true)
    const [demo] = (await archive.open(item.id)).demos
    const pack = await ws.openPack(demo.versionId)
    try {
      assert.equal(demo.entryId,name)
      assert.deepEqual(pack.entries,[{id:name,path:name,title:'同一份 Demo'}])
    } finally { await pack.dispose() }
    ids.push(demo.versionId)
  }
  assert.notEqual(...ids)
  const db = new DatabaseSync(path.join(work,'studio.sqlite'),{readOnly:true})
  try {
    const blobs = db.prepare('SELECT hash,size,rel_path FROM raw_blobs').all().map(row => ({...row}))
    assert.deepEqual(blobs,[{hash,size:raw.length,rel_path:'raw-blobs/' + hash}])
    assert.deepEqual(db.prepare('SELECT filename,version FROM mobile_sources ORDER BY filename').all().map(row => ({...row})),
      [{filename:'a.html',version:ids[0]},{filename:'b.html',version:ids[1]}])
  } finally { db.close() }
  assert.deepEqual(await fs.readdir(path.join(work,'raw-blobs')),[hash])
  assert.equal((await fs.stat(path.join(work,'raw-blobs',hash))).mode & 0o777,0o600)
  const handoff = path.join(dir,'incoming.part')
  await fs.writeFile(handoff,raw)
  await assert.rejects(ws.storeRawBlobFromFile(handoff,'0'.repeat(64)),/原包校验失败/)
  await ws.storeRawBlobFromFile(handoff,hash)
  assert.deepEqual(await fs.readdir(path.join(work,'raw-blobs')),[hash])

  const virtual = Buffer.from('<title>虚拟文件</title>')
  const virtualHash = sha256(virtual)
  const entry = await ws.resolveRawDemo({id:fixture().demoKey,originalFileName:'virtual.html',rawFileSha256:virtualHash,
    selectedEntryId:'virtual.html',entryPath:'virtual.html'},dir,(file,limit) => {
    assert.equal(file,path.join(dir,'raw-demos',virtualHash,'virtual.html'))
    assert.equal(limit,128 * MiB)
    return virtual
  })
  assert.equal(entry.entryId,'virtual.html')
  assert.equal(ws.hasRawBlob(virtualHash),true)
})

test('130 MiB 的内层 Demo ZIP 可导入，未授权大成员与原包 SHA/CRC 错误在解包时被拒绝',async t => {
  const {dir,work,archive,ws} = await library(t)
  const entry = {selectedEntryId:'chosen',entryPath:'场景 包/index.html'}
  const source = path.join(dir,'source.zip')
  const asset = zeroAsset(65)
  await writeStoreZip(source,[
    ['catalog.json',JSON.stringify([{id:entry.selectedEntryId,htmlPath:entry.entryPath}])],
    [entry.entryPath,'<title>大包</title>'],['assets/a.bin',asset],['assets/b.bin',asset]
  ])
  const raw = await fileMember(source)
  assert.ok(raw.size > 128 * MiB)
  const name = '场景 包.ZIP', key = 'raw-demos/' + raw.hash + '/' + name
  const item = fixture(), members = sessionMembers([item],name,raw.hash,[entry])
  const file = path.join(dir,'large.drsession')
  await writeStoreZip(file,[[key,raw],...members])
  const stats = await archive.importSource(file)
  assert.equal(stats.imported,1,JSON.stringify(stats))
  assert.equal((await fs.stat(path.join(work,'raw-blobs',raw.hash))).size,raw.size)
  const [demo] = (await archive.open(item.id)).demos
  assert.equal(demo.entryId,entry.selectedEntryId)
  const pack = await ws.openPack(demo.versionId)
  try { assert.equal(pack.entries[0].path,entry.entryPath) }
  finally { await pack.dispose() }

  const denied = path.join(dir,'denied.drsession')
  await writeStoreZip(denied,[[key.replace(name,'unreferenced.zip'),raw],...members])
  await assert.rejects(withSessionPackage(denied,() => assert.fail('consume ran')),/超过 128 MiB.*unreferenced/)
  const oversizedDemo = path.join(dir,'oversized-demo.zip')
  await fs.rename(denied,oversizedDemo)
  await assert.rejects(importDemo(oversizedDemo),/超过 128 MiB.*unreferenced/)
  const bad = path.join(dir,'bad.drsession')
  const invalid = bundle({...item,rawHash:'0'.repeat(64)})
  await fs.writeFile(bad,invalid)
  await assert.rejects(withSessionPackage(bad,() => assert.fail('consume ran')),/原包校验失败/)
  const corrupt = zipFixture([...members,['extra.txt','intact-marker']])
  corrupt[corrupt.indexOf('intact-marker')] ^= 1
  await fs.writeFile(bad,corrupt)
  await assert.rejects(withSessionPackage(bad,() => assert.fail('consume ran')),/ZIP 资源校验失败/)
})

test('多场共用同一原包路径只计一次读取预算，重传按场次幂等',async t => {
  const {dir,work,ws,archive} = await library(t)
  const name = 'multi.zip'
  const bytes = zipFixture([['a.html','<title>甲</title>'],['b.html','<title>乙</title>']])
  const hash = sha256(bytes), file = path.join(dir,'multi.drsession')
  const items = [fixture(),fixture()]
  const entries = ['a.html','b.html'].map(name => ({selectedEntryId:name,entryPath:name}))
  const charges = []
  const resolve = ws.resolveRawDemo
  ws.resolveRawDemo = (raw,start,read,options) => resolve(raw,start,read,{...options,charge(size) {
    charges.push(size)
    options.charge(size)
  }})
  await fs.writeFile(file,zipFixture([...sessionMembers(items,name,hash,entries),['raw-demos/' + hash + '/' + name,bytes]]))
  const first = await archive.importSource(file)
  assert.equal(first.imported,2)
  assert.equal(first.failed,0)
  assert.deepEqual(first.mobileIds,items.map(item => item.id))
  const second = await archive.importSource(file)
  assert.equal(second.skipped,2)
  assert.equal(second.failed,0)
  assert.deepEqual(charges,[bytes.length])
  assert.deepEqual(await fs.readdir(path.join(work,'raw-blobs')),[hash])
  const demos = await Promise.all(items.map(async ({id}) => (await archive.open(id)).demos[0]))
  assert.equal(demos[0].versionId,demos[1].versionId)
  assert.deepEqual(demos.map(demo => demo.entryId),entries.map(entry => entry.selectedEntryId))
})

test('共享入口发现保留 BOM、清单优先级、Unicode 和入口校验语义',async t => {
  const {dir} = await library(t)
  const discoverySource = await fs.readFile(path.join(root,'shared/demo-discovery.js'),'utf8')
  const context = vm.createContext({})
  vm.runInContext(discoverySource,context)
  const page = '中文 空格/场景.html'
  const rootPage = ['index.html','<title>首页</title>']
  const nestedPage = [page,'<title>场景</title>']
  const nestedManifest = ['中文 空格/catalog.json',JSON.stringify([{id:'nested',htmlPath:'场景.html'}])]
  const demo = ['demo.json',JSON.stringify({id:'demo',htmlPath:'index.html'})]
  const catalog = ids => ['catalog.json','\uFEFF' + JSON.stringify(ids.map(id => ({id,htmlPath:'./' + page})))]
  const file = path.join(dir,'parity.zip')
  async function both(files, expected) {
    await fs.writeFile(file,zipFixture(files))
    const records = new Map(files.map(([name,content]) => [name,{size:Buffer.byteLength(content),content}]))
    const discovered = context.StudioDemoDiscovery.discover({files:records,load:record => record.content},
      name => /<title>(.*?)<\/title>/.exec(records.get(name).content)?.[1] || '')
    if (expected instanceof RegExp) {
      await Promise.all([assert.rejects(discovered,expected),assert.rejects(importDemo(file),expected)])
      return
    }
    const pack = await importDemo(file)
    try {
      assert.deepEqual(JSON.parse(JSON.stringify(await discovered)),pack.entries)
      assert.deepEqual(pack.entries.map(entry => entry.id),expected)
    } finally { await pack.dispose() }
  }
  await both([rootPage,nestedPage,nestedManifest],['index.html',page])
  await both([rootPage,nestedPage,nestedManifest,demo,catalog(['catalog'])],['catalog'])
  await both([rootPage,nestedPage,catalog(['duplicate','duplicate'])],/重复的场景 ID/)
  await both([rootPage,catalog(['missing'])],/清单中的 HTML 入口缺失/)
})

test('Harmony 生成目录逐字节核验，空白 VM 的 HTML 准入与桌面一致',async t => {
  const {dir} = await library(t)
  assert.match(execFileSync(process.execPath,[path.join(root,'scripts/sync-harmony-shared.cjs'),'--check'],{encoding:'utf8'}),/verified \(7 files\)/)
  const {files} = JSON.parse(await fs.readFile(path.join(generated,'manifest.json'),'utf8'))
  assert.deepEqual(files.map(file => file.name),['demo-discovery.js','demo-mime.json','harmony-bridge.js','html-admission.js','recorder-core.js','session-format.js'])
  for (const {name,size,sha256:digest} of files) {
    const bytes = await fs.readFile(path.join(generated,name))
    assert.equal(bytes.length,size)
    assert.equal(sha256(bytes),digest)
  }
  const sandbox = vm.createContext({})
  assert.equal(vm.runInContext('[typeof URL,typeof require,typeof process,typeof Buffer].join(",")',sandbox),
    'undefined,undefined,undefined,undefined')
  vm.runInContext(await fs.readFile(path.join(generated,'html-admission.js'),'utf8'),sandbox)
  const {inspectHtmlContent,findInjectionOffset} = sandbox.StudioHtmlAdmission
  const entry = '目录/入口.html'
  const assets = new Map([['资产 部分/my demo.js','/* demo */'],['资产 部分/theme.css','body{}'],['资产 部分/图.png','image']])
  const valid = '<!doctype html><!-- <head> --><html><head><title>  测试 &amp; Demo </title>' +
    '<template><base href="https://ignored.example/"><script src="remote.js"></script></template>' +
    '<noscript><link rel="stylesheet" href="not-loaded.css"><img src="not-loaded.png"></noscript>' +
    '<base href="../资产%20部分/"><base href="https://second.example/">' +
    '<script src="my%20demo.js?v=1"></script><link rel="stylesheet" href="/资产%20部分/theme.css">' +
    '<img src="图.png"><img loading="lazy" src="not-loaded.png"></head>'
  const file = path.join(dir,'admission.zip')
  for (const [html,result] of [
    [valid,'测试 & Demo'],
    ['<script type="module" src="//cdn.example/bundle.mjs"></script>',/外部脚本.*cdn\.example/],
    ['<base href="https://cdn.example/"><script src="bundle.mjs"></script>',/外部脚本.*cdn\.example/],
    ['<link rel="stylesheet" href="https://cdn.example/theme.css">',/外部样式表.*cdn\.example/],
    ['<link rel="stylesheet" href="missing.css">',/缺少样式表.*missing\.css/],
    ['<img src="missing.png">',/缺少图片.*missing\.png/],
  ]) {
    await fs.writeFile(file,zipFixture([[entry,html],...assets]))
    const candidate = inspectHtmlContent(entry,html,key => assets.has(key))
    const desktop = importDemo(file)
    if (result instanceof RegExp) {
      const messages = await Promise.all([candidate,desktop].map(promise => promise.then(() => assert.fail('admitted'),error => error.message)))
      assert.match(messages[0],result)
      assert.equal(...messages)
    } else {
      const pack = await desktop
      try {
        assert.equal(await candidate,result)
        assert.equal(pack.entries[0].title,result)
      } finally { await pack.dispose() }
    }
    const offset = findInjectionOffset(html)
    assert.equal(html.slice(0,offset) + 'MARK' + html.slice(offset),injectRecorderScripts(html,'MARK'))
  }
  assert.equal(findInjectionOffset(valid),valid.indexOf('<head><title>') + '<head>'.length)
})
