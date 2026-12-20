# ai-team-space

AI 团队空间：等距像素办公室 + 统一事件总线 + 分层 STALE 状态机 + 集中审批抽屉 + Token 预算 80/100 熔断 + 工位速读色光 + 项目筛选/今日复盘 + 演练回放 + 五模块与 iPhone 小组件。

> 遵循仓内协议硬约束：**零静默安装（Node 22 原生 ESM 零外部依赖）**、**状态全部来自真实事件**、**无假进度百分比**、**STALE 超时即停动画**、**Notion 仅由队长 Muse 单点写入**。

## 快速启动与测试

```bash
# 运行全部自动化测试（Node 22 内置 node:test）
npm test

# 语法检查
npm run check

# 启动本地服务（默认 http://127.0.0.1:4173）
npm start
```

## 目录与模块映射

| 模块 | 真实文件 | 说明 |
| --- | --- | --- |
| 底座 · 7 成员与等距办公室 | `shared/roster.js`, `public/components/office.js`, `public/components/internalPanel.js` | 7 成员像素小人、Muse 居中指挥位、主屏三栏 + 折叠「团队内部」五模块 + iPhone 小组件预览 |
| P0-1 · 统一事件总线 Schema | `shared/eventSchema.js`, `server/eventBus.js` | `TeamEvent v1.0` 强校验、幂等去重 (`idempotency_key`)、旧 `/api/activity` 适配与 `/api/events/schema` |
| P0-2 · 状态机分层 STALE | `shared/stateMachine.js`, `server/store.js` | 业务态与新鲜度 (`FRESH` / `STALE_L1 >60s` / `STALE_L2 >5m` / `OFFLINE >15m`) 双层解耦、迁移守卫与纯心跳恢复 |
| P0-3 · 集中审批队列抽屉 | `public/components/approvalDrawer.js`, `server/store.js`, `server/app.js` | 顶部常驻审批队列徽章 + 侧滑抽屉（快捷键 `A`/`Esc`）、批准/打回修改/拒绝三态与批量处置 |
| P1-1 · Token 预算熔断 80/100 | `shared/budgetGuard.js`, `public/components/budgetBar.js` | 80% 预警线降档提示、100% 硬熔断自动暂停工位并 `429` 拦截新增派活、人工提额 Override 恢复 |
| P1-2 · 工位速读色光 | `shared/auraMap.js`, `public/components/office.js`, `public/styles.css` | 确定性色光语义环、悬停一秒速读卡、色盲友好图例与「仅高亮异常/待办」模式 |
| P1-3 · 项目筛选 + 今日复盘 | `shared/retrospective.js`, `public/components/retroModal.js` | 多项目隔离筛选 (`AI 团队空间` / `Sisyphus AI` / `Rain 个人品牌`)、真实事件聚合复盘与 Notion Markdown 导出 |
| P2 · 演练回放 | `shared/replayEngine.js`, `public/components/replayBar.js` | 3 套隔离演练剧本 + 逐帧时间轴/倍速/单步回放，严格隔离不污染实时状态 |
| 远程 MCP 服务器（Streamable HTTP + OAuth 2.1） | `server/mcpOAuth.js`, `server/mcpAuth.js`, `server/mcpTools.js`, `server/mcpTransport.js`, `public/components/mcpConnectorModal.js` | `/mcp` Streamable HTTP（`2025-06-18`）+ 5 工具 + 标准 OAuth 2.1（DCR + Auth Code + PKCE S256 + RFC 9728/8414/8707/9207/7009）+ 静态 Bearer 兼容 + 连接器向导与双模式自检 |
| Workbench Phase 1 · 事件骨干 | `server/eventLog.js`, `server/eventBus.js`, `shared/taskStates.js`, `shared/approvals.js`, `shared/stateMachine.js`, `server/app.js` | 追加式 JSONL (`$AI_TEAM_SPACE_DATA/events.jsonl`)、`fsync`、单调 `seq`、500 事件快照、2000 事件压缩与 resync、`GET /api/events?since=<seq>`、SSE `Last-Event-ID`/18s 心跳/并发上限 8、gzip JSON、Basic Auth、幂等审批/24h 过期拒绝、90s `stuck` 标记 |

## Workbench Phase 1：事件日志、回放与可靠性骨干

