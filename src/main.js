'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, clipboard, Menu, Tray, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { zipDirectory } = require('./zip');
const { DownloadManager, isDownloadableUrl } = require('./engine');
const social = require('./social');
const pkg = require('../package.json');

const BRIDGE_PORT = 6824;
const THEMES = {
  dark: { color: '#151f23', symbolColor: '#9FB2CC' },
  light: { color: '#EEF2F8', symbolColor: '#3A4B66' },
};

let win = null;
let mgr = null;
let tray = null;
let isQuitting = false;
let bgNotifiedOnce = false;
const dlWindows = new Map();

if (!app.requestSingleInstanceLock()) {
  console.log('Another instance is holding single instance lock! Quitting.');
  app.quit();
}
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
    try { win.webContents.reloadIgnoringCache(); } catch (_) { }
  }
});

const send = (ch, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send(ch, payload);
  for (const w of dlWindows.values()) {
    if (w && !w.isDestroyed()) w.webContents.send(ch, payload);
  }
};

function openDownloadWindow(id) {
  if (!id) return { ok: false };
  const existing = dlWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return { ok: true };
  }
  const dlWin = new BrowserWindow({
    width: 500,
    height: 440,
    minWidth: 440,
    minHeight: 380,
    resizable: true,
    minimizable: true,
    maximizable: false,
    show: true,
    title: 'Tayyar — Download Progress',
    backgroundColor: '#0d121a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  dlWin.setMenuBarVisibility(false);
  dlWin.loadFile(path.join(__dirname, '..', 'renderer', 'download-window.html'), { query: { id: String(id) } });
  dlWin.on('closed', () => dlWindows.delete(id));
  dlWindows.set(id, dlWin);
  return { ok: true };
}

function createTray() {
  if (tray) return;
  try {
    const iconPath = path.join(__dirname, '..', 'assets', 'icons', '32x32.png');
    const fallbackIcon = path.join(__dirname, '..', 'assets', 'icon.png');
    const img = nativeImage.createFromPath(fs.existsSync(iconPath) ? iconPath : fallbackIcon);
    tray = new Tray(img);
    tray.setToolTip('تيّار — مدير التحميلات');
    const showMain = () => {
      if (!win || win.isDestroyed()) {
        createWindow();
      } else {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    };
    const contextMenu = Menu.buildFromTemplate([
      { label: 'فتح تيّار / Open Tayyar', click: showMain },
      { label: 'إيقاف الكل مؤقتاً / Pause All', click: () => mgr && mgr.pauseAll() },
      { label: 'استئناف الكل / Resume All', click: () => mgr && mgr.resumeAll() },
      { type: 'separator' },
      { label: 'خروج نهائي / Quit Tayyar', click: () => { isQuitting = true; app.quit(); } },
    ]);
    tray.setContextMenu(contextMenu);
    tray.on('click', showMain);
    tray.on('double-click', showMain);
  } catch (e) {
    console.error('Tray init warning:', e.message);
  }
}

function applyTheme() {
  if (!win || process.platform === 'darwin') return;
  const t = THEMES[mgr.settings.theme] || THEMES.dark;
  try { win.setBackgroundColor(t.color); } catch (_) { }
}

function createWindow() {
  console.log('createWindow called');
  const t = THEMES[mgr.settings.theme] || THEMES.dark;
  win = new BrowserWindow({
    width: 1320, height: 820, minWidth: 800, minHeight: 520,
    show: true, title: 'تيّار', backgroundColor: t.color,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.webContents.on('did-finish-load', () => {
    console.log('HTML loaded successfully');
    win.show();
    win.focus();
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') {
      if (input.key === 'F5' || ((input.control || input.meta) && input.key.toLowerCase() === 'r')) {
        win.webContents.reloadIgnoringCache();
      }
    }
  });
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error('did-fail-load error:', code, desc);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
      const hasActive = mgr && mgr.list().some((d) => d.status === 'downloading' || d.status === 'queued');
      if (hasActive && !bgNotifiedOnce && Notification.isSupported()) {
        bgNotifiedOnce = true;
        new Notification({
          title: 'تيّار يعمل في الخلفية',
          body: 'تستمر التحميلات في الخلفية. يمكنك إعادة فتح النافذة من أيقونة شريط المهام.',
        }).show();
      }
    }
  });
  win.on('closed', () => { win = null; });
  console.log('loadFile dispatched');
}

