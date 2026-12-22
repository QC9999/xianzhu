/* 弦柱 · 前端逻辑（原生 JS，无外部依赖） */
(function () {
'use strict';

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const audio = $('#audio');
const content = $('#content');

const SOURCES_FALLBACK = [
  { id: 'NeteaseMusicClient', label: '网易云音乐', short: 'Netease', default: true },
  { id: 'QQMusicClient', label: 'QQ音乐', short: 'QQ', default: true },
  { id: 'MituMusicClient', label: '米兔音乐', short: 'Mitu', default: true },
  { id: 'KuwoMusicClient', label: '酷我音乐', short: 'Kuwo', default: true },
  { id: 'KugouMusicClient', label: '酷狗音乐（实验）', short: 'Kugou', default: false },
  { id: 'JBSouMusicClient', label: '综合曲库', short: 'JBSou', default: false },
  { id: 'BodianMusicClient', label: '波点音乐', short: 'Bodian', default: false }
];
const SOURCE_PRIORITY = { kugou: 0, netease: 1, qq: 2 };
function sourcePriority(t) {
  let p = (t.root_source || '').toLowerCase();
  if (!p) {
    const s = (t.source || '').toLowerCase();
    if (s.indexOf('kugou') >= 0) p = 'kugou';
    else if (s.indexOf('netease') >= 0) p = 'netease';
    else if (s.indexOf('qq') >= 0) p = 'qq';
  }
  return (p in SOURCE_PRIORITY) ? SOURCE_PRIORITY[p] : 3;
}
const HOT = ['周杰伦 晴天', '林俊杰 江南', '邓紫棋 泡沫', '陈奕迅 十年', '稻香', '光年之外', '孤勇者', '起风了', '郭顶 水星记', '五月天 倔强'];
const MODE_TEXT = { loop: '列表循环', one: '单曲循环', shuffle: '随机播放' };
const MODE_ICON = { loop: '↻', one: '↻¹', shuffle: '⇄' };

const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  remove(k) { try { localStorage.removeItem(k); } catch (e) {} }
};

const state = {
  view: 'discover',
  playlistId: null,
  sources: SOURCES_FALLBACK.slice(),
  enabled: new Set(SOURCES_FALLBACK.filter(s => s.default).map(s => s.id)),
  liked: LS.get('xz_liked', []),
  playlists: LS.get('xz_playlists', []),
  recent: LS.get('xz_recent', []),
  history: LS.get('xz_history', []),
  localTracks: [],
  results: [],
  viewItems: [],
  searchQuery: '',
  searching: false,
  es: null,
  sourceStatus: {},
  queue: [],
  index: -1,
  restoringPlayback: false,
  pendingSeek: null,
  lastProgressSave: 0,
  playIntent: false,
  autoResumeTimer: null,
  autoResumeAttempts: 0,
  lastAutoResumeAt: 0,
  mode: LS.get('xz_mode', 'loop'),
  current: null,
  tokenCache: new Map(),
  cloudMap: new Map(),
  cloudLikeKeys: new Set(),
  cloudCode: null,
  cloudStatusText: '',
  cloudUploading: new Set(),
  cloudSyncTried: new Set(),
  cloudSyncing: false,
  retried: false,
  lyrics: [],
  lyricIndex: -1,
  lyricFor: null,
  blobUrls: new Map(),
  localUrls: new Map(),
  downloading: new Set(),
  pmTrack: null,
  pmConfirm: null,
  db: null
};

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  sec = Math.floor(sec);
  const m = Math.floor(sec / 60), s = sec % 60;
  return m + ':' + (s < 10 ? '0' : '') + s;
}
function fmtSize(n) {
  if (!n || !isFinite(n)) return '';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return Math.round(n / 1024) + ' KB';
}
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function cleanAlbum(v) { const s = String(v == null ? '' : v).trim(); return s.toUpperCase() === 'NULL' ? '' : s; }
function tkey(t) { return [t.source || t.source_key || '', t.root_source || '', t.song_name || '', t.singers || '', cleanAlbum(t.album)].join('|'); }
function normLikePart(v) { return String(v == null ? '' : v).normalize('NFKC').toLowerCase().replace(/[\s\u3000]+/g, ' ').trim(); }
function likeKey(t) {
  const name = normLikePart(t && t.song_name), singer = normLikePart(t && t.singers);
  if (!name && !singer) return 'tkey:' + tkey(t || {});
  return name + '|' + singer;
}
function refOf(t) {
  return {
    song_name: t.song_name || '未知曲目', singers: t.singers || '未知艺人', album: cleanAlbum(t.album),
    source: t.source || t.source_key || 'MiguMusicClient', source_label: t.source_label || '',
    root_source: t.root_source || '', provider_label: t.provider_label || '',
    ext: t.ext || '', duration: t.duration || '', duration_s: t.duration_s || null, lossless: !!t.lossless,
    cloud_id: t.cloud_id || t.id || ''
  };
}
function durationSec(t) {
  if (t.duration_s) return +t.duration_s;
  if (typeof t.duration === 'number') return t.duration;
  const m = String(t.duration || '').match(/(\d+):(\d+)/);
  return m ? (+m[1]) * 60 + (+m[2]) : null;
}
function toast(msg, ms) {
  const el = $('#toast');
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms || 2400);
}
function save(k, v) { LS.set(k, v); }

function persistState() {
  // 收藏/歌单/最近播放都是低频操作，直接同步写入，避免应用被立即关闭时丢数据
  LS.set('xz_liked', state.liked);
  LS.set('xz_playlists', state.playlists);
  LS.set('xz_recent', state.recent);
  LS.set('xz_history', state.history);
  LS.set('xz_mode', state.mode);
}

// ---------------------------------------------------------------------------
// IndexedDB：本地音乐库（整首音频 Blob 存在设备上，断网也能播）
// ---------------------------------------------------------------------------
function openDB() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('no indexedDB'));
    const req = indexedDB.open('xianzhu-local', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('tracks')) d.createObjectStore('tracks', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    if (!state.db) return reject(new Error('db not ready'));
    const tx = state.db.transaction('tracks', mode);
    const store = tx.objectStore('tracks');
    let result;
    try { result = fn(store); } catch (e) { reject(e); return; }
    tx.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
async function loadLocalTracks() {
  try {
    state.db = await openDB();
    const all = await idb('readonly', st => st.getAll());
    state.localTracks = Array.isArray(all) ? all : [];
  } catch (e) { state.localTracks = []; }
  updateBadges();
  if (state.view === 'local') renderMain();
}
async function putLocalTrack(item) {
  await idb('readwrite', st => st.put(item));
  const i = state.localTracks.findIndex(x => x.id === item.id);
  if (i >= 0) state.localTracks[i] = item; else state.localTracks.unshift(item);
  state.localTracks.sort((a, b) => (b.saved_at || 0) - (a.saved_at || 0));
  updateBadges();
}
async function removeLocalTrack(id) {
  try { await idb('readwrite', st => st.delete(id)); } catch (e) {}
  state.localTracks = state.localTracks.filter(x => x.id !== id);
  const u = state.localUrls.get(id);
  if (u) { try { URL.revokeObjectURL(u); } catch (e) {} state.localUrls.delete(id); }
  updateBadges();
  if (state.view === 'local') renderMain();
}
function localUrl(item) {
  if (state.localUrls.has(item.id)) return state.localUrls.get(item.id);
  const u = URL.createObjectURL(item.blob);
  state.localUrls.set(item.id, u);
  return u;
}
function updateBadges() {
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v ? String(v) : ''; };
  set('#badgeLiked', state.liked.length);
  set('#badgePlaylists', state.playlists.length);
  set('#badgeLocal', state.localTracks.length);
}

// ---------------------------------------------------------------------------
// 图标 / 行模板
// ---------------------------------------------------------------------------
const DL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a1 1 0 0 1 1 1v9.6l3.3-3.3a1 1 0 0 1 1.4 1.4l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.4L11 13.6V4a1 1 0 0 1 1-1zm-7 15a1 1 0 0 1 1 1v1h12v-1a1 1 0 1 1 2 0v2a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1z"/></svg>';

function rowHTML(track, idx, kind, opts) {
  opts = opts || {};
  const meta = kind === 'local' ? track.meta : track;
  const key = tkey(meta);
  const active = state.current && tkey(state.current.meta) === key;
  const playing = active && !audio.paused && !audio.ended;
  const liked = kind !== 'local' && isLiked(meta);
  let coverSrc = '';
  if (kind === 'local') coverSrc = track.cover_data || '';
  else if (track.token) coverSrc = '/api/cover/' + encodeURIComponent(track.token);
  let cover = '';
  if (coverSrc) cover = '<img src="' + esc(coverSrc) + '" alt="" loading="lazy" onerror="this.remove()">';
  let badges = '';
  if (meta.lossless) badges += '<span class="tag orig">无损</span>';
  if (kind === 'local') badges += '<span class="tag orig">本地</span>';
  const srcLabel = (kind === 'local' ? '本地' : (meta.source_label || meta.source || '')).replace('MusicClient', '');
  let acts = '';
  if (kind !== 'local') {
    acts += '<button class="act-btn act-like' + (liked ? ' liked' : '') + '" data-act="like" title="' + (liked ? '取消喜欢' : '喜欢') + '">' + (liked ? '♥' : '♡') + '</button>';
    acts += '<button class="act-btn act-playlist" data-act="playlist" title="添加到歌单">＋</button>';
    acts += '<button class="act-btn act-dl' + (opts.downloaded ? ' dl-ok' : '') + '" data-act="download" title="' + (opts.downloaded ? '已在本机' : '下载到本地音乐库') + '">' + DL_SVG + '</button>';
  } else {
    acts += '<button class="act-btn act-dl" data-act="export" title="导出音频文件">' + DL_SVG + '</button>';
  }
  if (opts.removable) acts += '<button class="act-btn" data-act="' + opts.removable + '" title="' + (opts.removeTitle || '移除') + '">✕</button>';
  return '<div class="track-row' + (active ? ' active' : '') + (playing ? ' is-playing' : '') + '" data-idx="' + idx + '" data-kind="' + kind + '">' +
    '<div class="tr-num"><span>' + (idx + 1) + '</span><span class="playing-bars"><i></i><i></i><i></i></span></div>' +
    '<div class="tr-cover">' + cover + '<span class="ph">♪</span></div>' +
    '<div class="tr-info"><div class="tr-title"><span class="name">' + esc(meta.song_name || '未知曲目') + '</span>' + badges + '</div>' +
    '<div class="tr-artist">' + esc(meta.singers || '未知艺人') + '</div></div>' +
    '<div class="tr-album">' + esc(meta.album || '—') + '</div>' +
    '<div class="tr-dur">' + esc(meta.duration || '') + '</div>' +
    '<div class="tr-src"><span class="src-badge' + (meta.lossless ? ' lossless' : '') + '">' + esc((meta.ext || '').toUpperCase() || '音频') + '</span><span class="src-badge">' + esc(srcLabel) + '</span></div>' +
    '<div class="tr-acts">' + acts + '</div></div>';
}
function listHeadHTML() {
  return '<div class="list-head"><span></span><span></span><span>标题</span><span class="col-album">专辑</span><span>时长</span><span>音源 / 格式</span><span></span></div>';
}
function isLiked(t) { const k = likeKey(t); return state.liked.some(x => likeKey(x) === k); }
function localExists(t) { const k = tkey(t); return state.localTracks.some(x => tkey(x.meta) === k); }

// ---------------------------------------------------------------------------
// 导航与页面渲染
// ---------------------------------------------------------------------------
function navigate(view, opts) {
  opts = opts || {};
  if (view === 'playlist') { state.playlistId = opts.id; state.view = 'playlist'; }
  else if (view === 'results' && !state.searchQuery && !state.searching) { state.view = 'discover'; }
  else state.view = view;
  if (view !== 'playlist') state.playlistId = view === 'playlists' ? state.playlistId : state.playlistId;
  renderNav();
  renderMain();
  window.scrollTo({ top: 0, behavior: 'instant' });
  closeQueueIfMobile();
}
function renderNav() {
  const active = state.view === 'playlist' ? 'playlists' : state.view;
  $$('.nav-item').forEach(el => el.classList.toggle('active', el.dataset.view === active));
  updateBadges();
}
function setContent(html) { content.innerHTML = html; }

