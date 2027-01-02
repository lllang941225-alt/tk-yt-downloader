'use strict';
// 浪驰下载器 v5 — Electron 版，界面与「muse 浪潮专用多开」同风格。
// 功能对齐 PowerShell 版 v4.1.2：双模式（链接下载/主页批量）、提取预览、
// 浏览量+时间筛选、勾选下载、逐条进度、保存文件夹、清晰度/格式/分片并发、
// 代理、Cookies 浏览器（默认不用）、更新内核、在线更新。
// 引擎 yt-dlp/ffmpeg/QuickJS 首次运行自动下载到 userData/bin（deno 旧装保留作备选）；
// 老版 config.txt/archive.txt/bin 若在程序目录旁存在则兼容读取。
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, clipboard, nativeImage, session, net: electronNet } = require('electron');
const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const path = require('path');
const updateLib = require('./lib/update');
const { parseZip } = require('./lib/zipstore');

let win = null;
let settings = null;
// 并发下载（v5.0.14）：每个下载任务一个 job，状态互不串台
const downloadJobs = new Map(); // url -> job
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
    fragments: 8,
    concurrentDownloads: 3, // 同时下载条数（v5.0.14，1-10）
    proxy: '',
    proxyMode: 'auto', // auto=自动检测（系统代理/v2rayN 端口）/ none / custom（v5.0.20）
    cookiesAuto: true, // Cookies 自动获取（v5.0.20，默认开）
    chromeFirst: true, // Google Chrome 优先
    cookiesAutoSet: true,
    aria2: true, // Aria2 加速下载（v5.0.20）
    speedLimit: '', // ''=无限制，1M/2M/5M/10M
    downloadCover: false,
    downloadSubs: false,
    subLangs: 'en,zh-Hans',
    autoStartUnfinished: true, // 启动自动开始未完成任务
    autoStartAdded: true, // 任务添加后立即开始
    afterAll: 'none', // none/shutdown/sleep/quit
    notifyDone: true,
    soundDone: false,
    closeToTray: false,
    cookiesBrowser: 'chrome', // 自动获取默认 chrome 现读（v5.0.20）；'file'=cookies.txt
    cookiesFile: '', // Netscape 格式 cookies.txt 路径（备选）
    cookiesDefaultNone: true, // v5.0.6 一次性迁移标记
    autoUpdate: true,
    retryEnabled: true, // 下载/解析失败自动重试
    retryIntervalSec: 60, // 重试间隔（秒），默认一分钟
    retryIntervalDefault60: true, // v5.0.4 一次性迁移标记
    retryMax: 3, // 最多重试次数，0=不限（慎用）
    theme: 'macos',
    mode: 'link',
    limit: 0, // 0=全部
    limitSet: false,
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
    // Cookies 默认不用；老版填 chrome 的也迁移成不用，其他浏览器保留
    if (cfg.cookies_browser && cfg.cookies_browser !== 'chrome') s.cookiesBrowser = cfg.cookies_browser;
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
    const saved = JSON.parse(fs.readFileSync(f, 'utf8'));
    settings = { ...defaultSettings(), ...saved };
    let migrated = false;
    // v5.0.4：旧默认 5 秒一次性迁移为 60 秒（之后用户手动改回 5 不再覆盖）
    if (!saved.retryIntervalDefault60) {
      if (saved.retryIntervalSec === 5) settings.retryIntervalSec = 60;
      settings.retryIntervalDefault60 = true;
      migrated = true;
    }
    // v5.0.6：Cookies 默认改「不用」，当前是 chrome 的一次性迁移并保存
    // （之后用户手动改回 chrome 不再覆盖；需要登录的视频改回 chrome 并关掉 Chrome 再下）
    if (!saved.cookiesDefaultNone) {
      if (saved.cookiesBrowser === 'chrome') settings.cookiesBrowser = '';
      settings.cookiesDefaultNone = true;
      migrated = true;
    }
    if (!saved.cookiesAutoSet) {
      // v5.0.20：Cookies 自动获取默认开、Chrome 优先；之前选「不用」的改 chrome 现读
      settings.cookiesAuto = true;
      settings.chromeFirst = true;
      if (!settings.cookiesBrowser) settings.cookiesBrowser = 'chrome';
      settings.cookiesAutoSet = true;
      migrated = true;
    }
    if (migrated) saveSettings();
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
// Windows 子进程（PowerShell 5.1/esentutl/reg）默认按系统代码页（中文机 GBK）
// 输出，Node 按 UTF-8 读会乱码（v5.0.29 真机日志）。统一收 Buffer 解码：
// 先严格 UTF-8，失败/含替换符再按 GBK 解。PowerShell 命令里另设 UTF-8 输出。
function decodeWin(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''));
  if (!b.length) return '';
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
  catch { try { return new TextDecoder('gbk').decode(b); } catch { return b.toString('utf8'); } }
}
const PS_UTF8 = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
  "$OutputEncoding=[Text.Encoding]::UTF8; ";

// ---------- engine (yt-dlp / ffmpeg / QuickJS) ----------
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
    qjs: pick('qjs.exe'),
    aria2c: pick('aria2c.exe'),
    potPlugin: path.join(binDir(), 'yt-dlp-plugins', 'bgutil-ytdlp-pot-provider.zip'),
    potServer: path.join(binDir(), 'pot-server'),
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

let ensureEnginePromise = null;
function ensureEngine() {
  // 单飞：多条并发下载/提取共用同一次引擎准备，不重复下载/解压、不互相覆盖状态栏
  if (!ensureEnginePromise) {
    ensureEnginePromise = ensureEngineInner().finally(() => { ensureEnginePromise = null; });
  }
  return ensureEnginePromise;
}
async function ensureEngineInner() {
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
  // JS 运行时用 QuickJS-NG（qjs.exe 约 3MB，yt-dlp EJS 官方支持）代替 deno（约 40MB）：
  // 实测能解 YouTube JS 验证，速度比 deno 慢一些但引擎体积小很多。
  // 老用户已装的 deno 保留作备选，不再新下载。
  if (!fs.existsSync(p.qjs) && !fs.existsSync(p.deno)) {
    status('首次运行：正在下载 QuickJS（YouTube 解析用，约 3MB）...');
    fs.writeFileSync(path.join(binDir(), 'qjs.exe'),
      await fetchBuffer('https://github.com/quickjs-ng/quickjs/releases/latest/download/qjs-windows-x86_64.exe', 300000));
  }
  // Aria2 加速（v5.0.20）：开关开着才下，约 5MB；下不到不影响内置下载。
  if (settings.aria2 && !fs.existsSync(p.aria2c)) {
    try {
      status('正在下载 Aria2 加速组件...');
      const zip = path.join(binDir(), 'aria2.zip');
      fs.writeFileSync(zip, await fetchBuffer(
        'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip', 300000));
      await expandZip(zip, binDir());
      const found = findFile(binDir(), 'aria2c.exe');
      if (found && found !== path.join(binDir(), 'aria2c.exe')) {
        fs.copyFileSync(found, path.join(binDir(), 'aria2c.exe'));
      }
      fs.rmSync(zip, { force: true });
    } catch (e) { log('Aria2 组件下载失败（回退内置下载）：' + e.message); }
  }
  // PO Token（过 YouTube 机器人验证，不依赖登录）：bgutil 插件 + 生成脚本。
  // 脚本用 Electron 自带 Node 跑（ELECTRON_RUN_AS_NODE），不另下 node.exe。
  try {
    if (!fs.existsSync(p.potPlugin)) {
      status('首次运行：正在下载 PO Token 插件...');
      fs.mkdirSync(path.dirname(p.potPlugin), { recursive: true });
      fs.writeFileSync(p.potPlugin, await fetchBuffer(
        'https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/download/2.0.2/bgutil-ytdlp-pot-provider.zip', 300000));
    }
    if (!fs.existsSync(path.join(p.potServer, 'build', 'generate_once.js'))) {
      status('首次运行：正在下载 PO Token 生成脚本（约 14MB）...');
      const zip = path.join(binDir(), 'pot-server.zip');
      fs.writeFileSync(zip, await fetchBuffer(
        'https://github.com/lllang941225-alt/tk-yt-downloader/releases/download/v5.0.11/pot-server.zip', 600000));
      await expandZip(zip, binDir());
      fs.rmSync(zip, { force: true });
    }
  } catch (e) { log('PO Token 组件下载失败（不影响普通下载）：' + e.message); }
  // 不在这里发「就绪」：调用方正在解析/下载时状态栏会被误导成空闲（v5.0.27）
  return enginePaths();
}

// Cookies 有效来源：自动获取开 + Chrome 优先时强制 chrome 现读（文件模式除外）。
function effectiveCookiesBrowser() {
  if (settings.cookiesBrowser === 'file') return 'file';
  if (settings.cookiesAuto && settings.chromeFirst) return 'chrome';
  if (settings.cookiesAuto && !settings.cookiesBrowser) return 'chrome';
  return settings.cookiesBrowser || '';
}
// Cookies 来源可用性：浏览器名，或 cookies.txt 文件存在（选了文件但文件没了等于没选）。
function hasCookies() {
  const b = effectiveCookiesBrowser();
  if (!b) return false;
  if (b === 'file') {
    return !!(settings.cookiesFile && fs.existsSync(settings.cookiesFile));
  }
  return true;
}

// ---------- 代理自动检测（v5.0.20）----------
let effectiveProxy = '';
let proxyCheckedAt = 0;
function probePort(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { try { sock.destroy(); } catch { /* ignore */ } resolve(ok); };
    sock.setTimeout(350);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}
