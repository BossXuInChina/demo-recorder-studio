import fs from '@ohos.file.fs';
import util from '@ohos.util';
import hash from '@ohos.file.hash';

export const CHUNK = 64 * 1024;
export const MiB = 1024 * 1024;
export const fresh = fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.READ_WRITE | fs.OpenMode.NOFOLLOW;
export function ensure(ok: boolean, message: string): void {
  if (!ok) throw new Error(message);
}
export function safePath(path: string): string {
  ensure(path.length > 0 && path.length <= 4096 && !/[\\:\x00-\x1f\x7f]/.test(path), '原型包包含无效的文件路径。');
  const segments = path.split('/');
  ensure(segments.length <= 128 && segments.every(p => !!p && p !== '.' && p !== '..'), '原型包包含无效路径或试图越过目录边界。');
  return path.normalize('NFC');
}
export function uuid(): string { return util.generateRandomUUID(true).toLowerCase(); }
export function utf8(s: string): Uint8Array { return new util.TextEncoder().encodeInto(s); }
export function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer as ArrayBuffer;
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}
export function decode(bytes: Uint8Array): string {
  return util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(bytes);
}
export function shaHex(h: hash.HashStream): string {
  const digest = h.digest().toLowerCase();
  ensure(/^[a-f0-9]{64}$/.test(digest), 'SHA-256 摘要格式无效。');
  return digest;
}
export function mkdir(path: string): void { if (!fs.accessSync(path)) fs.mkdirSync(path, true); }
export async function readAt(fd: number, offset: number, size: number): Promise<ArrayBuffer> {
  return fillAt(fd,offset,new ArrayBuffer(size));
}
export async function fillAt(fd: number, offset: number, buffer: ArrayBuffer): Promise<ArrayBuffer> {
  const size=buffer.byteLength;
  let n = 0;
  while (n < size) {
    const part = n === 0 ? buffer : new ArrayBuffer(size - n);
    const got = await fs.read(fd, part, { offset: offset + n, length: size - n });
    ensure(got > 0, '文件提前结束。');
    if (n > 0) new Uint8Array(buffer).set(new Uint8Array(part, 0, got), n);
    n += got;
  }
  return buffer;
}
export async function writeAt(fd: number, offset: number, bytes: ArrayBuffer): Promise<void> {
  let n = 0;
  while (n < bytes.byteLength) {
    const written = await fs.write(fd, n ? bytes.slice(n) : bytes, { offset: offset + n });
    ensure(written > 0, '文件写入失败。');
    n += written;
  }
}
export async function copyFd(fd: number, target: number, limit: number, h?: hash.HashStream,
  progress?: (bytes: number) => Promise<void>): Promise<number> {
  const buf = new ArrayBuffer(CHUNK);
  let count = 0;
  while (true) {
    const n = await fs.read(fd, buf);
    if (!n) return count;
    ensure(count + n <= limit, '原始文件大小超限。');
    const part = n === CHUNK ? buf : buf.slice(0, n);
    h?.update(part);
    await writeAt(target, count, part);
    count += n;
    if (progress) await progress(count);
  }
}
const table = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let v = i;
  for (let bit = 0; bit < 8; bit++) v = (v >>> 1) ^ ((v & 1) ? 0xedb88320 : 0);
  table[i] = v;
}
export function crc32(previous: number, bytes: ArrayBuffer): number {
  let c = ~previous;
  const data = new Uint8Array(bytes);
  for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]) & 255] ^ (c >>> 8);
  return (~c) >>> 0;
}