function renderMain() {
  switch (state.view) {
    case 'discover': return renderDiscover();
    case 'results': return renderResults();
    case 'liked': return renderLiked();
    case 'playlists': return renderPlaylists();
    case 'playlist': return renderPlaylistDetail();
    case 'recent': return renderRecent();
    case 'local': return renderLocal();
    default: return renderDiscover();
  }
}

function sourceChipsHTML() {
  return state.sources.map(s => {
    const on = state.enabled.has(s.id);
    const st = state.sourceStatus[s.id];
    let extra = '';
    if (st && state.view === 'results') {
      if (st.state === 'loading') extra = '<span class="state spin"></span>';
      else if (st.state === 'done') extra = '<span class="state">' + st.count + ' 首' + (st.timed_out ? ' · 部分' : '') + '</span>';
      else if (st.state === 'error') extra = '<span class="state">失败</span>';
    }
    return '<button class="src-chip' + (on ? ' on' : '') + '" data-source="' + s.id + '" type="button"><span class="tick"></span>' + esc(s.label) + extra + '</button>';
  }).join('');
}
function renderDiscover() {
  const hist = state.history.slice(0, 6);
  setContent(
    '<section class="hero">' +
      '<div class="eyebrow">XIANZHU MUSIC · 免费听歌</div>' +
      '<h2>听见好音乐</h2>' +
      '<p>输入歌名或歌手，多个音乐源同时为你搜索；在线播放、歌词、歌单收藏、下载到本地离线听，统统一站搞定。</p>' +
      '<div class="hero-actions">' +
        '<button class="hero-chip" data-q="周杰伦 晴天">🔥 周杰伦 晴天</button>' +
        '<button class="hero-chip" data-q="邓紫棋 泡沫">🎵 邓紫棋 泡沫</button>' +
        '<button class="hero-chip" data-q="陈奕迅 十年">🎧 陈奕迅 十年</button>' +
      '</div>' +
    '</section>' +
    '<div class="source-panel"><span class="sp-label">音乐源（推荐：网易云 / QQ / 米兔 / 酷我；酷狗为实验源）</span>' + sourceChipsHTML() + '</div>' +
    '<div class="section-head"><h3>大家都在搜</h3><span class="sub">点击直接搜索</span></div>' +
    '<div class="hot-grid">' + HOT.map((h, i) => '<button class="hot-tag" data-q="' + esc(h) + '"><span>' + (i + 1) + '</span>' + esc(h) + '</button>').join('') + '</div>' +
    (hist.length ? '<div class="section-head"><h3>搜索历史</h3><span class="sub"><button class="link-btn" data-action="clear-history">清空</button></span></div><div class="hot-grid">' + hist.map(h => '<button class="hot-tag" data-q="' + esc(h) + '">' + esc(h) + '</button>').join('') + '</div>' : '') +
    '<div class="section-head"><h3>我的音乐</h3></div>' +
    '<div class="feature-row">' +
      '<div class="feature-card" data-goto="liked"><div class="fc-ico">♥</div><b>我的喜欢</b><span>' + (state.liked.length ? state.liked.length + ' 首喜欢的歌曲' : '点亮红心，把喜欢的歌收进来') + '</span></div>' +
      '<div class="feature-card" data-goto="playlists"><div class="fc-ico">☰</div><b>我的歌单</b><span>' + (state.playlists.length ? state.playlists.length + ' 个歌单' : '按心情创建自己的歌单') + '</span></div>' +
      '<div class="feature-card" data-goto="local"><div class="fc-ico">⇩</div><b>本地音乐</b><span>' + (state.localTracks.length ? state.localTracks.length + ' 首已下载，离线也能听' : '下载歌曲到本机，没网也能听') + '</span></div>' +
    '</div>'
  );
}

function renderResults() {
  if (!state.searchQuery && !state.searching) {
    setContent('<div class="empty-state"><div class="big">⌕</div><h3>还没有搜索</h3><p>在顶部搜索框输入歌名或歌手，开始听歌吧。</p><button class="red-btn" data-goto="discover">去发现音乐</button></div>');
    return;
  }
  setContent(
    '<div class="page-head"><h2>搜索「' + esc(state.searchQuery) + '」</h2><div class="desc" id="resStatus"></div>' +
    '<div class="page-actions"><button class="ghost-btn small-btn" data-action="play-all-results">▶ 播放全部</button></div></div>' +
    '<div class="source-panel"><span class="sp-label">音乐源</span>' + sourceChipsHTML() + '<span class="sp-label" style="margin-left:auto;font-size:12px">切换后重新搜索即可生效</span></div>' +
    listHeadHTML() + '<div class="track-list" id="resultList"></div>'
  );
  updateResultsUI();
}
function resultStatusText() {
  const total = state.results.length;
  const active = Object.values(state.sourceStatus);
  const pending = active.filter(s => s.state === 'loading').length;
  const errors = active.filter(s => s.state === 'error').length;
  if (state.searching) return '正在搜索… 已找到 ' + total + ' 首' + (pending ? '，' + pending + ' 个源仍在解析' : '');
  if (!total) return errors ? '各音乐源暂时没有返回结果，请稍后重试或换个关键词' : '没有找到相关歌曲';
  return '共 ' + total + ' 首' + (errors ? '（' + errors + ' 个源搜索失败）' : '');
}
function updateResultsUI() {
  if (state.view !== 'results') return;
  const status = $('#resStatus'); if (status) status.textContent = resultStatusText();
  const list = $('#resultList'); if (!list) return;
  state.viewItems = state.results.map(t => ({ kind: 'remote', track: t }));
  if (!state.results.length) {
    list.innerHTML = state.searching
      ? '<div class="empty-state"><div class="big"><span class="state spin" style="display:inline-block;width:30px;height:30px;border:3px solid rgba(255,255,255,.2);border-top-color:#ff5968;border-radius:50%"></span></div><h3>正在为你搜索…</h3><p>不同音乐源速度不同，结果会一首一首浮现。</p></div>'
      : '<div class="empty-state"><div class="big">🎧</div><h3>没有找到相关歌曲</h3><p>试试换个关键词，或者在搜索页多勾选几个音乐源。</p></div>';
  } else {
    list.innerHTML = state.results.map((t, i) => rowHTML(t, i, 'remote', { downloaded: localExists(t) })).join('') +
      (state.searching ? '<div class="list-foot">仍在搜索其它结果…</div>' : '<div class="list-foot">— 已经到底啦 —</div>');
  }
  // 更新源 chip 的事件
  $$('.source-panel .src-chip').forEach(el => el.classList.toggle('on', state.enabled.has(el.dataset.source)));
}

function renderLiked() {
  state.viewItems = state.liked.map(t => ({ kind: 'ref', track: t }));
  setContent(
    '<div class="page-head"><h2>♥ 我的喜欢</h2><div class="desc">' + (state.liked.length ? state.liked.length + ' 首歌曲 · 红心歌曲已上传云端，点开直接在线播放' : '点亮红心，喜欢的歌会上传到云端，下次打开直接在线播放') + '</div>' +
    '<div class="page-actions">' + (state.liked.length ? '<button class="red-btn" data-action="play-all-list">▶ 播放全部</button>' : '') + '</div></div>' +
    '<div class="cloud-sync">' +
      '<div class="cs-row"><span class="cs-label">我的云端同步码</span><code class="cs-code" id="cloudCodeText">' + esc(cloudCode()) + '</code><button class="cs-btn" id="cloudCopyBtn">复制</button></div>' +
      '<div class="cs-row cs-input-row"><input id="cloudCodeInput" type="text" maxlength="64" placeholder="粘贴另一台设备的同步码，例如 xz4f9a..." autocomplete="off" spellcheck="false"><button class="red-btn cs-save-btn" id="cloudCodeSave">使用此同步码</button></div>' +
      '<div class="cs-hint">电脑和手机填同一个同步码后，两端本机已有的喜欢也会自动上传合并到云端；之后任一台新增/取消红心都会同步到另一端。</div>' +
      '<div class="cs-status" id="cloudSyncStatus">' + esc(state.cloudStatusText || '') + '</div>' +
    '</div>' +
    (state.liked.length
      ? listHeadHTML() + '<div class="track-list">' + state.viewItems.map((it, i) => rowHTML(it.track, i, 'ref', { downloaded: localExists(it.track) || state.cloudMap.has(tkey(it.track)) })).join('') + '</div>'
      : '<div class="empty-state"><div class="big">♡</div><h3>还没有喜欢的歌曲</h3><p>在搜索或播放时点一下红心，喜欢的歌就会出现在这里。</p><button class="red-btn" data-goto="discover">去发现音乐</button></div>')
  );
}

function renderPlaylists() {
  const cards = state.playlists.map(p =>
    '<div class="pl-card" data-playlist="' + esc(p.id) + '">' +
      '<button class="pl-del" data-act="delete-playlist" data-id="' + esc(p.id) + '" title="删除歌单">✕</button>' +
      '<div class="pl-cover">' + (p.tracks.length ? '♫' : '＋') + '</div>' +
      '<h4>' + esc(p.name) + '</h4><p>' + p.tracks.length + ' 首歌曲</p></div>').join('');
  setContent(
    '<div class="page-head"><h2>我的歌单</h2><div class="desc">' + (state.playlists.length ? '共 ' + state.playlists.length + ' 个歌单' : '创建歌单，把喜欢的歌按心情分类') + '</div></div>' +
    '<div class="pl-new"><input id="newPlaylistName" maxlength="20" placeholder="输入新歌单名称…"><button class="red-btn" data-action="create-playlist">＋ 新建歌单</button></div>' +
    (state.playlists.length
      ? '<div class="pl-grid" style="margin-top:18px">' + cards + '</div>'
      : '<div class="empty-state"><div class="big">☰</div><h3>还没有歌单</h3><p>在上方输入名称创建一个歌单，再在歌曲右侧点「＋」把歌加进来。</p></div>')
  );
}

function currentPlaylist() { return state.playlists.find(p => p.id === state.playlistId); }
function renderPlaylistDetail() {
  const p = currentPlaylist();
  if (!p) { state.view = 'playlists'; return renderPlaylists(); }
  state.viewItems = p.tracks.map(t => ({ kind: 'ref', track: t }));
  setContent(
    '<div class="page-head"><button class="ghost-btn small-btn" data-goto="playlists">← 全部歌单</button><h2>' + esc(p.name) + '</h2><div class="desc">' + p.tracks.length + ' 首歌曲</div>' +
    '<div class="page-actions">' + (p.tracks.length ? '<button class="red-btn" data-action="play-all-list">▶ 播放全部</button>' : '') + '<button class="ghost-btn small-btn danger" data-action="delete-current-playlist">删除歌单</button></div></div>' +
    (p.tracks.length
      ? listHeadHTML() + '<div class="track-list">' + state.viewItems.map((it, i) => rowHTML(it.track, i, 'ref', { removable: 'rm-playlist', removeTitle: '从歌单移除', downloaded: localExists(it.track) })).join('') + '</div>'
      : '<div class="empty-state"><div class="big">♫</div><h3>歌单还是空的</h3><p>去搜索歌曲，点歌曲右侧的「＋」把它加到这个歌单里。</p><button class="red-btn" data-goto="discover">去发现音乐</button></div>')
  );
}

function renderRecent() {
  state.viewItems = state.recent.map(r => ({ kind: 'ref', track: r.track || r }));
  setContent(
    '<div class="page-head"><h2>最近播放</h2><div class="desc">' + (state.recent.length ? '最近听过 ' + state.recent.length + ' 首' : '还没有播放记录') + '</div>' +
    '<div class="page-actions">' + (state.recent.length ? '<button class="red-btn" data-action="play-all-list">▶ 播放全部</button><button class="ghost-btn small-btn" data-action="clear-recent">清空记录</button>' : '') + '</div></div>' +
    (state.recent.length
      ? listHeadHTML() + '<div class="track-list">' + state.viewItems.map((it, i) => rowHTML(it.track, i, 'ref', { downloaded: localExists(it.track) })).join('') + '</div>'
      : '<div class="empty-state"><div class="big">◷</div><h3>还没有播放记录</h3><p>听过的歌曲会自动出现在这里，方便随时再听。</p><button class="red-btn" data-goto="discover">去发现音乐</button></div>')
  );
}

