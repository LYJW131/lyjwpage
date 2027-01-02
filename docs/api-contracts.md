# API 命名与跨端契约

> 类型：reference

这些约定由主站、`reporters/` 下的相关上报器、MacTelemetryHub 和 Home Assistant 共用。新增或修改端点、字段前，先定位对应的数据生产者、接收端、消费者和推送事件。

| 对象 | 约定 | 示例 / 边界 |
| --- | --- | --- |
| 上报入口 | `/api/ingest/<来源>`，来源按数据归属命名，不使用上报程序名；仅由 `workers/ingress` 接收，站点不提供上报路由、rewrite 或转发 | HTTP POST 来源清单是 `shared/ingest/prepare.ts#INGEST_SOURCES`（另有 `/api/ingest/agents/otlp` 与播放器播放事件 `/api/ingest/mac/otlp`、`/api/ingest/omarchy/otlp`）；校验在 `shared/ingest/`，实时那一半经 Service Binding 交给 `workers/core` 的 `StateCore.commitIngest`。Meta Quest 走 `wss://ingest.homepage.lyjw.llc/api/ingest/quest` WebSocket 升级（权限 `ingest:quest`），由 ingress 鉴权后经 `CORE.fetch` 直通私有 `StateCore.fetch` 与独立 DO `BeatSaberRoom`；同权限另开私有曲库包接口 `/api/ingest/quest/packs/*`（读写 R2 桶 `lyjw-beatsaber`） |
| 设备遥测 | 一台设备一个入口、一个信封、一个 `modules` 字典 | 充电头归观测它的 `mac`；活动圆环归搬运和观测它的 `iphone`，不按品牌或模块另开入口 |
| 账号限额 | coding agent 的账号套餐和限额统一归 `agents` | 厂商账号事实不归某台 Mac，也不按采集容器命名；上报器读不到的 Claude 重置卡张数也归它，路径 `/api/ingest/agents/cards` |
| 上报鉴权 | 走 `ingest.homepage.lyjw.llc`，每个上报方一把 Cloudflare Access service token（同一上报方管多个来源时共用一把），上报入口按 `workers/ingress/wrangler.toml#ACCESS_CLIENTS` 限定可写来源 | 新上报方要新建 token、加进 Access 策略并登记 client id；改这张表要同步 Access 策略，两边不一致会拦住上报；不再让一把凭据通吃所有来源 |
| 状态查询 | `/api/status/X` 表示列表 / 历史，`/api/status/X/now` 表示此刻 | `listening` + `listening/now`，`watching` + `watching/now`；两者同时存在时成对命名 |
| 订阅 Feed | `/feed`（默认 RSS 2.0，支持 `?format=rss\|atom`）、`/rss.xml`（RSS 2.0）、`/atom.xml`（Atom 1.0）；由 `site` 资源路由聚合公开状态视图，不读私有历史 | 支持 `?type=`（默认 `digest,gaming,trophies,workouts,watching,listening`，另可选 `commits,deployments,incidents` 或 `all`）、`?tag=`（逗号分隔分类匹配）、`?limit=`（默认 20，夹到 `1..50`，非法值回默认）；多类型混排时各维度最新一条按时间序置前且收听条目限前 3 条；未知 `type` / `format` 回 `400`；见 `src/lib/feed/` |
| 推送事件 | 跟随状态 URL，`/` 替换为 `-` | 列表为 `X`，此刻为 `X-now`；事件和端点含义一致 |
| 观战实时流 | `GET /api/beatsaber/live`，公开只读 WebSocket；`GET /api/beatsaber/packs/<32 位令牌>`，当前曲目短时地图包下载 | `site` 经 `CORE_SERVICE` 交给 `core`，只接受允许来源的请求且不接收查询参数；短时令牌由 `BeatSaberRoom` 校验活跃会话后由 `core` 普通 Worker 流式读 R2 `BEATSABER_PACKS`，切歌、结束或退出后立即失效。范围见 [Beat Saber 观战](../workers/core/README.md#beat-saber-观战) |
| 大小写 | URL 段全小写，JSON 字段 camelCase | `/api/status/powerbank` 与视图键 `powerBank` 各守其约定 |
| 跨来源字段 | 同一概念同名、同单位，单位写进字段名 | Mac / HomePod 的 `LocalNowPlaying` 共用 `positionMs`、`durationMs`、`repeatOne`、`observedAt`；`observedAt` 为 epoch 毫秒，秒转毫秒在上报侧完成；PlayStation、Quest、服务器上报的 `observedAt` 超前接收时刻超过 `shared/freshness.ts#INGEST_FUTURE_SKEW_MS` 即拒收。Quest 仅上报 Beat Saber（不读其他应用），运行状态（`shared/quest.ts#QuestNow`）与单曲 3D 直播会话分离 |
| 图片键 | R2 内容地址使用 `objectKey`，来源侧键用明确名称 | `posterKey`、`backdropKey`、`iconHash`，避免含义不明的 `key` |

设计契约：同一类数据可以有多个来源。来源只上报自己观测到的原始事实；合并、去重、排名等派生量在站点侧一处计算。消费者不关心数据来自哪个上报器，新增来源只加生产者和入口校验，不改消费者。例：coding agent 的 token 用量来自 Mac、Omarchy（T3 Code 与独立 Antigravity）、Claude Code / Devin 云端和容器里的 Cursor；gaming 泳道同时有 PlayStation 与 Quest。

改动完成的标准见根 [`AGENTS.md`](../AGENTS.md)「变更完成条件」。