/**
 * Unpacks the extension folder to a real physical directory on disk (outside ASAR archive),
 * ensuring Chrome / Edge / Firefox can load it with 'Load unpacked' without any file system errors.
 */
function unpackExtensionFolder(type = 'chrome') {
  const folderName = type === 'firefox' ? 'extension-firefox' : 'extension';
  const targetDir = path.join(app.getPath('userData'), 'browser-extensions', folderName);
  const sourceDir = path.join(__dirname, '..', folderName);

  function copyDirRecursive(src, dest) {
    if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        copyDirRecursive(srcPath, destPath);
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  try {
    copyDirRecursive(sourceDir, targetDir);
    return targetDir;
  } catch (err) {
    console.warn('Failed to unpack extension to userData, falling back to sourceDir:', err);
    return sourceDir;
  }
}

/**
 * Creates a clean, distributable ZIP of the browser extension directly in the user's Downloads directory.
 */
async function downloadExtensionZip(type = 'chrome') {
  const folderName = type === 'firefox' ? 'extension-firefox' : 'extension';
  const targetDir = unpackExtensionFolder(type);
  const version = pkg.version || '1.0.28';
  const filename = type === 'firefox'
    ? `Tayyar-Firefox-Extension-v${version}.zip`
    : `Tayyar-Chrome-Extension-v${version}.zip`;
  const downloadsDir = app.getPath('downloads');
  const zipPath = path.join(downloadsDir, filename);

  try {
    const res = zipDirectory(targetDir, zipPath);
    try { shell.showItemInFolder(zipPath); } catch (_) {}
    if (Notification.isSupported()) {
      new Notification({
        title: 'Tayyar Extension Ready',
        body: `Saved ${filename} to Downloads. Ready to load in browser!`
      }).show();
    }
    return { ok: true, path: zipPath, filename, size: res.size };
  } catch (err) {
    console.error('Failed to create extension zip:', err);
    return { ok: false, error: err.message };
  }
}

/** Local bridge so the browser extension can hand links to the app (like IDM's browser integration). */
function startBridge() {
  const srv = http.createServer((req, res) => {
    const origin = req.headers.origin || '';
    const fromExtension = !origin || /^(chrome|moz|safari-web)-extension:\/\/|^http:\/\/127\.0\.0\.1/i.test(origin);
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Tayyar');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    if (req.method === 'GET' && (req.url === '/ping' || req.url === '/status')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, app: 'Tayyar', version: pkg.version, bridge: true, stories: true }));
    }

    if (req.method === 'POST' && req.url === '/show-app') {
      if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }

    // Receive Story/Status media blob (WhatsApp Web, Instagram/Facebook/Snapchat Web Stories)
    if (req.method === 'POST' && req.url === '/add-blob' && fromExtension && req.headers['x-tayyar'] === '1') {
      const chunks = [];
      let totalLen = 0;
      req.on('data', (c) => {
        totalLen += c.length;
        if (totalLen > 60 * 1024 * 1024) { req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const dataUrl = String(payload.dataUrl || '');
          const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
          if (!m) { res.writeHead(400); return res.end(); }
          const mime = m[1].toLowerCase();
          const buf = Buffer.from(m[2], 'base64');
          const ext = mime.includes('mp4') || mime.includes('video') ? 'mp4'
            : mime.includes('png') ? 'png'
              : mime.includes('webp') ? 'webp' : 'jpg';
          const rawName = String(payload.filename || `Story_${Date.now()}.${ext}`)
            .replace(/[\\/:*?"<>|\r\n]/g, '_');
          const finalName = rawName.includes('.') ? rawName : `${rawName}.${ext}`;
          const storiesDir = path.join(mgr?.settings?.downloadDir || app.getPath('downloads'), 'Stories');
          fs.mkdirSync(storiesDir, { recursive: true });
          const destPath = path.join(storiesDir, finalName);
          fs.writeFileSync(destPath, buf);
          if (Notification.isSupported()) {
            new Notification({ title: 'Tayyar Story Saved', body: finalName }).show();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, path: destPath, filename: finalName }));
        } catch (_) {
          res.writeHead(400); res.end();
        }
      });
      return;
    }

    if (req.method !== 'POST' || req.url !== '/add' || !fromExtension || req.headers['x-tayyar'] !== '1') {
      res.writeHead(403); return res.end();
    }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        const url = String(payload.url || '');
        const referer = String(payload.referer || '');
        const filename = String(payload.filename || '');
        const isSocial = !!payload.isSocial;
        if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
        send('ui:add-url', { url, referer, filename, isSocial });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (_) { res.writeHead(400); res.end(); }
    });
  });
  srv.on('error', () => { /* port busy: extension integration disabled */ });
  srv.listen(BRIDGE_PORT, '127.0.0.1');
}

