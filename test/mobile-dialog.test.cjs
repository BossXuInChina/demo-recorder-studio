'use strict';
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {promisify} = require('node:util');
const execFile = promisify(require('node:child_process').execFile);

test('macOS translucent window keeps the mobile dialog above an imported preview and preserves unchanged DOM', {
  skip:process.platform !== 'darwin', timeout:60000,
}, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'studio-dialog-test-'));
  try {
    await fs.writeFile(path.join(dir,'appearance.json'), JSON.stringify({theme:'glass',intensity:'clear'}));
    const env = {...process.env};
    delete env.ELECTRON_RUN_AS_NODE;
    await execFile(require('electron'), [path.join(__dirname,'fixtures/mobile-dialog.cjs'),'--user-data-dir='+dir],
      {env,timeout:50000});
  } finally {
    await fs.rm(dir,{recursive:true,force:true});
  }
});
