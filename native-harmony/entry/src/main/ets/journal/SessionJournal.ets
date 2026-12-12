import asset from '@ohos.security.asset';
import { decode, utf8 } from '../archive/Binary';
import { Bootstrap, Pairing, Room, SnapshotRef, LiveMeta, Receipt, WireRow } from '../lan/Protocol';
import { boundary } from './SessionFormat';
import rdb from '@ohos.data.relationalStore';
import { common } from '@kit.AbilityKit';
import { ensure, uuid } from '../archive/Binary';

export interface Demo {
  id: string; originalFileName: string; rawFileSha256: string; selectedEntryId: string;
  entryPath: string; title: string; surface?: string; importedAt: number; versionId?:string;
}
export interface Session {
  macId?:string; live?:boolean; deviceConfirmed?:boolean; catalog?:SnapshotRef[]; roomId?:string|null; room?:Room|null;
  id: string; title: string; startedAt: number; endedAt: number; state: string; seq: number; lastSeq: number; hideStatusBar: boolean;
  demos: Demo[]; demoId: string; allowSampleInputs: boolean; device: string; lost: boolean;
}
export interface StepRow { event: string; step: string; seq: number; }
type Args = rdb.ValueType[];
export class SessionJournal {
  private db: rdb.RdbStore;
  private tail: Promise<void> = Promise.resolve();
  constructor(store: rdb.RdbStore) { this.db=store; }
  static async open(context: common.UIAbilityContext): Promise<SessionJournal> {
    const store=await rdb.getRdbStore(context,{name:'studio.db',securityLevel:rdb.SecurityLevel.S2});
    const journal=new SessionJournal(store);
    await journal.init();
    return journal;
  }
  private sql(sql: string, args: Args = []): void { this.db.executeSync(sql,args); }
  private strings(sql: string, args: Args = []): string[] {
    const rs = this.db.querySqlSync(sql,args);
    const values: string[] = [];
    try { while (rs.goToNextRow()) values.push(rs.getString(0)); } finally { rs.close(); }
    return values;
  }
  private tx<T>(work: () => T): Promise<T> {
    const job = this.tail.then((): T => {
      this.db.beginTransaction();
      try { const result = work(); this.db.commit(); return result; }
      catch (e) { this.db.rollBack(); throw e as Error; }
    });
    this.tail = job.then(() => {}, () => {});
    return job;
  }
  async init(): Promise<void> {
    // HarmonyOS RdbStore enables WAL natively at the connection pool layer and
    // rejects or returns empty for PRAGMA via querySqlSync; only enforce when supported.
    try {
      const current=this.strings('PRAGMA journal_mode')[0]?.toLowerCase();
      if (current && current !== 'wal') {
        const next=this.strings('PRAGMA journal_mode=WAL')[0]?.toLowerCase();
        if (next && next !== 'wal') console.warn('SQLite journal_mode='+next);
      }
    } catch (_) { /* RdbStore manages WAL internally. */ }
    await this.tx(() => {
      this.sql('CREATE TABLE IF NOT EXISTS demos(id TEXT PRIMARY KEY, hash TEXT, name TEXT, entry TEXT, data TEXT, UNIQUE(hash,name,entry))');
      this.sql('CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,data TEXT)');
      this.sql('CREATE TABLE IF NOT EXISTS steps(session_id TEXT, seq INTEGER, doc TEXT, doc_seq INTEGER, event TEXT, step TEXT, PRIMARY KEY(session_id,seq), UNIQUE(session_id,doc,doc_seq))');
      this.sql('CREATE TABLE IF NOT EXISTS interruptions(session_id TEXT, start INTEGER, end INTEGER)');
      this.sql('CREATE TABLE IF NOT EXISTS open_spans(session_id TEXT, source TEXT, start INTEGER, PRIMARY KEY(session_id,source))');
      this.sql('CREATE TABLE IF NOT EXISTS mac_catalog(mac TEXT PRIMARY KEY,data TEXT)');
      this.sql('CREATE TABLE IF NOT EXISTS pairings(slot INTEGER PRIMARY KEY,data TEXT)');
      this.sql("CREATE TABLE IF NOT EXISTS sync_receipts(id TEXT, synced_mac_id TEXT, sync_state TEXT NOT NULL DEFAULT 'local', receipt_json TEXT, ack_seq INTEGER DEFAULT 0, PRIMARY KEY(id,synced_mac_id))");
      this.sql("UPDATE sync_receipts SET sync_state='local' WHERE sync_state='syncing'");
      this.sql('CREATE TABLE IF NOT EXISTS counter(n INTEGER)');
      this.sql('INSERT INTO counter SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM counter)');
      for (const s of this.sessions()) {
        if (s.state === 'recording' || s.state === 'sealing') {
          s.seq = Number(this.strings('SELECT COALESCE(MAX(seq),0) FROM steps WHERE session_id=?',[s.id])[0]);
          s.lastSeq=s.seq;
          s.state = 'unconfirmed_tail';
          s.lost = true;
          this.put(s);
        }
      }
    });
  }
  cachedCatalog(mac:string):Bootstrap|undefined {
    const data=this.strings('SELECT data FROM mac_catalog WHERE mac=?',[mac])[0]; return data?JSON.parse(data) as Bootstrap:undefined;
  }
  saveCatalog(mac:string,boot:Bootstrap):Promise<void> {
    return this.tx(()=>{this.sql('INSERT OR REPLACE INTO mac_catalog VALUES(?,?)',[mac,JSON.stringify(boot)]);});
  }
  pairing(): Pairing|undefined {
    const data=this.strings('SELECT data FROM pairings WHERE slot=1')[0];
    if (!data) return undefined;
    try {
      const p=JSON.parse(data) as Pairing;
      const query:asset.AssetMap=new Map();
      query.set(asset.Tag.ALIAS,utf8('studio-pair-'+p.macId));
      query.set(asset.Tag.RETURN_TYPE,asset.ReturnType.ALL);
      const found=asset.querySync(query);
      if (!found.length) return undefined;
      p.secret=decode(found[0].get(asset.Tag.SECRET) as Uint8Array);
      return p;
    } catch (_) { return undefined; }
  }
  async savePairing(p?:Pairing):Promise<void> {
    const old=this.strings('SELECT data FROM pairings WHERE slot=1')[0];
    if (p) {
      const item:asset.AssetMap=new Map();
      item.set(asset.Tag.ALIAS,utf8('studio-pair-'+p.macId)); item.set(asset.Tag.SECRET,utf8(p.secret));
      item.set(asset.Tag.ACCESSIBILITY,asset.Accessibility.DEVICE_FIRST_UNLOCKED);
      item.set(asset.Tag.CONFLICT_RESOLUTION,asset.ConflictResolution.OVERWRITE); asset.addSync(item);
    }
    await this.tx(()=>{
      this.sql('DELETE FROM pairings');
      if (p) this.sql('INSERT INTO pairings VALUES(1,?)',[JSON.stringify({controlOrigin:p.controlOrigin,macId:p.macId,deviceCode:p.deviceCode,pairedAt:p.pairedAt})]);
    });
    if (old) {
      const prior=JSON.parse(old) as Pairing;
      if (p?.macId!==prior.macId) {
        try {
          const key:asset.AssetMap=new Map(); key.set(asset.Tag.ALIAS,utf8('studio-pair-'+prior.macId)); asset.removeSync(key);
        } catch (_) { /* Already removed from Asset Store. */ }
      }
    }
  }
  synced(id:string,mac:string):boolean {
    return this.strings("SELECT receipt_json FROM sync_receipts WHERE id=? AND synced_mac_id=? AND sync_state='synced'",[id,mac]).length>0;
  }
  sync(id:string,mac:string,state:string,receipt?:Receipt):Promise<void> {
    return this.tx(()=>{ this.sql('INSERT OR IGNORE INTO sync_receipts(id,synced_mac_id) VALUES(?,?)',[id,mac]);
      this.sql('UPDATE sync_receipts SET sync_state=?,receipt_json=? WHERE id=? AND synced_mac_id=?',[state,receipt?JSON.stringify(receipt):'',id,mac]); });
  }
  ack(id:string,mac:string):number {
    return Number(this.strings('SELECT ack_seq FROM sync_receipts WHERE id=? AND synced_mac_id=?',[id,mac])[0]||0);
  }
  setAck(id:string,mac:string,n:number):Promise<void> {
    return this.tx(()=>{ this.sql('INSERT OR IGNORE INTO sync_receipts(id,synced_mac_id) VALUES(?,?)',[id,mac]);
      this.sql('UPDATE sync_receipts SET ack_seq=? WHERE id=? AND synced_mac_id=?',[n,id,mac]); });
  }
  saveDemos(demos: Demo[]): Promise<string> {
    return this.tx(() => {
      for (const d of demos) this.sql('INSERT OR IGNORE INTO demos VALUES(?,?,?,?,?)',
        [d.id,d.rawFileSha256,d.originalFileName,d.selectedEntryId,JSON.stringify(d)]);
      const first=demos[0];
      return this.strings('SELECT id FROM demos WHERE hash=? AND name=? AND entry=?',[first.rawFileSha256,first.originalFileName,first.selectedEntryId])[0];
    });
  }
  catalog(): Demo[] { return this.strings('SELECT data FROM demos ORDER BY rowid').map(s => JSON.parse(s) as Demo).sort((a,b) => b.importedAt-a.importedAt); }
  sessions(): Session[] { return this.strings('SELECT data FROM sessions ORDER BY rowid DESC').map(s => JSON.parse(s) as Session); }
  get(id: string): Session {
    const data = this.strings('SELECT data FROM sessions WHERE id=?',[id])[0];
    ensure(!!data,'场次不存在。');
    return JSON.parse(data) as Session;
  }
  nextTitle(): string { return 'H1-'+String(1+Number(this.strings('SELECT n FROM counter')[0])).padStart(3,'0'); }
  private put(s: Session): void { this.sql('INSERT OR REPLACE INTO sessions(id,data) VALUES(?,?)',[s.id,JSON.stringify(s)]); }
  start(d: Demo, title: string, samples: boolean, hideStatusBar: boolean=true, meta?:LiveMeta, macId?:string, context?:Bootstrap): Promise<Session> {
    return this.tx(() => {
      const name = title.trim() || this.nextTitle();
      ensure(name.length <= 250 && !/[\x00-\x1f\x7f]/.test(name),'访谈标题无效。');
      this.sql('UPDATE counter SET n=n+1');
      const s: Session = {id:meta?.sessionId || uuid(),title:meta?.title || name,startedAt:meta?.startedAt || Date.now(),endedAt:0,state:'recording',seq:0,lastSeq:0,hideStatusBar:hideStatusBar,
        demos:[d],demoId:d.id,allowSampleInputs:meta?.allowSampleInputs ?? samples,device:meta?JSON.stringify(meta.device):'',lost:false,live:!!meta,catalog:meta?.catalog,macId:macId,roomId:meta?.roomId??context?.roomId,room:meta?.room??context?.room};
      ensure(!this.strings('SELECT id FROM sessions WHERE id=?',[s.id]).length,'该场次已在本机保存。');
      this.put(s);
      return s;
    });
  }
  restoreRows(id:string,rows:WireRow[],demos:Demo[],current:string,pauses:number[][]):Promise<void> {
    return this.tx(()=>{
      const s=this.get(id);
      for (const row of rows) {
        if (row.seq<=s.seq) continue;
        ensure(!s.endedAt && row.seq===s.seq+1,'Mac 草稿与本机封存内容有冲突。');
        this.sql('INSERT INTO steps VALUES(?,?,?,?,?,?)',[id,row.seq,'mac',row.seq,JSON.stringify(row.event),JSON.stringify(row.step)]);
        s.seq=row.seq;
      }
      s.demos=demos; s.demoId=current;
      for (const span of pauses) this.merge(id,span[0],span[1]);
      this.put(s);
    });
  }
  device(id: string, device: string): Promise<void> {
    return this.tx(() => { const s = this.get(id); if (!s.device || s.live && !s.deviceConfirmed) { s.device=device; s.deviceConfirmed=true; this.put(s); } });
  }
  append(id: string, demo: string, doc: string, docSeq: number, event: string, step: string): Promise<number> {
    return this.tx(() => {
      const s = this.get(id);
      ensure((s.state === 'recording' || s.state === 'sealing') && s.demoId === demo,'录制文档已失效。');
      const existing = this.strings('SELECT seq FROM steps WHERE session_id=? AND doc=? AND doc_seq=?',[id,doc,docSeq]);
      if (existing.length) return Number(existing[0]);
      const last = Number(this.strings('SELECT COALESCE(MAX(doc_seq),0) FROM steps WHERE session_id=? AND doc=?',[id,doc])[0]);
      ensure(docSeq === last+1 && s.seq < 30000,'录制步骤不连续或已达上限。');
      this.sql('INSERT INTO steps VALUES(?,?,?,?,?,?)',[id,++s.seq,doc,docSeq,event,step]);
      this.put(s);
      return s.seq;
    });
  }
  switchDemo(id: string, d: Demo, switchId: string, wire?:WireRow): Promise<void> {
    return this.tx(() => {
      const s = this.get(id);
      if (this.strings('SELECT seq FROM steps WHERE session_id=? AND doc=?',[id,switchId]).length) return;
      ensure(s.state === 'sealing' && s.seq < 30000,'场次尚未完成切换确认。');
      if (wire) ensure(wire.seq===s.seq+1,'切换步骤序号不一致。');
      const event=wire?JSON.stringify(wire.event):boundary(s,d,Date.now()) as string;
      this.sql('INSERT INTO steps VALUES(?,?,?,?,?,?)',[id,++s.seq,switchId,0,event,'null']);
      if (!s.demos.some(v => v.id === d.id)) {
        ensure(s.demos.length < 100,'单场最多关联 100 个原型。');
        s.demos.push(d);
      }
      s.demoId=d.id; s.state='recording'; this.put(s);
    });
  }
  state(id: string, state: string, lost: boolean = false): Promise<void> {
    return this.tx(() => {
      const s = this.get(id);
      ensure(!s.endedAt,'场次已封存。');
      s.state=state; if (state==='unconfirmed_tail') s.lastSeq=s.seq; s.lost ||= lost; this.put(s);
    });
  }
  private merge(id: string, start: number, end: number): void {
    const rs=this.db.querySqlSync('SELECT MIN(start),MAX(end) FROM interruptions WHERE session_id=? AND end>=? AND start<=?',[id,start,end]);
    let low=start, high=end;
    try {
      if (rs.goToFirstRow() && !rs.isColumnNull(0)) {
        low=Math.min(start,rs.getLong(0)); high=Math.max(end,rs.getLong(1));
      }
    } finally { rs.close(); }
    this.sql('DELETE FROM interruptions WHERE session_id=? AND end>=? AND start<=?',[id,low,high]);
    this.sql('INSERT INTO interruptions VALUES(?,?,?)',[id,low,high]);
  }
  visibility(id: string, source: string, hidden: boolean, time: number): Promise<void> {
    return this.tx(() => {
      const s=this.get(id);
      if (s.endedAt) return;
      const at=Math.min(Date.now(),Math.max(s.startedAt,time));
      if (hidden) this.sql('INSERT OR IGNORE INTO open_spans VALUES(?,?,?)',[id,source,at]);
      else {
        const start=this.strings('SELECT start FROM open_spans WHERE session_id=? AND source=?',[id,source])[0];
        if (start !== undefined) {
          this.merge(id,Number(start),Math.max(Number(start),at));
          this.sql('DELETE FROM open_spans WHERE session_id=? AND source=?',[id,source]);
        }
      }
    });
  }
  seal(id: string, expected: number, prefix: boolean): Promise<void> {
    return this.tx(() => {
      const s = this.get(id);
      ensure(!s.endedAt && s.seq === expected && (prefix || (s.state === 'sealing' && !s.lost)), '尚未确认连续提交的尾部。');
      ensure(prefix || !!s.device,'尚未收到网页设备信息。');
      s.endedAt=Date.now(); s.lastSeq=s.seq;
      for (const at of this.strings('SELECT start FROM open_spans WHERE session_id=?',[id])) this.merge(id,Number(at),s.endedAt);
      this.sql('DELETE FROM open_spans WHERE session_id=?',[id]);
      s.state=prefix?'sealed_prefix':'sealed';
      this.put(s);
    });
  }
  pauses(id: string): number[][] {
    const rs=this.db.querySqlSync('SELECT start,end FROM interruptions WHERE session_id=? ORDER BY start',[id]);
    const spans: number[][]=[];
    try { while(rs.goToNextRow()) spans.push([rs.getLong(0),rs.getLong(1)]); } finally { rs.close(); }
    return spans;
  }
  rows(id: string, after: number): StepRow[] {
    const rs=this.db.querySqlSync('SELECT seq,event,step FROM steps WHERE session_id=? AND seq>? ORDER BY seq LIMIT 32',[id,after]);
    const rows: StepRow[]=[];
    try { while(rs.goToNextRow()) rows.push({seq:rs.getLong(0),event:rs.getString(1),step:rs.getString(2)}); } finally { rs.close(); }
    return rows;
  }
  remove(id: string): Promise<void> {
    return this.tx(() => {
      for (const table of ['open_spans','interruptions','steps']) this.sql('DELETE FROM '+table+' WHERE session_id=?',[id]);
      this.sql('DELETE FROM sync_receipts WHERE id=?',[id]);
      this.sql('DELETE FROM sessions WHERE id=?',[id]);
    });
  }
}
