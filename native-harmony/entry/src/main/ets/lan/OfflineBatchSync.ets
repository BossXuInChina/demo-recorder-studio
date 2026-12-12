import fs from '@ohos.file.fs';
import hash from '@ohos.file.hash';
import { ensure, exactBuffer, shaHex, utf8, MiB } from '../archive/Binary';
import { Session, SessionJournal } from '../journal/SessionJournal';
import { documentHeader, documentRows } from '../journal/SessionFormat';
import { LanClient } from './LanClient';
import { RawRef, Receipt, SnapshotRef } from './Protocol';

export function snapshotRefs(s:Session):SnapshotRef[] {
  return s.demos.filter(d=>!!d.versionId).map((d):SnapshotRef=>({id:d.id,alias:d.title,versionId:d.versionId!,entryId:d.selectedEntryId,surface:d.surface}));
}
export async function writeDocument(db:SessionJournal,s:Session,trace:boolean,write:(part:string)=>Promise<void>):Promise<void> {
  await write(documentHeader(s,trace) as string);
  let seq=0,first=true;
  while (seq<s.seq) {
    const rows=db.rows(s.id,seq);
    ensure(rows.length>0,'录制日志不完整。');
    for (const row of rows) ensure(row.seq===++seq,'步骤序号不连续。');
    const chunk=documentRows(s,rows,trace) as string;
    if (chunk) { await write((first?'':',')+chunk); first=false; }
  }
  await write(trace?'],"interruptions":'+JSON.stringify(db.pauses(s.id))+'}':']}');
}
export async function sessionDocument(db:SessionJournal,s:Session,trace:boolean,digest:boolean):Promise<string> {
  const h=hash.createHash('sha256'), parts:string[]=[];
  let size=0;
  await writeDocument(db,s,trace,async(part:string)=>{
    const bytes=utf8(part); size+=bytes.byteLength;
    ensure(size<=40*MiB,'场次文档超出局域网提交上限，请导出文件。');
    if (digest) h.update(exactBuffer(bytes)); else parts.push(part);
  });
  return digest?shaHex(h):parts.join('');
}

interface Spec { id:string; title:string; count:number; roomId?:string|null; digest:string; traceDigest:string; rawDemos:RawRef[]; demos:SnapshotRef[]; }
interface PrepareBody { sessions:Spec[]; }
interface CommitBody { title:string; digest:string; traceDigest:string; rawDemos:RawRef[]; report:Object; trace:Object; }
interface Status { id:string; status:string; error?:string; receipt?:Receipt; }
interface Missing { sha256:string; maxSize:number; }
interface Batch { batchId:string; sessions:Status[]; missingRaw:Missing[]; }
export class OfflineBatchSync {
  private db:SessionJournal;
  private client:LanClient;
  private mac:string;
  private files:string;
  private progress:(stage:string,percent:number)=>void;
  constructor(db:SessionJournal,client:LanClient,mac:string,files:string,progress:(stage:string,percent:number)=>void) {
    this.db=db; this.client=client; this.mac=mac; this.files=files; this.progress=progress;
  }
  private async spec(s:Session):Promise<Spec> {
    const raw=s.demos.filter(d=>!d.versionId).map((d):RawRef=>({id:d.id,originalFileName:d.originalFileName,rawFileSha256:d.rawFileSha256,
      selectedEntryId:d.selectedEntryId,entryPath:d.entryPath,size:fs.statSync(this.files+'/raw-blobs/'+d.rawFileSha256).size}));
    return {id:s.id,title:s.title,count:s.seq,rawDemos:raw,demos:snapshotRefs(s),roomId:s.roomId,digest:await sessionDocument(this.db,s,false,true),traceDigest:await sessionDocument(this.db,s,true,true)};
  }
  async run(items:Session[]):Promise<void> {
    const errors:string[]=[];
    for (let offset=0;offset<items.length;offset+=100) {
      this.progress('正在校验 Mac 缓存…',0);
      const specs:Spec[]=[];
      for (const s of items.slice(offset,offset+100)) {
        try {
          ensure(s.endedAt>0 && !!s.device && (!s.macId || s.macId===this.mac),'此场次未封存或属于另一台 Mac。');
          specs.push(await this.spec(s));
        } catch (e) { errors.push(s.title+' · '+(e as Error).message); }
      }
      if (!specs.length) continue;
      const batch=await this.client.json<Batch>('/api/native/batches/prepare',{sessions:specs} as PrepareBody);
      ensure(/^[a-f0-9-]{36}$/.test(batch.batchId),'Mac 批次编号无效。');
      const base='/api/native/batches/'+batch.batchId,failed=new Set<string>();
      for (let i=0;i<batch.missingRaw.length;i++) {
        const raw=batch.missingRaw[i];
        ensure(specs.some(s=>s.rawDemos.some(d=>d.rawFileSha256===raw.sha256 && d.size===raw.maxSize)),'Mac 请求了清单外的原包。');
        const show=(n:number)=>this.progress('正在上传原包 '+(i+1)+'/'+batch.missingRaw.length+' ('+n+'%)',n);
        try { show(0); await this.client.upload(base+'/raw/'+raw.sha256,this.files+'/raw-blobs/'+raw.sha256,show); }
        catch(e) { failed.add(raw.sha256); errors.push((e as Error).message); }
      }
      for (let i=0;i<specs.length;i++) {
        const spec=specs[i],s=this.db.get(spec.id);
        try {
          this.progress('正在入库场次 '+(i+1)+'/'+specs.length,Math.floor(i*100/specs.length));
          const status=batch.sessions.find(v=>v.id===s.id);
          ensure(!!status && status.status!=='conflict',status?.error||'Mac 场次清单不符。');
          await this.db.sync(s.id,this.mac,'syncing');
          let receipt=status!.receipt;
          if (status!.status==='pending') {
            ensure(!spec.rawDemos.some(d=>failed.has(d.rawFileSha256)),'本场所需原包未上传。');
            receipt=await this.client.json<Receipt>(base+'/sessions/'+s.id+'/commit',{title:s.title,digest:spec.digest,traceDigest:spec.traceDigest,rawDemos:spec.rawDemos,
              report:JSON.parse(await sessionDocument(this.db,s,false,false)),trace:JSON.parse(await sessionDocument(this.db,s,true,false))} as CommitBody);
          }
          ensure(receipt?.committed===true && receipt.id===s.id && receipt.count===s.seq && receipt.digest===spec.digest && receipt.traceDigest===spec.traceDigest,'Mac 收据校验失败。');
          await this.db.sync(s.id,this.mac,'synced',receipt);
        } catch (e) { await this.db.sync(s.id,this.mac,'local'); errors.push(s.title+' · '+(e as Error).message); }
      }
    }
    if (errors.length) throw Error(errors.join('\n'));
  }
}
