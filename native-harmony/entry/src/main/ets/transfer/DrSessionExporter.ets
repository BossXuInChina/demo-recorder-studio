import { writeDocument, snapshotRefs } from '../lan/OfflineBatchSync';
import { SnapshotRef, Room } from '../lan/Protocol';
import fs from '@ohos.file.fs';
import hash from '@ohos.file.hash';
import picker from '@ohos.file.picker';
import fileUri from '@ohos.file.fileuri';
import systemShare from '@hms.collaboration.systemShare';
import { common } from '@kit.AbilityKit';
import { copyFd, ensure, exactBuffer, fresh, mkdir, shaHex, utf8, uuid } from '../archive/Binary';
import { StreamingStoreZipWriter } from '../archive/StreamingStoreZipWriter';
import { Demo, Session, SessionJournal } from '../journal/SessionJournal';

interface RawDemo { id:string; originalFileName:string; rawFileSha256:string; selectedEntryId:string; entryPath:string; }
function reference(d: Demo): RawDemo {
  return {id:d.id,originalFileName:d.originalFileName,rawFileSha256:d.rawFileSha256,selectedEntryId:d.selectedEntryId,entryPath:d.entryPath};
}
interface ArchiveItem {
  id: string; folder: string; title: string; roomId: string|null; provenance: string;
  demos: SnapshotRef[]; rawDemos: RawDemo[]; digest: string; traceDigest: string;
}
export class DrSessionExporter {
  private ctx: common.UIAbilityContext;
  private db: SessionJournal;
  constructor(ctx: common.UIAbilityContext, db: SessionJournal) { this.ctx=ctx; this.db=db; }
  private async document(zip: StreamingStoreZipWriter, s: Session, trace: boolean): Promise<string> {
    const h=hash.createHash('sha256');
    const name=trace?'mobile-trace.json':'session.json';
    await zip.document('sessions/recording/'+name,async emit => {
      const write=async (value: string): Promise<void> => {
        const bytes=utf8(value); h.update(exactBuffer(bytes)); await emit(bytes);
      };
      await writeDocument(this.db,s,trace,write);
    });
    return shaHex(h);
  }
  private path(s: Session): string {
    const root=this.ctx.cacheDir+'/exports'; mkdir(root);
    return root+'/'+s.title.replace(/[\\/:*?"<>|]/g,'_').slice(0,40)+'-'+s.id+'.drsession';
  }
  async remove(s: Session): Promise<void> {
    const dest=this.path(s);
    if (fs.accessSync(dest)) fs.unlinkSync(dest);
    await this.db.remove(s.id);
  }
  private async build(id: string): Promise<string> {
    const s=this.db.get(id);
    ensure(s.endedAt>0 && !!s.device,'请先封存具备设备视口记录的场次。');
    const dest=this.path(s);
    const part=dest+'.'+uuid()+'.part';
    try {
      const f=fs.openSync(part,fresh);
      try {
        const zip=new StreamingStoreZipWriter(f.fd);
        const report=await this.document(zip,s,false), trace=await this.document(zip,s,true);
        const members=new Set<string>();
        for (const d of s.demos.filter(d=>!d.versionId)) {
          const key='raw-demos/'+d.rawFileSha256+'/'+d.originalFileName;
          if (members.has(key)) continue;
          await zip.file(key,this.ctx.filesDir+'/raw-blobs/'+d.rawFileSha256);
          members.add(key);
        }
        const raw: RawDemo[]=s.demos.filter(d=>!d.versionId).map(reference);
        const empty: string[]=[];
        const item: ArchiveItem={id:s.id,folder:'recording',title:s.title,roomId:s.roomId||null,provenance:'recorded',demos:snapshotRefs(s),rawDemos:raw,digest:report,traceDigest:trace};
        const rooms:Room[]=[];
        if (s.roomId) { ensure(s.room?.id===s.roomId,'场次缺少对应的作战室。'); rooms.push(s.room!); }
        const manifest=JSON.stringify({format:'demo-recorder-studio',version:1,mobileExtensionVersion:1,versions:empty,rooms:rooms,
          sessions:[item]});
        await zip.bytes('studio-archive.json',utf8(manifest));
        await zip.finish();
      } finally { fs.closeSync(f); }
      fs.renameSync(part,dest);
      return dest;
    } finally { if (fs.accessSync(part)) fs.unlinkSync(part); }
  }
  async share(id: string): Promise<void> {
    const path=await this.build(id);
    const data=new systemShare.SharedData({utd:'general.file',uri:fileUri.getUriFromPath(path),title:this.db.get(id).title});
    await new systemShare.ShareController(data).show(this.ctx,{selectionMode:systemShare.SelectionMode.SINGLE});
  }
  async save(id: string): Promise<void> {
    const path=await this.build(id);
    const uris=await new picker.DocumentViewPicker(this.ctx).save({newFileNames:[path.slice(path.lastIndexOf('/')+1)]});
    if (!uris.length) return;
    const input=fs.openSync(path,fs.OpenMode.READ_ONLY);
    try {
      const output=fs.openSync(uris[0],fs.OpenMode.WRITE_ONLY|fs.OpenMode.TRUNC);
      try { await copyFd(input.fd,output.fd,0xffffffff); fs.fsyncSync(output.fd); } finally { fs.closeSync(output); }
    } finally { fs.closeSync(input); }
  }
}
