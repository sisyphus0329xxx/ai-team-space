# 远程 MCP 服务器（Streamable HTTP）接入指南

`ai-team-space` 内置零外部依赖的远程 MCP 服务器（Node 22 原生 ESM），采用 **Streamable HTTP** 传输协议（支持 `2025-06-18` / `2025-03-26` / `2024-11-05`），通过每成员独立的 **Bearer Token** 鉴权，并支持在成员网页端（Claude 网页端 / ChatGPT 网页端 / 通用 MCP 客户端）通过「自定义连接器」接入。

## 1. 端点与协议

| 端点 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/mcp` | `POST` | `Authorization: Bearer <token>` | Streamable HTTP JSON-RPC 主入口（支持单条/批量、有状态 `Mcp-Session-Id` 或无状态、JSON 或 SSE 响应） |
| `/mcp` | `GET` | `Authorization: Bearer <token>` | SSE 实时推送流（事件总线新事件广播为 `notifications/message`，支持 `Last-Event-ID` 断线重连补发） |
| `/mcp` | `DELETE` | `Authorization: Bearer <token>` + `Mcp-Session-Id` | 主动销毁会话并关闭关联 SSE 流 |
| `/mcp` | `OPTIONS` | 无（CORS 预检） | 暴露 `Mcp-Session-Id`、`MCP-Protocol-Version`、`WWW-Authenticate` |
| `/.well-known/mcp.json` | `GET` | 公开（无密钥） | 机器可读服务发现元数据 |
| `/api/mcp/connectors` | `GET` | 本地管理视图 | 7 成员连接器脱敏状态（不泄露明文 Token）、调用计数与工具清单 |
| `/api/mcp/connectors/:memberId/reveal` | `POST` | 本地管理视图 | 查看指定成员专属 Token 及 Claude/ChatGPT/JSON/curl 接入配置 |
| `/api/mcp/connectors/:memberId/rotate` | `POST` | 本地管理视图 | 立即轮换该成员 Token，旧 Token（401）与旧会话（404）立即失效 |

## 2. 5 个标准 MCP 工具

| 工具名 | 权限 | 作用 |
| --- | --- | --- |
| `get_state` | 只读 | 读取实时快照（7 成员业务态 + 分层 STALE 新鲜度 + Token 预算 + 待拍板 + 小组件 + 最近事件） |
| `post_event` | 写入 | 向统一事件总线发布 `TeamEvent v1.0`（默认 `channel: "mcp_remote"`，强制校验 Schema、幂等去重、状态机守卫与 100% 预算熔断） |
| `set_activity` | 写入 | 通过兼容适配层快速更新成员状态与工作摘要（`memberId` 默认为当前 Token 对应成员） |
| `request_approval` | 写入 | 提交硬闸门审批（`MONEY` / `PUBLISH` / `DELETE` / `AUTH` / `FREE_PII`），自动将发起人切换为 `WAITING_APPROVAL` |
| `list_tasks` | 只读 | 查询任务台账，支持 `projectId`、`ownerId`（支持 `"ME"` 快捷指代当前成员）、`status`（`ALL`/`OPEN`/`IN_PROGRESS`/`WAITING_APPROVAL`/`DELIVERED`）、`search`、`limit` |

### 防冒用与协议硬规则

- **每成员独立身份**：非队长成员（除 `muse` 外）只能操作自己的 `memberId` / `actor_id` / `requesterId`；试图冒用他人身份会被 `403 FORBIDDEN_IMPERSONATION` 拦截。
- **Notion 单点写入门禁**：非队长成员发布 `inbox.committed` 会被 `403 FORBIDDEN_NOTION_WRITE` 拦截。
- **会话归属隔离**：持有 `muse` Token 也无法劫持或销毁 `claude` 的 `Mcp-Session-Id`（返回 `403`）。
- **Token 轮换即刻吊销**：轮换某成员 Token 会同步销毁该成员所有活跃 MCP 会话与 SSE 连接。

## 3. 环境变量（生产/公网部署）

```bash
# 监听地址与端口（反向代理部署时设为 0.0.0.0）
HOST=0.0.0.0
PORT=4173

# 对外公开 HTTPS 地址（用于生成连接器 URL 与 /.well-known/mcp.json）
MCP_PUBLIC_URL=https://space.example.com

# 显式指定成员 Bearer Token（JSON 或 comma-separated memberId:token）
# 显式设置后仅允许列表内的成员接入，不再自动生成其他成员 Token
MCP_BEARER_TOKENS='{"muse":"your-muse-token","claude":"your-claude-token","chatgpt":"your-chatgpt-token"}'

# 可选：仅给队长 Muse 发放单个 Token
# MCP_BEARER_TOKEN=your-single-captain-token

# 可选：CORS Origin 白名单（逗号分隔；未设置默认 *）
MCP_ALLOWED_ORIGINS=https://claude.ai,https://chatgpt.com

# 未显式设置 MCP_BEARER_TOKENS/TOKEN 时的本地自动生成凭证存储路径（文件权限 0600）
MCP_TOKENS_PATH=./data/mcp-tokens.json
```

## 4. 成员网页端自定义连接器接入步骤

启动服务后，点击页面右上角 **「🔌 MCP 接入」**（或在折叠区 **「团队内部」** 点击 **「打开成员网页端连接器向导」**）：

1. 在顶部输入框确认公网 HTTPS URL（例如 `https://space.example.com/mcp`）。
2. 选择目标成员（如 `Claude Free` 或 `ChatGPT Free`），点击 **「显示凭证」**。
3. 点击 **「⚡ 真实连通性自检」**，浏览器会真实执行 `initialize` → `notifications/initialized` → `tools/list` → `tools/call(get_state)` → `DELETE /mcp` 全链路验证。
4. 按标签页说明填入网页端：
   - **Claude 网页端**：`Settings` → `Connectors` → `Add custom connector` → 填入 URL 与 `Authorization: Bearer <token>`。
   - **ChatGPT 网页端**：`Settings` → `Apps & Connectors` → `Create Connector` → 选择 `Streamable HTTP` + `Bearer Token`。
   - **通用客户端 / curl**：直接复制 `mcpServers` JSON 或 `curl` 命令。