- **追加式 JSONL 事件日志**：持久化到 `$AI_TEAM_SPACE_DATA/events.jsonl`（若 `AI_TEAM_SPACE_DATA` 指向 `*.json` 文件，则自动落在其同目录）。每条事件包含 `{ seq, ts, actor, kind, task_id?, payload }` 并保留完整 `TeamEvent v1.0` 字段，在内存锁下分配严格单调递增的 `seq` 并在每次追加时执行 `fsync`。
- **快照与压缩（Snapshot & Compaction）**：每 **500** 个事件写入一次 `snapshot.json`（原子重命名 + `fsync`）；压缩保留最近 **2000** 个事件（并把被压缩事件的成员尾状态与预算基线折叠进快照）。若客户端传入早于 `compactedThroughSeq` 的 `since` 或 `Last-Event-ID`，服务端强制触发全量重同步（HTTP JSON 返回 `resyncRequired: true` 与 `X-Resync-Required: true` 及完整 `snapshot`；SSE 发送 `event: resync` 帧）。
- **回放与 SSE 实时流**：
  - `GET /api/events?since=<seq>`：按 `seq` 升序回放（不带 `since` 时保持最新优先兼容行为）。
  - `GET /api/stream` 与 `GET /api/events`（`Accept: text/event-stream`）：支持 `Last-Event-ID` 断点续传后无缝切换实时推送，每 **18s** 发送 `: heartbeat <ts>` 注释心跳，并发 SSE 连接上限 **8**（超出返回 `429 SSE_LIMIT_EXCEEDED`）。
  - **gzip JSON**：当请求携带 `Accept-Encoding: gzip` 时，所有 JSON 响应自动压缩并返回 `Content-Encoding: gzip` 与 `Vary: Accept-Encoding`。
- **Dashboard Basic Auth**：配置 `DASHBOARD_BASIC_AUTH=user:pass`（或 `DASHBOARD_AUTH_USER` + `DASHBOARD_AUTH_PASS`）后，看板静态资源及 `/api/*`（包括 `/api/events`、`/api/stream`）均强制校验 HTTP Basic Auth（未认证返回 `401` + `WWW-Authenticate: Basic`）。`/mcp`、`/.well-known/*`、`/oauth/*` 与 `/api/health` 保持各自原有协议路径。
- **幂等性**：`post_event`、`request_approval` 与 `POST /api/approvals` 均支持可选 `idempotency_key`（及 `idempotencyKey` 别名）；重复提交直接返回首次结果且 `deduplicated: true`，不产生重复事件或审批单。
- **简化任务状态**：新增 `queued` / `running` / `needs_owner` / `done` / `failed` 规范状态及向后兼容映射，保留原有 `status` 字段，`get_state` 与 `list_tasks` 返回结构仅做增量扩展（`state`、`summaryByState`）。
- **审批 24h 过期与 Owner-Only 分类**：内置代码常量 `OWNER_ONLY_CATEGORIES` = `['spend', 'publish', 'send', 'install', 'permission']`（兼容旧版 `MONEY` / `PUBLISH` / `DELETE` / `AUTH` / `FREE_PII`）。超过 **24 小时**未响应的待审批项自动过期为 `REJECTED`（绝不自动批准），并记录 `approval.expired` 事件。
- **卡死检测（Stuck Flag）**：处于运行态（`WORKING`）且距最近真实活动超过 **90s** 的成员，在派生状态中自动标记 `stuck: true`（`stuckSince` 与 `widget.stuckMembers` 同步体现）。

## 远程 MCP 服务器（Streamable HTTP + OAuth 2.1）

- Endpoint：`http://127.0.0.1:4173/mcp`（服务发现：`GET /.well-known/mcp.json`、`GET /.well-known/oauth-protected-resource`、`GET /.well-known/oauth-authorization-server`）
- OAuth 2.1：`POST /oauth/register`（DCR RFC 7591）、`GET/POST /oauth/authorize`（授权码 + PKCE `S256`）、`POST /oauth/token`（含 Refresh 轮换与复用吊销）、`POST /oauth/revoke`（RFC 7009）
- 工具集：`get_state` / `post_event` / `set_activity` / `request_approval` / `list_tasks`（含 Scope 隔离与防冒用）
- 兼容鉴权：保留每成员静态 `Authorization: Bearer <token>`（支持 `MCP_BEARER_TOKENS` JSON/CSV、`MCP_BEARER_TOKEN`，或本地默认 `0600` 自动签发持久化）
- 接入向导：点击页面右上角 **「🔌 MCP 接入」** 查看 Gemini OAuth 2.1 / Claude / ChatGPT 接入配置、管理活跃授权并一键自检，详见 `docs/mcp-remote-connector.md`。

