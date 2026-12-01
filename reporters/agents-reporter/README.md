# agents-reporter

把各 coding agent（Claude、Codex、Cursor、Antigravity、Devin CLI）的**账号限额**和 **Cursor 的云端用量**推给 lyjwpage 的小代理，跑在日本的 misaka-jp 上。

限额（套餐 + 用量窗口）是厂商账号侧的事实，跟哪台 Mac 无关，所以由这个容器 24 小时跑，
Mac 合盖 / 睡眠 / 离线不影响它。

Claude、Codex、Grok、Antigravity 的 token 用量由 Mac 从本机日志上报（`/api/ingest/mac` 的 `codingUsage`）。
Cursor 的用量历史在云端，Mac 合盖时云端线程还在跑，所以这份历史跟限额一起由这个容器拉，用的是同一份
`accessToken`，作为账号级来源 `agents` 上报。Devin CLI 的用量不经这里，由 Mac 上的 Devin CLI 自己推 OTLP（`workers/ingress/README.md`「Devin CLI（Mac）」）；这里只报它的限额。

站点入口是 `POST /api/ingest/agents`（按数据是谁产生的命名，不是上报程序的名字）。信封顶层是
`{ collectedAt, agents?, codingUsage?, codingActivity?, codingTokenBuckets?, reporter }`：`agents` 是各家限额行，
后三个是 Cursor 的 coding 数据（下面 cursor 一节）。每轮都 POST，内容没变也发 —— 那一封就是心跳，
站点靠它刷新 `limitsAt`。

## 它做什么

启动立即每家各采集一次，之后每家各排各的：在用的那家走快档，其余走闲档。两档间隔见 `src/config.ts#config.cadence`。
一轮只取到期的那几家（`src/cadence.ts#Schedule`），每轮：

1. 需要的话刷新 Claude 的 OAuth
2. 到期的那几家自己打各家限额接口（参考了 TokenTracker 的读取逻辑，没有依赖它）；同时并行拉 Cursor 的用量事件，产出 `codingUsage` / `codingActivity` / `codingTokenBuckets`
3. 按 MacTelemetryHub `AgentLimitsCollector` 的规则翻译成站点请求体
4. POST 到站点：这一轮没取的几家不带，站点按 id 留着各自上一次的值和时间

Cursor 用量不按家分档：有哪家到期才有这一轮，每轮都顺带拉一次。

等下一轮时读站点公开的 `SITE_URL/api/status/coding/now`：本容器取限额的那几家（`AGENT_IDS`）里，哪一家在任何来源
（Mac 日志、Claude Code 云端、Cursor 账号）的 `lastActivityAt` 落在 `src/cadence.ts#ACTIVE_WINDOW_MS` 内，那一家就走快档，
其余照旧走闲档（`src/cadence.ts#activeAgentIds`）。调的是打各家限额接口的频率；不看有没有人开着页面。PlayStation 上报器按局域网探测到的主机状态调频。
活动接口超时、非成功响应、形状不对一律当谁也没在用，只会变慢，不触发上报失败重试。
未配 `SITE_URL` 时每家都用 `src/config.ts#config.cadence.idleIntervalMs`。

等待中按 `src/config.ts#config.cadence.activeIntervalMs` 重查活动（`src/cadence.ts#waitForNextRound`）：闲着的那家开始用，
离它上次采集已过一个快档就立即采集它；停用不延后已经排好的那一轮。
只读公开状态接口，不带 ingest 密钥，也不在这些检查里访问厂商限额接口。

默认清单见 `src/config.ts#agentIds`。一家失败只影响那一行。

## 配置