function renderLocal() {
  const list = state.localTracks.slice();
  state.viewItems = list.map(t => ({ kind: 'local', track: t }));
  const total = list.reduce((a, b) => a + (b.size || (b.blob ? b.blob.size : 0)), 0);
  setContent(
    '<div class="page-head"><h2>本地音乐</h2><div class="desc">已下载 ' + list.length + ' 首 · 占用 ' + fmtSize(total) + ' · 存在此设备上，断网也能播放</div>' +
    '<div class="page-actions">' + (list.length ? '<button class="red-btn" data-action="play-all-list">▶ 播放全部</button>' : '') + '</div></div>' +
    (list.length
      ? listHeadHTML() + '<div class="track-list">' + state.viewItems.map((it, i) => rowHTML(it.track, i, 'local', { removable: 'rm-local', removeTitle: '从本地音乐库删除' })).join('') + '</div>'
      : '<div class="empty-state"><div class="big">⇩</div><h3>本地音乐库还是空的</h3><p>在搜索结果的歌曲右侧点下载按钮，音频会保存到这台设备上；之后即使没有网络也能播放。</p><button class="red-btn" data-goto="discover">去发现音乐</button></div>')
  );
}

// ---------------------------------------------------------------------------
// 搜索（SSE）
// ---------------------------------------------------------------------------
function normalizeTrack(t) {
  if (!t.cover_url && t.token) t.cover_url = '/api/cover/' + t.token;
  return t;
}
function doSearch(q) {
  q = String(q || '').trim();
  if (!q) { toast('请输入歌名、歌手或专辑'); return; }
  const enabled = state.sources.filter(s => state.enabled.has(s.id)).map(s => s.id);
  if (!enabled.length) { toast('请至少选择一个音乐源'); return; }
  if (state.es) { try { state.es.close(); } catch (e) {} state.es = null; }
  $('#searchInput').value = q;
  state.searchQuery = q; state.searching = true; state.results = []; state.viewItems = []; state.sourceStatus = {};
  state.history = [q].concat(state.history.filter(x => x !== q)).slice(0, 12); LS.set('xz_history', state.history);
  enabled.forEach(id => { state.sourceStatus[id] = { state: 'loading' }; });
  navigate('results');
  const qs = new URLSearchParams({ q: q, sources: enabled.join(',') });
  let es;
  try { es = new EventSource('/api/search?' + qs.toString()); }
  catch (e) { state.searching = false; toast('搜索连接失败'); updateResultsUI(); return; }
  state.es = es;
  const mine = () => state.es === es;
  es.addEventListener('result', ev => {
    if (!mine()) return;
    let t; try { t = JSON.parse(ev.data); } catch (e) { return; }
    normalizeTrack(t);
    if (!state.results.some(x => x.token === t.token)) {
      const pr = sourcePriority(t);
      let pos = state.results.findIndex(x => sourcePriority(x) > pr);
      if (pos < 0) state.results.push(t); else state.results.splice(pos, 0, t);
      state.tokenCache.set(tkey(t), t);
    }
    updateResultsUI();
  });
  es.addEventListener('source_start', ev => {
    if (!mine()) return;
    try { const d = JSON.parse(ev.data); state.sourceStatus[d.source] = { state: 'loading' }; } catch (e) {}
    updateResultsUI();
  });
  es.addEventListener('source_done', ev => {
    if (!mine()) return;
    try { const d = JSON.parse(ev.data); state.sourceStatus[d.source] = { state: 'done', count: d.count, timed_out: !!d.timed_out }; } catch (e) {}
    updateResultsUI();
  });
  es.addEventListener('source_error', ev => {
    if (!mine()) return;
    try { const d = JSON.parse(ev.data); state.sourceStatus[d.source] = { state: 'error' }; } catch (e) {}
    updateResultsUI();
  });
  es.addEventListener('done', () => {
    if (!mine()) return;
    state.searching = false;
    try { es.close(); } catch (e) {}
    state.es = null;
    if (state.view === 'results') renderResults();
  });
  es.onerror = () => {
    if (!mine()) return;
    try { es.close(); } catch (e) {}
    if (state.searching) {
      state.searching = false; state.es = null;
      Object.keys(state.sourceStatus).forEach(k => { if (state.sourceStatus[k].state === 'loading') state.sourceStatus[k] = { state: 'error' }; });
      updateResultsUI();
      if (!state.results.length) toast('搜索连接中断，请检查网络后重试');
    }
  };
}

// ---------------------------------------------------------------------------
// 解析 & 播放
// ---------------------------------------------------------------------------
async function resolveTrack(ref) {
  const key = tkey(ref);
  const cached = state.tokenCache.get(key);
  if (cached && cached.token) return cached;
  const qs = new URLSearchParams({ name: ref.song_name || '', singers: ref.singers || '', source: ref.source || 'MiguMusicClient', root: ref.root_source || '' });
  const resp = await fetch('/api/resolve?' + qs.toString(), { cache: 'no-store' });
  if (!resp.ok) {
    let msg = '没有找到可播放的音源';
    try { const j = await resp.json(); if (j.error === 'not_found') msg = '这首歌暂时没找到可播放的音源，可以试试重新搜索'; } catch (e) {}
    throw new Error(msg);
  }
  const t = normalizeTrack(await resp.json());
  state.tokenCache.set(key, t);
  return t;
}

function addRecent(meta) {
  const key = tkey(meta);
  state.recent = [{ track: refOf(meta), at: Date.now() }].concat(state.recent.filter(r => tkey(r.track || r) !== key)).slice(0, 100);
  persistState();
}

function updateNowPlaying() {
  const cur = state.current;
  const meta = cur ? cur.meta : null;
  $('#npTitle').textContent = meta ? meta.song_name : '未在播放';
  $('#npArtist').textContent = meta ? meta.singers : '选一首歌开始';
  $('#npSrc').textContent = meta ? (cur.kind === 'local' ? '本地' : cur.kind === 'cloud' ? ('云端' + (meta.source_label ? ' · ' + meta.source_label : '')) : ((meta.ext || '').toUpperCase() + (meta.source_label ? ' · ' + meta.source_label : ''))) : '';
  const src = cur ? (cur.kind === 'local' ? (cur.track.cover_data || '') : cur.kind === 'cloud' ? '' : (cur.track.token ? '/api/cover/' + encodeURIComponent(cur.track.token) : '')) : '';
  [['#npCover', '#npFallback'], ['#lyCover', '.np-fallback']].forEach(pair => {
    const img = $(pair[0]);
    const fb = img && img.parentElement ? img.parentElement.querySelector('.np-fallback') : null;
    if (!img) return;
    if (src) { img.src = src; img.hidden = false; if (fb) fb.style.display = 'none'; }
    else { img.removeAttribute('src'); img.hidden = true; if (fb) fb.style.display = ''; }
  });
  const liked = meta && cur.kind !== 'local' && isLiked(meta);
  $('#npLike').classList.toggle('liked', !!liked);
  $('#npLike').textContent = liked ? '♥' : '♡';
  $('#npLike').title = cur && cur.kind === 'local' ? '本地歌曲' : (liked ? '取消喜欢' : '喜欢');
  $('#lyTitle').textContent = meta ? meta.song_name : '未在播放';
  $('#lyArtist').textContent = meta ? meta.singers + (meta.album ? ' · ' + meta.album : '') : '';
  const bg = $('#lyricsBg');
  bg.style.backgroundImage = '';
  document.title = meta ? (meta.song_name + ' - ' + meta.singers + ' · 弦柱') : '弦柱 · 听见好音乐';
  updateMediaSession();
}
function updatePlayUI() {
  const playing = !audio.paused && !audio.ended && !!state.current;
  // 注意：SVG 元素没有 HTMLElement.hidden 的属性反射，必须直接操作 hidden 属性
  const setHidden = (el, hide) => { if (!el) return; if (hide) el.setAttribute('hidden', ''); else el.removeAttribute('hidden'); };
  setHidden($('#playBtn .ic-play'), playing);
  setHidden($('#playBtn .ic-pause'), !playing);
  $('#playBtn').setAttribute('aria-label', playing ? '暂停' : '播放');
  $('#lyPlay').textContent = playing ? '⏸' : '▶';
  $('#discBtn').classList.toggle('spinning', playing);
  $$('#content .track-row').forEach(row => {
    const item = state.viewItems[+row.dataset.idx];
    const on = item && state.current && tkey(item.kind === 'local' ? item.track.meta : item.track) === tkey(state.current.meta);
    row.classList.toggle('active', !!on);
    row.classList.toggle('is-playing', !!(on && playing));
  });
  if ('mediaSession' in navigator) { try { navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'; } catch (e) {} }
  updateNowPlaying();
  postMediaState();
}
function postMediaState() {
  if (window.parent === window) return;
  try {
    const cur = state.current;
    window.parent.postMessage({
      source: 'xianzhu-app', type: 'media-state',
      playing: !!(cur && !audio.paused && !audio.ended),
      title: cur && cur.meta ? (cur.meta.song_name || '未知曲目') : '弦柱',
      artist: cur && cur.meta ? (cur.meta.singers || '') : '',
      durationMs: isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : 0,
      positionMs: isFinite(audio.currentTime) ? Math.round(audio.currentTime * 1000) : 0,
      canPrev: state.queue.length > 1, canNext: state.queue.length > 1
    }, '*');
  } catch (e) {}
}
function setPlayIntent(v) {
  state.playIntent = !!v;
  if (!state.playIntent) {
    if (state.autoResumeTimer) { clearTimeout(state.autoResumeTimer); state.autoResumeTimer = null; }
  } else {
    state.autoResumeAttempts = 0;
  }
}
function scheduleAutoResume() {
  // 只在切到后台/其他 App 时做有限次恢复尝试，避免与系统音频焦点互相争抢造成“一停一放”
  if (!document.hidden) return;
  if (!state.playIntent || !state.current) return;
  if (state.autoResumeTimer) return;
  if (state.autoResumeAttempts >= 4) return;
  const now = Date.now();
  if (now - (state.lastAutoResumeAt || 0) < 900) return;
  state.lastAutoResumeAt = now;
  state.autoResumeTimer = setTimeout(() => {
    state.autoResumeTimer = null;
    if (!state.playIntent || !state.current) return;
    if (audio.paused && !audio.ended && audio.src) {
      state.autoResumeAttempts++;
      audio.play().catch(() => {});
    }
  }, 450);
}
window.addEventListener('message', e => {
  const d = e.data;
  if (!d || d.source !== 'xianzhu-native' || d.type !== 'media-command') return;
  const cmd = String(d.command || '');
  if (cmd === 'toggle') togglePlay();
  else if (cmd === 'pause') { setPlayIntent(false); try { audio.pause(); } catch (e) {} }
  else if (cmd === 'stop') { setPlayIntent(false); try { audio.pause(); audio.currentTime = 0; } catch (e) {} savePlaybackState(); }
  else if (cmd === 'next') playNext(false);
  else if (cmd === 'prev') playPrev();
  else if (cmd === 'resume-if-playing') {
    if (state.playIntent && audio.paused && !audio.ended) {
      audio.play().catch(() => {});
    }
  }
  setTimeout(postMediaState, 60);
});
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const cur = state.current; if (!cur) return;
  const meta = cur.meta;
  try {
    let artwork = [];
    const src = cur.kind === 'local' ? cur.track.cover_data : cur.kind === 'cloud' ? '' : (cur.track.token ? '/api/cover/' + cur.track.token : '');
    if (src) artwork = [{ src: new URL(src, location.href).href }];
    navigator.mediaSession.metadata = new MediaMetadata({ title: meta.song_name, artist: meta.singers, album: meta.album || '弦柱', artwork: artwork });
  } catch (e) {}
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const safe = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) {} };
  safe('play', () => { if (audio.paused) { setPlayIntent(true); audio.play().catch(() => {}); } });
  safe('pause', () => { setPlayIntent(false); audio.pause(); });
  safe('previoustrack', () => playPrev());
  safe('nexttrack', () => playNext(false));
  safe('seekto', d => { if (d && d.seekTime != null && isFinite(d.seekTime)) audio.currentTime = d.seekTime; });
}

