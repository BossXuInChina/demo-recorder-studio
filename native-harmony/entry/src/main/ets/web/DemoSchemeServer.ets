import fs from '@ohos.file.fs';
import webview from '@ohos.web.webview';
import { WebNetErrorList } from '@ohos.web.netErrorList';
import { CHUNK, exactBuffer, safePath, utf8, uuid } from '../archive/Binary';

const csp = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob: data:; object-src 'none'; worker-src 'none'; frame-src 'self' data: blob:; frame-ancestors 'self'; form-action 'self'; base-uri 'self'";
class Transfer {
  stopped: boolean=false;
  file?: fs.File;
  reading: boolean=false;
  close(): void {
    this.stopped=true;
    if (!this.reading && this.file) { fs.closeSync(this.file); this.file=undefined; }
  }
}
interface ByteRange { start: number; end: number; }
function rangeOf(value: string, size: number): ByteRange | undefined {
  const m=/^bytes=(\d*)-(\d*)$/.exec(value);
  if (!m || (!m[1] && !m[2]) || !size) return undefined;
  const start=m[1]?Number(m[1]):Math.max(0,size-Number(m[2]));
  const end=m[1] && m[2]?Math.min(size-1,Number(m[2])):size-1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start>end || start>=size) return undefined;
  return {start,end};
}
export class DemoSchemeServer {
  mountId: string=uuid();
  origin: string;
  handler: webview.WebSchemeHandler=new webview.WebSchemeHandler();
  private paths: Map<string,string>;
  private types: Record<string,string>;
  private active: boolean=true;
  private requests: Map<webview.WebSchemeHandlerRequest,Transfer>=new Map();
  private resolveFile?: (key:string)=>Promise<string|undefined>;
  constructor(parent: string, paths: Map<string,string>, types: Record<string,string>, resolveFile?: (key:string)=>Promise<string|undefined>) {
    this.resolveFile=resolveFile;
    this.origin='https://d-'+this.mountId+'.p-'+parent+'.invalid';
    this.paths=paths; this.types=types;
    this.handler.onRequestStart((request, resource) => {
      if (!this.allows(request.getRequestUrl())) {
        resource.didFail(WebNetErrorList.ERR_BLOCKED_BY_CLIENT,true);
        return true;
      }
      const transfer=new Transfer();
      this.requests.set(request,transfer);
      this.serve(request,resource,transfer).catch(() => {
        if (!transfer.stopped) {
          try { resource.didFail(WebNetErrorList.ERR_FAILED,true); } catch (_) { /* Request already stopped. */ }
        }
      }).finally(() => { transfer.close(); this.requests.delete(request); });
      return true;
    });
    this.handler.onRequestStop(request => this.requests.get(request)?.close());
  }
  allows(url: string): boolean { return this.active && url.startsWith(this.origin+'/'); }
  url(path: string): string { return this.origin+'/'+path.split('/').map(s => encodeURIComponent(s)).join('/'); }
  revoke(): void {
    this.active=false;
    this.requests.forEach(t => t.close());
    this.paths.clear();
  }
  private async serve(req: webview.WebSchemeHandlerRequest, resource: webview.WebResourceHandler, t: Transfer): Promise<void> {
    const url=req.getRequestUrl(), method=req.getRequestMethod();
    const response=new webview.WebSchemeHandlerResponse();
    // API 26 treats a nonempty response URL as a redirect, including a redirect to itself.
    response.setNetErrorCode(WebNetErrorList.NET_OK);
    response.setHeaderByName('Content-Security-Policy',csp,true);
    response.setHeaderByName('X-Content-Type-Options','nosniff',true);
    response.setHeaderByName('Referrer-Policy','no-referrer',true);
    response.setHeaderByName('Cache-Control','no-store',true);
    const statusText=(status: number): string => {
      if (status === 200) return 'OK';
      if (status === 206) return 'Partial Content';
      if (status === 404) return 'Not Found';
      if (status === 405) return 'Method Not Allowed';
      if (status === 416) return 'Range Not Satisfiable';
      return 'OK';
    };
    const empty=(status: number):void => {
      response.setStatus(status); response.setStatusText(statusText(status));
      response.setHeaderByName('Content-Length','0',true);
      resource.didReceiveResponse(response); resource.didFinish();
    };
    if (method !== 'GET' && method !== 'HEAD') { empty(405); return; }
    const encoded=url.slice(this.origin.length+1).split(/[?#]/,1)[0];
    if (/%2f|%5c/i.test(encoded) || !encoded) { empty(404); return; }
    let key='';
    try { key=safePath(decodeURIComponent(encoded)); } catch (_) { empty(404); return; }
    const path=this.paths.get(key) || await this.resolveFile?.(key);
    if (t.stopped) return;
    if (!path && key==='favicon.ico') {
      // ArkWeb probes the origin root even for demos without a declared site icon.
      const icon=utf8('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#875037"/><path d="m6 4 6 4-6 4z" fill="white"/></svg>');
      response.setStatus(200); response.setStatusText('OK'); response.setMimeType('image/svg+xml');
      response.setHeaderByName('Content-Type','image/svg+xml',true);
      response.setHeaderByName('Content-Length',String(icon.byteLength),true);
      resource.didReceiveResponse(response);
      if (method==='GET') resource.didReceiveResponseBody(exactBuffer(icon));
      resource.didFinish(); return;
    }
    if (!path) { empty(404); return; }
    t.file=fs.openSync(path,fs.OpenMode.READ_ONLY);
    const size=fs.statSync(t.file.fd).size;
    const header=req.getHeader().find(h => h.headerKey.toLowerCase()==='range');
    const span=header ? rangeOf(header.headerValue,size) : {start:0,end:size-1} as ByteRange;
    response.setHeaderByName('Accept-Ranges','bytes',true);
    if (!span) { response.setHeaderByName('Content-Range','bytes */'+size,true); empty(416); return; }
    const mime=this.types[key.split('.').pop()!.toLowerCase()] || 'application/octet-stream';
    const mediaType=mime.split(';')[0].trim();
    response.setMimeType(mediaType);
    if (/charset=utf-8/i.test(mime) || mediaType.startsWith('text/') || mediaType === 'application/javascript' ||
        mediaType === 'application/json' || mediaType === 'image/svg+xml') {
      response.setEncoding('utf-8');
    }
    response.setHeaderByName('Content-Type',mime,true);
    const code=header?206:200;
    response.setStatus(code); response.setStatusText(statusText(code));
    if (header) response.setHeaderByName('Content-Range','bytes '+span.start+'-'+span.end+'/'+size,true);
    response.setHeaderByName('Content-Length',String(span.end-span.start+1),true);
    resource.didReceiveResponse(response);
    if (method === 'GET') {
      for (let offset=span.start; offset<=span.end && !t.stopped;) {
        const data=new ArrayBuffer(Math.min(CHUNK,span.end-offset+1));
        t.reading=true;
        let count=0;
        try { count=await fs.read(t.file.fd,data,{offset}); } finally { t.reading=false; }
        if (t.stopped) return;
        if (!count) throw new Error('资源读取中断。');
        resource.didReceiveResponseBody(count===data.byteLength?data:data.slice(0,count));
        offset+=count;
      }
    }
    if (!t.stopped) resource.didFinish();
  }
}