全部走环境变量。镜像里 `HOME=/data`，凭据落在挂卷上。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `SITE_URL` | | 站点源 `https://lyjw.me`，只用来读 agent 活动 `/api/status/coding/now` |
| `SITE_INGEST_URL` | ✅ | 上报端点 `https://ingest.homepage.lyjw.llc/api/ingest/agents` |
| `ACCESS_CLIENT_ID` | ✅ | Cloudflare Access service token `lyjwpage-agents` 的 client id |
| `ACCESS_CLIENT_SECRET` | ✅ | 同一把 token 的 secret，只在 Zero Trust 控制台创建或轮换时显示一次 |
| `ACTIVE_INTERVAL_MS` | | 在用的那家的间隔，也是等待中重查活动的间隔。默认见 `src/config.ts#config.cadence` |
| `IDLE_INTERVAL_MS` | | 没在用的那几家的间隔。默认见 `src/config.ts#config.cadence`。改长时先放宽站点 `shared/freshness.ts#AGENT_LIMITS_STALE_MS` |
| `ACTIVITY_TIMEOUT_MS` | | 每个活动请求的超时。默认见 `src/config.ts#config.cadence` |
| `CURSOR_NOW_FAST_INTERVAL_MS` | | Cursor 在用时查最近用量事件的间隔，要小于活动窗口 `src/cursor-now.ts#ACTIVE_WINDOW_MS`。默认见 `src/config.ts#config.cursorNow` |
| `CURSOR_NOW_MAX_INTERVAL_MS` | | 没新事件时间隔翻倍拉长的上限。默认见 `src/config.ts#config.cursorNow` |
| `PUSH_TIMEOUT_MS` | | 上报超时。默认见 `src/config.ts#config` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | | 宿主机出海要走代理时填（如 `http://user:pass@192.168.3.2:7893`）。**跑在 misaka-jp 上不用填**，那台本身就在日本。上报器自己的 fetch 靠镜像里的 `NODE_USE_ENV_PROXY=1` 认它，各家 CLI 各自也认。在墙内本地 build 时另外用 `--build-arg HTTPS_PROXY=…` |
| `CLAUDE_OAUTH_TOKEN_URL` | | 可选覆盖。默认从镜像里的 Claude Code 自动读取生产 OAuth 配置；覆盖时必须和 client ID 一起填 |
| `CLAUDE_OAUTH_CLIENT_ID` | | 同上。无需手抄；客户端常量不写进仓库 |
| `CLAUDE_BIN` | `claude` | 用来读取 OAuth 配置的 Claude Code 安装程序，可设绝对路径 |
| `AGENT_IDS` | | 逗号分隔，默认集合见 `src/config.ts#agentIds` |
| `CODEX_HOME` | | Codex 凭据目录，默认 `$HOME/.codex` |
| `CURSOR_AUTH_TOKEN` | | 直接注入 Cursor JWT。没有就读 `$XDG_CONFIG_HOME/cursor/auth.json`（默认 `/data/.config/cursor/auth.json`） |
| `ANTIGRAVITY_PLAN_LABEL` | | 单号 Antigravity 的订阅名，如 `Google AI Pro`。配额接口不带订阅（IDE 里那句来自 Windsurf 那套 language server 问 aicode.googleapis.com 的 gRPC，CLI 从不显示；`loadCodeAssist` 回的 free-tier 是 Code Assist 档位不是订阅），只能人工指定；空 = 不渲染套餐 |
| `ANTIGRAVITY_ACCOUNTS` | | 可选，多号 Antigravity 槽位列表，逗号分隔的 `<槽位>:<套餐名>`（如 `ultra:Google AI Ultra,default:Google AI Pro`）。`default` 复用 `/data/.gemini/antigravity-cli`，其余槽位落在 `/data/antigravity/<槽位>/.gemini/antigravity-cli`；对外只发脱敏槽位与套餐名，不读邮箱。未设时沿用单号逻辑 |
| `ANTIGRAVITY_QUOTA_URL` | | 可选覆盖。默认 `https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary` |
| `ANTIGRAVITY_CLI_VERSION` | | 可选。配额请求的 User-Agent 写成 `antigravity/cli/<版本>`，服务端按版本放出 Gemini 与 Argon 分组，写得太旧只回 Claude & GPT 一组。默认见 `src/config.ts#config.antigravityCliVersion`，agy 升级后同步 |
| `ANTIGRAVITY_OAUTH_CLIENT_ID` | | 可选。不填时上报器启动会从镜像里的 `agy` 二进制扫出候选、刷新时逐对试，登录完就够。填了就直接用。**不写进仓库** |
| `ANTIGRAVITY_OAUTH_CLIENT_SECRET` | | 同上 |
| `AGY_BIN` | | 扫 OAuth 常量用的 `agy` 路径，默认 `agy`（镜像里在 `/usr/local/bin`） |
| `DEVIN_BIN` | | 读 Devin CLI 版本号用的 `devin` 路径，默认 `devin`（镜像里在 `/usr/local/bin`）；读不到就带 `0.0.0` |
| `DRY_RUN` | | `1` 时不 POST，把请求体 JSON 打到 stdout 然后退出 |
| `LIMITS_FIXTURE` | | `{ "<id>": <该家原始 HTTP 响应体> }`。仅替换限额取数并跳过 Cursor 用量 |