async function detectProxy(force) {
  const mode = settings.proxyMode || 'auto';
  if (mode === 'none') { effectiveProxy = ''; return { mode, proxy: '', source: '不使用代理' }; }
  if (mode === 'custom') {
    effectiveProxy = (settings.proxy || '').trim();
    return { mode, proxy: effectiveProxy, source: '自定义代理' };
  }
  if (!force && Date.now() - proxyCheckedAt < 60000) {
    return { mode, proxy: effectiveProxy, source: effectiveProxy ? '自动检测' : '直连（TUN）' };
  }
  proxyCheckedAt = Date.now();
  // 1) 系统代理（Electron session 解析 PAC/系统设置）
  try {
    const r = await session.defaultSession.resolveProxy('https://www.youtube.com/');
    const m = String(r || '').match(/(PROXY|SOCKS5|SOCKS)\s+([^;\s]+)/i);
    if (m) {
      effectiveProxy = `${/^SOCKS/i.test(m[1]) ? 'socks5' : 'http'}://${m[2]}`;
      return { mode, proxy: effectiveProxy, source: '系统代理' };
    }
  } catch { /* ignore */ }
  // 2) 常见本地代理端口：v2rayN 10809(HTTP)/10808(SOCKS)、Clash 7890、1080
  for (const [port, scheme] of [[10809, 'http'], [10808, 'socks5'], [7890, 'http'], [1080, 'socks5']]) {
    if (await probePort(port)) {
      effectiveProxy = `${scheme}://127.0.0.1:${port}`;
      return { mode, proxy: effectiveProxy, source: `本地代理端口 ${port}` };
    }
  }
  effectiveProxy = ''; // 没探到就直连，开 TUN 时流量已被接管
  return { mode, proxy: '', source: '直连（TUN）' };
}
async function testYoutube() {
  const det = await detectProxy(true);
  const proxy = det.proxy;
  const t0 = Date.now();
  return new Promise((resolve) => {
    const args = ['-s', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null',
      '-w', '%{http_code}', '--max-time', '15'];
    if (proxy) args.push('-x', proxy);
    args.push('https://www.youtube.com/generate_204');
    const c = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', args, { windowsHide: true });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', (e) => resolve({ ok: false, proxy, source: det.source,
      ms: Date.now() - t0, error: e.message }));
    c.on('close', () => {
      const code = out.trim();
      const ok = code === '204' || code === '200';
      resolve({ ok, proxy, source: det.source, ms: Date.now() - t0,
        error: ok ? '' : (err.trim() || `HTTP ${code || '无响应'}`) });
    });
  });
}
const sourceCookiesFile = () => path.join(userData(), 'cookies-source.txt');
function hasSourceCookies() {
  try { return fs.statSync(sourceCookiesFile()).size > 0; } catch { return false; }
}
function commonArgs(withCookies = true, opts = {}) {
  const p = enginePaths();
  const args = [];
  if (fs.existsSync(p.qjs)) args.push('--js-runtimes', `quickjs:${p.qjs}`);
  if (fs.existsSync(p.deno)) args.push('--js-runtimes', `deno:${p.deno}`); // 旧装备选
  // PO Token：YouTube 机器人验证时自动生成（插件按需调用，普通视频不触发）
  if (fs.existsSync(p.potPlugin) &&
      fs.existsSync(path.join(p.potServer, 'build', 'generate_once.js'))) {
    args.push('--plugin-dirs', path.dirname(p.potPlugin));
    args.push('--js-runtimes', `node:${process.execPath}`);
    args.push('--extractor-args', `youtubepot-bgutilscript:server_home=${p.potServer}`);
  }
  if (effectiveProxy) args.push('--proxy', effectiveProxy);
  if (withCookies && opts.useSourceCookies && hasSourceCookies()) {
    // 旧版源网页捕获的 cookies（v5.0.29 起不再捕获，仅兼容已有文件）
    args.push('--cookies', sourceCookiesFile());
  } else if (withCookies && hasCookies()) {
    const cb = effectiveCookiesBrowser();
    if (cb === 'file') args.push('--cookies', settings.cookiesFile);
    else if (cb === 'chrome' || cb === 'edge') {
      // 只用自行现读解密的 cookies 文件，绝不走 yt-dlp --cookies-from-browser：
      // 新版 Chrome 库被锁+app-bound 加密，yt-dlp 复制必报 Could not copy
      // Chrome cookie database (#7271)。现读失败/文件不在就不用 Cookies 降级，
      // 日志已写清原因，不让 yt-dlp 再复制一遍刷屏报错。
      let ok = false;
      try { ok = fs.statSync(browserCookiesFile()).size > 0; } catch { /* 无现读文件 */ }
      if (ok) args.push('--cookies', browserCookiesFile());
    } else args.push('--cookies-from-browser', cb); // firefox 等无 app-bound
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

// 主页模式：YouTube 频道根链接自动补 /videos（v5.0.14）。
// 根链接 flat-playlist 只返回 Videos/Shorts/Live 标签页条目，
// 不补就会在列表里剩一整条频道链接、展开不出视频。
function normalizeHomeUrl(u) {
  try {
    const x = new URL(u);
    if (!/(^|\.)youtube\.com$/.test(x.hostname)) return u;
    const p = x.pathname.replace(/\/$/, '');
    if (/^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)$/.test(p)) {
      x.pathname = p + '/videos'; x.search = ''; x.hash = '';
      return x.toString();
    }
    return u;
  } catch { return u; }
}
// 条目是不是频道标签页/播放列表（不是单个视频）
function isTabEntry(it) {
  if (!it) return false;
  const u = String(it.webpage_url || it.url || '');
  return it._type === 'playlist' || /youtube:tab/i.test(String(it.ie_key || it.extractor_key || ''))
    || /\/(videos|shorts|streams|playlists|community|featured)\/?$/.test(u.split('?')[0]);
}

function toRows(obj, sourceUrl) {
  if (!obj) return [];
  let items = Array.isArray(obj.entries) ? obj.entries.filter(Boolean) : [obj];
  // 嵌套 entries（频道→标签→视频）递归摊平，只留视频条目
  const flat = [];
  for (const it of items) {
    if (Array.isArray(it.entries) && it.entries.length) flat.push(...it.entries.filter(Boolean));
    else flat.push(it);
  }
  items = flat;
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
      extractorKey: String(it.extractor_key || it.extractor || '').toLowerCase(),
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

// Cookies 策略（v5.0.6）：解析/下载都先无 Cookies，公开视频根本不用读浏览器；
// 只有错误像需要登录/年龄限制时才带 Cookies。Chrome 开着会锁 Cookie 库
// （新版还有 App-Bound 加密），yt-dlp 报 Could not copy Chrome cookie database，
// 这时自动降级无 Cookies，不判失败、不原样重试。
const isCookieDbError = (e) => /Could not copy.*cookie|cookie database|Failed to decrypt.*cookie|database is locked/i.test(String(e || ''));
const needsLoginError = (e) => /Sign in to confirm|age-restricted|age restricted|login required|Login required|Private video|private account|This video is private|members-only|Join this channel|requires authentication|Please log in/i.test(String(e || ''));
let cookieHintLogged = false;
function logCookieHint() {
  if (cookieHintLogged || settings.cookiesBrowser === 'file') return;
  cookieHintLogged = true;
  const b = settings.cookiesBrowser || 'chrome';
  const name = b.charAt(0).toUpperCase() + b.slice(1);
  log(`${name} 登录状态这次没读到，已自动不用 Cookies 下载；` +
    (cookieLoginHint || `确认 ${name} 里已登录 YouTube 账号后重试（不用关浏览器）`));
}

function friendlyError(errText) {
  const e = String(errText || '');
  if (/LANGCHI_TIMEOUT/.test(e)) return '解析超时（网络不通或被限流），确认代理/TUN 开着，等自动重试';
  if (/LANGCHI_STALL/.test(e)) return '下载卡死（长时间没进度），已自动重试';
  if (isCookieDbError(e)) return '读不到浏览器登录状态；' +
    (cookieLoginHint || '确认 Chrome 里已登录 YouTube 账号后重试（不用关浏览器）');
  if (/cookies/i.test(e)) return settings.cookiesBrowser === 'file'
    ? 'Cookies 文件读不了或已过期，重新导出 cookies.txt 再选进来'
    : '读取浏览器 Cookies 失败；' +
      (cookieLoginHint || '确认 Chrome 里已登录账号后重试，或设置里 Cookies 改「文件」导入 cookies.txt');
  if (/Unsupported URL/.test(e)) return '这个链接不支持，换个视频链接试试';
  if (/Private video|private account|This video is private/.test(e)) return '这是私密视频/账号，需要登录 Cookies 才能下（设置里选文件或浏览器）';
  if (/Sign in to confirm|age-restricted|age restricted|login required|Login required/.test(e)) return 'YouTube 机器人验证（出口 IP 被盯上）：已自动带 PO Token 重试，仍不行就 Cookies 选 chrome、右键「打开来源网页」在 Chrome 登录/刷新后回软件重试，或换节点 IP';
  if (/HTTP Error 403/.test(e)) return '平台拒绝了（403），更新内核或换 Cookies 再试';
  if (/HTTP Error 404|Video unavailable|not available/.test(e)) return '视频不存在或已被删除';
  if (/HTTP Error 429|rate.?limit|Too Many Requests/.test(e)) return '请求太频繁被限流了，等几分钟再试';
  if (/Unable to extract|Failed to extract/.test(e)) return '解析失败，点「更新内核」升级 yt-dlp 后再试';
  if (/timed out|Timeout|Connection|network|getaddrinfo/.test(e)) return '网络连不上，确认代理/TUN 开着';
  const first = e.split(/\r?\n/).find((l) => l.includes('ERROR'));
  return first ? first.trim() : '解析失败，检查链接和网络后重试';
}

const extractJobs = new Map(); // url -> {proc, cancelled}
function killTree(proc) {
  if (!proc || proc.killed) return;
  if (process.platform === 'win32') {
    spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
  } else { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
}
// 硬超时：到点杀进程树并按失败返回，绝不无限等（v5.0.5 修解析卡死 664 秒）。
function runYtDlp(args, jobKey, timeoutMs, streamOpts = {}) {
  return new Promise((resolve) => {
    const p = enginePaths();
    const t0 = Date.now();
    if (jobKey) log(`解析开始：${jobKey}（硬超时 ${Math.round((streamOpts.idleMs || timeoutMs || 0) / 1000)} 秒）`);
    let proc;
    try {
      proc = spawn(p.ytDlp, args, { windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    } catch (e) {
      if (jobKey) log(`解析结束：${jobKey} 启动失败 ${e.message}`);
      return resolve({ code: -1, out: '', err: String(e.message), timedOut: false });
    }
    if (jobKey) {
      const job = extractJobs.get(jobKey) || { cancelled: false };
      job.proc = proc;
      extractJobs.set(jobKey, job);
      if (job.cancelled) killTree(proc);
    }
    let out = ''; let err = ''; let settled = false; let timedOut = false;
    let timer = null;
    const armTimer = (ms) => {
      if (!ms) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        if (jobKey) log(`解析超时：${jobKey} 已用 ${Math.round((Date.now() - t0) / 1000)} 秒，杀进程走自动重试`);
        killTree(proc);
        // taskkill 后 close 应触发；兜底再等 3 秒直接结算，防进程杀不掉又卡住
        setTimeout(() => finish(-2), 3000);
      }, ms);
    };
    armTimer(streamOpts.idleMs || timeoutMs);
    function finish(code) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (jobKey) log(`解析结束：${jobKey} 用时 ${Math.round((Date.now() - t0) / 1000)} 秒${timedOut ? '（超时）' : ''}`);
      resolve({ code, out, err: timedOut ? `LANGCHI_TIMEOUT ${err}` : err, timedOut });
    }
    proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8');
    let lineBuf = '';
    proc.stdout.on('data', (d) => {
      out += d;
      if (streamOpts.idleMs) armTimer(streamOpts.idleMs); // 流式提取：有输出就不算卡死
      if (streamOpts.onLine) {
        lineBuf += d;
        let i;
        while ((i = lineBuf.indexOf('\n')) >= 0) {
          const line = lineBuf.slice(0, i).trim(); lineBuf = lineBuf.slice(i + 1);
          if (line) { try { streamOpts.onLine(line); } catch { /* ignore */ } }
        }
      }
    });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', (e) => { err += String(e.message); finish(-1); });
    proc.on('close', (code) => finish(code));
  });
}

const extractCache = new Map(); // key -> {rows, errors, at}
const urlCache = new Map(); // mode|limit|url -> {rows, at}
let enrichSeq = 0;

// 提取提速：YouTube 用 android_vr client 免 JS challenge（不用 deno 解签名），
// 元数据（标题/作者/时长/浏览量/封面/日期）完整；但该 client 只有低清格式，
// 所以提取行不带分辨率/大小（徽章按设置清晰度显示），下载仍走完整解析。
const FAST_ARGS = ['--extractor-args', 'youtube:player_client=android_vr', '--no-check-formats'];
// 防 yt-dlp 内部无限重试：socket 15 秒断、整体/提取器各重试 2 次封顶。
const NET_ARGS = ['--socket-timeout', '15', '--retries', '2', '--extractor-retries', '2'];
const EXTRACT_TIMEOUT_MS = 60000; // 单条解析总预算 60 秒，超时杀进程走自动重试

// 提取只抽需要的字段（借 CR delegate 思路自己实现）：--print 逐字段 JSON，
    // 输出几百字节，不再全量 -J（几百 KB 含全部格式）。主页批量仍走 flat-playlist。
const FIELD_PRINTS = ['id', 'title', 'uploader', 'channel', 'duration', 'view_count',
  'upload_date', 'timestamp', 'thumbnail', 'webpage_url', 'extractor_key',
  'width', 'height', 'filesize_approx'];
const fieldPrintArgs = () => FIELD_PRINTS.flatMap((f) => ['-O', `%(${f})j`]);
async function extractOne(url, args, timeoutMs, registerJob = true, streamOpts = {}) {
  const { out, err, timedOut } = await runYtDlp(args, registerJob ? url : null, timeoutMs, streamOpts);
  if (streamOpts.onLine) {
    // 流式主页提取：-j 每条一行 JSON，边出边显示；这里汇总成 entries 供收尾
    const entries = [];
    for (const line of out.split(/\r?\n/)) {
      const t = line.trim(); if (!t) continue;
      try { entries.push(JSON.parse(t)); } catch { /* ignore */ }
    }
    return { parsed: entries.length ? { entries } : null, err, timedOut };
  }
  const text = out.trim();
  try { return { parsed: JSON.parse(text), err, timedOut }; } catch { /* 字段模式 */ }
  try {
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    if (lines.length < 2) return { parsed: null, err, timedOut };
    const obj = {};
    FIELD_PRINTS.forEach((f, i) => {
      try { obj[f] = JSON.parse(lines[i]); } catch { obj[f] = null; }
      if (obj[f] === 'NA') obj[f] = null;
    });
    if (!obj.id && !obj.title) return { parsed: null, err, timedOut };
    obj.extractor = obj.extractor_key;
    return { parsed: obj, err, timedOut };
  } catch { return { parsed: null, err, timedOut }; }
}
const isCancelled = (url) => !!(extractJobs.get(url) || {}).cancelled;

// 先无 Cookies；错误像需要登录才带 Cookies；Cookie 库读不到自动降级无 Cookies。
// 全部尝试共用 60 秒总预算：某次尝试超时就直接判失败（网络问题再试也一样挂），
// 交给自动重试（默认 60 秒间隔）稍后再来，不再无限等。
async function extractWithFallback(url, baseArgs, fast, opts = {}) {
  const deadline = Date.now() + EXTRACT_TIMEOUT_MS;
  const tried = new Set();
  let r = { parsed: null, err: '' };
  async function run(withCookies, useFast) {
    const key = `${withCookies}|${useFast}`;
    if (tried.has(key)) return null;
    tried.add(key);
    if (isCancelled(url)) return { parsed: null, err: '', cancelled: true };
    const remain = deadline - Date.now();
    if (!opts.onLine && remain < 5000) return null;
    const args = [...baseArgs, ...(useFast ? FAST_ARGS : []), ...commonArgs(withCookies, opts), url];
    // 流式（主页全部）：总时长放宽到 30 分钟，60 秒无输出才判卡死
    return extractOne(url, args, opts.onLine ? 30 * 60 * 1000 : remain, true,
      opts.onLine ? { onLine: opts.onLine, idleMs: EXTRACT_TIMEOUT_MS } : {});
  }
  const done = (x) => x && (x.parsed || x.timedOut || x.cancelled);
  // 0) 旧版源网页 cookies 兼容路径
  if (opts.useSourceCookies && hasSourceCookies()) {
    r = await run(true, fast) || r;
    if (done(r)) return r;
  }
  // 1) 先无 Cookies（快速 client）
  r = await run(false, fast) || r;
  if (done(r)) return r;
  // 2) 像需要登录才带 Cookies；读不到 Cookie 库就降级无 Cookies（默认 client 再试）
  if (needsLoginError(r.err) && (hasCookies() || (opts.useSourceCookies && hasSourceCookies()))) {
    const rc = await run(true, fast);
    if (done(rc)) return rc;
    if (rc && isCookieDbError(rc.err)) {
      logCookieHint();
      if (fast) {
        const rd = await run(false, false);
        if (done(rd)) return rd;
      }
      return { parsed: null, err: `${r.err}\n${rc.err}`, cookieBlocked: true };
    }
    if (rc) r = rc;
  }
  // 3) 快速 client 不行换默认 client，仍先无 Cookies
  if (fast) {
    const rd = await run(false, false);
    if (done(rd)) return rd;
    if (rd) {
      r = rd;
      if (needsLoginError(rd.err) && (hasCookies() || (opts.useSourceCookies && hasSourceCookies()))) {
        const rc = await run(true, false);
        if (done(rc)) return rc;
        if (rc && isCookieDbError(rc.err)) {
          logCookieHint();
          return { parsed: null, err: `${rd.err}\n${rc.err}`, cookieBlocked: true };
        }
        if (rc) r = rc;
      }
    }
  }
  return r;
}

function cleanFastRows(rows) {
  // android_vr 只有 360p 格式，分辨率/大小不可信，清掉免得徽章误导
  for (const r of rows) {
    if (r.platform === 'YouTube') { r.width = null; r.height = null; r.size = null; }
  }
  return rows;
}

// 完整 info json 缓存（默认 client、全格式）：提取后后台预取、首次下载前备好，
// 下载/暂停继续都 --load-info-json 复用直接断点续传，不重新解析（v5.0.28）。
// 缓存按视频 ID 归一（watch/youtu.be 同一条）；24 小时内直接用，
// 下载链接真失效报错时删缓存重新解析一次（见 download close 链）。
const crypto = require('crypto');
const INFO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const infoCacheDir = () => path.join(userData(), 'info-cache');
const infoFileFor = (url) => path.join(infoCacheDir(),
  crypto.createHash('sha1').update(urlKey(url)).digest('hex') + '.json');
function freshInfoFile(url) {
  try {
    const f = infoFileFor(url);
    if (fs.existsSync(f) && Date.now() - fs.statSync(f).mtimeMs < INFO_CACHE_TTL_MS) return f;
  } catch { /* ignore */ }
  return null;
}
const prefetchFlights = new Map(); // 同条目并发预取单飞，防互踩同一缓存文件
async function prefetchInfo(url, opts = {}) {
  const key = urlKey(url);
  if (prefetchFlights.has(key)) return prefetchFlights.get(key);
  const flight = (async () => {
    try {
      const f = infoFileFor(url);
      if (freshInfoFile(url)) return true;
      fs.mkdirSync(infoCacheDir(), { recursive: true });
      const base = ['-J', '--no-playlist', '--no-warnings', '--ignore-errors', ...NET_ARGS];
      // 不登记 extractJobs：预取是后台活，不能顶掉用户解析的进程句柄（取消会杀错）
      const withCk = !!(opts.withCookies || opts.useSourceCookies);
      let r = await extractOne(url, [...base, ...commonArgs(withCk, opts), url], EXTRACT_TIMEOUT_MS, false);
      if (!r.parsed && !r.timedOut && !withCk && needsLoginError(r.err) &&
          (hasCookies() || (opts.useSourceCookies && hasSourceCookies()))) {
        r = await extractOne(url, [...base, ...commonArgs(true, opts), url], EXTRACT_TIMEOUT_MS, false);
        if (!r.parsed && isCookieDbError(r.err)) logCookieHint(); // 降级：预取放弃，下载时无 Cookies 正常解析
      }
      if (r.parsed) { fs.writeFileSync(f, JSON.stringify(r.parsed), 'utf8'); return true; }
    } catch { /* 预取失败不影响下载，下载时正常解析 */ }
    return false;
  })();
  prefetchFlights.set(key, flight);
  try { return await flight; } finally { prefetchFlights.delete(key); }
}
// 缓存里的下载直链失效特征：403/格式没了/直链下不动，命中才删缓存重解析一次
function isStaleInfoError(text) {
  return /HTTP Error 4\d\d|403|Forbidden|Unable to download video data|requested format is not available|fragment.*not found|Remote end closed|Connection reset/i
    .test(text || '');
}

// 重复链接判定（v5.0.7）：同视频不同链接形式算同一条（youtu.be/watch/shorts/si 参数等）。
function urlKey(u) {
  try {
    const x = new URL(u);
    const host = x.hostname.replace(/^(www\.|m\.)/, '');
    if (host === 'youtu.be') return 'youtube:' + x.pathname.split('/')[1];
    if (host.endsWith('youtube.com')) {
      const v = x.searchParams.get('v');
      if (v) return 'youtube:' + v;
      const m = x.pathname.match(/^\/(shorts|live|embed|v)\/([^/?#]+)/);
      if (m) return 'youtube:' + m[2];
    }
    const tm = x.pathname.match(/\/video\/(\d+)/);
    if (host.endsWith('tiktok.com') && tm) return 'tiktok:' + tm[1];
    for (const k of ['si', 'feature', 'igsh', 'igshid', 'fbclid', 'gclid']) x.searchParams.delete(k);
    for (const k of [...x.searchParams.keys()]) if (k.startsWith('utm_')) x.searchParams.delete(k);
    x.hash = '';
    return x.toString().replace(/\/$/, '');
  } catch { return u; }
}
function dedupeUrls(urls) {
  const seen = new Set(); const out = [];
  for (const u of urls) {
    const k = urlKey(u);
    if (seen.has(k)) continue;
    seen.add(k); out.push(u);
  }
  return out;
}
function dedupeRows(rows) {
  const seen = new Set(); const out = [];
  for (const r of rows) {
    const k = r.id && r.platform ? `${r.platform}:${r.id}`.toLowerCase() : urlKey(r.url);
    if (seen.has(k)) continue;
    seen.add(k); out.push(r);
  }
  return out;
}
// 已下载记录（download-archive，每行「<extractor> <id>」）：提取时就标已下载过，
// 界面显示「已下载过，跳过」，不是失败、不触发自动重试。
function markAlreadyDownloaded(rows) {
  let lines = [];
  try { lines = fs.readFileSync(archiveFile(), 'utf8').split(/\r?\n/); } catch { return rows; }
  const set = new Set(lines.map((l) => l.trim().toLowerCase()).filter(Boolean));
  if (!set.size) return rows;
  for (const r of rows) {
    if (!r.id) continue;
    const id = String(r.id).toLowerCase();
    r.alreadyDownloaded = [...set].some((l) => l === id || l.endsWith(' ' + id));
  }
  return rows;
}

// TikTok 直连页面解析提速（自己实现，不抄任何解析器）：抓视频页 HTML，
    // 解析页面内嵌的 rehydration JSON 拿标题/作者/时长/播放量/封面，
    // 成功就不用等 yt-dlp；失败自动回退 yt-dlp 提取链。下载仍走 yt-dlp。
function parseTiktokHtml(html, url) {
  const m = html.match(/<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/)
    || html.match(/<script[^>]*id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  let data;
  try { data = JSON.parse(m[1]); } catch { return null; }
  const scope = data.__DEFAULT_SCOPE__ || data;
  const detail = scope['webapp.video-detail'] || {};
  const item = (detail.itemInfo && detail.itemInfo.itemStruct)
    || (scope.ItemModule && Object.values(scope.ItemModule)[0]);
  if (!item || !item.id) return null;
  const author = item.author || {};
  const video = item.video || {};
  const stats = item.stats || item.statsV2 || {};
  return {
    id: String(item.id),
    title: item.desc || '(无标题)',
    uploader: author.nickname || author.uniqueId || '-',
    channel: author.uniqueId || '',
    duration: typeof video.duration === 'number' ? video.duration : null,
    view_count: Number(stats.playCount) || null,
    timestamp: Number(item.createTime) || null,
    thumbnail: video.cover || video.originCover || '',
    webpage_url: url,
    extractor_key: 'TikTok',
    width: video.width || null,
    height: video.height || null,
  };
}
async function extractTiktokDirect(url) {
  if (!/tiktok\.com\/.*\/video\/\d+/.test(url)) return null;
  try {
    const res = await electronNet.fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return parseTiktokHtml(await res.text(), url);
  } catch { return null; }
}

// Chrome/Edge Cookie 自行复制解密（借思路自己实现）：共享读复制 Cookies 数据库，
// v10 用 DPAPI 主密钥、v20 app-bound 用浏览器 Elevation Service COM 接口
// (IElevator::DecryptData) 解 app_bound_encrypted_key，AES-256-GCM 解 cookie，
// 写成 cookies.txt 用。每次下载前现读最新登录状态，所以不过期；
// Chrome 开着锁库也不怕。失败降级原有链，日志分步写清卡在哪。
const browserCookiesFile = () => path.join(userData(), 'cookies-browser.txt');
let browserCookiesAt = 0;
let browserCookiesFailAt = 0; // 失败负缓存：别每个任务都重跑整条现读链刷日志
let lastCookieSummary = '';
// v5.0.32 helper 改名 v2：在线更新写新文件名，不与旧 langchi-elevator.exe
// （可能被杀毒扫描/旧进程占用、或浏览器安装目录里的旧副本）撞名；
// 运行时先探针 version，日志写清实际用的 helper 路径/大小/版本输出，
// 更新没替换到一眼能看出来（旧 exe 没有 version/copy 模式会报 usage）。
const HELPER_NAME = 'langchi-elevator-v2.exe';
const helperPath = () => path.join(__dirname, 'assets', HELPER_NAME);
let helperProbePromise = null;
function probeHelper() {
  if (!helperProbePromise) {
    helperProbePromise = new Promise((resolve) => {
      const exe = helperPath();
      let size = -1;
      try { size = fs.statSync(exe).size; } catch { /* 不存在 */ }
      if (size < 0) { log(`Cookies helper 不存在：${exe}（更新包没替换到？）`); resolve('missing'); return; }
      const pr = spawn(exe, ['version'], { windowsHide: true });
      const out = []; const err = [];
      const timer = setTimeout(() => { pr.kill(); resolve('timeout'); }, 10000);
      pr.stdout.on('data', (d) => out.push(d));
      pr.stderr.on('data', (d) => err.push(d));
      pr.on('error', (e) => { clearTimeout(timer);
        log(`Cookies helper 启动失败：${exe}（${size} 字节）${e.message}`); resolve('error'); });
      pr.on('close', (code) => { clearTimeout(timer);
        const o = decodeWin(Buffer.concat(out)).trim();
        const e2 = decodeWin(Buffer.concat(err)).trim();
        log(`Cookies helper：${HELPER_NAME} ${size} 字节，version 探针退出码 ${code}，` +
          `输出「${o || e2 || '无'}」，路径 ${exe}`);
        resolve(o.includes('copy=1') ? 'ok' : 'old'); });
    });
  }
  return helperProbePromise;
}
function decryptCookieValue(buf, key, hostKey) {
  const crypto = require('crypto');
  if (!buf || !buf.length) return '';
  const prefix = buf.slice(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v20') return buf.toString('utf8');
  const nonce = buf.slice(3, 15);
  const cipher = buf.slice(15, buf.length - 16);
  const tag = buf.slice(buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  let plain = Buffer.concat([decipher.update(cipher), decipher.final()]);
  // 新版 Chrome cookie 明文前 32 字节是 SHA256(host_key) 域名校验前缀，要剥掉
  if (hostKey && plain.length > 32 &&
      plain.slice(0, 32).equals(crypto.createHash('sha256').update(hostKey).digest())) {
    plain = plain.slice(32);
  }
  return plain.toString('utf8');
}

// App-Bound 主密钥：Local State 的 app_bound_encrypted_key（去 APPB 前缀）
// 交给浏览器 Elevation Service 的 IElevator::DecryptData 解。GUID 为公开资料
// （Chromium elevation_service IDL / 各浏览器注册表）：Chrome CLSID
// 708860E0-F641-4611-8895-7D867DD3675B，IElevator2 IID
// 1BF5208B-295F-4992-B5F4-3A9BB6494838、旧 IElevator IID
// 463ABECF-410D-407F-8AF5-0DF35A005CC8；Edge CLSID
// 1FCBE96C-1697-43AF-9140-2897C7C69767，IElevator2 IID
// 8F7B6792-784D-4047-845D-1782EFBEF205、旧 IID
// C9C2B807-7731-4F34-81B7-44FF7779522B（Edge 接口链多 3 个占位方法，
// DecryptData 在 vtable 第 8 槽，Chrome 在第 5 槽）。
// 注意：服务可能校验调用方路径（只认浏览器安装目录），被拒时返回 HRESULT，
// 日志写清并降级，不影响其它下载路。
const ELEVATOR_GUIDS = {
  chrome: {
    clsid: '708860E0-F641-4611-8895-7D867DD3675B',
    iids: ['1BF5208B-295F-4992-B5F4-3A9BB6494838',
           '463ABECF-410D-407F-8AF5-0DF35A005CC8'],
    edgeLayout: false,
  },
  edge: {
    clsid: '1FCBE96C-1697-43AF-9140-2897C7C69767',
    iids: ['8F7B6792-784D-4047-845D-1782EFBEF205',
           'C9C2B807-7731-4F34-81B7-44FF7779522B'],
    edgeLayout: true,
  },
};
// Elevation Service 校验调用方路径：不在浏览器安装目录的进程会被拒
// （路径校验不过返回 0x8004A007；0x8004A003 是用户上下文 DPAPI 解密失败，
// Chromium elevation_service/elevator.h 定义）。公开通行做法是把调用程序
// 放进浏览器安装目录再调用。首次复制进 Program Files 需管理员授权
// （UAC 弹窗点「是」），复制成功后以后直接用那份，不再弹窗；
// 复制被拒/失败就日志说明并降级 cookies.txt 导入提示。
const elevatorCopyDeclined = new Set(); // 本次运行内 UAC 被拒就不再反复弹
function browserInstallDir(browser) {
  const exeName = browser === 'edge' ? 'msedge.exe' : 'chrome.exe';
  const candidates = [];
  // 注册表 App Paths 最准（HKLM 系统装 / HKCU 用户装）
  for (const hive of ['HKLM', 'HKCU']) {
    try {
      const out = require('child_process').execFileSync('reg.exe',
        ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`, '/ve'],
        { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const m = out.match(/REG_SZ\s+(.+\.exe)\s*$/mi);
      if (m) candidates.push(path.dirname(m[1].trim().replace(/^"|"$/g, '')));
    } catch { /* 该 hive 没注册 */ }
  }
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const lad = process.env.LOCALAPPDATA || '';
  if (browser === 'edge') {
    candidates.push(path.join(pf86, 'Microsoft', 'Edge', 'Application'),
      path.join(pf, 'Microsoft', 'Edge', 'Application'));
  } else {
    candidates.push(path.join(pf, 'Google', 'Chrome', 'Application'),
      path.join(pf86, 'Google', 'Chrome', 'Application'),
      path.join(lad, 'Google', 'Chrome', 'Application'));
  }
  for (const dir of candidates) {
    try { if (dir && fs.existsSync(path.join(dir, exeName))) return dir; } catch { /* 跳过 */ }
  }
  return '';
}
function sameFile(a, b) {
  try {
    const crypto = require('crypto');
    const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    return fs.statSync(a).size === fs.statSync(b).size && hash(a) === hash(b);
  } catch { return false; }
}
function elevatedCopy(src, dst) {
  // UAC 提权复制：Start-Process -Verb RunAs 拉起管理员 PowerShell 执行 Copy-Item，
  // 命令用 Base64(UTF-16LE) 传，避免路径引号问题。用户点「否」会抛错。
  const inner = `Copy-Item -LiteralPath '${src.replace(/'/g, "''")}' ` +
    `-Destination '${dst.replace(/'/g, "''")}' -Force`;
  const encoded = Buffer.from(inner, 'utf16le').toString('base64');
  const psCmd = "$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru " +
    `-ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'); ` +
    'exit $p.ExitCode';
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      { windowsHide: true });
    const errChunks = [];
    const timer = setTimeout(() => { ps.kill(); reject(new Error('管理员授权等待超时')); }, 120000);
    ps.stderr.on('data', (d) => errChunks.push(d));
    ps.on('error', (e) => { clearTimeout(timer); reject(e); });
    ps.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(dst)) resolve();
      else reject(new Error(decodeWin(Buffer.concat(errChunks)).trim().split(/\r?\n/)[0] ||
        `提权复制退出码 ${code}（可能在 UAC 弹窗点了「否」）`));
    });
  });
}
async function ensureElevatorInBrowserDir(browser, srcExe) {
  const dir = browserInstallDir(browser);
  if (!dir) throw new Error(`没找到 ${browser} 安装目录`);
  const dst = path.join(dir, HELPER_NAME);
  if (fs.existsSync(dst) && sameFile(srcExe, dst)) return dst;
  try {
    fs.copyFileSync(srcExe, dst); // 用户目录安装（LOCALAPPDATA）不用提权
    log(`已把解密小工具复制到 ${browser} 安装目录：${dst}`);
    return dst;
  } catch { /* Program Files 需管理员，走 UAC */ }
  if (elevatorCopyDeclined.has(browser)) {
    throw new Error('本次运行内管理员授权已被拒绝，不再弹窗');
  }
  log(`首次现读 ${browser} 登录状态需要把解密小工具复制到浏览器安装目录，` +
    '马上会弹管理员授权窗口，请点「是」（只弹这一次，以后不用）');
  try {
    await elevatedCopy(srcExe, dst);
  } catch (e) {
    elevatorCopyDeclined.add(browser);
    throw new Error(`复制到 ${browser} 安装目录失败：${e.message}。` +
      'Cookies 改「文件」导入 cookies.txt 可绕过');
  }
  log(`已复制到 ${browser} 安装目录：${dst}，以后现读不再弹窗`);
  return dst;
}
function runElevatorExe(exePath, browser, cipherBuf) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(exePath)) return reject(new Error(`${exePath} 不存在`));
    const p = spawn(exePath, [browser, cipherBuf.toString('base64')], { windowsHide: true });
    let out = ''; const errChunks = [];
    const timer = setTimeout(() => { p.kill(); reject(new Error(`${HELPER_NAME} 超时 30 秒`)); }, 30000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => errChunks.push(d));
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolve(Buffer.from(out.trim(), 'base64'));
      else reject(new Error(`${HELPER_NAME} 退出码 ${code}：${decodeWin(Buffer.concat(errChunks)).trim().slice(0, 900) || '无输出'}`));
    });
  });
}
async function elevatorDecrypt(browser, cipherBuf) {
  // 首选预编译小 exe（assets/langchi-elevator.exe）：PowerShell Add-Type 编译
  // 这段 COM 代码在部分电脑被 AMSI/受限语言模式拦下，报 TypeNotFound。
  // 顺序：浏览器安装目录里已有的副本 → 软件自带 exe → 复制进安装目录
  // （首次 UAC）再调用 → PowerShell 兜底。完整错误都写进日志。
  const exePath = helperPath();
  const errors = [];
  const dir = browserInstallDir(browser);
  const inDirExe = dir ? path.join(dir, HELPER_NAME) : '';
  if (inDirExe && fs.existsSync(inDirExe) && sameFile(exePath, inDirExe)) {
    try { return await runElevatorExe(inDirExe, browser, cipherBuf); }
    catch (e) { errors.push(`安装目录副本：${e.message}`); }
  } else {
    try { return await runElevatorExe(exePath, browser, cipherBuf); }
    catch (e) { errors.push(`自带 exe：${e.message}`); }
    // 自带位置被路径校验拒（或用户 DPAPI 解不开）时，复制进安装目录再试
    try {
      const dst = await ensureElevatorInBrowserDir(browser, exePath);
      return await runElevatorExe(dst, browser, cipherBuf);
    } catch (e) { errors.push(`安装目录调用：${e.message}`); }
  }
  try { return await elevatorDecryptPs(browser, cipherBuf); }
  catch (e) { errors.push(`PowerShell：${e.message}`); }
  throw new Error(errors.join('；'));
}
function elevatorDecryptPs(browser, cipherBuf) {
  const g = ELEVATOR_GUIDS[browser];
  // C# 经 PowerShell Add-Type 编译调用 COM；密文/明文是字节型 BSTR
  // (SysAllocStringByteLen)，不能用普通字符串封送。
  const cs = `
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("${g.iids[0]}"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IElevatorNew {
${g.edgeLayout ? '  int P1(); int P2(); int P3();\n' : ''}  int RunRecoveryCRXElevated(IntPtr a, IntPtr b, IntPtr c, IntPtr d, uint e, out IntPtr f);
  int EncryptData(int level, IntPtr plaintext, out IntPtr ciphertext, out uint lastError);
  int DecryptData(IntPtr ciphertext, out IntPtr plaintext, out uint lastError);
}
[ComImport, Guid("${g.iids[1]}"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IElevatorOld {
${g.edgeLayout ? '  int P1(); int P2(); int P3();\n' : ''}  int RunRecoveryCRXElevated(IntPtr a, IntPtr b, IntPtr c, IntPtr d, uint e, out IntPtr f);
  int EncryptData(int level, IntPtr plaintext, out IntPtr ciphertext, out uint lastError);
  int DecryptData(IntPtr ciphertext, out IntPtr plaintext, out uint lastError);
}
public static class LangchiElevator {
  [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr reserved, uint coInit);
  [DllImport("ole32.dll")] static extern int CoInitializeSecurity(IntPtr secDesc,
    int authSvcCount, IntPtr authSvc, IntPtr reserved, uint authnLevel,
    uint impLevel, IntPtr authInfo, uint capabilities, IntPtr reserved3);
  [DllImport("ole32.dll")] static extern int CoCreateInstance(ref Guid clsid,
    IntPtr outer, uint clsContext, ref Guid iid, out IntPtr instance);
  [DllImport("ole32.dll")] static extern int CoSetProxyBlanket(IntPtr proxy,
    uint authnSvc, uint authzSvc, IntPtr serverPrincName, uint authnLevel,
    uint impLevel, IntPtr authInfo, uint capabilities);
  [DllImport("oleaut32.dll")] static extern IntPtr SysAllocStringByteLen(byte[] src, uint len);
  [DllImport("oleaut32.dll")] static extern uint SysStringByteLen(IntPtr bstr);
  [DllImport("oleaut32.dll")] static extern void SysFreeString(IntPtr bstr);
  static string TryOne(object obj, byte[] cipher, bool isNew) {
    // Blanket on the IElevator interface proxy, NOT IUnknown (Chromium sets
    // it on elevator.Get()); on IUnknown the impersonation level never
    // reaches the service and user-context DPAPI fails 0x8004A003.
    IntPtr iface = Marshal.GetComInterfaceForObject(obj,
      isNew ? typeof(IElevatorNew) : typeof(IElevatorOld));
    int hrBlanket;
    try {
      CoSetProxyBlanket(iface, 0xffffffff, 0xffffffff, new IntPtr(-1), 6, 3, IntPtr.Zero, 0x40);
      hrBlanket = 0;
    } finally { Marshal.Release(iface); }
    Console.Error.WriteLine("diag cipherLen=" + cipher.Length +
      " blanketSet=1");
    IntPtr inBstr = SysAllocStringByteLen(cipher, (uint)cipher.Length);
    IntPtr outBstr = IntPtr.Zero; uint lastError = 0; int hr;
    try {
      hr = isNew
        ? ((IElevatorNew)obj).DecryptData(inBstr, out outBstr, out lastError)
        : ((IElevatorOld)obj).DecryptData(inBstr, out outBstr, out lastError);
    } finally { SysFreeString(inBstr); }
    if (hr != 0) throw new Exception("DecryptData HRESULT 0x" + hr.ToString("X8") +
      " lastError=" + lastError);
    uint len = SysStringByteLen(outBstr);
    byte[] plain = new byte[len];
    Marshal.Copy(outBstr, plain, 0, (int)len);
    SysFreeString(outBstr);
    return Convert.ToBase64String(plain);
  }
  public static string Decrypt(string clsid, byte[] cipher) {
    // Elevation Service 是进程外 COM 服务器，显式 CLSCTX_LOCAL_SERVER 创建
    CoInitializeEx(IntPtr.Zero, 0x2);
    CoInitializeSecurity(IntPtr.Zero, -1, IntPtr.Zero, IntPtr.Zero, 6, 3,
      IntPtr.Zero, 0x40, IntPtr.Zero);
    Guid clsidGuid = new Guid(clsid);
    Guid iidUnknown = new Guid("00000000-0000-0000-C000-000000000046");
    IntPtr unkPtr;
    int hrCreate = CoCreateInstance(ref clsidGuid, IntPtr.Zero, 0x4,
      ref iidUnknown, out unkPtr);
    if (hrCreate != 0 || unkPtr == IntPtr.Zero)
      throw new Exception("CoCreateInstance Elevation Service HRESULT 0x" +
        hrCreate.ToString("X8") + "（浏览器没装或版本太旧）");
    object obj = Marshal.GetObjectForIUnknown(unkPtr);
    Marshal.Release(unkPtr);
    string errNew = null;
    try { return TryOne(obj, cipher, true); }
    catch (Exception e) { errNew = e.Message; }
    try { return TryOne(obj, cipher, false); }
    catch (Exception e) {
      throw new Exception("新接口：" + errNew + "；旧接口：" + e.Message);
    }
  }
}`;
  const psCmd = PS_UTF8 + "$ErrorActionPreference='Stop'; " +
    'try { $cs=[Console]::In.ReadToEnd(); ' +
    'Add-Type -TypeDefinition $cs -Language CSharp -ReferencedAssemblies @("System.dll"); ' +
    "if (-not ('LangchiElevator' -as [type])) { throw 'Add-Type 后 LangchiElevator 类型不存在（可能被 AMSI/受限语言模式拦截）' }; " +
    '$cipher=[Convert]::FromBase64String($env:LANGCHI_CIPHER); ' +
    '[Console]::Out.Write([LangchiElevator]::Decrypt($env:LANGCHI_CLSID, $cipher)) ' +
    '} catch { [Console]::Error.WriteLine($_.Exception.ToString()); ' +
    '[Console]::Error.WriteLine($_.ScriptStackTrace); exit 1 }';
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      { windowsHide: true, env: { ...process.env, LANGCHI_CLSID: g.clsid,
          LANGCHI_CIPHER: cipherBuf.toString('base64') } });
    let out = ''; const errChunks = [];
    const timer = setTimeout(() => { ps.kill(); reject(new Error('Elevation Service 调用超时 30 秒')); }, 30000);
    ps.stdout.on('data', (d) => { out += d; });
    ps.stderr.on('data', (d) => errChunks.push(d));
    ps.on('error', (e) => { clearTimeout(timer); reject(e); });
    ps.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolve(Buffer.from(out.trim(), 'base64'));
      else reject(new Error((decodeWin(Buffer.concat(errChunks)).trim() ||
        `PowerShell 退出码 ${code}`).slice(0, 800)));
    });
    ps.stdin.end(cs);
  });
}
function dpapiUnprotect(base64) {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      PS_UTF8 + 'Add-Type -AssemblyName System.Security; ' +
      '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
      '$o=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,' +
      '[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Out.Write([Convert]::ToBase64String($o))'],
      { windowsHide: true });
    let out = ''; const errChunks = [];
    ps.stdout.on('data', (d) => { out += d; });
    ps.stderr.on('data', (d) => errChunks.push(d));
    ps.on('error', reject);
    ps.on('close', (code) => code === 0 && out.trim()
      ? resolve(Buffer.from(out.trim(), 'base64'))
      : reject(new Error(decodeWin(Buffer.concat(errChunks)).trim() || 'DPAPI 解密失败')));
    ps.stdin.end(base64);
  });
}

