import fs from '@ohos.file.fs';
import { CHUNK, crc32, ensure, fillAt, safePath, utf8, writeAt } from './Binary';

interface Entry { name: Uint8Array; start: number; size: number; crc: number; }
const zip32 = 0xffffffff;
function header(entry: Entry, central: boolean): ArrayBuffer {
  const shift = central ? 2 : 0, length = central ? 46 : 30;
  const data = new ArrayBuffer(length+entry.name.length), v = new DataView(data);
  v.setUint32(0,central ? 0x02014b50 : 0x04034b50,true);
  if (central) { v.setUint16(4,20,true); v.setUint32(42,entry.start,true); }
  v.setUint16(4+shift,20,true);
  v.setUint16(6+shift,0x0800,true);
  v.setUint32(14+shift,entry.crc,true);
  v.setUint32(18+shift,entry.size,true);
  v.setUint32(22+shift,entry.size,true);
  v.setUint16(26+shift,entry.name.length,true);
  new Uint8Array(data).set(entry.name,length);
  return data;
}
export class StreamingStoreZipWriter {
  private fd: number;
  private position: number = 0;
  private entries: Entry[] = [];
  private names: Set<string> = new Set();
  constructor(fd: number) { this.fd = fd; }
  private async append(data: ArrayBuffer): Promise<void> {
    ensure(this.position+data.byteLength < zip32,'导出超过 ZIP32 大小限制。');
    await writeAt(this.fd,this.position,data);
    this.position += data.byteLength;
  }
  private create(path: string, size: number): Entry {
    ensure(safePath(path) === path && !this.names.has(path) && this.entries.length < 65534 &&
      size >= 0 && size < zip32,'归档路径重复或超过 ZIP32 限制。');
    this.names.add(path);
    const item: Entry = {name:utf8(path),start:this.position,size,crc:0};
    this.entries.push(item);
    return item;
  }
  async bytes(path: string, data: Uint8Array): Promise<void> {
    const item = this.create(path,data.length);
    const bytes = data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength);
    item.crc = crc32(0,bytes);
    await this.append(header(item,false));
    await this.append(bytes);
  }
  async document(path: string, produce: (emit: (data: Uint8Array) => Promise<void>) => Promise<void>): Promise<void> {
    const item=this.create(path,0);
    await this.append(header(item,false));
    await produce(async (data: Uint8Array): Promise<void> => {
      const bytes=data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength);
      item.size+=bytes.byteLength;
      item.crc=crc32(item.crc,bytes);
      await this.append(bytes);
    });
    await writeAt(this.fd,item.start,header(item,false));
  }
  async file(path: string, source: string): Promise<void> {
    const f = fs.openSync(source,fs.OpenMode.READ_ONLY);
    try {
      const item = this.create(path,fs.statSync(f.fd).size);
      await this.append(header(item,false));
      const buffer=new ArrayBuffer(CHUNK);
      for (let offset=0; offset<item.size; offset+=CHUNK) {
        const bytes=await fillAt(f.fd,offset,item.size-offset>=CHUNK?buffer:new ArrayBuffer(item.size-offset));
        item.crc = crc32(item.crc,bytes);
        await this.append(bytes);
      }
      await writeAt(this.fd,item.start,header(item,false));
    } finally { fs.closeSync(f); }
  }
  async finish(): Promise<void> {
    const start = this.position;
    for (const item of this.entries) await this.append(header(item,true));
    const end = new ArrayBuffer(22), v = new DataView(end);
    v.setUint32(0,0x06054b50,true);
    v.setUint16(8,this.entries.length,true);
    v.setUint16(10,this.entries.length,true);
    v.setUint32(12,this.position-start,true);
    v.setUint32(16,start,true);
    await this.append(end);
    fs.fsyncSync(this.fd);
  }
}
