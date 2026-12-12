import fs from '@ohos.file.fs';
import hash from '@ohos.file.hash';
import fileUri from '@ohos.file.fileuri';
import picker from '@ohos.file.picker';
import util from '@ohos.util';
import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { CHUNK, MiB, copyFd, decode, ensure, exactBuffer, fresh, mkdir, safePath, shaHex, uuid, writeAt } from '../archive/Binary';
import { ImportProgress, ProgressListener, yieldToUI } from './ImportProgress';
import { Asset, unpack } from '../archive/SafeZipReader';
import { Demo, SessionJournal } from '../journal/SessionJournal';

interface Entry { id: string; title: string; path: string; surface?: string; }
export class Admission {
  controller: webview.WebviewController = new webview.WebviewController();
  ready: boolean = false;
  private paths: Map<string,string> = new Map();
  private assets: Asset[] = [];
  private entries: Entry[] = [];
  private resolve?: (entries: Entry[]) => void;
  private reject?: (error: Error) => void;
  private token: string = '';
  private progress?: ImportProgress;
  private entryIndex: number = 0;
  private entryCount: number = 1;
  private entrySize: number = 0;
  progressEntry(token: string, index: number, count: number, path: string): void {
    if (!this.token || token !== this.token) return;
    this.entryIndex=index; this.entryCount=count;
    const local=this.paths.get(path);
    this.entrySize=local ? fs.statSync(local).size : 0;
    this.progress?.checking(index,count,path);
  }
  async initialize(context: common.UIAbilityContext): Promise<void> {
    this.ready=false;
    for (const path of ['studio/demo-discovery.js','studio/html-admission.js','admission.js'])
      await this.controller.runJavaScript(decode(await context.resourceManager.getRawFileContent(path)));
    const result=await this.controller.runJavaScript("typeof inspect==='function' && typeof StudioDemoDiscovery==='object' && typeof StudioHtmlAdmission==='object'");
    ensure(result==='true','无法加载离线导入检查器。');
    this.ready=true;
  }
  // This object is mounted only in the packaged admission document. A Demo Web has no proxy.
  list(token: string, index: number): string {
    ensure(token === this.token && Number.isSafeInteger(index) && index >= 0,'导入请求失效。');
    return JSON.stringify(this.assets.slice(index,index+32));
  }
  chunk(token: string, key: string, offset: number): string {
    const path = this.paths.get(key);
    ensure(token === this.token && !!path && Number.isSafeInteger(offset) && offset >= 0,'文件不在导入清单中。');
    const f=fs.openSync(path!,fs.OpenMode.READ_ONLY);
    try {
      const bytes=new ArrayBuffer(CHUNK);
      const count=fs.readSync(f.fd,bytes,{offset});
      if (this.entrySize > CHUNK && this.progress) {
        const fraction=Math.min(1,(offset+count)/this.entrySize);
        this.progress.checking(this.entryIndex+fraction,this.entryCount,key+' · '+Math.floor(100*fraction)+'%');
      }
      return new util.Base64Helper().encodeToStringSync(new Uint8Array(bytes,0,count));
    } finally { fs.closeSync(f); }
  }
  entry(token: string, data: string): void {
    if (token === this.token) this.entries.push(JSON.parse(data) as Entry);
  }
  done(token: string, message: string): void {
    if (token !== this.token) return;
    if (message) this.reject?.(new Error(message)); else this.resolve?.(this.entries);
  }
  exited(): void {
    this.ready=false;
    this.reject?.(new Error('导入检查进程已退出，请重新打开准备页。'));
  }
  async inspect(assets: Asset[], paths: Map<string,string>, progress: ImportProgress): Promise<Entry[]> {
    ensure(this.ready,'导入检查器尚未就绪。');
    this.progress=progress;
    progress.checking(0,1,'');
    await yieldToUI();
    this.assets=assets; this.paths=paths; this.entries=[]; this.token=uuid();
    try {
      return await new Promise<Entry[]>((resolve,reject) => {
        this.resolve=resolve; this.reject=reject;
        this.controller.runJavaScript('void inspect('+JSON.stringify(this.token)+')').catch(reject);
      });
    } finally {
      this.progress=undefined; this.entrySize=0; this.paths=new Map(); this.assets=[]; this.entries=[]; this.token=''; this.resolve=undefined; this.reject=undefined;
    }
  }
}
export class DemoStore {
  private ctx: common.UIAbilityContext;
  private journal: SessionJournal;
  private admission: Admission;
  private listener: ProgressListener;
  private tail: Promise<void> = Promise.resolve();
  constructor(ctx: common.UIAbilityContext, journal: SessionJournal, admission: Admission, listener: ProgressListener) {
    this.listener=listener; this.ctx=ctx; this.journal=journal; this.admission=admission;
  }
  async select(): Promise<string> {
    const p=new picker.DocumentViewPicker(this.ctx);
    const uris=await p.select({maxSelectNumber:1,fileSuffixFilters:['HTML / ZIP|.html,.htm,.zip']});
    return uris.length?await this.import(uris[0]):'';
  }
  import(uri: string): Promise<string> {
    const work=this.tail.then(() => this.receive(uri));
    this.tail=work.then(() => {},() => {});
    return work;
  }
  private cacheRoot(): string { return this.ctx.filesDir+'/unpacked/v2'; }

