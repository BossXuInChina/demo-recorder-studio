'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { crc32 } = require('node:zlib');
const { Parser } = require('htmlparser2');
const yauzl = require('yauzl');

const { limits, htmlFile, safePath, ignored, discover } = require('../shared/demo-discovery.js');
const { inspectHtmlContent, findInjectionOffset } = require('../shared/html-admission-core.js');
const parserFactory = callbacks => new Parser(callbacks);
const assetFolders = new Set(['assets', 'static', 'js', 'css', 'images', 'img', 'fonts', 'media']);
const declaredTypes = {
  '脚本': /\.(?:m?js|cjs)$/i,
  '样式表': /\.css$/i,
  '图片': /\.(?:svg|png|jpe?g|gif|webp|avif|ico|bmp)$/i,
};

// Index only validated files; single-entry demos add accompanying assets as needed.
function makeIndex(fileLimit = () => limits.file, totalLimit = limits.total) {
  const files = new Map();
  let count = 0;
  let total = 0;
  return {
    files,
    countItem() {
      if (++count > limits.count) throw new Error('文件条目超过 12000 个，请只导入构建后的离线交付目录。');
    },
    add(key, size, source, countNewItem = false) {
      if (files.has(key)) throw new Error('原型包含名称重复的文件：' + key);
      const maxSize = fileLimit(key);
      if (size > maxSize) throw new Error('文件超过 ' + maxSize / (1024 * 1024) + ' MiB，请缩小原型资源：' + key);
      if (total + size > totalLimit) throw new Error('原型展开后超过 ' + totalLimit / (1024 ** 3) + ' GiB，请按场景单独打包。');
      if (countNewItem) this.countItem();
      total += size;
      files.set(key, { size, source });
    },
  };
}

async function readBytes(stream, expectedSize) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > expectedSize) throw new Error('文件大小发生变化，请重新导入原型。');
    chunks.push(chunk);
  }
  if (size !== expectedSize) throw new Error('文件内容不完整，请重新导入原型。');
  return Buffer.concat(chunks, size);
}

async function openDisk(input, directory) {
  const root = await fs.realpath(directory ? input : path.dirname(input));
  const index = makeIndex();
  async function visit(fullPath, rawKey) {
    const key = safePath(rawKey);
    if (index.files.get(key)?.source.fullPath === fullPath) return;
    index.countItem();
    const info = await fs.lstat(fullPath);
    if (info.isSymbolicLink()) throw new Error('请用真实文件替换符号链接：' + key);
    if (info.isDirectory()) {
      await walk(fullPath, rawKey);
    } else if (info.isFile()) {
      index.add(key, info.size, { fullPath, dev: info.dev, ino: info.ino });
    } else {
      throw new Error('原型目录只支持普通文件：' + key);
    }
  }
  async function walk(directoryPath, prefix) {
    for (const name of await fs.readdir(directoryPath)) {
      if (!ignored(name)) await visit(path.join(directoryPath, name), prefix ? prefix + '/' + name : name);
    }
  }
  let snapshotFiles;
  if (directory) await walk(root, '');
  else await visit(path.join(root, path.basename(input)), path.basename(input));

  return {
    files: index.files,
    async listFiles() {
      if (snapshotFiles) return snapshotFiles.slice();
      if (!directory) {
        // A bundler can load chunks and fonts long after the entry HTML is
        // parsed. Freeze only the asset folders the single-file preview serves.
        for (const name of await fs.readdir(root)) {
          if (!assetFolders.has(name.toLowerCase())) continue;
          const dir = path.join(root, name);
          const info = await fs.lstat(dir);
          if (info.isSymbolicLink()) throw new Error('请用真实文件替换符号链接：' + name);
          if (info.isDirectory()) await walk(dir, name);
        }
      }
      snapshotFiles = [...index.files.keys()].sort();
      return snapshotFiles.slice();
    },
    async lookup(key, declaredKind) {
      if (directory || index.files.has(key)) return index.files.get(key);
      const parts = key.split('/');
      if (parts.some(ignored)) return;
      const assetFolder = parts.length > 1 && assetFolders.has(parts[0].toLowerCase());
      if (!assetFolder && !declaredTypes[declaredKind]?.test(key)) return;

      const fullPath = path.join(root, ...parts);
      let info;
      try {
        info = await fs.lstat(fullPath);
        if (info.isSymbolicLink() || (await fs.realpath(fullPath)).normalize('NFC') !== fullPath.normalize('NFC')) {
          throw new Error('请用真实文件替换符号链接：' + key);
        }
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
        throw error;
      }
      if (!info.isFile()) return;
      // Concurrent browser requests can discover the same font or chunk.
      if (!index.files.has(key)) index.add(key, info.size, {fullPath, dev:info.dev, ino:info.ino}, true);
      return index.files.get(key);
    },
    async load({ size, source }) {
      const real = await fs.realpath(source.fullPath);
      if (path.relative(root, real).split(path.sep)[0] === '..' || real.normalize('NFC') !== source.fullPath.normalize('NFC')) {
        throw new Error('原型文件路径已更改，请重新导入。');
      }
      const handle = await fs.open(source.fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.dev !== source.dev || info.ino !== source.ino || info.size !== size) {
          throw new Error('原型文件已更改，请重新导入。');
        }
        return await readBytes(handle.createReadStream({ autoClose: false }), size);
      } finally {
        await handle.close();
      }
    },
    async close() {},
  };
}

