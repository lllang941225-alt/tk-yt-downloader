'use strict';
const $ = (id) => document.getElementById(id);
const THEMES = [
  ['macos', 'macOS 毛玻璃', 'linear-gradient(135deg,#0071e3,#409cff)'],
  ['lavender', '薰衣草云朵', 'linear-gradient(135deg,#a78bfa,#f9a8d4)'],
  ['strawberry', '草莓奶油', 'linear-gradient(135deg,#fb7185,#fda4af)'],
  ['matcha', '抹茶奶油', 'linear-gradient(135deg,#65a30d,#a3e635)'],
  ['honey', '蜂蜜黄油', 'linear-gradient(135deg,#f59e0b,#fbbf24)'],
  ['latte', '咖啡拿铁', 'linear-gradient(135deg,#92400e,#d6a05a)'],
];
let settings = {};
let mode = 'link';
let tasks = [];
let tab = 'active';
let queueRunning = false;
const activeDownloads = new Set(); // 并发下载中的任务（v5.0.14）
let lastClipboard = '';
let extractAutoDownload = false; // 主页直接下载：提取出条目就逐条进队列
function isHomeUrl(u) {
  try {
    const x = new URL(u);
    if (x.hostname.endsWith('youtube.com'))
      return /^\/@[^/]+(\/(videos|shorts|streams|playlists))?\/?$/.test(x.pathname) ||
        /^\/(channel|c|user)\/[^/]+/.test(x.pathname);
    if (x.hostname.endsWith('tiktok.com')) return /^\/@[^/]+\/?$/.test(x.pathname);
  } catch { /* ignore */ }
  return false;
}

