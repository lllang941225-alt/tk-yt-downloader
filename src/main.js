'use strict';
// 浪驰下载器 v5 — Electron 版，界面与「muse 浪潮专用多开」同风格。
// 功能对齐 PowerShell 版 v4.1.2：双模式（链接下载/主页批量）、提取预览、
// 浏览量+时间筛选、勾选下载、逐条进度、保存文件夹、清晰度/格式/分片并发、
// 代理、Cookies 浏览器（默认 chrome）、更新内核、在线更新。
// 引擎 yt-dlp/ffmpeg/deno 首次运行自动下载到 userData/bin；
// 老版 config.txt/archive.txt/bin 若在程序目录旁存在则兼容读取。
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, clipboard, nativeImage, net: electronNet } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const updateLib = require('./lib/update');
const { parseZip } = require('./lib/zipstore');

let win = null;
let settings = null;
let downloadProc = null;
let lastDestination = null;
let stopped = false;
let pendingUpdate = null;
let updateBusy = false;

const exeDir = app.isPackaged ? path.dirname(process.execPath) : __dirname;
const userData = () => app.getPath('userData');
const binDir = () => path.join(userData(), 'bin');
const archiveFile = () => {
  const legacy = path.join(exeDir, 'archive.txt');
  if (fs.existsSync(legacy)) return legacy;
  return path.join(userData(), 'archive.txt');
};

function defaultSettings() {
  return {
    outputDir: 'E:\\VideoDownloaded',
    maxHeight: '1080',
    format: 'mp4',
    fragments: 4,
    proxy: '',
    cookiesBrowser: 'chrome', // 默认固定 chrome
    autoUpdate: true,
    theme: 'macos',
    mode: 'link',
    limit: 50,
    links: '',
  };
}

function importLegacyConfig() {
  for (const dir of [exeDir, path.join(exeDir, 'tk-yt-downloader')]) {
    const f = path.join(dir, 'config.txt');
    if (!fs.existsSync(f)) continue;
    const cfg = {};
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([^#=]+)=(.*)$/);
      if (m) cfg[m[1].trim()] = m[2].trim();
    }
    const s = defaultSettings();
    if (cfg.output_dir) s.outputDir = cfg.output_dir;
    if (cfg.max_height) s.maxHeight = cfg.max_height;
    if (cfg.proxy != null) s.proxy = cfg.proxy;
    // 老版 cookies 留空时新版默认 chrome；老版明确填了就用老版的
    if (cfg.cookies_browser) s.cookiesBrowser = cfg.cookies_browser;
    if (cfg.auto_update != null) s.autoUpdate = cfg.auto_update !== '0';
    const linksFile = path.join(dir, 'links.txt');
    if (fs.existsSync(linksFile)) {
      const t = fs.readFileSync(linksFile, 'utf8').trim();
      if (t) s.links = t;
    }
    return s;
  }
  return null;
}

function loadSettings() {
  const f = path.join(userData(), 'settings.json');
  try {
    settings = { ...defaultSettings(), ...JSON.parse(fs.readFileSync(f, 'utf8')) };
  } catch {
    settings = importLegacyConfig() || defaultSettings();
    saveSettings();
  }
  return settings;
}
function saveSettings() {
  try {
    fs.mkdirSync(userData(), { recursive: true });
    fs.writeFileSync(path.join(userData(), 'settings.json'),
      JSON.stringify(settings, null, 2), 'utf8');
  } catch { /* best effort */ }
}

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}
function status(text) { send('status', text); }
function log(text) { send('log', text); }

// ---------- engine (yt-dlp / ffmpeg / deno) ----------
function enginePaths() {
  const legacyBin = path.join(exeDir, 'bin');
  const pick = (name) => {
    const mine = path.join(binDir(), name);
    if (fs.existsSync(mine)) return mine;
    const legacy = path.join(legacyBin, name);
    if (fs.existsSync(legacy)) return legacy;
    return mine;
  };
  return {
    ytDlp: pick('yt-dlp.exe'),
    ffmpeg: pick('ffmpeg.exe'),
    deno: pick('deno.exe'),
    bin: binDir(),
  };
}

