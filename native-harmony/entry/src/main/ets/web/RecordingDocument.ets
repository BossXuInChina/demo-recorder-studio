import { webview } from '@kit.ArkWeb';
import { ensure, uuid } from '../archive/Binary';
import { Demo, Session, SessionJournal } from '../journal/SessionJournal';
import { DemoSchemeServer } from './DemoSchemeServer';
import { checkedDevice, checkedEvent, checkedStep } from './RecorderPayload';

interface Envelope {
  sessionId: string; demoId: string; mountId: string; docGen: string; type: string;
  docSeq: number; event: Record<string,Object>; step: Object|null; device: Object;
  requestId: string; finalDocSeq: number; hidden: boolean; at: number;
}
class Channel {
  gen: string=uuid();
  port?: webview.WebMessagePort;
  committed: number=0;
  bound: boolean=false;
  departed: boolean=false;
  draining: boolean=false;
  drainTimer: number=-1;
  finalized: boolean=false;
  token: string='';
  close(): void {
    if (this.drainTimer !== -1) { clearTimeout(this.drainTimer); this.drainTimer=-1; }
    this.draining=false;
    try { this.port?.close(); } catch (_) { /* A dead renderer already released this endpoint. */ }
    this.port=undefined;
  }
}
export class RecordingDocument {
  controller: webview.WebviewController=new webview.WebviewController();
  server: DemoSchemeServer;
  scripts: ScriptItem[];
  entry: string;
  private db: SessionJournal;
  private session: Session;
  private demo: Demo;
  private channel: Channel=new Channel();
  private retiring: Set<Channel>=new Set();
  private queued: Promise<void>=Promise.resolve();
  private nav: number=0;
  private stopped: boolean=false;
  private broken: boolean=false;
  private rateStart: number=0;
  private messages: number=0;
  private backlog: number=0;
  private request: string='';
  private boundWaiter?: (error?:Error)=>void;
  private finishing: boolean=true;
  private confirm?: () => void;
  private reject?: (e: Error) => void;
  private timer: number=-1;
  private loadingUI: (loading: boolean) => void;
  private failUI: (message: string) => void;
  private countUI: (n: number) => void;
  constructor(db: SessionJournal, s: Session, d: Demo, server: DemoSchemeServer, core: string, bridge: string,
    nativeBack: boolean, count: (n: number) => void, fail: (message: string) => void, loading: (value: boolean) => void) {
    this.db=db; this.session=s; this.demo=d; this.server=server; this.entry=server.url(d.entryPath);
    this.countUI=count; this.failUI=fail; this.loadingUI=loading;
    const config=JSON.stringify({origin:server.origin,mountId:server.mountId,sessionId:s.id,demoId:d.id,samples:s.allowSampleInputs,nativeBackBlocked:nativeBack});
    this.scripts=[{script:core,scriptRules:[server.origin]},{script:bridge+'\n('+config+');',scriptRules:[server.origin]}];
  }
  async whenBound():Promise<void> {
    ensure(!this.stopped && !this.broken,'录制文档已失效。');
    if (this.channel.bound) return;
    let timer=-1;
    try {
      await new Promise<void>((resolve,reject)=>{
        this.boundWaiter=(error?:Error)=>{ if (error) reject(error); else resolve(); };
        timer=setTimeout(()=>reject(Error('等待原型进入录制超时。')),16000);
      });
    } finally { clearTimeout(timer); this.boundWaiter=undefined; }
  }
  attach(): void {
    this.controller.setWebSchemeHandler('https',this.server.handler);
    this.controller.setWebSchemeHandler('http',this.server.handler);
    this.timer=setTimeout(() => this.fail('原型加载超时。'),15000);
    this.controller.loadUrl(this.entry);
  }
  private enqueue(job: () => Promise<void>): void {
    this.queued=this.queued.then(async () => {
      if (!this.stopped && !this.broken) await job();
    }).catch((e: Error) => this.fail(e.message));
  }
  begin(): void {
    if (this.stopped || this.broken) return;
    const old=this.channel;
    const wasLoaded=this.nav++ > 0;
    this.channel=new Channel();
    this.loadingUI(true);
    clearTimeout(this.timer);
    this.timer=setTimeout(() => this.fail('文档握手超时。'),15000);
    if (!wasLoaded) return;
    if (this.request) { old.close(); this.fail('收尾时文档发生变化。'); return; }
    if (old.departed) {
      old.close();
      this.enqueue(async () => { await this.db.visibility(this.session.id,old.gen,false,Date.now()); });
      return;
    }
    // Allow brief in-flight IPC drain so pagehide -> studio:departed from the
    // departing page isn't dropped when onNavigationEntryCommitted wins the race.
    old.draining=true;
    this.retiring.add(old);
    old.drainTimer=setTimeout(() => {
      this.retiring.delete(old);
      old.close();
      if (!old.departed) this.fail('文档切换前的步骤尚未确认。');
    },800);
  }
  async bind(url: string): Promise<void> {
    const ch=this.channel;
    if (!this.nav || this.stopped || this.broken || !this.server.allows(url) || ch.token) return;
    try {
      const value=await this.controller.runJavaScript('window.__studioDocumentId || ""');
      if (this.stopped || this.broken || ch!==this.channel || ch.token) return;
      const id=value.replace(/^"|"$/g,'');
      if (!/^[a-f0-9-]{36}$/i.test(id)) return;
      ch.token=id;
      const ports=this.controller.createWebMessagePorts();
      ch.port=ports[0];
      ch.port.onMessageEvent(data => {
        if (this.stopped || this.broken || (ch!==this.channel && !ch.draining)) return;
        const now=Date.now();
        if (now-this.rateStart>=1000) { this.rateStart=now; this.messages=0; }
        if (typeof data!=='string' || data.length>65536 || ++this.messages>600 || this.backlog>=512) {
          this.fail('录制消息超出大小或速率限制。'); return;
        }
        this.backlog++;
        this.enqueue(async () => {
          try { await this.receive(ch,JSON.parse(data as string) as Envelope); }
          finally { this.backlog--; }
        });
      });
      this.controller.postMessage(JSON.stringify({type:'studio:bind',sessionId:this.session.id,demoId:this.demo.id,
        mountId:this.server.mountId,docGen:ch.gen,documentId:id,origin:this.server.origin}),[ports[1]],this.server.origin);
    } catch (e) { this.fail((e as Error).message); }
  }
  private async receive(ch: Channel, m: Envelope): Promise<void> {
    ensure(m.sessionId===this.session.id && m.demoId===this.demo.id && m.mountId===this.server.mountId && m.docGen===ch.gen,'文档消息标识无效。');
    if (m.type==='studio:bound') {
      ch.bound=true;
      if (ch===this.channel) { clearTimeout(this.timer); this.boundWaiter?.(); this.loadingUI(false); console.info('RecordingDocument studio:bound'); }
      return;
    }
    ensure(ch.bound && !ch.departed,'文档通信尚未确认。');
    if (m.type==='studio:event') {
      ensure(!ch.finalized && Number.isSafeInteger(m.docSeq) && m.docSeq===ch.committed+1,'文档步骤不连续。');
      const event=checkedEvent(m.event,this.demo.id,this.demo.title);
      const step=checkedStep(m.step,m.event['type'] as string,this.session.allowSampleInputs);
      const seq=await this.db.append(this.session.id,this.demo.id,ch.gen,m.docSeq,event,step);
      ch.committed=m.docSeq;
      this.countUI(seq);
    } else if (m.type==='studio:device') {
      await this.db.device(this.session.id,checkedDevice(m.device));
    } else if (m.type==='studio:visibility') {
      ensure(typeof m.hidden==='boolean' && Number.isSafeInteger(m.at),'中断时间无效。');
      await this.db.visibility(this.session.id,ch.gen,m.hidden,m.at);
    } else if (m.type==='studio:departed') {
      ensure(m.finalDocSeq===ch.committed,'导航尾部未确认。');
      ch.departed=true;
      if (ch.draining) {
        this.retiring.delete(ch);
        ch.close();
        await this.db.visibility(this.session.id,ch.gen,false,Date.now());
      }
    } else if (m.type==='studio:flushed') {
      if (m.requestId!==this.request || !this.confirm) return;
      ensure(ch===this.channel && m.finalDocSeq===ch.committed,'尾部还有未提交的步骤。');
      ch.finalized=this.finishing;
      this.confirm();
    } else throw new Error('录制缓冲区溢出或文档消息无效。');
  }
  async flush(stop:boolean=true): Promise<void> {
    const ch=this.channel;
    ensure(!this.broken && !this.stopped && ch.bound && !ch.departed && !!ch.port,'录制文档尚未就绪。');
    this.finishing=stop; this.request=uuid();
    let timeout=-1;
    try {
      await new Promise<void>((resolve,reject) => {
        this.confirm=resolve; this.reject=reject;
        timeout=setTimeout(() => reject(new Error('收尾确认超时。')),4500);
        ch.port!.postMessageEvent(JSON.stringify({type:'studio:flush',sessionId:this.session.id,demoId:this.demo.id,
          mountId:this.server.mountId,docGen:ch.gen,requestId:this.request,stop:stop}));
      });
      await this.queued;
      ensure(ch===this.channel && !this.broken,'收尾时文档发生变化。');
    } finally { clearTimeout(timeout); this.request=''; this.confirm=undefined; this.reject=undefined; }
  }
  fail(message: string): void {
    if (this.stopped || this.broken) return;
    this.broken=true; this.boundWaiter?.(Error(message)); clearTimeout(this.timer);
    this.reject?.(new Error(message)); this.failUI(message);
  }
  destroy(): void {
    this.stopped=true; this.boundWaiter?.(Error('文档已关闭。')); clearTimeout(this.timer);
    this.reject?.(new Error('文档已关闭。'));
    this.retiring.forEach(c => c.close());
    this.retiring.clear();
    this.channel.close(); this.server.revoke();
  }
}
