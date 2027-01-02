# API 中枢（状态核心）

实时状态的唯一权威：StateHub 的 SQLite、公开读取、WebSocket 推送、首屏缓存失效和 pulse 的定时一轮。
上报器不直连这里：外部上报由上报入口 Worker（[`workers/ingress`](../ingress/README.md)）验明身份、校验收敛、按数据层拆开，
实时那一半经 Service Binding 调这里的 `StateCore.commitIngest`；采集 Worker 同样经 `StateCore` 交数据。
站点没有上报路由、rewrite、中继和事件发布逻辑。

## 代码职责

- `src/index.ts`：默认 Worker 入口；`src/cron-round.ts`：定时一轮（每 `CRON_HEARTBEAT_EVERY_MINUTES` 分钟一轮，时刻表 `src/cron-heartbeat.ts#CRON_SCHEDULE`；pulse 归档，每几轮顺带做一次断流检测，见下文「断流告警」）。本 Worker 不挂 Cloudflare cron（`wrangler.toml` 的 `crons = []`，理由写在那里），采集 Worker 每分钟调 `StateCore.cronRound(scheduledTime)`，`src/cron-heartbeat.ts#cronSlot` 把它归进时刻表的一格，`StateHub.claimCronSlot` 让每格只跑第一次调用（排定的那一分钟被 Cloudflare 晚投或漏投时，这一格里后面到达的任一调用补上；晚过一整格才到的投递只能补它到达时所在的格）；`src/origin-worker.ts` 负责 WebSocket 接入、人头数和公开 HTTP。
- `src/state-core.ts`：对内的 RPC 入口 `StateCore`（契约 `shared/state-core.ts`），上报入口和采集 Worker 经 Service Binding 调：
  `ready()`（恒为 `true`，契约只加不改而保留）、`commitIngest(command)`（prepare 好的上报进 StateHub，效果在这里派发）、`broadcastVersion()`、`audience()`、
  `playstationPower()`、`appleDeveloperToken()`（core 不持有 Apple 私钥，恒抛错；契约只加不改而保留）、`commitRecentlyPlayed()`、`commitRecentTracks()`、`commitEnrichmentPatch(patch)`（采集 Worker 回执后重查到的补全，按 `trackKey` 补写）、`revalidate()`、`cronRound(scheduledTime)`（采集 Worker 每分钟驱动的定时一轮，见上一条）。私有 `StateCore.fetch` 仅接收 `GET https://core/quest` 的 WebSocket 升级，交给 `BeatSaberRoom` 的上报端。
- `src/live-census.ts`：推送房间的两个人头数（开着 / 可见）怎么数，纯函数；房间 `LivePushRoom` 在 `src/origin-worker.ts`。
- `src/ingest-handlers.ts`、`src/stores/`：上报的 StateHub 提交阶段，按来源分发；`src/phone-telemetry.ts`、`src/homepod-ingest.ts` 组合设备信封。
  准备阶段（收敛、校验、Emby 的 R2 HEAD）在根目录 `shared/ingest/`，跑在上报入口；这里只 `import type` 命令的类型（eslint 挡住值导入）。
- `src/ingest-effects.ts`、`src/fanout.ts`：StateHub 提交时只收集可序列化效果；持久化确认后由 `StateCore.commitIngest` 在 `waitUntil` 里补充外部数据、广播并通知首屏 stale。
- `src/apple-music-recent.ts`：收下采集 Worker 拉回的最近在听，差分、写入和广播。
- 根目录 `shared/http-origins.ts`：`ALLOWED_ORIGINS` 的解析、通配匹配和 CORS 头，`/ws` 与公开 API 共用。
- 根目录 `shared/`：读写共用的 SQLite 键、类型、状态计算与通用工具；只属于本 Worker 的读取在 `src/`。
- 根目录 `shared/status-views.ts`：公开状态视图登记表（`path` / `layer` / `tag` / `event`）。路径常量、数据层、站点缓存标签、事件→路径全部由它派生；可滞后层（`layer: "lag"`）不能带推送事件，模块加载时断言。
- `src/status-loaders.ts`：按同一组 key 登记 `endpoint(params)`，单端点由 `src/public-api.ts` 通用分发到对应 loader。可滞后层的 loader 引用 `shared/lag-views.ts#LAG_VIEW_LOADERS`，site Worker 在站点域名上直接调同一份，两边信封逐字一致由 `src/lag-parity.test.ts` 核对。`trophies` 无参回摘要（与首屏、推送同形状），带 `?titleids=` 回那几款的完整目录。
- `src/public-api.ts`、`src/public-execution.ts`：普通 Worker 中的公开 API 入口。已知路由先匹配，状态端点按 loader 表通用分发。StateHub 提交可见性屏障不单独发 RPC，由每次 `StateHub.publicRead` 随读取一起过；空的 StateHub 直接以空状态回应。屏障等待已经进入 `commitIngest()` 队列的提交，不等待仍在普通 Worker 做输入准备或 R2 HEAD 的请求；提交返回 202 后，经过 StateHub 的权威读取可见其持久化结果。可滞后层（`layer: "lag"`）的端点只读 `LAG` KV，写入方也不经 `commitIngest()` 队列，不发读取，也就不过屏障、不唤醒 StateHub（本地开着 `DEV_OVERRIDES` 时要先查 DO 里的注入，那次读取照常过屏障）。
- `src/storage-driver.ts`：StateHub 的 SQLite 存储驱动；同一公开请求、同一 microtask 的相邻只读批次合并成一次 DO RPC（命令数上限 `shared/storage-contract.ts` 的 `STORAGE_MAX_COMMANDS`），写批次保持原事务顺序。
- `src/ports.ts`：入口加载时把本 Worker 的实现装进 `shared/` 的端口：存储（`shared/storage.ts#installStorage`）、可滞后层读取（`shared/lag.ts#installLagReader`，读 `LAG` KV）。厂商状态、GitHub、站点、Cloudflare、站点健康这几条端点只读采集 Worker 写的那几条键，站点与 Cloudflare 两条按名字把几条键拼成一份。
- `src/public-status.ts`：具名入口 `PublicStatus`，只接受公开状态登记表中的精确路径，复用浏览器的公开模型；不提供凭据、写入或按参数查询。契约在 `shared/public-status.ts`。
- `src/private-history.ts`：具名入口 `PrivateHistory`，按登记的表和时间范围只读 D1 长期历史（实现在 `src/history-read.ts`），契约在 `shared/private-history.ts`。
- `src/dev-override-reader.ts`：只在本地绑定的具名入口 `DevOverrideReader`，推送房间转发生产事件前经它查假数据注入。
- `src/origin-worker.ts` 的 AI 路由：经 `AI_SERVICE` 转发至 [AI Worker](../ai/README.md)，范围由根目录 `shared/ai-paths.ts#AI_HTTP_PATHS` 限定。

## 端点

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/ws?visible=1\|0` | 浏览器接收事件推送的 WebSocket，页面开着就一直挂着；切可见性时发 `visible` / `hidden`；使用 `ALLOWED_ORIGINS` 校验来源 |
| GET（`Upgrade: websocket`） | `/api/beatsaber/live` | Beat Saber 只读观战流。来源必须匹配 `ALLOWED_ORIGINS`，不接受查询参数。连接和晚加入时的追帧见下文「Beat Saber 观战」 |
| GET | `/api/beatsaber/packs/<32 位令牌>` | 当前活跃 Beat Saber 曲目的短时地图包（`application/zip`，`Cache-Control: private, no-store`）。拒绝查询参数与非法外部 Origin；向 `BeatSaberRoom` 验活后由普通 Worker 流式读 `BEATSABER_PACKS` |
| GET | `/count` | `{ ok, connections, online }`：开着的页面数与此刻可见的页面数 |
| POST | `/api/chat` | 经 `AI_SERVICE` 转发首页对话，见 [AI Worker](../ai/README.md#首页对话) |
| POST | `/mcp` | 经 `AI_SERVICE` 转发公开 MCP，见 [AI Worker](../ai/README.md#mcp) |
| GET | `/api/chat/usage` | 经 `AI_SERVICE` 转发对话配额查询 |
| GET | `/api/cards/week.svg` | 近 7 天卡片（每日 commit 柱 + 每日 token 曲线）的 SVG，给 GitHub 主页 README 用 `<img>` 引用；数据取 `coding/year`、`coding` 的 totals 与 `github-chart`，缓存头见 `src/card-svg.ts#CARD_CACHE_CONTROL`；倍数「N.N× avg」两边都按有活动的天平均（`src/week-card.ts#activeDayAverage`） |
| GET | `/api/cards/voronoi.svg` | 模型 token 占比的 Voronoi 卡片 SVG（每个模型一块领地，面积 = 份额），给 GitHub 主页 README 用 `<img>` 引用；数据取 `coding` 的 totals（含 `activeDays`、`modelCount`）与 `topModels` 前 7 名，布局见下文「README 卡片的 Voronoi 布局」，缓存头与 week.svg 相同 |
| GET | `/` | 一行存活；不碰 Durable Object，根路径被探针不停打 |

上报端点（`/api/ingest/<来源>`、`/api/ingest/agents/otlp`、`/api/ingest/mac/otlp`、`/api/ingest/omarchy/otlp`、`/api/ingest/agents/cards`、`/api/internal/site-deployed`）、鉴权和回执契约都在
[上报入口](../ingress/README.md)，这里没有上报路由。下面几节讲的是各来源收下之后在状态核心里怎么存、怎么推。

`/api/ingest/agents` 的主体仍是各家限额行，按 id 合并后写进可滞后层 KV（`limits:v1`），由 `GET /api/status/limits` 读出，
浏览器按 id 贴到 coding 卡片的 agent 行上（`src/lib/coding-agents.ts` 的 `codingAgentRows`）；限额的来源集合变了才失效首屏标签 `limits`。同一封可以另带三份 coding 数据，见下一节。

`GET /api/status/limits/history` 是限额的历史读数。收下的每封限额按 UTC 整点记进 StateHub（`src/limit-history.ts#stageLimitHours`，同一小时后到的覆盖先到的），端点从这里读：最近 `LIMIT_HISTORY_HOURLY_DAYS` 天每小时一点，更早的每个站点日一点，共 `LIMIT_HISTORY_DAYS` 天，只出 `LIMIT_HISTORY_SERIES` 里要预测的窗口（均在 `shared/limit-history.ts`），不读 D1。
站点用这份历史和 `limits` 的当前读数算周限额什么时候用完（`src/lib/limit-forecast.ts`）。D1 的 `limit_hours` / `limit_snapshots` 由下文「长期归档」的 `limits` 一路写，只作备份。

### coding agent 的 token 用量

三个来源只报自己观测到的原始事实，合并只在状态核心做一处（契约与校验在 `shared/coding-usage.ts`，来源登记与合并规则在
`shared/coding-usage-sources.ts`）：

