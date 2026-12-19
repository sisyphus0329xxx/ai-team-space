# 远程 MCP 服务器（Streamable HTTP + OAuth 2.1）接入指南

`ai-team-space` 内置零外部依赖的远程 MCP 服务器（Node 22 原生 ESM），采用 **Streamable HTTP** 传输协议（支持 `2025-06-18` / `2025-03-26` / `2024-11-05`）。认证同时支持：

- **标准 OAuth 2.1（推荐 / Gemini 要求）**：RFC 9728 受保护资源元数据 + RFC 8414 授权服务器元数据 + **RFC 7591 动态客户端注册（DCR）** + **授权码模式 + PKCE S256** + RFC 8707 `resource` 绑定 + RFC 9207 `iss` 校验 + Refresh Token 轮换与复用检测 + RFC 7009 吊销。
- **静态 Bearer Token（向后兼容）**：保留每成员独立 `Authorization: Bearer <token>` 鉴权，兼容现有 Claude / ChatGPT / CLI / curl 接入。

## 1. 端点与协议

| 端点 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/mcp` | `POST` | OAuth Access Token 或静态 Bearer | Streamable HTTP JSON-RPC 主入口（未鉴权返回 `401` + `WWW-Authenticate: Bearer realm="...", resource_metadata="..."`） |
| `/mcp` | `GET` | OAuth Access Token 或静态 Bearer | SSE 实时推送流（支持 `Last-Event-ID` 断线重连补发） |
| `/mcp` | `DELETE` | OAuth Access Token 或静态 Bearer + `Mcp-Session-Id` | 主动销毁会话并关闭关联 SSE 流 |
| `/mcp` | `OPTIONS` | 无（CORS 预检） | 暴露 `Mcp-Session-Id`、`MCP-Protocol-Version`、`WWW-Authenticate` |
| `/.well-known/oauth-protected-resource`（及 `/mcp` 后缀） | `GET` | 公开 | **RFC 9728** Protected Resource Metadata（指向 `authorization_servers` 与 `resource`） |
| `/.well-known/oauth-authorization-server` | `GET` | 公开 | **RFC 8414** Authorization Server Metadata（声明 `S256`、`registration_endpoint`、`iss` 支持等） |
| `/oauth/register` | `POST` | 公开（或可选 `MCP_OAUTH_REGISTRATION_TOKEN`） | **RFC 7591** 动态客户端注册（DCR），支持 `none` / `client_secret_post` / `client_secret_basic` |
| `/oauth/authorize` | `GET` / `POST` | CSRF Cookie + 成员凭证确认 | 授权码同意页（绑定目标成员，校验成员 Token / 队长 Token / `MCP_OAUTH_APPROVAL_SECRET`；`Accept: application/json` 可供页面内自检使用） |
| `/oauth/token` | `POST` | PKCE `code_verifier` + 客户端认证 | `authorization_code` / `refresh_token` 换取与轮换 Token（返回 `Cache-Control: no-store`） |
| `/oauth/revoke` | `POST` | 客户端认证（如为机密客户端） | **RFC 7009** 主动吊销 Access Token / Refresh Token 并联动终止 MCP 会话 |
| `/.well-known/mcp.json` | `GET` | 公开（无密钥） | 机器可读服务发现元数据（声明 `methods: ["oauth2", "bearer"]`） |
| `/api/mcp/connectors` | `GET` | 本地管理视图 | 7 成员脱敏状态、工具清单、已注册 OAuth 客户端与活跃授权列表（不泄露任何明文密钥） |
| `/api/mcp/oauth/grants/:grantId/revoke` | `POST` | 本地管理视图 | 一键吊销指定 OAuth Grant，关联 Token 与活跃会话立即失效 |
| `/api/mcp/connectors/:memberId/reveal` | `POST` | 本地管理视图 | 查看指定成员专属静态 Token 及 Gemini / Claude / ChatGPT / JSON / curl 接入配置 |
| `/api/mcp/connectors/:memberId/rotate` | `POST` | 本地管理视图 | 立即轮换该成员静态 Token，同时吊销该成员关联的 OAuth Grant 与全部活跃会话 |

## 2. 安全特性（OAuth 2.1 与防冒用）

- **强制 PKCE S256**：拒绝缺失或 `plain` 的 `code_challenge_method`。
- **严格 Redirect URI 校验**：仅允许 `https://` 或回环 `http://`（`localhost` / `127.0.0.1` / `[::1]`），禁止 `#fragment`；`/oauth/authorize` 仅在精确匹配已注册 `redirect_uri` 时才执行 `302` 跳转，杜绝开放重定向。
- **一次性授权码与重放吊销**：授权码过期或二次使用即报错，重放已用授权码会立即吊销整条 Grant。
- **Refresh Token 轮换与复用检测**：每次刷新签发新 Refresh Token 并作废旧 Token；若检测到旧 Refresh Token 被复用，立即吊销整条 Grant 与活跃会话，且禁止刷新时 Scope 提权。
- **RFC 8707 资源受众校验与 RFC 9207 `iss`**：Token 与本服务 Canonical URI（`<baseUrl>/mcp`）绑定，授权响应附带 `iss` 参数防止混淆攻击。
- **最小权限 Scope 隔离**：
  - `get_state` / `list_tasks` 需 `mcp:read`
  - `post_event` / `set_activity` 需 `mcp:write` 或 `mcp:write_self`
  - `request_approval` 需 `mcp:approve_request` 或 `mcp:write`
  - 非队长成员即使申请 `mcp:sync_any` / `mcp:write` 也会被自动收敛至本人允许的 Scope 集合。