## 登录

**凭据在容器里自己登录，不要拷 Mac 上那份。** 两份 refresh token 各自刷新会互相作废。

下面这些命令都在 compose 文件那一层跑（机器上是 `/opt/lyjwpage`，仓库里是 `reporters/`）。
先把卷目录建出来并交给容器里的 `node` 用户（uid 1000），不然登录时写不进去：

```bash
mkdir -p agents-reporter/data && sudo chown 1000:1000 agents-reporter/data
```

登录一次，凭据就在 `./data` 卷里（`/data/.claude`、`/data/.codex`、`/data/.gemini`、`/data/.config/cursor`、`/data/.local/share/devin`）。

```bash
docker compose run --rm agents-reporter claude
docker compose run --rm agents-reporter codex login --device-auth
docker compose run --rm agents-reporter agy
docker compose run --rm -e HOME=/data/antigravity/ultra agents-reporter agy   # 第二个 Antigravity 账号（对应 ANTIGRAVITY_ACCOUNTS 里的 ultra 槽位）
docker compose run --rm agents-reporter agent login   # cursor-agent，见下面
docker compose run --rm agents-reporter devin auth login --force-manual-token-flow
```

Devin 在无浏览器的环境用 `--force-manual-token-flow`：打开它给的链接登录，把网页上的 token 贴回终端。

`codex login` 一启动就把旧的 `/data/.codex/auth.json` 删掉，中途取消或设备码过期等于把 codex 这份登录态弄没了，只能重登；
其余几家不受影响。设备码 15 分钟有效。

Claude 在 Linux 上把 OAuth 写到 `/data/.claude/.credentials.json`。登录后，上报器在到期前 `src/claude-oauth.ts#SKEW_MS` 内的采集轮次（或 usage 接口回 401 时）自动续期并原子写回。默认从镜像中 Claude Code 的生产配置对象读取 token 端点和 client ID，不需要手抄环境变量；扫描规则按 Claude Code 2.1.261 的原生安装包验证，只接受唯一的生产配置，无法识别会明确报错。

刷新与该版本 CLI 一样使用 JSON 的 `grant_type=refresh_token`，带上凭据已有的 scopes，不请求额外权限；返回的新 access token、轮换 refresh token 和有效期会保存到原文件，保留套餐及其它顶层字段，文件权限为 `0600`。同进程的并发刷新共用一个请求。不要在上报器续期时同时运行交互式 Claude Code 登录或另一个共享同一凭据卷的实例，以免各自轮换凭据。

CLI 升级改变配置结构时，可更新扫描规则，或成对填写 `CLAUDE_OAUTH_TOKEN_URL` / `CLAUDE_OAUTH_CLIENT_ID` 暂时覆盖。日志不会输出令牌；撤销登录或 refresh token 本身失效仍需重新登录。

订阅登录的 refresh token 有硬期限，凭据里的 `refreshTokenExpiresAt` 记着它，轮换不会延长；过了这一刻续期回 400，当前 access token 到期后 usage 接口先回 401、之后回 429，只能重新登录。Claude 行把这个时刻原样带成 `authRefreshExpiresAt`（epoch 毫秒），站点在剩 3 天内时在 Plan 旁提示（`src/components/live/vibecoding/limits.ts#loginExpiryNote`）。`claude setup-token` 的长期 token 只有 `user:inference`，读不了 `/api/oauth/usage`，不能拿来替代登录。

Codex 的 token 由上报器自己刷新，写回 `/data/.codex/auth.json`。

## cursor / devin / antigravity

