'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {zipFixture} = require('./fixtures/zip.cjs');
const { importDemo } = require('../src/importer.cjs');

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-import-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('单 HTML 暴露自身，能读取内联脚本里含 HTML 字符串的原型', async t => {
  const root = await workspace(t);
  const html = '<title>认证 &amp; 管理</title><script>const template = "<script src=fake.js>";</script>';
  await fs.writeFile(path.join(root, '原型.html'), html);
  await fs.writeFile(path.join(root, '邻居.txt'), 'neighbor');
  const demo = await importDemo(path.join(root, '原型.html'));
  t.after(() => demo.dispose());
  assert.deepEqual(demo.entries, [{ id: '原型.html', title: '认证 & 管理', path: '原型.html' }]);
  assert.equal(String(await demo.read('原型.html')), html);
  await assert.rejects(demo.read('邻居.txt'), /找不到/);
  await assert.rejects(demo.read('../邻居.txt'), /目录边界/);
  await demo.dispose();
  await assert.rejects(demo.read('原型.html'), /关闭/);
});

test('单选入口能读取同级 assets 中的编码资源，整目录仍展示多个 HTML', async t => {
  const root = await workspace(t);
  const page = path.join(root, 'index.html');
  await fs.mkdir(path.join(root, 'assets'));
  await fs.writeFile(page, '<base href="./assets/"><script src="my%20demo.js?v=1"></script>');
  await fs.writeFile(path.join(root, 'assets', 'my demo.js'), '/*demo*/');
  await fs.writeFile(path.join(root, '另一个.htm'), '<title>过程稿</title>');
  const selected = await importDemo(page);
  t.after(() => selected.dispose());
  assert.deepEqual(selected.entries.map(e => e.path), ['index.html']);
  assert.equal(String(await selected.read('assets/my demo.js')), '/*demo*/');
  await assert.rejects(selected.read('另一个.htm'), /找不到/);
  const demo = await importDemo(root);
  t.after(() => demo.dispose());
  assert.deepEqual(demo.entries.map(e => e.path), ['index.html', '另一个.htm']);
  assert.equal(String(await demo.read('assets/my demo.js')), '/*demo*/');
  await fs.unlink(path.join(root, 'assets', 'my demo.js'));
  await assert.rejects(importDemo(page), /缺少脚本/);
  await assert.rejects(importDemo(root), /缺少脚本/);
});

