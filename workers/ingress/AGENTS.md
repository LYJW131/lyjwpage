# workers/ingress（上报入口）

外部上报器的唯一入口，无状态，没有 secret。人读的说明与回执表在 `README.md`，这里只写不变量、坑和须成对修改的文件。

## 不变量

- 回执是对上报器的契约：状态码、正文和检查顺序逐字保持（表见 `README.md#回执`）。改回执要同步所有上报器对状态码的处理（`reporters/`、Mac Hub、iPhone Hub、Home Assistant）。
- 校验与收敛（prepare）只在 `shared/ingest/`，仅本 Worker 打包其实现；`workers/core` 只 `import type`。命令形状变了要同时改 `workers/core/src/stores/`，上线顺序是 `workers/core` 先、这里后；`StateCore` 契约只加不改（`shared/state-core.ts`）。
- 一封上报按数据层拆开的顺序：采集 Worker 补全「正在听」→ 状态核心（实时）→ D1 归档 → KV 可滞后层 → 凭据 KV。补全调不通只记 warn、原样提交，不挡上报；状态核心拒收时后三步都不做、回 400；唯一例外是 iPhone 训练收下、圆环被拒（见 `README.md#拆分`）。归档排在可滞后层之前，按自然键幂等，失败只记日志、不让上报器重发。
- 不问状态核心 `ready()`：请求体不是 JSON 或校验不过直接回 400，好报文直接提交。大小按实际读到的字节限制（`shared/storage-contract.ts#STORAGE_MAX_BYTES`），不信 `Content-Length`，超限也是 400。
- 鉴权两层：Access 在边缘核对 service token，`src/access-auth.ts` 再验 JWT 的签名、受众、签发方与时效；只许写 `workers/ingress/wrangler.toml#ACCESS_CLIENTS` 里登记的来源，越权 403。不接受 Bearer 密钥。本地测试钥匙只在签发方是 `src/access-auth.ts#DEV_ACCESS_ISSUER` 时才被认。
- 预览与非生产分支构建关闭：`CORE` 指向生产 `core`，预览版收下的上报会直接写进生产状态；`[previews.vars]` 里的 `PREVIEW_WORKER` 是最后一道闸，预览版本只会拒收。
- 自定义域名 `ingest.homepage.lyjw.llc` 只写在本目录的 `wrangler.toml`（一个域名只写在一份配置）：Workers Builds 里 `wrangler deploy` 会直接接管挂在别的 Worker 上的自定义域名。
- OTLP 路由（`/api/ingest/agents/otlp`）只认 JSON（可 gzip），要专属权限 `ingest:agents-otlp`、`ingest:mac-otlp` 或 `ingest:omarchy-otlp`，按凭据持有的那个分来源（`src/worker.ts#OTLP_SOURCES`），不看 payload 自报的属性；`ingest:agents` 不能写它。Claude Code 遥测的环境变量只配在云端环境设置里，不进仓库、不配在 Mac（Mac 由 ccusage 统计）；Omarchy 那台机器没有 ccusage，在本机配，用 Omarchy 那把 token（`README.md#claude-codeomarchy`）；Mac 上的 Devin CLI 用 Mac 那把 token 直接推（`README.md#devin-climac`）。
- 播放事件路由（`/api/ingest/mac/otlp`、`/api/ingest/omarchy/otlp`）收那台机器上音乐播放器（Ringo）发的 OTLP/HTTP 日志，protobuf 与 JSON 都认（可 gzip），用那台机器的那把 token，权限 `ingest:mac-otlp` / `ingest:omarchy-otlp`（`src/worker.ts#PLAYER_OTLP_PATHS`）。收敛在 `shared/ingest/player.ts`，之后和别的来源同一套拆分：补全 → 状态核心的播放器那一格 → D1 `listening_events` 逐条归档。
- 重置卡路由（`/api/ingest/agents/cards`）只写可滞后层 KV 的独立键、不经状态核心，权限 `ingest:agents-cards` 只给云端那把；拿它写不了限额；限额上报里认出用了卡时，`src/lag-ingest.ts` 在同一个键里划掉一张（`README.md#重置卡张数`）。
- Quest 路由（`/api/ingest/quest`）不再走 HTTP POST 与 `prepareIngest`：只接受 `GET` + `Upgrade: websocket` + `ingest:quest`（预览 403、非 GET 405、非升级 426），鉴权后剥离所有客户端头与查询参数，经 `env.CORE.fetch(new Request("https://core/quest", { headers: { Upgrade: "websocket" } }))` 直达私有 `StateCore.fetch`；`shared/ingest/quest.ts#PreparedQuestReport` 仅留给 core 内部提交。同权限（`ingest:quest`）的私有曲库包路由 `/api/ingest/quest/packs/*` 读写独立 R2 桶 `BEATSABER_PACKS`（`lyjw-beatsaber`），同样拒绝预览 Worker，详见 `README.md#quest-实时游戏状态`。

## 新增来源要一起做

1. `shared/ingest/` 里写 prepare，登记进 `shared/ingest/prepare.ts#INGEST_SOURCES`，并让状态核心（`workers/core/src/stores/`）能提交它的命令。
2. Zero Trust 控制台新建 service token、加进「lyjwpage ingest」策略，把 client id 与权限 `ingest:<来源>` 登记进 `workers/ingress/wrangler.toml#ACCESS_CLIENTS`（规则见根 `AGENTS.md`「API 命名与跨端契约」）。
3. 补单测，更新 `README.md` 的端点表与鉴权说明，控制台侧的事实记进 `docs/ops-facts.md`。

## 本地开发与验证

- 本地没有 Access：先 `node scripts/dev-access.mjs init`，把它打印的 `ACCESS_DEV_JWKS=` 填进本目录的 `.dev.vars`（不是 core 那份），推送时带 `node scripts/dev-access.mjs header` 打出的 `Cf-Access-Jwt-Assertion` 头（10 分钟有效）。`pnpm dev:worker`（仓库根）会把 `/api/ingest/*` 与 `/api/internal/*` 转到这里。
- 验证：`pnpm --dir workers/ingress typecheck`、`pnpm --dir workers/ingress test`、`node scripts/verify-core-worker.mjs`（经 Service Binding 打隔离的 core，从上报验到公开读取与推送）。
