# 遥测与实时状态子系统架构指南

> 类型：reference

本文档汇集 `lyjwpage` 全站各实时状态模块的接入架构、数据流向、硬件/第三方 API 适配细节、协议决策与运维备忘。供开发者与 Agent 深入维护、排错与扩展时参考。

---

## 目录

1. [统一数据后端与通信模型](#1-统一数据后端与通信模型)
2. [最近在看 — Emby 流媒体](#2-最近在看--emby-流媒体)
3. [最近在听 — Apple Music 深度集成](#3-最近在听--apple-music-深度集成)
4. [歌词与动态封面 — amp-api](#4-歌词与动态封面--amp-api)
5. [Web 播放器与「一起听」 — amcore-hiro-ts](#5-web-播放器与一起听--amcore-hiro-ts)
6. [充电设备 — Anker Prime 160W 与 A110G](#6-充电设备--anker-prime-160w-与-a110g)
7. [AI Coding — 多来源 token 用量与年度热力图](#7-ai-coding--多来源-token-用量与年度热力图)
8. [AI Coding Agent 账号限额](#8-ai-coding-agent-账号限额)
9. [本机活动与前台应用 — Mac Telemetry Hub](#9-本机活动与前台应用--mac-telemetry-hub)
10. [HomePod mini 播放实况 — Home Assistant](#10-homepod-mini-播放实况--home-assistant)
11. [活动圆环 — lyjwpage iOS App](#11-活动圆环--lyjwpage-ios-app)
12. [落地节点监控与调频](#12-落地节点监控与调频)
13. [PWA 与边缘缓存规则](#13-pwa-与边缘缓存规则)
14. [跨域活动脉搏（Pulse）](#14-跨域活动脉搏pulse)
15. [Meta Quest 与 Beat Saber 实时遥测与观战](#15-meta-quest-与-beat-saber-实时遥测与观战)

---

## 1. 统一数据后端与通信模型

### 架构边界
- **唯一数据后端**：Cloudflare Workers 承担接收上报、持久化（Durable Objects SQLite）、提供状态 API、缓存外部数据、WebSocket 广播以及在线人数统计。上报由无状态的上报入口 Worker（`workers/ingress`）鉴权、校验并按数据层拆开，实时那一半经 Service Binding 交给持有 Durable Object 的状态核心（`workers/core`）。
- **站点是读取边缘**：site Worker 负责 SSR 首屏、页面与状态缓存、静态资源分发和图片优化，并在站点域名上回答 `/api/*`：可滞后视图直接读 `LAG` KV（`shared/lag-views.ts`），其余经 Service Binding 原样交给 core / ai / collector。它不写状态、不持有密钥。
- **客户端只连站点**：浏览器按 `PUBLIC_BACKEND_URL`（生产是站点域名）读状态、连 `/ws`，由 site Worker 按归属回答或转交，SWR 统一管理数据缓存与实时更新。
- **原生客户端**：[`apps/ios`](../apps/ios/README.md) 读同一个 core Worker：状态 GET 不带 `Origin`（core Worker 只拦带了且不在白名单的来源），推送长连接自报站点域名作 `Origin`（`/ws` 缺来源一律 403），所以改 `ALLOWED_ORIGINS` 时要保留站点域名。取数节奏照浏览器端的登记表，只在前台连推送、退后台即断，在线人数的语义和关掉标签页一致。

### 通信端点规范

| 方法 | 路径 | 鉴权 | 作用 |
| --- | --- | --- | --- |
| `POST` | `ingest.homepage.lyjw.llc/api/ingest/<来源>` | Cloudflare Access service token（每个上报方一把、可授权多个来源，上报入口 Worker 再验 JWT 并按来源限权） | 上报入口校验、拆分；状态核心落库、触发广播与首页缓存失效（`quest` 走下方 WebSocket，无 HTTP POST） |
| `GET`（`Upgrade: websocket`） | `ingest.homepage.lyjw.llc/api/ingest/quest` | Cloudflare Access service token（标准双头 `CF-Access-Client-Id` / `CF-Access-Client-Secret`，权限 `ingest:quest`） | Meta Quest Beat Saber 统一遥测上行通道，鉴权后经 `CORE.fetch` 直通私有 `StateCore.fetch` 与独立 DO `BeatSaberRoom` |
| `GET`/`HEAD`/`PUT`/`POST`/`DELETE` | `ingest.homepage.lyjw.llc/api/ingest/quest/packs/*` | Cloudflare Access service token（权限 `ingest:quest`） | 私有曲库包 R2 桶 `lyjw-beatsaber` 的清单读取、查重、上传、下载、删除与 BeatSaver 边缘导入 |
| `GET`（`Upgrade: websocket`） | `/api/beatsaber/live` | 公开只读，校验来源 | Beat Saber 观众从 `BeatSaberRoom` 接收当前对局与动作 |
| `GET` | `/api/beatsaber/packs/<令牌>` | 公开只读，校验来源且仅当前在播曲目有效 | 按房间签发的 32 位短时令牌流式下发当前曲目的标准 `.zip` 地图包（单曲结束或切歌即失效） |
| `GET` | `/ws?visible=1\|0` | 来源校验（`ALLOWED_ORIGINS`） | 实时事件推送长连接，也是在线人数的来源：页面切到后台不断开，只发 `visible` / `hidden` |
| `GET` | `/count` | 公开 | `{ connections, online }`：开着的页面（含后台）与此刻可见的页面 |
| `GET` | `/api/status/<模块>` | 公开 | 状态列表或历史数据查询 |
| `GET` | `/api/status/<模块>/now` | 公开 | 状态即时快照查询 |

### 信封与容错设计
- 所有 `/api/status/*` 端点共用统一信封格式：`{ ok: true, data: ... }` 或 `{ ok: false, error: ... }`。
- 上游故障或源离线时返回 200 HTTP 状态码并在信封内标记 `{ ok: false }`，避免 5xx 错误导致前端 SWR 全局打崩。

### 推送通信机制（Cloudflare WebSocket Hibernation）
- **选型**：不用第三方托管推送，也不自建常驻服务器，采用 Cloudflare Durable Object 的 WebSocket Hibernation（休眠）API。
- **资源利用**：客户端连接走 `ctx.acceptWebSocket()`，心跳由运行时 `setWebSocketAutoResponse` 自动回复。无事件时实例完全休眠，支持挂载大量并发而不耗费运行时间。
- **事件划分**：
  - **状态翻面即时推**：前台应用切换、切歌、插拔充电头、上报器上下线、列表变动等事件通过 WebSocket 广播。
  - **连续滚动指标不推送**：功率曲线采样、token 用量这类累计读数由卡片按自己的间隔轮询，避免推送沦为无谓的频繁轮询。
  - **事件负载设计**：
    - 带数据的事件（登记表 `shared/status-views.ts` 里带 `event` 的视图）：**一律携带那条端点的整份数据**（充电头不带历史点，由浏览器接上已有曲线），浏览器收到后直接更新 SWR 缓存，避免回源请求打满并发。
    - `presence`：**仅发送失效通知**（payload 为 `null`），浏览器根据本地保存的 `lastSeenAt` 和 `heartbeatWindowMs` 自行判定是否真正超时断流。
- **兜底轮询**：推送覆盖整份的实时视图（登记表 `pushCovers`）在 WebSocket 连着时只保留兜底轮询（`src/lib/poll-schedule.ts#PUSH_SAFETY_NET_MS`）；断开时回到卡片自己的快间隔。重连后回源一次带推送事件的视图（登记表 `event`），补上断线期间漏掉的推送；页面在后台时只记下待补，回到前台再取。重连退避与稳定判据见 `src/lib/live-reconnect.ts`。带心跳判活（`lastSeenAt`）或滚动读数的卡不退，照常轮询。

---

## 2. 最近在看 — Emby 流媒体

### 架构设计
- **完全不向 Emby 发起直连请求**：站点部署在云端公网，无法直达家庭内网 Emby 实例（`http://emby.local:8096`）。
- **NAS 推送代理**：由 NAS 上的 `reporters/emby-reporter` 负责观测 Emby，并通过 `POST /api/ingest/emby` 将规范化数据推送到 Worker。

### 数据流与触发条件
1. **播放通知只当触发器**：Emby 原生 Webhook 缺乏自定义 Header 支持，由 NAS 代理接收。除「停止」外，代理收到后立刻查一次 `/Sessions`，位置、暂停状态、设备名以会话为准；「停止」直接给站点清掉播放状态。上报用代理自己的 Access service token。
2. **播放位置与偏离推算**：
   - 代理在播放状态切换（开始/暂停/继续/停止）、换片、播放环境（设备、播放方式、规格）变化、位置偏离站点推算值，以及每隔 `reanchorMs` 重新落锚时推送（判据见 `reporters/emby-reporter/src/index.ts#sessionTick`）。
   - Emby 不对进度拖动发 Webhook，因此 NAS 代理在播放时按 `sessionActiveIntervalMs` 轮询 `/Sessions`；但只有真实进度与站点推算值偏差超过 `seekToleranceMs` 时才因位置触发网络推送。
   - 浏览器端利用播放锚点（`positionMs`、`durationMs`、`observedAt`）在未暂停时由本地时间自动推算进度条，无需轮询。
3. **媒体元数据提取**：
   - 代理按会话选中的音轨与字幕，从会话或条目的媒体源里取规格（`reporters/emby-reporter/src/playback.ts#pickMedia`），只挑必要字段、不转发整份流列表，并将动态范围标准化为 `hdr10` / `hdr10plus` / `dolby-vision` / `hlg` / `sdr`。
   - 浏览器端纯函数组装规格标签（如 `1080p · H.264 · DD+ 5.1`）；服务端复杂的本地化显示名与 NAS 内网 SMB 路径不外传。

### 图片处理与 R2 缓存
- **剧照 vs 海报**：剧集本身的 Primary 图通常是剧照，竖版海报由代理优先提取剧集的 `SeriesPrimaryImageTag` 并用 sharp 压缩为 `<sha256>.webp` 直传 Cloudflare R2。
- **`missingImages` 补传机制**：条目中仅存 `imageKey`（`itemId:kind:tag:height`），读取时映射为对象键并拼成 `/img/<对象键>` 同源路径，由访客域名的站点层（site Worker R2 绑定 / ESA 回源）取 R2。若引用的图片键在状态核心里还没有对象键映射（上报入口没确认到对象，或映射被淘汰），上报回执会返回 `missingImages`，代理据此异步补传。
- **HEAD 正缓存很短**：上报入口对 R2 对象的 HEAD 校验只记一小会儿（`shared/ingest/r2-assets.ts#CONFIRMED_TTL_MS`），以便桶清空或对象重建后能自动重新请求补传。

---

## 3. 最近在听 — Apple Music 深度集成

### 数据抓取
- **采集 Worker 驱动**：`workers/collector` 的 `apple-recent` 任务按自己的节奏请求 Apple 的两个最近播放接口，不看有没有访客在线（见 `workers/core/src/apple-music-recent.ts`）。core 自己不拉，WebSocket 连上也不触发。
  - `/v1/me/recent/played`（专辑 / 歌单 / 电台）：给「最近在听」卡片，经 `StateCore.commitRecentlyPlayed` 交给状态核心差分、落库、推送 `listening`。
  - `/v1/me/recent/played/tracks`（单曲）：给 Pulse 听歌道的「Played elsewhere」，经 `StateCore.commitRecentTracks` 与上一轮比较，新播的每首（带时长）记一行；不推 Pulse 事件，有新歌时推一次 `listening-now`（`elsewhere`，见下文「设备优先级抢占与暂停宽限期」）。活跃时采集 Worker 在一分钟里多拉几次单曲列表，并按回执里的 `nextBy`（照推断接着放、下一首最晚上榜的时刻）提前补拉，节奏见 `workers/collector/README.md`。
- **容器与单曲解算**：Apple 返回的是容器（专辑/歌单/电台），最前那个容器经 `href` 深入查询曲目，累计出时长，按容器顺序的可播曲目（带时长与封面）随 `commitRecentlyPlayed` 交给状态核心推下一首；自建歌单封面单独查；这两类缓存在采集 Worker 的 `COLLECTOR_KV`（期限见 `workers/collector/src/jobs/apple-recent.ts` 的 `CONTAINER_TTL_MS`、`LIBRARY_ARTWORK_TTL_MS`、`LIBRARY_ARTWORK_MISS_TTL_MS`）。

### 凭据与安全模型
- **无开发者私钥，统一公开 Web JWT**：后端调用 `amp-api.music.apple.com`（目录查询、最近播放与歌词）统一使用从 `music.apple.com` 动态提取并缓存在 `APPLE_CACHE` KV 的公开 Web JWT（`shared/apple-web-token.ts#getWebToken`，遇到 401 自动清缓存重抓），站点与 Worker 不持有 Apple `.p8` 私钥。
- **Mac 只上报 user token**：Mac Telemetry Hub 通过 `/api/ingest/mac` 的 `appleMusicCredentials` 模块只上报 `Music-User-Token`；带 `developerToken` / `expiresAt` 的旧合同会被上报入口拒收。
- **凭据隔离**：收到的 user token 由上报入口写进独立的凭据 KV（`shared/credentials.ts`），与可滞后层的展示数据分命名空间，不提供任何外部 GET 端点。

---

## 4. 歌词与动态封面 — amp-api

### 双凭据调用机制
- **未公开接口**：歌词与动态封面通过 Apple Web 播放器使用的内部端点 `amp-api.music.apple.com` 获取。
- **鉴权要求**：
  - `Authorization`：从 `music.apple.com` 网页 bundle 动态提取的 Web Token（用到时才抓，缓存在 `APPLE_CACHE` KV 和 isolate 内存里，见 `shared/apple-web-token.ts#getWebToken`）。
  - `Media-User-Token`：Mac Telemetry Hub 上报的 lyjw 个人 Music-User-Token。若缺少此 Token，amp-api 返回 404（表现与无歌词相同）。

### 歌词解析与逐字点亮
- **优先级降级**：优先请求字级歌词（`/syllable-lyrics`，带每个字词的时间戳），404 时降级为行级歌词（`/lyrics`）。
- **TTML 解析规范**：
  - 剔除 `<head>` 中的非歌词元数据与和声（`x-bg`）。
  - 将字词间空格吸附至前一个字词，确保拼接后排版连续。
- **rAF 高性能渲染**：
  - 动态歌词进度在 Hero 卡片展示，播放时由 `requestAnimationFrame` 直接计算 CSS 变量 `--sung` 裁剪文字渐变，绕过 React 渲染循环。
  - 换句动作由边界精确定时器驱动，与当前音轨算法一致。

### 接口缓存与公开查询策略
- `GET /api/lyrics?song=<ID>[&sf=<storefront>]`：按曲目 ID 查询，`song` 必填、`sf` 可选，卡片 hero 与网页播放器都走这条（「正在听」那首在写入时已预热进 `APPLE_CACHE`，网页播放器播到别的曲目才现查 Apple；凭据 KV 缺 user token、被拒或查询非默认店面跨区歌词时由采集 Worker 经 `workers/collector/src/player-proxy.ts#fetchWrapperLyrics` 向 `hiro-manager` 兜底取词）；站点域名上由采集 Worker 回答，结果在它的 `AppleLookups` 入口按路径与查询串缓存，期限跟响应的 `public, s-maxage` 走（有词与无词的缓存期不同，见 `shared/lyrics.ts#lyricsTtlMs`）。
- 首屏那首的歌词由站点在拿到「此刻在听」之后按曲目读 `/api/lyrics`；`/api/lyrics`、`/api/motion-artwork` 与 `/api/catalog` 只做按键查询，不回答「此刻」，所以不归 `/api/status/*`。卡片主图的动态封面读 `listening/now` 与最近播放首项里存好的 `motion`，`/api/motion-artwork` 与 `/api/catalog` 供网页播放器使用。

---

## 5. Web 播放器与「一起听」 — amcore-hiro-ts

### 播放链路与零中转架构
- **客户端解密直播**：网页播放器按需懒加载 `src/lib/hiro-player-engine.ts#HiroPlayerEngine`（基于 `amcore-hiro-ts`），访客无需登录 Apple 账号即可完整播放曲目与「一起听」。
- **元数据与只读代理分离**：
  - 专辑、歌单与曲目目录查询走采集 Worker 的 `GET /api/catalog`（`shared/apple-catalog.ts`，请求 `extend=extendedAssetUrls` 一次带回整张专辑/歌单的 `enhancedHls` Master 清单地址，并顺带附带经 `HIRO_MANAGER` 取回的共用开场 `PREFETCH_KEY` 省去前端预热往返），结果走 `APPLE_CACHE` KV 与 `AppleLookups` 缓存；「正在听」补全同请求带回 `enhancedHls` 供「一起听」直读，并将正在播放整专与「最近播放」10 条/最近首曲所属专辑曲目原子写入采集端 `CronSlots` SQLite DO 的 48 小时滚动白名单（`workers/collector/src/player-allowlist-store.ts`、`workers/collector/src/player-allowlist.ts`）。
  - FairPlay 音频密钥协商只开放采集 Worker 的 `GET /api/player/key`（`workers/collector/src/player-proxy.ts#proxyPlayerKey`，不暴露 `/status`、`/m3u8`、`/classic`），仅放行 `adamId=0` 与采集端 SQLite DO 首页 48 小时滚动白名单内曲目（进程内 30 秒快照热命中零回源，未命中按 2 秒冷却强一致回查 DO；其余任意曲库 ID 回 403），生产经同账号 Service Binding `HIRO_MANAGER` 直连 `hiro-manager` 的具名内部入口 `LyjwpageInternal`（无 API Key、不另建 Key 缓存、透传访客 IP 执行单 IP 回源并发限制与全局号池兜底，无单日上限、429 不自动封禁），并由 `site` 网关施加独立按 IP 限流（`wrangler.jsonc` 的 `PLAYER_KEY_BURST_LIMIT` / `PLAYER_KEY_MINUTE_LIMIT`），同时按 `ALLOWED_ORIGINS` 校验来源（`shared/http-origins.ts#isAllowedOrigin`）、限定纯音频与 `format=aes128cbc`。
- **浏览器直连 Apple CDN**：站点 Worker 不中转音频媒体段；播放器直接消费目录返回的 `enhancedHls` 清单，统一请求 AAC 256（回退 HE-AAC，见 `src/lib/hiro-player-quality.ts#STREAM_QUALITY_PRIORITY`），拿到密钥后向 Apple CDN 拉取加密 fMP4 分段，在本地通过 `amcore-hiro-ts` 解密并喂入浏览器原生 `MediaSource` / `ManagedMediaSource` 的 `<audio>` 播放，支持 Sound Check 响度归一化、跨区回退与进度条下方实时音质标注。曲目预取（`src/lib/track-preload.ts`、`src/lib/hiro-player-engine.ts#preload`）保留打开弹窗预取首曲与播放后预取下一首，并在曲目行上补齐桌面端悬停防抖（`TRACK_HOVER_PRELOAD_DELAY_MS`）与移动端按下抢跑预取清单与首片（省流模式 `saveData` 或当前曲目跳过，且不提前请求 `/api/player/key`）。

### 同步与防抖算法
- **四项跟随驱动**：切歌重排队列并按当前偏移起播；主机暂停则跟随暂停；主机续播则对齐播放；主机拖拽进度即刻对齐。
- **防抖窗口**：常规播放中运行周期性慢巡检；若访客播放进度与主机偏差在 `SYNC_RESYNC_THRESHOLD_MS`（`src/lib/web-player-sync.ts`）以内，不执行 `seek`（避免反复触发音频缓冲造成断续体验）。

---

## 6. 充电设备 — Anker Prime 160W 与 A110G

### 数据链路
```text
Anker 硬件 (BLE) ──> Mac Telemetry Hub ──> POST /api/ingest/mac ──> 上报入口 ──> 状态核心 SQLite
```
- 设备序列号（`device.serialNumber`）随上报存进状态核心，只用来判断结构变化（`workers/core/src/stores/charger-store.ts`、`powerbank-store.ts` 的 `structuralKey`）；状态接口和推送都经 `shared/charging-devices.ts` 的投影出去，不带序列号。
- 充电头卡片的端口认不出设备时，在设备名的位置画电压和电流（`shared/charging-device.ts#formatPortElectrical`，缺一就写 Unknown）；认得出就只写设备名。外壳名字和图标用公开状态里的 `cover`，放在卡片角标上。iOS 的充电段同样只在设备未知时画这两项。

### 本地高速 SSE 切换
- 当在内网 Mac 访问 `/local/charging` 时，会在浏览器 `localStorage` 写入标记并跳转首页。
- 此时页面跳过远端 Worker，直接连接本机 `http://127.0.0.1:8787/sse/charger` 和 `/sse/powerbank`，享受约 1 Hz 的秒级高刷功率流。连接断开则平滑降级回远端推送。

### 功率曲线与历史回放
- **服务端环形缓冲**：StateHub 的 SQLite 为充电头保留最近 `CHARGER_HISTORY_LIMIT`（`shared/limits.ts`）个采样点（最小间隔 `MIN_SAMPLE_GAP_MS`，见 `workers/core/src/stores/charger-store.ts`），新进网页可直接绘制完整历史曲线。
- **真实时间映射**：图表横坐标必须按时间戳间距绘制，禁止按采样序号等宽平铺，以真实还原丢包或断流空档。
- **断流检测**：超过 `chargerStaleAfterMs()`（`workers/core/src/anker.ts`：`CHARGER_STALE_MS`、推送间隔的三倍、心跳窗口三者取大）未收到新读数，状态判定为断流，卡片置灰。

### A110G 充电宝差异
- 充电宝电量变化缓慢，因此服务端**不记录历史曲线**，仅保存当前快照。
- 即时推送仅在插拔线缆、充放电切换、温控翻转或整数电量跳格时触发。

---

## 7. AI Coding — 多来源 token 用量与年度热力图

### 来源与事实
coding agent 的 token 用量有六个来源。来源只报自己观测到的原始事实，合计、排名、「今天」、年度格子都在状态核心一处算；事实类型与校验在 `shared/coding-usage.ts`，来源登记与合并规则在 `shared/coding-usage-sources.ts`。

| 来源 | 入口里的位置 | 看得到什么 |
| --- | --- | --- |
| `mac` | `/api/ingest/mac` 的 `modules.codingUsage` / `codingActivity` / `codingTokenBuckets` | 这台 Mac 本地日志里的会话 |
| `omarchy` | `/api/ingest/omarchy` 的同名三键 | 这台 Omarchy 桌面里 T3 Code（Antigravity ACP、经 `statev2.sqlite` 认领的 Pi / Codex / Devin CLI 会话）、独立 `agy`、独立 Codex 与独立 Devin CLI 的会话 |
| `agents` | `/api/ingest/agents` 顶层同名三键 | 账号侧的完整历史（Cursor） |
| `agents-otlp` | `/api/ingest/agents/otlp`（Claude Code 与 Devin CLI 内置遥测），云端环境的凭据 | 云端环境里 Claude Code 与 Devin CLI 的会话；状态核心把累计值做差、Devin 的 delta 窗口去重后整理成同形的三种事实 |
| `mac-otlp` | 同一个入口，Mac 的凭据 | Mac 上 Devin CLI 的会话，做法同上；来源按验过的凭据定，不看 payload 自报的属性 |
| `omarchy-otlp` | 同一个入口，Omarchy 的凭据 | Omarchy 上 Claude Code 的会话，做法同上 |

三种事实：`(来源, agent, 站点日)` 的日行（token 分列、API 等值费用、当天按模型拆分）、`(来源, agent, 模型)` 的 5 分钟 token 桶、`(来源, agent)` 的最近一条用量事件。坏的 coding 模块只丢它自己，回执写 `rejected`（见 [上报入口](../workers/ingress/README.md)）。各来源的采集节奏见各自上报器的 README。

### 合并规则与出口
- 同一 agent 有账号级来源时只算它，其余来源的同 agent 账本标 `superseded`、不相加；只有设备级 / 环境级来源时相加（claude 的本机与云端，前提是云端遥测变量只配在云端）。规则在 `shared/coding-usage-sources.ts#resolveCodingUsageSources`。
- 日子或会话数变了才重算视图与年度（`shared/coding-usage-view.ts#buildCodingUsageView`）：合计、全部历史的前十模型、各 agent 最近一个有行的站点日、各来源状态，以及年度视图每天的合计与全部可见模型的 token；只有状态变了就在存着的视图上换状态，不重扫日行。Mac、agents 采集时刻比存着的旧的账本不收；云端 OTLP 的账本由状态核心按提交顺序做差攒出，不走这道淘汰，也只收 cumulative 时序。存储键与归档见 [coding agent 的 token 用量](../workers/core/README.md#coding-agent-的-token-用量)。
- 三条读出口都在实时层（`workers/core/src/coding-usage.ts`）：
  - `/api/status/coding`：视图原样给，不推送，卡片自己轮询。
  - `/api/status/coding/now`：各 agent 各来源最近一条事件，带 Mac 的存活；变了推 `coding-now`，带整份。
  - `/api/status/coding/year`：按站点今天切出 53 周（`shared/coding-year.ts#encodeCodingYear`），任一来源有日行就出图；不推送、没有首屏失效，年度图自己长间隔轮询、切回标签页时再取；首屏那份放得比轮询间隔还久时挂载补取一次（`src/lib/poll-schedule.ts#fallbackOutlived`）。

### 卡片怎么判
- 展示名、品牌图标、占哪种行（全量面板、紧凑行、只进合计与年度不单独占行）只在站点登记表 `src/lib/coding-agents.ts#CODING_AGENTS`；来源只报 agent id，登记表里没有的 id 用 id 当名字、占一行紧凑行。
- 「今天」：视图给的是各 agent 最近一个有行的站点日，浏览器按自己的站点日判是不是今天，不是今天就写明是哪一天。来源在当天有采集就有行（没用是一行 0），所以最近一天停在昨天表示今天还没报到。
- 活动灯：任一来源的最近事件在 `shared/coding-usage-view.ts#CODING_ACTIVE_WINDOW_MS` 内就亮；Mac 亲口离线时只作废跑在 Mac 上的那些时刻：来源 `mac` 与 `mac-otlp`（`src/lib/coding-agents.ts#codingSourceOnMac`）；账号、云端与 Omarchy 的灯不受 Mac 存活影响。卡片上的来源标识：Mac 笔记本、Omarchy 台式机、其余云端（`src/components/live/vibecoding/marks.tsx#ActiveBadge`），三者各占一槽（`src/lib/coding-agents.ts#codingActivitySlots`）。
- 来源状态：参与合计的来源这一轮采集失败（`error`）时，读数旁标 Partial（有读数）或 Unavailable（没有读数），悬停写出每个来源的状况（含被账号级来源覆盖的 `superseded`）；没有行的地方一律画「—」，不当成 0。
- 限额另走可滞后层（见下一节），按 id 贴到同一行上。

### 数据契约与分桶规范
- **日期分桶**：日行按 `Asia/Shanghai` 站点日划分；时刻一律 epoch 毫秒。
- **`activeDays` 判定**：全部历史、全部 agent 里当天合计大于 0 的站点日**并集**，而非各来源天数相加。
- **`modelCount` 判定**：全部历史、全部 agent 里用量大于 0 的模型名去重计数（名字归一与占位名规则同下一条「模型名」）；`coding/year` 的 `models` 只覆盖年度图窗口里的日子，不能当全量。
- **费用估算**：来源侧按公开 API 定价折算（云端用 Claude Code 自报的费用），站点只相加；`costComplete` 按天判，来源采集失败只体现在来源状态里。仅作为 token 量级参考，不代表实际账单。
- **模型名**：按来源给的字符串原样分组，不做跨来源别名合并，只去掉末尾的上下文档位标记（如 `[1m]`，`shared/coding-models.ts#codingModelName`）；占位名（`shared/coding-models.ts#HIDDEN_CODING_MODELS`）不进排名、不当模型名展示。

### 本地测试与校验脚本
- 执行 `node scripts/verify-core-worker.mjs`：启动内存隔离的 SQLite Worker，验证协议校验、并发合并与持久化，其中 `scripts/verify-coding-usage.mjs` 往三个入口推事实、断言三条出口。
- 浏览器里看此刻没发生的状态：`workers/core/dev-fixtures/` 下的 `coding-*.json` 夹具，注入方法见 [本地开发](../workers/core/README.md#本地开发)。

---

## 8. AI Coding Agent 账号限额

### 容器化上报架构
- **独立容器运行**：`reporters/agents-reporter` 运行在独立 Linux 容器中，每轮通过 `POST /api/ingest/agents` 统一上报限额。同一封可以另带 Cursor 账号的三种 coding 事实（`codingUsage` / `codingActivity` / `codingTokenBuckets`，见上一节），Mac 不在线时 Cursor 的用量与活动灯照样更新。Devin CLI 的用量不经这里，由 Devin 自己推 OTLP（`workers/ingress/README.md`「Devin CLI（Mac）」）。
- **凭据完全隔离**：容器内部独立维护各家 CLI（Claude Code、Codex 等）登录 Session，严禁复制宿主机凭据，防止 refresh token 竞态失效。
- **心跳与超时**：
  - 即使数据无变化，每轮上报依然执行（作为存活心跳）。
  - 限额在可滞后层，过没过时由浏览器按 `AGENT_LIMITS_STALE_MS` 判断，超过就呈现 Unavailable（源：`shared/freshness.ts#AGENT_LIMITS_STALE_MS`）。

---

## 9. 本机活动与前台应用 — Mac Telemetry Hub

### 信封与心跳机制
- 采用规范化的 `version: 4` 信封，顶层字段包含 `heartbeatAt`、`presence`（`online` / `offline`）与 `activeModules`。
- **模块静默机制**：
  - 仅携带内容发生变更的模块。
  - 若所有模块指纹均无变化，发送空 `modules` 的**纯心跳信封**（节奏由上报器定），仅用于维持存活时间戳，不写入历史数据表。
- **优雅离线**：Mac 休眠或关机时主动发送 `presence: "offline"`；崩溃或断网由服务端根据 `HEARTBEAT_WINDOW_MS`（默认值见 `shared/freshness.ts`）自动兜底判定。

### 前台应用图标直传 R2
- **系统原生编码**：Mac 端使用 macOS 原生接口把前台应用图标缩成小图并计算 SHA-256，直传 R2。
- **只收对象键**：上报信封仅包含 `<sha256>.png` 对象键，服务端杜绝接收 Base64 或图片二进制文件，避免增加 Worker 内存开销。

### Omarchy 桌面
- Linux 那台 Omarchy 机器由 [`reporters/omarchy-reporter`](../reporters/omarchy-reporter/README.md) 上报前台窗口与本机 coding 用量（`t3code` / `antigravity` / `codex` / `devin`），是独立来源 `omarchy`，不并进 Mac 的 `desktop`；应用图标同样由上报器直传 R2，信封只带对象键。
- 前台窗口只存最新一份，不推送、不失效缓存；随封附带的 `codingUsage` / `codingActivity` / `codingTokenBuckets` 经状态核心并入 coding 用量、活动与 Pulse 24h Tokens / Coding 道。

---

## 10. HomePod mini 播放实况 — Home Assistant

### 上报触发与配置
Home Assistant 监控 HomePod 实体，在切歌、状态变更、进度跳变或循环模式切换时，触发 `rest_command.push_homepod_now_playing` 上报：

```yaml
# Home Assistant 自动化 payload 规范
payload: >-
  {{
    {
      "entityId": "<E>",
      "state": states("<E>"),
      "title": state_attr("<E>", "media_title"),
      "artist": state_attr("<E>", "media_artist"),
      "album": state_attr("<E>", "media_album_name"),
      "artworkUrl": state_attr("<E>", "entity_picture"),
      "positionMs": ((state_attr("<E>", "media_position") | float(0)) * 1000) | round | int,
      "durationMs": ((state_attr("<E>", "media_duration") | float(0)) * 1000) | round | int,
      "repeatOne": state_attr("<E>", "repeat") == "one",
      "observedAt": (as_timestamp(state_attr("<E>", "media_position_updated_at"), as_timestamp(now())) * 1000) | round | int
    } | to_json
  }}
```
> **注意**：必须在 Jinja 内部构造完整字典后经 `| to_json` 输出，禁止手动拼接 JSON 字符串，以防歌曲名中的特殊字符引发解析异常。

### 设备优先级抢占与暂停宽限期
- `/api/status/listening/now` 动态裁决优先级：
  `MacBook 正在播放` > `MacBook 暂停未过宽限期` > `播放器正在播放` > `播放器暂停未过宽限期` > `HomePod 正在播放` > `HomePod 暂停未过宽限期`（宽限期 `shared/now-listening.ts#MUSIC_PAUSE_GRACE_MS`）。播放器是 Mac 或 Omarchy 上自己报 OTLP 播放事件的 Ringo（[上报入口](../workers/ingress/README.md#播放事件)）。
- 服务端通过 `observedAt` 动态计算 `expiresInMs` 下发给客户端，由浏览器精确调度下一次查询时间，避免在服务端无状态实例上挂载定时器。
- 没有上报器的 Apple Music 播放（iPhone、iPad、网页版等任一客户端）另走 `elsewhere`：读时按 Pulse 存的「最近播放的歌」痕迹推出最后一首（`shared/pulse-listening.ts#playingElsewhere`），按时长还没放完、或放完还不到 `LISTENING_ELSEWHERE_HOLD_MS`（`shared/limits.ts`）就给开播时刻、时长与理想误差；Mac / 播放器 / HomePod 在放同一首（`sameSong`：歌名与艺人，或补全查到的目录 id 与之相同）时为 null。采集 Worker 每记下新播的歌就推一次 `listening-now`，其余推送也带着它。卡片只在 Mac / HomePod 都没在放时用它画「Likely Playing」、估算进度和虚线框里的理想误差（如 `±3s`），不同步歌词；放完再留 `LISTENING_ELSEWHERE_HOLD_MS` 等下一首被推过来，到点还没有就撤下并重取一次。`elsewhere.next` 是按循环或容器顺序推出的下一首（规则见 [最近在听](../workers/core/README.md#最近在听)），卡片把它放在歌词的位置：独占整行时在 Hero 右栏，否则在 Hero 下面一行，带 `Loop` / `In Order` 标明依据；推不出来就不显示。当前这首按时长放完、下一首还没被看见时，Hero 先换成猜的那首（开播取上一首的推断曲终，徽标换成依据），确认上榜的是同一首就原地接上，等待窗口过了还没确认就照常撤下。

---

## 11. 活动圆环 — lyjwpage iOS App

### 数据采集特性
- **原生读取真实目标**：通过原生 Swift 代码从 `HKActivitySummary` 读取用户当天的真实目标卡路里、锻炼时长与站立次数（非预设常量）。
- **设备时区为准**：上报日期取 Apple Watch 当地自然日（`YYYY-MM-DD`）与 `secondsFromGMT`。跨时区旅行过日界线时，按手表本地日推进，服务端不做时区矫正。
- **iOS 后台节流容忍**：iOS 系统对 HealthKit 数据的后台推送存在约每小时一次的系统级节流，因此该模块不建立 WebSocket 推送，前端按 `STATUS_VIEWS.activity.cadenceMs` 排期在下一次预期上报后取，逾期后按 `nextLagDelay` 退避重试。
- **读数与训练在可滞后层**：圆环读数（KV `activity:v1`）与最近训练（KV `workouts:v1`）由上报入口在状态核心那一半成功之后写入，状态核心只留 Pulse 用的五分钟统计桶和训练区间。圆环超过 `ACTIVITY_STALE_MS` 没有新读数时卡片写 Unavailable；训练是历史事实，不设过期。

---

## 12. 落地节点监控与调频

### 节点监控
- `reporters/server-reporter` 部署于云端 Linux 节点（TypeScript / Node，和 agents-reporter 同一套结构），采集 `/proc/stat` 与 `/proc/net/dev`，上报 CPU、内存及网络吞吐，节奏固定（`INTERVAL_MS`，见它的 README「节奏」）；前端在下一次预期上报后几秒去取。
- 上报必带网卡上的公网 IP（`publicIp`，入口校验它是 IPv4），但它不公开：上报入口写可滞后层、状态接口读出时都经 `shared/server.ts#publicServer` 只留公开字段，KV 里存量带的也读不出去。

### 按使用情况调频（agents-reporter）
为节省外部 API 配额，`agents-reporter` 按 agent 是否在用分两档（`server-reporter` 固定每分钟一推、不参与调频，理由见它的 README「节奏」）。判据是公开的 `/api/status/coding/now`，与页面人数无关：

| 触发条件 | 间隔（`reporters/agents-reporter/src/config.ts`） |
| --- | --- |
| 取限额的任一家在任一来源的 `lastActivityAt` 落在 `reporters/agents-reporter/src/cadence.ts#ACTIVE_WINDOW_MS` 内 | `ACTIVE_INTERVAL_MS` |
| 其他 | `IDLE_INTERVAL_MS` |

- **单向降级安全**：活动接口超时或失败当作没在用，节奏只会变慢而不会雪崩加速。
- **分段休眠响应**：闲档的长休眠拆成 `ACTIVE_INTERVAL_MS` 的短周期重查，开始使用后在下一个短周期内提速。

### PlayStation
`reporters/playstation-reporter` 在 n100 上直接探测局域网里的 PS5（UDP 9302），不问在线人数，也不用 Home Assistant 的电源决定节奏。醒着按 `reporters/playstation-reporter/src/cadence.ts#AWAKE_TICK_INTERVAL_MS`，休息或连续探测不到按 `reporters/playstation-reporter/src/cadence.ts#IDLE_TICK_INTERVAL_MS`。醒着和没醒对调时立刻打一轮。PSN 前面的 CDN 回拒绝页或网关错误时按连败次数退避（`reporters/playstation-reporter/src/state.ts#backoffMs`），成功一轮清零。细节见它的 README。

---

## 13. PWA 与边缘缓存规则

### PWA 缓存策略
- 生产环境注册 `/sw.js`，仅持久化缓存离线提示页 `/offline`（`public/offline.html` 去掉后缀的地址，源：`public/sw.js#OFFLINE_URL`）。
- 首页 HTML、RSC 数据、状态 API 及媒体资源均不写入 Service Worker 离线缓存，保证用户时刻获取最新实时流。

### 边缘缓存规则
- `lyjw131.com` 的阿里云 ESA 缓存规则（含必须置首的「PWA 核心文件绕过缓存」，否则客户端安装入口和离线更新会被 CDN 强缓存拦截）在控制台里，逐条事实见 [仓库外事实](./ops-facts.md)。

---

## 14. 跨域活动脉搏（Pulse）

首页 Pulse 是最近 24 小时「在做什么」的事实时间线：只存原始值，档位、颜色、摘要在卡片里现算。
契约与存储见 [跨域活动脉搏（Pulse）](../workers/core/README.md#跨域活动脉搏pulse)。

- 听、看、玩是状态区间：每条道一个开着的区间加一串已关闭区间（`pulse:v2:<道>`），同一状态只续
  最后确认时刻、每分钟最多写一次，状态或标题变了才换段；超过有效期没有观测就是未知，不是空闲。
  曲名、艺人、专辑、片名、集数、游戏名分字段存。
- 「最近播放的歌」没有时刻：一首歌开播就排到最前，所以只知道它在两次刷新之间开播，每首存一行
  （`pulse:v2:listening-traces`）；出口按时长把连续播放的一串对齐，推出每首的起止，用斜线画出来，
  算法见 [core Worker](../workers/core/README.md#存储事实时间线)。
- Coding 的三色带（前台 coding 应用 / agent / 两者同时）读时从原始观测
  （`pulse:coding-observations`、Cursor 账号观测与云端 Claude Code / Devin CLI 的 token 桶）现算，各道都没有模型分。
- Tokens 道画三个来源的 5 分钟 token 桶相加后的速率（含 cache read，口径见 `shared/coding-usage.ts#codingRowTokens`），不带模型名和来源；
  取桶规则见 `workers/core/src/pulse.ts#tokensLaneView`。
- 充电存实测瓦数，身体活动存 HealthKit 五分钟桶的原始计数与已完成训练的区间。
- 这些事实由 API 定时任务按归档水位写入 D1 的事实表（迁移 `0007_history_pulse.sql`；周期见 `workers/core/src/cron-heartbeat.ts#CRON_SCHEDULE`）。

---

## 15. Meta Quest 与 Beat Saber 实时遥测与观战

Quest 3 上的 BeatSaberLive 在 Beat Saber 进程内运行，只能观测这款游戏。它使用独立的 Access 服务令牌直连 [上报入口](../workers/ingress/README.md#quest-实时游戏状态)。应用切到前台或后台时发送 `presence`，在前台每 20 秒续报。进菜单仍算在玩，单曲暂停、恢复和结束由 `state` 单独通知。

[公开观战流](../workers/core/README.md#beat-saber-观战) 与首页的 [Quest 游戏状态](../workers/core/README.md#quest-实时游戏状态) 分开。正在观战的人可以看到歌曲信息、头部和双手的动作、判定和舞台。打歌和暂停期间，现有 Quest 卡片显示歌曲封面、歌名与难度，回到菜单保留游戏时长。自定义曲包通过私有 R2 桶 `lyjw-beatsaber` 与头显镜像同步；开局时房间签发仅当前会话有效的短时路径 `/api/beatsaber/packs/<令牌>`，观众浏览器按曲目哈希本地缓存复用 `.zip` 并解压还原自定义 Chroma 舞台与原曲音频（默认静音，点击 `Music` 后锁相播放；Safari/WebKit 懒加载 WASM Ogg 解码器兜底）。网页仍用头显内存谱面预先绘制方块、墙、炸弹、弧与灯光，按实际判定和后挥补分更新成绩。

实验页 `/beatsaber` 不在首页或游戏卡片上提供入口。打开这条路径才会在光敏提示期间静默预取场景模块和五个模型。音效默认关闭。读完光敏性癫痫提示并选择继续后，浏览器才创建画布和观众连接。初始视角是第三人称，首次切换第一人称前需确认晕动提示。知道地址的访客可以直接打开，页面没有观众身份验证。