async function fetchBuffer(url, timeoutMs) {
  const res = await electronNet.fetch(url, {
    headers: { 'User-Agent': 'langchi-downloader' },
    signal: AbortSignal.timeout(timeoutMs || 120000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function expandZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-Command',
      `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
      { windowsHide: true });
    let err = '';
    ps.stderr.on('data', (d) => { err += d; });
    ps.on('error', reject);
    ps.on('close', (code) => code === 0 ? resolve() : reject(new Error(err || '解压失败')));
  });
}

function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { const r = findFile(full, name); if (r) return r; }
    else if (e.name.toLowerCase() === name) return full;
  }
  return null;
}

async function ensureEngine() {
  const p = enginePaths();
  fs.mkdirSync(binDir(), { recursive: true });
  if (!fs.existsSync(p.ytDlp)) {
    status('首次运行：正在下载 yt-dlp 内核...');
    fs.writeFileSync(path.join(binDir(), 'yt-dlp.exe'),
      await fetchBuffer('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', 300000));
  }
  if (!fs.existsSync(p.ffmpeg)) {
    status('首次运行：正在下载 ffmpeg（约 80MB）...');
    const zip = path.join(binDir(), 'ffmpeg.zip');
    fs.writeFileSync(zip, await fetchBuffer(
      'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip', 600000));
    await expandZip(zip, binDir());
    const found = findFile(binDir(), 'ffmpeg.exe');
    if (found && found !== path.join(binDir(), 'ffmpeg.exe')) {
      fs.copyFileSync(found, path.join(binDir(), 'ffmpeg.exe'));
    }
    fs.rmSync(zip, { force: true });
  }
  if (!fs.existsSync(p.deno)) {
    status('首次运行：正在下载 deno（YouTube 解析用）...');
    const zip = path.join(binDir(), 'deno.zip');
    fs.writeFileSync(zip, await fetchBuffer(
      'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip', 600000));
    await expandZip(zip, binDir());
    fs.rmSync(zip, { force: true });
  }
  status('就绪');
  return enginePaths();
}

function commonArgs(withCookies = true) {
  const p = enginePaths();
  const args = [];
  if (fs.existsSync(p.deno)) args.push('--js-runtimes', `deno:${p.deno}`);
  if (settings.proxy && settings.proxy.trim()) args.push('--proxy', settings.proxy.trim());
  if (withCookies && settings.cookiesBrowser) {
    args.push('--cookies-from-browser', settings.cookiesBrowser);
  }
  return args;
}

// ---------- extract ----------
function platformName(extractor, url) {
  const e = String(extractor || '').toLowerCase();
  if (e.includes('tiktok')) return 'TikTok';
  if (e.includes('youtube')) return 'YouTube';
  if (e.includes('instagram')) return 'Instagram';
  if (e.includes('twitter')) return 'X';
  if (e.includes('bilibili')) return 'Bilibili';
  if (e.includes('douyin')) return '抖音';
  if (e.includes('facebook')) return 'Facebook';
  if (/tiktok\.com/.test(url)) return 'TikTok';
  if (/youtube\.com|youtu\.be/.test(url)) return 'YouTube';
  if (/instagram\.com/.test(url)) return 'Instagram';
  if (/douyin\.com/.test(url)) return '抖音';
  return extractor || '其他';
}

function toRows(obj, sourceUrl) {
  if (!obj) return [];
  const items = Array.isArray(obj.entries) ? obj.entries.filter(Boolean) : [obj];
  return items.map((it) => {
    const url = it.webpage_url || it.url || sourceUrl;
    let thumb = it.thumbnail || '';
    if (!thumb && Array.isArray(it.thumbnails) && it.thumbnails.length) {
      thumb = it.thumbnails[it.thumbnails.length - 1].url || '';
    }
    let uploadDate = '';
    const d8 = (v) => (/^\d{8}$/.test(String(v || ''))
      ? `${String(v).slice(0, 4)}-${String(v).slice(4, 6)}-${String(v).slice(6, 8)}` : '');
    uploadDate = d8(it.upload_date) || d8(it.release_date);
    if (!uploadDate && it.timestamp) {
      uploadDate = new Date(it.timestamp * 1000).toISOString().slice(0, 10);
    }
    return {
      title: it.title || '(无标题)',
      author: it.uploader || it.channel || it.uploader_id || '-',
      duration: typeof it.duration === 'number' ? it.duration : null,
      platform: platformName(it.extractor, url),
      url, thumb,
      id: String(it.id || ''),
      views: typeof it.view_count === 'number' ? it.view_count : null,
      width: it.width || null,
      height: it.height || null,
      size: it.filesize || it.filesize_approx || null,
      uploadDate,
    };
  });
}

function friendlyError(errText) {
  const e = String(errText || '');
  if (/Unsupported URL/.test(e)) return '这个链接不支持，换个视频链接试试';
  if (/Private video|private account|This video is private/.test(e)) return '这是私密视频/账号，需要登录 Cookies 才能下（设置里选浏览器）';
  if (/Sign in to confirm|age-restricted|age restricted|login required|Login required/.test(e)) return '平台要求登录验证，设置里选 Cookies 浏览器再试';
  if (/HTTP Error 403/.test(e)) return '平台拒绝了（403），更新内核或换 Cookies 再试';
  if (/HTTP Error 404|Video unavailable|not available/.test(e)) return '视频不存在或已被删除';
  if (/HTTP Error 429|rate.?limit|Too Many Requests/.test(e)) return '请求太频繁被限流了，等几分钟再试';
  if (/Unable to extract|Failed to extract/.test(e)) return '解析失败，点「更新内核」升级 yt-dlp 后再试';
  if (/timed out|Timeout|Connection|network|getaddrinfo/.test(e)) return '网络连不上，确认代理/TUN 开着';
  const first = e.split(/\r?\n/).find((l) => l.includes('ERROR'));
  return first ? first.trim() : '解析失败，检查链接和网络后重试';
}

function runYtDlp(args) {
  return new Promise((resolve) => {
    const p = enginePaths();
    const proc = spawn(p.ytDlp, args, { windowsHide: true });
    let out = ''; let err = '';
    proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', (e) => resolve({ code: -1, out, err: String(e.message) }));
    proc.on('close', (code) => resolve({ code, out, err }));
  });
}

const extractCache = new Map(); // key -> {rows, errors, at}
let enrichSeq = 0;

async function extractOne(url, args) {
  const { out, err } = await runYtDlp(args);
  try { return { parsed: JSON.parse(out), err }; }
  catch { return { parsed: null, err }; }
}

// Cookies 解密（chrome）会拖慢解析：先无 cookies，失败再带 cookies 重试。
async function extractWithFallback(url, baseArgs) {
  let r = await extractOne(url, [...baseArgs, ...commonArgs(false), url]);
  if (!r.parsed && settings.cookiesBrowser) {
    r = await extractOne(url, [...baseArgs, ...commonArgs(true), url]);
  }
  return r;
}

async function extract(urls, limit, mode) {
  await ensureEngine();
  const key = `${mode}|${limit}|${urls.join('\n')}`;
  const hit = extractCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) {
    return { rows: hit.rows, errors: hit.errors, cached: true };
  }
  const rows = []; const errors = [];
  const t0 = Date.now();
  for (let i = 0; i < urls.length; i++) {
    send('extract:progress', { done: i, total: urls.length, elapsed: Math.round((Date.now() - t0) / 1000) });
    const url = urls[i];
    // 单条：--no-playlist 轻量解析；主页：--flat-playlist 先出列表不等全量
    const base = mode === 'home'
      ? ['-J', '--flat-playlist', '--no-warnings', '--ignore-errors', '--playlist-end', String(limit)]
      : ['-J', '--no-playlist', '--no-warnings', '--ignore-errors'];
    const { parsed, err } = await extractWithFallback(url, base);
    if (parsed) rows.push(...toRows(parsed, url));
    else errors.push(friendlyError(err));
  }
  send('extract:progress', { done: urls.length, total: urls.length, elapsed: Math.round((Date.now() - t0) / 1000) });
  extractCache.set(key, { rows, errors, at: Date.now() });
  // 主页 flat 列表缺浏览量/发布时间：后台逐条补，补一条推一条，不挡界面
  if (mode === 'home') enrichRows(rows);
  return { rows, errors };
}

async function enrichRows(rows) {
  const seq = ++enrichSeq;
  const missing = rows.filter((r) => r.views == null || !r.uploadDate);
  for (const row of missing) {
    if (seq !== enrichSeq) return; // 新一轮提取已开始，旧补数作废
    const { parsed } = await extractWithFallback(row.url,
      ['-J', '--no-playlist', '--no-warnings', '--ignore-errors']);
    if (!parsed || seq !== enrichSeq) continue;
    const full = toRows(parsed, row.url)[0];
    if (!full) continue;
    Object.assign(row, {
      views: full.views ?? row.views,
      uploadDate: full.uploadDate || row.uploadDate,
      duration: full.duration ?? row.duration,
      author: full.author !== '-' ? full.author : row.author,
      thumb: row.thumb || full.thumb,
    });
    send('extract:enrich', row);
  }
}

// ---------- download ----------
function download(links, mode, limit) {
  return new Promise(async (resolve) => {
    if (downloadProc) return resolve({ ok: false, error: '正在下载中' });
    if (!links.length) return resolve({ ok: false, error: '没有要下载的链接' });
    let p;
    try { p = await ensureEngine(); } catch (e) {
      return resolve({ ok: false, error: `引擎下载失败：${e.message}。请确认 v2rayN 开着（TUN 模式）能连 GitHub。` });
    }
    fs.mkdirSync(settings.outputDir, { recursive: true });
    const batchFile = path.join(userData(), 'links_gui.txt');
    fs.writeFileSync(batchFile, links.join('\n'), 'utf8');
    const height = settings.maxHeight || '1080';
    const args = [
      '--ffmpeg-location', p.bin,
      '-f', `bv*[height<=${height}][ext=mp4]+ba[ext=m4a]/b[height<=${height}][ext=mp4]/bv*[height<=${height}]+ba/b`,
      '--merge-output-format', settings.format || 'mp4',
      '-o', path.join(settings.outputDir, '%(uploader)s - %(title).80B [%(id)s].%(ext)s'),
      '--embed-thumbnail',
      '--concurrent-fragments', String(settings.fragments || 4),
      '--retries', '10', '--fragment-retries', '10', '--ignore-errors',
      '--download-archive', archiveFile(),
      '--no-mtime', '--progress', '--newline',
      ...commonArgs(),
    ];
    if (mode === 'home') args.push('--playlist-end', String(limit || 50));
    args.push('-a', batchFile);
    log(`==== 开始下载 ${links.length} 条 ====`);
    status('下载中...');
    stopped = false;
    downloadProc = spawn(p.ytDlp, args, { windowsHide: true });
    let buf = '';
    const onData = (d) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) if (line.trim()) handleDlLine(line);
    };
    downloadProc.stdout.setEncoding('utf8');
    downloadProc.stderr.setEncoding('utf8');
    downloadProc.stdout.on('data', onData);
    downloadProc.stderr.on('data', onData);
    downloadProc.on('error', (e) => {
      downloadProc = null;
      send('download:done', { stopped: false, error: e.message });
      resolve({ ok: false, error: e.message });
    });
    downloadProc.on('close', () => {
      downloadProc = null;
      let fileInfo = null;
      if (lastDestination) {
        // 合并后扩展名可能变，按同名不同扩展找实际文件
        const dir = path.dirname(lastDestination);
        const base = path.basename(lastDestination).replace(/\.[^.]+$/, '');
        try {
          const hit = fs.readdirSync(dir).find((f) =>
            f.replace(/\.[^.]+$/, '') === base && !f.endsWith('.part'));
          if (hit) {
            const full = path.join(dir, hit);
            fileInfo = { path: full, size: fs.statSync(full).size,
                         ext: path.extname(hit).slice(1).toUpperCase() };
          }
        } catch { /* ignore */ }
      }
      lastDestination = null;
      if (stopped) { status('已停止'); log('==== 已停止 ===='); }
      else { status(`完成。文件在 ${settings.outputDir}`); log('==== 完成 ===='); }
      send('download:done', { stopped, fileInfo });
      resolve({ ok: true });
    });
  });
}

function handleDlLine(line) {
  let m = line.match(/\[download\]\s+Destination:\s+(.+)$/);
  if (m) { lastDestination = m[1].trim(); send('download:destination', lastDestination); log(line); return; }
  m = line.match(/\[download\]\s+([\d.]+)%\s+of\s+~?\s*(\S+)\s+at\s+(\S+)\s+ETA\s+(\S+)/);
  if (m) {
    status(`下载中 ${m[1]}% · ${m[3]} · 剩余 ${m[4]}`);
    send('download:progress', { pct: m[1], speed: m[3], eta: m[4] });
    return;
  }
  if (/has already been downloaded/.test(line)) { send('download:skipped'); log(line); return; }
  if (/ERROR/.test(line)) { send('download:error-line', line); log(line); return; }
  log(line);
}

function stopDownload() {
  if (!downloadProc) return;
  stopped = true;
  spawn('taskkill.exe', ['/PID', String(downloadProc.pid), '/T', '/F'], { windowsHide: true });
}

async function updateEngine() {
  await ensureEngine();
  log('==== 更新内核 ====');
  const { out, err } = await runYtDlp(['-U']);
  (out + err).split(/\r?\n/).filter((l) => l.trim()).forEach(log);
  status('就绪');
  return { ok: true };
}

// ---------- online update ----------
async function checkForUpdate(manual) {
  try {
    const buf = await fetchBuffer(
      `https://api.github.com/repos/${updateLib.UPDATE_REPO}/releases/latest`, 20000);
    const parsed = updateLib.parseRelease(JSON.parse(buf.toString('utf8')), app.getVersion());
    if (!parsed.ok) return parsed;
    pendingUpdate = parsed.hasUpdate ? parsed : null;
    if (pendingUpdate) send('update:available', { version: pendingUpdate.version, notes: pendingUpdate.notes });
    return { ok: true, hasUpdate: parsed.hasUpdate, version: parsed.version, current: app.getVersion() };
  } catch (err) {
    return { ok: false, error: `检查更新失败（${err.message}）。国内直连 GitHub 可能不通，开代理后重试。`, manual: !!manual };
  }
}

async function applyPendingUpdate() {
  if (!pendingUpdate) return { ok: false, error: '没有待更新的版本，先检查更新' };
  if (updateBusy) return { ok: false, error: '更新正在进行中' };
  if (downloadProc) return { ok: false, error: '正在下载视频，等下载完成或先停止，再更新软件。' };
  updateBusy = true;
  try {
    send('update:progress', { phase: '下载更新包…', percent: 10 });
    const [zipBuf, shaBuf] = await Promise.all([
      fetchBuffer(pendingUpdate.zipUrl, 180000),
      fetchBuffer(pendingUpdate.shaUrl, 30000),
    ]);
    send('update:progress', { phase: '校验更新包…', percent: 60 });
    if (!updateLib.verifySha256(zipBuf, shaBuf.toString('utf8'))) {
      return { ok: false, error: '更新包 SHA-256 校验失败，已拒绝应用' };
    }
    let entries;
    try { entries = parseZip(zipBuf); } catch (err) {
      return { ok: false, error: `更新包解压失败：${err.message}` };
    }
    const valid = updateLib.validateUpdateEntries(entries, pendingUpdate.version);
    if (!valid.ok) return valid;
    send('update:progress', { phase: '替换程序文件…', percent: 85 });
    const appDir = app.isPackaged ? path.join(process.resourcesPath, 'app') : __dirname;
    const applied = updateLib.applyUpdate(entries, appDir, appDir + '-backup');
    if (!applied.ok) return applied;
    send('update:progress', { phase: '更新完成，正在重启…', percent: 100 });
    setTimeout(() => { app.relaunch(); app.exit(0); }, 600);
    return { ok: true, version: pendingUpdate.version };
  } catch (err) {
    return { ok: false, error: `下载更新失败（${err.message}）` };
  } finally { updateBusy = false; }
}

// ---------- window / IPC ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 800, minWidth: 900, minHeight: 620,
    frame: false, backgroundColor: '#ececf0', show: false,
    title: '浪驰下载器',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    const p = enginePaths();
    if (!fs.existsSync(p.ytDlp)) {
      status('首次运行将自动下载引擎（约 150MB），点「提取」或「直接下载」时进行');
    }
    if (settings.autoUpdate) setTimeout(() => checkForUpdate(false), 3000);
  });
  win.on('maximize', () => send('window:maximized', true));
  win.on('unmaximize', () => send('window:maximized', false));
}

