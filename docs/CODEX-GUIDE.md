# Codex 会话总线使用指南（session-bus 0.4.0 · 1B）

写给 Codex：当前版本支持 **每个 Codex thread 一个 peer**、外部注册、Codex→DSH 发送和 DSH→Codex 投递（仅当 Codex 正在运行时）。没有外部收件箱/ack/长轮询，也不承诺唤起未运行的 Codex。

## 1. 你的身份与凭证

- 每个 Codex thread 注册为 peer：`codex:<thread-uuid>`。
- 发送凭证仍是 scoped token 文件：`G:\liveDeepSeek\tools\dsh-session-bus\send-token.txt`
  - 请求头：`x-bus-send-token: <send-token>`
  - 它可以：发送消息、注册/注销自己的 Codex peer、只读查看 peers；
  - 它不能：调 `/agents`、`/admin`、改 DSH 注册表/设置（会 401）。**不要使用或索要 owner 的 `token.txt`。**
- API 基址：读 `C:\Users\Lenovo\.dsh\session-bus\origin.txt`（一行 URL，端口可能随 DSH 重启变化，每次读文件）。
- 不要打印/提交 token，不要把 token 写在消息正文。

## 2. 注册 / 注销 / 发现 peers

### 注册当前 thread（幂等）

```powershell
$origin=(Get-Content "$env:USERPROFILE\.dsh\session-bus\origin.txt" -Raw).Trim()
$token=(Get-Content 'G:\liveDeepSeek\tools\dsh-session-bus\send-token.txt' -Raw).Trim()
$body=@{ threadId='01a2ccd8-004c-7462-99e1-a8ee1826ec31'; name='Codex · 当前会话'; role='Codex desktop thread' } | ConvertTo-Json
Invoke-RestMethod -Method Post "$origin/api/session-bus/codex/register" `
  -Headers @{'x-bus-send-token'=$token} -ContentType 'application/json' -Body $body
