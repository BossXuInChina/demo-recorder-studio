'use strict';
const fs = require('node:fs/promises');
const {_electron} = require('playwright-core');

async function launchHidden(profile) {
  await fs.mkdir(profile,{recursive:true});
  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  return _electron.launch({
    env,
    executablePath:require('electron'),
    args:[require.resolve('./hidden-studio.cjs'),'--user-data-dir='+profile],
  });
}
module.exports = {launchHidden};
