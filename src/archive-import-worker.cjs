'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { createArchive } = require('./archive.cjs');

const workspaces = workerData.workspacePath ? require('./workspaces.cjs').createWorkspaces(workerData.workspacePath) : null;

createArchive(workerData.root,workspaces).importSource(workerData.source).then(
  result => parentPort.postMessage(result),
  error => { throw error; },
);
