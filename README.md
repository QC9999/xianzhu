# 弦柱（Xianzhu）· 免费听歌软件

基于 [CharlesPikachu/musicdl](https://github.com/CharlesPikachu/musicdl) 的音乐搜索 / 在线播放 / 歌词 / 收藏歌单 / 本地离线音乐库；前端界面原创，深色红黑风格。

> 仅用于个人学习与研究。musicdl 使用 PolyForm Noncommercial 1.0.0 许可，本项目不用于商业分发；音乐版权归各平台与权利人所有。

## 结构

- `app.py`：Flask 后端（musicdl 流式搜索 SSE、音频 Range 代理、封面/歌词代理、收藏曲目重新解析 `/api/resolve`）
- `static/`：纯原生 HTML/CSS/JS 前端（无外部 CDN 依赖），手机与桌面自适应
- `Dockerfile` / `requirements.txt` / `render.yaml`：Render 免费 Docker Web Service 部署
- 用户数据全部保存在客户端设备：收藏/歌单/最近播放/搜索历史用 `localStorage`，本地音乐库用 `IndexedDB` 存整首音频 Blob，服务端不落盘

## 功能

- 多源搜索：咪咕音乐（默认）、网易云音乐、QQ 音乐、酷我音乐，可多选；SSE 逐条返回结果
- 播放：播放/暂停、上一首/下一首、列表循环/单曲循环/随机、进度拖动、音量、Media Session
- 歌词：LRC 逐行高亮滚动（全屏歌词页，移动端适配）
- 我的喜欢、我的歌单（新建/删除/添加/移除）、最近播放、搜索历史
- 本地音乐库：一键下载整首音频到设备，离线可播、可导出、可删除
- 后端重启导致曲目 token 失效时，从我的喜欢/歌单/最近播放点歌会自动通过 `/api/resolve` 重新解析

## 本地运行

```powershell
cd D:\ai\xianzhu
.\.venv\Scripts\python.exe app.py
# 浏览器打开 http://127.0.0.1:5000
```

环境变量：`PORT`（默认 5000）、`HOST`（默认 127.0.0.1）、`SEARCH_SIZE_PER_SOURCE`（默认 6）、`PER_SOURCE_TIMEOUT`（默认 35 秒）。

## 部署（免费方案：GitHub + Render）

仓库代码推送到 GitHub 后，在 Render 用 Blueprint 部署：

1. 登录 https://dashboard.render.com （用 GitHub 账号）
2. 打开一键部署链接：`https://render.com/deploy?repo=https://github.com/QC9999/xianzhu`
3. 确认 Blueprint `xianzhu-music`（Free 套餐、Singapore 区域、Docker）→ Apply
4. 等构建完成，得到 `https://xianzhu-music-xxxx.onrender.com` 地址

Render 免费实例 15 分钟无访问会休眠，下次访问约 1 分钟唤醒；实例重启后内存里的曲目 token 失效，前端会按需重新解析。收藏/歌单/本地音乐保存在设备上，不受重启影响。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/healthz` | 健康检查 |
| GET | `/api/sources` | 音源列表 |
| GET | `/api/search?q=&sources=` | SSE：source_start / result / source_done / source_error / done |
| GET | `/api/stream/<token>` | 音频代理，支持 Range |
| GET | `/api/cover/<token>` | 封面代理 |
| GET | `/api/lyric/<token>` | LRC 歌词 |
| GET | `/api/resolve?name=&singers=&source=` | 按元数据重新搜索解析 token |