const utf8Name = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
const legacyChineseName = new TextDecoder('gb18030', {fatal:true});
function decodeZipEntryName(entry) {
  const raw = entry.fileName;
  if (entry.generalPurposeBitFlag & 0x800) return utf8Name.decode(raw);
  // Preserve ZIP writers' explicit, CRC-bound Unicode path when present.
  for (const {id,data} of entry.extraFields) {
    if (id === 0x7075 && data.length > 5 && data[0] === 1 && data.readUInt32LE(1) === crc32(raw)) {
      return utf8Name.decode(data.subarray(5));
    }
  }
  try { return utf8Name.decode(raw); } catch { /* Legacy ZIP without a UTF-8 flag. */ }
  try { return legacyChineseName.decode(raw); } catch {
    // yauzl's CP437 table maps some control bytes to printable glyphs.
    if (raw.some(b => b < 32 || b === 127)) throw new Error('原型包包含无效的文件路径。');
    return yauzl.getFileNameLowLevel(0,raw,[],true);
  }
}

async function openArchive(input, size, {zipLimit = limits.zip, totalLimit, fileLimit, includeIgnored = false} = {}) {
  const sizeError = () => new Error('ZIP 超过 ' + zipLimit / (1024 * 1024) + ' MiB，请按场景单独打包。');
  if (size > zipLimit) throw sizeError();
  const archive = await yauzl.openPromise(input, { autoClose: false, decodeStrings: false, validateEntrySizes: true });
  const index = makeIndex(fileLimit, totalLimit);
  const directories = new Set();
  async function close() {
    if (!archive.isOpen) return;
    const closed = once(archive, 'close');
    archive.close();
    await closed;
  }
  try {
    if (archive.fileSize > zipLimit) throw sizeError();
    for await (const entry of archive.eachEntry()) {
      index.countItem();
      const name = decodeZipEntryName(entry);
      if (/\p{Cc}/u.test(name)) throw new Error('原型包包含无效的文件路径。');
      const directory = name.endsWith('/');
      const key = safePath(directory ? name.slice(0, -1) : name);
      const parts = key.split('/');
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (kind && kind !== (directory ? 0o040000 : 0o100000)) {
        throw new Error('ZIP 包含符号链接或非常规文件，请先替换：' + key);
      }
      if (!includeIgnored && parts.some(ignored)) continue;
      if (entry.isEncrypted()) throw new Error('请重新导出未加密的 ZIP。');
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/');
        if (index.files.has(parent)) throw new Error('ZIP 中文件与目录重名：' + parent);
        directories.add(parent);
      }
      if (directory) {
        if (index.files.has(key)) throw new Error('ZIP 中文件与目录重名：' + key);
        if (includeIgnored && entry.uncompressedSize !== 0) throw new Error('ZIP 目录条目包含文件内容：' + key);
        directories.add(key);
      } else {
        if (directories.has(key)) throw new Error('ZIP 中文件与目录重名：' + key);
        index.add(key, entry.uncompressedSize, entry);
      }
    }
    return {
      files: index.files,
      lookup: key => index.files.get(key),
      stream: ({ source }) => archive.openReadStreamPromise(source),
      async load({ size: entrySize, source }) {
        const bytes = await readBytes(await archive.openReadStreamPromise(source), entrySize);
        if (crc32(bytes) !== source.crc32) throw new Error('ZIP 资源校验失败：' + decodeZipEntryName(source));
        return bytes;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function inspectHtml(file, store) {
  const html = (await store.load(store.files.get(file))).toString('utf8');
  return inspectHtmlContent(file, html, (key, kind) => store.lookup(key, kind), parserFactory);
}

async function importDemo(inputPath) {
  const input = path.resolve(inputPath);
  const info = await fs.lstat(input);
  if (info.isSymbolicLink()) throw new Error('请选择真实的原型文件或目录。');
  let store;
  if (info.isDirectory() || (info.isFile() && htmlFile.test(input))) {
    store = await openDisk(input, info.isDirectory());
  } else if (info.isFile() && /\.zip$/i.test(input)) {
    try { store = await openArchive(input, info.size); }
    catch (error) { throw new Error('无法读取 ZIP，请检查目录、压缩格式和文件完整性。' + error.message, { cause: error }); }
  } else {
    throw new Error('请选择 HTML 文件、场景目录或 ZIP。');
  }
  try {
    const entries = await discover(store, inspectHtml);
    let closed = false;
    return {
      entries,
      listFiles: () => store.listFiles ? store.listFiles() : [...store.files.keys()].sort(),
      async read(relativePath) {
        if (closed) throw new Error('原型已关闭，请重新导入。');
        const key = safePath(relativePath);
        const file = await store.lookup(key);
        if (!file) throw new Error('原型中找不到文件：' + key);
        return store.load(file);
      },
      async dispose() {
        if (closed) return;
        closed = true;
        await store.close();
      },
    };
  } catch (error) {
    await store.close();
    throw error;
  }
}

function injectRecorderScripts(html, scripts) {
  const insertion = findInjectionOffset(html, parserFactory);
  return html.slice(0,insertion) + scripts + html.slice(insertion);
}

module.exports = { importDemo, openArchive, safePath, limits, injectRecorderScripts };
