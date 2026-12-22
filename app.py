# -*- coding: utf-8 -*-
"""弦柱 · 音乐播放器后端（基于 CharlesPikachu/musicdl）

在 musicdl 官方 Web 播放器示例（claudeai-modern-web-music-player）的基础上改造：
  * 流式搜索（SSE，多源并发、逐条返回、单源超时保护）
  * 音频代理（转发 Range，支持边下边播与拖动进度）
  * 封面代理、歌词接口
  * /api/resolve：收藏/歌单/最近播放里的曲目在 token 失效后按元数据重新解析

收藏、歌单、最近播放、本地音乐库均保存在客户端（localStorage / IndexedDB），
服务端不落盘，适配免费云主机的临时文件系统。
"""
import os
import re
import time
import uuid
import json
import hashlib
import secrets
import shutil
import queue
import threading
import requests
from flask import Flask, request, Response, jsonify, send_from_directory, stream_with_context

from musicdl import musicdl

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, 'static')

APP_VERSION = '1.4.5'

# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------
SUPPORTED_SOURCES = {
    # 酷狗直连解析已失效：用综合曲库的酷狗上游结果实现“酷狗音乐”专属源
    'KugouMusicClient':    {'label': '酷狗音乐（实验）', 'short': 'Kugou', 'default': False, 'via': 'JBSouMusicClient', 'root': 'kugou'},
    'NeteaseMusicClient':  {'label': '网易云音乐', 'short': 'Netease', 'default': True},
    'QQMusicClient':       {'label': 'QQ音乐',   'short': 'QQ',       'default': True},
    'KuwoMusicClient':     {'label': '酷我音乐', 'short': 'Kuwo',     'default': True},
    'MituMusicClient':     {'label': '米兔音乐', 'short': 'Mitu',     'default': True},
    'JBSouMusicClient':    {'label': '综合曲库', 'short': 'JBSou',    'default': False},
    'BodianMusicClient':   {'label': '波点音乐', 'short': 'Bodian',   'default': False},
}
SOURCE_ORDER = ['NeteaseMusicClient', 'QQMusicClient', 'MituMusicClient', 'KuwoMusicClient',
                'KugouMusicClient', 'JBSouMusicClient', 'BodianMusicClient']

# 综合曲库（煎饼搜）返回的结果会带上上游平台标识（root_source）
ROOT_PLATFORM_LABELS = {
    'netease': '网易云音乐', 'qq': 'QQ音乐', 'kugou': '酷狗音乐', 'kuwo': '酷我音乐',
    'migu': '咪咕音乐', 'qianqian': '千千音乐',
}

SEARCH_SIZE_PER_SOURCE = int(os.environ.get('SEARCH_SIZE_PER_SOURCE', '8'))
PER_SOURCE_TIMEOUT = float(os.environ.get('PER_SOURCE_TIMEOUT', '26'))
# 酷狗虚拟源从聚合库逐条校验 8 个结果较慢，单独放宽它的等待时间（其它源仍是 26s）
KUGOU_SOURCE_TIMEOUT = float(os.environ.get('KUGOU_SOURCE_TIMEOUT', '70'))
RESULT_EXT_TO_MIME = {
    'mp3': 'audio/mpeg', 'flac': 'audio/flac', 'wav': 'audio/wav',
    'm4a': 'audio/mp4', 'aac': 'audio/aac', 'ape': 'audio/x-ape', 'ogg': 'audio/ogg',
    'opus': 'audio/ogg', 'wma': 'audio/x-ms-wma',
}
DEFAULT_UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
              '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36')


# ---------------------------------------------------------------------------
# musicdl 客户端管理
# ---------------------------------------------------------------------------
class ClientManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._mc = None
        self._kugou_mc = None

    def _build(self):
        cfg = {}
        for s in SUPPORTED_SOURCES:
            if 'via' in SUPPORTED_SOURCES[s]:
                continue  # 虚拟源复用其它客户端
            # 网易云单个结果解析很慢（约 19 秒/首），只取 1 首，避免超出单源超时
            size = int(os.environ.get('NETEASE_SEARCH_SIZE', '1')) if s == 'NeteaseMusicClient' else SEARCH_SIZE_PER_SOURCE
            cfg[s] = {'search_size_per_source': size, 'disable_print': True}
        return musicdl.MusicClient(music_sources=list(cfg.keys()),
                                   init_music_clients_cfg=cfg)

    def client(self, source):
        spec = SUPPORTED_SOURCES.get(source, {})
        if spec.get('root') == 'kugou':
            # 酷狗专属源只向聚合站请求酷狗平台，避免同时请求 4 个平台触发 jbsou 的 429 限流
            with self._lock:
                if self._kugou_mc is None:
                    cfg = {'JBSouMusicClient': {'search_size_per_source': SEARCH_SIZE_PER_SOURCE,
                                               'disable_print': True, 'allowed_music_sources': ['kugou']}}
                    self._kugou_mc = musicdl.MusicClient(music_sources=['JBSouMusicClient'],
                                                         init_music_clients_cfg=cfg).music_clients['JBSouMusicClient']
            return self._kugou_mc
        real = spec.get('via', source)
        with self._lock:
            if self._mc is None:
                self._mc = self._build()
        return self._mc.music_clients[real]


MANAGER = ClientManager()


# ---------------------------------------------------------------------------
# 已解析曲目注册表：token -> 曲目信息（仅内存，服务重启后失效，前端会重新解析）
# ---------------------------------------------------------------------------
class TrackRegistry:
    def __init__(self, max_items=4000):
        self._lock = threading.Lock()
        self._tracks = {}
        self._order = []
        self._max = max_items

    def add(self, song_info, source, extra=None):
        token = uuid.uuid4().hex[:16]
        client = MANAGER.client(source)
        headers = dict(getattr(client, 'default_download_headers', {}) or {})
        headers.update(dict(getattr(song_info, 'default_download_headers', {}) or {}))
        cookies = dict(getattr(client, 'default_download_cookies', {}) or {})
        cookies.update(dict(getattr(song_info, 'default_download_cookies', {}) or {}))
        with self._lock:
            rec = {
                'song_info': song_info,
                'source': source,
                'headers': headers,
                'cookies': cookies,
                'created': time.time(),
            }
            if extra:
                rec.update(extra)
            self._tracks[token] = rec
            self._order.append(token)
            while len(self._order) > self._max:
                old = self._order.pop(0)
                self._tracks.pop(old, None)
        return token

    def get(self, token):
        with self._lock:
            return self._tracks.get(token)

    def find_by_song(self, source, song_info):
        """同一首歌重复出现时复用已有 token（避免注册表膨胀）。"""
        ident = str(getattr(song_info, 'identifier', '') or '')
        with self._lock:
            for tok, rec in self._tracks.items():
                s = rec['song_info']
                if rec['source'] == source and ident and str(getattr(s, 'identifier', '')) == ident:
                    return tok
        return None


