// Runs in the native process. The Web document cannot enable samples or choose a Demo ID.
type Dict = Record<string, unknown>;
function check(test: unknown): asserts test {
  if (!test) throw new Error('录制数据与移动协议不符。');
}
function fields(value: unknown, names: string): Dict {
  check(value && typeof value === 'object' && !Array.isArray(value));
  const allowed = new Set(names.split(' '));
  check(Object.keys(value).every(k => allowed.has(k)));
  return value as Dict;
}
function number(n: unknown, min: number, max: number): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
}
function vector(v: unknown, length: number, lo: number, hi: number): v is number[] {
  return Array.isArray(v) && v.length === length && v.every(n => number(n,lo,hi));
}
function anchor(value: unknown) {
  if (value == null) return;
  const a=fields(value,'by tag role key');
  check(typeof a.tag === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(a.tag));
  check(typeof a.role === 'string' && /^[a-z-]{0,32}$/.test(a.role));
  if (a.by === 'root') { check(a.key === undefined); return; }
  check(typeof a.key === 'string');
  if (a.by === 'path') check(a.key.length<=2550 && a.key.startsWith('html:nth-of-type(1)') && a.key.split('>').length<=32 &&
    a.key.split('>').every(s => /^[a-z][a-z0-9-]{0,63}:nth-of-type\([1-9][0-9]{0,5}\)$/.test(s)));
  else check(['id','data-testid','data-track-id','data-recorder-label'].includes(String(a.by)) && /^[a-z0-9]{1,7}$/.test(a.key));
}
export function checkedDevice(value: Object): string {
  const d=fields(value,'dpr orientation safeArea');
  check(number(d.dpr,.25,8) && ['portrait','landscape'].includes(String(d.orientation)) && vector(d.safeArea,4,0,1024));
  return JSON.stringify(d);
}
export function checkedEvent(value: Object, id: string, title: string): string {
  const e=fields(value,'at type via target view result pageId nextPageId pageSource nextPageSource pageOrigin nextView x y endX endY deltaX deltaY viewportW viewportH zoomFrom zoomTo');
  check(['activate','input','scroll','drag','zoom','navigate','keydown'].includes(String(e.type)));
  check(number(e.at,0,8.64e15) && Number.isSafeInteger(e.at));
  for (const [key,v] of Object.entries(e)) {
    if (['at','x','y','endX','endY','deltaX','deltaY','viewportW','viewportH','zoomFrom','zoomTo'].includes(key)) check(typeof v==='number' && Number.isFinite(v));
    else check(typeof v==='string' && v.length<=250);
  }
  return JSON.stringify({...e,demoKey:id,demoName:title});
}
export function checkedStep(value: Object | null, type: string, samples: boolean): string {
  if (value == null) return 'null';
  const s=fields(value,'anchor endAnchor dpr route visualViewport inputMeta scroll dragTrace before after');
  anchor(s.anchor);
  if ('dpr' in s) check(number(s.dpr,.25,8));
  if (s.route!=null) {
    const words='home dashboard workbench overview settings profile help search cart checkout login register orders order products product projects project courses course role-learning capability learn tasks reports members details detail list'.split(' ');
    check(typeof s.route==='string' && s.route.length<=250 && /^#\/?(?:[a-z-]+\/)*[a-z-]+$/.test(s.route) && s.route.slice(1).split('/').filter(Boolean).every(w=>words.includes(w)));
  }
  if ('visualViewport' in s) check(vector(s.visualViewport,5,-65536,65536) && s.visualViewport[0]>0 && s.visualViewport[1]>0 && number(s.visualViewport[2],.05,100));
  if ('inputMeta' in s) {
    check(type==='input');
    const meta=s.inputMeta as Dict;
    switch(meta.kind) {
      case 'select':
        fields(meta,'kind indices');
        check(Array.isArray(meta.indices) && meta.indices.length<=4096 && meta.indices.every((n,i,a)=>number(n,0,65535)&&Number.isInteger(n)&&(!i||n>a[i-1]))); break;
      case 'range': fields(meta,'kind value'); check(Number.isFinite(meta.value)); break;
      case 'checkbox': case 'radio': fields(meta,'kind checked'); check(typeof meta.checked==='boolean'); break;
      case 'private': fields(meta,'kind'); break;
      default:
        fields(meta,'kind length sample');
        check('text textarea email search url tel number contenteditable'.split(' ').includes(String(meta.kind)) && number(meta.length,0,65536) && Number.isInteger(meta.length));
        if ('sample' in meta) check(samples && typeof meta.sample==='string' && meta.sample.length===meta.length && meta.length<=4096);
    }
  }
  if ('scroll' in s) {
    const scroll=fields(s.scroll,'from to');
    check(type==='scroll' && vector(scroll.from,2,-1e8,1e8) && vector(scroll.to,2,-1e8,1e8));
  }
  if (['endAnchor','before','after','dragTrace'].some(k => k in s)) {
    check(type==='drag'); anchor(s.endAnchor);
    for (const k of ['before','after']) check(s[k]==null || (typeof s[k]==='string' && /^[a-z0-9]{1,7}$/.test(s[k] as string)));
    check(Array.isArray(s.dragTrace) && s.dragTrace.length>=2 && s.dragTrace.length<=16 && s.dragTrace.every((p,i,a)=>
      Array.isArray(p) && p.length===3 && number(p[0],0,1) && number(p[1],0,1) && number(p[2],i?a[i-1][2]:0,60000) && Number.isInteger(p[2]) && (i || p[2]===0)));
  }
  return JSON.stringify(s);
}