// Windows 共享读复制被 Chrome 锁住的 Cookies 库（v5.0.31 再排查）：
// v5.0.30 真机日志 Node fs.openSync 报 EBUSY、PowerShell FileShare 兜底
// 报「正由另一进程使用」——Chrome 的打开方式不给普通共享读。主路改
// langchi-elevator.exe copy 模式：Win32 CreateFileW GENERIC_READ +
// FILE_SHARE_READ|WRITE|DELETE + FILE_FLAG_BACKUP_SEMANTICS，并尝试启用
// SeBackupPrivilege（管理员账号 token 里有），绕开共享/ACL 检查；
// 锁冲突（32/33）短重试，每次尝试的 Win32 错误码打日志。Node 流式复制、
// PowerShell 同共享模式退为兜底。写临时文件校验后原子改名，不碰可能被
// 上一轮 DatabaseSync 占着的旧副本。esentutl 已移除。返回 ''=成功，
// 其余是中文失败原因（自检日志用）。
function copyLockedFile(src, dst) {
  const validCopy = (f) => {
    try {
      if (!fs.existsSync(f) || fs.statSync(f).size === 0) return false;
      if (path.basename(src) === 'Cookies') {
        const fd = fs.openSync(f, 'r');
        const head = Buffer.alloc(16);
        fs.readSync(fd, head, 0, 16, 0);
        fs.closeSync(fd);
        return head.toString('latin1') === 'SQLite format 3\0';
      }
      return true;
    } catch { return false; }
  };
  const tmp = `${dst}.tmp-${process.pid}-${Date.now()}`;
  const finish = () => { // 校验过才原子换上，失败清临时文件
    if (!validCopy(tmp)) { try { fs.unlinkSync(tmp); } catch { /* 无 */ } return false; }
    try { fs.renameSync(tmp, dst); return true; }
    catch { // 旧副本被占：先删再改名
      try { fs.unlinkSync(dst); fs.renameSync(tmp, dst); return true; }
      catch { try { fs.unlinkSync(tmp); } catch { /* 无 */ } return false; }
    }
  };
  const tryHelper = () => new Promise((resolve) => {
    const exe = helperPath();
    if (!fs.existsSync(exe)) { resolve(`${HELPER_NAME} 不存在（更新没替换到）`); return; }
    const p = spawn(exe, ['copy', src, tmp], { windowsHide: true });
    const chunks = [];
    const timer = setTimeout(() => { p.kill(); resolve('Win32 复制超时 20 秒'); }, 20000);
    p.stderr.on('data', (d) => chunks.push(d));
    p.on('error', (e) => { clearTimeout(timer); resolve(e.message); });
    p.on('close', (code) => {
      clearTimeout(timer);
      const diag = decodeWin(Buffer.concat(chunks)).trim();
      if (code === 0 && finish()) {
        if (diag) log(`Cookies 库 Win32 复制：${diag.split(/\r?\n/).join('；')}`);
        resolve('');
      } else {
        try { fs.unlinkSync(tmp); } catch { /* 无 */ }
        log(`Cookies 库 Win32 复制失败（退出码 ${code}）：${diag ? diag.split(/\r?\n/).join('；') : 'helper 无诊断输出（旧版 helper 没有 copy 模式？）'}`);
        resolve(`Win32 CreateFile 复制失败（退出码 ${code}）` +
          (diag ? `：${diag.split(/\r?\n/).join('；')}` : ''));
      }
    });
  });
  const tryNode = () => new Promise((resolve) => {
    let srcFd; let dstFd;
    try {
      srcFd = fs.openSync(src, 'r'); // Windows 共享读打开，不锁 Chrome
      dstFd = fs.openSync(tmp, 'w');
    } catch (e) { resolve(`Node 共享读打开失败：${e.code || ''} ${e.message}`); return; }
    const buf = Buffer.alloc(256 * 1024);
    let pos = 0; let lockRetries = 0;
    const step = () => {
      let n;
      try { n = fs.readSync(srcFd, buf, 0, buf.length, pos); }
      catch (e) {
        // SQLite 写事务瞬时字节锁（EBUSY/EPERM/EACCES）：原地等一下重读这块
        if (['EBUSY', 'EPERM', 'EACCES', 'EAGAIN'].includes(e.code) && lockRetries < 20) {
          lockRetries++;
          setTimeout(step, 100);
          return;
        }
        cleanup(); resolve(`Node 共享读失败（偏移 ${pos}）：${e.code || ''} ${e.message}`);
        return;
      }
      if (n === 0) { cleanup(); resolve(finish() ? '' : 'Node 共享读副本校验不过'); return; }
      try { fs.writeSync(dstFd, buf, 0, n, pos); }
      catch (e) { cleanup(); resolve(`写副本失败：${e.code || ''} ${e.message}`); return; }
      pos += n;
      if (pos % (4 * 1024 * 1024) < buf.length) setImmediate(step); // 防大库卡主进程
      else step();
    };
    const cleanup = () => {
      try { fs.closeSync(srcFd); } catch { /* 已关 */ }
      try { fs.closeSync(dstFd); } catch { /* 已关 */ }
    };
    step();
  });
  const tryPs = () => new Promise((resolve) => {
    const psCmd = PS_UTF8 + "$ErrorActionPreference='Stop'; " +
      "$src=$env:LANGCHI_SRC; $dst=$env:LANGCHI_DST; " +
      "$fs=[IO.File]::Open($src,[IO.FileMode]::Open,[IO.FileAccess]::Read," +
      "([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)); " +
      "try { $out=[IO.File]::Create($dst); try { $fs.CopyTo($out) } " +
      "finally { $out.Close() } } finally { $fs.Close() }";
    const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      { windowsHide: true, env: { ...process.env, LANGCHI_SRC: src, LANGCHI_DST: dst } });
    const chunks = [];
    const timer = setTimeout(() => { ps.kill(); resolve('PowerShell 共享读复制超时 15 秒'); }, 15000);
    ps.stderr.on('data', (d) => chunks.push(d));
    ps.on('error', (e) => { clearTimeout(timer); resolve(e.message); });
    ps.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && finish()) resolve('');
      else {
        try { fs.unlinkSync(tmp); } catch { /* 无 */ }
        const err = decodeWin(Buffer.concat(chunks)).trim();
        resolve(err.split(/\r?\n/).filter(Boolean)[0] || `PowerShell 复制退出码 ${code}`);
      }
    });
  });
  return (async () => {
    // 每种方法只试一次：旧版外层 3 次 x 3 方法刷屏且 diag 被埋（v5.0.32 改）
    try { fs.copyFileSync(src, tmp); if (finish()) return ''; }
    catch { try { fs.unlinkSync(tmp); } catch { /* 无 */ } /* 锁库，走共享读 */ }
    const e0 = await tryHelper();
    if (!e0) return '';
    const e1 = await tryNode();
    if (!e1) return '';
    const e2 = await tryPs();
    if (!e2) return '';
    return `${e0}；${e1}；PowerShell 兜底也失败（${e2}）`;
  })();
}

