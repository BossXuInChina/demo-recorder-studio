import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { Admission, DemoStore } from '../demo/DemoStore';
import { Demo, Session, SessionJournal } from '../journal/SessionJournal';
import { DemoSchemeServer } from '../web/DemoSchemeServer';
import { RecordingDocument } from '../web/RecordingDocument';
import { decode, uuid } from '../archive/Binary';
import { DrSessionExporter } from '../transfer/DrSessionExporter';
import { lifecycle } from '../entryability/Lifecycle';
import { WindowMode } from './WindowMode';
import { scanPair } from '../lan/ScanPair';
import { LanClient } from '../lan/LanClient';
import { SnapshotCache } from '../lan/SnapshotCache';
import { OfflineBatchSync } from '../lan/OfflineBatchSync';
import { LiveController, LiveHooks } from '../lan/LiveController';
import { Bootstrap, Command, LiveReply, Pairing, SnapshotRef } from '../lan/Protocol';
import { ensure } from '../archive/Binary';
import { DemoStage } from './DemoStage';

interface DemoGroup { key: string; entries: Demo[]; options: SelectOption[]; }
const ink='#302F2B', paper='#F7F5F0', accent='#875037';
@Entry
@Component
struct Index {
  @State demos: Demo[]=[];
  @State groups: DemoGroup[]=[];
  @State sessions: Session[]=[];
  @State selected: string='';
  @State title: string='';
  @State suggestion: string='H1-001';
  @State samples: boolean=false;
  @State hide: boolean=true;
  @State stage: boolean=false;
  @State menu: boolean=false;
  @State recovery: boolean=false;
  @State count: number=0;
  @State webMountKey: number=0;
  @State message: string='';
  @State busy: boolean=false;
  @State importStage: string='';
  @State importDetail: string='';
  @State importPercent: number=0;
  @State loadingDemo: boolean=false;
  @State ready: boolean=false;
  @State intakeReady: boolean=false;
  @State queue: boolean=false;
  @StorageLink('intakeError') intakeError: string='';
  @State pairedCode:string='';
  @State online:boolean=false;
  @State remote:Demo[]=[];
  @State cached:string[]=[];
  @State confirmed:number=0;
  private pair?:Pairing;
  private client?:LanClient;
  private cache?:SnapshotCache;
  private live?:LiveController;
  private boot?:Bootstrap;
  private catalogRevision:number=0;
  private ctx!: common.UIAbilityContext;
  private db!: SessionJournal;
  private store!: DemoStore;
  private exportFile!: DrSessionExporter;
  private admission: Admission=new Admission();
  private mode: WindowMode=new WindowMode();
  private doc?: RecordingDocument;
  private active: string='';
  private parent: string='';
  private core: string='';
  private bridge: string='';
  private types: Record<string,string>={};
  private backBlocked: boolean=false;
  aboutToAppear(): void { this.init().catch((e: Error) => { this.message=e.message; }); }
  private async init(): Promise<void> {
    this.ctx=this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.db=await SessionJournal.open(this.ctx);
    this.store=new DemoStore(this.ctx,this.db,this.admission,(percent,stage,detail) => {
      this.importPercent=percent; this.importStage=stage; this.importDetail=detail;
    });
    this.exportFile=new DrSessionExporter(this.ctx,this.db);
    const res=this.ctx.resourceManager;
    this.core=decode(await res.getRawFileContent('studio/recorder-core.js'));
    this.bridge=decode(await res.getRawFileContent('studio/harmony-bridge.js'));
    this.types=JSON.parse(decode(await res.getRawFileContent('studio/demo-mime.json')));
    lifecycle.consume=() => this.drainImports();
    lifecycle.visibility=(source,hidden) => {
      if (this.active) this.db.visibility(this.active,source,hidden,Date.now()).catch((e: Error) => this.doc?.fail(e.message));
    };
    lifecycle.focus=() => { if (this.active) this.mode.apply(this.hide).catch((e: Error) => this.doc?.fail(e.message)); };
    this.refresh(); this.ready=true; this.drainImports();
    this.connect(this.db.pairing());
  }
  private connect(pair?:Pairing):void {
    this.live?.stop(); this.catalogRevision++; this.live=undefined; this.client=undefined; this.cache=undefined;
    this.online=false; this.boot=undefined; this.remote=[]; this.cached=[]; this.pair=pair; this.pairedCode=pair?.deviceCode||'';
    if (!pair) return;
    const client=LanClient.paired(pair); this.client=client;
    this.cache=new SnapshotCache(this.ctx.filesDir+'/snapshots',client,()=>this.updateBadges());
    const hooks:LiveHooks={
      online:(value:boolean)=>{if (this.client===client) this.online=value;},
      confirmed:(id:string,n:number)=>{if (this.active===id) this.confirmed=n;},
      error:(msg:string)=>{if (this.client===client && this.stage && !this.menu) console.warn('Mac '+msg);},
      catalog:async(boot:Bootstrap)=>{
        if (this.client!==client) return;
        await this.db.saveCatalog(pair.macId,boot); this.showCatalog(boot);
      },
      command:(cmd:Command)=>this.remoteCommand(cmd),resume:(reply:LiveReply)=>this.reconcile(reply)
    };
    const saved=this.db.cachedCatalog(pair.macId); if (saved) this.showCatalog(saved);
    this.live=new LiveController(client,this.db,pair,hooks); this.live.connect().catch((e:Error)=>{this.message=e.message;});
  }
  private showCatalog(boot:Bootstrap):void {
    this.boot=boot;
    const revision=++this.catalogRevision,cache=this.cache!;
    this.remote=this.remote.filter(d=>boot.demos.some(r=>r.id===d.id && r.versionId===d.versionId && r.available!==false));
    const load=async():Promise<void>=>{
      const items:Demo[]=[];
      for (const ref of boot.demos.filter(r=>r.available!==false)) {
        if (revision!==this.catalogRevision) return;
        try { items.push(await cache.prepare(ref)); }
        catch(e) { if (revision===this.catalogRevision) this.message=ref.alias+' · '+(e as Error).message; }
        if (revision===this.catalogRevision) { this.remote=items.slice(); this.updateBadges(); }
      }
    };
    load().catch((e:Error)=>{this.message=e.message;});
  }
  private updateBadges():void { this.cached=this.remote.filter(d=>this.cache?.complete(d.versionId!)).map(d=>d.id); }
  private async pairMac():Promise<void> {
    const p=await scanPair(this.ctx,this.pair); await this.db.savePairing(p); this.connect(p);
  }
  private async syncItems(items:Session[]):Promise<void> {
    const sync=new OfflineBatchSync(this.db,this.client!,this.pair!.macId,this.ctx.filesDir,(label,n)=>{
      this.importStage=label; this.importPercent=n; this.importDetail='';
    });
    const pending=items.filter(s=>s.endedAt && !this.db.synced(s.id,this.pair!.macId));
    if (pending.length) await sync.run(pending);
    this.message=pending.length?'回传完成，共 '+pending.length+' 场。':'所有已封存场次均已同步。';
  }
  private async reconcile(reply:LiveReply):Promise<void> {
    const m=reply.meta,rows=reply.rows||[],prior=this.db.sessions().find(s=>s.id===m.sessionId);
    ensure(!prior || prior.macId===this.pair?.macId,'Mac 草稿与本地设备不匹配。');
    const current=m.demos.find(r=>r.id===m.demoId)!;
    const demos:Demo[]=[];
    for (const ref of m.demos) demos.push(await this.cache!.prepare(ref));
    if (!prior) await this.db.start(demos[0],m.title,m.allowSampleInputs,this.hide,m,this.pair!.macId);
    await this.db.restoreRows(m.sessionId,rows,demos,current.id,reply.interruptions||[]);
    const s=this.db.get(m.sessionId);
    if (s.endedAt || this.active && this.active!==s.id) return;
    if (this.active===s.id && prior?.demoId===s.demoId) return;
    this.active=s.id; this.parent=uuid(); this.hide=s.hideStatusBar; this.backBlocked=await this.mode.apply(this.hide);
    await this.mount(s);
    if (s.state!=='recording' || s.lost) await this.unconfirmed('已恢复 Mac 草稿，请确认本机录制尾部。',true);
  }
  private async remoteCommand(cmd:Command):Promise<string> {
    ensure(!this.busy,'本机正在处理另一项操作。');
    this.busy=true;
    try {
      if (cmd.type==='start') {
        ensure(!this.active && !cmd.sessionId,'本机已有录制。');
        const ref=this.boot?.demos.find(d=>d.id===cmd.demoId) || (!cmd.demoId?this.boot?.demos[0]:undefined);
        ensure(!!ref,'作战室未选择可用的原型。');
        const demo=await this.cache!.prepare(ref!);
        this.selected=demo.id; await this.start(demo,true); await this.doc!.whenBound(); return this.active;
      }
      const id=this.active;
      ensure(!!id && id===cmd.sessionId && !!this.db.get(id).live,'遥控指令与本机场次不匹配。');
      if (cmd.type==='flush') { await this.doc!.flush(false); await this.live!.flush(id); }
      else if (cmd.type==='stop' || cmd.type==='nextParticipant') await this.finish(cmd.type==='nextParticipant');
      else if (cmd.type==='switchDemo') { ensure(!!cmd.demoId,'缺少目标原型。'); await this.finish(false,cmd.demoId!); }
      else throw Error('未知遥控指令。');
      ensure(!this.recovery,'场次尾部等待本机确认。');
      if (cmd.type==='switchDemo' || cmd.type==='nextParticipant') await this.doc!.whenBound();
      return id;
    } finally { this.busy=false; this.refresh(); }
  }
  aboutToDisappear():void { this.live?.stop(); }
  private refresh(): void {
    this.demos=this.db.catalog(); this.sessions=this.db.sessions(); this.suggestion=this.db.nextTitle();
    const byFile=new Map<string,DemoGroup>();
    for (const d of this.demos) {
      const key=d.rawFileSha256+'/'+d.originalFileName;
      let group=byFile.get(key);
      if (!group) {
        group={key:key,entries:[],options:[]};
        byFile.set(key,group);
      }
      group.entries.push(d); group.options.push({value:d.title});
    }
    this.groups=Array.from(byFile.values());
    if (!this.selected && this.demos.length) this.selected=this.demos[0].id;
  }
  private async run(job: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy=true; this.message='';
    try { await job(); } catch (e) { this.message=(e as Error).message || String(e); }
    finally { this.importStage=''; this.busy=false; if (this.ready) this.refresh(); this.drainImports(); }
  }
  private drainImports(): void {
    if (!this.ready || !this.intakeReady || this.busy || this.stage || !lifecycle.uris.length) return;
    const uri=lifecycle.uris.shift()!;
    this.run(async () => { this.selected=await this.store.import(uri); this.queue=false; });
  }
  private async mount(s: Session): Promise<void> {
    this.doc?.destroy();
    const d=s.demos.find(v => v.id===s.demoId)!;
    const paths=d.versionId?new Map<string,string>():await this.store.paths(d);
    if (d.versionId) ensure(!!this.cache && this.pair?.macId===s.macId,'请连接录制时的 Mac。');
    this.importStage=''; this.loadingDemo=true;
    const server=new DemoSchemeServer(this.parent,paths,this.types,d.versionId?(key:string)=>this.cache!.resolve(d.versionId!,key):undefined);
    this.doc=new RecordingDocument(this.db,s,d,server,this.core,this.bridge,this.backBlocked,n => { this.count=n; if (s.live && this.online) this.live?.flush(s.id).catch((e:Error)=>{this.message=e.message;}); },
      reason => { this.loadingDemo=false; this.unconfirmed(reason,true); },
      loading => { this.loadingDemo=loading; });
    this.active=s.id; this.count=s.seq; this.confirmed=this.db.ack(s.id,s.macId||''); this.recovery=false; this.menu=false;
    this.webMountKey++; this.stage=true;
  }
  private async start(chosen?:Demo,forceLive:boolean=false): Promise<void> {
    const d=chosen || this.demos.concat(this.remote).find(v => v.id===this.selected);
    ensure(!!d,'请选择可用的录制原型。');
    if (!d) return;
    let wire:LiveReply|undefined;
    if (d.versionId) {
      if (forceLive || this.online) wire=await this.live!.start(d.id,this.boot!.roomId,this.title);
      else ensure(this.cache!.complete(d.versionId),'快照尚未缓存完成，请先连接 Mac。');
    }
    const s=await this.db.start(d,this.title,this.samples,this.hide,wire?.meta,d.versionId?this.pair?.macId:undefined,d.versionId?this.boot:undefined);
    this.active=s.id;
    try {
      this.parent=uuid(); this.backBlocked=await this.mode.apply(this.hide); await this.mount(s);
    } catch (e) {
      await this.db.state(s.id,'unconfirmed_tail',true); await this.exit(); throw e as Error;
    }
  }
  private async unconfirmed(reason: string,lost: boolean): Promise<void> {
    if (!this.active) return;
    this.menu=true; this.recovery=true; this.message=reason;
    try { await this.db.state(this.active,'unconfirmed_tail',lost); }
    catch (e) { this.message=reason+' · '+(e as Error).message; }
    this.count=this.db.get(this.active).seq;
  }
  private async finish(next: boolean, change: string='', prefix: boolean=false): Promise<void> {
    const id=this.active;
    if (!id) return;
    let nextDemo:Demo|undefined;
    if (change) {
      const s=this.db.get(id);
      ensure(change!==s.demoId,'当前正在录制此原型。');
      const ref=s.catalog?.find(v=>v.id===change);
      nextDemo=s.live?(ref?await this.cache!.prepare(ref):undefined):this.choices(s).find(v=>v.id===change);
      ensure(!!nextDemo,'目标原型不在本场目录。');
    }
    try {
      if (!prefix) { await this.db.state(id,'sealing'); await this.doc!.flush(); }
      const s=this.db.get(id);
      if (nextDemo) {
        const response=s.live?await this.live!.switchDemo(s,change):undefined;
        await this.db.switchDemo(id,nextDemo,uuid(),response?.boundary);
        if (response?.boundary) await this.db.setAck(id,s.macId!,response.boundary.seq);
        await this.mount(this.db.get(id));
        return;
      }
      if (s.lost && !prefix) { await this.unconfirmed('这场有未确认的中断，请确认按已保存步骤封存。',true); return; }
      await this.db.seal(id,s.seq,prefix);
    } catch (e) { await this.unconfirmed((e as Error).message,false); return; }
    const ended=this.db.get(id);
    await this.exit();
    if (ended.live) await this.live!.finish(ended);
    this.refresh(); this.title=''; this.queue=!next;
    if (next) { this.selected=ended.demos[0].id; await this.start(ended.demos[0],!!ended.live); }
  }
  private choices(s:Session):Demo[] { return s.macId?this.remote:this.demos; }
  private async exit(): Promise<void> {
    this.doc?.destroy(); this.active=''; this.stage=false; this.menu=false; this.recovery=false;
    await new Promise<void>(resolve => setTimeout(resolve,0));
    this.doc=undefined;
    webview.WebStorage.deleteAllData(true); webview.WebCookieManager.clearAllCookiesSync(true);
    await this.mode.restore();
  }
  private async reload(s: Session): Promise<void> {
    await this.db.state(s.id,'recording',true);
    this.active=s.id; this.hide=s.hideStatusBar; this.parent=uuid();
    try { this.backBlocked=await this.mode.apply(this.hide); await this.mount(this.db.get(s.id)); }
    catch (e) { await this.db.state(s.id,'unconfirmed_tail',true); await this.exit(); throw e as Error; }
  }
  onBackPress(): boolean { return this.stage || this.menu || !!this.active; }
  private deleteSession(s: Session): void {
    this.getUIContext().showAlertDialog({title:'删除这场访谈？',message:s.title+' · '+s.seq+' 步',
      primaryButton:{value:'取消',action:() => {}},secondaryButton:{value:'删除',action:() => { this.run(() => this.exportFile.remove(s)); }}});
  }
  @Builder
  action(label: string, job: () => void, primary: boolean=false) {
    Button(label,{type:ButtonType.Normal}).fontSize(15).fontWeight(FontWeight.Medium)
      .fontColor(primary?'#FFFFFF':ink).backgroundColor(primary?accent:'#EBE7DE').borderRadius(10)
      .padding({left:16,right:16}).height(44).onClick(job).enabled(!this.busy)
  }
  private choice(group: DemoGroup): number { return Math.max(0,group.entries.findIndex(d => d.id===this.selected)); }
  @Builder
  prepare() {
    Column({space:16}) {
      Row() {
        Text('本机原型').fontSize(19).fontWeight(FontWeight.Medium).layoutWeight(1)
        this.action('导入 HTML / ZIP',() => { if (this.intakeReady) this.run(async () => { this.selected=await this.store.select() || this.selected; }); else this.message='导入检查器尚未就绪。'; })
      }.width('100%')
      if (!this.demos.length) { Text('导入离线原型后，选择访谈入口。').fontColor('#68645C').width('100%') }
      ForEach(this.groups,(group: DemoGroup) => {
        Column({space:8}) {
          Row({space:8}) {
            Radio({value:group.key,group:'demo-file'}).checked(group.entries.some(d => d.id===this.selected))
              .onChange(on => { if (on && !group.entries.some(d => d.id===this.selected)) this.selected=group.entries[0].id; })
            Text(group.entries[0].originalFileName).fontSize(15).fontWeight(FontWeight.Bold).layoutWeight(1)
          }.width('100%')
          if (group.entries.length>1) {
            Select(group.options).selected(this.choice(group)).value(group.entries[this.choice(group)].title)
              .onSelect((index: number) => { this.selected=group.entries[index].id; })
          } else { Text(group.entries[0].title).fontSize(16).onClick(() => { this.selected=group.entries[0].id; }) }
          Text(group.entries[this.choice(group)].entryPath).fontColor('#736E65').fontSize(12)
        }.alignItems(HorizontalAlign.Start).padding(15).backgroundColor('#FFFFFF').borderRadius(12).width('100%')
      },(group: DemoGroup) => group.key+group.entries.length+this.selected)
      if (this.pairedCode) {
        Text('Mac 作战室').fontSize(19).fontWeight(FontWeight.Medium)
        ForEach(this.remote,(d:Demo)=>{
          Row({space:8}) {
            Radio({value:d.id,group:'demo-file'}).checked(d.id===this.selected).onChange(on=>{if (on) this.selected=d.id;})
            Column() {
              Text(d.title)
              Text(this.cached.includes(d.id)?'已可离线录制':(this.online?'可联机开录':'等待联机补全')).fontColor(accent).fontSize(13)
            }.alignItems(HorizontalAlign.Start)
          }
        },(d:Demo)=>d.id+d.versionId+this.selected+this.cached.includes(d.id)+this.online)
      }
      Divider()
      Text('访谈设置').fontSize(19).fontWeight(FontWeight.Medium).width('100%')
      TextInput({text:this.title,placeholder:this.suggestion}).maxLength(250).backgroundColor('#FFFFFF')
        .onChange(t => { this.title=t; })
      Row() {
        Text(this.hide?'真全屏 · 隐藏系统状态栏':'保留透明状态栏').layoutWeight(1)
        Toggle({type:ToggleType.Switch,isOn:this.hide}).selectedColor(accent).onChange(on => { this.hide=on; })
      }.width('100%')
      Row() {
        Text('允许暂存模拟输入').layoutWeight(1)
        Toggle({type:ToggleType.Switch,isOn:this.samples}).selectedColor(accent).onChange(on => { this.samples=on; })
      }.width('100%')
      Button('全屏开录，交给受访者',{type:ButtonType.Normal}).width('100%').height(50).borderRadius(10)
        .backgroundColor(accent).enabled(!!this.selected && !this.busy).onClick(() => { this.run(() => this.start()); })
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
  @Builder
  recorded() {
    Column({space:14}) {
      if (this.pairedCode) {
        this.action('一键回传未传场次到 Mac',()=>{this.run(()=>this.syncItems(this.sessions));},true)
      }
      if (!this.sessions.length) { Text('本机还没有录制场次。').fontColor('#736E65') }
      ForEach(this.sessions,(s: Session) => {
        Column({space:10}) {
          Text(s.title).fontSize(21).fontWeight(FontWeight.Medium)
          Text('已保存 '+s.seq+' 步 · '+(s.state==='sealed'?'已封存':s.state==='sealed_prefix'?'已按保存步骤封存':'尾部未确认'))
            .fontSize(14).fontColor(accent)
          if (s.endedAt) {
            if (this.pairedCode) {
              if (this.db.synced(s.id,this.pair!.macId)) { Text('已同步 Mac').fontColor(accent) }
              else { this.action('回传到 Mac',()=>{this.run(()=>this.syncItems([s]));}) }
            }
            this.action('系统分享 .drsession',() => { this.run(() => this.exportFile.share(s.id)); })
            this.action('保存到文件',() => { this.run(() => this.exportFile.save(s.id)); })
          } else {
            this.action('重新加载',() => { this.run(() => this.reload(s)); })
            this.action('按已保存 '+s.seq+' 步封存',() => { this.run(() => this.db.seal(s.id,s.seq,true)); })
          }
          Text('删除').fontColor('#8A4F3D').padding(6).onClick(() => { if(!this.busy) this.deleteSession(s); })
        }.width('100%').padding(18).alignItems(HorizontalAlign.Start).backgroundColor('#FFFFFF').borderRadius(12)
      },(s: Session) => s.id+s.state+s.seq+this.pairedCode+(this.pair?this.db.synced(s.id,this.pair.macId):false))
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
  @Builder
  researcher() {
    Column({space:12}) {
      Text(this.recovery?'尾部未确认':'研究员菜单').fontSize(23).fontWeight(FontWeight.Medium)
      Text('本机已保存 '+this.count+' 步'+(this.active && this.db.get(this.active).live?' · Mac 已确认 '+this.confirmed+' 步':'')).fontSize(16).fontColor(accent)
      if (this.message) { Text(this.message).fontSize(14) }
      if (this.recovery) {
        this.action('重试收尾',() => { this.run(() => this.finish(false)); })
        this.action('重新加载',() => { this.run(() => this.reload(this.db.get(this.active))); })
        this.action('返回访谈准备',() => { this.run(async () => { await this.exit(); this.queue=false; }); })
        this.action('按已保存 '+this.count+' 步封存',() => { this.run(() => this.finish(false,'',true)); },true)
      } else {
        this.action('继续录制',() => { this.menu=false; })
        ForEach(this.active ? this.choices(this.db.get(this.active)).filter(d => d.id!==this.db.get(this.active).demoId) : [],(d: Demo) => {
          this.action('切换到 '+d.title,() => { this.run(() => this.finish(false,d.id)); })
        },(d: Demo) => d.id)
        this.action('结束并保存',() => { this.run(() => this.finish(false)); },true)
        this.action('结束并开始下一位',() => { this.run(() => this.finish(true)); })
      }
    }.width('90%').padding(20).backgroundColor(paper).borderRadius(16)
  }
  build() {
    Stack() {
      Web({src:$rawfile('admission.html'),controller:this.admission.controller,incognitoMode:true})
        .width(1).height(1).opacity(0).hitTestBehavior(HitTestMode.None)
        .javaScriptAccess(true).fileAccess(false).blockNetwork(true).domStorageAccess(false)
        .javaScriptProxy({object:this.admission,name:'AdmissionFiles',methodList:['list','chunk','entry','done','progressEntry'],controller:this.admission.controller})
        .onPageEnd(() => {
          this.admission.initialize(this.getUIContext().getHostContext() as common.UIAbilityContext)
            .then(() => { this.intakeReady=true; this.drainImports(); })
            .catch((e: Error) => { this.message=e.message; });
        })
        .onRenderExited(() => { this.intakeReady=false; this.admission.exited(); })
      if (this.stage) {
        ForEach([this.webMountKey],(_: number) => {
          DemoStage({doc:this.doc!,hide:this.hide,menu:() => { this.menu=true; }})
        },(n: number) => String(n))
        if (this.loadingDemo && !this.menu) {
          Column({space:12}) {
            LoadingProgress().width(32).height(32).color(accent)
            Text('正在加载原型并连接录制…').fontSize(16).fontColor(ink)
          }.padding(22).backgroundColor(paper).borderRadius(14)
        }
        if (this.menu) {
          Scroll() {
            Column() { this.researcher() }.width('100%').constraintSize({minHeight:'100%'}).justifyContent(FlexAlign.Center).padding({top:24,bottom:24})
          }.width('100%').height('100%').backgroundColor('#9936302B')
        }
      } else {
        Scroll() {
          Column({space:22}) {
            Text('原型行为分析').fontSize(32).fontWeight(FontWeight.Bold).fontColor(ink)
            if (this.ready) {
              if (this.pairedCode) {
                Text('已配对 Mac · '+this.pairedCode+' · '+(this.online?'已联机':'离线')).fontColor(accent)
                Row({space:8}) {
                  this.action('重新配对',()=>{this.run(()=>this.pairMac());})
                  this.action('断开',()=>{this.run(async()=>{await this.db.savePairing(); this.connect();});})
                }
              } else { this.action('扫码连 Mac',()=>{this.run(()=>this.pairMac());}) }
            }
            Row({space:8}) {
              this.action('访谈准备',() => { this.queue=false; },!this.queue)
              this.action('本机场次 · '+this.sessions.length,() => { this.queue=true; },this.queue)
            }
            if (this.message || this.intakeError) { Text(this.message || this.intakeError).fontColor('#96442F') }
            if (this.ready) {
              if (this.queue) { this.recorded() } else { this.prepare() }
            } else { Text('正在准备本机工作区…') }
          }.padding(22).alignItems(HorizontalAlign.Start).width('100%')
        }.width('100%').height('100%').backgroundColor(paper)
      }
      if (this.importStage) {
        Stack() {
          Column({space:12}) {
            Row() {
              Text(this.importStage).layoutWeight(1).fontSize(17).fontWeight(FontWeight.Medium)
              Text(this.importPercent+'%').fontSize(16).fontColor(accent)
            }.width('100%')
            Progress({value:this.importPercent,total:100,type:ProgressType.Linear}).width('100%').color(accent)
            if (this.importDetail) { Text(this.importDetail).width('100%').fontSize(13).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis}) }
          }.width('88%').padding(20).backgroundColor(paper).borderRadius(14)
        }.width('100%').height('100%').backgroundColor('#6636302B').hitTestBehavior(HitTestMode.Block)
      }
    }.width('100%').height('100%')
    .expandSafeArea(this.stage?[SafeAreaType.SYSTEM,SafeAreaType.CUTOUT]:[],this.stage && this.hide?[SafeAreaEdge.TOP,SafeAreaEdge.BOTTOM]:[SafeAreaEdge.BOTTOM])
  }
}
