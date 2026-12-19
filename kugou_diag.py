# -*- coding: utf-8 -*-
"""酷狗直链解析候选接口体检（临时诊断模块）。

输入酷狗 songid/hash，并发测试多个第三方解析接口，返回状态/耗时/直链/音频头校验。
只在 /api/diag/kugou 调试接口里使用，正式播放走 app.py 的解析器链。
"""
import base64
import json
import time
import uuid
import urllib.parse

import requests
import urllib3

urllib3.disable_warnings()
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
TIMEOUT = 9


def _sniff(url):
    """取前 1KB 判断真实音频格式。"""
    try:
        r = requests.get(url, headers={'User-Agent': UA, 'Referer': 'https://www.kugou.com/', 'Range': 'bytes=0-1023'},
                         timeout=7, verify=False, stream=True)
        b = next(r.iter_content(1024), b'')
        r.close()
        if b[:4] == b'fLaC':
            return 'flac'
        if b[:3] == b'ID3' or (len(b) > 1 and b[0] == 0xFF and (b[1] & 0xE0) == 0xE0):
            return 'mp3'
        return 'unknown:' + b[:4].hex()
    except Exception as e:
        return 'sniff_err:' + type(e).__name__


def _from_redirect_or_json(r):
    if r.status_code in (301, 302, 303, 307, 308) and r.headers.get('Location'):
        return r.headers['Location']
    try:
        j = r.json()
    except Exception:
        return None
    if isinstance(j, dict):
        for k in ('url', 'play_url', 'src'):
            v = j.get(k)
            if isinstance(v, str) and v.startswith('http'):
                return v
        d = j.get('data')
        if isinstance(d, str) and d.startswith('http'):
            return d
        if isinstance(d, dict):
            for k in ('url', 'play_url', 'src'):
                v = d.get(k)
                if isinstance(v, str) and v.startswith('http'):
                    return v
        if isinstance(d, list) and d and isinstance(d[0], dict):
            v = d[0].get('url')
            if isinstance(v, str) and v.startswith('http'):
                return v
    return None


def _get(name, url, headers=None):
    t = time.time()
    try:
        r = requests.get(url, headers={'User-Agent': UA, **(headers or {})}, timeout=TIMEOUT, verify=False, allow_redirects=False)
        u = _from_redirect_or_json(r)
        return {'name': name, 'ms': int((time.time() - t) * 1000), 'status': r.status_code, 'url': u,
                'body': '' if u else r.text[:140].replace('\n', ' '), 'kind': _sniff(u) if u else ''}
    except Exception as e:
        return {'name': name, 'ms': int((time.time() - t) * 1000), 'error': type(e).__name__ + ':' + str(e)[:80]}


def _post(name, url, data, headers=None, path=None):
    t = time.time()
    try:
        r = requests.post(url, data=data, headers={'User-Agent': UA, **(headers or {})}, timeout=TIMEOUT, verify=False, allow_redirects=False)
        u = _from_redirect_or_json(r)
        if u and path:
            u = urllib.parse.urljoin(url, u)
        return {'name': name, 'ms': int((time.time() - t) * 1000), 'status': r.status_code, 'url': u,
                'body': '' if u else r.text[:140].replace('\n', ' '), 'kind': _sniff(u) if u else ''}
    except Exception as e:
        return {'name': name, 'ms': int((time.time() - t) * 1000), 'error': type(e).__name__ + ':' + str(e)[:80]}


