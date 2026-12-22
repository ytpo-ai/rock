# @ytpo-ai/rock-llm-relay

Rock ConnectorClient 的 LLM 内网转发端点（D-034）。外部工具（Codex/Pi）把 base_url 指向 Rock 本地端点（每 bot 独立路径），Rock 解析 agent bot、注入溯源、转发云端 LLM Proxy，并流式透传回外部工具。入站请求用本地 relay key 鉴权，出站用 connector key 鉴权，两段凭据隔离。

## 用途

把外部工具的 LLM 调用从「直连云端」改为「经 Rock 中转」，使 LLM 链路也带认领溯源，云端可做认领校验，且 AgentApiKey 不再暴露给每个本地工具。

```yaml
- id: llm-relay
  name: '@ytpo-ai/rock-llm-relay'
  config:
    host: 127.0.0.1
    port: 4090
    cloudBaseUrl: http://127.0.0.1:3000
    connectorClientId: rock-employee-a
    keyPath: ../.rock/relay-key.json
```

外部工具 base_url 配置为 `http://127.0.0.1:4090/v1/bots/{agentBotId}`，并携带 `Authorization: Bearer <relay-key>`（本地 key 由 Rock 启动时生成并持久化到 `keyPath`，供 `ctx.rockLlmRelay.getFacts()` 读取）。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` | `127.0.0.1` | 回环监听地址 |
| `port` | `4090` | 回环监听端口 |
| `cloudBaseUrl` | — | 云端 LLM Proxy origin（追加 `/v1/bots/{agentBotId}<path-suffix>`） |
| `connectorClientId` | — | Rock 实例身份 |
| `keyPath` | `../.rock/relay-key.json` | 本地 relay key 的持久化 JSON 文件 |
| `projectTokenTtlMs` | 86400000 | 项目 token 有效期（24h） |
| `projectTokenSkewMs` | 300000 | 时间戳允许的时钟偏差（5min） |
| `projectTokenScanMessages` | 30 | 扫描会话前多少条消息查找 token 标记（含前导 skill/系统上下文与 bot 工具调用轮次） |
| `projectTokenGraceRequests` | 7 | 有身份 skill 的项目 bot 未出示 token 时允许的请求次数 |

## 鉴权

- **入站**：外部工具 → Rock relay，必须携带 `Authorization: Bearer <本地 relay key>`；缺失/不符返回 401。本地 key 在 `keyPath` 首次缺失时生成（`sk-rock-<hex>`）并原子持久化，重启复用。
- **出站**：Rock relay → Seagull，仍用 `rockOnboarding` 的 connector key 作为 `Authorization: Bearer`，与本地 key 无关。

## 项目 token 门禁

项目专属 bot（`seagullIdentity` 认领带 `projectId`）必须让会话上下文携带由项目 `bot.authKey` 签名的标记，relay 校验通过后才转发：

```
[SEAGULL-BOT-AUTH v1 project=<projectId> bot=<no> agentName=<agentName> agentSessionId=<sessionId> ts=0 sig=<hex>]
```

- 标记由 `seagull-bot-token --bot <no> --session-id <id> [--agent-name <name>]` 在项目工作目录生成；`--session-id` 必填，签名是 `HMAC-SHA256(botAuthKey, "<projectId>|<botNo>|<agentName>|<sessionId>|0")`。`ts=0` 固定，同一会话重复生成得到同一个 marker；校验端把 `ts=0` 视为无时间戳（不过期），旧版带真实时间戳的 marker 仍按 TTL 校验。
- 会话 id 必填：`agentSessionId` 为空或缺失的 token 校验失败（401 `project_token_invalid`）。
- relay 扫描 `system`/`messages`/`input`（chat-completions、Anthropic、responses，含文本与工具结果）前 N 条消息，校验 project 的 key 可读（`.seagull/project.json` 优先、云端同步 key 兜底）、HMAC、`token.bot` 等于路由 bot、时间戳在 TTL（含时钟偏差）内。
- 项目 bot 无 token 且上下文无身份 skill → 立即拒绝（401 `project_token_required`）；有身份 skill → 最多宽限 `projectTokenGraceRequests` 次请求，超限仍无有效 token 则拒绝。
- 全局 bot 无 token 放行；带 token 时同样校验，通过后转发 header `x-seagull-project-id` 声明工作项目。项目 bot 校验通过后同样声明该 header。
- `seagull_register_bot_session` 注册成功时返回稳定的 `[x-rock-session-id=<id>]`、`botSessionAuth` 标记与「压缩上下文时保留此次工具调用输入输出」的提示；该 id 对应的 session-info 会同时写入，供后续 LLM 请求直接复用鉴权结果。
- 校验成功按 `(agentBotId, sessionId)` 缓存，同一会话后续请求不再重复校验。拒绝响应是 OpenAI/Anthropic 兼容错误体，并记一条带 `error` 的转发日志。key 不可读 / 无效 / 过期 / 归属不符返回 401 `project_token_invalid`。

## 路由与溯源

- 路由：`POST /v1/bots/{agentBotId}/chat/completions`（`{agentBotId}` 来自 base_url 路径）。
- 注入 header：`x-seagull-agent-bot-id` / `x-seagull-employee-id`（查 seagull-identity 认领）/ `x-seagull-connector-client-id` / `x-seagull-relayed: true` / `x-seagull-project-id`（项目 token 校验通过时）。
- **会话头透传**：入站 `x-rock-session-id`（Rock/DSH 会话 id）/ `x-session-id` / `x-conversation-id`（外部工具会话 id）原样转发到云端，供 Seagull 按会话归并 LLM 调用。
- **请求指纹兜底**：执行器未携带任何会话头时，relay 用「首条 user message + 请求模型」的 sha256 作为会话指纹，派生会话 id（`rock-relay-{UUID}`）并缓存「指纹 → 会话 id」，转发时注入 `x-rock-session-id`。同一会话的首条 message/模型不变 → hash 稳定 → 云端 `llm_logs` 可按会话归并。
- **上下文字段优先**：若请求上下文带有 `[x-rock-session-id=<id>]` 且该 id 的 session-info 属于路由 bot 与其项目，relay 直接沿用该会话 id（位于请求头与指纹派生之前），避免上下文压缩更换首条消息后派生新会话。
- **首条工具调用二级匹配**：请求历史里带了首条工具调用后，relay 把调用（`id`/`name`/`input`）序列化后 sha256 做二级 key，按「首条消息+模型 hash + 首条工具调用 hash」匹配；提取覆盖三种协议：Anthropic `content[].tool_use`、OpenAI responses `input[].function_call`（`call_id`，`arguments` 解析为 input）、chat-completions `assistant.tool_calls[]`。工具调用 id 是随机的，两个同输入会话几乎不会相同，所以有工具调用后不再依赖消息数。
- **新会话判别（尚无工具调用时）**：会话还没有工具调用时，按水位 = 最近请求消息数 + 响应新增的 assistant 消息（relay 不解析响应，按 1 条估算）；消息数低于水位说明相同输入起了新会话，`generation + 1` 换新 id。限制：上下文压缩导致消息数回落时会被误判为新会话（有首条工具调用后由工具调用 hash 兜住）。
- **模型强制**：无论入站请求体里的 `model` 是什么，转发前都替换为 `seagull-relay`，使 Seagull 始终按 bot 绑定模型路由，忽略外部工具传入的模型（不触发 `allowOverride`）。

## 服务暴露

- `ctx.rockLlmRelay.getFacts()` → `{ host, port, baseUrl, apiKey }`，供 `rock-bot-manager` 等插件读取并组装 DSH 模型 API 填写清单。
- `ctx.rockLlmRelay.recentLogs()` — 内存环内最近的转发记录，newest first。
- `ctx.rockLlmRelay.logPage(offset, limit, botId?)` / `logCount(botId?)` — 覆盖落盘完整历史的一页与该范围内的总数；`botId` 省略表示不过滤。
- `ctx.rockLlmRelay.logBotIds()` — 历史中出现过的 agent bot id。
- 日志落盘在 `logPath`（默认 `../.rock/llm-relay-logs.jsonl`），由 `@ytpo-ai/rock-log-store` 的 `RotatingJsonlLog` 管理：1MB 滚动、保留 10 个分片、500 条内存环。

## Known Limitations and Deferred Work

- 转发记录**不含 usage / token / 缓存字段**：`record()` 在拿到上游 status 后立即落盘，且响应是逐块字节透传、不解析 SSE，因此拿不到 `usage`。需要 token 口径时读 `@ytpo-ai/rock-cloud-llm-adapter` 的请求日志（adapter 自己解析 SSE）或云端 `llm_logs`；给 relay 补 token 需要改造响应管道做旁路嗅探并重排记录时机。
- 仅处理 `chat/completions` 路径后缀（`wire_api = chat`）；`responses` API 路径后续扩展。
- 云端认领校验（`seat_claims[agentId]==employeeId`）依赖 REQ-002 `seat_claims`，本插件只注入溯源。
- 多一跳 + Rock 单点（127.0.0.1 回环，延迟可忽略）。
- 本地 key 明文落盘（与 `connector-key.json` 一致），不写入日志。
- `SessionBinding` 为内存态；relay 重启后由持久化的 `relay-session-info.json` 恢复会话校验结果。同一会话校验成功后，key 轮换要等该 info 条目失效或会话重建才重新生效。