各家 CLI 装进镜像：用于登录，Claude 与 `agy` 安装包还提供 OAuth 配置，`devin` 提供版本号。限额运行时直打接口。
CLI 各占一层、排在源码之前，版本固定在 Dockerfile 的 `ARG`（`CLAUDE_CODE_VERSION`、`CODEX_VERSION`、
`CURSOR_AGENT_VERSION`、`AGY_VERSION`、`DEVIN_VERSION`），两个基础镜像按摘要固定；只改源码时 CLI 层全部命中缓存，CLI 不会自己变新。
cursor、`agy`、`devin` 下载版本化地址后核对 Dockerfile 里写死的散列（`*_SHA256_*` / `AGY_SHA512_*`，各带 x86_64 与 aarch64），
任何一步失败都让 build 失败。

升级一家 CLI：改它的版本 `ARG`；cursor / `agy` / `devin` 另用 `curl` 下载新版本的 Linux 包，`sha256sum`（`agy` 用 `sha512sum`）
重算两种架构的散列并一起改。已知入口：npm 用 `npm view <包> dist-tags`；cursor 版本取自 `https://cursor.com/install` 脚本里的 `DOWNLOAD_URL`
（下载包 `https://downloads.cursor.com/lab/<版本>/linux/<x64|arm64>/agent-cli-package.tar.gz`）；`agy` 取自
`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_<amd64|arm64>.json` 的 `url`（版本是 URL 里的
`<版本>-<构建号>` 段，同时同步 `ANTIGRAVITY_CLI_VERSION` 默认值）；`devin` 取自 `https://static.devin.ai/cli/current/manifest.json`。
这些清单只用来找版本，散列要自己下载算出再提交，不照抄清单。基础镜像摘要用 `docker buildx imagetools inspect node:24-alpine`
（`node:24-bookworm-slim` 同理）取。

**cursor。** Linux 上 `agent login` 把 JWT 写到 `/data/.config/cursor/auth.json` 的 `accessToken`（也可
用 `CURSOR_AUTH_TOKEN` 直接注入）。限额打 `api2.cursor.sh` 的
`DashboardService/GetCurrentPeriodUsage`、`GetPlanInfo`、`GetHardLimit`（Connect RPC，Bearer JWT），
只收一扇 `cursor.primary` 总额：Cursor 与 Grok 并成同一份订阅后，自家模型、其他厂商、Grok Bot 的分项都是这同一个池子，
不再单报。
用量历史用同一份 JWT 拼 `WorkosCursorSessionToken`，分页打
`https://cursor.com/api/dashboard/get-filtered-usage-events`，按 `Asia/Shanghai` 收成日行。平时只拉上海时间
昨天 0 点以来的事件、整天替换这两天；每 `FULL_REFRESH_MS`（或换账号、账本还没全量过时）整段历史重拉一次核对，
那一次的问题记进账本，增量轮次沿用。
Cursor 的零事件响应会省略空数组和总数字段（`{}`）；历史解析按零事件处理，非空历史仍按服务端总数核对分页，错误对象不能覆盖账本。
账本在数据卷的 `/data/cursor-usage.json`（只有聚合，没有 token）。每条请求按公开 API 价估一次费用：价目跟
Mac 上的 ccusage 一样在线取 `https://models.dev/api.json`（只认官方厂商，`ONLINE_TTL_MS` 内复用），取不到沿用上一份，
一份都没有时用编译进镜像的快照；Composer、Auto、Bugbot 这类没有公开价的记 0，并把当天的 `costComplete` 标成 false
（费用完不完整按天记，不牵连别的日子）。上报器不刷新这份 token，401 / 403 时限额那一行带
`Cursor session expired — run \`agent login\` to re-authenticate.`。

**Cursor 发给站点的三份事实**（类型在 `src/coding-usage.ts`，与站点的 `shared/coding-usage.ts` 同构）都是 Cursor
自己观测到的原始数据：合计、排名、「今天」不在这里算，站点合并各来源之后一处算。时刻一律 epoch 毫秒。