REGISTRY = TrackRegistry()


def _plain(v):
    s = '' if v is None else str(v).strip()
    return '' if s.upper() in ('NULL', 'NONE', 'UNDEFINED') else s


def _track_payload(song_info, token):
    ext = _plain(getattr(song_info, 'ext', '')).lower().lstrip('.')
    source = _plain(getattr(song_info, 'source', ''))
    duration_s = getattr(song_info, 'duration_s', None)
    try:
        duration_s = int(duration_s) if duration_s not in (None, '') else None
    except Exception:
        duration_s = None
    root = _plain(getattr(song_info, 'root_source', '')).lower()
    client_label = SUPPORTED_SOURCES.get(source, {}).get('label', source)
    # 综合曲库(JBSou)聚合了网易云/QQ/酷狗/酷我，用上游平台名展示，用户看到的就是真实来源
    display_label = ROOT_PLATFORM_LABELS.get(root) or client_label
    display_short = root or SUPPORTED_SOURCES.get(source, {}).get('short', source)
    return {
        'token': token,
        'source': source,
        'source_key': source,
        'root_source': root,
        'provider_label': client_label,
        'source_label': display_label,
        'source_short': display_short,
        'song_name': _plain(song_info.song_name) or '未知曲目',
        'singers': _plain(song_info.singers) or '未知艺人',
        'album': _plain(song_info.album),
        'ext': ext,
        'file_size': _plain(song_info.file_size),
        'duration': _plain(song_info.duration),
        'duration_s': duration_s,
        'cover_url': '/api/cover/' + token,
        'has_lyric': bool(getattr(song_info, 'lyric', None)),
        'lossless': ext in {'flac', 'wav', 'ape', 'alac'},
        'bitrate': getattr(song_info, 'bitrate', None),
    }


# ---------------------------------------------------------------------------
# 流式搜索
# ---------------------------------------------------------------------------
class _NullProgress:
    def add_task(self, *a, **k): return 0
    def update(self, *a, **k): pass
    def advance(self, *a, **k): pass
    def __getattr__(self, _): return lambda *a, **k: None


def search_stream(keyword, sources):
    """多源并发，每个源内部边解析边把结果通过 SSE 推给前端。"""
    out = queue.Queue()
    seen_identifiers = set()
    seen_lock = threading.Lock()
    active = {'n': 0}

    def emit(event, data):
        out.put('event: %s\ndata: %s\n\n' % (event, json.dumps(data, ensure_ascii=False)))

    def run_source(source):
        try:
            is_kugou = SUPPORTED_SOURCES.get(source, {}).get('root') == 'kugou'
            deadline = time.time() + (KUGOU_SOURCE_TIMEOUT if is_kugou else PER_SOURCE_TIMEOUT)
            if is_kugou:
                # 酷狗专属：串行节流 + 429 重试的自定义聚合解析
                count = _kugou_aggregate_search(keyword, deadline, emit)
                emit('source_done', {'source': source, 'count': count, 'timed_out': time.time() > deadline})
                return
            client = MANAGER.client(source)
            progress = _NullProgress()
            try:
                search_urls = client._constructsearchurls(keyword=keyword, rule={}, request_overrides={})
            except Exception as err:
                emit('source_error', {'source': source, 'message': str(err)})
                return
            buckets = [[] for _ in search_urls]
            threads = []
            for i, url in enumerate(search_urls):
                t = threading.Thread(target=_safe_search, args=(client, keyword, url, buckets[i], progress), daemon=True)
                t.start()
                threads.append(t)

            cursors = [0] * len(buckets)
            count = 0
            while True:
                count += _drain(buckets, cursors, source, seen_identifiers, seen_lock, emit)
                alive = any(t.is_alive() for t in threads)
                if not alive or time.time() > deadline:
                    break
                time.sleep(0.12)
            count += _drain(buckets, cursors, source, seen_identifiers, seen_lock, emit)
            timed_out = any(t.is_alive() for t in threads)
            emit('source_done', {'source': source, 'count': count, 'timed_out': timed_out})
        except Exception as err:
            emit('source_error', {'source': source, 'message': str(err)})
        finally:
            with seen_lock:
                active['n'] -= 1
                if active['n'] == 0:
                    out.put(None)

    valid = [s for s in SOURCE_ORDER if s in sources]
    if not valid:
        yield 'event: done\ndata: {"count": 0}\n\n'
        return

    active['n'] = len(valid)
    for source in valid:
        emit('source_start', {'source': source, 'label': SUPPORTED_SOURCES[source]['label']})
        threading.Thread(target=run_source, args=(source,), daemon=True).start()

    total = 0
    while True:
        try:
            msg = out.get(timeout=3.0)
        except queue.Empty:
            # SSE 心跳注释：防止免费主机的反向代理因 30 秒无数据而掐断长连接
            yield ': ping\n\n'
            continue
        if msg is None:
            break
        if msg.startswith('event: result'):
            total += 1
        yield msg
    yield 'event: done\ndata: {"count": %d}\n\n' % total


def _safe_search(client, keyword, url, bucket, progress):
    try:
        client._search(keyword=keyword, search_url=url, request_overrides={},
                       song_infos=bucket, progress=progress)
    except Exception as err:
        # 单条搜索失败不应影响其它页面/音源，但要在日志里留痕便于排查
        try:
            import sys
            sys.stderr.write('[search] %s failed: %r\n' % (getattr(client, 'source', '?'), err))
        except Exception:
            pass


def _drain(buckets, cursors, source, seen, lock, emit):
    emitted = 0
    root_filter = SUPPORTED_SOURCES.get(source, {}).get('root')
    for i, bucket in enumerate(buckets):
        while cursors[i] < len(bucket):
            song_info = bucket[cursors[i]]
            cursors[i] += 1
            try:
                if root_filter and _plain(getattr(song_info, 'root_source', '')).lower() != root_filter:
                    continue
                ident = str(getattr(song_info, 'identifier', None))
                with lock:
                    if ident and ident in seen:
                        continue
                    if ident:
                        seen.add(ident)
                token = REGISTRY.find_by_song(source, song_info) or REGISTRY.add(song_info, source)
                emit('result', _track_payload(song_info, token))
                emitted += 1
            except Exception:
                continue
    return emitted