// ---------------------------------------------------------------------------
// 上次听歌进度 / 播放列表持久化
//   - 队列、当前歌曲、进度(秒) 存在 localStorage: xz_playback_state
//   - 下次打开只保留「我的喜欢」里的歌；搜索时临时加进队列但没点红心的歌会被剔除
//   - 恢复时已喜欢的歌走云端文件（playRef -> playCloud），不再找源
// ---------------------------------------------------------------------------
const PLAYBACK_KEY = 'xz_playback_state';
function playbackItemSnapshot(q) {
  if (!q) return null;
  if (q.kind === 'local') {
    if (!q.track || !q.track.meta) return null;
    return { kind: 'local', id: q.track.id || '', meta: refOf(q.track.meta) };
  }
  const meta = q.kind === 'cloud' ? q.track : (q.track && q.track.meta ? q.track.meta : q.track);
  if (!meta) return null;
  return { kind: 'ref', meta: refOf(meta) };
}
function savePlaybackState() {
  if (state.restoringPlayback) return;
  const queue = (state.queue || []).map(playbackItemSnapshot).filter(Boolean);
  let progress = 0;
  if (state.pendingSeek != null) progress = +state.pendingSeek || 0;
  else if (state.current && isFinite(audio.currentTime)) progress = audio.currentTime || 0;
  const currentKey = state.current && state.current.meta ? tkey(state.current.meta) : null;
  LS.set(PLAYBACK_KEY, {
    queue: queue, index: state.index, currentKey: currentKey,
    progress: Math.max(0, progress), savedAt: Date.now()
  });
  state.lastProgressSave = Date.now();
}
function restorePlaybackState() {
  const saved = LS.get(PLAYBACK_KEY, null);
  if (!saved || !Array.isArray(saved.queue) || !saved.queue.length) return false;
  const kept = [], seen = new Set();
  const seenLike = new Set();
  for (const raw of saved.queue) {
    if (!raw || !raw.meta) continue;
    const ref = refOf(raw.meta);
    const key = tkey(ref);
    if (seen.has(key)) continue;
    // 核心规则：没有加入「我的喜欢」的歌，下次打开直接从上次播放列表剔除
    if (!isLiked(ref)) continue;
    const lk = likeKey(ref);
    if (seenLike.has(lk)) continue;
    seenLike.add(lk);
    seen.add(key);
    kept.push({ kind: 'ref', track: ref });
  }
  if (!kept.length) { LS.remove(PLAYBACK_KEY); return false; }
  let idx = -1;
  if (saved.currentKey) idx = kept.findIndex(q => tkey(q.track) === saved.currentKey);
  let progress = 0;
  if (idx >= 0) {
    progress = Math.max(0, +saved.progress || 0);
  } else {
    // 上次停在的那首不在喜欢里被剔除：从剔除后列表相近位置开始，进度归零
    idx = Math.min(Math.max(0, +saved.index || 0), kept.length - 1);
    progress = 0;
  }
  state.queue = kept;
  state.index = idx;
  renderQueue();
  // 恢复列表与进度，但不自动播放；等用户点播放键后从上次进度继续
  playQueueItem(idx, { startAt: progress, autoPlay: false });
  try { toast('已恢复上次播放列表' + (progress > 0 ? '，停在 ' + fmtTime(progress) + '，点击播放继续' : '，点击播放开始'), 3200); } catch (e) {}
  return true;
}

