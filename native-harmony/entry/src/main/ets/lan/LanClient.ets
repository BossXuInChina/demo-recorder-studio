import { rcp } from '@kit.RemoteCommunicationKit';
import { ensure } from '../archive/Binary';
import { Pairing } from './Protocol';

export class LanError extends Error {
  status:number;
  constructor(status:number,message:string) { super(message); this.status=status; }
}
export class LanClient {
  readonly origin:string;
  readonly session:rcp.Session;
  constructor(origin:string,secret:string='') {
    this.origin=origin;
    const headers:rcp.RequestHeaders={};
    if (secret) headers['Authorization']='Bearer '+secret;
    this.session=rcp.createSession({headers:headers,requestConfiguration:{transfer:{autoRedirect:false,timeout:{connectMs:7000,transferMs:120000}}}});
  }
  static paired(p:Pairing):LanClient { return new LanClient(p.controlOrigin,p.secret); }
  request(path:string,method:rcp.HttpMethod='GET',content?:rcp.RequestContent):rcp.Request {
    ensure(path.startsWith('/api/') && !path.includes('://'),'无效的 Mac 接口。');
    return new rcp.Request(this.origin+path,method,{'Content-Type':'application/json'},content);
  }
  async fetch(req:rcp.Request):Promise<rcp.Response> {
    const res=await this.session.fetch(req);
    if (res.statusCode<200 || res.statusCode>=300) {
      const body=res.toJSON() as Record<string,string>|null;
      throw new LanError(res.statusCode,body?.['error'] || 'Mac 返回 HTTP '+res.statusCode);
    }
    return res;
  }
  async json<T>(path:string,body?:Object):Promise<T> {
    const res=await this.fetch(this.request(path,body===undefined?'GET':'POST',body===undefined?undefined:JSON.stringify(body)));
    const value=res.toJSON(); ensure(value!==null,'Mac 返回了无效的 JSON。');
    return value as T;
  }
  async upload(path:string,file:string,progress:(n:number)=>void):Promise<void> {
    const req=this.request(path,'PUT',new rcp.UploadFromFile(file));
    req.headers={'Content-Type':'application/octet-stream'};
    req.configuration={transfer:{autoRedirect:false,timeout:{connectMs:7000,transferMs:1800000}},
      tracing:{httpEventsHandler:{onUploadProgress:(total:number,sent:number)=>{ if (total>0) progress(Math.floor(sent*100/total)); }}}};
    await this.fetch(req);
  }
  close():void { this.session.close(); }
}