def _kugou_aggregate_search(keyword, deadline, emit):
    """酷狗专属源：按节奏逐条向 jbsou 解析酷狗音频，避免并发突发触发 429 限流。

    musicdl 自带 JBSouMusicClient 会同时搜索 4 个上游平台并快速逐条 HEAD/test，
    改成 8 条后很快被 jbsou 限流（返回 429 请求过于频繁），导致酷狗结果变成 0。
    这里只请求 kugou 平台，串行+小间隔解析，每条结果拿到直链/歌词后立刻通过 SSE 推出。
    """
    import re as _re
    import urllib.parse as _up
    import requests as _rq
    from musicdl.modules.utils.data import SongInfo as _SongInfo
    home = 'https://www.jbsou.cn/'
    ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
    sess = _rq.Session()
    sess.headers.update({'User-Agent': ua})
    try:
        r = sess.get(home, timeout=12, verify=False)
        mm = _re.search(r'document\.cookie="mk_visit=([^;"]+)', r.text)
        if mm:
            sess.cookies.set('mk_visit', mm.group(1), domain='www.jbsou.cn', path='/')
        sess.get(home, timeout=12, verify=False)
    except Exception:
        return 0
    headers = {'Origin': home.rstrip('/'), 'X-Requested-With': 'XMLHttpRequest', 'Referer': home,
               'Accept': 'application/json, text/javascript, */*; q=0.01'}
    limit = SEARCH_SIZE_PER_SOURCE
    picks, seen_ids = [], set()
    # 搜索页每页 10 条，按需要翻页（最多 3 页）
    for page in range(1, 4):
        if len(picks) >= limit or time.time() > deadline:
            break
        try:
            rr = sess.post(home, data={'input': keyword, 'filter': 'name', 'type': 'kugou', 'page': str(page)},
                           headers=headers, timeout=20, verify=False)
            if rr.status_code == 429:
                time.sleep(1.2); continue
            data = (rr.json() or {}).get('data') or []
        except Exception:
            break
        if not data:
            break
        for x in data:
            sid = str(x.get('songid') or '')
            if not sid or not x.get('url') or sid in seen_ids:
                continue
            seen_ids.add(sid); picks.append(x)
            if len(picks) >= limit:
                break
        if len(data) < 10:
            break
        time.sleep(0.4)

    count = 0
    for x in picks:
        if time.time() > deadline:
            break
        sid = str(x.get('songid'))
        audio_url = None
        url_full = _up.urljoin(home, x.get('url', ''))
        for attempt in range(3):
            try:
                rr = sess.get(url_full, headers={'X-Requested-With': 'XMLHttpRequest', 'Referer': home},
                              timeout=15, verify=False, allow_redirects=False)
                if rr.status_code in (301, 302, 303, 307, 308) and rr.headers.get('Location'):
                    audio_url = rr.headers['Location']; break
                if rr.status_code == 429:
                    time.sleep(1.5 + attempt * 1.5); continue
                try:
                    jj = rr.json()
                    u = jj.get('url') or (jj.get('data') or {}).get('url') if isinstance(jj.get('data'), dict) else jj.get('url')
                    if isinstance(u, str) and u.startswith('http'):
                        audio_url = u; break
                except Exception:
                    pass
            except Exception:
                pass
            time.sleep(0.6)
        if not audio_url:
            continue
        # 嗅探真实格式（flac / mp3），不下载整首
        ext = 'mp3'
        try:
            pr = sess.get(audio_url, headers={'User-Agent': ua, 'Referer': 'https://www.kugou.com/', 'Range': 'bytes=0-1023'},
                          timeout=10, verify=False, stream=True)
            head_bytes = next(pr.iter_content(1024), b'')
            pr.close()
            if head_bytes[:4] == b'fLaC':
                ext = 'flac'
            elif not head_bytes:
                continue
        except Exception:
            continue
        lyric, duration_s, duration = '', None, ''
        try:
            lr = sess.get(_up.urljoin(home, x.get('lrc', '')), headers={'X-Requested-With': 'XMLHttpRequest', 'Referer': home},
                          timeout=12, verify=False)
            if lr.status_code == 200 and lr.text:
                lyric = lr.text.split('</script>', 1)[-1].strip()
                times = []
                for mm in _re.finditer(r'\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]', lyric):
                    frac = int(mm.group(3) or 0)
                    if mm.group(3) and len(mm.group(3)) == 2: frac *= 10
                    elif mm.group(3) and len(mm.group(3)) == 1: frac *= 100
                    times.append(int(mm.group(1)) * 60 + int(mm.group(2)) + frac / 1000.0)
                if times:
                    duration_s = int(max(times)); duration = '%02d:%02d' % (duration_s // 60, duration_s % 60)
        except Exception:
            pass
        cover_url = _up.urljoin(home, x.get('cover', '') or '') if x.get('cover') else ''
        try:
            si = _SongInfo(source='KugouMusicClient', root_source='kugou',
                           song_name=str(x.get('name') or '未知曲目').strip(),
                           singers=str(x.get('artist') or '未知艺人').replace('/', ', ').strip(),
                           album=str(x.get('album') or '').strip(), ext=ext, file_size_bytes=None, file_size='',
                           identifier=sid, duration_s=duration_s, duration=duration, lyric=lyric or None,
                           cover_url=cover_url, download_url=audio_url, download_url_status={},
                           default_download_headers={'User-Agent': ua, 'Referer': 'https://www.kugou.com/'},
                           default_download_cookies={})
            token = REGISTRY.add(si, 'KugouMusicClient')
            emit('result', _track_payload(si, token))
            count += 1
        except Exception:
            continue
        time.sleep(0.25)
    return count


# ---------------------------------------------------------------------------
# Flask 应用
# ---------------------------------------------------------------------------
app = Flask(__name__, static_folder=None)
try:
    app.json.ensure_ascii = False
except Exception:
    pass
requests.packages.urllib3.disable_warnings()


@app.after_request
def _headers(resp):
    resp.headers.setdefault('X-Content-Type-Options', 'nosniff')
    if request.path.startswith('/api/'):
        resp.headers['Cache-Control'] = 'no-store'
    return resp


@app.route('/')
def index():
    return send_from_directory(STATIC_DIR, 'index.html', max_age=0)


@app.route('/static/<path:fname>')
def static_files(fname):
    return send_from_directory(STATIC_DIR, fname, max_age=3600)


@app.route('/favicon.ico')
def favicon():
    return send_from_directory(STATIC_DIR, 'favicon.ico', max_age=86400)


@app.route('/healthz')
def healthz():
    return jsonify({'ok': True, 'app': 'xianzhu', 'version': APP_VERSION, 'sources': SOURCE_ORDER})


@app.route('/api/diag/kugou')
def api_diag_kugou():
    """临时诊断：测试各酷狗解析候选接口（部署验证后可删除）。"""
    if request.args.get('dkey') != 'xz-diag-9371':
        return jsonify({'error': 'forbidden'}), 403
    h = (request.args.get('hash') or 'B3A52A7A958BF0AED0EBFBA2E9A818B7').strip()
    if not re.match(r'^[0-9A-Fa-f]{32}$', h):
        return jsonify({'error': 'bad hash'}), 400
    import kugou_diag
    return jsonify(kugou_diag.probe(h, request.args.get('kw') or '周杰伦 晴天'))


@app.route('/api/sources')
def api_sources():
    return jsonify([
        {'id': sid, 'label': SUPPORTED_SOURCES[sid]['label'],
         'short': SUPPORTED_SOURCES[sid]['short'], 'default': SUPPORTED_SOURCES[sid]['default']}
        for sid in SOURCE_ORDER
    ])


@app.route('/api/search')
def api_search():
    keyword = (request.args.get('q') or '').strip()
    raw_sources = (request.args.get('sources') or '').strip()
    sources = [s for s in raw_sources.split(',') if s in SUPPORTED_SOURCES]
    if not sources:
        sources = [s for s in SOURCE_ORDER if SUPPORTED_SOURCES[s]['default']]
    if not keyword:
        return jsonify({'error': '请输入搜索关键词'}), 400
    if len(keyword) > 100:
        keyword = keyword[:100]

    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        for msg in search_stream(keyword, sources):
            yield msg

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no', 'Connection': 'keep-alive'})


def _entry_audio_url(entry):
    url = getattr(entry['song_info'], 'download_url', None)
    return url if isinstance(url, str) and url.startswith('http') else None


@app.route('/api/stream/<token>')
def api_stream(token):
    """代理上游音频并透传 Range，支持边听边缓存与拖动进度。"""
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'error': 'token_expired'}), 404
    if not _entry_audio_url(entry) and entry.get('kugou_raw'):
        # 懒解析：只有真正点播/下载时才向聚合站解析直链，并按全局限速+退避执行
        try:
            _kugou_resolve_entry(entry)
        except Exception as err:
            return jsonify({'error': 'kugou_resolve_failed', 'message': str(err)[:200]}), 502
    url = _entry_audio_url(entry)
    if not url:
        return jsonify({'error': 'no_audio_url'}), 404
    song = entry['song_info']
    headers = dict(entry['headers'] or {})
    headers.setdefault('User-Agent', DEFAULT_UA)
    # 有些 CDN 对压缩编码敏感，音频请求不要 gzip
    headers['Accept-Encoding'] = 'identity'
    rng = request.headers.get('Range')
    if rng:
        headers['Range'] = rng
    try:
        up = requests.get(url, headers=headers, cookies=entry['cookies'] or {}, stream=True,
                          timeout=(10, 30), verify=False)
    except Exception as err:
        return jsonify({'error': 'upstream_error', 'message': str(err)[:200]}), 502
    if up.status_code >= 400:
        code = up.status_code
        up.close()
        return jsonify({'error': 'upstream_http_%d' % code}), 502 if code != 404 else 404
    ext = (str(song.ext) or 'mp3').lstrip('.').lower()
    resp_headers = {
        'Content-Type': RESULT_EXT_TO_MIME.get(ext, 'application/octet-stream'),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
    }
    for h in ('Content-Length', 'Content-Range'):
        if h in up.headers:
            resp_headers[h] = up.headers[h]
    # 上游若未返回 Content-Length，可尝试从 song_info 推断总长度
    if 'Content-Length' not in resp_headers and not rng:
        try:
            size = int(getattr(song, 'file_size_bytes', 0) or 0)
            if size > 0:
                resp_headers['Content-Length'] = str(size)
        except Exception:
            pass

    def generate():
        try:
            for chunk in up.iter_content(chunk_size=64 * 1024):
                if chunk:
                    yield chunk
        finally:
            up.close()

    return Response(stream_with_context(generate()), status=up.status_code, headers=resp_headers)


