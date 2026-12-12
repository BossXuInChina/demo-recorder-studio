import { ImportProgress } from '../demo/ImportProgress';
import fs from '@ohos.file.fs';
import statvfs from '@ohos.file.statvfs';
import util from '@ohos.util';
import zlib from '@ohos.zlib';
import { CHUNK, MiB, crc32, ensure, exactBuffer, fresh, mkdir, readAt, safePath, uuid, writeAt } from './Binary';

export interface Asset { path: string; size: number; }
interface Member extends Asset { packed: number; local: number; method: number; crc: number; }
class Header {
  view: DataView;
  constructor(bytes: ArrayBuffer) { this.view = new DataView(bytes); }
  short(i: number): number { return this.view.getUint16(i, true); }
  long(i: number): number { return this.view.getUint32(i, true); }
}
class Budget { used: number = 0; }
const bad = 'ZIP 结构、文件类型或校验值无效。';
// Match desktop src/importer.cjs decodeZipEntryName: UTF-8 flag -> strict UTF-8
// -> CRC-bound 0x7075 Unicode extra -> GB18030 -> CP437.
const high437='ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
function decodeStrict(encoding: string, bytes: Uint8Array, ignoreBOM: boolean): string {
  return util.TextDecoder.create(encoding, { fatal: true, ignoreBOM }).decodeToString(bytes);
}
function memberName(name: Uint8Array, extra: ArrayBuffer, flags: number): string {
  if (flags & 0x800) return decodeStrict('utf-8', name, true);
  try { return decodeStrict('utf-8', name, true); } catch (_) { /* Legacy ZIP without UTF-8 flag. */ }
  const h=new Header(extra);
  for (let i=0; i<extra.byteLength;) {
    ensure(i+4<=extra.byteLength,bad);
    const field=h.short(i), len=h.short(i+2);
    i+=4;
    ensure(i+len<=extra.byteLength,bad);
    if (field===0x7075 && len>=6 && h.view.getUint8(i)===1 && h.long(i+1)===crc32(0,exactBuffer(name)))
      return decodeStrict('utf-8', new Uint8Array(extra,i+5,len-5), true);
    i+=len;
  }
  try { return decodeStrict('gb18030', name, false); } catch (_) {
    for (let i=0; i<name.length; i++) ensure(name[i]>=32 && name[i]!==127, bad);
    let decoded='';
    for (let i=0; i<name.length; i++) decoded+=name[i]<128?String.fromCharCode(name[i]):high437.charAt(name[i]-128);
    return decoded;
  }
}
async function directory(fd: number, size: number, parent: string, needsSpace: boolean, progress: ImportProgress): Promise<Member[]> {
  const end = new Header(await readAt(fd, Math.max(0, size-65557), Math.min(size, 65557)));
  let p = end.view.byteLength - 22;
  while (p >= 0 && (end.long(p) !== 0x06054b50 || p+22+end.short(p+20) !== end.view.byteLength)) p--;
  ensure(p >= 0 && end.short(p+4) === 0 && end.short(p+6) === 0, bad);
  const count = end.short(p+10), length = end.long(p+12), start = end.long(p+16);
  ensure(count === end.short(p+8) && count <= 12000 && start+length === size-end.view.byteLength+p, bad);
  const seen = new Set<string>(), dirs = new Set<string>(), files = new Set<string>();
  const members: Member[] = [];
  let cursor = start, total = 0;
  for (let i=0; i<count; i++) {
    if (i % 16 === 0) await progress.directory(i,count);
    const h = new Header(await readAt(fd, cursor, 46));
    ensure(h.long(0) === 0x02014b50 && h.short(34) === 0, bad);
    const len = h.short(28), extra = h.short(30), comment = h.short(32);
    ensure(len > 0 && len <= 16384 && cursor+46+len+extra+comment <= start+length, bad);
    const nameBytes=new Uint8Array(await readAt(fd,cursor+46,len));
    const raw=memberName(nameBytes,await readAt(fd,cursor+46+len,extra),h.short(8));
    const dir = raw.endsWith('/'), path = safePath(dir ? raw.slice(0,-1) : raw);
    const mode = (h.long(38) >>> 16) & 0xf000;
    ensure((mode === 0 || mode === (dir ? 0x4000 : 0x8000)) && (h.long(38) & 0x408) === 0 && (!(h.long(38) & 0x10) || dir), bad);
    cursor += 46+len+extra+comment;
    const parts = path.split('/');
    if (parts.some(s => s.startsWith('.') || s === '__MACOSX')) continue;
    ensure(!seen.has(path) && (h.short(8) & ~0x080e) === 0, bad);
    seen.add(path);
    let prefix = '';
    for (let j=0; j<parts.length-1; j++) {
      prefix += (j ? '/' : '')+parts[j];
      ensure(!files.has(prefix), bad);
      dirs.add(prefix);
    }
    if (dir) {
      ensure(!files.has(path) && h.long(24) === 0, bad);
      dirs.add(path);
      continue;
    }
    ensure(!dirs.has(path), bad);
    files.add(path);
    const method=h.short(10), expanded=h.long(24), packed=h.long(20), local=h.long(42);
    total += expanded;
    ensure((method === 8 || (method === 0 && packed === expanded)) && local+30+packed <= start &&
      expanded <= 128*MiB && total <= 1024*MiB, bad);
    const lh = new Header(await readAt(fd, local, 30));
    ensure(lh.long(0) === 0x04034b50 && lh.short(6) === h.short(8) && lh.short(8) === method && lh.short(26) === len, bad);
    const offset = local+30+len+lh.short(28);
    const localName=new Uint8Array(await readAt(fd,local+30,len));
    ensure(offset+packed <= start && nameBytes.every((b,i) => b===localName[i]), bad);
    members.push({ path, size: expanded, method, packed, local: offset, crc:h.long(16) });
  }
  ensure(cursor === start+length && (!needsSpace || total <= await statvfs.getFreeSize(parent)), 'ZIP 目录不完整或设备剩余空间不足。');
  return members;
}

