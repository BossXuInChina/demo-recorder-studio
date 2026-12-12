import fs from '@ohos.file.fs';
import hash from '@ohos.file.hash';
import { LanClient } from './LanClient';
import { ensure, mkdir, safePath, MiB, uuid, fresh, writeAt, shaHex, utf8, exactBuffer } from '../archive/Binary';
import { Demo } from '../journal/SessionJournal';
import { SnapshotRef } from './Protocol';
interface Entry { id:string; title:string; path:string; surface?:string; }
interface FrozenFile { path:string; size:number; hash:string; }
interface FrozenManifest { format:number; entries:Entry[]; files:FrozenFile[]; }
interface FileInfo { path:string; size:number; sha256:string; }
interface Manifest { versionId:string; totalSize:number; entries:Entry[]; files:FileInfo[]; }
export class SnapshotCache {
  private manifests:Map<string,Manifest>=new Map();
  private ready:Set<string>=new Set();
  private jobs:Map<string,Promise<string>>=new Map();
  private filling:Map<string,Promise<void>>=new Map();
  private root:string;
  private client:LanClient;
  private update:()=>void;
  constructor(root:string,client:LanClient,update:()=>void) { this.root=root; this.client=client; this.update=update; mkdir(root); mkdir(root+'/.index'); }
  complete(id:string):boolean { return !!this.manifests.get(id)?.files.every(f=>this.ready.has(id+'/'+f.path)); }
  private verify(id:string,m:Manifest):void {
    ensure(m.versionId===id && m.files.length>0 && m.files.length<=12000,'快照清单无效。');
    let total=0; const paths=new Set<string>();
    for (const f of m.files) {
      ensure(safePath(f.path)===f.path && !paths.has(f.path) && Number.isInteger(f.size) && f.size>=0 && f.size<=128*MiB && /^[a-f0-9]{64}$/.test(f.sha256),'快照资源清单无效。');
      total+=f.size; paths.add(f.path);
    }
    const frozen:FrozenManifest={format:1,entries:m.entries,files:m.files.map((f):FrozenFile=>({path:f.path,size:f.size,hash:f.sha256}))};
    const digest=hash.createHash('sha256'); digest.update(exactBuffer(utf8(JSON.stringify(frozen))));
    ensure(shaHex(digest)===id,'快照版本与清单摘要不符。');
    ensure(total===m.totalSize && total<=1024*MiB && m.entries.every(e=>paths.has(e.path)),'快照长度或入口无效。');
  }
  private async manifest(id:string):Promise<Manifest> {
    ensure(/^[a-f0-9]{64}$/.test(id),'快照编号无效。');
    const old=this.manifests.get(id); if (old) return old;
    const index=this.root+'/.index/'+id;
    let m:Manifest;
    if (fs.accessSync(index)) m=JSON.parse(fs.readTextSync(index)) as Manifest;
    else {
      m=await this.client.json<Manifest>('/api/native/snapshots/'+id+'/manifest');
      this.verify(id,m);
      const part=index+'.'+uuid(); const fd=fs.openSync(part,fresh);
      try { fs.writeSync(fd.fd,JSON.stringify(m)); fs.fsyncSync(fd.fd); } finally { fs.closeSync(fd); }
      fs.renameSync(part,index);
    }
    this.verify(id,m); this.manifests.set(id,m); return m;
  }
  private async file(id:string,f:FileInfo):Promise<string> {
    const key=id+'/'+f.path,dest=this.root+'/'+key;
    if (this.ready.has(key)) return dest;
    const prior=this.jobs.get(key); if (prior) return prior;
    const job=this.obtain(id,f,dest); this.jobs.set(key,job);
    try { await job; this.ready.add(key); return dest; } finally { this.jobs.delete(key); }
  }
  private async obtain(id:string,f:FileInfo,dest:string):Promise<string> {
    if (fs.accessSync(dest) && fs.statSync(dest).size===f.size && (await hash.hash(dest,'sha256')).toLowerCase()===f.sha256) return dest;
    mkdir(dest.slice(0,dest.lastIndexOf('/')));
    const part=this.root+'/.index/'+uuid()+'.part',fd=fs.openSync(part,fresh);
    try {
      const req=this.client.request('/api/native/snapshots/'+id+'/files/'+f.path.split('/').map(p=>encodeURIComponent(p)).join('/'));
      let offset=0;
      req.destination=async(bytes:ArrayBuffer)=>{
        ensure(offset+bytes.byteLength<=f.size,'下载超出声明大小。');
        await writeAt(fd.fd,offset,bytes); offset+=bytes.byteLength;
      };
      await this.client.fetch(req); fs.fsyncSync(fd.fd);
      ensure(offset===f.size && (await hash.hash(part,'sha256')).toLowerCase()===f.sha256,'快照资源校验失败。');
      fs.renameSync(part,dest); return dest;
    } finally { fs.closeSync(fd); if (fs.accessSync(part)) fs.unlinkSync(part); }
  }
  async resolve(id:string,path:string):Promise<string|undefined> {
    const m=await this.manifest(id), f=m.files.find(v=>v.path===path);
    if (!f) return undefined;
    if (m.totalSize<=30*MiB) await this.background(id,m);
    return this.file(id,f);
  }
  async prepare(ref:SnapshotRef):Promise<Demo> {
    const id=ref.versionId,m=await this.manifest(id),entry=m.entries.find(e=>e.id===ref.entryId);
    ensure(!!entry,'Mac 快照中没有对应入口。');
    const job=this.background(id,m);
    if (m.totalSize<=30*MiB) await job; else job?.catch((e:Error)=>console.warn('快照未补全 '+e.message));
    return {id:ref.id,title:ref.alias,originalFileName:ref.alias,rawFileSha256:'',versionId:id,selectedEntryId:ref.entryId,
      entryPath:entry!.path,surface:ref.surface,importedAt:0};
  }
  private background(id:string,m:Manifest):Promise<void>|undefined {
    if (this.complete(id)) return undefined;
    const prior=this.filling.get(id); if (prior) return prior;
    const job=this.fill(id,m).finally(()=>{this.filling.delete(id); this.update();});
    this.filling.set(id,job); return job;
  }
  private async fill(id:string,m:Manifest):Promise<void> {
    const dest=this.root+'/'+id;
    if (m.totalSize<=30*MiB && !fs.accessSync(dest)) {
      const stage=this.root+'/.index/'+uuid(); mkdir(stage);
      try {
        for (const f of m.files) await this.obtain(id,f,stage+'/'+f.path);
        if (!fs.accessSync(dest)) {
          fs.renameSync(stage,dest);
          for (const f of m.files) this.ready.add(id+'/'+f.path);
          return;
        }
      } finally { if (fs.accessSync(stage)) fs.rmdirSync(stage); }
    }
    for (const f of m.files) await this.file(id,f);
  }
}