- `codingUsage`：`agents: [{ id: "cursor", state, collectedAt, error, warning, sessionCount, days }]`。`days` 是账本
  全部日子，整份替换站点里 Cursor 那份；当天没有事件也补一行全 0（有行全 0 = 确认那天没用，没有行才是未知）。
  日行的 `reasoningTokens` 恒为 0（Cursor 事件不分 reasoning），`sessionCount` 为 null（没有会话概念）。拉到了但有缺口
  （部分请求没有 token 数、云端历史变短）仍是 `ok`，缺口写进 `warning`。拉失败（登录过期、分页对不上、接口报错）不挡
  限额心跳，这一轮只带 `state: "error"` 和原因，`collectedAt` 是账本里上一次成功的时刻，没有 `days`，站点只更新状态、
  不动历史；活动和桶这一轮都不带（没采到，不能当成「确认没用」）。没登录 Cursor 就三份都不带。
- `codingActivity`：Cursor 最近一条用量事件的时刻和模型。IDE、CLI、云端 agent、Bugbot / Grok Bot 都会出现在这里，
  不管在哪台机器上跑。
- `codingTokenBuckets`：同一批事件按事件时刻落 `CODING_BUCKET_MS` 的桶，每桶按模型分行，`eventCount` 是事件数
  （不按 token 计费的请求也算一条，token 记 0）。范围内以这封为准，缺席的桶 = 0，范围外站点不动。范围起点向下对齐到
  桶边界，首桶因此是完整的。限额那一轮的范围是 `[max(since, bucketStart(now - BUCKET_SPAN_MS)), now)`，事件是这一轮拉
  历史时顺手落的桶。

日行的模型行数和桶窗口的行数受站点上限约束（`shared/coding-usage.ts#MAX_DAY_MODELS`、
`shared/coding-usage.ts#MAX_WINDOW_ROWS`），超了那个模块整份被站点拒收。所以超限时用量最大的行各自留名，其余并成一行
`OVERFLOW_MODEL`（`src/coding-usage.ts`）：各列和事件数相加，日行的模型合计仍等于 `totalTokens`，不会有量被截掉。
这个占位名取自站点的隐藏名单（`shared/coding-models.ts#HIDDEN_CODING_MODELS`），视图不当模型名展示、不进排名，
换名字时新名字也得在那份名单里。上限和占位名在上报器里各抄了一份，`coding-contract.test.mts` 用站点真正的校验核对。

在用时的快循环（`src/cursor-now.ts`）每次取最近 `RECENT_MS` 内的全部事件（分页与对账同拉历史那条路，通常一页），
同时产出 `codingActivity` 和范围 `[now - RECENT_MS 向下对齐到桶边界, now)` 的 `codingTokenBuckets`，Pulse 才看得到
Cursor 的此刻速率。闲着时不单独查，限额那一轮拉用量时顺手看；看到 `ACTIVE_WINDOW_MS` 内有事件才起快循环：有新事件就每
`CURSOR_NOW_FAST_INTERVAL_MS` 查一次，没有就翻倍拉长、封顶 `CURSOR_NOW_MAX_INTERVAL_MS`，超过 `ACTIVE_WINDOW_MS`
没新事件就停，交回限额那一轮。快循环那几封只带 `codingActivity` 和 `codingTokenBuckets`，不带限额；
每次查完都发，内容没变也发：活动的 `collectedAt` 前进就是采集器还活着，桶范围里没有事件也是一句有用的话（那一段确认没用）。

快循环宽松解析：一条缺 token 分列的怪事件只丢它自己，桶报告里 Cursor 标 `partial`，活动和别的事件照出。拉历史那条路
仍然整页严格：坏一条，整份账本不收，这一轮按拉失败处理。

站点对坏的 coding 数据只丢它自己、整封仍回 202，原因在回执的 `data.rejected`；上报器把它写进日志（`site-rejected`）。
这个容器依赖站点入口认识 `codingUsage` / `codingActivity` / `codingTokenBuckets`：入口不认识它们时，快循环那封只带
活动与桶的小信封会被当成没有可收的数据拒收，所以发布时入口先于容器。