// 浏览器开着时最新登录状态可能只在 -wal 里还没写回主库，只复制主库会读到
// 旧状态、表现为 Cookies 过期。所以主库+-wal 一起共享复制；-shm 不复制
// （含进程间锁状态，删掉让 SQLite 打开副本时自己重建并回放 WAL）。
async function copyCookieDbSet(dbSrc, dbCopy) {
  for (const suffix of ['-wal', '-shm']) {
    try { fs.unlinkSync(dbCopy + suffix); } catch { /* 无旧副本 */ }
  }
  const err = await copyLockedFile(dbSrc, dbCopy);
  if (err) return err;
  if (fs.existsSync(dbSrc + '-wal')) {
    const walErr = await copyLockedFile(dbSrc + '-wal', dbCopy + '-wal');
    if (walErr) log(`Cookies -wal 复制失败（${walErr}），先用主库副本，可能读到稍旧的登录状态`);
  }
  return '';
}
// VSS 卷影复制兜底（v5.0.32）：活动 Profile 的 Cookies 库被 Chrome 独占锁，
// 普通共享读、Win32 备份语义（无 SeBackupPrivilege 时）都绕不过共享冲突；
// 卷影副本是系统级快照，不受文件锁影响。需管理员：弹一次 UAC，拒绝后
// 本次运行不再弹。只在直读+复制都失败时对首选 Profile 试一次。
let vssDeclined = false;
function vssCopyCookieSet(dbSrc, dbCopy) {
  if (vssDeclined) return Promise.resolve('本次运行内卷影复制授权已被拒绝，不再弹窗');
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const logFile = path.join(userData(), 'vss-copy.log');
  const script = [
    "$ErrorActionPreference='Stop'",
    `$src=${q(dbSrc)}; $dst=${q(dbCopy)}; $log=${q(logFile)}`,
    '$shadow=$null',
    'try {',
    "  $drive=[IO.Path]::GetPathRoot($src)",
    "  $res=([wmiclass]'Win32_ShadowCopy').Create($drive,'ClientAccessible')",
    "  if ($res.ReturnValue -ne 0) { throw ('ShadowCopy Create 返回 ' + $res.ReturnValue) }",
    '  $shadow=Get-WmiObject Win32_ShadowCopy | Where-Object { $_.ID -eq $res.ShadowID }',
    "  if (-not $shadow) { throw '卷影副本创建后找不到' }",
    '  $rel=$src.Substring($drive.Length)',
    '  Copy-Item -LiteralPath (Join-Path $shadow.DeviceObject $rel) -Destination $dst -Force',
    "  if (Test-Path -LiteralPath ($src+'-wal')) { Copy-Item -LiteralPath (Join-Path $shadow.DeviceObject ($rel+'-wal')) -Destination ($dst+'-wal') -Force }",
    "  'ok' | Out-File -FilePath $log -Encoding utf8",
    '} catch {',
    '  ($_ | Out-String) | Out-File -FilePath $log -Encoding utf8',
    '  exit 1',
    '} finally { if ($shadow) { try { $shadow.Delete() } catch {} } }',
  ].join('\r\n');
  const scriptFile = path.join(userData(), 'vss-copy.ps1');
  try {
    fs.mkdirSync(userData(), { recursive: true });
    fs.writeFileSync(scriptFile, '\ufeff' + script, 'utf8');
    try { fs.unlinkSync(logFile); } catch { /* 无 */ }
    for (const suffix of ['-wal', '-shm']) {
      try { fs.unlinkSync(dbCopy + suffix); } catch { /* 无 */ }
    }
  } catch (e) { return Promise.resolve(`卷影复制脚本准备失败：${e.message}`); }
  log('Cookies 库被浏览器独占锁，改用系统卷影副本复制：马上弹管理员授权窗口，请点「是」（只在直读和普通复制都失败时弹）');
  const inner = `-NoProfile -ExecutionPolicy Bypass -File "${scriptFile}"`;
  const psCmd = "$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru " +
    `-ArgumentList @('${inner.replace(/'/g, "''")}'); exit $p.ExitCode`;
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      { windowsHide: true });
    const err = [];
    const timer = setTimeout(() => { ps.kill(); resolve('卷影复制等待管理员授权超时'); }, 180000);
    ps.stderr.on('data', (d) => err.push(d));
    ps.on('error', (e) => { clearTimeout(timer); resolve(e.message); });
    ps.on('close', (code) => {
      clearTimeout(timer);
      let detail = '';
      try { detail = fs.readFileSync(logFile, 'utf8').replace(/^\ufeff/, '').trim(); } catch { /* 无 */ }
      if (code === 0 && detail === 'ok' && fs.existsSync(dbCopy)) {
        log('Cookies 库卷影复制成功');
        resolve('');
      } else {
        if (!detail) vssDeclined = true; // 没日志多半是 UAC 点了否
        resolve(`卷影复制失败（退出码 ${code}）：${detail.split(/\r?\n/).filter(Boolean)[0] || decodeWin(Buffer.concat(err)).trim().split(/\r?\n/)[0] || '可能在管理员授权窗口点了「否」'}`);
      }
    });
  });
}
const COOKIE_QUERY =
  "SELECT host_key, name, value, encrypted_value, path, CAST(expires_utc AS TEXT) AS expires_utc, is_secure, is_httponly " +
  "FROM cookies WHERE host_key LIKE '%youtube.com' OR host_key LIKE '%google.com' " +
  "OR host_key LIKE '%tiktok.com'";