@app.route('/api/cover/<token>')
def api_cover(token):
    entry = REGISTRY.get(token)
    if not entry:
        return '', 404
    url = getattr(entry['song_info'], 'cover_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return '', 404
    headers = {'User-Agent': (entry['headers'] or {}).get('User-Agent', DEFAULT_UA), 'Accept': 'image/*,*/*;q=0.8'}
    try:
        up = requests.get(url, headers=headers, timeout=(10, 20), verify=False)
        if up.status_code != 200 or not up.content:
            return '', up.status_code if up.status_code != 200 else 404
        return Response(up.content, status=200,
                        headers={'Content-Type': up.headers.get('Content-Type', 'image/jpeg'),
                                 'Cache-Control': 'public, max-age=3600'})
    except Exception:
        return '', 502


@app.route('/api/lyric/<token>')
def api_lyric(token):
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'lyric': '', 'expired': True})
    lyric = getattr(entry['song_info'], 'lyric', None)
    if not lyric and entry.get('kugou_raw'):
        try:
            lyric = _kugou_fetch_lyric(entry)
        except Exception:
            lyric = ''
    return jsonify({'lyric': lyric or '', 'expired': False})


def _norm(s):
    return re.sub(r'[\s\-_/·.,，。!！?？()（）\[\]【】\'"‘’“”]', '', str(s or '').lower())