| 来源（= 上报入口） | 范围 | 带来什么 |
| --- | --- | --- |
| `mac`（`modules.codingUsage` / `codingActivity` / `codingTokenBuckets`） | 设备：这台 Mac 本地日志里的会话 | 各 agent 的日行账本、最近事件、5 分钟桶 |
| `omarchy`（`modules.codingUsage` / `codingActivity` / `codingTokenBuckets`） | 设备：Omarchy 本机 T3 Code 与独立 `agy` 的 `transcript.jsonl` / Pi 会话 | `t3code` 与 `antigravity` 的日行账本、最近事件、5 分钟桶 |
| `agents`（顶层同名三键） | 账号：Cursor 账号侧的完整历史 | `cursor` 的日行账本、最近事件、5 分钟桶 |
| `agents-otlp`（OTLP 遥测） | 环境：云端环境里的 Claude Code 与 Devin CLI | 状态核心按指标名分到 `claude` / `devin`，整理成同形的三种事实 |
| `mac-otlp`（同一个 OTLP 入口） | 设备：Mac 上的 Devin CLI | 同上；上报入口按凭据持有的权限分来源，见 [ingress README](../ingress/README.md#otlp按凭据分来源) |
| `omarchy-otlp`（同一个 OTLP 入口） | 设备：Omarchy 上的 Claude Code | 同上 |

同一 agent 有账号级来源时只算它，别的来源的同 agent 行标 `superseded`、不相加（Mac 就算又报 `cursor` 也不会双算）；
否则全部相加（claude 的本机与云端，假设彼此不重叠：云端遥测变量只配在云端）。

- **日行**：`coding:usage:<来源>` 是字段哈希，字段是 agent id，值是这个 (来源, agent) 的完整账本
  （`shared/coding-usage-view.ts` 的 `StoredCodingUsageAgent`）。一封里出现的 agent 整份替换；`state: "error"`
  只换状态、日子沿用上一份（Cursor 历史里一条坏事件让一整轮失败时也是这样，不清空）。Mac、agents 报来的是整份快照，
  采集时刻比存着的旧（重发、乱序晚到）的那一格不收；error 那一轮的采集时刻停在上次成功，所以同一时刻上 error 比 ok 新。
  云端 OTLP 的账本是状态核心按提交顺序做差攒出来的，不走这道淘汰（见下面云端那节）。日子或会话数变了才在
  同一次提交里重算视图 `coding:usage:view`（`CodingUsagePayload`：合计、全历史前十模型、各 agent 最近一个有行的日子、
  各来源状态）与年度视图 `coding:usage:year`（最近 380 天每天的合计与各模型 token），算法是纯函数
  `buildCodingUsageView`；只有状态变了（采集时刻前进、出错 / 恢复）就在存着的视图上换掉那几格状态
  （`applyCodingUsageStatus`），不重扫日行、年度不写。日子变了的那次提交把账本修订号 `coding:usage:revision` 加一、
  改到的账本记下它（同一个事务）；只换状态不动它 —— Mac 每一轮采集都会带来新的采集时刻，D1 归档按修订号挑要重写的
  账本，不按时刻（时刻只取和存着的较大者，入口顺序与提交顺序相反时会停在水位上）。桶同理，每写一份
  `pulse:token-buckets:revision` 加一。前十模型与每天各模型的 token 都在完整数据上精确累加；`activeDays` 是全部历史、全部 agent 的站点日并集；
  `costComplete` 看所有有 token 的日行，来源采集失败只体现在状态里。首屏标签 `coding` 只在新旧视图的骨架
  （行、总量、常用模型的有无，`shared/home-layout.ts` 的 `codingLayoutKey`）不同时打。
- **活动**：`coding:activity:<来源>` 整份替换（采集时刻比存着的旧就不收）。拼好整份 `/api/status/coding/now`
  推 `coding-now`：和上一次推出去的那份（`coding:now:pushed`）比，多出一个 (agent, 来源)、换了模型、时刻往前走了
  `src/stores/coding-activity.ts#PUSH_STEP_MS` 以上才推，保活不推。灯由浏览器按
  「任一来源最近事件在 `CODING_ACTIVE_WINDOW_MS` 内」现算；Mac 亲口离线时只作废跑在 Mac 上的那几条：`mac` 与 `mac-otlp`（`src/lib/coding-agents.ts#codingSourceOnMac`）。
- **5 分钟桶**：`pulse:token-buckets:<来源>`，TTL 2 天，只给 Pulse 的 Tokens 道、Coding 三色带与归档，不推送。Mac / agents 按报告
  范围替换，只替换报告 `agents` 里声明的 agent（`[from, to)` 内这几家以新报告为准，缺席的桶是 0，范围外和没声明的 agent
  不动，报告范围并进覆盖；同一来源下 Cursor 与 Devin 各报各的范围，靠这条互不冲掉）；跨着报告起点的那一桶只数了
  一截，按 (agent, 模型) 取大的那行，不盖掉旧报告里数全了的桶。采集时刻按 agent 比：报告里声明的 agent 有一家已存的比它新就整份不收（不声明 agent 的报告按来源比）；这一轮没有行的 agent 在保留期 `CODING_BUCKET_KEEP_MS` 内留着自己的采集时刻。合并规则在 `shared/coding-buckets.ts`。
- **Cursor 账号观测**：agents 来源的 cursor 行另记一笔 `pulse:cursor-observations`（Coding 三色带的独立来源）：
  用量历史采集成功就是一次心跳（时刻取采集时刻），只有活动的那封时刻往前走了才记。

读出口在 `src/coding-usage.ts`：`/api/status/coding` 原样给视图，`/api/status/coding/now` 与推送用同一个
`buildCodingNowAgents` 拼、外加 Mac 存活，`/api/status/coding/year` 按站点今天切出 53 周（371 天）并编码成
`days/models/mix`（`shared/coding-year.ts` 的 `encodeCodingYear`）。三条都归实时层，只有 `coding/now` 推送。
展示名、图标、哪几个 agent 画全量面板由站点登记表 `src/lib/coding-agents.ts` 定，来源只报 id。

本地预览用夹具（`dev-fixtures/coding-*.json`）：`/api/status/coding` 有 `coding-multi-source`（三个来源都在）、
`coding-mac-only`、`coding-no-mac`（只有 Cursor 账号与云端）、`coding-claude-cloud-today`（Mac 一整天没报、Claude 今天只有云端）、
`coding-source-error`（来源采集失败），`coding-unavailable` 是还没有任何用量时 `/coding` 与 `/coding/year` 的信封；
`/api/status/coding/now` 有 `coding-now-active`、`coding-now-mac-offline`（Mac 亲口离线：mac 那一路作废、云端与账号照亮）、
`coding-now-idle`；`/api/status/coding/year` 用 `coding-year`。日期写成 `$today` 令牌（见[本地开发](#本地开发)）。

入口对坏的 coding 模块只丢它自己、回执写 `rejected`（见[上报入口](../ingress/README.md)），不连累存活和别的模块。

### OTLP 用量：Claude Code 云端线程与 Devin CLI

Mac 的 ccusage 只扫本机会话记录，看不到云端线程。云端环境打开 Claude Code 内置遥测，
每分钟把指标推到上报入口的 `/api/ingest/agents/otlp`；Mac 上的 Devin CLI 也推到这里。两边的配置、Access 权限和本地调试见
[上报入口 README](../ingress/README.md#otlp-用量claude-code-云端线程与-devin-cli)。

只收 `claude_code.token.usage`、`claude_code.cost.usage`（agent `claude`）与 `devin.token.usage`（agent `devin`），其余指标收下后忽略（返回 200 `{}`，
整封拒掉 exporter 不重试，这一轮的数就丢了）。数据点上的邮箱、账号 ID、组织 ID 在解析时丢掉，
只存 session、model、token 类型、值和时刻。只收 cumulative 时序：delta 时序的点没法去重（提交成功而回执丢了时导出端重发就会重复计数），
Claude 的一律不收、记一行 `[otlp] delta temporality points skipped` 的 warn —— 云端环境要配 `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=cumulative`
（Claude Code 的默认是 delta），见到这行 warn 就是那组变量掉了。每条序列（指标、进程起点、全部属性，主会话和子代理的 `query_source` 不同就是两条）
记上次的累计值（`coding:otlp`，键和会话都只存摘要），只加差值：丢一轮下一轮补齐，重发、乱序不多算；线程恢复成新进程时起点变了，按新计数器计。
进程计数器 30 天没见就清掉。每个正差值同时落成三种事实（`agents-otlp` / `claude`）：按数据点时刻的站点日加进日行
（费用直接用 Claude Code 报的 `cost.usage`，`costComplete` 恒真）；加进数据点时刻所在的 5 分钟桶（差值实际覆盖
上一次导出到这次之间约一分钟，桶边界上最多错一分钟；没有覆盖区间、事件数为 null，只作正证据）；有 token 增量的
最新时刻与模型作为活动。闲着的进程每分钟一封也不重算视图。计数器与它做出来的账本（连同视图、年度）、活动、桶
在同一个事务里落：中途哪一步失败就一条都不落，下一封从同一个前值再做差，差值不丢。入口的收到时刻和提交顺序可以
相反，差值按提交顺序做，账本不按采集时刻淘汰，账本、活动、桶上的时刻都取和存着的较大者、不往回走。

Devin CLI 只会发 delta（不认 temporality 偏好），每次导出只带上次导出以来的增量，没用量的那几次不发。它的序列不含起点
（起点每个窗口都在走），`coding:otlp` 的 `windows` 记每条序列已经计到的时刻：窗口起点早于它的是重发，整点跳过；
晚到的旧窗口也一起跳过（少算，不多算）。Devin 不发费用指标，有 token 的日子 `costComplete` 为假。会话数按 agent 分开记
（`sessionCounts`；Claude 以外的会话摘要带 agent 前缀，同名会话不互相顶掉）。`cloudAgentActivity` 看 `agents-otlp` 里所有 agent 的桶（Mac 上的 Devin 进 `mac-otlp`，不在这里）；`omarchy-otlp` 的桶同法另算一份，Pulse 编码带里记成 Omarchy（`shared/pulse-coding-features.ts#CODING_AGENT_OMARCHY`）。
`mac-otlp`、`omarchy-otlp` 走同一套做法，计数器各存在 `coding:otlp:<来源>`（`shared/coding-store.ts#codingOtlpKey`），各来源的会话数、窗口互不相干。

Devin 的日行以前由 agents-reporter 从 tokens.ci 拉进 `agents` 来源。第一封带 Devin 的 OTLP 进来、`agents-otlp` 里还没有
`devin` 时，把 `agents` 里那本 `devin` 账本的日子整份接过来，在同一个事务里从 `agents` 删掉它（账号级来源会压住
`agents-otlp`，留着新数就看不见）；`prepareCodingUsage` 的 `moveFrom`。之后 `agents` 里再出现 `devin`（旧镜像的上报器还没换下）
也是下一封 Devin 的 OTLP 就删掉，日子不再接一遍；`pulse:token-buckets:agents` 里 Devin 的桶同一批删掉，Tokens 道不会两边相加。D1 里 `source = 'agents'` 的旧行原样留着，
接过来的日子在 `agents-otlp` 下再归档一份；D1 目前没有跨来源相加的读者。

Mac 上 Devin CLI 的 OTLP 以前也记在 `agents-otlp`。第一封 `mac-otlp` 的 Devin 进来、`mac-otlp` 里还没有 `devin` 时，把 `agents-otlp`
里它的日行、会话数、活动和 5 分钟桶整份接过来，在同一个事务里从 `agents-otlp` 删掉；只接这一次，之后 `agents-otlp` 里的 `devin`
是云端环境里跑的（`src/stores/agents-otlp.ts#MOVES`）。delta 水位 `windows` 一起接过来，切换时重发的旧窗口不再记一次；会话摘要不分 agent、搬不走，搬家前见过的会话在 `mac-otlp` 会再记一次。

`/api/ingest/mac` 的 `modules.desktop` 描述此刻的前台应用：`applicationName`（必填）、
`bundleIdentifier`、`windowTitle`、`iconHash` 与 `iconObjectKey`（内容地址，见下文图标那段）、
`observedAt`。这一段校验不过时响应 400，`desktop` 及其后的模块都不落地，排在它前面、已经承诺过
的写保留。窗口标题的四条规则，入库、`/api/status/desktop` 和 `desktop` 推送三处一致：

- 类型只收字符串或 `null`；给数字、对象这类值按上面那条失败，不静默当成没有标题 —— 那是上报侧
  取值路径错了，收敛掉只会让它一直错下去。
- 前后空白剪掉；剪完是空串的按没有标题算。
- 上限 200 个**码点**，超出截断且不报错。按码点不按 UTF-16 码元，否则 CJK 和 emoji 的标题会在
  边界上被劈成半个字符。
- `bundleIdentifier` 是隐藏占位符 `com.liangyangjunwei.MacTelemetryHub.hidden` 时强制 `null`。
  占位符的意思就是「这一刻不许对外说我在干什么」，应用名已经是占位符，标题不跟着清等于开后门。

出口一律带 `windowTitle`：没有标题是 `null`，不是缺字段，消费方只判空。页头（`src/components/live/live-desk-card.tsx`）展示它，应用被隐藏、离线或锁屏时不展示。

`/api/ingest/playstation` 的信封是 `{ version: 1, presence?, playedGames?, trophies? }`，
每一项各自可省、缺席表示这次不谈这一项。上报入口 prepare（`shared/ingest/playstation.ts`）
后经 `StateCore.commitIngest` 交付。`presence`、`playedGames`、`trophies` 各自比已存的 `observedAt`：更旧或同一时刻的重复不落库，也不按这封的 `receivedAt` 改写游戏道。presence 落库前补上 `playing.startedAt`：同一款接着上一份在玩、上一份没超过 `shared/freshness.ts#PLAYSTATION_STALE_MS` 就沿用，否则取这封的 `observedAt`（`src/stores/playstation.ts#withStartedAt`），PSN 不给开局时刻、上报器也不报。首页的 PlayStation Now Playing 卡读 `/api/status/playing/now`，在玩的标题变了（含开始、结束）就失效首屏标签 `playing-now`：媒体应用不出卡、由站点查游玩列表认，直接从媒体应用切到游戏也要重画首屏。`StateCore.playstationPower()` 保留在内部 RPC 契约中，
当前没有调用者；PlayStation 上报和公开状态都不使用它。奖杯信封收下之后，
这里把已获得的奖杯 upsert 进 D1 `trophies`（`src/stores/trophy-history.ts` 的 `archiveTrophies`，失败只记日志）。

奖杯内容变了（解锁、新 DLC、等级；不看 `observedAt` 和游玩时长）时广播一条 `trophies`，
带的是摘要 —— 等级、合计、最近解锁、各款进度，和 `GET /api/status/trophies` 无参回的
同一份。整份目录不推：展开着的瓷砖收到后自己重取 `?titleids=` 那一两款的切片。
解锁到页面的延迟就是上报器发现它的延迟，也就是完整 tick 的节奏。

两个数出自同一个房间、同一条连接（`src/live-census.ts`）。`connections` 静默 `CONNECTION_STALE_MS` 不计数、
`CONNECTION_CLOSE_MS` 才关，因为后台标签页的定时器会被浏览器节流；`online` 只数握手带 `visible=1` 或之后报了 `visible` 的连接，
静默 `VISIBLE_STALE_MS`（三个心跳周期）就不算，因为可见页面不会被节流，一条僵尸按 `connections` 的口径多活，页脚的在线人数
就多算那么久。可见人数变了才广播 `{ type: "online", payload: { online } }`，新连接接上时单独收到一条当前值；有人可见时
挂清扫闹钟（间隔 `src/origin-worker.ts` 的 `SWEEP_INTERVAL_MS`），没人可见就停。心跳 ping 仍由运行时自动回、不唤醒房间，只有接入、
断开、切可见性和闹钟会唤醒。浏览器与 Worker 的心跳间隔共用 `shared/live-heartbeat.ts#LIVE_HEARTBEAT_MS`。

上报走 `https://ingest.homepage.lyjw.llc/api/ingest/<来源>`，由上报入口 Worker 接收：Cloudflare Access 与 service token、
`[vars.ACCESS_CLIENTS]` 权限表、回执状态码都在 [上报入口 README](../ingress/README.md)。它收下的实时那一半经
`StateCore.commitIngest` 进这里：StateHub 按到达顺序串行提交，回 `{ ready, ok, data | error }`（`ready` 恒为 `true`）；
提交确认后，推送与首屏失效由这边的 `waitUntil` 执行。core Worker 上没有 `/api/ingest/*`。

Worker 在 SQLite 写入完成后，仅对首屏布局变化在 `waitUntil` 后台任务中发失效，最终经 `SITE_CACHE` Service Binding 调 site Worker 的 `RenderedSite.invalidate(tags)`（契约 `shared/site-cache.ts`，只收公开状态标签）。失效先清除对应 `page:<tag>` 状态视图，再清除挂 `home` 的首页文档，下一次请求用新快照重新渲染。所以各上报在自己手里的新旧两份上判断布局有没有变：充电头 / 充电宝那一格亮灭、在听的 hero 出现或消失、「正在看」开播停播、续看和游玩列表空与非空、服务器首报 / 流量行 / 断流后回来、Mac 心跳断档超窗后回来（离线标志没变也算，`src/stores/telemetry.ts`）、奖杯首次到达、训练那一块换占位（没收到过 / 一条都读不出 / 有训练）。判据与页面共用 `shared/home-layout.ts`。coding 用量卡片的骨架在状态核心重算视图时比新旧两份，行、总量与常用模型的有无变了才发 `coding`。读数、标题、进度、灯色等内容变化不通知，由视图快照的缓存期限（`src/lib/site-policy.ts` 的 `STATUS_CACHE_CONTROL`）过期后重建；浏览器挂载后直接问 Worker。失效不直接打到 site：`src/live-platform.ts#expireStatusTags` 先把标签排进 StateHub（`requestStatusPurge`），由 StateHub 的 alarm 合并成一轮再调，两轮之间至少隔 `src/purge-throttle.ts` 的 `PURGE_MIN_INTERVAL_MS`，因为 Workers Caching 的 purge 不论套餐都按 Free 档限流、全账号共用一个桶，一轮又要在 StatusSnapshot 与 RenderedSite 各清一次；充电头功率在亮灭门槛两侧来回跳时，逐条直清会把桶清空。调用有超时（`REVALIDATE_TIMEOUT_MS`），失败或超时的那批标签排回下一轮，只记日志，不能让已落库的上报重发。可滞后层视图的标签（采集 Worker 与上报入口写完 `LAG` 后经 `StateCore.revalidate` 发来）由同一个 alarm 在 `src/lag-repurge.ts` 的 `LAG_REPURGE_DELAY_MS` 之后再失效一次：KV 写入要等各机房的读缓存过期才处处可见，立刻失效之后别的机房若在这段时间里重建快照，会把旧值再缓存一整轮。纯心跳和没有标签的广播不触发缓存通知。

ESA 首页不走数据上报通知：`lyjw131.com` 以 `lyjw.me` 为源站，边缘按源站 `Cache-Control` 的 SWR 头（site Worker 响应）自行缓存与后台取新，控制台缓存规则见 [仓库外事实](../../docs/ops-facts.md)。新版本部署上线时，由 GitHub Actions（`.github/workflows/purge-esa.yml`）刷新首页并预热边缘缓存，等两个域名的 `/api/version` 都答出这次部署的 sha 后，再调上报入口的 `POST /api/internal/site-deployed`；上报入口验过之后调这里的 `StateCore.broadcastVersion()`，向所有连着的页面广播不带数据的 `version` 事件，页面重问 `/api/version` 并弹出更新提示（同时请采集 Worker 重拉部署列表，见上报入口 README）；站点自己的版本轮询因此只作兜底。日常上报不触发刷新。

站点缓存仍采用后台重建（stale-while-revalidate），通知成功不代表新 HTML 已生成。ESA 后台回源可能取得仍在重建中的旧 HTML，下一轮刷新时收敛；这条链路不承诺两层缓存同步完成更新。首屏新鲜度不依赖这两层：浏览器挂载后直接向 Worker 取最新状态。

「正在听」有三格：Mac 的 Music.app（Mac 信封的 `appleMusic` 模块，随 Mac 存活）、HomePod（`shared/homepod-store.ts`）和自己报事件的播放器（Mac 或 Omarchy 上的 Ringo，`shared/player-store.ts`，两台机器谁后报算谁，`music.source` 是 `mac` / `omarchy`）。后两格各存最新一份快照、按快照的可见期限判还在不在放，互不覆盖。`listening/now` 按 Music.app → 播放器 → HomePod 选一格（在放或刚暂停都算），另一格也在放就作为 `alternate`（`shared/now-listening.ts#pickNowListening`）。播放器的提交在 `src/player-ingest.ts`，命令由上报入口从 OTLP 日志收敛（`shared/ingest/player.ts`），见 [Ingress](../ingress/README.md#播放事件)。

「正在听」的补全由采集 Worker 做，core 不请求 Apple：上报入口在提交前请采集 Worker 查好（`Collector.enrichTrack`），命令带着 `enrichment`（含 `null`）交给 `StateCore.commitIngest`，这里原样提交；Mac 存成遥测字段 `musicEnrichment`，HomePod 与播放器存成各自快照的 `enrichment`。回执后的歌词预热与没查出结果的重查也归采集 Worker（见它的 [README](../collector/README.md#apple-music)），重查多查到东西就经 `StateCore.commitEnrichmentPatch` 交来，由 `StateHub.commitEnrichmentPatch` 补写（`src/enrichment-patch.ts`）：与上报同一条串行队列，当前曲目的 `trackKey` 对不上（已换歌）就丢弃；否则按块合并（`mergeEnrichment`）：目录块、动态封面、队列歌曲 ID 各自只在比已存的好时才换，队列部分还要补丁所查的队列（`upcomingKeyOf`）与已存的 `upcomingTracks` 一致，同一首歌期间队列变了就不动队列；没有一块变好就丢弃。写回只改补全字段、不动接收时间，并推一次 `listening-now`。同一曲目的新上报目录没查到时沿用已存的目录与动态封面（`keepEnrichment`），队列歌曲 ID 跟本次上报的队列走。补全结果带 `trackKey`，读取时对不上当前曲目就按未补全处理。`listening/now` 读取与 `listening-now` 推送都只用存好的补全（`candidateFrom`）。最近播放首项的动态封面由采集 Worker 查好放进该项的 `motion`；没查出结果（`undefined`）时沿用同一项已存的那份（`src/stores/apple-music-store.ts`）。

公开 API 为 `/api/status/*`，没有聚合端点（`/api/cards/*` 是给站外 `<img>` 引用的 SVG 卡片，不是状态视图，不进 `STATUS_VIEWS`）；`/api/lyrics`、`/api/motion-artwork`、`/api/catalog` 与 `/api/player/key` 由采集 Worker 回答。site Worker 渲染首页时按卡读各条端点（`src/lib/first-screen.ts`），浏览器挂载后实时卡各自回源一次、之后各端点按各自周期轮询。服务端凭据不进入任何公开响应，没有通用 HTTP 数据库端点。跨域活动脉搏（pulse）的出口是 `GET /api/status/pulse`，见下面一节。

## 跨域活动脉搏（Pulse）

`GET /api/status/pulse` 是最近 24 小时「在做什么」的事实时间线，七条道：`coding` / `tokens` / `listening` /
`watching` / `gaming` / `charging` / `activity`，归实时层（状态核心 DO 直读，不进 KV），首页那张
Pulse 卡片首屏按卡读它（`src/lib/first-screen.ts`）、挂载后自己轮询。**只给原始事实**（状态、标题、瓦数、步数），档位、颜色、摘要文案都在卡片里现算，
以后换展示方式不用迁移数据。信封形状：

```jsonc
{ "ok": true, "data": {
  "generatedAt": 1770000000000,
  "window": { "from": 1769913600000, "to": 1770000000000 },
  "lanes": {
    // value：0 两者都没有，1 只有前台 coding 应用，2 只有 agent 在跑，3 两者同时
    "coding": { "kind": "coding",
      "segments": { "startSec": [0, 3600], "endSec": [3600, 7200], "value": [1, 3] },
      "summary": { "humanSeconds": 3600, "agentSeconds": 0, "bothSeconds": 3600 } },
    // 各来源、各 agent、各模型相加后的五分钟桶：total = input + output + cache 读 + cache 写（`shared/coding-usage.ts#codingRowTokens`），output、cacheRead 是其中的分项
    "tokens": { "kind": "tokens",
      "buckets": { "startSec": [3600, 3900], "endSec": [3900, 4200], "total": [2520000, 1364000], "output": [9000, 5100], "cacheRead": [2400000, 1300000] },
      // peak / current 是 total 的每分钟速率；current 为 0 是看得见、没在用，null 是未知
      "summary": { "peakPerMinute": 504000, "currentPerMinute": null, "totalTokens": 3884000 } },
    // listening / watching：0 空闲，1 暂停，2 在放；gaming：0 离线，1 在线，2 在游戏里
    "listening": { "kind": "state",
      "segments": { "startSec": [1800], "endSec": [2040], "state": [2], "title": ["群青"], "subtitle": ["YOASOBI"] },
      // 只有 listening 有：别处播放，按「最近播放的歌」列表与时长推出的每首起止；marginSec 是开播时刻的理想误差半宽
      "uncertain": { "startSec": [12000, 12261], "endSec": [12261, 12474], "title": ["夜に駆ける", "アイドル"], "subtitle": ["YOASOBI", "YOASOBI"], "marginSec": [14, 14] },
      // activeSeconds 是在放段与别处播放的并集；titles 按歌名去重，含列表里出现过的歌
      "summary": { "activeSeconds": 714, "titles": 3 } },
    "watching": { "kind": "state", "segments": { /* 同上，title 片名、subtitle 集数 */ }, "summary": { } },
    "gaming": { "kind": "state", "segments": { /* 同上，title 游戏名 */ }, "summary": { } },
    // 每段一个实测读数；段之间的空当是断流
    "charging": { "kind": "power", "segments": { "startSec": [7200], "endSec": [7800], "watts": [65] },
      "currentPowerW": null, "summary": { "peakW": 65, "energyWh": 10.8 } },
    // HealthKit 五分钟桶的步数（没有步数的桶不出现），加上已完成训练
    "activity": { "kind": "steps", "buckets": { "startSec": [0], "endSec": [300], "steps": [480] },
      "workouts": { "startSec": [0], "endSec": [1500], "activityType": ["Cycling"] }, "summary": { "steps": 480 } }
  }
} }
```

各道都**按列**给出：各列等长，第 i 行是各列的第 i 个。时刻一律是**相对 `window.from` 的整秒**，
还原为 `window.from + startSec * 1000`；`window` 与 `generatedAt` 仍是 epoch 毫秒。行 ⇄ 列的转换在
`shared/pulse-columns.ts`，出口和卡片共用；卡片认不出的形状（站点与 Worker 部署有先后）当没数据。
**没有段的时间就是未知**（没有观测），和观测到的空闲、离线、0 瓦、0 步分开：卡片上空闲是一条贴底的
细灰线，未知只剩虚线轨道。

**只有媒体与游戏标题公开**；应用名、模型名、充电设备名不出这个端点，Coding 只给三色带。
token 只以各来源、各 agent、各模型相加后的五分钟桶出现（Tokens 道），不带模型名和来源：
Mac / agents 的桶只认起点在报告范围里的（跨着范围起点的那一桶只数了一截），被 24 小时窗口截断的首桶不画，
末桶截到这一桶里有数的来源里最晚的覆盖终点（云端 OTLP 用最后一封的收到时刻），不足 60 秒不画，只出有用量的桶。

### 存储：事实时间线

纯函数在 `shared/pulse-timeline.ts`，写入在 `workers/core/src/stores/pulse.ts`，键在 `src/pulse-keys.ts`。
全部在 StateHub SQLite，TTL 是 `shared/limits.ts` 的 `PULSE_TTL_MS`（一直有效的开区间例外，见下）。

- **状态区间**（listening / watching / gaming）：每条道一个开着的区间 `pulse:v2:<道>:open`
  （`{from, seenAt, holdUntil, endsBy, state, …原始字段}`）加一串已关闭区间 `pulse:v2:<道>`（`{from, to, state, …}`，
  条数上限见 `shared/pulse-timeline.ts` 的 `STATE_LANE_CAPS`）。同一状态、同一标题只续 `seenAt`、`holdUntil`、`endsBy`，每条道每分钟最多写一次
  （有效期或结束时刻挪动超过一分钟也写）；状态或标题变了在那一刻关上旧段、开新段。
  `holdUntil` 是每次观测带宽限的有效期，只决定这段还开不开着、在线时画到此刻：Mac 的播放、Emby 播放与暂停
  用 `PULSE_STATE_HOLD_MS`；HomePod 只在状态变化时由 HA 推一次，播放器（Mac 或 Omarchy 上的 Ringo）只在开始、暂停或结束、跳转时报一次，两者都按那份快照的可见期限（`shared/homepod-store.ts`
  的 `homePodVisibleUntil`：剩余时长加宽限，单曲循环另算，与首页判 HomePod 是否还在放同一个口径）；主机没醒时
  只按闲档查一次，用 `GAMING_HOLD_MS`；Emby 明确停播之后一直是空闲、`holdUntil` 为 null，开着的那一段不设过期，
  七天没开播仍是观测到的空闲。
  过了 `holdUntil` 来源就算断了，旧段只认到确实知道的那一刻 `max(seenAt, endsBy)`，宽限不算进事实，中间是未知：
  定期确认的来源（Mac、Emby、PSN）`endsBy` 为 null，认到最后一次确认；HomePod 的 `endsBy` 是这首按剩余时长
  该放完的那一刻（单曲循环、没有时长时为 null），一首长歌只有开头那一次推送也能整段留下到曲终。
  过期还没被下一次观测关上的段在图上也只画到那一刻，关上之后画法不变。原始字段分开存：listening 是
  `source`（mac / homepod / omarchy；Mac 上的播放器也记 mac）、`title`、`artist`、`album`、`trackId`；watching 是 `itemId`、`title`、`subtitle`；
  gaming 是 `titleId`、`title`。标题只防病态长度（`PULSE_TITLE_MAX`）。
  - listening 每封 Mac 信封（纯心跳也算）、每次 HomePod 事件和每批播放器事件都记一次，不查 Apple 目录：
    Mac 在放 → 播放器在放 → HomePod 在放 → Mac 暂停 → 播放器暂停 → HomePod 暂停 → 空闲。不套首页 Hero 的 10 秒暂停宽限，
    音乐 App 停在暂停就是暂停。Mac 离线（或关了 `appleMusic` 模块）而 HomePod 也没有有效快照时是未知。
  - watching 只在 Emby 推来播放状态时记；详情按 itemId 对上才用，位置更新没带详情时沿用存着的那份。
  - gaming 每次 PSN presence 都记（它本身就是心跳）。
- **别处播放** `pulse:v2:listening-traces`：Apple「最近播放的歌」去重、最新在前，一首歌开播就排到最前
  （滞后 `shared/pulse-listening.ts#LISTENING_TRACE_LAG_MS`），但不给时刻。两轮刷新之间新播的歌是新列表的前缀
  （`playedBetween`，只比条目 id 与顺序）：每首记一行 `{since, t, title, artist, album, itemId, durationMs}`，意思是这首在
  上一轮被接受的刷新 `since` 与这一轮 `t` 之间开播，同一轮多首按播放先后排；上限 `LISTENING_TRACE_CAP`。反过来能解释旧列表的
  回应是边缘副本给的更旧列表，不记、也不当新基线；两边都解释不了的只换基线不记。
  出口画图时（`inferredPlays`）连续播放的一串里每首开播 = 第一首开播 + 前面各首时长，各行窗口都约束同一个起点，放宽
  `LISTENING_RUN_SLACK_MS` 后求交取中点，交集为空就是切歌或停过、另起一串；一首放到时长用完或下一首开播为止。不放宽时交集的半宽
  是理想误差（连续播放、滞后恰为 `LISTENING_TRACE_LAG_MS` 时），进 `marginSec`。没有时长的行在
  `LISTENING_TRACE_BRIDGE_MS` 内接到下一首开播，否则只画到自己的窗口末尾。Mac / HomePod 在放（暂停不算）同一首（`sameSong`：歌名与艺人）、前后差不过
  `LISTENING_TRACE_MATCH_SLACK_MS` 的推断已被实测解释，不再重复画。
  改这些常量或算法前后各跑一次 `node --experimental-strip-types --import ./src/lib/testing/register-alias.mjs scripts/listening-replay.mts`：
  回放一段录下来的 iPhone 连续播放（`shared/testing/recent-tracks-session.json`），按不同拉取间隔打印标对歌名的比例与开播误差，
  口径与当时的数字见 [别处播放推断精度实测](../../docs/listening-inference-accuracy.md)；`shared/pulse-listening-replay.test.mts` 守住每分钟一轮与活跃档（`workers/collector` 的 `ACTIVE_POLL_MS`）一轮的下限。
- **Coding 三色带**不另存：读时从 `pulse:coding-observations`、`pulse:cursor-observations` 与云端的
  `pulse:token-buckets:agents-otlp` 现算，切片规则见 `shared/pulse-coding-features.ts#codingBand`（每条 Mac 观测撑到下一条或 3 分钟，`available: false` 不算观测）。
  human 是前台为 coding 应用（`desktop.coding`），agent 是有 agent `active`、Cursor 账号最近 5 分钟有活动，
  或云端 Claude Code / Devin CLI 在这个 5 分钟桶里有用量（`shared/pulse-coding-features.ts#cloudAgentActivity`；云端只有正证据，没有桶的时段是未知，不画 0）。
  Cursor 那一路的覆盖也算「看得见」：Mac 离线而 Cursor 覆盖着且没有活动时画 0（观测到没有 agent 活动），
  这时前台其实是未知。不读档位时代的 `pulse:coding`（它让 agent 压过前台，画不出「两者同时」）。
- **充电瓦数** `pulse:v2:charging` `{t, watts, device?}`，上限 `CHARGING_SAMPLE_CAP`。闸门见 `planChargingSample`：
  跨待机门槛、换设备立刻写；通电时变化够明显才写；其余最多隔 `PULSE_REPEAT_AFTER_MS` 再确认一次。一笔撑到下一笔或
  `CHARGING_HOLD_MS`；最后一笔过期后 `currentPowerW` 为 null。
- **活动** `pulse:v2:activity` 原样留 HealthKit 五分钟桶 `{from, to, steps, moveKcal, exerciseMinutes}`（缺项为 null），
  iPhone 每次查询是一段权威范围：范围内旧桶按新结果修订或删除，`pulse:v2:activity:range` 记范围，
  `pulse:v2:activity:revision` 在内容真变了时 +1（归档用它挡较旧的替换）。写入只从第一处不同的桶往后重写，
  通常每封只动最后一两行。训练区间 `pulse:v2:workouts` `{items:[{startedAt, endedAt, activityType}]}` 由 iPhone 训练
  写入口自己留一份（训练卡片那份列表在可滞后层 `workouts:v1`），内容没变不写。

本地预览用夹具：`pnpm dev:override /api/status/pulse pulse-busy-day.json`（另有 `pulse-empty`、`pulse-zero-lanes`、
`pulse-activity-boundary`，以及 `pulse-tokens-idle`：Tokens 道白天有用量、此刻为 0）。卡片右下角开发开关「Traces」切换别处播放的斜线 / 淡色画法，默认斜线。

### Coding 观测

不上传提示词、回复正文、项目路径或 session ID。token 是工作活动的证据，不是生产力。
Mac 同状态每分钟最多保存一次内部观测，变化立即记录；缺报三分钟后中断。
Cursor 使用独立的 `pulse:cursor-observations`：agents 来源的 cursor 活动往前走了、或成功的 cursor 用量采集都会记录，账本内容没变化也更新观测。重复、乱序的采集时刻不延长有效期，error / warning 不当成零活动。检查覆盖最多保持 `shared/pulse-cursor.ts` 的 `CURSOR_OBSERVATION_HOLD_MS`（略长于账号上报器闲时最长的上报周期）；最近事件只按 5 分钟活动窗口计入，之后仅表示 Cursor 来源可用。Mac 离线不会抹掉这份覆盖，Cursor 过期也不会抹掉 Mac 的覆盖；两者并集去重。

### 长期归档（D1）

写入方是状态核心：cron 每轮调一次 StateHub 的 `pulseTick`，拿到归档快照；StateHub 按各路水位（metadata `pulse-archive:v2:<路>`）给出一份有界快照，
普通 Worker 按自然键拼成 upsert（活动桶另有受版本保护的范围删除）写 D1，全部成功后才确认水位；一路读坏、写坏不挡别的路。
奖杯目录是另一张表 `trophies`，在收下奖杯信封后写（`src/stores/trophy-history.ts#archiveTrophies`），不走这张水位。
代码在 `src/pulse-archive.ts`（StateHub 一侧读快照、确认水位在 `src/pulse-archive-state.ts`，拼 D1 语句在 `src/pulse-archive-statements.ts`），表在迁移 `0007_history_pulse.sql` 与 `0008_coding_usage.sql`：

| 表 | 内容 | 自然键 |
| --- | --- | --- |
| `listening_plays` | 每段实测在放（`certain = 1`，来源 mac / homepod / omarchy，曲名 / 艺人 / 专辑 / 曲目 id）与别处播放的原始窗口（`certain = 0`，`source = 'recent'`，`started_at` / `ended_at` 是开播所在的 `(since, t]`，同一轮多首按播放先后给 `started_at` 加 0、1、2… 毫秒；曲名 / 艺人 / 专辑照列、曲目 id 在 `item_id`；`title` 为空的是专辑粒度的痕迹，专辑 / 歌单名在 `album`） | `(source, started_at)` |
| `watching_sessions` | 同一条目首尾相接的播放 + 暂停，`playing_seconds` 只算在播 | `(item_id, started_at)` |
| `game_sessions` | 在游戏里的时段 | `(title_id, started_at)` |
| `charging_samples` / `charging_sessions` | 过了闸门的瓦数；一次充电的起止、峰值、能量、设备 | `t` / `started_at` |
| `activity_buckets` | HealthKit 五分钟桶原值；范围替换由 `pulse_archive_state` 里 `activity_buckets` 那行的版本挡住旧快照 | `started_at` |
| `coding_observations` | Coding 原始观测（agents 为 JSON） | `t` |
| `coding_usage_days` / `coding_usage_models` | 来源 × agent × 站点日的日行（token 分类、reasoning、合计、API 等值费用、费用是否估全）与每天按来源的模型拆分 | `(date, source, agent)` / `(date, source, agent, model)` |
| `coding_usage_buckets` | 各来源的五分钟 token 桶，agent × 模型（云端 OTLP 的事件数为 NULL） | `(bucket_at, source, agent, model)` |
| `coding_active_days` | agent 在跑的秒数（来自 Coding 观测），`model = '*'` 是当天合计 | `(date, agent, model)` |
| `limit_snapshots` / `limit_hours` | 限额每站点日、每 UTC 整点的最后一次读数，水位是收到时刻；上线时从 D1 回填进 StateHub 的行不再写回（迁移 `0005` / `0010`） | `(date, agent, limit_key)` / `(agent, limit_key, hour_at)` |

日行按「修订号过了水位的 (来源, agent) 账本」整份 upsert（每行存着写下它的修订号，只在新来的修订号更大时才改：两轮归档重叠、旧快照晚写时不回退；`coding:usage:revision` 没过水位就不读账本；
桶那一路同样按 `pulse:token-buckets:revision`，这两路的水位是修订号、不是时刻），
存事实不存合并：被账号级来源覆盖的 Mac cursor 行照样归档，合并规则只在视图里。模型拆分只增不删，来源事后从某天
拿掉的模型旧行还在。桶不汇成日：Mac / agents 只写起点被报告范围盖住的桶，还在累积的末桶照写、下一次用更完整的数覆盖；
报告范围本身不归档，所以归档里「没有行」分不清是零事件还是没报。`coding_active_days` 按 max 只增不减，
3 分钟保持，Cursor 只有账号级。`model = ''` 是没有模型名的 token 事件。

旧表 `coding_token_buckets`、`agent_usage_days`、`pulse_samples` 已冻结、不再写；`0008` 把 Mac 的桶和活跃秒数复制进了新表，日事实不回填
（新契约第一封就带完整历史）。新增迁移要先应用、再部署带 `HISTORY` 绑定的版本（命令见「配置与部署」），迁移文件在 `migrations/`。

## 最近在听

拉取在采集 Worker（`workers/collector` 的 `apple-recent`，节奏见该任务，不看有没有人在看），
拉回来的专辑粒度列表经 `StateCore.commitRecentlyPlayed` 交给这里差分、落库、推 `listening`；同一轮拉的单曲列表
（带每首时长、目录 id 与封面）经 `StateCore.commitRecentTracks` 与上一轮比较，新播的歌记成 Pulse 听歌道上的别处播放（`pulse:v2:listening-traces`），
有新歌就推一次 `listening-now`：`listening/now` 读取与推送都从同一批痕迹推出 `elsewhere`（此刻大概在别处放的那首，按时长放完后再留
`LISTENING_ELSEWHERE_HOLD_MS` 等下一首）。`commitRecentTracks` 的回执带 `nextBy`：照推断接着放，下一首最晚这一刻排进列表最前，
采集 Worker 据此提前补拉一次（`shared/pulse-listening.ts#nextTraceBy`）。core 自己不拉，WebSocket 连上也不触发。

`commitRecentlyPlayed` 的第二个参数是专辑粒度列表最前那个歌单 / 专辑里可播的歌（按容器里的顺序，带时长与封面；电台为 null，缺省不动存着的那份），
变了才写 `apple-music:playing-container:v1` 并推一次 `listening-now`。`elsewhere.next` 是照规则推出的下一首（`shared/pulse-listening.ts#predictedNext`），
只看最后一段连续播放（相邻两首停得不超过 `LISTENING_SESSION_GAP_MS`）：

- `loop`：最近几首按同样顺序完整重复过一轮（一轮 2 到 `NEXT_LOOP_MAX` 首），下一首照上一轮。手动凑几首循环就是这种。
- `order`：连着 `NEXT_IN_ORDER_MIN_RUN` 首（含正在放的）对上容器里相邻的歌，下一首是容器里的后一首；放到最后一首不猜，不知道是否整单循环。

两条都成立时用 `loop`。随机播放、刚开始放、换了容器而列表还没跟上时为 null，卡片就不显示 Up Next。
单曲循环看不出来：列表去重，同一首重放不会再排一次。Apple 不给别的设备上的队列、随机或循环开关，手动插进 Up Next 的歌只能等它放过一轮。
`scripts/listening-replay.mts` 末尾按录下来的那段歌单顺序播放回放下一首的猜中、猜错与不猜次数，`shared/listening-next.test.mts` 守住猜错为零。
Mac 上报的 Apple Music 凭据在凭据 KV（`shared/credentials.ts`），不向外提供凭据端点；状态读取不触发拉取或广播。

## AI 路由与公开状态 RPC

首页对话、配额查询、GitHub issue 提交与 MCP 的路径登记在 `shared/ai-paths.ts#AI_HTTP_PATHS`。`src/origin-worker.ts` 经 `AI_SERVICE.fetch(request)` 把请求和响应流交给 [AI Worker](../ai/README.md)，不在 core 执行聊天模型调用、对话配额或 MCP 协议；缺少绑定时回 503。预检与来源校验也由 AI Worker 处理，`CF-Connecting-IP` 随原请求保留。站点域名上的同一组路径由 site Worker 经自己的 `AI_SERVICE` 直接交给 AI Worker，不经过这里。

AI Worker 通过具名入口 `PublicStatus` 读取本站公开状态，契约是 `shared/public-status.ts#PublicStatusRpc` 的 `readStatus(path: string): Promise<Response>`。`src/public-status.ts#readPublicStatus` 只接受 `shared/status-views.ts#STATUS_VIEWS` 中的精确路径，复用 `executePublicRequest` 返回浏览器使用的公开模型；查询参数、任意 URL、凭据和写入不在这个接口中。不能为工具方便而把 `StateCore` 或通用存储接口交给 AI Worker。

不公开的长期历史走另一个具名入口 `PrivateHistory`，契约是 `shared/private-history.ts#PrivateHistoryRpc` 的 `readHistory(query)`：`query` 只能点名 `PRIVATE_HISTORY_TABLES` 里登记的一张 D1 表，加一段时间范围和不超过 `PRIVATE_HISTORY_MAX_ROWS` 的条数，按登记的时间列从新到旧返回整行（`src/history-read.ts#readPrivateHistory`）。它读 `HISTORY` 绑定本身，不经 `historyArchive` 的本地与预览停用；没有绑定时回 `ok: false`。这个入口不出现在站点网关，也不绑给 AI Worker（首页对话与 `/mcp` 都读不到），供 lyjw 的 MCP 中枢 lyjwhub 里的 lyjwpage 插件 Worker 经 Service Binding 调用。

## 断流告警

cron 心跳与 `HEAD /api/version` 在线探测都不经过数据链路，上报器断了它们照样绿。断流检测补这一块，代码在 `src/freshness-watch.ts`。

**节奏**：cron 每 `FRESHNESS_CHECK_EVERY_ROUNDS` 轮查一次（按 `scheduledTime` 取轮次，不存计数）。最短阈值是 `QUEST_STALE_MS`，值得告警的断流按小时计，检测晚几轮换来成倍少的读量。
只在归档开着时跑（与它同一道隔离闸：preview、`DEV_OVERRIDES`、`UPSTREAM_API_URL` 都不跑），本地空库不会报断流。

**来源**：只覆盖按固定节奏上报、断了就是坏了的来源；按事件才上报的（iPhone 活动与训练、HomePod、时区）不算。阈值一律复用站点卡片判过期的那个常量，告警与卡片同一口径。

| 来源（`freshness.source`） | 读哪里 | 时刻字段 | 阈值 |
| --- | --- | --- | --- |
| `quest` | StateHub `questMirror` | `observedAt` 与 `receivedAt` 中较早的一个 | 仅在 `playing` 非空且超过 `shared/quest.ts#QUEST_STALE_MS` 时告警。已退出游戏的头显无需持续上报 |
| `playstation` | StateHub `presenceMirror` | `observedAt` | `shared/freshness.ts#PLAYSTATION_STALE_MS` |
| `emby` | StateHub `resumeMirror`（续播列表，上报器至少每 `FULL_PUSH_INTERVAL_MS` 整推一次） | `at` | `shared/emby-store.ts#RESUME_STALE_MS` |
| `server` | LAG `server:v1` | `updatedAt` | `SERVER_STALE_MS` |
| `agents-reporter` | LAG `reporter:agents-reporter:v1`（每封都写，与站点状态卡那一格同源） | `updatedAt` | `AGENT_LIMITS_STALE_MS` |
| 采集 Worker 写的各条键 | LAG，见 `src/freshness-watch.ts#LAG_FEEDS` | `updatedAt` | 上文「外部数据卡片」那张表的卡片阈值 |

同一上报器只看一条：`reporter:server-reporter:v1` 与 `server:v1`、`limits:v1` 与 agents 账本都来自同一个上报器，两条都看会一次断流报两遍。
StateHub 的三条用一次 `publicRead` 批量读，键取各 mirror 的 `key`（`shared/storage.ts#mirrorKey`），不另抄键名。读不到的来源（没写过、读失败）这一轮不下结论、沿用上次状态，读故障不会被报成断流或恢复。

**只在翻转时报**：翻转状态是 LAG KV 里的一条 `freshness-watch:v1`（`{ updatedAt, data: { <来源>: "fresh" | "stale" } }`），只在有来源翻转时整份写一次；没有记录的来源按新鲜算，所以首次部署时已经断着的来源会报一次。先写状态再发事件，写失败这一轮不发、下一轮重判。

**事件格式**：每次翻转一条日志（`src/cron-round.ts#reportFreshness`），进 Workers Observability 的服务 `core`：

| 字段 | 断流 | 恢复 |
| --- | --- | --- |
| 消息 | `Feed stale: <来源>` | `Feed recovered: <来源>` |
| 级别 | `console.error` | `console.info` |
| 第二个参数（JSON） | `source`、`lastSeenAt`（ISO）、`ageMinutes`、`thresholdMinutes` | 同左 |

断流是 error 级，Workers Issues 按消息归组，每个来源一条；恢复只是 info 日志，不进 Issues。告警走 Issues 自动化，配在 Cloudflare 控制台（仓库外）。

### cron 失败口径

- 每轮跑完（成功或抛错）都在 D1 `health_buckets` 记一次心跳（`shared/health.ts#recordCheck`，系列 `HEARTBEAT_SERIES`，时刻取 `src/cron-heartbeat.ts#cronSlot` 算出的格起点，不是驱动方传来的那一分钟）；Preview 与关着归档的环境不记。站点「Core」在线行由采集 Worker 的 `site-health` 任务按这份记录汇总，漏跑的那几轮也算失败。
- StateHub 整个调不通：认领（`StateHub.claimCronSlot`）就抛错时这一次调用不记心跳，整格都没认领成就按漏跑算失败；认领后 `pulseTick` 抛错记失败心跳。两种情况异常都抛回采集 Worker 的 `workers/collector/src/core-round.ts#driveCoreRound`，在那边记一条 warn。
- 子步骤失败（归档、断流检测）：只记一条 `console.error("[cron-step] <步骤>", error)`，这一轮照常记成功心跳。取舍：子步骤坏了 core 本身仍在服务，不该让在线行闪；子步骤的故障靠 Workers Issues 看。StateHub 内部 `pulseTick` 里读归档快照有兜底，只记 warn，不算 StateHub 调不通。

## 配置与部署

生产发布走 Cloudflare Workers Builds 原生 Git 集成，推送 `main` 且本 Worker 或共享代码变化时触发。构建命令、监视路径与验收流程见 [原生部署配置](../../docs/workers-builds.md)。

`wrangler.toml` 中配置公开变量 `STORAGE_PREFIX`、`ALLOWED_ORIGINS`（响应里的图片地址是 `/img/<对象键>` 同源路径，Worker 不配交付域，
回源 R2 由 site Worker 的 `/img` 路由和 ESA 负责，见根 README「图片」；上报器直传图片那个桶的 HEAD 在上报入口），
以及 `LIVE_PUSH`、`STATE` 与 `BEAT_SABER`（`BeatSaberRoom`，`apac`，承载 Beat Saber 一源多观众实时流）三个 Durable Object 绑定（迁移只追加新 tag，不改旧的）。`BEATSABER_PACKS` 绑定私有 R2 桶 `lyjw-beatsaber`（仅生产配置，Preview 不绑生产桶），供当前曲目短时路径流式只读。`LAG` KV 绑定见 `shared/lag.ts`，这里只读（唯一例外是 cron 写断流检测的翻转状态 `freshness-watch:v1`，见「断流告警」）；`HISTORY` 是长期归档用的 D1 库 `lyjwpage-history`（这里写 Pulse 事实表，收下奖杯信封后写 `trophies`；限额两张表也在这里经归档写，其余上报的那几张表由上报入口写，站点部署由采集 Worker 写，见上文「长期归档（D1）」），
几乎只增不删（活动桶按权威范围替换），公开读路径不读它，建表只在 `migrations/` 里，部署带这个绑定的版本**之前**先手动应用一次
（命令见 [长期归档](../../docs/state-storage.md#长期归档d1)，Workers Builds 不跑迁移），
边界与回滚见 [Worker 数据后端与首屏缓存](../../docs/state-storage.md)。
实时状态存在 StateHub，展示快照存在 `LAG`，凭据存在 `CREDENTIALS`（上报入口写、采集 Worker 读，本 Worker 不绑），site Worker 只读 `LAG` KV 回可滞后视图，不连 StateHub、D1 或凭据 KV（首屏失效走 `SITE_CACHE` Service Binding，没有 HTTP secret）。本 Worker 的代码不读任何 Secret。

AI 模型、验人、对话签名与 issue 提交凭据见 [AI Worker](../ai/README.md#配置与部署)，不配在本 Worker 的生产配置中。

外部数据的令牌（GitHub、Cloudflare、PageSpeed）在采集 Worker 上，见 [采集 Worker README](../collector/README.md)。PSN 登录在 `reporters/playstation-reporter` 的数据卷里。

站点配置 `PUBLIC_BACKEND_URL=https://lyjw.me`：浏览器的请求都发往站点域名，实时视图和 `/ws` 由 site Worker 经 Service Binding 转交本 Worker，Apple Music 路径转交采集 Worker，可滞后视图由它直读 KV。所有上报器的目标为
上报入口 Worker（`workers/ingress`）在 ingest 域名上的 `/api/ingest/<来源>`，不经过站点。PlayStation 的游戏数据也走这一条：`reporters/playstation-reporter` POST 原始信封。agents-reporter 按 `SITE_URL` 指向的源读 `/api/status/coding/now`，判断 agent 在不在用来调频；server-reporter 节奏固定，PlayStation 按局域网发现包调频；上报器都不读 `/count`。实例清单见 [端点核验记录](../../docs/reporter-endpoints.md)。

提交并推送 main，由 Cloudflare Workers Builds 原生 Git 集成自动部署。
`shared/`（`shared/ingest/` 除外，校验改了只发布上报入口）、根依赖及路径配置变化也触发 core 部署，见 [原生部署配置](../../docs/workers-builds.md)。

## 本地开发

以下命令从仓库根目录执行，AI 聊天凭据另按 [AI Worker 本地开发](../ai/README.md#本地开发) 配置。

```sh
cp workers/core/.dev.vars.example workers/core/.dev.vars
pnpm dev:worker                     # 仓库根目录执行；http://localhost:8788
pnpm dev:local                      # 站点指向本地 Worker
```

`pnpm dev:worker` 是一个 `wrangler dev` 进程，由 `scripts/dev-worker.mjs` 拼参数启动（凭据判断见下文）：`workers/dev-router/wrangler.toml`（第一个，拿端口）、
本目录的 `wrangler.test.toml`、`workers/ai/wrangler.test.toml`、`workers/ingress/wrangler.test.toml` 和 `workers/collector/wrangler.test.toml`。多配置下只有第一个 Worker 有端口，
dev-router 按路径分发：`/__dev/collector/*` 给采集 Worker 的调试入口（见它的 README），
`/api/ingest/*` 与 `/api/internal/site-deployed` 给上报入口，Apple Music 路径（`shared/apple-music-paths.ts#isAppleMusicHttpPath`）给采集 Worker，其余一切（含 `/ws`）给 core；AI 路由由 core 经 `AI_SERVICE` 交给 ai。各 Worker 共用 `--persist-to`，
`LAG`、`CREDENTIALS` 两个本地 KV 用同一个 id，一边写的另一边读得到；Service Binding 按生产名字
（`core`、`ai`、`ingress`、`collector`）互相找到，所以本地 core 的名字也是 `core`。
`curl localhost:8788/cdn-cgi/local/scheduled` 触发的是 dev-router 的 `scheduled`，它让采集 Worker 跑这一分钟到期的任务，并像生产一样调 core 的 `cronRound`；
core 这一轮本地要做的 D1 归档被隔离开关关着。
测试配置给 core 绑了本地空 D1（`HISTORY`），本地没有端点读它；要在本地跑归档时先 `pnpm --dir workers/core exec wrangler d1 migrations apply lyjwpage-history --local -c wrangler.test.toml --persist-to .wrangler/dev-state` 建表，
要看真实历史就把生产查出的行拼成 `INSERT` 用同样的参数 `d1 execute --local --file` 灌进去。

本地用 `wrangler.test.toml`：生产配置里的 `deleted_classes` 迁移在空环境下起不来，测试配置有从头开始的迁移链，且没有生产域名和 cron。
`AI` 绑定只能连远程 Workers AI：`scripts/dev-worker.mjs` 在没有 `CLOUDFLARE_API_TOKEN` 也没有 `wrangler login` 时，把 ai 的测试配置（`workers/ai/wrangler.test.toml`）去掉 `[ai]` 段另存为 `wrangler.test.offline.toml` 再起，否则整个会话起不来；去掉后对话路由走兜底档位。`DEV_WORKER_AI=remote` / `off` 强制选择。
云端会话启动时 `.claude/hooks/session-start.sh` 跑 `scripts/cloud-dev-vars.ts`，补上缺的 `workers/core/.dev.vars`（照抄 example）、`workers/ai/.dev.vars`（key 取环境变量 `LYJWPAGE_ANTHROPIC_API_KEY` 与 `LYJWPAGE_DEEPSEEK_API_KEY`，Turnstile 用 Cloudflare 测试密钥，签章密钥随机生成）与根 `.env.local`（Turnstile 测试 site key），已有的文件不动。
状态持久化在 `.wrangler/dev-state`（`DEV_WORKER_STATE` 可以另指一个目录），重装或想清库就删它，新目录直接以空状态起。

本地是空库。`.dev.vars` 里的 `UPSTREAM_API_URL` 让 `publicResponse` 按端点整份兜底（`src/public-api.ts#overlayResponse`）：生产回 `ok:true` 的端点整份用生产的，
生产没有的端点、或生产也 `ok:false` 的才用本地的（只读、不上报）。不按字段合并：给已有端点加的新字段，本地算出来也会被生产那份整份盖掉，
要看就用下面的 `pnpm dev:override` 把本地那份注入到该端点。生产的 wrangler.toml 不配它。
分支预览使用 `src/preview-entry.ts` 组合 core 与 AI，在同一隔离 Preview 内连接公开状态读取与 AI 转发，不连接生产 Service Binding。以 core 或 ai 为 parent 时运行同一实现，构建侧选择与当前提交 SHA 匹配的 Preview；Secret 只配到实际使用的 parent 的具体 Preview。配置与解析步骤统一见 [Workers 构建](../../docs/workers-builds.md)。
要测上报链路，把这个变量注释掉让本地只看自己，然后往 `http://localhost:8788/api/ingest/<来源>` 推（dev-router 转给上报入口）。本地没有 Access：
先 `node scripts/dev-access.mjs init` 生成测试钥匙、把它打印的 `ACCESS_DEV_JWKS` 填进 `workers/ingress/.dev.vars`（上报入口那份，不是本目录的），
推的时候带 `node scripts/dev-access.mjs header` 打出的 `Cf-Access-Jwt-Assertion` 头（10 分钟有效），见 [上报入口 README](../ingress/README.md#本地开发)。

配了 `UPSTREAM_API_URL` 后，本地的推送房间还会在有页面连着时自己去连生产的 `/ws`，把事件转发给本地页面（最后一个页面断开就跟着断，不多占生产那边的连接数），所以本地也能收到实时推送。事件对应的端点有生效的注入时，payload 换成注入的那份，假数据不会被生产一推就盖掉。

`DEV_OVERRIDES=true` 时另开 `PUT` / `DELETE /api/dev/override/<端点路径>` 和 `GET /api/dev/overrides`，往本地 SQLite 里注入某条端点的信封，
优先于上游和本地；夹具放 `dev-fixtures/`，用根目录的 `pnpm dev:override` 推。`src/origin-worker.ts` 只在这个变量开着时放行非 GET。
夹具里的时间戳写成 `"$now"` / `"$now-90000"`（毫秒偏移），推送脚本在发出前换成当下 —— 注入绕过路由，没人替它续心跳，写死的 `pushedAt` 几分钟就会被判成过期。
按站点日判的日期串写成 `"$today"` / `"$today-1"`（按日历加减天数，站点时区），「最近一天是不是今天」这类夹具靠它；ISO 时刻串写成 `"$iso-60000"`。
端点路径可以带查询串（`/api/lyrics?song=…`），带了就只答同一个查询；不带的也答同路径的增量请求（`?since=`），只有奖杯的 `?titleids=` 切片不拿无参注入去答（形状不同），没有精确注入时照常走本地与上游（`src/public-api.ts#matchOverride`）。
`/api/lyrics` 等 Apple Music 路径由采集 Worker 回答，dev-router 先问一次这里的注入（`workers/dev-router/src/index.ts`），SSR 与浏览器都读得到。

单条注入只盖一个端点，其余仍走生产兜底：只注 Pulse 时摘要卡的数字还是生产的，两边对不上。要截图或要多张卡互相对得上，用场景一次注入整份快照：

```sh
pnpm dev:scene readme                                   # 清掉现有注入，场景里每条端点用同一个 now 注入
NODE_USE_ENV_PROXY=1 pnpm dev:scene --capture <场景>    # 把生产此刻的全部状态视图抓成场景（云端会话要那个变量走代理）
pnpm dev:scene --reset                                  # 收尾
```

场景在 `dev-fixtures/scenes/<场景>.json`：`views` 按端点写夹具文件名、内联信封，或 `{ "fetch": "<地址>" }`（注入时现取，歌词这类不入库的内容用它）；`{ "from": <以上任一种>, "set": { "data.ports.0.power": 96 } }` 从夹具派生只改几个读数的变体；`extends` 继承另一个场景再覆盖几条，`headline` 固定标题。
`--age 20m` 把整份快照往回拨，造「首屏快照是旧的」「快照里那首歌已放完」这类态，不用拨浏览器时钟。
`--capture` 抓下的时刻、ISO 时刻、站点日期都改写成相对令牌（`scripts/dev-fixtures.ts#tokenize`），哪天注入都像刚抓的；字段名以 `Bytes` / `Count` 结尾的大数不算时刻。抓取同时带上整份奖杯目录，注入在 `?titleids=*` 下（`shared/trophy-slice.ts#TROPHY_CATALOG_OVERRIDE_SEARCH`），瓷砖展开与批量预取的 `?titleids=` 请求都由 core 从它现切。Apple 歌单封面是带时效签名的直链，注入时快到期的会按去掉签名的地址从线上同一视图换成新链，换不到的视图列在 `expiredSignedUrls` 里，重抓场景即可。
注入前摘要的三格按场景里的其他视图重算（调 `workers/ai/src/digest/` 与生成时同一份规则），标题池收成一句：首屏内联脚本和客户端轮换都从池里随机取，一句就没得随机，SSR、浏览器、明暗两次截图看到的是同一份。
场景缺的状态视图（以及正在听那首的歌词、奖杯目录）会列在输出的 `unpinned` 里，它们仍走生产兜底。整页对照截图用 `readme` 场景，见 [效果图](../../docs/screenshots.md)。

## 验证

```sh
pnpm --dir workers/core typecheck
pnpm --dir workers/core test
node scripts/verify-core-worker.mjs --build
```

集成脚本和 `pnpm dev:worker` 一样用 dev-router 把上报路由到上报入口、经 Service Binding 打本 Worker，启动隔离 SQLite、KV 和缓存通知测试服务器，检查鉴权、404、空状态直接服务、并发假数据索引、写入、缓存失效、真实 WebSocket（含部署通知的 `version` 事件）、重启持久化。`--build` 还会在隔离 Worker 存活期间，把 `PUBLIC_BACKEND_URL`（状态、推送与在线人数同源）指向该本地地址并运行生产构建。退出时清理临时状态，不使用生产绑定或凭据。

SQLite 空状态、迁移与权限见 [后端架构](../../docs/state-storage.md)。

## Durable Object 迁移

迁移只追加新 tag、不改旧的，`wrangler.toml` 的既有迁移链必须保留；`v1-transfer-from-api` 从旧 `api` Worker 接管 `StateHub`、`LivePushRoom` 的命名空间，保留对象 ID 与数据，不能通过删除类或创建空命名空间代替。`BeatSaberRoom`（绑定 `BEAT_SABER`）有自己的迁移和命名空间。AI 的 `ChatQuota`、`AnthropicEgress` 归 AI Worker。

## 外部数据卡片（可滞后层）

厂商状态、GitHub 贡献日历与仓库统计、站点、Cloudflare Workers、站点健康、近况摘要这几条端点的数据都由采集 Worker
（`workers/collector`）按各自节奏拉取、写进可滞后层 KV（`shared/lag.ts` 的键表），这里的公开端点**只读**：
不持有任何外部令牌、不在读路径上现拉、不推送。每条都带写入方最后一次成功取到的时刻，信封里给 `updatedAt`；
过没过时由浏览器按 `shared/freshness.ts` 里各块的阈值判断，过了那一格回到「—」或 Unavailable，服务端不下结论。
还没写过的键回 `ok: false`（等采集）。取数口径、失败时的沿用规则、节奏与监控见
[采集 Worker 的 README](../collector/README.md)。

| 端点 | 读哪几条键 | 卡片阈值（`shared/freshness.ts`） |
| --- | --- | --- |
| `/api/status/agent-status` | `agent-status:v1` | `AGENT_STATUS_STALE_MS` |
| `/api/status/github-chart`（可带 `?since=`） | `github-chart:v1`，切片在这一侧做 | `GITHUB_CHART_STALE_MS` |
| `/api/status/github-repo` | `github-repo:v1` | `GITHUB_REPO_STALE_MS` |
| `/api/status/site-deployments` | `site-deployments:v1` + `site-analytics:v1` + `pagespeed:v1` | 部署 `SITE_DEPLOYMENTS_STALE_MS`、访问量 `SITE_ANALYTICS_STALE_MS`、PageSpeed `PAGESPEED_STALE_MS` |
| `/api/status/cloudflare-workers` | `cloudflare-metrics:v1` + `cloudflare-deployments:v1`，按 Worker 名拼 | 统计 `CLOUDFLARE_METRICS_STALE_MS`、部署 `CLOUDFLARE_DEPLOYMENTS_STALE_MS` |
| `/api/status/health` | `health:v1` | 各块 `HEALTH_STALE_MS` |
| `/api/status/digest` | `digest:v1`，去掉只给采集 Worker 用的输入哈希（`shared/digest.ts#publicDigest`） | `DIGEST_STALE_MS` |

几份拼起来的端点，各部分带自己的采集时刻（站点部署的 `fetchedAt`、访问量与指标每组的 `fetchedAt`、PageSpeed 两端各自最近一次实测里较旧的
`fetchedAt`；Cloudflare 统计的 `fetchedAt` 与部署的 `deploymentsFetchedAt`；健康各块的 `blockAt`），卡片分别判过期。
信封的 `updatedAt` 取最常刷新的那一份，用来决定挂载时要不要补取一次，也是后续轮询排期的依据（`src/lib/poll-schedule.ts` 的 `nextLagDelay`）。

### Workers 统计

只查询本仓库的 `core`、`ingress`、`collector`（名单在 `shared/cloudflare-workers-types.ts`，
GraphQL 的 `scriptName_in` 跟着它），不公开账号内其他 Worker；还没部署的脚本那一格为空。
统计是一个滚动窗口（长度与对齐粒度见 `workers/collector/src/jobs/cloudflare.ts` 的 `WINDOW_MS`、`WINDOW_ALIGN_MS`）的调用量、执行错误、子请求和整段窗口 CPU P50（微秒转成 `cpuTimeP50Ms`），
采样统计不是账单，也不将执行错误等同于 HTTP 错误或可用率。部署只投影部署时间、正在分流的版本与比例，
以及流量最大版本的提交 SHA、分支和标题（改密钥这类没有构建记录的版本借前一个有构建的版本的提交）。
两半按 Worker 名拼，名单再变也不会错位。不输出部署作者、邮箱或账号凭据。

### 站点部署与访问量

生产版本由 `cloudflare-version:` 的 activeVersions（单版本 100% 流量）决定，分流或构建中不会把最新构建误当成线上版本；`cloudflare-build:` 记录 Workers Builds 的构建状态，仅作最近构建展示。
`analytics` 是 Cloudflare Web Analytics 截至采集时刻（取整到分钟）滚动 7×24 小时窗口的 pageviews，`lyjw.me` 与 `lyjw131.com` 两个站点各自独立聚合再相加，缺一站的源配置整份任务跳过。
仅公开这些聚合指标及部署/构建 ID、状态、时间、生产标记、提交 SHA、分支和标题。

### 性能评分（PageSpeed Insights）

同一份载荷的 `pagespeed` 字段，数据来自 Google `runPagespeed`，与部署指标无关，所以独立成块。
测的是 `lyjw.me`（`shared/site.ts` 的 `site.url`），载荷里带着这个地址，卡片表头显示它。
这是**实验室数据**：一台模拟设备上跑出来的，不是访客的真实体验，所以没有 INP，表上那一列是同一轮测出的 TBT。
**每一格是滚动窗口内各轮实测的中位数**（窗口长度与样本上限见 `workers/collector/src/pagespeed.ts` 的 `WINDOW_MS`、`MAX_SAMPLES`），一轮异常被旁边几轮压住；
载荷里的 `samples` 与 `start` 是参与的轮数和最早一轮的时间。桌面、移动各取各自测出来的轮次；`fetchedAt` 是两端各自最近一次实测里较旧的那个，
一端一直测不出时整块按它过期，freshness-watch 看的可滞后层写入时刻也是它（口径见 [采集 Worker README](../collector/README.md)）。

### 站点健康

四块数据，由采集 Worker 的 `site-health` 任务汇总（口径见 [采集 Worker README](../collector/README.md)）：`uptime`（采集 Worker 每分钟对 `shared/health.ts#SITE_UPTIME_URL` 的探测）、`heartbeat`（本 Worker 定时一轮的心跳，见上文「cron 失败口径」；每 `CRON_HEARTBEAT_EVERY_MINUTES`（`shared/health.ts`，站点卡片上的文案也读它）分钟一轮，每格的起点是 `src/cron-heartbeat.ts#CRON_SCHEDULE`，与 `cronSlot` 一致（`src/cron-heartbeat.test.ts` 守着），心跳记在格的起点）、
`errors`（Workers Observability 的生产报错数：`site` 是 site Worker 含浏览器转来的错误，`worker` 是 core、ai、ingress、collector 合计；另带 Workers Issues 的 active 数）、
`vitals`（Web Analytics 真实访客 7 天 p75 与样本数，站点按 Lighthouse 曲线算出 Users 那行的分）。
只放计数、比率和时刻，不放 issue 标题、报错内容和调用栈。

## README 卡片的 Voronoi 布局

`/api/cards/voronoi.svg` 用加权 Voronoi 图（power diagram）表示模型份额，纵向拉伸 `STRETCH` 后求解再压回。入口在 `src/voronoi-layout.ts`（求解在 `src/voronoi-solve.ts`，评分与标签在 `src/voronoi-assess.ts`）。布局固定、面积跟着份额微调：

- 状态存在 StateHub 的 `cards:voronoi` 键（`src/voronoi-card.ts#stateKey`）：各格的模型、颜色、站点、权重，选定时的评分和当时就有、被认可的硬性问题（`accepted`，按出现处记：问题、模型、撞到的边，换人时随站点交给接手的模型）。键为空时用 `src/voronoi-initial.ts` 里 lyjw 选定的 seed 2290 布局。
- 请求端从存好的布局出发，站点不动，只迭代权重贴合最新份额（几毫秒），从不做多种子搜索。
- 颜色按模型固定，跌出前 7 再回来时原色没被占着就还给它（`colors` 记着用过的颜色）。名次互换不改结构；有模型进出前 7 时，新模型先原地接过掉出去那个模型的站点，没有可接的才插在 other 格中心附近，掉出去的份额并回 other。
- 定时一轮（`StateCore.cronRound` 每轮末尾调 `voronoiCardRound`）做同样的求解，再按 `src/voronoi-relayout.ts#relayoutRound` 判断：结构变化通过质量检查就沿用；选定后新出现硬性问题（同类问题换了地方或多出一处都算新出现，认可过的那一处消失就从 `accepted` 去掉；面积误差、格子消失、过短的边、贯穿、三角格或撞边尖角、达到 `SMALL_SHARE_PCT` 的格写不下百分比）必须重排，可不等冷却期；软性变差（`softDegraded`）在上次重排一天后才重排。结果写回同一个键，日志前缀 `[voronoi-card]`。
- 搜索分轮跑完 `SEARCH_SEEDS` 个种子，每轮跑 `SEARCH_CHUNK` 个。各站点只向质心移动 `SEARCH_LLOYD_STEPS` 次以保留布局差异，随后固定站点、继续调权重贴合面积。只比较没有硬性问题的候选，新布局要比当前好 `RELAYOUT_GAIN` 以上才替换，没换成的一天内不再搜。
- 标签按格子的质心居中，低于 `SMALL_SHARE_PCT` 的格只看图例。其余格先试名字和百分比，两行放不下就只标百分比，缺名字按份额计入评分。连百分比也放不下就留白并触发重排。

## 常驻上报器账本

misaka-jp 上的 server-reporter 与 agents-reporter 每封报文顶上带一个 `reporter` 块：镜像提交（Actions 以 `GIT_SHA`
烧进 `REPORTER_COMMIT`）、窗口内（`push-ledger.ts` 的 `WINDOW_MS`）推成功几封（含这一封）、这些封往返的中位数 `rttMs`、上报器自己 `failure()` 记下的错误次数 `errors`（推送失败、采集失败、站点拒收等，没带的旧镜像缺这一项）、窗口起止。次数、延迟和错误数由
上报器自己数（两边同一份 `push-ledger.ts`），上报入口只校验、把最新一份加上收到的时刻写进可滞后层（每个上报器一条，
`reporter:server-reporter:v1` / `reporter:agents-reporter:v1`），由 `GET /api/status/reporters` 给卡片服务区最后两格。块写坏或上报器没带都当没有，不因此拒掉整封上报。

## 最近训练

`POST /api/ingest/iphone` 的 v1 信封接受 `modules.workouts: { items: [...] }`，每次完整替换最近的训练，最多 `WORKOUT_LIMIT` 条（`shared/workouts.ts`，空列表清空）。记录字段为 `id`（HealthKit UUID）、`activityType`（英文类型）、`startedAt` / `endedAt`（epoch 毫秒）、`secondsFromGMT`（训练当地 UTC 偏移秒）、`durationSeconds`（扣除暂停的活动秒数），以及可选的 `distanceMeters` / `activeEnergyKcal`、`averageHeartRateBpm` / `maximumHeartRateBpm`、`elevationAscendedMeters`、`indoor`（boolean）。缺失指标对外为 null，不能解释为零。

`GET /api/status/workouts` 返回 `{ items, pushedAt }` 的标准状态信封，信封带 `updatedAt`。训练列表是可滞后层的一条（KV `workouts:v1`，`{ updatedAt, data: { items } }`），由上报入口在这封 iPhone 上报的状态核心那一半成功之后整份写入；上报带的心率摘要只进历史归档，写入和读出都经 `shared/workouts.ts#publicWorkout` 只留公开字段；`pushedAt` 就是 `updatedAt`，读时补上。状态核心只留 Pulse 活动道要的训练区间（`pulse:v2:workouts`）。训练是历史事实，列表不设过期阈值，只有取数失败时卡片注明同步延迟。首页 `workouts` 缓存标签只在训练那一块换占位（没收到过 / 一条都读不出 / 有训练）时失效，条目增减交给定时重建；浏览器按 `STATUS_VIEWS.workouts.cadenceMs` 排期轮询（`nextLagDelay`），不新增推送事件。

活动圆环（`modules.activity` 里的当天圆环）同理：读数在 KV `activity:v1`（`{ updatedAt, data: ActivityStatus }`），只在这封带了当天圆环时写，只带五分钟统计桶的上报不碰它；五分钟桶是 Pulse 的输入，留在状态核心。`GET /api/status/activity` 读 KV，`pushedAt` 取 `updatedAt`，「手表那边还是不是这一天」（`currentAtSource`）在读时按源站的钟现算。卡片超过 `ACTIVITY_STALE_MS` 没有新读数就写 Unavailable，版面不动。

本地预览：`pnpm dev:override /api/status/workouts workouts.json`，夹具仅供开发环境，启用时页面显示 Fake data。真实记录需要安装 iOS 27 上报器并允许训练读取。

`workouts.json` 是从真机读取的最近一批训练快照（剑术、骑行、滑冰），保留原日期与观测指标，UUID 替换为演示标识。信封的 `updatedAt` 与 `pushedAt` 注入时更新，但训练时间不变；圆环夹具 `activity-afternoon.json` 同样带信封级 `updatedAt`。剑术不把步行距离当成主要成绩；滑冰没有距离就不显示速度；网页每项最多两个指标：有距离时显示时长与距离，否则显示时长与活动消耗；不展示心率或均速。

网页卡片按页横向吸附滚动（每页条数与页数由 `src/components/live/workouts-strip.tsx` 定），隐藏独立标题栏，通过触控板、触摸或键盘横向浏览；上报和存储仍保留最近 `WORKOUT_LIMIT` 条。训练记录合并在 Activity 卡片右侧（窄屏放底部），圆环区域保持原高度；出口节点卡全宽排列在其下。

## 专注模式

`POST /api/ingest/iphone` 的 `modules.focus: { mode }` 来自 iPhone 快捷指令：睡眠或正念专注模式打开、关闭时，「获取当前专注模式」的名字原样上报（关闭时是空串）。`shared/focus.ts#focusModeOf` 只认睡眠与正念（中英文名），其余模式和空值都记成不在专注里，别的模式名不落库。`since` 是进入当前模式的时刻，同一模式重复上报不改它；快捷指令只在开关时发、没有心跳，超过 `shared/focus.ts#FOCUS_MAX_MS` 仍未关闭的按已关闭读。`/api/status/focus/now` 回 `{ mode, since, observedAt }`，模式变化推 `focus-now`；首页的勿扰卡在出现、消失时失效首屏标签 `focus-now`，睡眠与正念互切只走推送。凭据是单独的 `lyjwpage-iphone-focus`，见 [仓库外事实](../../docs/ops-facts.md)。

## Quest 实时游戏状态

`/api/status/quest/now` 从 StateHub SQLite 读取最新 Quest 快照。`available` 区分可信空闲与断流，陈旧窗口由 `shared/quest.ts#QUEST_STALE_MS` 定义；过期保留观测时刻，`playing` 返回空值。BeatSaberLive 上报的前台状态独立于歌曲状态，暂停、退回选曲菜单都保留在玩卡片。内容变化或断流后的恢复发送 `quest-now`，普通心跳仅更新存储；按 `observedAt` 拒绝旧值与重复报告。首页的 Now Playing 卡读这个视图，「在玩」有无切换时失效首屏标签 `quest-now`。游戏道（Pulse 的 `gaming`）由 PlayStation 与 Quest 合并写入（`src/stores/quest.ts`、`src/stores/playstation.ts`）：Quest 在玩时记 Quest 的游戏（`shared/pulse-timeline.ts#questGamingFacts`，`titleId` 带 `quest:` 前缀），这期间 PS 的上报不改写游戏道；Quest 从在玩变为不在玩时交还 PS 的状态，PS 也已过期就记离线；其余时候游戏道只由 PS 写。上报入口见 [Ingress](../ingress/README.md#quest-实时游戏状态)。

## Beat Saber 观战

`BeatSaberRoom` 允许一台头显同时向多个观众推流。上报端只走私有 Service Binding。观众在 `/api/beatsaber/live` 收到 `snapshot` 和本局已有的判定，再收到近期姿态的二进制追帧。公开端不能切换身份、发起新局或提交判定。

WebSocket v2 的姿态批次有 28 字节小端包头，类型 1 表示实时帧，类型 2 表示追帧。每帧有 23 个单精度浮点数，依次为歌曲时间（秒）、帧率、头部与左右手的位置和四元数。JSON 消息中，`session_start` 的可选 `environment.chart` 只用于预先画出物体与灯光。计分使用 `notes` 和对应的 `notePatches`。

前台状态和单局状态分开处理。仅连接上报端不会产生在玩记录。回到菜单时结束单局，前台心跳仍能维持 Quest 在玩状态。明确退后台或断线超时后，房间通过原有 Quest 写入路径收起在玩状态。即使房间已休眠，在线观众仍会收到本局结束通知。

首页沿用已有 Quest 在玩卡片。打歌或暂停时显示歌名与难度，回到菜单时仅保留游戏名、游戏图和从应用进入前台起算的时长。卡片没有跳转链接。

打歌或暂停时，有封面的曲目会让 `QuestPlaying.largeImageUrl` 指向 `GET /api/beatsaber/cover/<32 位小写十六进制标识>`。标识由当前会话和封面共同决定。房间只在内存中保留这首歌的 JPEG，原图上限 96 KiB。换歌或退出后，旧地址在源站返回 404。回到菜单、没有图片或图片加载失败时使用站内[游戏封面](../../public/quest/beat-saber.webp)，图片来自 [Meta 的 Beat Saber 游戏状态图](https://www.oculus.com/rich_presence/image/2448060205267927/)。导出 Quest 卡片时，site 经 core 绑定读取同一张歌曲封面，读取中断或过期时内联游戏图。

统一曲库包走私有 R2 桶 `lyjw-beatsaber`（`BEATSABER_PACKS`，契约 `shared/beatsaber-packs.ts`）。开曲时若 `song.hash` 为 40 位十六进制且桶里已命中 `packs/<hash>.zip`（带 `workers/core/src/beatsaber-lifecycle.ts#PACK_HEAD_TIMEOUT_MS` 短超时保护），房间立即签发 32 位短时令牌并直接写入首次 `session_start` 的 `song.packUrl`（客户端上报的 `packUrl` 一律剥离）；未命中或超时则正常开局，待发布端上传完后发 `pack_ready` 再复查 R2 并向观众广播 `pack_ready` 与更新内存快照。观众访问 `GET /api/beatsaber/packs/<令牌>` 时，普通 Worker 先验方法、无查询串与来源（`workers/core/src/beatsaber-packs.ts#serveBeatSaberPackRequest`），再问房间内部路由 `/pack/<令牌>` 核对活跃态与宽限/静默护栏，通过后流式回源 R2 `.zip`（`Cache-Control: private, no-store`）。单曲结束、切歌、退后台或断流超窗后令牌立即清空失效；未绑定 `BEATSABER_PACKS`（如分支 Preview）时直接回 404 优雅降级。

房间把前台、暂停、会话标识、歌名、难度、封面路径、当前曲目短时地图包令牌和退场重试时刻写入自己的 SQLite。休眠会释放谱面、判定、姿态和封面字节，但保留当前曲目短时地图包令牌并在重连重发同曲 `session_start` 时复用。仍在曲中时，房间请求头显重连并重新发送开曲信息。首页写入按顺序在后台执行，避免等候 StateHub 时阻塞姿态转发。
