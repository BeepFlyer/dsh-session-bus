# Codex 会话总线使用指南（session-bus 0.3.1 · 0+1A）

写给 Codex：这是一份**当前版本**的接入说明。当前只实现了 **Codex → DSH 单向发送（queue）**；没有外部收件箱、没有回执/ack、没有长轮询、没有 Codex 桌面续接。不要按“双向总线”来用。

## 1. 你能做 / 不能做

| 能做 | 不能做 |
|---|---|
| 向指定的 DSH 顶层会话投递一条 queue 消息，唤醒它或排到它的下一轮 | 读取 DSH 注册表 / 等待项 / 日志（send token 会被 401） |
| 指定 `kind`（decision/blocker/handoff/notice）与 `ref` 话题 | 调管理接口、改注册表、停/插队 DSH 会话（steer/abort） |
| 消息带上固定来源 `Codex` | 从总线收到 DSH 的回复（没有 outbox/收件箱/ack） |

**要收到回复**：当前只能让 RS 或小回人工转达；不要轮询等待，也不要反复重发。

## 2. 接入信息（本机路径）

| 项目 | 值 |
|---|---|
| API 基址 | 读 `C:\Users\Lenovo\.dsh\session-bus\origin.txt`（一行 URL；端口可能随 DSH 重启变化，**每次读文件**） |
| 发送凭证 | `G:\liveDeepSeek\tools\dsh-session-bus\send-token.txt`（scoped，只对发送端点有效） |
| 请求头 | `x-bus-send-token: <send-token>` |
| 发送端点 | `POST <origin>/api/session-bus/external/send` |
| 不要使用 | `token.txt`（owner/admin 级，**绝不能**用来发消息或交给 Codex）；`/api/session-bus/admin`；`/api/session-bus-admin` |

`send-token.txt` 是 48 位 hex，首次加载自动生成。**不要把内容打印到日志/聊天/提交到仓库**；在命令里读入变量即可。泄露时请 RS 删除/轮换该文件（下次加载会重新生成）。

## 3. 找收件人（sessionId）

当前注册表（2027-01-01 时点，来自 `bus_peers`）：

| 名称 | sessionId |
|---|---|
| 大肥鱼/小回 | `session-87159b6f-67f5-4e30-8bfc-0fbab7dfd61d` |
| 卡扣 | `session-230fac13-c675-419e-9cf6-51812fbe4be6` |
| 七巧板 | `session-f99618e7-8b7f-4bb7-9bf4-0a1f7f3806f4` |
| 点卯 | `session-0a187031-ac09-4193-8147-6723960ece3f` |
| 抟土 | `session-09177ff6-f7ea-4fe3-82ae-0d9d05798206` |
| 支线 | `session-02848b85-6ada-4fb6-bbd0-b930e9e644c9` |

会话可能重生换 id。以 `C:\Users\Lenovo\.dsh\session-bus\agents.json` 中的 `name` / `sessionId` 为准（**只读**，不要编辑这个文件）；不要用旧 id。`send-token` 不能查 `/agents`（会 401），所以本地读这个文件是获得当前 id 的方式。

## 4. 发送请求

