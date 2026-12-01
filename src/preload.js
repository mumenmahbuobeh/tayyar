'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = ['dl:update', 'dl:progress', 'dl:removed', 'dl:complete', 'settings', 'ui:add-url', 'ui:clip-url', 'ytdlp:progress'];
const inv = (name) => (...args) => ipcRenderer.invoke(name, ...args);

const bridge = {
  version: '1.0.28',
  getVersion: inv('app:version'),
  list: inv('list'),
  platform: inv('platform'),
  settings: {
    get: inv('settings:get'),
    set: inv('settings:set'),
  },
  getSettings: inv('settings:get'),
  setSettings: inv('settings:set'),
  probe: inv('probe'),
  add: inv('add'),
  pause: inv('pause'),
  resume: inv('resume'),
  pauseAll: inv('pauseAll'),
  resumeAll: inv('resumeAll'),
  remove: inv('remove'),
  open: inv('open'),
  reveal: inv('reveal'),
  openDownloadWindow: inv('openDownloadWindow'),
  chooseDir: inv('chooseDir'),
  openExtensionFolder: inv('openExtensionFolder'),
  downloadExtensionZip: inv('extension:downloadZip'),
  openBrowserExtensionsPage: inv('extension:openBrowserPage'),
  openUrl: inv('openUrl'),
  checkUpdates: inv('app:checkUpdate'),
  installUpdate: inv('installUpdate'),
  fetchTrackers: inv('trackers:fetch'),
  socialDetect: inv('social:detect'),
  socialResolve: inv('social:resolve'),
  storiesResolve: inv('stories:resolve'),
  ytdlpCheck: inv('ytdlp:check'),
  ytdlpInstall: inv('ytdlp:install'),
  on(channel, cb) {
    if (!EVENTS.includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => cb(payload));
  },
};

// Expose both window.tayyar and window.api for maximum compatibility
contextBridge.exposeInMainWorld('tayyar', bridge);
contextBridge.exposeInMainWorld('api', bridge);