function queryCookieDb(dbFile, readOnly) {
  const { DatabaseSync } = require('node:sqlite');
  let db = null;
  try {
    db = readOnly ? new DatabaseSync(dbFile, { readOnly: true }) : new DatabaseSync(dbFile);
    if (!readOnly) {
      const check = db.prepare('PRAGMA quick_check').get();
      const checkVal = check ? Object.values(check)[0] : '';
      if (checkVal !== 'ok') throw new Error(`副本完整性校验不过（${checkVal}）`);
    }
    const rows = db.prepare(COOKIE_QUERY).all();
    db.close(); db = null;
    return rows;
  } finally { try { if (db) db.close(); } catch { /* 已关 */ } }
}
// 现读后的登录状态结论，供日志和失败提示用：''=正常，其余是给用户看的人话
let cookieLoginHint = '';
const LOGIN_COOKIE_NAMES = {
  youtube: ['LOGIN_INFO', 'SID', 'HSID', 'SSID', 'APISID', 'SAPISID',
    '__Secure-1PSID', '__Secure-3PSID'],
  tiktok: ['sessionid', 'sessionid_ss', 'sid_tt'],
};
function checkLoginCookies(cookies, browser) {
  const name = browser === 'edge' ? 'Edge' : 'Chrome';
  const now = Math.floor(Date.now() / 1000);
  const parts = [];
  for (const [site, names] of Object.entries(LOGIN_COOKIE_NAMES)) {
    const domains = site === 'youtube' ? ['google.com', 'youtube.com'] : ['tiktok.com'];
    const found = cookies.filter((c) => names.includes(c.name) &&
      domains.some((d) => c.domain.includes(d)));
    if (!found.length) continue;
    const alive = found.filter((c) => !c.expirationDate || c.expirationDate > now);
    if (!alive.length) {
      const latest = Math.max(...found.map((c) => c.expirationDate || 0));
      parts.push(`${site === 'youtube' ? 'YouTube' : 'TikTok'} 登录 Cookies 已过期` +
        `（到期 ${new Date(latest * 1000).toLocaleString('zh-CN')}），请在 ${name} 打开` +
        `${site === 'youtube' ? ' youtube.com' : ' tiktok.com'} 重新登录账号后再试`);
    }
  }
  const hasYt = cookies.some((c) => LOGIN_COOKIE_NAMES.youtube.includes(c.name));
  if (!hasYt && !parts.length) {
    parts.push(`现读的 Cookies 里没有 YouTube 登录信息：${name} 里可能没登录或已退出，` +
      `请在 ${name} 打开 youtube.com 登录账号后再试（不用关浏览器）`);
  }
  cookieLoginHint = parts.join('；');
  if (cookieLoginHint) log(cookieLoginHint);
  return cookieLoginHint;
}

