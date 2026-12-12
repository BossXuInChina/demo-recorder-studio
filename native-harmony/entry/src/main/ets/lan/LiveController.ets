import { sessionDocument } from './OfflineBatchSync';
import util from '@ohos.util';
import { display } from '@kit.ArkUI';
import { Bootstrap, Command, LiveReply, Pairing, Receipt, WireRow } from './Protocol';
import { LanClient, LanError } from './LanClient';
import { SessionJournal, Session } from '../journal/SessionJournal';
import { ensure, uuid } from '../archive/Binary';

interface Device { dpr:number; orientation:string; safeArea:number[]; }
interface StartBody { demoId:string; roomId:string|null; title:string; device:Device; }
interface StepsBody { rows:WireRow[]; }
interface SwitchBody { demoId:string; switchId:string; at:number; lastSeq:number; interruptions:number[][]; }
interface FinishBody { sourceReport:string; digest:string; traceDigest:string; device:Object; lastSeq:number; endedAt:number; interruptions:number[][]; }
interface Ack { ackSeq:number; }
interface Outcome { ok:boolean; sessionId?:string; error?:string; }
export interface LiveHooks {
  online:(value:boolean)=>void;
  catalog:(boot:Bootstrap)=>Promise<void>;
  resume:(state:LiveReply)=>Promise<void>;
  command:(cmd:Command)=>Promise<string>;
  confirmed:(id:string,count:number)=>void;
  error:(message:string)=>void;
}
export class LiveController {
  private client:LanClient;
  private db:SessionJournal;
  private pair:Pairing;
  private hooks:LiveHooks;
  private stopped:boolean=false;
  private streamTail:Promise<void>=Promise.resolve();
  private uploads:Map<string,Promise<void>>=new Map();
  private pending:Map<string,Outcome>=new Map();
  constructor(client:LanClient,db:SessionJournal,pair:Pairing,hooks:LiveHooks) {
    this.client=client; this.db=db; this.pair=pair; this.hooks=hooks;
  }
  stop():void { this.stopped=true; this.client.close(); }
  async connect():Promise<void> {
    let delay=1000;
    while (!this.stopped) {
      try {
        const boot=await this.bootstrap();
        if (this.stopped) return;
        if (boot.activeSession) {
          const state=await this.client.json<LiveReply>('/api/sessions/'+boot.activeSession+'/resume',new Object());
          await this.hooks.resume(state);
          const local=this.db.get(boot.activeSession);
          const rows=state.rows||[];
          ensure(rows.every((r,i)=>r.seq===i+1) && rows.length<=local.seq,'Mac 草稿与本机步骤不连续。');
          await this.db.setAck(local.id,this.pair.macId,rows.length);
          await this.flush(local.id);
          if (local.endedAt) await this.finish(local);
        }
        for (const id of Array.from(this.pending.keys())) await this.sendAck(id);
        const req=this.client.request('/api/events?key='+encodeURIComponent(boot.eventsKey));
        const decoder=util.TextDecoder.create('utf-8');
        let text='',lines:string[]=[],lastData=Date.now();
        const watchdog=setInterval(()=>{ if (Date.now()-lastData>35000) this.client.session.cancel(req); },10000);
        req.configuration={transfer:{autoRedirect:false,timeout:{connectMs:7000,transferMs:0}},tracing:{httpEventsHandler:{
          onStatusCodeReceive:(status:number)=>{ if (!this.stopped && status===200) { this.hooks.online(true); delay=1000; } },
          onDataReceive:(chunk:ArrayBuffer)=>{
            if (this.stopped) return;
            lastData=Date.now();
            text+=decoder.decodeToString(new Uint8Array(chunk),{stream:true});
            ensure(text.length<1024*1024,'遥控消息超限。');
            let end=text.indexOf('\n');
            while (end>=0) {
              const line=text.slice(0,end).replace(/\r$/,''); text=text.slice(end+1);
              if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /,''));
              if (!line && lines.length) {
                const cmd=JSON.parse(lines.join('\n')) as Command;
                this.streamTail=this.streamTail.then(()=>this.execute(cmd)).catch((e:Error)=>this.hooks.error(e.message));
                lines=[];
              }
              end=text.indexOf('\n');
            }
          }
        }}};
        try { await this.client.fetch(req); } finally { clearInterval(watchdog); }
      } catch(e) { if (!this.stopped) this.hooks.error((e as Error).message); }
      this.hooks.online(false);
      if (!this.stopped) await new Promise<void>(resolve=>setTimeout(resolve,delay));
      delay=Math.min(15000,delay*2);
    }
  }
  async bootstrap():Promise<Bootstrap> {
    const boot=await this.client.json<Bootstrap>('/api/bootstrap');
    if (!this.stopped) await this.hooks.catalog(boot);
    return boot;
  }
  private async execute(cmd:Command):Promise<void> {
    if (this.stopped || !/^[a-f0-9-]{36}$/.test(cmd.commandId)) return;
    let result:Outcome;
    try {
      const id=cmd.type==='roomUpdated'?(await this.bootstrap()).activeSession||'':await this.hooks.command(cmd);
      result={ok:true,sessionId:cmd.sessionId||id||undefined};
    } catch(e) { result={ok:false,sessionId:cmd.sessionId,error:((e as Error).message||'遥控失败').slice(0,1000)}; }
    this.pending.set(cmd.commandId,result); await this.sendAck(cmd.commandId);
  }
  private async sendAck(id:string):Promise<void> {
    const result=this.pending.get(id)!;
    try { await this.client.json<Object>('/api/native/commands/'+id+'/ack',result); }
    catch(e) {
      if (!(e instanceof LanError) || (e.status!==404 && e.status!==409)) throw e as Error;
    }
    this.pending.delete(id);
  }
  async start(demo:string,roomId:string|null,title:string):Promise<LiveReply> {
    const screen=display.getDefaultDisplaySync();
    const device:Device={dpr:screen.densityPixels,orientation:screen.width>screen.height?'landscape':'portrait',safeArea:[0,0,0,0]};
    return this.client.json<LiveReply>('/api/sessions/start',{demoId:demo,roomId:roomId,title:title,device:device} as StartBody);
  }
  flush(id:string):Promise<void> {
    const prior=this.uploads.get(id); if (prior) return prior;
    const job=this.sendRows(id).finally(()=>this.uploads.delete(id)); this.uploads.set(id,job); return job;
  }
  private async sendRows(id:string):Promise<void> {
    let ack=this.db.ack(id,this.pair.macId);
    while (ack<this.db.get(id).seq) {
      const rows:WireRow[]=this.db.rows(id,ack).map((r):WireRow=>({seq:r.seq,event:JSON.parse(r.event),step:JSON.parse(r.step)}));
      ensure(rows.length>0,'本机步骤不连续。');
      const res=await this.client.json<Ack>('/api/sessions/'+id+'/steps',{rows:rows} as StepsBody);
      ensure(res.ackSeq===rows[rows.length-1].seq,'Mac 确认序号不匹配。');
      ack=res.ackSeq; await this.db.setAck(id,this.pair.macId,ack); this.hooks.confirmed(id,ack);
    }
    this.hooks.confirmed(id,ack);
  }
  async switchDemo(s:Session,demo:string):Promise<LiveReply> {
    await this.flush(s.id);
    return this.client.json<LiveReply>('/api/sessions/'+s.id+'/switch',{demoId:demo,switchId:uuid(),at:Date.now(),lastSeq:s.seq,interruptions:this.db.pauses(s.id)} as SwitchBody);
  }
  async finish(s:Session):Promise<void> {
    await this.flush(s.id);
    const digest=await sessionDocument(this.db,s,false,true),traceDigest=await sessionDocument(this.db,s,true,true);
    const sourceReport=await sessionDocument(this.db,s,false,false);
    const result=await this.client.json<Receipt>('/api/sessions/'+s.id+'/finish',{digest:digest,traceDigest:traceDigest,sourceReport:sourceReport,device:JSON.parse(s.device),lastSeq:s.seq,endedAt:s.endedAt,interruptions:this.db.pauses(s.id)} as FinishBody);
    ensure(result.committed && result.id===s.id && result.count===s.seq && result.digest===digest && result.traceDigest===traceDigest,'Mac 收尾回执不符。');
    await this.db.sync(s.id,this.pair.macId,'synced',result);
  }
}