@app.route('/api/resolve')
def api_resolve():
    """按元数据重新搜索并解析出可播放 token（收藏/歌单/最近播放失效后使用）。"""
    name = (request.args.get('name') or '').strip()
    singers = (request.args.get('singers') or '').strip()
    source = (request.args.get('source') or '').strip()
    want_root = (request.args.get('root') or '').strip().lower()
    if not name:
        return jsonify({'error': 'missing name'}), 400
    if source not in SUPPORTED_SOURCES:
        source = 'MiguMusicClient'
    query = (name + ' ' + singers).strip()[:100]
    try:
        client = MANAGER.client(source)
        # 单源搜索（阻塞，但在独立请求线程中），限制线程数减少上游压力
        results = client.search(keyword=query, num_threadings=3, request_overrides={}, rule={})
        if not isinstance(results, list) or not results:
            return jsonify({'error': 'not_found', 'source': source}), 404
        nn, ns = _norm(name), _norm(singers)
        best, best_score = None, -1
        for r in results:
            if not isinstance(getattr(r, 'download_url', None), str) or not str(r.download_url).startswith('http'):
                continue
            rroot = _plain(getattr(r, 'root_source', '')).lower()
            if want_root and rroot and rroot != want_root:
                continue
            rn, rs = _norm(getattr(r, 'song_name', '')), _norm(getattr(r, 'singers', ''))
            score = 0
            if rn == nn:
                score += 60
            elif nn and (nn in rn or rn in nn):
                score += 30
            if ns and rs:
                if rs == ns:
                    score += 30
                else:
                    ns_parts = [p for p in re.split(r'[/、,&]', ns) if p]
                    rs_parts = [p for p in re.split(r'[/、,&]', rs) if p]
                    score += 8 * sum(1 for p in ns_parts if p and any(p in q or q in p for q in rs_parts))
            if score > best_score:
                best, best_score = r, score
        if best is None:
            return jsonify({'error': 'not_found', 'source': source}), 404
        token = REGISTRY.add(best, source)
        payload = _track_payload(best, token)
        payload['resolved'] = True
        return jsonify(payload)
    except Exception as err:
        return jsonify({'error': 'resolve_failed', 'message': str(err)[:200]}), 502


# ---------------------------------------------------------------------------
# 酷狗懒解析（v1.1.0）：搜索只拿列表，点播时才解析直链
# 全局限速 1.2s/请求 + 429 指数退避 + 直链缓存，避免 jbsou 按 IP 限流
# ---------------------------------------------------------------------------
_KG_GATE = threading.RLock()
_KG_SESSION = None
_KG_LAST = 0.0
_KG_CACHE = {}
_KG_HOME = 'https://www.jbsou.cn/'
_KG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
_KG_INTERVAL = 1.25


def _kg_headers():
    return {'Origin': _KG_HOME.rstrip('/'), 'X-Requested-With': 'XMLHttpRequest', 'Referer': _KG_HOME,
            'Accept': 'application/json, text/javascript, */*; q=0.01'}


def _kg_wait_locked():
    global _KG_LAST
    wait = _KG_INTERVAL - (time.time() - _KG_LAST)
    if wait > 0:
        time.sleep(wait)
    _KG_LAST = time.time()


def _kg_session_locked():
    global _KG_SESSION
    if _KG_SESSION is None:
        s = requests.Session()
        s.headers.update({'User-Agent': _KG_UA})
        try:
            r = s.get(_KG_HOME, timeout=12, verify=False)
            mm = re.search(r'document\.cookie="mk_visit=([^;"]+)', r.text)
            if mm:
                s.cookies.set('mk_visit', mm.group(1), domain='www.jbsou.cn', path='/')
            s.get(_KG_HOME, timeout=12, verify=False)
        except Exception:
            pass
        _KG_SESSION = s
    return _KG_SESSION


def _kg_backoff(attempt, retry_after=None):
    if retry_after:
        try:
            v = float(retry_after)
            if 0 < v <= 30:
                time.sleep(v); return
        except Exception:
            pass
    time.sleep(min(10.0, 1.5 * (2 ** attempt)))


def _kugou_aggregate_search(keyword, deadline, emit):
    """酷狗搜索：只调用一次聚合站搜索接口，直接返回 8 条列表（不解析直链/歌词）。"""
    from musicdl.modules.utils.data import SongInfo as _SongInfo
    count = 0
    with _KG_GATE:
        sess = _kg_session_locked()
        data = None
        for attempt in range(4):
            if time.time() > deadline:
                break
            _kg_wait_locked()
            try:
                rr = sess.post(_KG_HOME, data={'input': keyword, 'filter': 'name', 'type': 'kugou', 'page': '1'},
                               headers=_kg_headers(), timeout=20, verify=False)
                if rr.status_code == 429:
                    _kg_backoff(attempt, rr.headers.get('Retry-After')); continue
                data = (rr.json() or {}).get('data') or []
                break
            except Exception:
                time.sleep(0.8)
        if not data:
            return 0
        seen = set()
        for x in data:
            sid = str(x.get('songid') or '')
            if not sid or not x.get('url') or sid in seen:
                continue
            seen.add(sid)
            si = _SongInfo(source='KugouMusicClient', root_source='kugou',
                           song_name=str(x.get('name') or '未知曲目').strip(),
                           singers=str(x.get('artist') or '未知艺人').replace('/', ', ').strip(),
                           album=str(x.get('album') or '').strip(), ext='', file_size_bytes=None, file_size='',
                           identifier=sid, duration_s=None, duration='', lyric=None, cover_url='',
                           download_url=None, download_url_status={})
            token = REGISTRY.add(si, 'KugouMusicClient', extra={'kugou_raw': x})
            emit('result', _track_payload(si, token))
            count += 1
            if count >= SEARCH_SIZE_PER_SOURCE:
                break
    return count


