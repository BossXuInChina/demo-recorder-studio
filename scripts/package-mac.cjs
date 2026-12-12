const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { parseArgs, promisify } = require('node:util');
const run = promisify(execFile);
const root = path.resolve(__dirname, '..');
const {values:{checkpoint}} = parseArgs({options:{checkpoint:{type:'string'}}});
const version = checkpoint || require('../package.json').version;
if (!/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(version)) throw new Error('测试检查点版本无效。');
const dist = path.join(root, 'dist', version);
if (process.platform !== 'darwin') throw new Error('此脚本生成本机构架的 macOS 应用。');
const electron = require('electron');
const source = path.resolve(path.dirname(electron), '../..');
const name = '原型行为分析';
fs.mkdirSync(dist, {recursive:true});
const temp = fs.mkdtempSync(path.join(dist, '.package-'));
// Keep even checkpoint bundles out of Spotlight while signing and archiving.
const built = path.join(temp, 'bundle.noindex', name + '.app');
const archive = name + '-macOS-' + process.arch + '.zip';
// Let the build unwind and remove its own staging directory on cancellation.
const cancel = new AbortController();
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    process.exitCode = code;
    cancel.abort();
  });
}
async function build() {
  fs.mkdirSync(path.dirname(built));
  await run('ditto', [source, built], {signal:cancel.signal});
  const resources = path.join(built, 'Contents/Resources');
  const app = path.join(resources, 'app');
  fs.mkdirSync(app, {recursive:true});
  for (const item of ['package.json', 'src', 'ui', 'shared', 'mobile-web', 'licenses', 'THIRD_PARTY_NOTICES.md']) fs.cpSync(path.join(root,item),path.join(app,item),{recursive:true});
  if (checkpoint) {
    const manifest = {...require('../package.json'),version};
    fs.writeFileSync(path.join(app,'package.json'),JSON.stringify(manifest,null,2)+'\n');
  }
  const lock = require('../package-lock.json');
  for (const [file, spec] of Object.entries(lock.packages)) {
    if (!file.startsWith('node_modules/') || spec.dev || file.slice(13).includes('/node_modules/')) continue;
    fs.mkdirSync(path.dirname(path.join(app,file)), {recursive:true});
    fs.cpSync(path.join(root,file),path.join(app,file),{recursive:true});
  }
  for (const file of ['LICENSE','LICENSES.chromium.html']) {
    const info = path.resolve(source,'..',file);
    if (fs.existsSync(info)) fs.copyFileSync(info,path.join(resources,file));
  }
  const iconFile = path.join(root, 'ui/icon.icns');
  if (fs.existsSync(iconFile)) {
    fs.copyFileSync(iconFile, path.join(resources, 'icon.icns'));
    fs.rmSync(path.join(resources, 'electron.icns'), {force:true});
  }
  const plist = path.join(built, 'Contents/Info.plist');
  const plistEntries = {
    CFBundleIdentifier:'local.demo-recorder.studio',
    CFBundleName:name,
    CFBundleDisplayName:name,
    CFBundleShortVersionString:version.split('-')[0],
    CFBundleVersion:version.split('-')[0],
    ...(fs.existsSync(iconFile) ? {CFBundleIconFile:'icon.icns'} : {}),
  };
  for (const [key,value] of Object.entries(plistEntries)) {
    execFileSync('/usr/libexec/PlistBuddy', ['-c','Set :'+key+' '+value,plist]);
  }
  const sessionType = 'local.demo-recorder.session';
  const types = {
    CFBundleDocumentTypes:[{CFBundleTypeName:'手机访谈录制包',CFBundleTypeRole:'Viewer',LSHandlerRank:'Owner',
      CFBundleTypeExtensions:['drsession'],LSItemContentTypes:[sessionType]}],
    UTExportedTypeDeclarations:[{UTTypeIdentifier:sessionType,UTTypeConformsTo:['public.zip-archive'],
      UTTypeTagSpecification:{'public.filename-extension':['drsession']}}],
  };
  for (const [key,value] of Object.entries(types)) {
    execFileSync('/usr/bin/plutil',['-replace',key,'-json',JSON.stringify(value),plist]);
  }
  const now = new Date();
  fs.utimesSync(built, now, now);
  fs.utimesSync(plist, now, now);
  execFileSync('codesign',['--force','--deep','--sign','-',built],{stdio:'inherit'});
  execFileSync('codesign',['--verify','--deep','--strict',built]);
  const stagedZip = path.join(temp, archive);
  await run('ditto',['-c','-k','--sequesterRsrc','--keepParent',built,stagedZip], {signal:cancel.signal});
  await run('/usr/bin/unzip', ['-tqq', stagedZip], {signal:cancel.signal});
  fs.renameSync(stagedZip, path.join(dist, archive));
  console.log(path.join(dist,archive));
}
build().finally(() => fs.rmSync(temp,{recursive:true,force:true})).catch(error => {
  console.error(error.name === 'AbortError' ? '已取消打包。' : error);
  process.exitCode ||= 1;
});