**devin 限额。** 凭据是 `devin auth login` 写进 `/data/.local/share/devin/credentials.toml` 的 `windsurf_api_key`（长期有效，上报器不刷新、不写回）。
上报器拿它 POST `api_server_url`（默认 `https://server.codeium.com`）的 `exa.seat_management_pb.SeatManagementService/GetUserStatus`（Connect JSON，
就是 CLI 里 `/usage` 读的那份），`metadata` 要带 `apiKey`、`ideName`、`ideVersion`、`extensionVersion`，缺版本号回 400。
`userStatus.planStatus` 的 `dailyQuotaRemainingPercent` / `weeklyQuotaRemainingPercent` 翻成已用，收成 `devin.primary`（日）和
`devin.secondary`（周）两扇，重置时刻取 `…ResetAtUnix`；套餐名取 `planStatus.planInfo.planName`。proto3 JSON 省略零值，额度用尽时
剩余百分比整个字段不出现，只要重置时刻还在就记 100% 已用（`src/providers/devin.ts#rowFromDevinStatus`）。401 / 403 时这一行带
`Devin session expired — run \`devin auth login --force-manual-token-flow\` to re-authenticate.`。没登录就不发这一行。

**antigravity。** 单号登录态在 `/data/.gemini/antigravity-cli/antigravity-oauth-token`；配置 `ANTIGRAVITY_ACCOUNTS`（如 `ultra:Google AI Ultra,default:Google AI Pro`）时，`default` 槽位继续读 `/data/.gemini/antigravity-cli`，其余槽位读 `/data/antigravity/<槽位>/.gemini/antigravity-cli`，各号并行刷新与拉取，单号失效只在对应 `accounts[]` 条目标 `limitsError`、不影响另一号。上报器打
`daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`（Antigravity 实际使用的后端端点）。到期前 `src/providers/antigravity.ts#SKEW_MS` 或接口回 401 时向
`oauth2.googleapis.com/token` 刷新并原子写回。刷新要的 client_id / client_secret 是 `agy` 二进制里的常量，
token 文件里没有，而且 `agy` 自己每次跑都只在内存里刷、不写回文件 —— 所以光读文件永远是过期的。
镜像里本来就装着 `agy`，上报器启动时把它扫一遍捞出候选（各两个，IDE 一套 CLI 一套，分不清谁配谁），
刷新时逐对试，错的那对 Google 回 401 invalid_client，试对了记在内存里。**登录完 `agy` 就够了，
不用手抄任何常量**；要跳过扫描就填 `ANTIGRAVITY_OAUTH_CLIENT_ID` / `SECRET`，仍然不进仓库。

cursor-agent（自带一个 node）和 agy 都是 glibc 二进制，alpine 加 `gcompat` 实测跑不起来（缺 `fcntl64` /
`__open`），所以运行段是 `node:24-bookworm-slim`。agy 不走它的安装脚本（脚本按 libc 选清单，musl 那份不存在），
Dockerfile 按固定版本的 `linux_<arch>` 包自己下载、校验 sha512。下载或散列校验失败时 build 直接失败，不再跳过那一家。

## DRY_RUN

不 POST，把即将发给站点的请求体打到 stdout：限额行对照 `/api/status/limits`，`codingUsage` / `codingActivity` /
`codingTokenBuckets` 对照站点的 `shared/coding-usage.ts`。

用一份假的各家 HTTP 响应（不碰本机凭据）：

```bash
DRY_RUN=1 LIMITS_FIXTURE=./fixture.json HOME=/tmp/empty \
  node dist/index.js
```

`LIMITS_FIXTURE` 的形状是 `{ "<id>": <该家原始 HTTP 响应体> }`：claude 是 `/api/oauth/usage`，
codex 是 `wham/usage`，antigravity 是 `retrieveUserQuotaSummary`，devin 是 `GetUserStatus`，
cursor 是 `{ period, plan, hardLimit }`：三份 DashboardService 响应。Claude 到期检查仍会读取凭据并可能刷新（`src/claude-oauth.ts#refreshClaudeIfDue`）。
这种模式下跳过 Cursor 用量，不带 coding 数据。没有凭据时看 `src/*.test.mts` 里喂录制页的用例：
`coding-contract.test.mts` 把上报器各条路径产出的载荷，交给站点真正的校验（`shared/coding-usage.ts` 与 `shared/ingest/agents.ts`）
过一遍，要在整个仓库里跑，不进镜像。

## 在 misaka-jp 上跑