function playRemote(track, opts) {
  state.retried = false;
  const startAt = opts && opts.startAt > 0 ? +opts.startAt : 0;
  const autoPlay = !(opts && opts.autoPlay === false);
  setPlayIntent(autoPlay);
  state.current = { kind: 'remote', meta: refOf(track), track: track };
  state.lyricFor = null; state.lyrics = []; state.lyricIndex = -1;
  state.pendingSeek = startAt;
  audio.src = '/api/stream/' + encodeURIComponent(track.token);
  audio.load();
  state.tokenCache.set(tkey(track), track);
  addRecent(refOf(track));
  loadLyrics(track);
  savePlaybackState();
  if (autoPlay) {
    audio.play().catch(err => {
      if (err && err.name !== 'AbortError') { toast('播放失败：' + (err.message || err)); }
    });
  }
  updatePlayUI(); refreshRowMeta();
  if (state.view === 'liked' || state.view === 'recent' || state.view === 'playlist') renderMain();
}
// ---------------------------------------------------------------------------
// 云端喜欢曲库：点红心时上传整首音频到服务器持久目录；喜欢列表直接在线播放
// ---------------------------------------------------------------------------
function cloudCode() {
  if (state.cloudCode) return state.cloudCode;
  let c = LS.get('xz_cloud_code', null);
  if (!c || !/^[A-Za-z0-9_-]{8,64}$/.test(String(c))) {
    const arr = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(arr);
    else for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
    c = 'xz' + Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    LS.set('xz_cloud_code', c);
  }
  state.cloudCode = String(c);
  return state.cloudCode;
}
function cloudAudioUrl(item) {
  return '/api/cloud/' + encodeURIComponent(cloudCode()) + '/audio/' + encodeURIComponent(item.id);
}
function cloudUniqueCount() { return state.cloudLikeKeys.size; }
function updateCloudSyncText(text) {
  if (text !== undefined) state.cloudStatusText = text;
  const el = $('#cloudSyncStatus');
  if (el) el.textContent = state.cloudStatusText || '';
}
function cloudKnownGet(code) {
  const m = LS.get('xz_cloud_known', {});
  return new Set(Array.isArray(m[code]) ? m[code] : []);
}
function cloudKnownSet(code, set) {
  const m = LS.get('xz_cloud_known', {});
  m[code] = Array.from(set);
  LS.set('xz_cloud_known', m);
}
function cloudQualityScore(it) {
  const ext = String((it && it.ext) || '').toLowerCase();
  let s = 0;
  if (it && it.lossless) s += 1000;
  if (ext === 'flac' || ext === 'wav') s += 300;
  else if (ext === 'm4a' || ext === 'aac') s += 60;
  else if (ext === 'mp3') s += 80;
  s += Math.min(200, Math.log10(Math.max(1, +(it && it.size) || 1)) * 25);
  return s;
}
function betterCloudItem(a, b) {
  const sa = cloudQualityScore(a), sb = cloudQualityScore(b);
  if (sa !== sb) return sa > sb;
  const za = +(a.size || 0), zb = +(b.size || 0);
  if (za !== zb) return za > zb;
  return String(a.id || '') < String(b.id || '');
}
function dedupeLikedLocal() {
  const seen = new Set(), out = [];
  for (const x of state.liked) {
    const k = likeKey(x);
    if (seen.has(k)) continue;
    seen.add(k); out.push(x);
  }
  if (out.length !== state.liked.length) { state.liked = out; persistState(); updateBadges(); }
}
async function loadCloudLibrary(replaceLiked) {
  try {
    const codeAtStart = cloudCode();
    const r = await fetch('/api/cloud/' + encodeURIComponent(codeAtStart) + '/library', { cache: 'no-store' });
    if (!r.ok) { updateCloudSyncText('读取云端喜欢失败（HTTP ' + r.status + '）'); return false; }
    if (codeAtStart !== cloudCode()) return false;
    const list = await r.json();
    const arr = Array.isArray(list) ? list : [];
    // 按「歌名 + 歌手」归并同一首歌：不同音源/不同专辑导致的重复只保留一个（优先无损/FLAC/大文件）
    const byLike = new Map();
    const extras = [];
    for (const it of arr) {
      const ref = refOf(it);
      const lk = likeKey(ref);
      const prev = byLike.get(lk);
      if (!prev) byLike.set(lk, { item: it, ref: ref });
      else if (betterCloudItem(it, prev.item)) { extras.push(prev.item); byLike.set(lk, { item: it, ref: ref }); }
      else extras.push(it);
    }
    const cm = new Map();
    for (const pair of byLike.values()) {
      const it = pair.item, ref = pair.ref;
      cm.set(it.key, it); cm.set(tkey(ref), it);
      if (it.id) cm.set('id:' + it.id, it);
    }
    state.cloudMap = cm;
    state.cloudLikeKeys = new Set(byLike.keys());
    const cloudLiked = Array.from(byLike.values()).map(v => v.ref);
    const known = cloudKnownGet(codeAtStart);
    let removedCount = 0;
    // 上一次同步时云端存在、现在云端没有的 = 另一台设备取消了红心，本机也要移除
    // 本机有、云端和已知集合都没有的 = 需要上传合并的本机喜欢（按 likeKey 去重）
    const localSeen = new Map();
    for (const x of state.liked) {
      const lk = likeKey(x);
      if (byLike.has(lk)) continue;
      if (known.has(lk)) { removedCount++; continue; }
      if (!localSeen.has(lk)) localSeen.set(lk, x);
    }
    const localOnly = Array.from(localSeen.values());
    // 合并而不是覆盖：云端已有的 + 本机已有但云端还没有的（稍后自动上传到当前同步码）
    const merged = cloudLiked.concat(localOnly);
    const changed = merged.length !== state.liked.length || merged.some((x, i) => likeKey(x) !== likeKey(state.liked[i] || {}));
    if (changed) { state.liked = merged; persistState(); updateBadges(); }
    // known 用 likeKey（歌名+歌手）记录；uploadLikeToCloud 成功后会加入
    cloudKnownSet(codeAtStart, new Set(byLike.keys()));
    updateCloudSyncText('云端 ' + byLike.size + ' 首' + (localOnly.length ? ' · 本机另有 ' + localOnly.length + ' 首待合并上传' : ' · 已与本机同步') + (removedCount ? ' · 已同步移除 ' + removedCount + ' 首' : '') + (extras.length ? ' · 已清理 ' + extras.length + ' 首重复' : ''));
    if (state.view === 'liked') { if (changed) renderMain(); updateCloudSyncText(); }
    if (localOnly.length) setTimeout(() => syncMissingLikesToCloud(false), 50);
    // 云端同身份重复项（同一歌名+歌手的不同音源版本）后台清理，保留最优版本；正在播放的文件跳过
    if (extras.length) {
      setTimeout(() => {
        extras.forEach(it => {
          if (!it || !it.id) return;
          if (state.current && state.current.track && state.current.track.id === it.id) return;
          cloudRemoveItem(codeAtStart, it.id);
        });
      }, 150);
    }
    return true;
  } catch (e) {
    updateCloudSyncText('读取云端喜欢失败：' + (e.message || e));
    return false;
  }
}
async function syncMissingLikesToCloud(force) {
  if (state.cloudSyncing) return;
  state.cloudSyncing = true;
  try {
    while (true) {
      const missing = state.liked.filter(t => !state.cloudLikeKeys.has(likeKey(t)) && (force || !state.cloudSyncTried.has(likeKey(t))));
      if (!missing.length) break;
      const track = missing[0];
      const key = tkey(track);
      if (!force) state.cloudSyncTried.add(likeKey(track));
      updateCloudSyncText('正在把本机喜欢的「' + (track.song_name || '') + '」合并上传到云端…（还剩 ' + missing.length + ' 首）');
      await uploadLikeToCloud(track, { silent: true });
    }
    const n = cloudUniqueCount();
    updateCloudSyncText('已同步 · 云端 ' + n + ' 首' + (state.liked.length > n ? ' · 有 ' + (state.liked.length - n) + ' 首上传失败，稍后重试' : ' · 两端一致'));
  } finally {
    state.cloudSyncing = false;
  }
}
async function uploadLikeToCloud(track, opts) {
  const silent = !!(opts && opts.silent);
  const key = tkey(track);
  const lk = likeKey(track);
  if (state.cloudLikeKeys.has(lk)) return true;
  if (state.cloudUploading.has(key)) return false;
  state.cloudUploading.add(key);
  try {
    let remote = track && track.token ? track : state.tokenCache.get(key);
    if (!remote || !remote.token) remote = await resolveTrack(track);
    if (!silent) toast('正在把「' + remote.song_name + '」上传到云端…', 2500);
    const codeAtStart = cloudCode();
    const r = await fetch('/api/cloud/like', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: codeAtStart, token: remote.token, track: refOf(remote) }) });
    if (!r.ok) {
      let msg = '';
      try { const j = await r.json(); msg = j.message || j.error || ''; } catch (e) {}
      throw new Error(msg || ('HTTP ' + r.status));
    }
    const item = await r.json();
    if (codeAtStart !== cloudCode()) return false;
    const itemRef = refOf(item), itemLk = likeKey(itemRef);
    state.cloudMap.set(key, item); state.cloudMap.set(tkey(itemRef), item); state.cloudMap.set(item.key, item);
    if (item.id) state.cloudMap.set('id:' + item.id, item);
    state.cloudLikeKeys.add(lk); state.cloudLikeKeys.add(itemLk);
    const known = cloudKnownGet(codeAtStart); known.add(lk); known.add(itemLk); cloudKnownSet(codeAtStart, known);
    if (!isLiked(track)) { await removeLikeFromCloud(track); return false; }
    if (!silent) toast('「' + remote.song_name + '」已上传到云端，下次直接在线播放', 3200);
    if (state.view === 'liked') { if (!silent) renderMain(); updateCloudSyncText(); }
    return true;
  } catch (e) {
    if (!silent) toast('已喜欢，但上传云端失败：' + (e.message || e), 3600);
    else updateCloudSyncText('「' + (track.song_name || '') + '」合并上传失败：' + (e.message || e));
    return false;
  } finally {
    state.cloudUploading.delete(key);
  }
}
async function removeLikeFromCloud(track) {
  const lk = likeKey(track), code = cloudCode(), key = tkey(track);
  const uniq = new Map();
  Array.from(state.cloudMap.values()).forEach(it => { if (it && it.id) uniq.set(it.id, it); });
  let matches = Array.from(uniq.values()).filter(it => likeKey(refOf(it)) === lk);
  if (!matches.length) {
    const exact = state.cloudMap.get(key);
    if (exact && exact.id) matches = [exact];
    else if (track.cloud_id) matches = [{ id: track.cloud_id }];
  }
  // 删除所有同身份（歌名+歌手）的云端重复项，避免取消后又被另一条云端记录带回来
  for (const it of matches) {
    for (const [k, v] of Array.from(state.cloudMap.entries())) {
      if (v && v.id === it.id) state.cloudMap.delete(k);
    }
    state.cloudLikeKeys.delete(lk);
    if (it.id) { await cloudRemoveItem(code, it.id); }
  }
  state.cloudLikeKeys.delete(lk);
  const known = cloudKnownGet(code); known.delete(lk); cloudKnownSet(code, known);
  if (state.view === 'liked') { renderMain(); updateCloudSyncText(); }
}
async function cloudRemoveItem(code, id) {
  // ms.show 公网网关会拦截 DELETE，用 POST /unlike 等价接口删除云端喜欢
  try {
    const r = await fetch('/api/cloud/' + encodeURIComponent(code) + '/unlike/' + encodeURIComponent(id), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    return r.ok;
  } catch (e) { return false; }
}
async function copyCloudCode() {
  const t = cloudCode();
  try { await navigator.clipboard.writeText(t); toast('同步码已复制'); return; } catch (e) {}
  try {
    const ta = document.createElement('textarea'); ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove();
    toast(ok ? '同步码已复制' : '复制失败，请长按/手动选中同步码复制');
  } catch (e) { toast('复制失败，请手动选中同步码复制'); }
}
async function saveCloudCodeFromInput() {
  const inp = $('#cloudCodeInput'); if (!inp) return;
  const code = String(inp.value || '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(code)) { toast('同步码格式不对（应为 8–64 位字母/数字/_/-）'); return; }
  if (code === cloudCode()) { toast('已经在使用这个同步码'); return; }
  state.cloudCode = code; LS.set('xz_cloud_code', code); state.cloudMap = new Map(); inp.value = '';
  state.cloudSyncTried = new Set();
  toast('正在同步云端喜欢…', 2200);
  const ok = await loadCloudLibrary(true);
  const syncedCount = cloudUniqueCount();
  if (ok) toast('同步码已生效：云端 ' + syncedCount + ' 首' + (state.liked.length > syncedCount ? '，本机另有 ' + (state.liked.length - syncedCount) + ' 首正在合并上传…' : '，与本机喜欢已合并'), 3200);
  updateBadges(); renderMain();
  updateCloudSyncText();
}
function playCloud(item, opts) {
  state.retried = false;
  const startAt = opts && opts.startAt > 0 ? +opts.startAt : 0;
  const autoPlay = !(opts && opts.autoPlay === false);
  setPlayIntent(autoPlay);
  state.current = { kind: 'cloud', meta: refOf(item), track: item };
  state.lyricFor = null; state.lyrics = []; state.lyricIndex = -1;
  state.pendingSeek = startAt;
  audio.src = cloudAudioUrl(item);
  audio.load();
  addRecent(refOf(item));
  if (item.lyric) applyLocalLyrics({ id: item.id, lyric: item.lyric }); else loadLyrics(null);
  savePlaybackState();
  if (autoPlay) {
    audio.play().catch(err => { if (err && err.name !== 'AbortError') toast('播放失败：' + (err.message || err)); });
  }
  updatePlayUI(); refreshRowMeta();
  if (state.view === 'liked' || state.view === 'recent' || state.view === 'playlist') renderMain();
}
function applyLocalLyrics(item) {
  const scroll = $('#lyricsScroll');
  const text = item && item.lyric;
  state.lyricFor = item && text ? 'local:' + item.id : null;
  state.lyrics = text ? parseLrc(text) : [];
  state.lyricIndex = -1;
  if (!scroll) return;
  if (!state.lyrics.length) { scroll.innerHTML = '<div class="ly-empty">本地音乐暂无歌词</div>'; return; }
  scroll.innerHTML = lyricsLinesHTML();
  syncLyrics(true);
}
function playLocal(item, opts) {
  state.retried = false;
  const startAt = opts && opts.startAt > 0 ? +opts.startAt : 0;
  const autoPlay = !(opts && opts.autoPlay === false);
  setPlayIntent(autoPlay);
  state.current = { kind: 'local', meta: refOf(item.meta), track: item };
  state.lyricFor = null; state.lyrics = []; state.lyricIndex = -1;
  state.pendingSeek = startAt;
  audio.src = localUrl(item);
  audio.load();
  if (item.lyric) applyLocalLyrics(item); else loadLyrics(null);
  savePlaybackState();
  if (autoPlay) {
    audio.play().catch(err => { if (err && err.name !== 'AbortError') toast('播放失败：' + (err.message || err)); });
  }
  updatePlayUI(); refreshRowMeta();
  if (state.view === 'local') renderMain();
}
async function playRef(ref, opts) {
  const startAt = opts && opts.startAt > 0 ? +opts.startAt : 0;
  state.pendingSeek = startAt;
  // 已点红心并上传到云端的歌：直接播放云端文件，不再向后端找源
  const refKey = tkey(ref);
  const cloudItem = state.cloudMap.get(refKey);
  if (cloudItem) { playCloud(cloudItem, opts); return; }
  // 旧版本缓存到本机 IndexedDB 的歌曲仍可离线播放
  if (!state.localTracks.length && !state.db) { try { await loadLocalTracks(); } catch (e) {} }
  const cachedLocal = state.localTracks.find(x => tkey(x.meta) === refKey);
  if (cachedLocal) { playLocal(cachedLocal, opts); return; }
  // 解析中状态
  state.current = { kind: 'remote', meta: refOf(ref), track: { token: '' } };
  state.lyrics = []; state.lyricIndex = -1; loadLyrics(null);
  $('#npTitle').textContent = ref.song_name || '正在解析…'; $('#npArtist').textContent = '正在其他音源中寻找可播放版本…';
  $('#npSrc').textContent = '解析中'; $('#npCover').hidden = true; $('#npFallback').style.display = '';
  try {
    const t = await resolveTrack(ref);
    playRemote(t, opts);
  } catch (e) {
    toast(e.message || '解析失败');
    state.current = null; updatePlayUI();
  }
}
function queueItemFor(kind, track) { return { kind: kind, track: track }; }
function playQueueItem(i, opts) {
  if (i < 0 || i >= state.queue.length) return;
  state.index = i;
  const q = state.queue[i];
  if (q.kind === 'remote') playRemote(q.track, opts);
  else if (q.kind === 'cloud') playCloud(q.track, opts);
  else if (q.kind === 'local') playLocal(q.track, opts);
  else {
    playRef(q.track, opts).then(() => {
      if (state.current && state.current.kind === 'remote' && state.current.track && state.current.track.token) state.queue[i] = { kind: 'remote', track: state.current.track };
      savePlaybackState();
    });
  }
  savePlaybackState();
  renderQueue();
}
function enqueueSearchTrack(item) {
  if (!item || !item.track) return;
  const track = normalizeTrack(item.track);
  const key = tkey(track);
  let existing = -1;
  for (let i = 0; i < state.queue.length; i++) {
    const q = state.queue[i];
    const m = q.kind === 'local' ? q.track.meta : (q.kind === 'cloud' ? q.track : (q.track && q.track.meta ? q.track.meta : q.track));
    if (m && tkey(m) === key) { existing = i; break; }
  }
  if (existing >= 0) {
    state.queue[existing] = { kind: 'remote', track: track };
    state.index = existing;
    toast('已在播放列表中，直接播放：' + (track.song_name || ''), 2200);
    playQueueItem(existing);
    return;
  }
  state.queue.push({ kind: 'remote', track: track });
  state.index = state.queue.length - 1;
  toast('已加入播放列表：' + (track.song_name || ''), 2200);
  playQueueItem(state.index);
}
function playViewItem(idx) {
  const item = state.viewItems[idx]; if (!item) return;
  // 搜索结果的歌曲：只是加入「我的播放列表」并播放，不把搜索结果整个替换成播放队列
  if (state.view === 'results') { enqueueSearchTrack(item); return; }
  state.queue = state.viewItems.map(v => queueItemFor(v.kind, v.track));
  playQueueItem(idx);
}
function playAllView() {
  if (!state.viewItems.length) return;
  state.queue = state.viewItems.map(v => queueItemFor(v.kind, v.track));
  playQueueItem(0);
}
function playNext(auto) {
  const n = state.queue.length; if (!n) return;
  if (auto && state.mode === 'one') { try { audio.currentTime = 0; } catch (e) {} audio.play().catch(() => {}); return; }
  let i;
  if (state.mode === 'shuffle' && n > 1) { i = state.index; while (i === state.index) i = Math.floor(Math.random() * n); }
  else { i = state.index + 1; if (i >= n) i = 0; }
  playQueueItem(i);
}
function playPrev() {
  if (!state.queue.length) return;
  if (audio.currentTime > 3) { try { audio.currentTime = 0; } catch (e) {} return; }
  let i = state.index - 1; if (i < 0) i = state.queue.length - 1;
  playQueueItem(i);
}
function togglePlay() {
  if (!state.current) {
    if (state.viewItems.length) { playViewItem(0); return; }
    if (state.results.length) { navigate('results'); return; }
    toast('先从搜索或列表里选一首歌吧'); return;
  }
  if (!audio.src) return;
  if (audio.paused || audio.ended) {
    setPlayIntent(true);
    audio.play().catch(err => toast('播放失败：' + (err.message || err)));
  } else {
    setPlayIntent(false);
    audio.pause();
  }
}

// ---------------------------------------------------------------------------
// 定时关闭（睡眠定时器）
//   mode = 'minutes'  : 倒计时到点后自动暂停播放，可自定义 1–720 分钟
//   mode = 'song-end' : 当前歌曲播放结束后停止，不再自动切下一首
// 状态写入 localStorage，刷新/重开 App 后仍能恢复
// ---------------------------------------------------------------------------
let sleepState = null;
let sleepTicker = null;

function sleepSave() {
  if (sleepState) LS.set('xz_sleep', sleepState); else LS.remove('xz_sleep');
}
function fmtSleepRemain(ms) {
  let s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? (h + ':' + pad(m) + ':' + pad(sec)) : (pad(m) + ':' + pad(sec));
}
function updateSleepUI() {
  const btn = $('#sleepBtn'), label = $('#sleepLabel'), st = $('#sleepState'), cancel = $('#sleepCancel');
  if (!btn || !label) return;
  const active = !!(sleepState && (sleepState.mode === 'song-end' || sleepState.endsAt > Date.now()));
  btn.classList.toggle('on', active);
  if (sleepState && sleepState.mode === 'minutes' && sleepState.endsAt > Date.now()) {
    const txt = fmtSleepRemain(sleepState.endsAt - Date.now());
    label.textContent = txt;
    btn.title = '定时关闭：剩余 ' + txt + '（点击修改）';
    if (st) st.textContent = '将在 ' + txt + ' 后自动暂停播放';
  } else if (sleepState && sleepState.mode === 'song-end') {
    label.textContent = '本曲后';
    btn.title = '定时关闭：播完当前歌曲后停止';
    if (st) st.textContent = '当前歌曲播完后自动停止';
  } else {
    label.textContent = '定时';
    btn.title = '定时关闭';
    if (st) st.textContent = '到时间后自动暂停播放';
  }
  if (cancel) cancel.disabled = !sleepState;
  $$('.sleep-preset').forEach(b => {
    const mins = +b.dataset.sleepMin;
    b.classList.toggle('on', !!(sleepState && sleepState.mode === 'minutes' && sleepState.preset === mins));
  });
  const se = $('#sleepSongEnd');
  if (se) se.classList.toggle('on', !!(sleepState && sleepState.mode === 'song-end'));
}
function stopSleepTicker() {
  if (sleepTicker) { clearInterval(sleepTicker); sleepTicker = null; }
}
function ensureSleepTicker() {
  stopSleepTicker();
  sleepTicker = setInterval(sleepTick, 500);
}
function clearSleep() {
  stopSleepTicker();
  sleepState = null;
  sleepSave();
  updateSleepUI();
}
function sleepTick() {
  if (!sleepState) { stopSleepTicker(); updateSleepUI(); return; }
  if (sleepState.mode === 'minutes' && Date.now() >= sleepState.endsAt) {
    setPlayIntent(false);
    try { audio.pause(); } catch (e) {}
    clearSleep();
    updatePlayUI();
    toast('定时关闭：已暂停播放', 3600);
    return;
  }
  updateSleepUI();
}
function startSleepMinutes(mins, preset) {
  const n = Number(mins);
  if (!Number.isFinite(n) || n < 1 || n > 720) { toast('请输入 1–720 之间的分钟数'); return false; }
  const m = Math.round(n);
  sleepState = { mode: 'minutes', endsAt: Date.now() + m * 60000, minutes: m, preset: preset || null };
  sleepSave();
  ensureSleepTicker();
  updateSleepUI();
  toast('已设置：' + m + ' 分钟后自动暂停', 3000);
  return true;
}
function startSleepSongEnd() {
  stopSleepTicker();
  sleepState = { mode: 'song-end' };
  sleepSave();
  updateSleepUI();
  toast('已设置：播完当前歌曲后停止', 3000);
}
function restoreSleep() {
  const saved = LS.get('xz_sleep', null);
  if (saved && saved.mode === 'minutes' && saved.endsAt > Date.now()) {
    sleepState = saved;
    ensureSleepTicker();
  } else if (saved && saved.mode === 'song-end') {
    sleepState = saved;
  } else {
    sleepState = null;
    LS.remove('xz_sleep');
  }
  updateSleepUI();
}
function openSleepModal() {
  const m = $('#sleepModal'); if (!m) return;
  m.hidden = false;
  updateSleepUI();
}
function closeSleepModal() {
  const m = $('#sleepModal'); if (m) m.hidden = true;
}

// 音频事件
audio.addEventListener('play', () => { state.autoResumeAttempts = 0; updatePlayUI(); });
audio.addEventListener('pause', () => {
  updatePlayUI(); savePlaybackState();
  if (state.playIntent && state.current && !audio.ended) scheduleAutoResume();
});
audio.addEventListener('loadedmetadata', () => {
  if (isFinite(audio.duration)) {
    $('#durTime').textContent = fmtTime(audio.duration);
    $('#lyDur').textContent = fmtTime(audio.duration);
  }
  if (state.pendingSeek != null) {
    const maxPos = isFinite(audio.duration) && audio.duration > 0 ? Math.max(0, audio.duration - 0.3) : state.pendingSeek;
    const target = Math.max(0, Math.min(+state.pendingSeek || 0, maxPos));
    state.pendingSeek = null;
    try { audio.currentTime = target; } catch (e) {}
    if (isFinite(audio.duration) && audio.duration > 0) {
      const p = Math.min(1000, Math.round(target / audio.duration * 1000));
      $('#seek').value = p; paintRange($('#seek'));
      $('#lySeek').value = p; paintRange($('#lySeek'));
      $('#curTime').textContent = fmtTime(target);
      $('#lyCur').textContent = fmtTime(target);
    }
    syncLyrics(true);
    savePlaybackState();
  }
  updateNowPlaying();
});
audio.addEventListener('timeupdate', () => {
  if (document.hidden) {
    // 切到其他 App / 黑屏时不做歌词与进度条 DOM 重绘，降低 WebView 负载避免音频卡顿
    if (Date.now() - (state.lastProgressSave || 0) >= 1000) savePlaybackState();
    return;
  }
  const d = audio.duration;
  if (d && isFinite(d)) {
    const p = Math.min(1000, Math.round(audio.currentTime / d * 1000));
    $('#seek').value = p; paintRange($('#seek'));
    $('#lySeek').value = p; paintRange($('#lySeek'));
    $('#curTime').textContent = fmtTime(audio.currentTime);
    $('#lyCur').textContent = fmtTime(audio.currentTime);
  }
  syncLyrics();
  if (Date.now() - (state.lastProgressSave || 0) >= 1000) savePlaybackState();
});
audio.addEventListener('seeked', () => savePlaybackState());
audio.addEventListener('ended', () => {
  if (sleepState && sleepState.mode === 'song-end') {
    setPlayIntent(false);
    clearSleep();
    updatePlayUI();
    toast('已播完当前歌曲，定时关闭', 3600);
    return;
  }
  playNext(true);
});
audio.addEventListener('error', () => {
  if (!state.current) return;
  const cur = state.current;
  if (cur.kind === 'remote' && !state.retried && cur.meta) {
    state.retried = true;
    state.tokenCache.delete(tkey(cur.meta));
    playRef(cur.meta);
    return;
  }
  if (cur.kind === 'local') toast('本地文件无法播放，可能已损坏');
  else toast('播放失败：音源失效或格式不受支持');
  setPlayIntent(false);
  updatePlayUI();
});

// ---------------------------------------------------------------------------
// 喜欢 / 歌单 / 本地
// ---------------------------------------------------------------------------
function toggleLike(track) {
  if (!track) return;
  const key = tkey(track), lk = likeKey(track);
  if (isLiked(track)) { state.liked = state.liked.filter(x => likeKey(x) !== lk); toast('已取消喜欢'); }
  else {
    state.liked.unshift(refOf(track));
    toast('已添加到「我的喜欢」，正在上传到云端…');
    // 点红心 = 上传整首音频到云端持久目录；以后打开 App 直接在线播放，无需重新找源
    uploadLikeToCloud(track);
  }
  if (isLiked(track) === false) removeLikeFromCloud(track);
  persistState(); updateBadges(); updateNowPlaying();
  if (state.view === 'liked') { renderMain(); }
  else $$('#content .track-row').forEach(row => {
    const item = state.viewItems[+row.dataset.idx]; if (!item) return;
    const meta = item.kind === 'local' ? item.track.meta : item.track;
    if (likeKey(meta) !== lk) return;
    const btn = row.querySelector('[data-act="like"]'); if (btn) { const l = isLiked(meta); btn.classList.toggle('liked', l); btn.textContent = l ? '♥' : '♡'; btn.title = l ? '取消喜欢' : '喜欢'; }
  });
}

async function cacheLikedTrack(track) {
  const key = tkey(track);
  if (localExists(track) || state.downloading.has(key)) return;
  state.downloading.add(key);
  try {
    const cached = state.tokenCache.get(key);
    const remote = (track && track.token) ? track : ((cached && cached.token) ? cached : await resolveTrack(track));
    if (!isLiked(track)) return;
    const resp = await fetch('/api/stream/' + encodeURIComponent(remote.token));
    if (!resp.ok || !resp.body) throw new Error('音频源暂时不可用');
    const reader = resp.body.getReader();
    const chunks = [];
    while (true) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); }
    if (!chunks.length) throw new Error('缓存内容为空');
    if (!isLiked(track)) return;
    const mime = { mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg' }[remote.ext] || 'application/octet-stream';
    const blob = new Blob(chunks, { type: mime });
    let coverData = '';
    try {
      const cr = await fetch('/api/cover/' + encodeURIComponent(remote.token));
      if (cr.ok) { const cb = await cr.blob(); coverData = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => res(''); fr.readAsDataURL(cb); }); }
    } catch (e) {}
    let lyric = '';
    try {
      const lr = await fetch('/api/lyric/' + encodeURIComponent(remote.token));
      if (lr.ok) { const lj = await lr.json(); lyric = lj.lyric || ''; }
    } catch (e) {}
    if (!isLiked(track)) return;
    if (!state.db) { try { await loadLocalTracks(); } catch (e) {} }
    const meta = refOf(remote);
    const existing = state.localTracks.find(x => tkey(x.meta) === key);
    const itemLocal = { id: existing ? existing.id : 'local-' + uid(), meta: meta, blob: blob, size: blob.size, saved_at: Date.now(), cover_data: coverData || (existing && existing.cover_data) || '', lyric: lyric || (existing && existing.lyric) || '', liked_cache: true };
    await putLocalTrack(itemLocal);
    toast('「' + remote.song_name + '」已缓存到本机，下次打开直接播放', 3200);
    if (state.view === 'local' || state.view === 'liked') renderMain();
  } catch (e) {
    toast('已喜欢，但缓存到本机失败：' + (e.message || e), 3600);
  } finally {
    state.downloading.delete(key);
  }
}
function openPlaylistModal(track) {
  state.pmTrack = refOf(track);
  $('#pmTrack').textContent = state.pmTrack.song_name + ' - ' + state.pmTrack.singers;
  renderPmList();
  $('#pmNewName').value = '';
  $('#playlistModal').hidden = false;
  setTimeout(() => { try { $('#pmNewName').focus(); } catch (e) {} }, 50);
}
function renderPmList() {
  const list = $('#pmList');
  if (!state.playlists.length) { list.innerHTML = '<div class="pm-empty">还没有歌单，在下方新建一个吧</div>'; return; }
  const key = state.pmTrack ? tkey(state.pmTrack) : '';
  list.innerHTML = state.playlists.map(p => {
    const has = p.tracks.some(t => tkey(t) === key);
    return '<button class="pm-item" data-pm="' + esc(p.id) + '"><span class="pm-n">' + esc(p.name) + '</span><span class="pm-c">' + (has ? '已在歌单中' : p.tracks.length + ' 首') + '</span></button>';
  }).join('');
}
function addTrackToPlaylist(pid, ref) {
  const p = state.playlists.find(x => x.id === pid); if (!p) return false;
  const key = tkey(ref);
  if (p.tracks.some(t => tkey(t) === key)) { toast('这首歌已经在歌单「' + p.name + '」里了'); return false; }
  p.tracks.unshift(refOf(ref)); persistState(); updateBadges();
  toast('已添加到歌单「' + p.name + '」'); return true;
}
function createPlaylist(name, track) {
  name = String(name || '').trim();
  if (!name) { toast('请输入歌单名称'); return null; }
  if (state.playlists.some(p => p.name === name)) { toast('已经有同名歌单了'); return null; }
  const p = { id: uid(), name: name.slice(0, 20), tracks: [], created: Date.now() };
  if (track) p.tracks.push(refOf(track));
  state.playlists.unshift(p); persistState(); updateBadges();
  return p;
}

