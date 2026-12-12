'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const path = require('node:path');
const { parseArgs } = require('node:util');

const root = path.resolve(__dirname, '..');
const { version } = require('../package.json');
const lock = require('../package-lock.json');
const electron = createRequire(require.resolve('electron/package.json'));
const { version: runtimeVersion } = electron('./package.json');
const checksums = electron('./checksums.json');
const { downloadArtifact } = electron('@electron/get');
const { extract } = electron('@electron-internal/extract-zip');
const { values } = parseArgs({ options: { 'runtime-zip': { type: 'string' } } });

async function packageWindows() {
  if (runtimeVersion !== lock.packages['node_modules/electron'].version) {
    throw new Error('Electron 与锁定版本不一致，请先运行 npm ci。');
  }
  const runtime = values['runtime-zip'] || await downloadArtifact({
    version: runtimeVersion, artifactName: 'electron', platform: 'win32', arch: 'x64', checksums,
  });
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(runtime)) hash.update(chunk);
  if (hash.digest('hex') !== checksums['electron-v' + runtimeVersion + '-win32-x64.zip']) {
    throw new Error('Windows Electron 运行时的 SHA-256 校验未通过。');
  }

  const dist = path.join(root, 'dist', version);
  await fs.mkdir(dist, { recursive: true });
  const stage = await fs.mkdtemp(path.join(dist, '.package-win-'));
  const name = 'DemoRecorderStudio';
  const bundle = path.join(stage, name);
  const archive = '原型行为分析-Windows-x64.zip';
  try {
    await fs.mkdir(bundle);
    await extract(runtime, { dir: bundle });
    await fs.rename(path.join(bundle, 'electron.exe'), path.join(bundle, name + '.exe'));
    try {
      await fs.rename(path.join(bundle, 'electron_wer.dll'), path.join(bundle, name + '_wer.dll'));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }

    const resources = path.join(bundle, 'resources');
    await fs.rm(path.join(resources, 'default_app.asar'), { force: true });
    const app = path.join(resources, 'app');
    await fs.mkdir(app, { recursive: true });
    for (const item of ['package.json', 'src', 'ui', 'shared', 'mobile-web', 'licenses', 'THIRD_PARTY_NOTICES.md']) {
      await fs.cp(path.join(root, item), path.join(app, item), { recursive: true });
    }
    for (const [location, spec] of Object.entries(lock.packages)) {
      if (!location.startsWith('node_modules/') || spec.dev) continue;
      await fs.cp(path.join(root, location), path.join(app, location), {
        recursive: true,
        filter: file => path.basename(file) !== 'node_modules',
      });
    }
    const zip = path.join(stage, archive);
    const tar = process.platform === 'win32' ? 'tar.exe' : 'bsdtar';
    execFileSync(tar, ['-acf', zip, name], {
      cwd: stage, env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: 'inherit',
    });
    await fs.rename(zip, path.join(dist, archive));
    console.log(path.join(dist, archive));
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

packageWindows().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