// 解密出的 Cookies 写成 Netscape cookies.txt 给 yt-dlp 用（v5.0.31 补上：
// 此前只有调用没有定义，真机现读解密成功后报 toNetscape is not defined）。
// 格式：domain \t 子域 \t path \t secure \t 到期(秒) \t name \t value；
// httpOnly 用 #HttpOnly_ 前缀（yt-dlp/curl 都认）。值里 tab/换行会破坏
// 一行一条的格式，先清掉。
function toNetscape(cookies) {
  const clean = (v) => String(v == null ? '' : v).replace(/[\t\r\n]/g, '');
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    const domain = clean(c.domain);
    if (!domain || !c.name) continue;
    lines.push([
      (c.httpOnly ? '#HttpOnly_' : '') + domain,
      domain.startsWith('.') ? 'TRUE' : 'FALSE',
      clean(c.path) || '/',
      c.secure ? 'TRUE' : 'FALSE',
      c.expirationDate && c.expirationDate > 0 ? Math.floor(c.expirationDate) : 0,
      clean(c.name),
      clean(c.value),
    ].join('\t'));
  }
  return lines.join('\n') + '\n';
}

let prepareCookiesPromise = null;
function prepareBrowserCookies() {
  // 单飞：并发下载曾同时现读、同时写同一 cookies-db-copy.sqlite 互相踩（日志现读出现两次），
  // 还可能把主进程卡在同步文件操作上让超时计时器失效。并发调用共用同一次现读。
  if (!prepareCookiesPromise) {
    prepareCookiesPromise = prepareBrowserCookiesInner()
      .catch(() => false)
      .finally(() => { prepareCookiesPromise = null; });
  }
  return prepareCookiesPromise;
}
async function prepareBrowserCookiesInner() {
  if (process.platform !== 'win32') return false;
  const browser = effectiveCookiesBrowser();
  if (browser !== 'chrome' && browser !== 'edge') return false;
  // 现读最新登录状态（YouTube 会轮换，旧快照很快过期）；60 秒内复用防批量下载反复读
  if (Date.now() - browserCookiesAt < 60 * 1000 &&
      fs.existsSync(browserCookiesFile())) return true;
  if (Date.now() - browserCookiesFailAt < 45 * 1000) return false; // 失败负缓存防刷屏
  await probeHelper();
  let stage = '定位浏览器数据目录';
  try {
    const localAppData = process.env.LOCALAPPDATA || '';
    const userDataDir = browser === 'chrome'
      ? path.join(localAppData, 'Google', 'Chrome', 'User Data')
      : path.join(localAppData, 'Microsoft', 'Edge', 'User Data');
    stage = '读 Local State 主密钥';
    const localState = JSON.parse(
      fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8'));
    const encKey = Buffer.from(localState.os_crypt.encrypted_key, 'base64');
    stage = 'DPAPI 解主密钥（v10）';
    const key = await dpapiUnprotect(encKey.slice(5).toString('base64')); // 去 DPAPI 前缀
    // v20 app-bound 主密钥：经 Elevation Service 解；失败不中断，v10 的还能用
    let appBoundKey = null; let appBoundErr = '';
    const appBoundEnc = localState.os_crypt.app_bound_encrypted_key;
    if (appBoundEnc) {
      stage = 'Elevation Service 解 app-bound 主密钥（v20）';
      try {
        const blob = Buffer.from(appBoundEnc, 'base64');
        const hasAppb = blob.slice(0, 4).toString('latin1') === 'APPB';
        const cipher = hasAppb ? blob.slice(4) : blob;
        let chromeVer = '';
        try {
          const dir = browserInstallDir(browser);
          chromeVer = fs.readdirSync(dir).filter((n) => /^\d+\.\d+/.test(n)).sort().pop() || '';
        } catch { /* 忽略 */ }
        log(`app-bound 密文诊断：blob ${blob.length} 字节，APPB 前缀${hasAppb ? '有（已剥）' : '无'}，` +
          `送 DecryptData ${cipher.length} 字节，头4字节 ${cipher.slice(0, 4).toString('hex')}，` +
          `LocalState=${path.join(userDataDir, 'Local State')}，浏览器版本目录=${chromeVer || '未知'}，` +
          `进程架构=${process.arch}`);
        appBoundKey = await elevatorDecrypt(browser, cipher);
        if (appBoundKey.length !== 32) {
          appBoundErr = `解出的主密钥长度 ${appBoundKey.length} 不是 32 字节`;
          appBoundKey = null;
        }
      } catch (e) { appBoundErr = e.message; }
    } else {
      appBoundErr = 'Local State 里没有 app_bound_encrypted_key（旧版浏览器）';
    }
    // 找 Cookies 库：优先 Local State 里 last_used/last_active_profiles
    // （用户实际在用的 Profile，如 Profile 2），再按主库+-wal 最新修改排序；
    // 逐个候选试，第一个复制/校验/查询成功的用，不押注单个 Profile。
    stage = '找 Cookies 库文件';
    const prof = (localState.profile || {});
    const preferred = [prof.last_used, ...(prof.last_active_profiles || [])].filter(Boolean);
    const candidates = [];
    for (const name of fs.readdirSync(userDataDir)) {
      if (name !== 'Default' && !/^Profile /.test(name) && name !== 'Guest Profile') continue;
      const f = path.join(userDataDir, name, 'Network', 'Cookies');
      try {
        let m = fs.statSync(f).mtimeMs;
        try { m = Math.max(m, fs.statSync(f + '-wal').mtimeMs); } catch { /* 无 wal */ }
        const rank = preferred.indexOf(name);
        candidates.push({ f, name, m, rank: rank === -1 ? 99 : rank });
      } catch { /* 无 */ }
    }
    if (!candidates.length) throw new Error('没找到 Cookies 库（浏览器没装或没登录过）');
    candidates.sort((a, b) => a.rank - b.rank || b.m - a.m);
    const dbCopy = path.join(userData(), 'cookies-db-copy.sqlite');
    fs.mkdirSync(userData(), { recursive: true });
    stage = '复制 Cookies 库';
    let rows = null; let lastDbErr = ''; let readVia = '';
    // 每个候选只试一轮：直读原库（只读打开，不复制）→ 复制副本查询；
    // 首选 Profile 两路都失败再试 VSS 卷影复制。旧版 3 次循环 x 3 复制法
    // 刷屏且关键 diag 被埋（v5.0.32 改），每步结果一行日志。
    for (let i = 0; i < candidates.length && !rows; i++) {
      const cand = candidates[i];
      log(`Cookies 现读自检：试 Profile「${cand.name}」（候选 ${candidates.map((c) => c.name).join('/')}）`);
      try {
        rows = queryCookieDb(cand.f, true);
        if (!rows.length) { rows = null; throw new Error('库里没有相关 Cookies'); }
        readVia = `直读原库 ${cand.name}`;
        log(`Cookies 直读原库成功：${cand.name}，${rows.length} 条相关 Cookies`);
        break;
      } catch (e) {
        lastDbErr = `直读原库失败：${e.message}`;
        log(`Cookies 直读原库失败（${cand.name}）：${e.message}，改复制副本`);
      }
      const copyErr = await copyCookieDbSet(cand.f, dbCopy);
      if (!copyErr) {
        try {
          rows = queryCookieDb(dbCopy, false);
          if (!rows.length) { rows = null; throw new Error('副本里没有相关 Cookies'); }
          readVia = `复制副本 ${cand.name}`;
          log(`Cookies 复制副本查询成功：${cand.name}，${rows.length} 条相关 Cookies`);
          break;
        } catch (e) { lastDbErr = `副本查询失败：${e.message}`; }
      } else lastDbErr = copyErr;
      if (i === 0 && process.platform === 'win32') {
        stage = '卷影复制 Cookies 库';
        const vssErr = await vssCopyCookieSet(cand.f, dbCopy);
        if (!vssErr) {
          try {
            rows = queryCookieDb(dbCopy, false);
            if (!rows.length) { rows = null; throw new Error('卷影副本里没有相关 Cookies'); }
            readVia = `卷影副本 ${cand.name}`;
            break;
          } catch (e) { lastDbErr = `卷影副本查询失败：${e.message}`; }
        } else lastDbErr = vssErr;
        stage = '复制 Cookies 库';
      }
      if (!rows) log(`Cookies Profile「${cand.name}」没读到：${lastDbErr}`);
    }
    if (!rows) throw new Error(`${lastDbErr}（降级原有方式；` +
      '浏览器不用关，可改 Cookies「文件」导入 cookies.txt）');
    stage = '解密 Cookies';
    const cookies = [];
    let failed = 0; let v20Failed = 0;
    for (const r of rows) {
      try {
        let value = r.value || '';
        if (r.encrypted_value && r.encrypted_value.length) {
          const buf = Buffer.from(r.encrypted_value);
          const pre = buf.slice(0, 3).toString('latin1');
          // v20 用 app-bound 密钥、v10 用 DPAPI 密钥；主选失败再试另一把
          const keys = pre === 'v20' ? [appBoundKey, key] : [key, appBoundKey];
          let lastErr = null;
          for (const k of keys) {
            if (!k) continue;
            try { value = decryptCookieValue(buf, k, r.host_key); lastErr = null; break; }
            catch (e) { lastErr = e; }
          }
          if (lastErr) throw lastErr;
        }
        if (!value) continue;
        cookies.push({
          domain: r.host_key, name: r.name, value, path: r.path || '/',
          secure: !!r.is_secure, httpOnly: !!r.is_httponly,
          expirationDate: r.expires_utc && r.expires_utc !== '0'
            ? Number(BigInt(r.expires_utc) / 1000000n - 11644473600n) : 0,
        });
      } catch {
        failed++;
        const pre = r.encrypted_value ? Buffer.from(r.encrypted_value).slice(0, 3).toString('latin1') : '';
        if (pre === 'v20') v20Failed++;
      }
    }
    if (!cookies.length) {
      log(`自行读取 ${browser} Cookies：库里 ${rows.length} 条相关 Cookies，` +
        `${failed} 条解不开（其中 v20 app-bound 加密 ${v20Failed} 条）` +
        (appBoundErr ? `；app-bound 主密钥没解出：${appBoundErr}` : '') +
        '。降级原有方式；Cookies 改「文件」导入 cookies.txt，或换节点 IP');
      browserCookiesFailAt = Date.now();
      lastCookieSummary = `Cookies 现读结果：失败，卡在解密（${readVia}，库里 ${rows.length} 条，${failed} 条解不开，v20 ${v20Failed} 条${appBoundErr ? '，app-bound 主密钥没解出' : ''}）`;
      log(lastCookieSummary);
      return false;
    }
    const ckTmp = browserCookiesFile() + '.tmp';
    fs.writeFileSync(ckTmp, toNetscape(cookies), 'utf8');
    fs.renameSync(ckTmp, browserCookiesFile()); // 原子换上，下载中读到的不截断
    browserCookiesAt = Date.now();
    browserCookiesFailAt = 0;
    lastCookieSummary = `Cookies 现读结果：成功（${readVia}，${cookies.length} 条${appBoundKey ? '，含 v20 解密' : ''}）`;
    checkLoginCookies(cookies, browser);
    log(`已现读 ${browser} 登录 Cookies ${cookies.length} 条` +
      (appBoundKey ? '（含 v20 app-bound 解密）' : '') +
      (failed ? `（${failed} 条解不开已跳过，其中 v20 加密 ${v20Failed} 条` +
        (appBoundErr ? `；app-bound 主密钥没解出：${appBoundErr}` : '') + '）' : ''));
    return true;
  } catch (e) {
    browserCookiesFailAt = Date.now();
    lastCookieSummary = `Cookies 现读结果：失败，卡在${stage}：${e.message}`;
    log(`自行读取浏览器 Cookies 失败（卡在：${stage}）：${e.message}，降级原有方式`);
    log(lastCookieSummary);
    try {
      fs.mkdirSync(userData(), { recursive: true });
      fs.writeFileSync(path.join(userData(), 'cookies-last-result.txt'),
        `${new Date().toISOString()} ${lastCookieSummary}\n`, 'utf8');
    } catch { /* best effort */ }
    return false;
  }
}

async function extract(urls, limit, mode, force, opts = {}) {
  // 整体硬上限：准备阶段（引擎/代理/Cookies）任一步卡住也不能无限等，
  // 超时按失败返回，界面转失败走自动重试（v5.0.27）。
  return Promise.race([
    extractInner(urls, limit, mode, force, opts),
    new Promise((resolve) => setTimeout(() => {
      log('提取整体超时（准备或解析卡住），按失败处理走自动重试');
      resolve({ rows: [], errors: ['解析超时（网络不通或被限流），确认代理/TUN 开着，等自动重试'] });
    }, (mode === 'home' ? 30 * 60 : 90) * 1000)),
  ]);
}
async function extractInner(urls, limit, mode, force, opts = {}) {
  await ensureEngine();
  await detectProxy(false);
  await prepareBrowserCookies();
  urls = dedupeUrls(urls); // 同一批重复链接自动去重，只留一条
  const key = `${mode}|${limit}|${urls.join('\n')}`;
  const hit = extractCache.get(key);
  // force=自动重试时绕过缓存，真去重新解析（不然重试只会秒回同样的失败）
  if (!force && hit && Date.now() - hit.at < 10 * 60 * 1000) {
    return { rows: markAlreadyDownloaded(dedupeRows(hit.rows)), errors: hit.errors, cached: true };
  }
  for (const u of urls) extractJobs.set(u, { cancelled: false });
  const rows = []; const errors = [];
  const t0 = Date.now();
  let done = 0;
  const queue = [...urls];
  async function worker() {
    while (queue.length) {
      const url = queue.shift();
      if (isCancelled(url)) { done++; continue; }
      const ukey = `${mode}|${limit}|${url}`;
      const uhit = urlCache.get(ukey);
      if (!force && uhit && Date.now() - uhit.at < 10 * 60 * 1000) {
        rows.push(...uhit.rows);
        send('extract:row', { sourceUrl: url, rows: uhit.rows });
        done++;
        send('extract:progress', { done, total: urls.length, elapsed: Math.round((Date.now() - t0) / 1000) });
        continue;
      }
      if (mode !== 'home' && !opts.useSourceCookies) {
        const direct = await extractTiktokDirect(url);
        if (direct && !isCancelled(url)) {
          done++;
          const r = markAlreadyDownloaded(dedupeRows(cleanFastRows(toRows(direct, url))));
          rows.push(...r);
          urlCache.set(ukey, { rows: r, at: Date.now() });
          send('extract:row', { sourceUrl: url, rows: r });
          send('extract:progress', { done, total: urls.length, elapsed: Math.round((Date.now() - t0) / 1000) });
          r.forEach((row) => prefetchInfo(row.url));
          continue;
        }
      }
      // 主页流式提取（v5.0.16）：-j 每条一行 JSON，边提取边逐条发给界面，
      // 不等全部提完；limit=0 是全部，不加 --playlist-end。
      const streamed = []; const seenStream = new Set(); const tabEntries = [];
      const onLine = mode === 'home' ? (line) => {
        let entry; try { entry = JSON.parse(line); } catch { return; }
        if (isTabEntry(entry)) { tabEntries.push(entry); return; }
        const row = toRows(entry, url)[0];
        if (!row || seenStream.has(row.url)) return;
        if (limit > 0 && streamed.length >= limit) return;
        seenStream.add(row.url);
        const marked = markAlreadyDownloaded([row])[0];
        streamed.push(marked);
        send('extract:row', { sourceUrl: url, rows: [marked] });
        if (streamed.length % 10 === 0) {
          send('extract:progress', { done, total: urls.length, rows: streamed.length,
            elapsed: Math.round((Date.now() - t0) / 1000) });
        }
      } : null;
      const base = mode === 'home'
        ? ['-j', '--flat-playlist', '--no-warnings', '--ignore-errors',
           ...(limit > 0 ? ['--playlist-end', String(limit)] : []), ...NET_ARGS]
        : [...fieldPrintArgs(), '--no-playlist', '--no-warnings', '--ignore-errors', ...NET_ARGS];
      const fetchUrl = mode === 'home' ? normalizeHomeUrl(url) : url;
      if (fetchUrl !== url) extractJobs.set(fetchUrl, extractJobs.get(url) || { cancelled: false });
      let { parsed, err, cancelled, cookieBlocked } = await extractWithFallback(fetchUrl, base, mode !== 'home',
        onLine ? { ...opts, onLine } : opts);
      // 频道根链接只返回标签页条目时，进 Videos 标签再流式展开一次
      if (mode === 'home' && !streamed.length && tabEntries.length) {
        const tab = tabEntries.find((t) => /\/videos\/?$/.test(String(t.webpage_url || t.url || '').split('?')[0])) || tabEntries[0];
        const tabUrl = tab.webpage_url || tab.url;
        if (tabUrl) {
          extractJobs.set(tabUrl, extractJobs.get(url) || { cancelled: false });
          const r2 = await extractWithFallback(tabUrl, base, false, { ...opts, onLine });
          if (r2.parsed) { parsed = r2.parsed; err = r2.err; }
        }
      }
      done++;
      send('extract:progress', { done, total: urls.length, elapsed: Math.round((Date.now() - t0) / 1000) });
      if (cancelled || isCancelled(url)) continue;
      if (parsed || streamed.length) {
        let r = streamed.length ? streamed
          : markAlreadyDownloaded(dedupeRows(cleanFastRows(toRows(parsed, url))));
        if (mode === 'home' && !streamed.length) {
          r = r.filter((row) => !isTabEntry(row));
          if (limit > 0) r = r.slice(0, limit);
        }
        rows.push(...r);
        urlCache.set(ukey, { rows: r, at: Date.now() });
        if (!streamed.length) send('extract:row', { sourceUrl: url, rows: r });
        if (mode !== 'home') r.forEach((row) => prefetchInfo(row.url));
      } else {
        const fe = friendlyError(err);
        errors.push(fe);
        // Cookie 库被 Chrome 锁且视频需登录：原样自动重试只会再失败，不排重试
        send('extract:error', { sourceUrl: url, error: fe, noRetry: !!cookieBlocked });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, worker));
  const uniqRows = markAlreadyDownloaded(dedupeRows(rows));
  extractCache.set(key, { rows: uniqRows, errors, at: Date.now() });
  if (mode === 'home') enrichRows(uniqRows);
  return { rows: uniqRows, errors };
}

async function enrichRows(rows) {
  const seq = ++enrichSeq;
  const missing = rows.filter((r) => r.views == null || !r.uploadDate).slice(0, 500); // 全部提取时只补前500条，防后台解析风暴
  const queue = [...missing];
  async function worker() {
    while (queue.length) {
      if (seq !== enrichSeq) return;
      const row = queue.shift();
      const { parsed } = await extractWithFallback(row.url,
        [...fieldPrintArgs(), '--no-playlist', '--no-warnings', '--ignore-errors', ...NET_ARGS], true);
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
      prefetchInfo(row.url);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, missing.length || 1) }, worker));
}