async function extract(fd: number, target: number, item: Member, budget: Budget, tick: () => Promise<void>): Promise<void> {
  let consumed = 0, size = 0, crc = 0;
  const emit = async (data: ArrayBuffer): Promise<void> => {
    ensure(size+data.byteLength <= Math.min(item.size,128*MiB) && budget.used+data.byteLength <= 1024*MiB, '解压输出超出限额。');
    await writeAt(target, size, data);
    crc = crc32(crc,data);
    size += data.byteLength;
    budget.used += data.byteLength;
    await tick();
  };
  if (item.method === 0) {
    while (consumed < item.packed) {
      const data = await readAt(fd,item.local+consumed,Math.min(CHUNK,item.packed-consumed));
      await emit(data);
      consumed += data.byteLength;
    }
  } else {
    const engine = await zlib.createZip();
    const initial: zlib.ZStream = {};
    ensure(await engine.inflateInit2(initial,-15) === zlib.ReturnStatus.OK,bad);
    try {
      let input = new ArrayBuffer(0);
      while (true) {
        if (!input.byteLength && consumed < item.packed)
          input = await readAt(fd,item.local+consumed,Math.min(CHUNK,item.packed-consumed));
        const out = new ArrayBuffer(CHUNK);
        const args: zlib.ZStream = { nextIn:input, availableIn:input.byteLength, nextOut:out, availableOut:CHUNK };
        const result = await engine.inflate(args,zlib.CompressFlushMode.NO_FLUSH);
        const state = await engine.getZStream();
        const remaining = state.availableIn!, produced = CHUNK-state.availableOut!;
        ensure(remaining >= 0 && remaining <= input.byteLength && produced >= 0 && produced <= CHUNK, bad);
        const used = input.byteLength-remaining;
        consumed += used;
        await emit(produced === CHUNK ? out : out.slice(0,produced));
        if (result === zlib.ReturnStatus.STREAM_END) break;
        ensure(result === zlib.ReturnStatus.OK && (used > 0 || produced > 0),bad);
        input = input.slice(used);
      }
    } finally { await engine.inflateEnd(initial); }
  }
  ensure(consumed === item.packed && crc === item.crc && size === item.size,bad);
}

export async function unpack(source: string, parent: string, digest: string, progress: ImportProgress): Promise<Asset[]> {
  mkdir(parent);
  const dest = parent+'/'+digest, stage = dest+'.'+uuid()+'.part';
  const f = fs.openSync(source,fs.OpenMode.READ_ONLY);
  try {
    const size = fs.statSync(f.fd).size;
    ensure(size <= 512*MiB,bad);
    const members = await directory(f.fd,size,parent,!fs.accessSync(dest),progress);
    if (!fs.accessSync(dest)) {
      mkdir(stage);
      try {
        const budget = new Budget();
        const total = members.reduce((sum, item) => sum + item.size, 0);
        let index = 0;
        const tick = (): Promise<void> => progress.extracting(index,members.length,budget.used,total);
        await tick();
        for (const item of members) {
          const path = stage+'/'+item.path;
          mkdir(path.slice(0,path.lastIndexOf('/')));
          const out = fs.openSync(path,fresh);
          try { await extract(f.fd,out.fd,item,budget,tick); } finally { fs.closeSync(out); }
          index++;
          await tick();
        }
        fs.renameSync(stage,dest);
      } finally { if (fs.accessSync(stage)) fs.rmdirSync(stage); }
    }
    return members.map((m): Asset => ({path:m.path,size:m.size}));
  } finally { fs.closeSync(f); }
}