async function exportLocal(item) {
  try {
    const a = document.createElement('a');
    a.href = localUrl(item);
    a.download = (item.meta.singers ? item.meta.singers + ' - ' : '') + item.meta.song_name + (item.meta.ext ? '.' + item.meta.ext : '.mp3');
    document.body.appendChild(a); a.click(); a.remove();
    toast('已开始导出：' + a.download);
  } catch (e) { toast('导出失败'); }
}

async function downloadTrack(item, btn) {
  if (item.kind === 'local') { exportLocal(item.track); return; }
  const key = tkey(item.track);
  if (state.downloading.has(key)) { toast('这首歌正在下载中…'); return; }
  state.downloading.add(key);
  if (btn) btn.classList.add('busy');
  try {
    const remote = item.kind === 'remote' ? item.track : await resolveTrack(item.track);
    const resp = await fetch('/api/stream/' + encodeURIComponent(remote.token));
    if (!resp.ok || !resp.body) throw new Error('音频源暂时不可用');
    const total = +(resp.headers.get('Content-Length') || 0);
    const reader = resp.body.getReader();
    const chunks = []; let received = 0; let last = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); received += value.length;
      const now = Date.now();
      if (now - last > 350) { last = now; const pct = total ? ' ' + Math.floor(received / total * 100) + '%' : ''; toast('正在下载「' + remote.song_name + '」' + fmtSize(received) + (total ? ' / ' + fmtSize(total) : '') + pct, 800); }
    }
    if (!chunks.length) throw new Error('下载内容为空');
    const mime = { mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg' }[remote.ext] || 'application/octet-stream';
    const blob = new Blob(chunks, { type: mime });
    let coverData = '';
    try {
      const cr = await fetch('/api/cover/' + encodeURIComponent(remote.token));
      if (cr.ok) { const cb = await cr.blob(); coverData = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => res(''); fr.readAsDataURL(cb); }); }
    } catch (e) {}
    let lyric = '';
    try {
      const lr = await fetch('/api/lyric/' + encodeURIComponent(remote.token));
      if (lr.ok) { const lj = await lr.json(); lyric = lj.lyric || ''; }
    } catch (e) {}
    const meta = refOf(remote);
    const existing = state.localTracks.find(x => tkey(x.meta) === key);
    const itemLocal = { id: existing ? existing.id : 'local-' + uid(), meta: meta, blob: blob, size: blob.size, saved_at: Date.now(), cover_data: coverData || (existing && existing.cover_data) || '', lyric: lyric || (existing && existing.lyric) || '' };
    await putLocalTrack(itemLocal);
    toast('「' + remote.song_name + '」已保存到本地音乐库');
    if (state.view === 'local') renderMain();
    else $$('#content .track-row').forEach(row => {
      const it = state.viewItems[+row.dataset.idx]; if (!it) return;
      const m = it.kind === 'local' ? it.track.meta : it.track;
      if (tkey(m) === key) { const b = row.querySelector('[data-act="download"]'); if (b) { b.classList.add('dl-ok'); b.title = '已在本机'; } }
    });
  } catch (e) {
    toast('下载失败：' + (e.message || e));
  } finally {
    state.downloading.delete(key);
    if (btn) btn.classList.remove('busy');
    if (state.view === 'local') renderMain();
  }
}