  private async writeIndex(dir: string, assets: Asset[]): Promise<void> {
    const index=dir+'.'+uuid()+'.part';
    try {
      const f=fs.openSync(index,fresh);
      try {
        await writeAt(f.fd,0,exactBuffer(new util.TextEncoder().encodeInto(JSON.stringify(assets))));
        fs.fsyncSync(f.fd);
      } finally { fs.closeSync(f); }
      fs.renameSync(index,dir+'.json');
    } finally { if (fs.accessSync(index)) fs.unlinkSync(index); }
  }

  async paths(d: Demo): Promise<Map<string,string>> {
    const result=new Map<string,string>();
    const blob=this.ctx.filesDir+'/raw-blobs/'+d.rawFileSha256;
    if (!/\.zip$/i.test(d.originalFileName)) result.set(d.entryPath,blob);
    else {
      const parent=this.cacheRoot(), dir=parent+'/'+d.rawFileSha256;
      let assets: Asset[];
      if (fs.accessSync(dir) && fs.accessSync(dir+'.json')) {
        assets=JSON.parse(fs.readTextSync(dir+'.json'));
      } else {
        // Upgrade old imports from the retained, byte-identical original ZIP.
        assets=await unpack(blob,parent,d.rawFileSha256,new ImportProgress(this.listener));
        await this.writeIndex(dir,assets);
      }
      for (const a of assets) result.set(a.path,dir+'/'+a.path);
      ensure(result.has(d.entryPath),'旧入口与原包目录不一致，请回到访谈准备页重新导入原包并选择入口。');
    }
    return result;
  }
  private async receive(uri: string): Promise<string> {
    ensure(uri.startsWith('file://'),'请选择系统文件 URI。');
    const name=safePath(new fileUri.FileUri(uri).name);
    ensure(!name.includes('/') && !name.startsWith('.') && name.length <= 240 && /\.(?:zip|html?)$/i.test(name),'请选择 HTML、HTM 或 ZIP 文件。');
    const root=this.ctx.filesDir, blobs=root+'/raw-blobs', unpacked=this.cacheRoot(), zip=/\.zip$/i.test(name);
    mkdir(blobs);
    const part=blobs+'/'+uuid()+'.part', h=hash.createHash('sha256');
    const progress=new ImportProgress(this.listener);
    let createdBlob=false, createdDir=false, blob='', dir='';
    try {
      const input=fs.openSync(uri,fs.OpenMode.READ_ONLY);
      let size=0;
      try {
        const total=fs.statSync(input.fd).size;
        await progress.reading(0,total);
        const out=fs.openSync(part,fresh);
        try { size=await copyFd(input.fd,out.fd,(zip?512:128)*MiB,h,done => progress.reading(done,total)); fs.fsyncSync(out.fd); }
        finally { fs.closeSync(out); }
      } finally { fs.closeSync(input); }
      const digest=shaHex(h);
      blob=blobs+'/'+digest;
      if (!fs.accessSync(blob)) { fs.renameSync(part,blob); createdBlob=true; }
      dir=unpacked+'/'+digest;
      const existed=fs.accessSync(dir);
      const assets: Asset[]=zip ? await unpack(blob,unpacked,digest,progress) : [{path:name,size:size}];
      createdDir=zip && !existed;
      const paths=new Map<string,string>();
      for (const a of assets) paths.set(a.path,zip ? dir+'/'+a.path : blob);
      const entries=await this.admission.inspect(assets,paths,progress);
      const importedAt=Date.now();
      const demos: Demo[]=entries.map((e): Demo => ({id:uuid(),originalFileName:name,rawFileSha256:digest,
        selectedEntryId:e.id,entryPath:e.path,title:e.title,surface:e.surface,importedAt:importedAt}));
      await progress.writing();
      if (zip && !fs.accessSync(dir+'.json')) await this.writeIndex(dir,assets);
      return await this.journal.saveDemos(demos);
    } catch (error) {
      if (createdDir && fs.accessSync(dir)) fs.rmdirSync(dir);
      if (createdDir && fs.accessSync(dir+'.json')) fs.unlinkSync(dir+'.json');
      if (createdBlob && fs.accessSync(blob)) fs.unlinkSync(blob);
      throw error as Error;
    } finally { if (fs.accessSync(part)) fs.unlinkSync(part); }
  }
}
