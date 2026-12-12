'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const electron = require('electron');
const {app,BrowserWindow} = electron;

const profile = app.commandLine.getSwitchValue('user-data-dir');
// Some tests place the archive directly in the temp directory, others in its profile child.
if (path.basename(profile) === 'profile') {
  assert.match(path.basename(path.dirname(profile)),/^studio-(desktop-capture|capture-reasons|longshot-canvas)-/);
} else {
  assert.match(path.basename(profile),/^studio-(layout|locator|diagnostics-ui)-/);
}
app.setPath('appData',profile);
app.setPath('userData',profile);
app.whenReady().then(() => { if (process.platform === 'darwin') app.setActivationPolicy('prohibited'); });

// Keep Chromium layout and animation frames running while the OS window stays hidden.
// Keep real BrowserWindow instances so fromId() and getAllWindows() keep working.
const HiddenWindow = new Proxy(BrowserWindow, {
  construct(Target, [options]) {
    const win = new Target({...options,show:false,focusable:false,
      webPreferences:{...options.webPreferences,backgroundThrottling:false}});
    win.show = win.showInactive = () => {};
    return win;
  },
});
const testElectron = Object.create(electron);
Object.defineProperty(testElectron,'BrowserWindow',{value:HiddenWindow});
const load = Module._load;
Module._load = function(request,...args) {
  return request === 'electron' ? testElectron : load.call(this,request,...args);
};
require('../../src/main.cjs');