// ---------- download ----------
function download(links, mode, limit, _opts = {}) {
  return new Promise(async (resolve) => {
    links = dedupeUrls(mode === 'home' ? links.map(normalizeHomeUrl) : links);
    const jobKey = links[0] || '';
    // 重复启动同条目不报冲突：旧 job（尤其清空/删除后没释放的）直接杀掉释放，新任务接管。
    for (const [k, old] of [...downloadJobs]) {
      if (k === jobKey || urlKey(k) === urlKey(jobKey)) {
        old.stopped = true;
        if (old.watchdog) clearInterval(old.watchdog);
        if (old.proc) killTree(old.proc);
        downloadJobs.delete(k);
        log('同条目旧下载任务已停止释放，重新开始：' + jobKey);
      }
    }
    if (!links.length) return resolve({ ok: false, error: '没有要下载的链接' });
    // 先登记 job 再做准备（引擎/Cookies 要等几秒）：这期间用户删条目/暂停，
    // stopDownload 能找到 job 标 stopped，准备完检查到就不再 spawn，防孤儿下载。
    const job = { url: jobKey, proc: null, stopped: false, sawError: false, skipped: false,
      lastError: '', startedAt: Date.now(), completed: false, stalled: false, merging: false,
      lastActivity: Date.now(), lastDestination: null, watchdog: null };
    downloadJobs.set(jobKey, job);
    const abortIfStopped = () => {
      if (!job.stopped) return false;
      downloadJobs.delete(jobKey);
      status('已停止'); log('==== 已停止（条目已删除/暂停，未启动下载）====');
      resolve({ ok: false, stopped: true, error: '已停止' });
      return true;
    };
    let p;
    try { p = await ensureEngine(); } catch (e) {
      downloadJobs.delete(jobKey);
      return resolve({ ok: false, error: `引擎下载失败：${e.message}。请确认 v2rayN 开着（TUN 模式）能连 GitHub。` });
    }
    if (abortIfStopped()) return;
    await detectProxy(false);
    await prepareBrowserCookies();
    if (abortIfStopped()) return;
    // 保存文件夹可能是移动硬盘/网络盘：同步 mkdir 卡住会冻住主进程、看门狗永不触发，
    // 改异步 + 10 秒超时，失败也继续（yt-dlp 自己会报错进日志）。
    try {
      await Promise.race([
        fs.promises.mkdir(settings.outputDir, { recursive: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('创建保存文件夹超时')), 10000)),
      ]);
    } catch (e) { log('保存文件夹准备异常（继续下载）：' + e.message); }
    if (abortIfStopped()) return;
    const batchFile = path.join(userData(),
      'links_' + require('crypto').createHash('sha1').update(jobKey).digest('hex').slice(0, 12) + '.txt');
    fs.writeFileSync(batchFile, links.join('\n'), 'utf8');
    const height = settings.maxHeight || '1080';
    // 单条下载复用 info json 缓存直接断点续传，暂停继续不重新解析（v5.0.28）。
    // 没缓存（直接下载/预取没跑完）先解析一次备好缓存再下，之后暂停继续都复用；
    // 预取失败不挡路，退回 yt-dlp 自己解析下载。
    let infoFile = null;
    if (links.length === 1 && mode !== 'home') {
      infoFile = freshInfoFile(links[0]);
      if (!infoFile) {
        send('download:stage', { url: jobKey, stage: '解析中' });
        status('解析中...');
        await prefetchInfo(links[0], _opts);
        if (abortIfStopped()) return;
        infoFile = freshInfoFile(links[0]);
      }
      if (infoFile) log('复用已解析缓存，断点续传，不重新解析：' + jobKey);
    }
    const useAria2 = !!(settings.aria2 && !_opts.noAria2 && fs.existsSync(p.aria2c));
    job.useAria2 = useAria2;
    send('download:stage', { url: jobKey, stage: infoFile ? '断点续传' : '解析中' });
    status(infoFile ? '断点续传...' : '解析中...');
    const args = [
      '--ffmpeg-location', p.bin,
      '-f', `bv*[height<=${height}][ext=mp4]+ba[ext=m4a]/b[height<=${height}][ext=mp4]/bv*[height<=${height}]+ba/b`,
      '--merge-output-format', settings.format || 'mp4',
      '-o', path.join(settings.outputDir, '%(uploader)s - %(title).80B [%(id)s].%(ext)s'),
      '--embed-thumbnail',
      '--concurrent-fragments', String(settings.fragments || 8),
      ...(settings.downloadCover ? ['--write-thumbnail'] : []),
      ...(settings.downloadSubs ? ['--write-subs', '--write-auto-subs',
        '--sub-langs', (settings.subLangs || 'en,zh-Hans').trim() || 'en,zh-Hans',
        '--convert-subs', 'srt'] : []),
      ...(settings.speedLimit && !useAria2 ? ['--limit-rate', settings.speedLimit] : []),
      ...(useAria2 ? ['--downloader', 'aria2c',
        '--downloader-args',
        `aria2c:-x 16 -s 16 -k 1M --summary-interval=1 --console-log-level=notice` +
        (settings.speedLimit ? ` --max-download-limit=${settings.speedLimit}` : '')] : []),
      '--continue', // 断点续传：失败重试复用 .part 进度文件，不从头下
      '--socket-timeout', '30', '--retries', '3', '--fragment-retries', '5',
      '--extractor-retries', '2', '--ignore-errors',
      // 重新下载时绕过已下载记录并覆盖旧文件，否则 yt-dlp 直接跳过
      ...(_opts.forceRedownload ? ['--force-overwrites'] : ['--download-archive', archiveFile()]),
      '--no-mtime', '--progress', '--newline',
      // 先无 Cookies 下载；错误像需要登录才带 Cookies（见 close 里的降级/升级链）
      ...commonArgs(_opts.withCookies === true || !!_opts.useSourceCookies, _opts),
    ];
    if (mode === 'home' && limit > 0) args.push('--playlist-end', String(limit)); // 0=全部
    if (infoFile) args.push('--load-info-json', infoFile);
    else args.push('-a', batchFile);
    log(`==== 开始下载 ${links.length} 条 ====`);
    status('下载中...');
    const proc = spawn(p.ytDlp, args, { windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    job.proc = proc;
    const dlSpawnAt = Date.now();
    log(`下载进程已启动：${jobKey}`);
    // 卡死看门狗：90 秒没有任何输出（速度为 0/连接挂住）判定卡死，杀掉走自动重试；
    // 合并阶段本来就安静，阈值放宽到 300 秒，免得误杀大文件合并。
    job.watchdog = setInterval(() => {
      if (job.stopped) return;
      // 解析阶段绝对上限：spawn 后 120 秒还没开始下文件（无 Destination/进度），
      // 不管有没有零星输出都判定卡死杀掉重试（v5.0.27，防一直「解析中」）。
      if (!job.merging && !job.lastDestination && !job.completed &&
          Date.now() - dlSpawnAt > 120000) {
        job.stalled = true; job.sawError = true; job.lastError = 'LANGCHI_TIMEOUT';
        log('解析阶段超过 120 秒还没开始下载，判定卡死，杀掉进程等自动重试...');
        clearInterval(job.watchdog); killTree(proc); return;
      }
      const limit = job.merging ? 300000 : 90000;
      if (Date.now() - job.lastActivity > limit) {
        job.stalled = true; job.sawError = true; job.lastError = 'LANGCHI_STALL';
        log('下载长时间无进度，判定卡死，杀掉进程等自动重试...');
        clearInterval(job.watchdog); killTree(proc);
      }
    }, 5000);
    let buf = '';
    const onData = (d) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) if (line.trim()) handleDlLine(line, job);
    };
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (e) => {
      if (downloadJobs.get(jobKey) === job) downloadJobs.delete(jobKey);
      if (job.watchdog) clearInterval(job.watchdog);
      send('download:done', { url: jobKey, stopped: false, error: e.message });
      resolve({ ok: false, error: e.message });
    });
    proc.on('close', async (code) => {
      if (downloadJobs.get(jobKey) === job) downloadJobs.delete(jobKey);
      if (job.watchdog) clearInterval(job.watchdog);
      const stopped = job.stopped, dlStalled = job.stalled, dlSkipped = job.skipped,
        dlSawError = job.sawError, dlLastError = job.lastError, dlCompleted = job.completed,
        dlStartedAt = job.startedAt;
      // Aria2 失败回退内置下载一次（进度/分片兼容问题不拖死任务）
      if (!stopped && !dlSkipped && job.useAria2 && (code !== 0 || (dlSawError && !dlCompleted))) {
        log('Aria2 下载失败，回退内置下载重试...');
        const r = await download(links, mode, limit, { ..._opts, noAria2: true });
        return resolve(r);
      }
      // Cookies 链：无 Cookies 失败且像需要登录 -> 带 Cookies 重试一次；
      // 带 Cookies 读不到 Cookie 库 -> 降级无 Cookies，不判失败（公开视频直接能下）。
      if (!stopped && !dlStalled && !dlSkipped && dlSawError && hasCookies()) {
        if (_opts.withCookies && isCookieDbError(dlLastError) && !_opts.cookieDowngraded) {
          logCookieHint();
          const r = await download(links, mode, limit,
            { ..._opts, withCookies: false, cookieDowngraded: true, cookieBlocked: true });
          return resolve(r);
        }
        if (!_opts.withCookies && !_opts.triedCookies && needsLoginError(dlLastError)) {
          log('平台要求登录验证，带 Cookies 重试...');
          const r = await download(links, mode, limit,
            { ..._opts, withCookies: true, triedCookies: true });
          return resolve(r);
        }
      }
      if (!stopped && !dlStalled && !dlCompleted && infoFile && !_opts.infoRetried &&
          !needsLoginError(job.errorText || dlLastError) &&
          isStaleInfoError(job.errorText || dlLastError)) {
        // 缓存里的下载直链失效（403 等）：删缓存重新解析一次再下（每条任务只重解析一次）
        try { fs.rmSync(infoFile, { force: true }); } catch { /* ignore */ }
        log('缓存下载链接已失效，重新解析一次再继续下载...');
        const r = await download(links, mode, limit, { ..._opts, infoRetried: true });
        return resolve(r);
      }
      let fileInfo = null;
      if (job.lastDestination) {
        // 合并后扩展名可能变，按同名不同扩展找实际文件
        const dir = path.dirname(job.lastDestination);
        const base = path.basename(job.lastDestination).replace(/\.[^.]+$/, '');
        try {
          const hit = fs.readdirSync(dir).find((f) =>
            f.replace(/\.[^.]+$/, '') === base && !f.endsWith('.part'));
          if (hit) {
            const full = path.join(dir, hit);
            const st = fs.statSync(full);
            // 只认本次下载期间写出的文件；同名旧文件不能当成功证据（失败误标已完成）
            if (st.mtimeMs >= dlStartedAt - 2000 && st.size > 0) {
              fileInfo = { path: full, size: st.size,
                           ext: path.extname(hit).slice(1).toUpperCase() };
            }
          }
        } catch { /* ignore */ }
      }
      job.lastDestination = null;
      // 失败判定：退出码非 0，或出现 ERROR 且没下到文件（已下过跳过不算失败）。
      // 手动停止（暂停/删除）不算失败，不触发自动重试。
      const cleanSkip = dlSkipped && !dlSawError && code === 0;
      const failed = !stopped && !cleanSkip &&
        (code !== 0 || (dlSawError && !dlCompleted) || (!fileInfo && !dlCompleted));
      if (stopped) { status('已停止'); log('==== 已停止 ===='); }
      else if (cleanSkip) { status('已下载过，跳过'); log('==== 已下载过，跳过 ===='); }
      else if (failed) { status('下载失败'); log('==== 下载失败 ===='); }
      else { status(`完成。文件在 ${settings.outputDir}`); log('==== 完成 ===='); }
      // 已降级无 Cookies 仍因需登录+Cookie 库被锁失败：自动重试原样只会再失败
      const cookieBlocked = failed && (isCookieDbError(dlLastError) ||
        (_opts.cookieBlocked && needsLoginError(dlLastError)));
      const error = failed
        ? friendlyError(cookieBlocked ? 'Could not copy Chrome cookie database' : dlLastError)
        : null;
      const noRetry = cookieBlocked;
      if (noRetry) logCookieHint();
      send('download:done', { url: jobKey, stopped, fileInfo, error });
      resolve(failed ? { ok: false, error, noRetry } : { ok: true, skipped: cleanSkip });
    });
  });
}