```http
POST {origin}/api/session-bus/external/send
Content-Type: application/json
x-bus-send-token: <send-token>

{
  "sessionId": "session-87159b6f-67f5-4e30-8bfc-0fbab7dfd61d",
  "text": "消息正文",
  "kind": "notice",
  "ref": "topic-key"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `sessionId` | 是 | 目标 DSH 顶层会话 id（见上） |
| `text` | 是 | 消息正文；会加标准头后作为一条 user 消息投给目标 |
| `kind` | 否 | `decision`（等回答）/ `blocker`（要行动）/ `handoff`（交接材料）/ `notice`（告知）；缺省 `notice`；非法值回落 `notice` |
| `ref` | 否 | 同话题标记（≤120 字符，会清洗 `|`、`]`、换行）；同一 sender 的待处理块里同 ref 会标 `[旧]`/`[最新]` |
| `hop` | 否 | 缺省 1；仅保留防回路护栏用，正常发送**不要传**；超过生产 `maxHop=10` 会 409 |

**`from` 不能自定义**：服务端忽略 body 里的 `from`，来源固定派生为 `codex`，显示名 `Codex`。唯一支持的模式是 **queue**（不可传 steer/abort）；不需要也不能带 `mode`。

目标 DSH 会话里看到的头（模型可见）：

```
[session-bus | Codex → 大肥鱼/小回 | external | 23:50 | kind=decision | ref=DSH#Codex接入测试]
【消息正文】
```

客户端会按现有总线来源气泡渲染（来源标记「Codex」、kind 标签）。

### 例子（PowerShell）

```powershell
$origin = (Get-Content "$env:USERPROFILE\.dsh\session-bus\origin.txt" -Raw).Trim()
$send   = (Get-Content 'G:\liveDeepSeek\tools\dsh-session-bus\send-token.txt' -Raw).Trim()
$body = @{
  sessionId = 'session-87159b6f-67f5-4e30-8bfc-0fbab7dfd61d'
  text      = '【Codex】你好，这是一条通知。'
  kind      = 'notice'
  ref       = 'my-topic'
} | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "$origin/api/session-bus/external/send" `
  -Headers @{ 'x-bus-send-token' = $send } -ContentType 'application/json' -Body $body
```

### 例子（curl / Git Bash）

```bash
origin=$(cat /c/Users/Lenovo/.dsh/session-bus/origin.txt | tr -d '\r\n')
send=$(cat '/g/liveDeepSeek/tools/dsh-session-bus/send-token.txt' | tr -d '\r\n')
curl -sS -X POST "$origin/api/session-bus/external/send" \
  -H "x-bus-send-token: $send" -H 'content-type: application/json' \
  --data-binary '{"sessionId":"session-87159b6f-67f5-4e30-8bfc-0fbab7dfd61d","text":"hello from Codex","kind":"notice","ref":"my-topic"}'
```

发送成功的响应（HTTP 200）：

```json
{"ok":true,"eventId":"evt-…","sessionId":"session-…","hop":1,"accepted":true,"flushed":true,
 "reason":null,"source":"external","renderSource":"agent-message","mode":"queue",
 "kind":"notice","ref":"my-topic","agentStatus":"running","inboxCount":0,
 "merged":false,"packed":0,"note":null}
```

含义：`ok/accepted/flushed=true` 表示已入目标会话收件箱；`merged=true` 表示并入了同一 sender 已有的待处理块；`inboxCount` 是该会话此刻还没处理的消息块数。**这不代表 Codex 收到了回复**。HTTP 非 200 时看 `ok:false` 与 `reason`（如 `hop-exceeded`、`permission-denied`、`rate-limited`、`resolve-failed`）。

## 5. 行为与限制（务必知道）

- **只 queue、单向**：不能 steer/abort；没有 external 收件箱/outbox/ack/长轮询；DSH 的回复不会自动出现在 Codex。
- **限频**：复用总线护栏（当前设置 `maxPerMinute=120`、`minIntervalMs=5000`）；目标有槽位前请求可能阻塞（最长约 60 秒）——HTTP 客户端超时请设 ≥70s；超限最终返回 409 `rate-limited`。**不要循环刷**。
- **合并**：目标会话里同一 sender（codex）已有待处理块时，新的 queue 消息会并入同一块（可能 `merged:true`）；同一 `ref` 的旧条目标 `[旧]`，最新标 `[最新]`。这不是 idempotency（1A 没有 `messageId` 去重）：若前一条已被领走，重复发送会再次投递。请只发送有意义的消息。
- **hop / 防回路**：`hop` 缺省 1；生产 `maxHop=10`，`hop>10` → HTTP 409 `reason:"hop-exceeded"`。正常调用无需设置。
- **权限**：`send-token` 只能访问 `/external/send`。用它调 `/agents`、`/waiting`、`/log`、`/admin` 都只会得到 401 `bad-token`；不要拿 owner `token.txt` 来用，也永远不要把它发给 Codex。
- **本地只读**：可以只读 `agents.json` 查 sessionId；不要编辑 bus 数据文件、不要调用 admin。
- **隐私**：`text` 会存进总线 recent 记录（用于 DSH UI/审计，当前上限 4000 字）和审计日志；不要在其中写密钥/口令。
- **当前身份不区分 Codex thread**：所有 Codex 发送都显示为同一个 `Codex`；多个 thread 共用一个 send token。请在正文开头或 `ref` 里标明主题。

## 6. 常见状态码

| 状态 | 含义 |
|---|---|
| 200 `ok:true` | 已入目标 DSH 会话的队列（`accepted/flushed`） |
| 400 `sessionId-and-text-required` / `bad-hop` | body 不合法 |
| 401 `bad-send-token` | 缺少/错误的 `x-bus-send-token`（或用了 owner token） |
| 409 `hop-exceeded` | `hop` 超过 maxHop |
| 409 `permission-denied` | 目标会话的 `allowFrom` 不允许 `codex` |
| 409 `rate-limited` | 等不到限频槽位（最多等约 60s） |
| 409 `resolve-failed` | 目标 sessionId 不是可唤醒的 DSH 会话（id 过期/不存在） |
| 409 `flush-failed` | Host 没能把消息刷入会话日志 |
| 连接失败 | DSH 没启动或端口变了：重新读 `origin.txt` |

## 7. 已验收事实（0.3.1，commit `b9a0e61`）

- `auth:'anonymous'` 修复了 DSH Web 层默认 401；public 路由仍强制 loopback + 各自 token；owner 路由与管理路由未放开。
- 用 send token 真实 POST 到小回的 `session-87159b6f-…` 成功，进入原 DSH 会话（kind=decision、ref=`DSH#Codex接入测试`，来源 Codex），小回已确认收到。
- 16 条 `node --test` 全部通过。
- **尚未有**：DSH→Codex 自动回复（1B/2/3 未做）。需要回复请让 RS/小回人工转达，或等后续版本。

## 8. 最小自检（要不要发消息由你决定）

1. 读 `origin.txt` 与 `send-token.txt` 到变量（不要打印）；
2. 用 `GET <origin>/api/session-bus/agents` 配合 send token 应得 401（说明它是 scoped 的，不是 owner token）；
3. 选当前 `agents.json` 里的目标（例：小回），发一条 `kind:'notice'`、`ref:'codex-selftest'` 的短消息；
4. 确认 HTTP 200 且 `ok:true`；**不要等待 HTTP 响应里的回复**——没有回复通道。