let tray = null;
app.whenReady().then(() => {
  loadSettings();
  createWindow();
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png'))
      .resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip('浪驰下载器');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开浪驰下载器', click: () => { if (win) { win.show(); win.focus(); } } },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]));
    tray.on('click', () => { if (win) { win.show(); win.focus(); } });
  } catch { /* tray optional */ }
});
app.on('window-all-closed', () => app.quit());

ipcMain.handle('state:get', () => ({ settings, version: app.getVersion() }));
ipcMain.handle('settings:save', (_e, patch) => {
  settings = { ...settings, ...patch };
  saveSettings();
  return settings;
});
ipcMain.handle('folder:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择保存文件夹', properties: ['openDirectory', 'createDirectory'],
    defaultPath: settings.outputDir,
  });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('folder:open', () => {
  fs.mkdirSync(settings.outputDir, { recursive: true });
  shell.openPath(settings.outputDir);
});
ipcMain.handle('extract', async (_e, { urls, limit, mode }) => {
  try { return { ok: true, ...(await extract(urls, limit || 50, mode || 'link')) }; }
  catch (e) { return { ok: false, error: `引擎下载失败：${e.message}。请确认 v2rayN 开着（TUN 模式）能连 GitHub。` }; }
});
ipcMain.handle('download:start', (_e, { links, mode, limit }) => download(links, mode, limit));
ipcMain.handle('download:stop', () => stopDownload());
ipcMain.handle('clipboard:read', () => clipboard.readText());
ipcMain.handle('engine:update', async () => {
  try { return await updateEngine(); }
  catch (e) { return { ok: false, error: `引擎下载失败：${e.message}` }; }
});
ipcMain.handle('update:check', (_e, manual) => checkForUpdate(manual));
ipcMain.handle('update:apply', () => applyPendingUpdate());
ipcMain.on('window:minimize', () => win && win.minimize());
ipcMain.on('window:maximize', () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize(); else win.maximize();
});
ipcMain.on('window:close', () => win && win.close());