// ---------------------------------------------------------------------------
// 歌词
// ---------------------------------------------------------------------------
function parseLrc(text) {
  if (!text) return [];
  const out = [];
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    const times = [];
    const re = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    let m;
    while ((m = re.exec(line))) {
      let frac = m[3] ? parseInt(m[3], 10) : 0;
      if (m[3] && m[3].length === 2) frac *= 10; else if (m[3] && m[3].length === 1) frac *= 100;
      times.push(parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + frac / 1000);
    }
    const txt = line.replace(/\[[^\]]*\]/g, '').trim();
    if (times.length && txt) times.forEach(t => out.push({ t: t, text: txt }));
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}
function lyricsLinesHTML() {
  return state.lyrics.map((l, i) => '<div class="ly-line" data-i="' + i + '"><button class="ly-play" type="button" data-ly-play="' + i + '" title="从这句开始播放" aria-label="从这句开始播放"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z"/></svg></button><span class="ly-text">' + esc(l.text) + '</span></div>').join('');
}
function playFromLyricIndex(i) {
  const line = state.lyrics && state.lyrics[i];
  if (!line) return;
  if (!state.current || !audio.src) { toast('还没有正在播放的歌曲'); return; }
  const target = Math.max(0, +line.t || 0);
  const maxPos = isFinite(audio.duration) && audio.duration > 0 ? Math.max(0, audio.duration - 0.15) : target;
  const pos = Math.min(target, maxPos);
  state.pendingSeek = pos;
  try {
    if (audio.readyState >= 1) { audio.currentTime = pos; state.pendingSeek = null; }
  } catch (e) {}
  state.lyricIndex = -1;
  setPlayIntent(true);
  audio.play().catch(err => toast('播放失败：' + (err.message || err)));
  syncLyrics(true);
  savePlaybackState();
}
async function loadLyrics(track) {
  state.lyrics = []; state.lyricIndex = -1; state.lyricFor = track ? track.token : null;
  const scroll = $('#lyricsScroll');
  if (!track || !track.token) { scroll.innerHTML = '<div class="ly-empty">' + (state.current && state.current.kind === 'local' ? '本地音乐暂无歌词' : '正在播放，歌词加载中…') + '</div>'; return; }
  scroll.innerHTML = '<div class="ly-empty">歌词加载中…</div>';
  try {
    const r = await fetch('/api/lyric/' + encodeURIComponent(track.token));
    const j = await r.json();
    if (!state.current || state.lyricFor !== track.token) return;
    state.lyrics = parseLrc(j.lyric || '');
    if (!state.lyrics.length) { scroll.innerHTML = '<div class="ly-empty">' + (j.expired ? '歌词已过期，重新播放可恢复' : '这首暂时没有歌词') + '</div>'; return; }
    scroll.innerHTML = lyricsLinesHTML();
    state.lyricIndex = -1; syncLyrics(true);
  } catch (e) { scroll.innerHTML = '<div class="ly-empty">歌词加载失败</div>'; }
}
function syncLyrics(force) {
  if (!state.lyrics.length) return;
  const t = audio.currentTime + 0.15;
  let idx = -1;
  for (let i = 0; i < state.lyrics.length; i++) { if (state.lyrics[i].t <= t) idx = i; else break; }
  if (!force && idx === state.lyricIndex) return;
  state.lyricIndex = idx;
  const lines = $$('#lyricsScroll .ly-line');
  lines.forEach((el, i) => { el.classList.toggle('cur', i === idx); el.classList.toggle('near', Math.abs(i - idx) === 1); });
  if (idx >= 0 && lines[idx]) {
    const sc = $('#lyricsScroll');
    const line = lines[idx];
    // 用相对滚动容器的可视位置计算目标，不能用 offsetTop：
    // .ly-line 的 offsetParent 是 .lyrics-layout，不是 #lyricsScroll，
    // 直接用 offsetTop 会把“面板顶部/左侧信息区”的高度也算进去，导致歌词滚到错误的位置。
    const scRect = sc.getBoundingClientRect();
    const lineRect = line.getBoundingClientRect();
    const top = sc.scrollTop + (lineRect.top - scRect.top) - (sc.clientHeight - lineRect.height) / 2;
    const target = Math.max(0, Math.min(top, sc.scrollHeight - sc.clientHeight));
    if (force) {
      // 初次打开/歌词刚加载时立即定位到当前播放行，不播放滚动动画
      sc.scrollTop = target;
    } else {
      try { sc.scrollTo({ top: target, behavior: 'smooth' }); } catch (e) { sc.scrollTop = target; }
    }
  }
}

// ---------------------------------------------------------------------------
// 队列 / 面板
// ---------------------------------------------------------------------------
function renderQueue() {
  const list = $('#queueList'); if (!list) return;
  $('#queueCount').textContent = state.queue.length + ' 首';
  if (!state.queue.length) { list.innerHTML = '<div class="pm-empty">播放列表是空的</div>'; return; }
  list.innerHTML = state.queue.map((q, i) => {
    const m = q.kind === 'local' ? q.track.meta : q.track;
    return '<div class="q-row' + (i === state.index ? ' cur' : '') + '" data-qi="' + i + '"><span class="qi">' + (i === state.index ? '♪' : (i + 1)) + '</span><span class="qt">' + esc(m.song_name) + ' <span style="color:#777;font-size:12px">- ' + esc(m.singers) + '</span></span><button class="qx" data-qx="' + i + '" title="移出列表">✕</button></div>';
  }).join('');
}
function openQueue() {
  if (!state.queue.length) { toast('播放列表还是空的'); return; }
  renderQueue(); $('#queueDrawer').hidden = false;
}
function closeQueue() { $('#queueDrawer').hidden = true; }
function closeQueueIfMobile() { if (window.innerWidth <= 860) closeQueue(); }
function openLyrics() {
  const p = $('#lyricsPanel'); p.hidden = false;
  requestAnimationFrame(() => p.classList.add('open'));
  syncLyrics(true);
}
function closeLyrics() {
  const p = $('#lyricsPanel'); p.classList.remove('open');
  setTimeout(() => { p.hidden = true; }, 300);
}

