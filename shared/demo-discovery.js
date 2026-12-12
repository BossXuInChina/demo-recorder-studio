;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.StudioDemoDiscovery = factory()
})(globalThis, function () {
'use strict';

const MiB = 1024 * 1024;
const limits = Object.freeze({ count: 12000, file: 128 * MiB, total: 1024 * MiB, zip: 512 * MiB, manifest: MiB });
const htmlFile = /\.html?$/i;
const basename = file => file.slice(file.lastIndexOf('/') + 1);

function safePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\\:\x00-\x1f\x7f]/.test(value)) {
    throw new Error('原型包包含无效的文件路径。');
  }
  const parts = value.split('/');
  if (parts.length > 128 || parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error('原型包包含无效路径或试图越过目录边界。');
  }
  return value.normalize('NFC');
}

function ignored(name) {
  return name.startsWith('.') || name === '__MACOSX';
}

// The store supplies a Map of file records and a load method returning text or UTF-8 bytes.
async function manifest(store, file) {
  const record = store.files.get(file);
  if (record.size > limits.manifest) throw new Error('交付清单过大：' + file);
  const bytes = await store.load(record);
  try {
    const json = typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', {ignoreBOM:true}).decode(bytes);
    return JSON.parse(json.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('交付清单无法解析，请检查 JSON 格式：' + file);
  }
}

async function discover(store, inspectHtmlFn) {
  const names = [...store.files.keys()].sort();
  const html = names.filter(file => htmlFile.test(file));
  if (!html.length) throw new Error('没有找到 HTML 入口，请选择构建后的场景目录或 ZIP。');
  const descriptors = names.filter(file => ['catalog.json', 'demo.json'].includes(basename(file)));
  descriptors.sort((a, b) => a.split('/').length - b.split('/').length ||
    Number(basename(a) === 'demo.json') - Number(basename(b) === 'demo.json'));
  let entries = [];
  for (const file of descriptors) {
    // A nested manifest describes only its own subtree. Never hide sibling prototypes.
    const folder = file.slice(0, file.lastIndexOf('/') + 1);
    if (html.some(entry => !entry.startsWith(folder))) continue;
    const isCatalog = basename(file) === 'catalog.json';
    const data = await manifest(store, file);
    const items = isCatalog ? data : [data];
    if (!Array.isArray(items) || !items.length || !items.every(item => typeof item?.htmlPath === 'string')) continue;
    entries = items.map(item => {
      const relative = safePath(item.htmlPath.replace(/^\.\//, ''));
      const entryPath = folder + relative;
      if (!htmlFile.test(entryPath) || !store.files.has(entryPath)) throw new Error('清单中的 HTML 入口缺失：' + entryPath);
      const entry = { id: String(item.id || entryPath), title: String(item.title || ''), path: entryPath };
      const surface = typeof item.surface === 'string' ? item.surface.trim() : '';
      if (surface && surface.length <= 100 && !/[\x00-\x1f\x7f]/.test(surface)) entry.surface = surface;
      return entry;
    });
    break;
  }
  if (!entries.length) {
    html.sort((a, b) => Number(!/^index\.html?$/i.test(basename(a))) -
      Number(!/^index\.html?$/i.test(basename(b))) || a.split('/').length - b.split('/').length);
    entries = html.map(file => ({ id: file, title: '', path: file }));
  }
  if (new Set(entries.map(item => item.id)).size !== entries.length) throw new Error('交付清单中存在重复的场景 ID。');
  for (const item of entries) {
    const title = await inspectHtmlFn(item.path, store);
    item.title ||= title || basename(item.path);
  }
  return entries;
}

return { limits, htmlFile, safePath, ignored, discover };
});