- **零明文持久化**：OAuth 状态文件（`MCP_OAUTH_PATH`）以 `0600` 权限原子写入，仅保存 `client_secret` / `access_token` / `refresh_token` 的 SHA-256 哈希。

## 3. 5 个标准 MCP 工具

| 工具名 | 权限 | 作用 |
| --- | --- | --- |
| `get_state` | 只读（`mcp:read`） | 读取实时快照（7 成员业务态 + 分层 STALE 新鲜度 + Token 预算 + 待拍板 + 小组件 + 最近事件） |
| `post_event` | 写入（`mcp:write` / `mcp:write_self`） | 向统一事件总线发布 `TeamEvent v1.0`（强制校验 Schema、幂等去重、状态机守卫与 100% 预算熔断） |
| `set_activity` | 写入（`mcp:write` / `mcp:write_self`） | 通过兼容适配层快速更新成员状态与工作摘要（`memberId` 默认为当前身份） |
| `request_approval` | 写入（`mcp:approve_request` / `mcp:write`） | 提交硬闸门审批（`MONEY` / `PUBLISH` / `DELETE` / `AUTH` / `FREE_PII`），自动将发起人切换为 `WAITING_APPROVAL` |
| `list_tasks` | 只读（`mcp:read`） | 查询任务台账，支持 `projectId`、`ownerId`（支持 `"ME"`）、`status`、`search`、`limit` |

## 4. 环境变量（生产/公网部署）

```bash
# 监听地址与端口（反向代理部署时设为 0.0.0.0）
HOST=0.0.0.0
PORT=4173

# 对外公开 HTTPS 地址（用于生成 OAuth issuer、discovery 元数据与连接器 URL）
MCP_PUBLIC_URL=https://space.example.com

# --- OAuth 2.1 配置 ---
# OAuth 状态持久化路径（文件权限 0600，仅存 SHA-256 哈希）
MCP_OAUTH_PATH=./data/mcp-oauth.json

# Access Token / Refresh Token TTL（秒，默认 3600 / 2592000）
MCP_OAUTH_ACCESS_TOKEN_TTL_SEC=3600
MCP_OAUTH_REFRESH_TOKEN_TTL_SEC=2592000

# 可选：保护 DCR (/oauth/register) 的初始访问令牌
# MCP_OAUTH_REGISTRATION_TOKEN=your-dcr-init-token

# 可选：授权同意页 (/oauth/authorize) 的管理员审批密钥（也可直接输入目标成员 Bearer Token）
# MCP_OAUTH_APPROVAL_SECRET=your-oauth-approval-secret

# 可选：允许的非回环 HTTPS redirect_uri 主机名白名单（逗号分隔）
# MCP_OAUTH_ALLOWED_REDIRECT_HOSTS=gemini.google.com,claude.ai,chatgpt.com

# 可选：预注册静态 OAuth 客户端 JSON 数组
# MCP_OAUTH_CLIENTS='[{"client_id":"static-gemini","client_secret":"...","redirect_uris":["https://gemini.google.com/oauth/callback"],"token_endpoint_auth_method":"client_secret_basic"}]'

# --- 静态 Bearer Token 兼容配置 ---
MCP_BEARER_TOKENS='{"muse":"your-muse-token","gemini":"your-gemini-token","claude":"your-claude-token"}'
# MCP_BEARER_TOKEN=your-single-captain-token
MCP_TOKENS_PATH=./data/mcp-tokens.json

# 可选：CORS Origin 白名单（逗号分隔；未设置默认 *）
MCP_ALLOWED_ORIGINS=https://gemini.google.com,https://claude.ai,https://chatgpt.com
```

## 5. 接入与自检步骤

启动服务后，点击页面右上角 **「🔌 MCP 接入」**（或折叠区 **「团队内部」** → **「打开成员网页端连接器向导」**）：

1. **Gemini / OAuth 2.1（推荐）**：
   - 将远程 MCP URL（例如 `https://space.example.com/mcp`）填入 Gemini 或标准 MCP 客户端。
   - 客户端会自动完成 RFC 9728 / RFC 8414 元数据发现、`/oauth/register` 动态注册、打开 `/oauth/authorize` 同意页绑定成员身份，并使用 PKCE `S256` 换取 Token。
   - 可在弹窗中直接点击 **「🔐 OAuth+PKCE 自检」**，在浏览器内真实跑通 Discovery → DCR → PKCE S256 → `/oauth/authorize` → `/oauth/token` → `/mcp` → `/oauth/revoke` 全链路。
   - 可在「活跃授权」表中随时点击 **「吊销授权」**。
2. **Claude / ChatGPT / 通用客户端（Bearer 兼容）**：
   - 切换至对应标签页，复制 `Authorization: Bearer <token>`、`mcpServers` JSON 或 `curl` 命令即可继续使用静态 Bearer 模式。
   - 点击 **「⚡ 真实连通性自检」** 可验证 Bearer 模式全链路。