// ---------------------------------------------------------------------------
// 进度条 / 音量
// ---------------------------------------------------------------------------
function paintRange(el) {
  const min = +el.min || 0, max = +el.max || 100;
  const v = max > min ? ((+el.value - min) / (max - min)) * 100 : 0;
  el.style.setProperty('--p', Math.max(0, Math.min(100, v)) + '%');
}
function seekToRange(el) {
  if (!audio.duration || !isFinite(audio.duration)) return;
  const v = +el.value / 1000;
  try { audio.currentTime = v * audio.duration; } catch (e) {}
  paintRange(el);
  $('#curTime').textContent = fmtTime(audio.currentTime);
  $('#lyCur').textContent = fmtTime(audio.currentTime);
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------
function bindEvents() {
  // 导航
  $$('.nav-item[data-view]').forEach(el => el.addEventListener('click', () => navigate(el.dataset.view)));
  // 搜索
  $('#searchForm').addEventListener('submit', e => { e.preventDefault(); doSearch($('#searchInput').value); });
  // 内容区事件（委托）
  content.addEventListener('click', e => {
    const t = e.target;
    const chip = t.closest('.src-chip'); if (chip) { toggleSource(chip.dataset.source); return; }
    const qel = t.closest('[data-q]'); if (qel) { doSearch(qel.dataset.q); return; }
    const goto = t.closest('[data-goto]'); if (goto) { navigate(goto.dataset.goto); return; }
    const action = t.closest('[data-action]'); if (action) { handleAction(action); return; }
    const card = t.closest('.pl-card');
    if (card) {
      if (t.closest('[data-act="delete-playlist"]')) { e.stopPropagation(); confirmDeletePlaylist(t.closest('[data-act="delete-playlist"]').dataset.id); return; }
      state.playlistId = card.dataset.playlist; navigate('playlist', { id: state.playlistId }); return;
    }
    const row = t.closest('.track-row'); if (!row) return;
    const idx = +row.dataset.idx; const item = state.viewItems[idx]; if (!item) return;
    const act = t.closest('[data-act]');
    if (act) { handleRowAction(act.dataset.act, item, idx, act); return; }
    playViewItem(idx);
  });
  content.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest && e.target.closest('.track-row'); if (!row) return;
    e.preventDefault(); playViewItem(+row.dataset.idx);
  });
  // 播放器
  $('#playBtn').addEventListener('click', togglePlay);
  $('#lyPlay').addEventListener('click', togglePlay);
  $('#prevBtn').addEventListener('click', playPrev);
  $('#lyPrev').addEventListener('click', playPrev);
  $('#nextBtn').addEventListener('click', () => playNext(false));
  $('#lyNext').addEventListener('click', () => playNext(false));
  $('#modeBtn').addEventListener('click', () => {
    state.mode = state.mode === 'loop' ? 'one' : state.mode === 'one' ? 'shuffle' : 'loop';
    LS.set('xz_mode', state.mode); updateModeUI(); toast('播放模式：' + MODE_TEXT[state.mode]);
  });
  $('#npLike').addEventListener('click', () => {
    if (!state.current) return;
    if (state.current.kind === 'local') { toast('本地歌曲无需收藏，它已经在本地音乐库里啦'); return; }
    toggleLike(state.current.meta);
  });
  $('#seek').addEventListener('input', e => seekToRange(e.target));
  $('#lySeek').addEventListener('input', e => seekToRange(e.target));
  $('#volume').addEventListener('input', e => { audio.volume = Math.max(0, Math.min(1, +e.target.value / 100)); paintRange(e.target); LS.set('xz_volume', +e.target.value); });
  $('#lyricsBtn').addEventListener('click', openLyrics);
  $('#discBtn').addEventListener('click', openLyrics);
  $('#lyricsClose').addEventListener('click', closeLyrics);
  $('#lyricsScroll').addEventListener('click', e => {
    const b = e.target.closest('.ly-play');
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    playFromLyricIndex(+b.dataset.lyPlay);
  });
  $('#queueBtn').addEventListener('click', () => { if ($('#queueDrawer').hidden) openQueue(); else closeQueue(); });
  $('#queueClose').addEventListener('click', closeQueue);
  // 云端同步码：复制 / 使用另一台设备的同步码
  content.addEventListener('click', e => {
    if (e.target.closest('#cloudCopyBtn')) { copyCloudCode(); return; }
    if (e.target.closest('#cloudCodeSave')) { saveCloudCodeFromInput(); return; }
  });
  content.addEventListener('keydown', e => {
    if (e.target && e.target.id === 'cloudCodeInput' && e.key === 'Enter') { e.preventDefault(); saveCloudCodeFromInput(); }
  });
  // 定时关闭
  $('#sleepBtn').addEventListener('click', openSleepModal);
  $('#sleepClose').addEventListener('click', closeSleepModal);
  $('#sleepModal').addEventListener('click', e => { if (e.target.id === 'sleepModal') closeSleepModal(); });
  $$('.sleep-preset').forEach(b => b.addEventListener('click', () => {
    if (startSleepMinutes(+b.dataset.sleepMin, +b.dataset.sleepMin)) closeSleepModal();
  }));
  $('#sleepSongEnd').addEventListener('click', () => { startSleepSongEnd(); closeSleepModal(); });
  $('#sleepCustomStart').addEventListener('click', () => {
    const input = $('#sleepCustom');
    if (startSleepMinutes(input.value, null)) { input.value = ''; closeSleepModal(); }
  });
  $('#sleepCustom').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('#sleepCustomStart').click(); }
  });
  $('#sleepCancel').addEventListener('click', () => {
    const had = !!sleepState;
    clearSleep();
    closeSleepModal();
    if (had) toast('已关闭定时', 2200);
  });
  $('#queueList').addEventListener('click', e => {
    const row = e.target.closest('.q-row'); if (!row) return;
    const idx = +row.dataset.qi;
    const x = e.target.closest('[data-qx]');
    if (x) {
      e.stopPropagation();
      const curRemoved = idx === state.index;
      state.queue.splice(idx, 1);
      if (idx < state.index) state.index--;
      else if (curRemoved) state.index = Math.min(state.index, state.queue.length - 1);
      renderQueue(); updatePlayUI();
      savePlaybackState();
      if (curRemoved && state.queue.length && state.index >= 0) { /* keep current playing, next uses updated index */ }
      return;
    }
    playQueueItem(idx);
  });
  $('#dlBtn').addEventListener('click', () => {
    if (!state.current) { toast('还没有正在播放的歌曲'); return; }
    if (state.current.kind === 'local') { exportLocal(state.current.track); return; }
    const q = { kind: 'remote', track: state.current.track };
    if (!q.track || !q.track.token) { toast('歌曲还在解析中，请稍候'); return; }
    // 找到对应按钮做 busy 动画
    downloadTrack(q, null);
  });
  // 歌单弹窗
  $('#pmClose').addEventListener('click', () => { $('#playlistModal').hidden = true; });
  $('#playlistModal').addEventListener('click', e => { if (e.target.id === 'playlistModal') $('#playlistModal').hidden = true; });
  $('#pmList').addEventListener('click', e => {
    const b = e.target.closest('[data-pm]'); if (!b || !state.pmTrack) return;
    if (addTrackToPlaylist(b.dataset.pm, state.pmTrack)) { $('#playlistModal').hidden = true; if (state.view === 'playlist' || state.view === 'playlists') renderMain(); }
  });
  $('#pmCreate').addEventListener('click', () => {
    const name = $('#pmNewName').value;
    if (!state.pmTrack) return;
    const p = createPlaylist(name, state.pmTrack);
    if (p) { toast('已创建歌单「' + p.name + '」并添加歌曲'); $('#playlistModal').hidden = true; if (state.view === 'playlists' || state.view === 'playlist') renderMain(); }
  });
  $('#pmNewName').addEventListener('keydown', e => { if (e.key === 'Enter') $('#pmCreate').click(); });
  // 通用确认弹窗
  $('#cmCancel').addEventListener('click', () => { $('#confirmModal').hidden = true; state.pmConfirm = null; });
  $('#confirmModal').addEventListener('click', e => { if (e.target.id === 'confirmModal') { $('#confirmModal').hidden = true; state.pmConfirm = null; } });
  $('#cmOk').addEventListener('click', () => { const fn = state.pmConfirm; $('#confirmModal').hidden = true; state.pmConfirm = null; if (fn) fn(); });
  // 键盘
  document.addEventListener('keydown', e => {
    const tg = e.target;
    if (tg && (/^(INPUT|TEXTAREA|SELECT)$/.test(tg.tagName))) return;
    if (e.key === 'Escape') { if (!$('#sleepModal').hidden) closeSleepModal(); else if (!$('#playlistModal').hidden) $('#playlistModal').hidden = true; else if (!$('#confirmModal').hidden) { $('#confirmModal').hidden = true; state.pmConfirm = null; } else if (!$('#lyricsPanel').hidden) closeLyrics(); else closeQueue(); return; }
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.altKey && e.code === 'ArrowRight') { e.preventDefault(); playNext(false); }
    else if (e.altKey && e.code === 'ArrowLeft') { e.preventDefault(); playPrev(); }
  });
  window.addEventListener('resize', () => { if (window.innerWidth > 860) { /* keep drawer */ } });
  window.addEventListener('beforeunload', () => { if (state.es) try { state.es.close(); } catch (e) {} });
}

function toggleSource(id) {
  if (state.enabled.has(id)) { if (state.enabled.size <= 1) { toast('至少保留一个音乐源'); return; } state.enabled.delete(id); }
  else state.enabled.add(id);
  LS.set('xz_enabled_v4', Array.from(state.enabled));
  // 只更新界面上的 chips active 状态（不打断当前搜索）
  $$('.src-chip').forEach(el => el.classList.toggle('on', state.enabled.has(el.dataset.source)));
}

function handleAction(btn) {
  const action = btn.dataset.action;
  if (action === 'play-all-results') { playAllView(); }
  else if (action === 'play-all-list') { playAllView(); }
  else if (action === 'clear-history') { state.history = []; LS.set('xz_history', []); renderMain(); toast('搜索历史已清空'); }
  else if (action === 'create-playlist') {
    const p = createPlaylist($('#newPlaylistName').value, null);
    if (p) { toast('已创建歌单「' + p.name + '」'); renderMain(); }
  }
  else if (action === 'clear-recent') { confirmDialog('清空最近播放', '确定要清空最近播放记录吗？', () => { state.recent = []; persistState(); renderMain(); toast('已清空最近播放'); }); }
  else if (action === 'delete-current-playlist') { const p = currentPlaylist(); if (p) confirmDeletePlaylist(p.id, true); }
}

function confirmDialog(title, text, onOk) {
  $('#cmTitle').textContent = title; $('#cmText').textContent = text;
  state.pmConfirm = onOk; $('#confirmModal').hidden = false;
}
function confirmDeletePlaylist(id, fromDetail) {
  const p = state.playlists.find(x => x.id === id); if (!p) return;
  confirmDialog('删除歌单', '确定要删除歌单「' + p.name + '」吗？歌单里的收藏记录会一起删除，但不会删除本地已下载的音频文件。', () => {
    state.playlists = state.playlists.filter(x => x.id !== id);
    persistState(); updateBadges(); toast('已删除歌单');
    if (fromDetail || state.view === 'playlist') navigate('playlists'); else renderMain();
  });
}

function handleRowAction(act, item, idx, btn) {
  const track = item.kind === 'local' ? item.track.meta : item.track;
  if (act === 'like') { toggleLike(track); return; }
  if (act === 'playlist') { openPlaylistModal(track); return; }
  if (act === 'download' || act === 'export') { downloadTrack(item, btn); return; }
  if (act === 'rm-playlist') {
    const p = currentPlaylist(); if (!p) return;
    p.tracks.splice(idx, 1); persistState(); updateBadges(); toast('已从歌单移除'); renderMain(); return;
  }
  if (act === 'rm-local') {
    const loc = state.localTracks.find(x => x.id === item.track.id); if (!loc) return;
    confirmDialog('删除本地歌曲', '确定要从本地音乐库删除「' + loc.meta.song_name + '」吗？删除后需要重新下载才能离线播放。', () => {
      if (state.current && state.current.kind === 'local' && state.current.track.id === loc.id) { try { audio.pause(); } catch (e) {} audio.removeAttribute('src'); audio.load(); state.current = null; updatePlayUI(); }
      removeLocalTrack(loc.id).then(() => toast('已从本地音乐库删除'));
    });
    return;
  }
}

function refreshRowMeta() {
  // 播放态切换后刷新当前列表中的高亮、喜欢按钮（避免整页重绘）
  updatePlayUI();
}

function updateModeUI() {
  $('#modeBtn').textContent = MODE_ICON[state.mode] || '↻';
  $('#modeBtn').title = '播放模式：' + (MODE_TEXT[state.mode] || '列表循环');
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
async function init() {
  bindEvents();
  // 音量、模式
  const vol = LS.get('xz_volume', 100);
  audio.volume = Math.max(0, Math.min(1, (+vol || 100) / 100));
  $('#volume').value = Math.max(0, Math.min(100, +vol || 100));
  paintRange($('#volume')); paintRange($('#seek')); paintRange($('#lySeek'));
  if (!MODE_TEXT[state.mode]) state.mode = 'loop';
  updateModeUI();
  restoreSleep();
  dedupeLikedLocal();
  // v4：默认开启 网易云 / QQ / 米兔 / 酷我；酷狗仅作可选实验源；旧版选择不再沿用
  const savedEnabled = LS.get('xz_enabled_v4', null);
  if (Array.isArray(savedEnabled) && savedEnabled.length) state.enabled = new Set(savedEnabled.filter(id => SOURCES_FALLBACK.some(s => s.id === id)));
  // 拉取源列表 + 健康检查
  try {
    const r = await fetch('/api/sources', { cache: 'no-store' });
    if (r.ok) { const list = await r.json(); if (Array.isArray(list) && list.length) { state.sources = list; if (!savedEnabled) state.enabled = new Set(list.filter(s => s.default).map(s => s.id)); } }
    const h = await fetch('/healthz', { cache: 'no-store' });
    if (!h.ok) throw new Error('bad');
    $('#serverText').textContent = 'musicdl 服务在线';
  } catch (e) {
    $('#serverDot').classList.add('off'); $('#serverText').textContent = '服务连接失败';
    toast('无法连接后端服务，请检查网络后刷新', 3600);
  }
  updateBadges(); renderNav(); renderMain(); updatePlayUI();
  cloudCode();
  // 先同步云端喜欢 + 读取本地库，再恢复上次播放队列/进度
  try { await loadCloudLibrary(false); } catch (e) {}
  try { await loadLocalTracks(); } catch (e) {}
  try { restorePlaybackState(); } catch (e) { console.warn('restore playback failed', e); }
  // 切回 App / 窗口重新聚焦 / 每 30 秒自动拉取一次云端喜欢，另一端新增或取消红心会自动合并
  let lastCloudRefresh = 0;
  const refreshCloud = () => {
    if (document.hidden) return;
    if (Date.now() - lastCloudRefresh < 2500) return;
    lastCloudRefresh = Date.now();
    loadCloudLibrary(false);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      savePlaybackState();
      if (state.playIntent && audio.paused && !audio.ended) scheduleAutoResume();
    } else refreshCloud();
  });
  window.addEventListener('focus', refreshCloud);
  window.addEventListener('pagehide', savePlaybackState);
  window.addEventListener('beforeunload', savePlaybackState);
  setInterval(refreshCloud, 30000);
}
init();
})();