test('单选 index.html 能按需读取未写在入口里的 chunk、字体和图片，忽略相邻入口和清单', async t => {
  const root = await workspace(t);
  const page = path.join(root, 'index.html');
  await fs.writeFile(page, '<title>当前入口</title><script src="assets/app.js"></script>');
  const resources = {
    'assets/app.js': 'const openDetail = () => import("./chunks/detail.js")',
    'assets/chunks/detail.js': 'export const title = "详情"',
    'assets/fonts/正文.woff2': 'fixture-font',
    'assets/images/放大图.webp': 'fixture-image',
  };
  for (const [name, content] of Object.entries(resources)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  await fs.writeFile(path.join(root, 'assets/help.html'), '<title>组件帮助</title>');
  await fs.writeFile(path.join(root, '其他.html'), '另一个入口');
  await fs.writeFile(path.join(root, 'catalog.json'), JSON.stringify([{ id: 'other', htmlPath: '其他.html' }]));
  await fs.mkdir(path.join(root, 'private'));
  await fs.writeFile(path.join(root, 'private', 'notes.txt'), '笔记');
  const demo = await importDemo(page);
  t.after(() => demo.dispose());
  assert.deepEqual(demo.entries, [{ id: 'index.html', title: '当前入口', path: 'index.html' }]);
  for (const [name, content] of Object.entries(resources)) assert.equal(String(await demo.read(name)), content);
  for (const name of ['其他.html', 'catalog.json', 'private/notes.txt']) await assert.rejects(demo.read(name), /找不到/);
});

test('单选 HTML 时，同级 assets 目录和内部资源均须为真实文件', async t => {
  const root = await workspace(t);
  const page = path.join(root, 'index.html');
  await fs.writeFile(page, '<script src="assets/demo.js"></script>');
  await fs.mkdir(path.join(root, 'original'));
  await fs.writeFile(path.join(root, 'original', 'demo.js'), '/* demo */');
  const assets = path.join(root, 'assets');
  await fs.symlink('original', assets, 'dir');
  await assert.rejects(importDemo(page), /符号链接/);
  await fs.unlink(assets);
  await fs.mkdir(assets);
  await fs.symlink('../original/demo.js', path.join(assets, 'demo.js'));
  await assert.rejects(importDemo(page), /符号链接/);
});

test('单选入口能读取明确引用的同级脚本、样式和图片，未引用的散落脚本只在导入目录时可读', async t => {
  const root = await workspace(t);
  const page = path.join(root, 'index.html');
  await fs.writeFile(page, '<script src="standalone.js"></script><link rel="stylesheet" href="theme.css"><img src="logo.png">');
  await fs.writeFile(path.join(root, 'standalone.js'), '/* shared */');
  await fs.writeFile(path.join(root, 'theme.css'), 'body {}');
  await fs.writeFile(path.join(root, 'logo.png'), 'image');
  await fs.writeFile(path.join(root, 'archive.js'), 'unused');
  await fs.mkdir(path.join(root, 'static', 'lazy'), { recursive: true });
  await fs.writeFile(path.join(root, 'static', 'lazy', 'next.js'), 'export default 2');
  const demo = await importDemo(page);
  t.after(() => demo.dispose());
  assert.equal(String(await demo.read('standalone.js')), '/* shared */');
  assert.equal(String(await demo.read('theme.css')), 'body {}');
  assert.equal(String(await demo.read('logo.png')), 'image');
  assert.equal(String(await demo.read('static/lazy/next.js')), 'export default 2');
  await assert.rejects(demo.read('archive.js'), /找不到/);
  const folder = await importDemo(root);
  t.after(() => folder.dispose());
  assert.equal(String(await folder.read('archive.js')), 'unused');
});

test('合集 ZIP 按 catalog 选正式入口，保留共享字体与外包目录', async t => {
  const root = await workspace(t);
  const file = path.join(root, '合集.zip');
  const scenes = [
    { id: 'members', title: '成员权限', surface: '移动端原型', htmlPath: 'demos/members/html/index.html' },
    { id: 'trade', title: '交易', htmlPath: 'demos/trade/html/交易.html' },
  ];
  await fs.writeFile(file, zipFixture([
    ['原型/catalog.json', JSON.stringify(scenes)],
    ['原型/index.html', '<title>合集首页</title>'],
    ['原型/demos/members/html/index.html', '<script src="./assets/main.js"></script>'],
    ['原型/demos/members/html/assets/main.js', '/* demo */'],
    ['原型/demos/trade/html/交易.html', '<title>交易</title>'],
    ['原型/demos/trade/html/里程碑.html', 'old'],
    ['原型/shared/fonts/品牌.ttf', 'font'],
    ['__MACOSX/._index.html', 'ignore'],
  ]));
  const demo = await importDemo(file);
  t.after(() => demo.dispose());
  assert.deepEqual(demo.entries, scenes.map(({ htmlPath, ...fields }) => ({ ...fields, path: '原型/' + htmlPath })));
  assert.equal(String(await demo.read('原型/shared/fonts/品牌.ttf')), 'font');
  assert.equal(String(await demo.read('原型/demos/members/html/assets/main.js')), '/* demo */');
});

test('离线入口主动提示远端脚本，普通外链、数据和非执行脚本仍可导入', async t => {
  const root = await workspace(t);
  const file = path.join(root, 'page.html');
  for (const markup of [
    '<script src="https://cdn.example/library.js"></script><script>init()</script>',
    '<script type="module" src="//cdn.example/bundle.mjs"></script>',
    '<base href="http://cdn.example/demo/"><script src="app.js"></script>',
  ]) {
    await fs.writeFile(file, markup);
    await assert.rejects(importDemo(file), /外部脚本.*cdn\.example.*本地离线.*打包/);
  }
  await fs.writeFile(file, '<a href="https://docs.example/">说明</a><script src="data:text/javascript,1"></script>' +
    '<script type="application/json" src="https://docs.example/data.json"></script>' +
    '<script nomodule src="https://docs.example/legacy.js"></script>');
  const demo = await importDemo(file);
  t.after(() => demo.dispose());
  assert.equal(demo.entries.length, 1);
});

test('单选 HTML 可定位真实缺失的样式和图片，补全 assets 后可以直接导入', async t => {
  const root = await workspace(t);
  const file = path.join(root, 'index.html');
  await fs.mkdir(path.join(root, 'assets'));
  await fs.writeFile(file, '<link rel="StyleSheet" href="assets/main.css?v=2"><img src="assets/标题.png">');
  await assert.rejects(importDemo(file), /缺少样式表.*main\.css/);
  await fs.writeFile(path.join(root, 'assets', 'main.css'), 'body{}');
  await assert.rejects(importDemo(file), /缺少图片.*标题\.png/);
  await assert.rejects(importDemo(root), /缺少图片.*标题\.png/);
  await fs.writeFile(path.join(root, 'assets', '标题.png'), 'fixture');
  const demo = await importDemo(file);
  t.after(() => demo.dispose());
  assert.equal(demo.entries.length, 1);
  assert.equal(String(await demo.read('assets/main.css')), 'body{}');
  assert.equal(String(await demo.read('assets/标题.png')), 'fixture');
});

test('启用的远程 CSS 提示离线打包，装饰图片及停用样式不会中断导入', async t => {
  const root = await workspace(t);
  const file = path.join(root, 'index.html');
  await fs.writeFile(file, '<link rel="stylesheet" href="//styles.example/theme.css">');
  await assert.rejects(importDemo(file), /外部样式表.*styles\.example.*本地离线/);
  await fs.writeFile(file, '<img src="https://img.example/avatar.png"><img src="data:image/png;base64,AAAA">' +
    '<img loading="lazy" src="later.png"><img src="blob:sample"><link rel="alternate stylesheet" href="other.css">' +
    '<link disabled rel="stylesheet" href="disabled.css"><template><img src="dynamic.png"></template>');
  const demo = await importDemo(file);
  t.after(() => demo.dispose());
  assert.equal(demo.entries.length, 1);
});

test('单场景 ZIP 按 demo.json 选入口，拒绝缺失清单目标', async t => {
  const root = await workspace(t);
  const file = path.join(root, '场景.zip');
  const metadata = ['demo.json', JSON.stringify({ id: 'trade', title: '交易', htmlPath: 'html/current.html' })];
  await fs.writeFile(file, zipFixture([metadata, ['html/current.html', 'demo'], ['html/old.html', 'milestone']]));
  const demo = await importDemo(file);
  assert.deepEqual(demo.entries, [{ id: 'trade', title: '交易', path: 'html/current.html' }]);
  await demo.dispose();
  await fs.writeFile(file, zipFixture([metadata, ['html/old.html', 'milestone']]));
  await assert.rejects(importDemo(file), /清单中的 HTML 入口缺失/);
});

test('目录和 ZIP 都拒绝符号链接和无效成员路径', async t => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, '真实.html'), 'demo');
  await fs.symlink('真实.html', path.join(root, '引用.html'));
  await assert.rejects(importDemo(root), /符号链接/);
  const file = path.join(root, '资料.zip');
  await fs.writeFile(file, zipFixture([['真实.html', 'demo'], ['引用.html', '真实.html', 0o120777]]));
  await assert.rejects(importDemo(file), /符号链接/);
  await fs.writeFile(file, zipFixture([['../入口.html', 'demo']]));
  await assert.rejects(importDemo(file), /无法读取 ZIP/);
});