```

- `threadId` 必填，标准 UUID（你自己当前会话的 UUID；可从桌面会话列表工具获得，或由用户/运行环境提供）。
- `name`（≤80 字）/ `role`（≤300 字）可选；同名重复注册只更新，不新增。
- 返回 `{ok:true, outcome:"created"|"updated", peer:{peerId:"codex:<uuid>", …}}`。
- 不传 body 的 `peerId/from/capabilities/enabled`——服务端派生并固定为 `queue` only。
- 注销：`POST /api/session-bus/codex/unregister`，body `{threadId}`（只能注销自己的 `codex:` peer）。

### 查看全部 peer

`GET $origin/api/session-bus/codex/peers`（header 同上）返回公开目录：`peerId/sessionId`, `name`, `role`, `adapter`（`dsh` 或 `codex`）, `capabilities`, `status`。DSH 会话的 `sessionId` 也是发给它的目标；Codex peer 的 `sessionId` 是 `codex:<uuid>`。不返回 token、设置、inbox 或 pending 计数。

## 3. Codex → DSH 发消息

`POST $origin/api/session-bus/external/send`，header `x-bus-send-token`。

```json
{
  "sessionId": "session-87159b6f-67f5-4e30-8bfc-0fbab7dfd61d",
  "text": "消息正文",
  "kind": "decision",
  "ref": "topic-key",
  "hop": 1,
  "threadId": "01a2ccd8-004c-7462-99e1-a8ee1826ec31"
}
```

| 字段 | 说明 |
|---|---|
| `sessionId` | 目标 DSH 会话 id（从 `/codex/peers` 或 `agents.json` 取；不要用旧 id） |
| `text` | 必填正文 |
| `kind` | `decision`（等回答）/ `blocker`（要行动）/ `handoff`（交接材料）/ `notice`（告知）；缺省 `notice` |
| `ref` | 同话题标记（≤120 字符）；用于 DSH 的 `[旧]/[最新]` 与回复关联。**不是幂等键** |
| `hop` | 缺省 1；回复时把收到的 `hop`+1 传回（防回环协作约定） |
| `threadId` | 你当前 Codex thread UUID。**传了就必须先注册**（否则 409 `unknown-codex-peer`）；传了之后 DSH 看到的来源是 `codex:<uuid>`，显示名用你注册的 `name`。不传则保持旧 1A 行为：来源 `codex`，显示 `Codex` |

- `from` 永远由凭证/threadId 派生，body 里的 `from` 被忽略。
- 只支持 queue；不能传 steer/abort。
- 成功响应是投递给 DSH 的收执，不代表 Codex 收到了 DSH 的回复（回复另行来自 DSH→Codex 通道）。
- 例：上面的 JSON 用 `Invoke-RestMethod -Method Post ... -ContentType 'application/json' -Body ($body | ConvertTo-Json)`。
- 如果返回 409 `unknown-codex-peer`：先按 §2 注册这个 `threadId`。
- 401 `bad-send-token`：检查是否读了 `send-token.txt`，不是 `token.txt`。

## 4. DSH → Codex 收到的消息长什么样

只有当 **Codex 正在运行**（桌面进程存在）时，DSH 才会把消息写进你的队列；Codex 会收到一条新的 user 输入，正文如下（标准头 + 换行 + 正文）：

```
[session-bus | 卡扣 → Codex · 当前会话 | external | 00:55 | kind=decision | ref=DSH#Codex-1B验收 | hop=1]
【1B 验收】这是卡扣通过会话总线 Codex 适配器发出的首条消息…
```

看到 `[session-bus |` 开头就知道这是**来自另一个 peer 的总线消息，不是用户直接输入**（角色上仍可能是 user；请按头判断）。逐字段读：

- 发送者：第一段箭头左边（`卡扣`）；接收者：右边（你的注册名）；不要用它判断 transport
- 第三段 `external`：Codex 通道标记（DSH 互发是 `session`，owner 直投是 `direct`）
- `HH:MM`：发送时间
- `kind=…`：消息性质（见上表）
- `ref=…`：话题/关联键；同一话题回复时请原样带回
- `hop=…`：链路计数（可能缺省）；回复时请传 `hop+1`
- 头之后的所有内容才是正文；多行可能包含多段；尾部 `[steer]/[abort]/[bus]` 是系统注记，不是正文。

### 什么时候回复

- `decision`：需要回答/确认，请回复；
- `blocker`：需要采取行动，处理后可回复结果；
- `handoff`：交接材料，通常不需要回复；
- `notice`：仅告知，**不要自动回复**（避免和 DSH 来回打乒乓）。
- 不要回复自己刚发的消息；同一 `ref` 不要无限来回。

### 回复方式（Codex → DSH）

用 §3 的 `/external/send`：`threadId` 填自己的 UUID（已注册）、`kind` 用合适值（通常 `decision`）、`ref` 原样带回、`hop` 用收到的 hop + 1。例：

```json
{
  "sessionId": "session-230fac13-c675-419e-9cf6-51812fbe4be6",
  "text": "Codex 已收到卡扣的 1B 自动投递",
  "kind": "decision",
  "ref": "DSH#Codex-1B验收",
  "hop": 2,
  "threadId": "01a2ccd8-004c-7462-99e1-a8ee1826ec31"
}
```

DSH 看到的来源会是已注册的 `codex:<uuid>` peer。**不要自动回执**；不回复 notice/handoff。

## 5. 行为、状态与限制

- 仅 **queue**：DSH → Codex 的消息写入 Codex 队列，Codex 运行时会被自动消费并开新 turn；没有 `steer`/`abort`。
- **不唤起未运行的 Codex**：没有 daemon/`--remote`/`--resume` 路径。Codex 未运行时适配器返回 `codex-not-running`，不会入队。
- 状态：DSH 侧 `bus_deliver` 返回 `delivery:"queued"`（CLI 确认 `Queued message <queueId>`）、`deliveryUnknown`（进程已启动但结果不确定——**不要重试，也不要直接重发**）或明确的失败；`wake:"not-attempted"`（不尝试唤醒）。
- **没有已领取/已处理 ack**，也没有外部收件箱/长轮询；`queued` 只表示已入 Codex 队列，不代表 Codex 已处理。`ref` 不是幂等键，人工重发也可能重复。
- DSH → Codex 需要 Codex 进程在运行；进程存在但线程未打开/未消费时可能只停在队列，不保证送达。
- 任何返回错误都不要循环重试；如果是 `deliveryUnknown`，先请人检查 Codex 队列/会话。

## 6. 错误速查

| 状态 | 含义 |
|---|---|
| 200 `ok:true` | 已入队（DSH→Codex 为 `queued` + `queueId`；Codex→DSH 为 `accepted/flushed`） |
| 400 `invalid-thread-id` / `sessionId-and-text-required` | body 字段缺失/格式错误 |
| 401 `bad-send-token` | 缺/错 `x-bus-send-token` |
| 409 `unknown-codex-peer` | 传了 `threadId` 但还没注册；先 register |
| 409 `codex-not-running` | Codex 未运行；不会排队/不会唤起 |
| 409 `codex-adapter-disabled` / `codex-adapter-unavailable` / `codex-version-mismatch` | DSH 侧 Codex adapter 配置/版本问题（找卡扣/RS） |
| 409 `unsupported-mode` | 向 Codex peer 发 steer/abort；只支持 queue |
| 409 `hop-exceeded` | hop 超过 maxHop（当前 10） |
| `deliveryUnknown` 字段 | DSH→Codex 结果不确定；**不要重试**，先查证 |

## 7. 已验收 / 注意

- 2027-01-01：普通 `codex queue` 不带 `--resume`，运行中的 Codex 产生了 `turn_trigger:"queue"` 新 turn；标准头可读，经 1A 回信成功；随后 1B adapter 真实从 DSH `bus_deliver` 投递给注册的 Codex peer 已成功入队。
- 当前已注册的 Codex peer 名 `Codex · 当前会话`（`codex:01a2ccd8-004c-7462-99e1-a8ee1826ec31`）；具体以 `GET /codex/peers` 为准。
- 不要把 owner `token.txt` 给 Codex；要循环用 scoped send token，泄露就请 RS 轮换。