def _kugou_resolve_entry(entry):
    """按需解析一首酷狗歌的真实音频直链（串行 + 全局限速 + 429 退避 + 30 分钟缓存）。"""
    global _KG_LAST
    import urllib.parse as _up
    si = entry['song_info']
    raw = entry.get('kugou_raw') or {}
    sid = str(si.identifier)
    with _KG_GATE:
        if isinstance(si.download_url, str) and si.download_url.startswith('http'):
            return si.download_url
        cached = _KG_CACHE.get(sid)
        if cached and time.time() - cached[1] < 1800:
            si.download_url, si.ext = cached[0], cached[2]
            return si.download_url
        sess = _kg_session_locked()
        url_full = _up.urljoin(_KG_HOME, raw.get('url', ''))
        audio_url = None
        for attempt in range(6):
            _kg_wait_locked()
            try:
                rr = sess.get(url_full, headers={'X-Requested-With': 'XMLHttpRequest', 'Referer': _KG_HOME},
                              timeout=15, verify=False, allow_redirects=False)
                if rr.status_code in (301, 302, 303, 307, 308) and rr.headers.get('Location'):
                    audio_url = rr.headers['Location']; break
                if rr.status_code == 429:
                    _kg_backoff(attempt, rr.headers.get('Retry-After')); continue
                try:
                    jj = rr.json()
                    dd = jj.get('data')
                    u = (dd.get('url') if isinstance(dd, dict) else None) or jj.get('url')
                    if isinstance(u, str) and u.startswith('http'):
                        audio_url = u; break
                except Exception:
                    pass
            except Exception:
                pass
            time.sleep(0.6)
        if not audio_url:
            raise RuntimeError('kugou url resolve failed after retries')
        ext = 'mp3'
        try:
            pr = sess.get(audio_url, headers={'User-Agent': _KG_UA, 'Referer': 'https://www.kugou.com/', 'Range': 'bytes=0-1023'},
                          timeout=10, verify=False, stream=True)
            head_bytes = next(pr.iter_content(1024), b'')
            pr.close()
            if head_bytes[:4] == b'fLaC':
                ext = 'flac'
        except Exception:
            pass
        si.download_url = audio_url
        si.ext = ext
        _KG_CACHE[sid] = (audio_url, time.time(), ext)
        return audio_url


def _kugou_fetch_lyric(entry):
    """按需获取酷狗歌词（同样走全局限速，成功拿到后写回 SongInfo）。"""
    import urllib.parse as _up
    si = entry['song_info']
    raw = entry.get('kugou_raw') or {}
    if not raw.get('lrc'):
        return ''
    with _KG_GATE:
        if getattr(si, 'lyric', None):
            return si.lyric
        sess = _kg_session_locked()
        url = _up.urljoin(_KG_HOME, raw.get('lrc', ''))
        for attempt in range(3):
            _kg_wait_locked()
            try:
                lr = sess.get(url, headers={'X-Requested-With': 'XMLHttpRequest', 'Referer': _KG_HOME}, timeout=12, verify=False)
                if lr.status_code == 429:
                    _kg_backoff(attempt, lr.headers.get('Retry-After')); continue
                if lr.status_code == 200 and lr.text:
                    lyric = lr.text.split('</script>', 1)[-1].strip()
                    si.lyric = lyric
                    times = []
                    for mm in re.finditer(r'\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]', lyric):
                        frac = int(mm.group(3) or 0)
                        if mm.group(3) and len(mm.group(3)) == 2: frac *= 10
                        elif mm.group(3) and len(mm.group(3)) == 1: frac *= 100
                        times.append(int(mm.group(1)) * 60 + int(mm.group(2)) + frac / 1000.0)
                    if times:
                        si.duration_s = int(max(times))
                        si.duration = '%02d:%02d' % (si.duration_s // 60, si.duration_s % 60)
                    return lyric
            except Exception:
                time.sleep(0.6)
        return ''


# ---------------------------------------------------------------------------
# 云端喜欢曲库（v1.3.0）
#   - 点红心时把整首音频上传到持久目录（魔搭 /mnt/workspace，本地开发用 build/library）
#   - 喜欢列表在线播放直接走 /api/cloud/<code>/audio/<id>，不再找源
#   - 未点红心的歌每次播放仍走 /api/resolve 搜索音乐源
# ---------------------------------------------------------------------------
_CLOUD_LOCK = threading.Lock()
_CLOUD_EXTS = {'mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav', 'opus'}
_CLOUD_MIME = {'mp3': 'audio/mpeg', 'flac': 'audio/flac', 'm4a': 'audio/mp4', 'aac': 'audio/aac',
               'ogg': 'audio/ogg', 'wav': 'audio/wav', 'opus': 'audio/ogg'}


def _cloud_code_ok(code):
    return isinstance(code, str) and re.match(r'^[A-Za-z0-9_-]{8,64}$', code) is not None


def _cloud_root():
    env = os.environ.get('XZ_LIBRARY_DIR')
    if env:
        return env
    return os.path.join(BASE_DIR, 'build', 'library') if os.name == 'nt' else '/mnt/workspace/xianzhu_library'


def _cloud_dir(code):
    d = os.path.join(_cloud_root(), code)
    os.makedirs(os.path.join(d, 'files'), exist_ok=True)
    return d


def _cloud_read_index(d):
    try:
        with open(os.path.join(d, 'index.json'), 'r', encoding='utf-8') as f:
            data = json.load(f)
            return data if isinstance(data, list) else []
    except Exception:
        return []


def _cloud_write_index(d, items):
    tmp = os.path.join(d, 'index.json.tmp')
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(items, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(d, 'index.json'))


@app.route('/api/cloud/<code>/library')
def api_cloud_library(code):
    if not _cloud_code_ok(code):
        return jsonify({'error': 'bad_code'}), 400
    try:
        items = _cloud_read_index(_cloud_dir(code))
    except Exception:
        items = []
    items.sort(key=lambda x: x.get('saved_at', 0), reverse=True)
    return jsonify(items)


@app.route('/api/cloud/like', methods=['POST'])
def api_cloud_like():
    data = request.get_json(silent=True) or {}
    code = data.get('code')
    token = data.get('token')
    if not _cloud_code_ok(code):
        return jsonify({'error': 'bad_code'}), 400
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'error': 'token_expired', 'message': '播放凭证已过期，请重新点一下歌再喜欢'}), 410
    si = entry['song_info']
    t = data.get('track') or {}
    def _cm(v):
        s = str(v if v is not None else '').strip()
        return '' if s.upper() == 'NULL' else s
    key = '|'.join(_cm(t.get(k, '')) for k in ('source', 'root_source', 'song_name', 'singers', 'album'))
    if not key.strip('|'):
        key = '|'.join(_cm(getattr(si, k, '')) for k in ('source', 'root_source', 'song_name', 'singers', 'album'))
    try:
        with _CLOUD_LOCK:
            d = _cloud_dir(code)
            items = _cloud_read_index(d)
            for it in items:
                if it.get('key') == key:
                    if os.path.exists(os.path.join(d, 'files', it.get('file', ''))):
                        return jsonify(it)
            audio_url = _entry_audio_url(entry)
            if not audio_url and entry.get('kugou_raw'):
                try:
                    audio_url = _kugou_resolve_entry(entry)
                except Exception:
                    audio_url = None
            if not audio_url:
                return jsonify({'error': 'no_audio', 'message': '音频直链不可用'}), 502
            ext = str(getattr(si, 'ext', '') or 'mp3').lower()
            if ext not in _CLOUD_EXTS:
                ext = 'mp3'
            sid = hashlib.sha1((code + '|' + key).encode('utf-8')).hexdigest()[:16]
            filename = sid + '.' + ext
            final_path = os.path.join(d, 'files', filename)
            # 跨同步码合并优化：同一首歌已经在其它同步码的云端库里时，直接服务器本地复制，
            # 不再重复从上游下载（也避免大 FLAC 上传超时或上游链接过期）
            for other_code in os.listdir(_cloud_root()):
                if other_code == code or not _cloud_code_ok(other_code):
                    continue
                other_dir = os.path.join(_cloud_root(), other_code)
                for oit in _cloud_read_index(other_dir):
                    if oit.get('key') != key:
                        continue
                    src = os.path.join(other_dir, 'files', oit.get('file', ''))
                    if not os.path.exists(src) or os.path.getsize(src) == 0:
                        continue
                    oext = str(oit.get('ext', 'mp3')).lower()
                    if oext not in _CLOUD_EXTS:
                        oext = 'mp3'
                    ofilename = sid + '.' + oext
                    ofinal = os.path.join(d, 'files', ofilename)
                    shutil.copyfile(src, ofinal)
                    item = dict(oit)
                    item.update({'id': sid, 'file': ofilename, 'ext': oext, 'size': os.path.getsize(ofinal),
                                 'saved_at': int(time.time() * 1000), 'cloud': True})
                    items = [it for it in items if it.get('id') != sid]
                    items.insert(0, item)
                    _cloud_write_index(d, items)
                    return jsonify(item)
            tmp_path = final_path + '.part'
            headers = dict(entry.get('headers') or {})
            headers.pop('Range', None)
            with requests.get(audio_url, headers=headers, cookies=entry.get('cookies') or {}, stream=True, timeout=(15, 240)) as r:
                if r.status_code not in (200, 206):
                    return jsonify({'error': 'upstream_failed', 'message': '上游返回 ' + str(r.status_code)}), 502
                with open(tmp_path, 'wb') as f:
                    for chunk in r.iter_content(1024 * 256):
                        if chunk:
                            f.write(chunk)
            if not os.path.exists(tmp_path) or os.path.getsize(tmp_path) == 0:
                try: os.remove(tmp_path)
                except Exception: pass
                return jsonify({'error': 'empty_audio'}), 502
            os.replace(tmp_path, final_path)
            item = {
                'id': sid, 'key': key,
                'song_name': _cm(getattr(si, 'song_name', '')) or _cm(t.get('song_name')) or '未知曲目',
                'singers': _cm(getattr(si, 'singers', '')) or _cm(t.get('singers')) or '未知艺人',
                'album': _cm(getattr(si, 'album', '')) or _cm(t.get('album')),
                'source': _cm(getattr(si, 'source', '')) or _cm(t.get('source')),
                'root_source': _cm(getattr(si, 'root_source', '')) or _cm(t.get('root_source')),
                'source_label': str(t.get('source_label') or ''),
                'provider_label': str(t.get('provider_label') or ''),
                'ext': ext, 'duration': str(getattr(si, 'duration', '') or t.get('duration') or ''),
                'duration_s': getattr(si, 'duration_s', None) or t.get('duration_s'),
                'lossless': bool(getattr(si, 'lossless', False)),
                'lyric': str(getattr(si, 'lyric', '') or ''),
                'size': os.path.getsize(final_path), 'file': filename, 'saved_at': int(time.time() * 1000),
                'cloud': True,
            }
            items = [it for it in items if it.get('id') != sid]
            items.insert(0, item)
            _cloud_write_index(d, items)
            return jsonify(item)
    except Exception as err:
        return jsonify({'error': 'cloud_upload_failed', 'message': str(err)[:200]}), 502