test('未标 UTF-8 的中文 ZIP 保留入口目录和图标原名，错误的 UTF-8 标记被拒绝', async t => {
  const file = path.join(await workspace(t),'原型.zip');
  const icon = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  await fs.writeFile(file,zipFixture([
    ['移动端/首页.html','<title>移动端</title><img src="图标/设置.svg">'],
    ['移动端/图标/设置.svg',icon],
    [Buffer.concat([Buffer.from([0xcd,0xbc,0xb1,0xea]),Buffer.from('.png')]),'GBK'],
    [Buffer.from([0x82,0x2e,0x70,0x6e,0x67]),'CP437'],
  ],0));
  const pack = await importDemo(file);
  try {
    assert.equal(pack.entries[0].path,'移动端/首页.html');
    assert.equal(String(await pack.read('移动端/图标/设置.svg')),icon);
    assert.equal(String(await pack.read('图标.png')),'GBK');
    assert.equal(String(await pack.read('é.png')),'CP437');
  } finally { await pack.dispose(); }
  await fs.writeFile(file,zipFixture([[Buffer.from([0xff]),'bad']]));
  await assert.rejects(importDemo(file),/无法读取 ZIP/);
});

test('历史快照可用中文相对路径读取旧图标，原清单和版本指纹保持一致',async t=>{
  const {createSnapshots}=require('../src/snapshots.cjs');
  const {getFileNameLowLevel}=require('yauzl');
  const legacy=name=>getFileNameLowLevel(0,Buffer.from(name),[],true);
  const root=await workspace(t), source=path.join(root,'冻结前'), versions=path.join(root,'versions');
  const folder=legacy('移动端'), filename=legacy('设置.svg');
  await fs.mkdir(path.join(source,folder),{recursive:true});
  await fs.writeFile(path.join(source,folder,'index.html'),'<title>首页</title>');
  await fs.writeFile(path.join(source,folder,filename),'icon');
  const snapshots=createSnapshots(versions);
  const {versionId}=await snapshots.importPath(source);
  const manifestFile=path.join(versions,versionId,'snapshot.json'),before=await fs.readFile(manifestFile);
  const pack=await snapshots.openPack(versionId);
  try {
    assert.equal(String(await pack.read(folder+'/设置.svg')),'icon');
    assert.equal(String(await pack.read('移动端/设置.svg')),'icon');
    assert.deepEqual(await fs.readFile(manifestFile),before);
    assert.ok(pack.listFiles().includes(folder+'/'+filename));
    await assert.rejects(pack.read(folder+'/未知.svg'),/找不到/);
  } finally { await pack.dispose(); }
});