def probe(h, kw='周杰伦 晴天'):
    tasks = []
    # 1) baka meting
    tasks.append(lambda: _get('baka.plus', f'https://api.baka.plus/meting/?server=kugou&type=url&id={h}&br=2000'))
    # 2) lzmhhh
    tasks.append(lambda: _post('lzmhhh', 'https://music.lzmhhh.com/api/music/url', {'id': h, 'type': 'kg'},
                               {'Referer': 'https://music.lzmhhh.com/', 'Origin': 'https://music.lzmhhh.com'}))
    # 3) 90svip
    tasks.append(lambda: _post('90svip', 'https://music.90svip.cn/', {'input': h, 'filter': 'id', 'type': 'kugou', 'page': '1'},
                               {'Referer': 'https://music.90svip.cn/', 'Origin': 'https://music.90svip.cn', 'X-Requested-With': 'XMLHttpRequest'}, path=True))
    # 4) tom.moe
    tasks.append(lambda: _post('tom.moe', 'https://music.tom.moe/', {'input': h, 'filter': 'id', 'type': 'kugou', 'page': '1'},
                               {'Referer': 'https://music.tom.moe/', 'Origin': 'https://music.tom.moe', 'X-Requested-With': 'XMLHttpRequest'}, path=True))
    # 5) xianyuw
    def xianyu():
        k = base64.b64decode('c2stYzE5NWQwYzhkYWUzZmVkM2FjM2E0MmU2YTk5YTZjYjg=').decode()
        return _get('xianyuw', f'https://apii.xianyuw.cn/api/v1/kugou-music-search?id={h}&key={k}&no_url=0&br=hires')
    tasks.append(xianyu)
    # 6) 317ak
    def ak317():
        k = base64.b64decode('UE9WTUhLSklYOEE3SUdIMkZNMVA=').decode()
        return _get('317ak', f'https://api.317ak.com/api/yinyue/kugougl?ckey={k}&i={h}&br=6&type=json&lrc=1')
    tasks.append(ak317)
    # 7) chksz
    tasks.append(lambda: _get('chksz', f'https://api.chksz.com/api/kugou_music?id={h}&size=master',
                              {'Referer': 'https://cp.chksz.top/', 'Origin': 'https://cp.chksz.top'}))
    # 8) cocodownloader
    tasks.append(lambda: _get('cocodownloader', f'https://cocodownloader.markqq.com/api/url?id={h}&provider=kugou'))
    # 9) haitangw
    tasks.append(lambda: _get('haitangw', f'https://musicapi.haitangw.net/kgqq/kg.php?type=json&id={h}&level=exhigh'))
    # 10) injahow meting
    tasks.append(lambda: _get('injahow', f'https://api.injahow.cn/meting/?server=kugou&type=url&id={h}'))
    # 11) GDStudio
    tasks.append(lambda: _get('gdstudio', f'https://music-api.gdstudio.xyz/api.php?types=url&source=kugou&id={h}&br=320'))
    # 12) Kugou mobile getSongInfo control
    tasks.append(lambda: _get('kugou_mobile', f'https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash={h}',
                              {'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'}))
    # 13) qqovo bootstrap + signed meting
    def qqovo():
        t = time.time()
        try:
            s = requests.Session()
            s.headers.update({'User-Agent': UA, 'Referer': 'https://qqovo.top/room/4SVWQK', 'Origin': 'https://qqovo.top'})
            r = s.post('https://qqovo.top/api/session/bootstrap', json={'deviceId': str(uuid.uuid4())}, timeout=TIMEOUT, verify=False)
            key = (r.json() or {}).get('apiSignKey', '')
            if not key:
                return {'name': 'qqovo', 'ms': int((time.time() - t) * 1000), 'status': r.status_code, 'body': r.text[:120]}
            url = f'https://qqovo.top/api/meting?server=kugou&type=url&id={h}&quality=lossless'
            parsed = urllib.parse.urlparse(url)
            query = '&'.join(f'{k}={v}' for k, v in sorted(urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)))
            ts, nonce = str(int(time.time())), str(uuid.uuid4())
            import hmac, hashlib
            payload = '\n'.join(['GET', parsed.path, query, '', ts, nonce])
            sig = base64.urlsafe_b64encode(hmac.new(key.encode(), payload.encode(), hashlib.sha256).digest()).decode().rstrip('=')
            rr = s.get(url, headers={'X-OM-Ts': ts, 'X-OM-Nonce': nonce, 'X-OM-Sign': sig}, timeout=TIMEOUT, verify=False, allow_redirects=False)
            u = _from_redirect_or_json(rr)
            return {'name': 'qqovo', 'ms': int((time.time() - t) * 1000), 'status': rr.status_code, 'url': u,
                    'body': '' if u else rr.text[:140].replace('\n', ' '), 'kind': _sniff(u) if u else ''}
        except Exception as e:
            return {'name': 'qqovo', 'ms': int((time.time() - t) * 1000), 'error': type(e).__name__ + ':' + str(e)[:80]}
    tasks.append(qqovo)

    from concurrent.futures import ThreadPoolExecutor, as_completed
    results = []
    with ThreadPoolExecutor(max_workers=len(tasks)) as ex:
        futs = [ex.submit(fn) for fn in tasks]
        for f in as_completed(futs):
            try:
                results.append(f.result())
            except Exception as e:
                results.append({'name': '?', 'error': repr(e)[:80]})
    order = ['baka.plus', 'lzmhhh', '90svip', 'tom.moe', 'xianyuw', '317ak', 'chksz', 'cocodownloader', 'haitangw', 'injahow', 'gdstudio', 'kugou_mobile', 'qqovo']
    results.sort(key=lambda x: order.index(x.get('name')) if x.get('name') in order else 99)
    return {'hash': h, 'results': results}