@app.route('/api/cloud/<code>/like/<sid>', methods=['DELETE'])
def api_cloud_unlike(code, sid):
    if not _cloud_code_ok(code) or not re.match(r'^[0-9a-f]{16}$', sid or ''):
        return jsonify({'error': 'bad_request'}), 400
    with _CLOUD_LOCK:
        d = _cloud_dir(code)
        items = _cloud_read_index(d)
        keep, removed = [], None
        for it in items:
            if it.get('id') == sid:
                removed = it
            else:
                keep.append(it)
        if removed:
            try: os.remove(os.path.join(d, 'files', removed.get('file', '')))
            except Exception: pass
            _cloud_write_index(d, keep)
    return jsonify({'ok': True})


@app.route('/api/cloud/<code>/unlike/<sid>', methods=['POST'])
def api_cloud_unlike_post(code, sid):
    """魔搭公网网关（ms.show）会拦截 DELETE 方法，前端改用 POST 调用同一个删除逻辑。"""
    return api_cloud_unlike(code, sid)


@app.route('/api/cloud/<code>/audio/<sid>')
def api_cloud_audio(code, sid):
    if not _cloud_code_ok(code) or not re.match(r'^[0-9a-f]{16}$', sid or ''):
        return jsonify({'error': 'bad_request'}), 400
    d = _cloud_dir(code)
    item = next((it for it in _cloud_read_index(d) if it.get('id') == sid), None)
    if not item:
        return jsonify({'error': 'not_found'}), 404
    path = os.path.join(d, 'files', item.get('file', ''))
    if not os.path.exists(path):
        return jsonify({'error': 'file_missing'}), 404
    size = os.path.getsize(path)
    start, end, status = 0, size - 1, 200
    rng = request.headers.get('Range')
    if rng:
        m = re.match(r'bytes=(\d*)-(\d*)', rng.strip())
        if m:
            if m.group(1):
                start = int(m.group(1)); end = int(m.group(2)) if m.group(2) else size - 1
            elif m.group(2):
                start = max(0, size - int(m.group(2))); end = size - 1
            if start >= size or end < start:
                return Response(status=416, headers={'Content-Range': 'bytes */%d' % size})
            end = min(end, size - 1); status = 206
    length = end - start + 1
    def gen():
        with open(path, 'rb') as f:
            f.seek(start); left = length
            while left > 0:
                chunk = f.read(min(256 * 1024, left))
                if not chunk: break
                left -= len(chunk); yield chunk
    resp = Response(stream_with_context(gen()), status=status, mimetype=_CLOUD_MIME.get(item.get('ext', 'mp3'), 'application/octet-stream'))
    resp.headers['Accept-Ranges'] = 'bytes'
    resp.headers['Content-Length'] = str(length)
    resp.headers['Cache-Control'] = 'private, max-age=3600'
    if status == 206:
        resp.headers['Content-Range'] = 'bytes %d-%d/%d' % (start, end, size)
    return resp