/** Suggest a download when a file link is copied (IDM-style clipboard monitoring for 200+ formats). */
function watchClipboard() {
  let last = '';
  setInterval(() => {
    if (!mgr || !mgr.settings || !mgr.settings.watchClipboard) return;
    const text = clipboard.readText().trim();
    if (text && text !== last && isDownloadableUrl(text)) {
      last = text;
      send('ui:clip-url', { url: text });
    }
  }, 1200);
}

function wireIpc() {
  const h = (name, fn) => ipcMain.handle(name, (_e, ...a) => fn(...a));
  h('app:version', () => pkg.version);
  h('list', () => mgr.list());
  h('platform', () => process.platform);
  h('settings:get', () => mgr.settings);
  h('settings:set', (patch) => { const s = mgr.setSettings(patch); applyTheme(); return s; });
  h('probe', async (url, referer) => {
    try { return await mgr.probe(url, referer); } catch (e) { return { error: e.message }; }
  });
  h('add', (opts, extra) => {
    try {
      let finalOpts = opts;
      if (typeof opts === 'string') {
        finalOpts = Object.assign({ url: opts }, extra || {});
      }
      return { ok: true, item: mgr.add(finalOpts) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  h('pause', (ids) => (Array.isArray(ids) ? ids : [ids]).forEach((id) => mgr.pause(id)));
  h('resume', (ids) => (Array.isArray(ids) ? ids : [ids]).forEach((id) => mgr.resume(id)));
  h('pauseAll', () => mgr.pauseAll());
  h('resumeAll', () => mgr.resumeAll());
  h('remove', (ids, del) => (Array.isArray(ids) ? ids : [ids]).forEach((id) => mgr.remove(id, !!del)));
  h('open', (id) => { const d = mgr.list().find((x) => x.id === id); if (d && d.status === 'completed') return shell.openPath(d.path); });
  h('reveal', (id) => { const d = mgr.list().find((x) => x.id === id); if (d && d.path) shell.showItemInFolder(d.status === 'completed' ? d.path : d.path + '.part'); });
  h('openDownloadWindow', (id) => openDownloadWindow(id));
  h('chooseDir', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  h('openExtensionFolder', async (type) => {
    const p = unpackExtensionFolder(type);
    await shell.openPath(p);
    return { ok: true, path: p };
  });
  h('extension:downloadZip', async (type) => {
    return await downloadExtensionZip(type);
  });
  h('extension:openBrowserPage', (browser) => {
    const b = String(browser || 'chrome').toLowerCase();
    const urls = {
      chrome: 'chrome://extensions',
      edge: 'edge://extensions',
      brave: 'brave://extensions',
      opera: 'opera://extensions',
      vivaldi: 'vivaldi://extensions',
      firefox: 'about:debugging#/runtime/this-firefox',
      safari: 'https://support.apple.com/guide/safari/safari-extensions-sfri32508/mac'
    };
    const targetUrl = urls[b] || 'chrome://extensions';
    shell.openExternal(targetUrl).catch(() => {});
    return { ok: true, url: targetUrl };
  });
  h('openUrl', (u) => {
    if (/^https?:\/\//i.test(u)) shell.openExternal(u);
  });
  h('installUpdate', (filePath) => {
    if (filePath) {
      shell.openPath(filePath);
      return { ok: true };
    }
    return { ok: false };
  });
  h('app:checkUpdate', async (channel = 'stable') => {
    const isBeta = channel === 'beta';
    const fetchJson = async (urlStr) => {
      if (typeof globalThis.fetch === 'function') {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 9000);
        try {
          const res = await globalThis.fetch(urlStr, {
            headers: {
              'User-Agent': `Tayyar-App/${app.getVersion()} (Windows NT 10.0; Win64; x64)`,
              'Accept': 'application/vnd.github.v3+json, application/json'
            },
            redirect: 'follow',
            signal: ctrl.signal
          });
          clearTimeout(tid);
          if (res.ok) {
            return await res.json();
          }
          throw new Error(`HTTP ${res.status}`);
        } catch (e) {
          clearTimeout(tid);
          throw e;
        }
      }
      return new Promise((resolve, reject) => {
        try {
          const u = new URL(urlStr);
          const req = https.request(u, {
            headers: {
              'User-Agent': `Tayyar-App/${app.getVersion()} (Windows NT 10.0; Win64; x64)`,
              'Accept': 'application/vnd.github.v3+json, application/json'
            },
            timeout: 9000
          }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
              const redirectUrl = new URL(res.headers.location, urlStr).href;
              fetchJson(redirectUrl).then(resolve).catch(reject);
              return;
            }
            let b = '';
            res.on('data', c => b += c);
            res.on('end', () => {
              if (res.statusCode >= 200 && res.statusCode < 300) {
                try { resolve(JSON.parse(b)); } catch (e) { reject(e); }
              } else {
                reject(new Error(`HTTP ${res.statusCode}: ${b.slice(0, 100)}`));
              }
            });
          });
          req.on('error', reject);
          req.on('timeout', () => { req.destroy(); reject(new Error('Update request timed out')); });
          req.end();
        } catch (err) {
          reject(err);
        }
      });
    };

    // 1. Primary: GitHub Releases API
    try {
      const endpoints = isBeta
        ? ['https://api.github.com/repos/mumenmahbuobeh/tayyar/releases']
        : ['https://api.github.com/repos/mumenmahbuobeh/tayyar/releases', 'https://api.github.com/repos/mumenmahbuobeh/tayyar/releases/latest'];
      for (const endpoint of endpoints) {
        try {
          const payload = await fetchJson(endpoint);
          let rel = null;
          if (Array.isArray(payload)) {
            rel = payload.find((r) => !r.draft && (isBeta || !r.prerelease)) || null;
          } else if (payload && !payload.draft && (isBeta || !payload.prerelease)) {
            rel = payload;
          }
          if (rel && rel.tag_name) {
            return { ok: true, release: rel };
          }
        } catch (_) {}
      }
    } catch (apiErr) {
      console.warn('GitHub Releases API check warning:', apiErr.message);
    }

    // 2. Fallback: jsDelivr CDN & Raw package.json (immune to 60 req/hr rate limits)
    const fallbackUrls = [
      'https://cdn.jsdelivr.net/gh/mumenmahbuobeh/tayyar@main/package.json',
      'https://raw.githubusercontent.com/mumenmahbuobeh/tayyar/main/package.json'
    ];
    for (const fbUrl of fallbackUrls) {
      try {
        const pkg = await fetchJson(fbUrl);
        if (pkg && pkg.version) {
          const ver = pkg.version;
          const tag = `v${ver}`;
          const fallbackRel = {
            tag_name: tag,
            name: ver,
            html_url: `https://github.com/mumenmahbuobeh/tayyar/releases/tag/${tag}`,
            published_at: new Date().toISOString(),
            assets: [
              {
                name: `Tayyar-Setup-${ver}.exe`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/Tayyar-Setup-${ver}.exe`
              },
              {
                name: `Tayyar-${ver}.exe`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/Tayyar-${ver}.exe`
              },
              {
                name: `Tayyar-Android-${tag}.apk`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/Tayyar-Android-${tag}.apk`
              },
              {
                name: `Tayyar-iOS-${tag}.ipa`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/Tayyar-iOS-${tag}.ipa`
              },
              {
                name: `Tayyar-${ver}.dmg`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/Tayyar-${ver}.dmg`
              },
              {
                name: `Tayyar-${ver}.AppImage`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/Tayyar-${ver}.AppImage`
              },
              {
                name: `tayyar_${ver}_amd64.deb`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/tayyar_${ver}_amd64.deb`
              },
              {
                name: `Tayyar-Chrome-Extension-v${ver}.zip`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/Tayyar-Chrome-Extension-v${ver}.zip`
              },
              {
                name: `Tayyar-Firefox-Extension-v${ver}.zip`,
                browser_download_url: `https://github.com/mumenmahbuobeh/tayyar/releases/download/${tag}/Tayyar-Firefox-Extension-v${ver}.zip`
              }
            ]
          };
          return { ok: true, release: fallbackRel };
        }
      } catch (rawErr) {
        console.warn('Fallback package.json check failed:', rawErr.message);
      }
    }

    return { ok: false, error: 'Could not fetch latest release' };
  });
  h('trackers:fetch', async () => {
    const urls = [
      'https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt',
      'https://cdn.jsdelivr.net/gh/XIU2/TrackersListCollection@master/best.txt',
      'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt',
      'https://raw.githubusercontent.com/XIU2/TrackersListCollection/master/best.txt'
    ];
    const fetchOne = (u) => new Promise((resolve) => {
      const client = u.startsWith('https:') ? https : http;
      client.get(u, { timeout: 6000 }, (res) => {
        if (res.statusCode !== 200) return resolve([]);
        let b = '';
        res.on('data', (c) => b += c);
        res.on('end', () => {
          const lines = b.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('http') || l.startsWith('udp') || l.startsWith('wss'));
          resolve(lines);
        });
      }).on('error', () => resolve([])).on('timeout', () => resolve([]));
    });

    const results = await Promise.all(urls.map(fetchOne));
    const set = new Set();
    results.flat().forEach((t) => set.add(t));
    return Array.from(set);
  });
  h('social:detect', (url) => social.detectPlatform(url));
  h('social:resolve', async (url) => {
    try {
      return await social.resolveSocialMedia(url);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  h('stories:resolve', async (input, platform, opts) => {
    try {
      return await social.resolveStories(input, platform, opts || {});
    } catch (e) {
      return { ok: false, stories: [], error: e.message };
    }
  });
  h('ytdlp:check', async () => social.isYtDlpAvailable());
  h('ytdlp:install', async () => {
    try {
      return await social.downloadYtDlp((prog) => send('ytdlp:progress', prog));
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('UNHANDLED REJECTION:', reason);
});

app.whenReady().then(() => {
  console.log('App ready triggered');
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  mgr = new DownloadManager({
    stateFile: path.join(app.getPath('userData'), 'state.json'),
    defaultDir: app.getPath('downloads'),
    autoCategorize: false,
  });
  mgr.on('update', (d) => send('dl:update', d));
  mgr.on('progress', (b) => send('dl:progress', b));
  mgr.on('removed', (id) => send('dl:removed', id));
  mgr.on('settings', (s) => send('settings', s));
  mgr.on('complete', (d) => {
    send('dl:complete', d);
    if (Notification.isSupported()) new Notification({ title: 'اكتمل التحميل', body: d.filename }).show();
  });
  wireIpc();
  createWindow();
  createTray();
  startBridge();
  watchClipboard();
  console.log('All initialized');
  app.on('activate', () => {
    if (!win || win.isDestroyed()) createWindow();
    else { win.show(); win.focus(); }
  });
}).catch((err) => {
  console.error('whenReady error:', err);
});

app.on('before-quit', () => { isQuitting = true; if (mgr) mgr.shutdown(); });
app.on('window-all-closed', () => { /* Keep running in background tray; user quits explicitly from tray menu */ });