function handleDlLine(line, job) {
  job.lastActivity = Date.now();
  if (/Merging formats|Embedding thumbnail|Post-process/.test(line)) job.merging = true;
  if (/Extracting URL|Downloading (webpage|player|m3u8|api)/.test(line)) {
    send('download:stage', { url: job.url, stage: '解析中' }); return;
  }
  if (/\[info\]|Downloading 1 format|Merging formats/.test(line)) {
    send('download:stage', { url: job.url, stage: '连接中' });
  }
  let m = line.match(/\[download\]\s+Destination:\s+(.+)$/);
  if (m) send('download:stage', { url: job.url, stage: '连接中' });
  if (m) { job.lastDestination = m[1].trim(); send('download:destination', { url: job.url, path: job.lastDestination }); log(line); return; }
  // 进度行速度可能是 "Unknown B/s"（两个词）或 "1.23MiB/s"，ETA 也可能是 Unknown，
  // 旧正则只认单个词速度，整行匹配失败只进日志，条目进度条不动（v5.0.18 修）。
  // Aria2 进度行：[#abc123 10MiB/100MiB(10%) CN:16 DL:5.2MiB ETA:17s]
  m = line.match(/\(\s*([\d.]+)%\)[^\]]*DL:([\d.]+\s*[KMGT]?i?B)/i);
  if (m && /CN:|DL:/.test(line)) {
    const etaM = line.match(/ETA:([0-9hms]+)/i);
    if (Number(m[1]) >= 100) job.completed = true;
    send('download:stage', { url: job.url, stage: '下载中' });
    send('download:progress', { url: job.url, pct: m[1],
      speed: m[2].replace(/\s+/g, '') + '/s', eta: etaM ? etaM[1] : '', size: '' });
    return;
  }
  m = line.match(/\[download\]\s+([\d.]+)%\s+of\s+~?\s*(\S+)(?:\s+at\s+(.+?)\s+ETA\s+(\S+))?/);
  if (m) {
    const speed = (m[3] || '').trim();
    const eta = (m[4] || '').trim();
    if (Number(m[1]) >= 100) job.completed = true;
    send('download:stage', { url: job.url, stage: '下载中' });
    send('download:progress', { url: job.url, pct: m[1],
      speed: /^Unknown/i.test(speed) ? '' : speed,
      eta: /^Unknown/i.test(eta) ? '' : eta, size: m[2] });
    return;
  }
  if (/has already been downloaded|already been recorded in the archive/.test(line)) {
    job.skipped = true; send('download:skipped', { url: job.url }); log('已下载过，跳过：' + line); return;
  }
  if (/\[download\]\s+100%|Merging formats into/.test(line)) {
    job.completed = true; job.sawError = false; // 内部重试救回来了，不算失败
  }
  if (/ERROR/.test(line)) {
    job.sawError = true; job.lastError = line; job.skipped = false; // 跳过后又报错不算跳过
    job.errorText = ((job.errorText || '') + '\n' + line).slice(-4000); // 攒错误全文判直链失效
    send('download:error-line', { url: job.url, line }); log(line); return;
  }
  log(line);
}

function stopDownload(url) {
  // 清空/删除/停止必须杀干净并立即释放占用：旧版只标 stopped 等进程 close 才删，
  // 进程卡住/准备阶段卡住时 job 一直占着，重新提取报「这条正在下载中」（v5.0.27）。
  // url 形式可能不同（watch/youtu.be），按视频 ID 匹配一并停。
  let n = 0;
  for (const [k, job] of [...downloadJobs]) {
    if (url && k !== url && urlKey(k) !== urlKey(url)) continue;
    job.stopped = true;
    if (job.watchdog) clearInterval(job.watchdog);
    if (job.proc) killTree(job.proc);
    downloadJobs.delete(k);
    n++;
  }
  if (n) log(`已停止并释放 ${n} 个下载任务${url ? '：' + url : ''}`);
  return { ok: true, stopped: n };
}

async function updateEngine() {
  await ensureEngine();
  log('==== 更新内核 ====');
  const { out, err } = await runYtDlp(['-U'], null, 180000);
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
  if (downloadJobs.size) return { ok: false, error: '正在下载视频，等下载完成或先停止，再更新软件。' };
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
    stopAllJobs(); setTimeout(() => { app.relaunch(); app.exit(0); }, 600);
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
  win.on('close', (e) => {
    if (settings.closeToTray && !app._quitting) {
      e.preventDefault();
      win.hide();
    }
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
      { label: '退出', click: () => { app._quitting = true; app.quit(); } },
    ]));
    tray.on('click', () => { if (win) { win.show(); win.focus(); } });
  } catch { /* tray optional */ }
});
app.on('window-all-closed', () => { if (!settings || !settings.closeToTray) app.quit(); });
// 退出/更新重启前杀掉所有下载/解析子进程，防 yt-dlp 成孤儿在后台继续下（列表已没了还在下）
function stopAllJobs() {
  for (const job of downloadJobs.values()) {
    job.stopped = true;
    if (job.watchdog) clearInterval(job.watchdog);
    if (job.proc) killTree(job.proc);
  }
  downloadJobs.clear();
  for (const job of extractJobs.values()) { job.cancelled = true; if (job.proc) killTree(job.proc); }
  extractJobs.clear();
}
app.on('before-quit', stopAllJobs);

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
ipcMain.handle('cookies:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 cookies.txt（浏览器扩展导出的 Netscape 格式）',
    properties: ['openFile'],
    filters: [{ name: 'Cookies 文件', extensions: ['txt'] }, { name: '所有文件', extensions: ['*'] }],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const file = r.filePaths[0];
  let warning = '';
  try {
    const head = fs.readFileSync(file, 'utf8').slice(0, 4096);
    const looksNetscape = /Netscape HTTP Cookie File/i.test(head) ||
      head.split(/\r?\n/).some((l) => l && !l.startsWith('#') && l.split('\t').length >= 7);
    if (!looksNetscape) {
      warning = '这个文件看起来不是 Netscape 格式 cookies.txt（扩展导出的那种），可能下不了需登录视频。已先选上，不行就重新导出。';
    }
  } catch { warning = '这个文件读不了，换个 cookies.txt 试试。'; }
  return { path: file, warning };
});
// 条目右键菜单（v5.0.29 CR 式「打开来源网页」）：用系统默认浏览器
// 打开该视频源地址，用户在 Chrome 登录/刷新后回软件点继续/重试，
// 下载时现读最新 Cookies。不再用内置登录窗口捕获那套。
ipcMain.handle('task:menu', (_e, url) => {
  const menu = Menu.buildFromTemplate([
    { label: '打开来源网页', click: () => {
        if (/^https?:\/\//i.test(String(url || ''))) {
          shell.openExternal(url);
          log('已在浏览器打开来源网页：在 Chrome 登录/刷新该视频后，回软件点继续/重试即可（现读最新 Cookies）');
        }
      } },
    { label: '重新下载', click: () => send('task:redownload', url) },
    { label: '复制链接', click: () => clipboard.writeText(String(url || '')) },
    { label: '打开保存文件夹', click: () => {
        fs.mkdirSync(settings.outputDir, { recursive: true });
        shell.openPath(settings.outputDir);
      } },
    { type: 'separator' },
    { label: '删除', click: () => send('task:delete', url) },
  ]);
  menu.popup({ window: win });
  return { ok: true };
});
ipcMain.handle('folder:open', () => {
  fs.mkdirSync(settings.outputDir, { recursive: true });
  shell.openPath(settings.outputDir);
});
ipcMain.handle('extract', async (_e, { urls, limit, mode, force, opts }) => {
  try { return { ok: true, ...(await extract(urls, limit ?? 0, mode || 'link', !!force, opts || {})) }; }
  catch (e) { return { ok: false, error: `引擎下载失败：${e.message}。请确认 v2rayN 开着（TUN 模式）能连 GitHub。` }; }
});
ipcMain.handle('download:start', (_e, { links, mode, limit, opts }) => download(links, mode, limit, opts || {}));
ipcMain.handle('download:stop', (_e, url) => stopDownload(url));
ipcMain.handle('download:list', () => [...downloadJobs.keys()]);
ipcMain.handle('extract:cancel', (_e, url) => {
  let n = 0;
  for (const [k, job] of [...extractJobs]) {
    if (url && k !== url && urlKey(k) !== urlKey(url)) continue;
    job.cancelled = true;
    if (job.proc) killTree(job.proc);
    extractJobs.delete(k);
    n++;
  }
  if (n) log(`已取消并释放 ${n} 个解析任务${url ? '：' + url : ''}`);
  return { ok: true, stopped: n };
});
ipcMain.handle('clipboard:read', () => clipboard.readText());
ipcMain.handle('engine:update', async () => {
  try { return await updateEngine(); }
  catch (e) { return { ok: false, error: `引擎下载失败：${e.message}` }; }
});
ipcMain.handle('update:check', (_e, manual) => checkForUpdate(manual));
ipcMain.handle('update:apply', () => applyPendingUpdate());
ipcMain.handle('proxy:detect', () => detectProxy(true));
ipcMain.handle('proxy:test-youtube', () => testYoutube());
ipcMain.handle('power:action', (_e, action) => {
  if (action === 'quit') { app._quitting = true; stopAllJobs(); setTimeout(() => app.quit(), 300); return { ok: true }; }
  if (process.platform !== 'win32') return { ok: false, error: '仅 Windows 支持' };
  if (action === 'shutdown') spawn('shutdown.exe', ['/s', '/t', '0'], { windowsHide: true });
  else if (action === 'sleep') {
    spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0', '1', '0'], { windowsHide: true });
  } else return { ok: false, error: '未知动作' };
  return { ok: true };
});
ipcMain.on('window:minimize', () => win && win.minimize());
ipcMain.on('window:maximize', () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize(); else win.maximize();
});
ipcMain.on('window:close', () => win && win.close());