@app.route('/api/cloud/health')
def api_cloud_health():
    root = _cloud_root()
    try:
        os.makedirs(root, exist_ok=True)
        st = os.statvfs(root) if hasattr(os, 'statvfs') else None
        return jsonify({'ok': True, 'root': root, 'writable': os.access(root, os.W_OK),
                        'free_gb': round(st.f_bavail * st.f_frsize / 1073741824, 1) if st else None,
                        'total_gb': round(st.f_blocks * st.f_frsize / 1073741824, 1) if st else None})
    except Exception as err:
        return jsonify({'ok': False, 'root': root, 'error': str(err)[:160]}), 500


# ---------------------------------------------------------------------------
# 应用更新服务（Android / Windows）
#   - GET  /api/app/version?platform=android  客户端启动时检查新版本
#   - GET  /api/app/download/<platform>       下载最新安装包（支持 Range）
#   - POST /api/app/publish                   发布新版本（需 X-Publish-Key，密钥只在本地）
#   发布文件存到持久目录 /mnt/workspace/xianzhu_releases
# ---------------------------------------------------------------------------
_APP_PUBLISH_KEY_HASH = 'bf442d80e70e036a875debce5063ebf06ce7a7bdd54bc0ff2806997e3ca433e2'


def _app_release_root():
    env = os.environ.get('XZ_RELEASE_DIR')
    if env:
        return env
    return os.path.join(BASE_DIR, 'build', 'releases') if os.name == 'nt' else '/mnt/workspace/xianzhu_releases'


def _app_manifest_path():
    root = _app_release_root()
    os.makedirs(root, exist_ok=True)
    return os.path.join(root, 'manifest.json')


def _app_read_manifest():
    try:
        with open(_app_manifest_path(), 'r', encoding='utf-8') as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _app_write_manifest(data):
    p = _app_manifest_path()
    tmp = p + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, p)


@app.route('/api/app/version')
def api_app_version():
    platform = (request.args.get('platform') or 'android').strip().lower()
    if platform not in ('android', 'windows'):
        return jsonify({'error': 'bad_platform'}), 400
    m = _app_read_manifest().get(platform)
    if not m:
        return jsonify({'platform': platform, 'available': False}), 404
    # 魔搭容器内部 request.host_url 是 VPC 内网域名，手机无法访问；固定返回公网应用地址
    base = (os.environ.get('XZ_PUBLIC_BASE') or 'https://qc9999-xianzhu.ms.show').rstrip('/')
    out = dict(m)
    out['platform'] = platform
    out['available'] = True
    out['url'] = base + '/api/app/download/' + platform
    resp = jsonify(out)
    resp.headers['Cache-Control'] = 'no-store'
    resp.headers['Access-Control-Allow-Origin'] = '*'
    return resp


@app.route('/api/app/download/<platform>')
def api_app_download(platform):
    if platform not in ('android', 'windows'):
        return jsonify({'error': 'bad_platform'}), 404
    m = _app_read_manifest().get(platform)
    if not m or not m.get('file'):
        return jsonify({'error': 'no_release'}), 404
    filename = os.path.basename(str(m['file']))
    root = _app_release_root()
    if not os.path.exists(os.path.join(root, filename)):
        return jsonify({'error': 'file_missing'}), 404
    mime = 'application/vnd.android.package-archive' if platform == 'android' else 'application/zip'
    return send_from_directory(root, filename, as_attachment=True, download_name=filename, mimetype=mime, max_age=0)


@app.route('/api/app/publish', methods=['POST'])
def api_app_publish():
    given = request.headers.get('X-Publish-Key', '')
    if not given or not secrets.compare_digest(hashlib.sha256(given.encode('utf-8')).hexdigest(), _APP_PUBLISH_KEY_HASH):
        return jsonify({'error': 'forbidden'}), 403
    platform = (request.form.get('platform') or '').strip().lower()
    if platform not in ('android', 'windows'):
        return jsonify({'error': 'bad_platform'}), 400
    f = request.files.get('file')
    if not f:
        return jsonify({'error': 'no_file'}), 400
    version_name = (request.form.get('versionName') or '').strip()
    try:
        version_code = int(request.form.get('versionCode') or '0')
    except Exception:
        version_code = 0
    if not version_name or version_code <= 0:
        return jsonify({'error': 'bad_version'}), 400
    ext = '.apk' if platform == 'android' else '.zip'
    safe_ver = re.sub(r'[^0-9A-Za-z._-]', '_', version_name)
    filename = 'Xianzhu-%s-%s%s' % (platform, safe_ver, ext)
    root = _app_release_root()
    os.makedirs(root, exist_ok=True)
    tmp = os.path.join(root, filename + '.part')
    f.save(tmp)
    final = os.path.join(root, filename)
    os.replace(tmp, final)
    h = hashlib.sha256()
    with open(final, 'rb') as fp:
        for chunk in iter(lambda: fp.read(1024 * 1024), b''):
            h.update(chunk)
    entry = {'versionCode': version_code, 'versionName': version_name, 'file': filename,
             'size': os.path.getsize(final), 'sha256': h.hexdigest(), 'notes': request.form.get('notes') or '',
             'publishedAt': int(time.time() * 1000)}
    with _CLOUD_LOCK:
        m = _app_read_manifest(); m[platform] = entry; _app_write_manifest(m)
    # 清理同平台的旧安装包，避免云端越积越多
    for old in os.listdir(root):
        if old.startswith('Xianzhu-%s-' % platform) and old.endswith(ext) and old != filename:
            try: os.remove(os.path.join(root, old))
            except Exception: pass
    return jsonify({'ok': True, **entry})


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    host = os.environ.get('HOST', '127.0.0.1')
    print('\n  弦柱 music player running at  http://%s:%d\n' % (host, port))
    app.run(host=host, port=port, threaded=True, debug=False)