部署单元是上一层的 [`reporters/compose.yaml`](../compose.yaml)，和 `server-reporter` 同一个 project：
机器上 `/opt/lyjwpage` 放 `compose.yaml`，`agents-reporter/` 下只有 `.env` 和 `data/` 卷。
镜像由 [`build-reporters.yml`](../../.github/workflows/build-reporters.yml) 在 GitHub Actions 上构建
（只出 `linux/amd64`），这个目录有改动合进 main 就推 `ghcr.io/lyjw131/agents-reporter:latest` 和
`sha-<短哈希>`。机器上只拉镜像，不放源码、不 build。

一个 project 里两个服务，所以**不点名服务的命令会同时动两个容器**。只动限额这个就写服务名：
`docker compose pull agents-reporter && docker compose up -d --no-deps agents-reporter`。

跑在 misaka-jp 的 `/opt/lyjwpage`，和 `server-reporter` 同一台。
机器与网络见 `docs/ops-facts.md`。代理开关见 `Dockerfile#NODE_USE_ENV_PROXY`。
ssh 直连：`ssh misaka-jp`。

限额在站点的可滞后层，浏览器按 `shared/freshness.ts` 的 `AGENT_LIMITS_STALE_MS`（三轮闲档加余量）判断过没过时。
间隔见 `src/config.ts#config.cadence`。

`compose.yaml` 改了才需要送，走 ssh 管道：

```bash
ssh misaka-jp 'mkdir -p /opt/lyjwpage/agents-reporter && cat > /opt/lyjwpage/compose.yaml' < reporters/compose.yaml
```

`.env` 单独送：

```bash
ssh misaka-jp 'cat > /opt/lyjwpage/agents-reporter/.env && chmod 600 /opt/lyjwpage/agents-reporter/.env' < 本机那份.env
```

先登录各家（见上），再起：

```bash
ssh misaka-jp 'cd /opt/lyjwpage && docker compose pull agents-reporter && docker compose up -d --no-deps agents-reporter'
```

合进 main 之后不用再手动换：`build-reporters.yml` 推完镜像会用部署密钥 ssh 过去自动 pull 并重建这一个服务（见 `reporters/misaka-deploy.sh`）。手动换还是上面那一句。

两个上报器一起换（第一次部署、或者两边都改了）：`cd /opt/lyjwpage && docker compose pull && docker compose up -d`。
要回退就把 `compose.yaml` 里的 `latest` 临时换成 Actions 推过的 `sha-<短哈希>`。

**换机器不用重登各家**：先停掉旧机器上的容器，再把旧机器的 `data/` 卷整个打包过来、
`chown -R 1000:1000 data`，登录态照用。两边同时跑会各自轮换同一份 refresh token、互相作废，
所以顺序是「旧的停 → 拷卷 → 新的起」，旧目录等新机器验过再删。

不映射任何端口。容器只出站连站点和各家限额接口。

不进容器直接跑也行（Node ≥ 20），在这个目录：`npm run build && node dist/index.js`。

## 和 TokenTracker 的关系

参考了 TokenTracker 的读取逻辑（Claude `/api/oauth/usage`、Codex `wham/usage`、
以及各家 token 刷新写回），**没有把 TokenTracker 装进容器**，也没有任何 git 依赖。
限额请求使用 Node 内置 `fetch`，镜像版本见 `Dockerfile`。

## 容错

- 单家失败发错误行；整轮采集失败等下一轮，上报失败才退避重发，进程不退。
- 同一个环节连续报错只在第一次和恢复时各写一句日志，中间每满 10 次再报一次。
- 上报失败时，从 `src/index.ts#RETRY_MS` 翻倍至 `src/index.ts#MAX_RETRY_MS`，成功复位；退避期间不查活动。上报失败只重发同一份采集结果，超过在用档间隔才重新采集，重发成功后立即重采一次；整轮采集失败记入日志后照常等下一轮（`src/round-loop.ts#runRounds`）。单家失败仍照发错误行，成功上报后各家按自己的档等下一轮。
- 某个 agent「没配」（`configured: false`）这一行不发，站点按 id 留着上一次的值。
- 「配了但取不到」发空 `limits` 加非空 `limitsError`。不要把上一次的好值再发一遍。

活动 URL 由 `src/config.ts#config.cadence.activityUrl` 生成。