// 重复链接判定（v5.0.7）：同视频不同链接形式算同一条——
// youtu.be / youtube.com/watch / shorts / live、带 si 等跟踪参数、TikTok /video/<id>。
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
function taskKey(t) {
  return t.id && t.platform ? `${t.platform}:${t.id}`.toLowerCase() : urlKey(t.url);
}
function findTask(row) {
  const k = taskKey(row); const uk = urlKey(row.url);
  return tasks.find((t) => t.url === row.url || taskKey(t) === k || urlKey(t.url) === uk);
}
// 把链接分成：新链接 / 已在下载中列表 / 已在已完成页签（done/skipped）。
// 修复 v5.0.9 bug：已完成条目在「下载中」页签看不见，却只报「已在列表中」，
// 用户以为没添加。现在说清在哪，并自动切到对应页签让条目露出来。
function partitionExisting(urls) {
  const fresh = []; const activeDup = []; const doneDup = [];
  for (const u of urls) {
    const t = findTask({ url: u });
    if (!t || t.state === 'failed') fresh.push(u);
    else if (t.state === 'done' || t.state === 'skipped') doneDup.push(t);
    else activeDup.push(t);
  }
  return { fresh, activeDup, doneDup };
}
let highlightUrls = new Set();
function reportDuplicates(activeDup, doneDup, hasFresh) {
  if (activeDup.length) {
    writeLog(`重复链接 ${activeDup.length} 条已在「下载中」列表里，未重复添加`);
  }
  if (doneDup.length) {
    // 用户定：重复的可以下载。已下载过的不拦截，重新添加进下载中列表重下。
    writeLog(`重复链接 ${doneDup.length} 条已下载过，按要求重新添加下载（绕过已下载记录）`);
  }
  if (!hasFresh && activeDup.length && !doneDup.length) {
    tab = 'active';
    $('txtSearch').value = '';
    highlightUrls = new Set(activeDup.map((t) => t.url));
    setStatus(`${activeDup.length} 条已在「下载中」列表里，未重复添加`);
    renderTasks();
    setTimeout(() => { highlightUrls.clear(); renderTasks(); }, 3000);
  }
}
// 已完成条目重新添加：移回下载中、绕过 archive 真重下（不新建同 URL 双条目，
// 免得勾选/删除/进度按 URL 找条目时串台）。
function readdDoneTasks(doneDup) {
  for (const t of doneDup) {
    clearRetryTimer(t);
    t.retryCount = 0;
    t.forceRedownload = true;
    t.pct = 0;
    t.state = 'parsing';
    t.parseStartedAt = Date.now();
  }
  if (doneDup.length) { tab = 'active'; $('txtSearch').value = ''; }
}
function dedupeUrls(urls) {
  const seen = new Set(); const out = []; let dup = 0;
  for (const u of urls) {
    const k = urlKey(u);
    if (seen.has(k)) { dup++; continue; }
    seen.add(k); out.push(u);
  }
  return { urls: out, dup };
}
// 主页模式：YouTube 频道根链接（@handle / channel / c / user）自动补 /videos，
// 不然 flat-playlist 只返回标签页，列表里就是一整条频道链接（v5.0.14 修）。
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
function extractUrls(text) {
  if (!text) return [];
  const found = text.match(/https?:\/\/[^\s"'<>。；，、）】]+/g) || [];
  return dedupeUrls(found.map((u) => u.replace(/[.,)\]};]+$/, ''))).urls;
}
function fmtDuration(s) {
  if (s == null || s <= 0) return '-';
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`;
}
function fmtViews(v) {
  if (v == null) return '-';
  if (v >= 1e8) return (v / 1e8).toFixed(1) + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + '万';
  return String(v);
}
function fmtSize(b) {
  if (!b) return '-';
  if (b >= 1e9) return (b / 1e9).toFixed(2) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(2) + ' MB';
  if (b >= 1e3) return (b / 1e3).toFixed(1) + ' KB';
  return b + ' B';
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function setStatus(t) { $('statusText').textContent = t; }
function writeLog(t) {
  const el = $('log');
  el.textContent += t + '\n';
  el.scrollTop = el.scrollHeight;
}
async function save(patch) { settings = await window.api.saveSettings(patch); }
function collectSettings() {
  return {
    outputDir: $('txtOut').value.trim() || 'E:\\VideoDownloaded',
    maxHeight: $('cmbQuality').value,
    format: $('cmbFormat').value,
    fragments: Math.max(1, Math.min(16, Number($('numFrag').value) || 4)),
    concurrentDownloads: Math.max(1, Math.min(10, Number($('numConcurrent').value) || 3)),
    proxy: $('txtProxy').value.trim(),
    proxyMode: (document.querySelector('input[name=proxyMode]:checked') || {}).value || 'auto',
    cookiesAuto: $('chkCookiesAuto').checked,
    chromeFirst: $('chkChromeFirst').checked,
    aria2: $('chkAria2').checked,
    speedLimit: $('cmbSpeedLimit').value,
    downloadCover: $('chkCover').checked,
    downloadSubs: $('chkSubs').checked,
    subLangs: $('txtSubLangs').value.trim() || 'en,zh-Hans',
    autoStartUnfinished: $('chkAutoStartUnfinished').checked,
    autoStartAdded: $('chkAutoStartAdded').checked,
    afterAll: $('cmbAfterAll').value,
    notifyDone: $('chkNotifyDone').checked,
    soundDone: $('chkSoundDone').checked,
    closeToTray: $('chkCloseTray').checked,
    cookiesBrowser: $('cmbCookies').value,
    cookiesFile: $('txtCookiesFile').value.trim(),
    autoUpdate: $('chkAutoUpdate').checked,
    retryEnabled: $('chkRetry').checked,
    retryIntervalSec: Math.max(1, Math.min(600, Number($('numRetryInterval').value) || 60)),
    retryMax: Math.max(0, Math.min(99,
      $('numRetryMax').value === '' ? 3 : Math.floor(Number($('numRetryMax').value) || 0))),
    watchClipboard: $('chkClipboard').checked,
    mode, limit: Number($('cmbLimit').value) || 0, limitSet: true, // 0=全部
    links: $('txtLinks').value,
  };
}
let saveTimer = null;
function queueSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save(collectSettings()), 400);
}
function applyTheme(name) {
  document.documentElement.dataset.uiTheme = name;
  document.querySelectorAll('.tdot').forEach((d) =>
    d.classList.toggle('on', d.dataset.theme === name));
}
function setMode(m) {
  mode = m;
  $('modeLink').classList.toggle('on', m === 'link');
  $('modeHome').classList.toggle('on', m === 'home');
  $('limitRow').style.display = m === 'home' ? 'flex' : 'none';
  $('filterRow').style.display = m === 'home' ? 'flex' : 'none';
  if (m === 'home') {
    $('linksTitle').textContent = '主页 / 播放列表链接（贴一个主页或播放列表链接）';
    $('extractHint').textContent = '点「提取」列出条目，可按浏览量/时间排序、按时间范围筛选，勾选后批量下载';
  } else {
    $('linksTitle').textContent = '视频链接（一行一条，分享整段文字直接粘）';
    $('extractHint').textContent = '先点「提取」看标题/封面，确认没贴错再下；赶时间也可以直接下载';
  }
  renderTasks();
  queueSave();
}

const STATE_TEXT = { parsing: '解析中', waiting: '待下载', downloading: '下载中',
  paused: '已暂停', done: '已完成', failed: '失败', skipped: '已下载过，跳过' };

// ---- 失败自动重试（下载+解析，间隔/次数走设置；暂停/取消/删除不重试）----
function retryCfg() {
  const s = collectSettings();
  return { enabled: s.retryEnabled, interval: s.retryIntervalSec, max: s.retryMax };
}
function clearRetryTimer(t) {
  if (t.retryTimer) { clearInterval(t.retryTimer); t.retryTimer = null; }
  t.retryCountdown = 0;
}
// kind: 'download' | 'parse'。返回是否已排上自动重试。
function scheduleRetry(t, kind) {
  clearRetryTimer(t);
  const cfg = retryCfg();
  t.retryCount = t.retryCount || 0;
  if (!cfg.enabled) return false;
  if (cfg.max > 0 && t.retryCount >= cfg.max) {
    writeLog(`已重试 ${t.retryCount} 次仍失败，不再自动重试：${t.title}`);
    return false;
  }
  t.state = 'failed';
  t.retryKind = kind;
  t.retryCountdown = cfg.interval;
  writeLog(`失败，${cfg.interval} 秒后第 ${t.retryCount + 1} 次重试：${t.title}`);
  t.retryTimer = setInterval(() => {
    if (!tasks.includes(t)) { clearRetryTimer(t); return; }
    t.retryCountdown--;
    if (t.retryCountdown <= 0) { fireRetry(t); return; }
    renderTasks();
  }, 1000);
  renderTasks();
  return true;
}
function fireRetry(t) {
  clearRetryTimer(t);
  t.retryCount = (t.retryCount || 0) + 1;
  writeLog(`第 ${t.retryCount} 次重试：${t.title}`);
  if (t.retryKind === 'parse') {
    doExtract([t.url], { force: true });
  } else {
    t.state = 'waiting'; // 下载重试复用 .part 断点续传（主进程 --continue）
    renderTasks();
    runQueue();
  }
}
function cancelRetry(t, toState) {
  clearRetryTimer(t);
  t.state = toState || 'failed';
  renderTasks();
}
function qualityBadge(t) {
  const cap = Number($('cmbQuality').value) || 1080;
  const h = t.height ? Math.min(t.height, cap) : (cap >= 9999 ? null : cap);
  return h ? `<span class="badge">${h}P</span>` : '<span class="badge gray">最高</span>';
}
function visibleTasks() {
  let list = tasks.filter((t) => tab === 'done'
    ? (t.state === 'done' || t.state === 'skipped')
    : !(t.state === 'done' || t.state === 'skipped'));
  if (mode === 'home' && tab === 'active') {
    const days = Number($('cmbTimeRange').value) || 0;
    const cutoff = Date.now() - days * 86400000;
    const before = list.length;
    list = list.filter((t) => {
      if (t.state !== 'waiting' && t.state !== 'parsing') return true;
      if (days > 0 && t.uploadDate && new Date(t.uploadDate).getTime() < cutoff) return false;
      return true;
    });
    // v5.0.15：浏览量不用手动输入门槛，点排序直接重排；勾选状态在任务对象上，重排不丢。
    // 未知浏览量/日期排最后；同值保持原提取顺序。
    const sortBy = $('cmbSort').value;
    if (sortBy !== 'default') {
      const dateVal = (t) => {
        const n = t.uploadDate ? new Date(t.uploadDate).getTime() : NaN;
        return Number.isFinite(n) ? n : null;
      };
      list = list.map((t, i) => [t, i]).sort(([a, ai], [b, bi]) => {
        let av; let bv; let dir = 1;
        if (sortBy === 'views-desc' || sortBy === 'views-asc') {
          av = typeof a.views === 'number' ? a.views : null;
          bv = typeof b.views === 'number' ? b.views : null;
          dir = sortBy === 'views-desc' ? -1 : 1;
        } else {
          av = dateVal(a); bv = dateVal(b);
          dir = sortBy === 'newest' ? -1 : 1;
        }
        if (av == null && bv == null) return ai - bi;
        if (av == null) return 1;
        if (bv == null) return -1;
        return av === bv ? ai - bi : (av - bv) * dir;
      }).map(([t]) => t);
    }
    $('filterCount').textContent = `符合 ${list.length} / 共 ${before} 条`;
  }
  const q = $('txtSearch').value.trim().toLowerCase();
  if (q) list = list.filter((t) => (t.title + ' ' + t.author).toLowerCase().includes(q));
  return list;
}
function renderTasks() {
  const list = visibleTasks();
  const box = $('results');
  $('tabActive').classList.toggle('on', tab === 'active');
  $('tabDone').classList.toggle('on', tab === 'done');
  if (!list.length) {
    box.innerHTML = `<div class="empty">${tab === 'done' ? '还没有已完成的任务' : '还没有任务，贴链接点「提取」或「+ 粘贴URL」'}</div>`;
  } else {
    box.innerHTML = list.map((t) => {
      const pct = (t.state === 'done' || t.state === 'skipped') ? 100 : (t.pct || 0);
      const size = (t.fileInfo && t.fileInfo.size) || t.size;
      const res = t.width && t.height ? `${t.width}x${t.height}` : '';
      const fmt = (t.fileInfo && t.fileInfo.ext) || ($('cmbFormat').value || 'mp4').toUpperCase();
      const sub = tab === 'done'
        ? `${esc(t.author)} · ${fmtDuration(t.duration)} · ${fmtSize(size)} · ${fmt}${res ? ' · ' + res : ''} · ${esc(t.platform)}`
        : `${esc(t.author)} · ${fmtDuration(t.duration)} · 浏览 ${fmtViews(t.views)} · ${esc(t.uploadDate || '-')} · ${esc(t.platform)}`;
      const counting = t.state === 'failed' && t.retryCountdown > 0;
      const parseSecs = t.state === 'parsing' && t.parseStartedAt
        ? Math.round((Date.now() - t.parseStartedAt) / 1000) : 0;
      const stText = t.state === 'downloading'
        ? `${t.stage || '解析中'}${t.pct ? ' ' + t.pct + '%' : ''}${t.speed ? ' · ' + t.speed : ''}${t.eta ? ' · 剩余 ' + t.eta : ''}`
        : t.state === 'parsing'
          ? `解析中 · 已用 ${parseSecs} 秒（60 秒超时自动重试）`
          : counting
            ? `${t.failReason || '失败'} · ${t.retryCountdown} 秒后第 ${(t.retryCount || 0) + 1} 次重试`
            : t.state === 'failed' && t.failReason
              ? `失败：${t.failReason}`
              : STATE_TEXT[t.state];
      const del = `<button class="icon-btn" data-act="delete" data-url="${esc(t.url)}" title="删除">🗑</button>`;
      const act = t.state === 'parsing'
        ? `<button class="icon-btn" data-act="cancel-parse" data-url="${esc(t.url)}" title="取消解析">✕ 取消</button>`
        : counting
          ? `<button class="icon-btn" data-act="retry-now" data-url="${esc(t.url)}" title="立即重试">▶ 立即重试</button>` +
            `<button class="icon-btn" data-act="cancel-retry" data-url="${esc(t.url)}" title="取消自动重试">✕</button>${del}`
          : t.state === 'downloading'
            ? `<button class="icon-btn" data-act="pause" data-url="${esc(t.url)}" title="暂停">⏸</button>${del}`
            : (t.state === 'paused' || t.state === 'failed')
              ? `<button class="icon-btn" data-act="resume" data-url="${esc(t.url)}" title="继续">▶</button>${del}`
              : t.state === 'waiting' ? del
              : (t.state === 'done' || t.state === 'skipped')
                ? `<button class="icon-btn" data-act="redownload" data-url="${esc(t.url)}" title="重新下载（绕过已下载记录）">↻ 重新下载</button>${del}` : '';
      return `<div class="item${highlightUrls.has(t.url) ? ' highlight' : ''}" data-item-url="${esc(t.url)}">
        <input type="checkbox" data-check="${esc(t.url)}" ${t.checked !== false ? 'checked' : ''}>
        ${t.thumb ? `<img class="thumb" src="${esc(t.thumb)}" loading="lazy" onerror="this.style.visibility='hidden'">` : '<div class="thumb" style="width:84px;height:48px"></div>'}
        <div class="meta">
          <div class="t" title="${esc(t.title)}">${esc(t.title)}${qualityBadge(t)}</div>
          <div class="sub">${sub}</div>
          <div class="bar"><i style="width:${pct}%"></i></div>
        </div>
        <div class="st ${t.state === 'done' || t.state === 'skipped' ? 'ok' : t.state === 'failed' ? 'err' : ''}">${stText}</div>
        <div class="acts">${act}</div>
      </div>`;
    }).join('');
    box.querySelectorAll('input[type=checkbox]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const t = tasks.find((x) => x.url === cb.dataset.check);
        if (t) t.checked = cb.checked;
        updateSelBtn();
      });
    });
    box.querySelectorAll('.item').forEach((el) => {
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        window.api.taskMenu(el.dataset.itemUrl);
      });
    });
    box.querySelectorAll('[data-act]').forEach((b) => {
      b.addEventListener('click', () => {
        const t = tasks.find((x) => x.url === b.dataset.url);
        if (!t) return;
        if (b.dataset.act === 'pause') pauseTask(t);
        else if (b.dataset.act === 'retry-now') fireRetry(t);
        else if (b.dataset.act === 'cancel-retry') {
          cancelRetry(t);
          writeLog('已取消自动重试：' + t.title);
        } else if (b.dataset.act === 'cancel-parse') {
          window.api.cancelExtract(t.url);
          tasks = tasks.filter((x) => x !== t);
          writeLog('已取消解析：' + t.url);
          renderTasks();
        } else if (b.dataset.act === 'delete') {
          deleteTask(t);
        } else if (b.dataset.act === 'redownload') {
          redownloadTask(t);
        } else { // 手动继续：重试次数清零重新算
          clearRetryTimer(t);
          t.retryCount = 0;
          if (t.retryKind === 'parse' && t.state === 'failed') doExtract([t.url], { force: true });
          else { t.state = 'waiting'; renderTasks(); runQueue(); }
        }
      });
    });
  }
  const hl = box.querySelector('.item.highlight');
  if (hl) hl.scrollIntoView({ block: 'center' });
  updateSelBtn();
}
function redownloadTask(t) {
  clearRetryTimer(t);
  t.retryCount = 0;
  t.forceRedownload = true; // 主进程绕过 download-archive 真重下
  t.state = 'waiting'; t.pct = 0;
  tab = 'active'; $('txtSearch').value = '';
  writeLog('重新下载：' + t.title);
  renderTasks(); runQueue();
}
function deleteTask(t) {
  clearRetryTimer(t); // 删除的不重试
  // 不管什么状态都停后台 job：主页整列表 job/准备阶段 job 状态可能不是 downloading，
  // 只按状态停会漏杀，条目没了后台还在下（孤儿下载）。
  t.deleteRequested = true;
  window.api.stopDownload(t.url);
  window.api.cancelExtract(t.url);
  tasks = tasks.filter((x) => x !== t);
  persistDone();
  renderTasks();
}
// 清空列表（v5.0.19）：下载中/已完成/全部可选。清下载中先停后台进程，
 // 防孤儿下载；确认弹窗防误点。已下载的文件不删，只清列表记录。
function clearTasks(scope) {
  const isDone = (t) => t.state === 'done' || t.state === 'skipped';
  const targets = tasks.filter((t) =>
    scope === 'all' ? true : scope === 'done' ? isDone(t) : !isDone(t));
  if (!targets.length) { setStatus('列表已经是空的'); return; }
  const label = scope === 'all' ? '全部' : scope === 'done' ? '已完成' : '下载中';
  const running = targets.filter((t) => activeDownloads.has(t) || t.state === 'downloading' || t.state === 'parsing').length;
  const msg = `确定清空「${label}」列表共 ${targets.length} 条吗？` +
    (running ? `\n其中 ${running} 条正在下载/解析，会先停止。` : '') +
    '\n只清列表记录，已下载的文件不删。';
  if (!confirm(msg)) return;
  for (const t of targets) {
    clearRetryTimer(t);
    t.deleteRequested = true;
    activeDownloads.delete(t);
    window.api.stopDownload(t.url);
    window.api.cancelExtract(t.url);
  }
  const gone = new Set(targets);
  tasks = tasks.filter((t) => !gone.has(t));
  queueRunning = activeDownloads.size > 0;
  persistDone();
  writeLog(`已清空「${label}」列表 ${targets.length} 条`);
  setStatus(`已清空「${label}」列表 ${targets.length} 条`);
  renderTasks();
}
function updateSelBtn() {
  persistActive();
  const n = tasks.filter((t) => t.checked !== false &&
    (t.state === 'waiting' || t.state === 'paused')).length;
  $('btnDownloadSel').disabled = n === 0;
  $('btnDownloadSel').textContent = n ? `下载选中（${n}）` : '下载选中';
  $('btnStop').disabled = !queueRunning;
}
function persistDone() {
  try {
    const done = tasks.filter((t) => t.state === 'done' || t.state === 'skipped')
      .slice(-200).map((t) => ({ ...t, pct: 100, retryTimer: null, retryCountdown: 0 }));
    localStorage.setItem('langchi-done', JSON.stringify(done));
  } catch { /* ignore */ }
}
let lastPersistActive = '';
function persistActive() {
  try {
    const active = tasks.filter((t) => t.state !== 'done' && t.state !== 'skipped')
      .slice(-500).map((t) => ({ ...t, retryTimer: null, retryCountdown: 0,
        pauseRequested: false, deleteRequested: false }));
    const json = JSON.stringify(active);
    if (json === lastPersistActive) return;
    lastPersistActive = json;
    localStorage.setItem('langchi-active', json);
  } catch { /* ignore */ }
}
function restoreActive() {
  try {
    const active = JSON.parse(localStorage.getItem('langchi-active') || '[]');
    for (const t of active) {
      if (findTask(t)) continue;
      // 重启/更新后未完成任务恢复到列表，统一暂停状态，用户点继续/全部开始再下（断点续传）
      if (t.state !== 'failed') t.state = 'paused';
      t.pct = t.pct || 0; t.speed = ''; t.eta = ''; t.stage = '';
      tasks.push(t);
    }
    if (active.length) writeLog(`已恢复 ${active.length} 条未完成任务（暂停状态，点全部开始继续）`);
  } catch { /* ignore */ }
}
function restoreDone() {
  try {
    const done = JSON.parse(localStorage.getItem('langchi-done') || '[]');
    for (const t of done) if (!findTask(t)) tasks.push(t);
  } catch { /* ignore */ }
}
// 已存在条目不重复添加（按视频 ID/规范链接判定）；已下载过的直接标「已下载过，跳过」。
function upsertTasks(rows, state, opts = {}) {
  let added = 0; let existing = 0; let skipped = 0;
  const seen = new Set();
  for (const r of rows) {
    const k = taskKey(r);
    if (seen.has(k)) { existing++; continue; }
    seen.add(k);
    const old = findTask(r);
    const want = r.alreadyDownloaded && state === 'waiting' && !(old && old.forceRedownload) ? 'skipped' : state;
    if (old) {
      existing++;
      if (state !== 'failed') clearRetryTimer(old);
      const keep = (old.state === 'done' || old.state === 'skipped' || old.state === 'downloading') ? old.state : want;
      Object.assign(old, r, { state: keep });
      if (keep === 'skipped' && want === 'skipped') skipped++;
    } else {
      tasks.push({ ...r, fromHome: r.fromHome || mode === 'home', state: want, pct: want === 'skipped' ? 100 : 0, checked: true });
      added++;
      if (want === 'skipped') skipped++;
    }
  }
  if (opts.notify && existing) {
    writeLog(`重复条目 ${existing} 条已在列表中，未重复添加`);
  }
  if (skipped && (added || opts.notify)) writeLog(`已下载过，跳过 ${skipped} 条（在「已完成」页签，不重复下载）`);
  renderTasks();
  return { added, existing, skipped };
}
function concurrentLimit() {
  return Math.max(1, Math.min(10, Number($('numConcurrent').value) || settings.concurrentDownloads || 3));
}
let hadDownloadSession = false;
let powerTimer = null;
function notifyDone(t) {
  if ($('chkSoundDone').checked) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.frequency.value = 880; g.gain.value = 0.08;
      o.start(); o.stop(ctx.currentTime + 0.35);
    } catch { /* ignore */ }
  }
  if ($('chkNotifyDone').checked && window.Notification) {
    try {
      if (Notification.permission === 'granted') {
        new Notification('浪驰下载器：下载完成', { body: t.title });
      } else if (Notification.permission !== 'denied') {
        Notification.requestPermission().then((perm) => {
          if (perm === 'granted') new Notification('浪驰下载器：下载完成', { body: t.title });
        });
      }
    } catch { /* ignore */ }
  }
}
function maybeAfterAll() {
  const action = $('cmbAfterAll').value;
  if (!hadDownloadSession || action === 'none' || powerTimer) return;
  const busy = tasks.some((t) => ['downloading', 'waiting', 'parsing'].includes(t.state) ||
    (t.state === 'failed' && t.retryCountdown > 0));
  if (busy || activeDownloads.size) return;
  hadDownloadSession = false;
  const label = { shutdown: '关机', sleep: '休眠', quit: '退出程序' }[action];
  let left = 30;
  $('powerModalTitle').textContent = '全部任务已完成';
  const render = () => {
    $('powerModalText').textContent = `${left} 秒后自动${label}。不想执行点「取消」。`;
  };
  render();
  $('powerModal').classList.add('show');
  const stop = () => { clearInterval(powerTimer); powerTimer = null; $('powerModal').classList.remove('show'); };
  $('btnPowerCancel').onclick = () => { stop(); writeLog(`已取消自动${label}`); };
  $('btnPowerNow').onclick = () => { stop(); window.api.powerAction(action); };
  powerTimer = setInterval(() => {
    left--;
    if (left <= 0) { stop(); window.api.powerAction(action); return; }
    render();
  }, 1000);
}
async function downloadOne(next) {
  // 主页/频道链接不整包下载：先提取成每条视频列表，条目与 job 一一绑定逐条下，
  // 进度/速度/状态在列表里逐条看得到（用户定的主页模式标准）。
  if (isHomeUrl(next.url)) {
    tasks = tasks.filter((x) => x !== next);
    renderTasks();
    doExtract([next.url], { autoDownload: true });
    return;
  }
  activeDownloads.add(next);
  hadDownloadSession = true;
  next.state = 'downloading';
  next.pauseRequested = false; next.deleteRequested = false;
  // 暂停继续保留已下进度，复用缓存断点续传不重新解析（v5.0.28）；新任务才从解析中起
  next.stage = next.pct > 0 ? '断点续传' : '解析中';
  if (!next.pct) next.pct = 0;
  next.speed = ''; next.eta = '';
  renderTasks();
  const r = await window.api.startDownload([next.url], 'link', // 一条一 job，进度按 url 绑回本条目
    Number($('cmbLimit').value) || 0,
    { useSourceCookies: !!next.useSourceCookies, forceRedownload: !!next.forceRedownload });
  next.forceRedownload = false;
  activeDownloads.delete(next);
  if (next.deleteRequested) { /* 已删除，不回写状态、不重试 */ }
  else if (next.pauseRequested) next.state = 'paused'; // 手动暂停不重试
  else if (r.skipped) {
    next.state = 'skipped'; next.pct = 100; next.retryCount = 0;
    writeLog('已下载过，跳过：' + next.title);
  } else if (!r.ok) {
    next.state = 'failed';
    next.failReason = r.error || '';
    if (r.error) writeLog('下载失败：' + r.error);
    if (r.noRetry) writeLog('不自动重试：关掉 Chrome 后点继续即可');
    else scheduleRetry(next, 'download');
  } else if (next.state === 'downloading') {
    next.state = 'done'; next.pct = 100;
    next.retryCount = 0;
    notifyDone(next);
  }
  persistDone();
  renderTasks();
  runQueue(); // 空出一个并发位，补下一条
  maybeAfterAll();
}
function runQueue() {
  const limit = concurrentLimit();
  while (activeDownloads.size < limit) {
    const next = tasks.find((t) => t.state === 'waiting' && !activeDownloads.has(t));
    if (!next) break;
    downloadOne(next);
  }
  queueRunning = activeDownloads.size > 0;
  updateSelBtn();
  renderTasks();
}
function pauseTask(t) {
  if (t.state === 'downloading') {
    t.pauseRequested = true;
    window.api.stopDownload(t.url);
  } else if (t.state === 'waiting') {
    t.state = 'paused';
    renderTasks();
  }
}

async function doExtract(urlsArg, opts) {
  if (opts && opts.autoDownload) extractAutoDownload = true;
  let urls = urlsArg || extractUrls($('txtLinks').value);
  if (!urls.length) { alert('先把视频链接贴进上面的框里，一行一条。'); return; }
  if (mode === 'home') urls = urls.map(normalizeHomeUrl);
  const dd = dedupeUrls(urls);
  if (dd.dup) writeLog(`重复链接 ${dd.dup} 条，已自动去重，只留一条`);
  urls = dd.urls;
  if (mode === 'link') {
    // 已在列表中的不重复提取/添加（失败的除外，允许重新提取）；
    // 在已完成页签的要切过去给用户看，别只报一句「已在列表中」
    const part = partitionExisting(urls);
    reportDuplicates(part.activeDup, part.doneDup, part.fresh.length + part.doneDup.length > 0);
    readdDoneTasks(part.doneDup);
    urls = [...part.fresh, ...part.doneDup.map((t) => t.url)];
    if (!urls.length) { renderTasks(); return; }
    if (part.doneDup.length) setStatus(`${part.doneDup.length} 条已下载过，重新添加下载中...`);
  }
  await save(collectSettings());
  upsertTasks(urls.map((u) => ({ url: u, title: u, author: '-', platform: '',
    duration: null, views: null, uploadDate: '', thumb: '', parseStartedAt: Date.now() })), 'parsing');
  $('btnExtract').disabled = true;
  $('btnExtract').textContent = '提取中...';
  setStatus(`正在解析 ${urls.length} 条链接...`);
  writeLog(`==== 开始提取 ${urls.length} 条 ====`);
  const limit = mode === 'home' ? (Number($('cmbLimit').value) || 0) : 0; // 0=全部
  const t0 = Date.now();
  const tick = setInterval(() => {
    const left = tasks.filter((x) => x.state === 'parsing').length;
    setStatus(`正在解析：还剩 ${left}/${urls.length} 条 · 已用 ${Math.round((Date.now() - t0) / 1000)} 秒（单条 60 秒超时自动重试）`);
    if (left) renderTasks(); // 刷新每条的已用秒数
  }, 1000);
  // 界面侧硬超时：主进程万一卡住，75 秒（主页流式放宽）后条目转失败走自动重试，
  // 不再一直「解析中」+状态栏就绪对不上（v5.0.27）。
  const r = await Promise.race([
    window.api.extract(urls, limit, mode, !!(opts && opts.force), { useSourceCookies: !!(opts && opts.useSourceCookies) }),
    new Promise((resolve) => setTimeout(() => resolve({ ok: true, rows: [],
      errors: ['解析超时（网络不通或被限流），确认代理/TUN 开着，等自动重试'] }),
      mode === 'home' ? 30 * 60 * 1000 : 75000)),
  ]);
  clearInterval(tick);
  $('btnExtract').disabled = false;
  $('btnExtract').textContent = '提 取';
  if (!r.ok) {
    // 引擎等整体失败：占位条目转失败并排自动重试，排上了就不弹窗打扰
    let scheduled = false;
    for (const t of tasks.filter((x) => x.state === 'parsing' && urls.includes(x.url))) {
      scheduled = scheduleRetry(t, 'parse') || scheduled;
    }
    tasks = tasks.filter((t) => t.state !== 'parsing');
    renderTasks(); setStatus('就绪');
    if (!scheduled) alert(r.error);
    return;
  }
  // 解析成功的链接清零重试次数；失败的已由 extract:error 转失败+排重试
  for (const row of r.rows) {
    const t = findTask({ url: row.url });
    if (t) t.retryCount = 0;
  }
  // 还停在解析中的占位条目 = 这条没解析出来：转失败排自动重试，别直接删掉装没事
  for (const t of tasks.filter((x) => x.state === 'parsing' && urls.includes(x.url))) {
    t.failReason = (r.errors && r.errors[0]) || '解析失败';
    if (!scheduleRetry(t, 'parse')) t.state = 'failed';
  }
  tasks = tasks.filter((t) => t.state !== 'parsing');
  upsertTasks(r.rows, 'waiting', { notify: !!r.cached });
  if (extractAutoDownload) { extractAutoDownload = false; runQueue(); }
  else if ($('chkAutoStartAdded').checked && r.rows.length) runQueue(); // 任务添加后立即开始
  (r.errors || []).forEach((e) => writeLog('提取失败：' + e));
  if (r.rows.length) {
    setStatus(`提取到 ${r.rows.length} 条${r.cached ? '（缓存）' : ''}，勾选后点「下载选中」${mode === 'home' ? '，浏览量/时间后台补齐中' : ''}`);
    writeLog(`==== 提取完成：${r.rows.length} 条 ====`);
  } else {
    renderTasks();
    const counting = tasks.some((t) => t.state === 'failed' && t.retryCountdown > 0);
    setStatus(counting ? '解析失败，等待自动重试' : '没提取到内容，看下面日志');
    if (!counting && r.errors && r.errors.length) alert('提取失败：' + r.errors[0]);
  }
}

async function pasteUrl() {
  const text = await window.api.readClipboard();
  const urls = extractUrls(text);
  if (!urls.length) { alert('剪贴板里没有链接，先复制视频链接再点。'); return; }
  const box = $('txtLinks');
  const cur = box.value;
  const inBox = new Set(extractUrls(cur).map(urlKey));
  const fresh = urls.filter((u) => !inBox.has(urlKey(u)));
  if (!fresh.length) { writeLog('剪贴板链接已在输入框里，未重复添加'); return; }
  if (fresh.length < urls.length) writeLog(`重复链接 ${urls.length - fresh.length} 条，未重复添加`);
  urls.length = 0; urls.push(...fresh);
  // 填进输入框并自动换行，光标落到新行，可连续粘贴
  box.value = (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + urls.join('\n') + '\n';
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
  box.scrollTop = box.scrollHeight;
  queueSave();
}

let clipboardTimer = null;
function setClipboardWatch(on) {
  clearInterval(clipboardTimer);
  if (!on) return;
  window.api.readClipboard().then((t) => { lastClipboard = t; });
  clipboardTimer = setInterval(async () => {
    const text = await window.api.readClipboard();
    if (!text || text === lastClipboard) return;
    lastClipboard = text;
    const urls = extractUrls(text).filter((u) => !findTask({ url: u }));
    if (urls.length) {
      writeLog('剪贴板发现新链接，自动添加：' + urls.join(' '));
      doExtract(urls);
    }
  }, 1500);
}

async function reconcileJobs() {
  try {
    const urls = await window.api.listDownloads();
    for (const url of urls || []) {
      if (!tasks.find((t) => t.url === url)) {
        writeLog('发现列表外后台下载，已停止：' + url);
        window.api.stopDownload(url);
      }
    }
  } catch { /* ignore */ }
}
async function init() {
  const { settings: s, version } = await window.api.getState();
  settings = s;
  $('verText').textContent = 'v' + version;
  const dots = $('themeDots');
  for (const [name, label, grad] of THEMES) {
    const b = document.createElement('button');
    b.className = 'tdot'; b.dataset.theme = name; b.title = label;
    b.style.background = grad;
    b.addEventListener('click', () => { applyTheme(name); save({ theme: name }); });
    dots.appendChild(b);
  }
  applyTheme(settings.theme || 'macos');
  $('txtOut').value = settings.outputDir || 'E:\\VideoDownloaded';
  $('cmbQuality').value = settings.maxHeight || '1080';
  $('cmbFormat').value = settings.format || 'mp4';
  $('numFrag').value = settings.fragments || 4;
  $('numConcurrent').value = settings.concurrentDownloads || 3;
  $('cmbCookies').value = settings.cookiesBrowser ?? '';
  $('txtCookiesFile').value = settings.cookiesFile || '';
  $('cookiesFileRow').style.display = $('cmbCookies').value === 'file' ? 'block' : 'none';

  $('txtProxy').value = settings.proxy || '';
  document.querySelectorAll('input[name=proxyMode]').forEach((r) => {
    r.checked = r.value === (settings.proxyMode || 'auto');
  });
  $('chkCookiesAuto').checked = settings.cookiesAuto !== false;
  $('chkChromeFirst').checked = settings.chromeFirst !== false;
  $('chkAria2').checked = settings.aria2 !== false;
  $('cmbSpeedLimit').value = settings.speedLimit || '';
  $('chkCover').checked = !!settings.downloadCover;
  $('chkSubs').checked = !!settings.downloadSubs;
  $('txtSubLangs').value = settings.subLangs || 'en,zh-Hans';
  $('chkAutoStartUnfinished').checked = settings.autoStartUnfinished !== false;
  $('chkAutoStartAdded').checked = settings.autoStartAdded !== false;
  $('cmbAfterAll').value = settings.afterAll || 'none';
  $('chkNotifyDone').checked = settings.notifyDone !== false;
  $('chkSoundDone').checked = !!settings.soundDone;
  $('chkCloseTray').checked = !!settings.closeToTray;
  $('chkAutoUpdate').checked = settings.autoUpdate !== false;
  $('chkRetry').checked = settings.retryEnabled !== false;
  $('numRetryInterval').value = settings.retryIntervalSec || 60;
  $('numRetryMax').value = settings.retryMax ?? 3;
  $('chkClipboard').checked = !!settings.watchClipboard;
  $('cmbLimit').value = String(settings.limitSet ? (settings.limit ?? 0) : 0); // 老默认50迁移成全部
  if (settings.links) $('txtLinks').value = settings.links;
  restoreActive();
  restoreDone();
  reconcileJobs();
  setMode(settings.mode === 'home' ? 'home' : 'link');
  if ($('chkClipboard').checked) setClipboardWatch(true);
  if ($('chkAutoStartUnfinished').checked) {
    let resumed = 0;
    tasks.forEach((t) => { if (t.state === 'paused') { t.state = 'waiting'; resumed++; } });
    if (resumed) { writeLog(`启动自动开始 ${resumed} 条未完成任务`); renderTasks(); runQueue(); }
  }

  $('btnClose').addEventListener('click', () => window.api.winClose());
  $('btnSettings').addEventListener('click', () => {
    document.querySelector('.main').style.display = 'none';
    $('settingsView').style.display = 'flex';
  });
  $('btnSettingsBack').addEventListener('click', () => {
    $('settingsView').style.display = 'none';
    document.querySelector('.main').style.display = 'flex';
  });
  document.querySelectorAll('[data-stab]').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('[data-stab]').forEach((x) =>
        x.classList.toggle('on', x === b));
      document.querySelectorAll('[data-panel]').forEach((panel) => {
        panel.style.display = panel.dataset.panel === b.dataset.stab ? 'block' : 'none';
      });
    });
  });
  $('btnTestYoutube').addEventListener('click', async () => {
    await save(collectSettings());
    $('btnTestYoutube').disabled = true;
    $('proxyTestResult').textContent = '正在测试 YouTube 连接...';
    const r = await window.api.testYoutube();
    $('btnTestYoutube').disabled = false;
    $('proxyTestResult').textContent = r.ok
      ? `通了，延迟 ${r.ms}ms（${r.source}${r.proxy ? ' ' + r.proxy : ''}）`
      : `不通（${r.source}${r.proxy ? ' ' + r.proxy : ''}）：${r.error}`;
    writeLog('YouTube 连接测试：' + $('proxyTestResult').textContent);
  });
  $('btnMin').addEventListener('click', () => window.api.winMinimize());
  $('btnMax').addEventListener('click', () => window.api.winMaximize());
  $('modeLink').addEventListener('click', () => setMode('link'));
  $('modeHome').addEventListener('click', () => setMode('home'));
  $('tabActive').addEventListener('click', () => { tab = 'active'; renderTasks(); });
  $('tabDone').addEventListener('click', () => { tab = 'done'; renderTasks(); });
  $('txtSearch').addEventListener('input', renderTasks);
  $('btnPaste').addEventListener('click', pasteUrl);
  $('txtLinks').addEventListener('paste', (e) => {
    // 粘贴一条后自动换行，光标落到新行，连续粘贴不用手动按回车
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (!text) return;
    e.preventDefault();
    const box = $('txtLinks');
    const insert = text.replace(/\s+$/, '') + '\n';
    box.setRangeText(insert, box.selectionStart, box.selectionEnd, 'end');
    box.scrollTop = box.scrollHeight;
    queueSave();
  });
  $('chkClipboard').addEventListener('change', () => {
    setClipboardWatch($('chkClipboard').checked); queueSave();
  });
  $('btnAllStart').addEventListener('click', async () => {
    await save(collectSettings());
    tasks.forEach((t) => {
      if (t.state === 'paused' || t.state === 'failed') {
        clearRetryTimer(t); t.retryCount = 0; t.state = 'waiting';
      }
    });
    renderTasks(); runQueue();
  });
  $('btnAllPause').addEventListener('click', () => {
    tasks.forEach((t) => {
      if (t.state === 'waiting') t.state = 'paused';
      if (t.retryCountdown > 0) cancelRetry(t, 'paused'); // 手动暂停不重试
    });
    [...activeDownloads].forEach(pauseTask);
    renderTasks();
  });
  $('btnExtract').addEventListener('click', () => doExtract());
  $('btnDirect').addEventListener('click', async () => {
    const urls = extractUrls($('txtLinks').value).map((u) => (mode === 'home' ? normalizeHomeUrl(u) : u));
    if (!urls.length) { alert('先把视频链接贴进上面的框里，一行一条。'); return; }
    if (mode === 'home') { doExtract(urls, { autoDownload: true }); return; } // 先出列表逐条下，不整包
    await save(collectSettings());
    let fresh = urls;
    if (mode === 'link') {
      const part = partitionExisting(urls);
      reportDuplicates(part.activeDup, part.doneDup, part.fresh.length + part.doneDup.length > 0);
      for (const t of part.doneDup) {
        clearRetryTimer(t); t.retryCount = 0;
        t.forceRedownload = true; t.state = 'waiting'; t.pct = 0;
      }
      if (part.doneDup.length) { tab = 'active'; $('txtSearch').value = ''; }
      fresh = part.fresh;
      if (!fresh.length) { renderTasks(); runQueue(); return; }
    }
    upsertTasks(fresh.map((u) => ({ url: u, title: u, author: '-', platform: '', fromHome: mode === 'home',
      duration: null, views: null, uploadDate: '', thumb: '' })), 'waiting');
    runQueue();
  });
  $('btnDownloadSel').addEventListener('click', async () => {
    await save(collectSettings());
    tasks.forEach((t) => {
      if (t.checked !== false && t.state === 'paused') t.state = 'waiting';
    });
    renderTasks(); runQueue();
  });
  $('btnStop').addEventListener('click', () => {
    tasks.forEach((t) => {
      if (t.state === 'waiting') t.state = 'paused';
      if (t.retryCountdown > 0) cancelRetry(t, 'paused');
    });
    [...activeDownloads].forEach(pauseTask);
    renderTasks();
  });
  $('btnSelAll').addEventListener('click', () => {
    visibleTasks().forEach((t) => { t.checked = true; }); renderTasks();
  });
  $('btnSelNone').addEventListener('click', () => {
    visibleTasks().forEach((t) => { t.checked = t.checked === false; }); renderTasks();
  });
  $('btnClear').addEventListener('click', () => clearTasks($('cmbClear').value));
  $('cmbSort').addEventListener('change', renderTasks);
  $('cmbTimeRange').addEventListener('change', renderTasks);
  $('cmbCookies').addEventListener('change', () => {
    $('cookiesFileRow').style.display = $('cmbCookies').value === 'file' ? 'block' : 'none';
  });
  $('btnPickCookies').addEventListener('click', async () => {
    const r = await window.api.pickCookiesFile();
    if (!r) return;
    $('txtCookiesFile').value = r.path;
    queueSave();
    if (r.warning) alert(r.warning);
    else writeLog('Cookies 文件已选：' + r.path + '（需登录视频用它下载，关了浏览器也能下）');
  });
  $('btnBrowse').addEventListener('click', async () => {
    const dir = await window.api.pickFolder();
    if (dir) { $('txtOut').value = dir; queueSave(); }
  });
  $('btnOpen').addEventListener('click', async () => {
    await save(collectSettings()); window.api.openFolder();
  });
  $('btnUpdateEngine').addEventListener('click', async () => {
    $('btnUpdateEngine').disabled = true;
    const r = await window.api.updateEngine();
    $('btnUpdateEngine').disabled = false;
    if (!r.ok) alert(r.error);
  });
  $('btnCheckUpdate').addEventListener('click', async () => {
    $('btnCheckUpdate').disabled = true;
    setStatus('正在检查更新...');
    const r = await window.api.checkUpdate(true);
    $('btnCheckUpdate').disabled = false;
    setStatus('就绪');
    if (!r.ok) alert(r.error);
    else if (!r.hasUpdate) alert(`已经是最新版本 v${r.current}。`);
  });
  $('btnApplyUpdate').addEventListener('click', async () => {
    $('btnApplyUpdate').disabled = true;
    const r = await window.api.applyUpdate();
    if (!r.ok) { $('btnApplyUpdate').disabled = false; alert('更新失败：' + r.error); }
  });
  $('btnDismissUpdate').addEventListener('click', () =>
    $('updateBanner').classList.remove('show'));
  for (const id of ['txtOut', 'cmbQuality', 'cmbFormat', 'numFrag', 'cmbCookies',
                    'txtProxy', 'chkAutoUpdate', 'chkRetry', 'numRetryInterval',
                    'numRetryMax', 'cmbLimit', 'txtLinks', 'numConcurrent',
                    'chkCookiesAuto', 'chkChromeFirst', 'chkAria2', 'cmbSpeedLimit',
                    'chkCover', 'chkSubs', 'txtSubLangs', 'chkAutoStartUnfinished',
                    'chkAutoStartAdded', 'cmbAfterAll', 'chkNotifyDone',
                    'chkSoundDone', 'chkCloseTray']) {
    $(id).addEventListener('change', queueSave);
    $(id).addEventListener('input', queueSave);
  }
  document.querySelectorAll('input[name=proxyMode]').forEach((r) =>
    r.addEventListener('change', queueSave));
  $('cmbQuality').addEventListener('change', renderTasks);
  $('cmbFormat').addEventListener('change', renderTasks);

  window.api.on('task:retry-source', ({ url, count }) => {
    const t = findTask({ url });
    if (!t) return;
    writeLog(`已打开源网页刷新状态（抓到 ${count} 条 Cookies），自动重试：${t.title}`);
    clearRetryTimer(t);
    t.retryCount = 0;
    t.useSourceCookies = true;
    if (t.state === 'done' || t.state === 'skipped') { redownloadTask(t); return; }
    if (t.retryKind === 'parse' && t.state === 'failed') {
      doExtract([t.url], { force: true, useSourceCookies: true });
    } else {
      t.state = 'waiting';
      renderTasks();
      runQueue();
    }
  });
  window.api.on('task:delete', (url) => {
    const t = findTask({ url });
    if (t) deleteTask(t);
  });
  window.api.on('task:redownload', (url) => {
    const t = findTask({ url });
    if (t) redownloadTask(t);
  });
  window.api.on('status', setStatus);
  window.api.on('log', writeLog);
  window.api.on('download:destination', () => {});
  // 进度事件按视频 ID 匹配条目（watch?v= / youtu.be / shorts 同视频算一条），
  // 不能只认 url 全等，主页条目 url 形式与 job url 不同时进度就绑不上。
  const taskByUrl = (url) => findTask({ url });
  const orphanStopped = new Set();
  const stopOrphan = (url) => {
    if (!url || orphanStopped.has(url)) return;
    orphanStopped.add(url);
    writeLog('发现列表外后台下载，已停止：' + url);
    window.api.stopDownload(url);
  };
  let progressRenderTimer = null;
  const renderProgressSoon = () => { // 进度行很密，合并渲染免得大列表卡
    if (progressRenderTimer) return;
    progressRenderTimer = setTimeout(() => { progressRenderTimer = null; renderTasks(); }, 200);
  };
  window.api.on('download:progress', ({ url, pct, speed, eta }) => {
    const t = taskByUrl(url);
    if (t) {
      if (t.state !== 'done' && t.state !== 'skipped') t.state = 'downloading';
      t.pct = Number(pct); t.speed = speed || ''; t.eta = eta || ''; t.stage = '下载中';
      renderProgressSoon();
    } else stopOrphan(url); // 列表没这条还在下=孤儿，停掉
  });
  window.api.on('download:stage', ({ url, stage }) => {
    const t = taskByUrl(url);
    if (t && (t.stage !== stage || t.state === 'waiting')) {
      t.stage = stage;
      if (t.state === 'waiting') t.state = 'downloading';
      renderTasks();
    }
  });
  window.api.on('extract:row', ({ sourceUrl, rows }) => {
    // 先出一条显示一条：去掉该链接的解析占位，换上真实条目
    tasks = tasks.filter((t) => !(t.state === 'parsing' && t.url === sourceUrl));
    upsertTasks(rows, 'waiting', { notify: mode === 'home' });
    if (extractAutoDownload) runQueue(); // 主页直接下载：出一条下一条，逐条进度可见
  });
  window.api.on('extract:error', ({ sourceUrl, error, noRetry }) => {
    const t = tasks.find((x) => x.state === 'parsing' && x.url === sourceUrl);
    if (t) {
      // 解析失败同样自动重试（间隔/次数同设置）；关了重试或次数用完就留在失败状态
      t.failReason = error || '';
      if (error) writeLog('解析失败：' + error);
      if (noRetry) { t.state = 'failed'; writeLog('不自动重试：关掉 Chrome 后手动重新提取'); }
      else if (!scheduleRetry(t, 'parse')) t.state = 'failed';
    }
    renderTasks();
  });
  window.api.on('download:skipped', ({ url }) => {
    const t = taskByUrl(url);
    if (t) { t.state = 'skipped'; t.pct = 100; }
  });
  window.api.on('download:error-line', ({ url }) => {
    const t = taskByUrl(url);
    if (t) t.sawError = true;
  });
  window.api.on('download:done', ({ url, fileInfo, error }) => {
    // 只记文件信息；成败由 downloadOne 按主进程返回判定（v5.0.9 bug 教训）。
    const t = taskByUrl(url);
    if (t && fileInfo && !error) t.fileInfo = fileInfo;
    renderTasks();
  });
  let updateModalShown = false;
  window.api.on('update:available', ({ version, notes }) => {
    $('updateText').textContent = `发现新版本 v${version}，设置和下载记录都会保留`;
    $('updateBanner').classList.add('show');
    if (!updateModalShown) {
      updateModalShown = true;
      $('updateModalTitle').textContent = `发现新版本 v${version}`;
      $('updateModalNotes').textContent = (notes || '修复问题，提升体验。') +
        '\n\n更新只换程序文件，设置、下载记录和引擎都会保留。';
      $('updateModal').classList.add('show');
    }
  });
  $('btnUpdateLater').addEventListener('click', () =>
    $('updateModal').classList.remove('show')); // 下次打开自动检查会再提醒
  $('btnUpdateNow').addEventListener('click', async () => {
    $('btnUpdateNow').disabled = true;
    $('btnUpdateNow').textContent = '更新中...';
    const r = await window.api.applyUpdate();
    if (!r.ok) {
      $('btnUpdateNow').disabled = false;
      $('btnUpdateNow').textContent = '立即更新';
      alert('更新失败：' + r.error);
    }
  });
  window.api.on('update:progress', ({ phase }) => setStatus(phase));
  window.api.on('extract:progress', ({ done, total, elapsed, rows }) => {
    if (rows != null) setStatus(`正在提取：已出 ${rows} 条，继续提取中... · 已用 ${elapsed} 秒`);
    else if (done < total) setStatus(`正在解析：还剩 ${total - done}/${total} 条 · 已用 ${elapsed} 秒（单条 60 秒超时自动重试）`);
  });
  window.api.on('extract:enrich', (row) => {
    const t = findTask({ url: row.url });
    if (t) { Object.assign(t, row, { state: t.state }); renderTasks(); }
  });
}
init();
