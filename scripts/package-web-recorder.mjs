import {readFile,writeFile,mkdir,rename,mkdtemp,rm} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import {zip} from '../web-recorder/unpacked/archive.js'
import {autoManifest,singleTabManifest} from '../web-recorder/variants.js'

const root=fileURLToPath(new URL('../',import.meta.url))
const src=path.join(root,'web-recorder/unpacked')
const names=['manifest.json','common.js','engine.js','engine.html','content.js','worker.js','db.js','compress.js','png.js','tabs.js',
  'sites.js','tldts.js','tldts-LICENSE.txt',
  'archive.js','popup.html','popup.js','review.html','review.js','selection.js','style.css','icon16.png','icon32.png','icon48.png','icon128.png']
const manifest=JSON.parse(await readFile(path.join(src,'manifest.json'),'utf8'))
const out=path.join(root,'dist','web-recorder-'+manifest.version)
await mkdir(out,{recursive:true})
for (const file of names.filter(name=>name.endsWith('.js'))) execFileSync(process.execPath,['--check',path.join(src,file)])
await pack('',manifest)
await pack('Auto-',autoManifest(manifest))
await pack('Single-',singleTabManifest(manifest))
async function pack(variant,config) {
  const name='Web-Recorder-'+variant+manifest.version
  const stage=await mkdtemp(path.join(out,'.pack-'))
  try {
    const entries=[]
    for (const file of names) {
      const data=file==='manifest.json' && variant ? JSON.stringify(config,null,2)+'\n' : await readFile(path.join(src,file))
      entries.push([name+'/'+file,new Blob([data])])
    }
    entries.push([name+'/README.md',new Blob([await readFile(path.join(src,'../README.md'))])])
    const bytes=Buffer.from(await (await zip(entries)).arrayBuffer())
    const archive=path.join(stage,name+'.zip')
    await writeFile(archive,bytes)
    execFileSync('unzip',['-tqq',archive])
    for (const [member,blob] of entries) {
      const read=execFileSync('unzip',['-p',archive,member])
      if (!read.equals(Buffer.from(await blob.arrayBuffer()))) throw Error('ZIP 校验失败 '+member)
    }
    const dest=path.join(out,name+'.zip')
    await rename(archive,dest)
    console.log(dest,entries.length+' files',createHash('sha256').update(bytes).digest('hex'))
  } finally {await rm(stage,{recursive:true,force:true})}
}
