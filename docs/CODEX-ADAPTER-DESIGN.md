# session-bus · Codex 适配器（1B）设计文档

> 状态：**草案 v0.2（已按 2027-01-01 评审修订，待 RS 确认）**（只写文档，未改代码）
> 基线：`dsh-session-bus` v0.3.1（commit `e405116`，含 0+1A）
> RS 已定：**每个 Codex thread 一个 peer**；**支持外部注册**；Codex 应能方便地注册自己的某个会话。
> 评审处理：补充 `deliveryUnknown`、明确 `ref` 不是幂等键；**阶段 0 的最小续接实验通过前，自动唤起一律标为未确认/未支持，不启动 1B 适配器实现。**
> **2027-01-01 RS 补充：如果 Codex 没在运行，不需要唤起会话。** 因此 daemon/`--remote` 续接不再是 1B 的前置条件；1B 只做“Codex 正在运行时把消息投进去”。阶段 0 改为验证“运行中的 Codex 能否被 `codex queue` 消费并产生新 turn”，**不使用 `--resume`**。
> **2027-01-01 阶段 0 已通过**：运行中的 Codex + 不带 `--resume` 的普通 `codex queue` 产生了 `turn_trigger:"queue"` 新 turn，读到标准头并经 1A 回信；详见 §9.5。**1B 可进入实现。**

## 1. 目标与非目标

### 1.1 目标（1B）

- Codex 可以用现有 scoped 凭证**注册自己的一个 thread** 为一个总线 peer；重复注册幂等。
- DSH 会话用现有的 `bus_peers` / `bus_deliver` 就能看到、找到并给 Codex peer 发消息；模型只需要认识统一的 peer 语义，不需要知道 transport。
- DSH → Codex（仅当 Codex 正在运行）：桥把标准信封投进指定 Codex thread（`codex queue --thread <uuid> --message <信封>`，**不带 `--resume`**）；Codex 未运行时返回 `codex-not-running`，不排队、不调用 CLI、不尝试唤起。
- Codex → DSH：沿用 1A 的 `/api/session-bus/external/send`；新增可选 `threadId`，使消息来源是具体的 `codex:<thread-uuid>`，而不是旧的共用 `codex`。
- 给出 Codex 可读的协议格式与使用文档（如何注册、发、收、解析、回复）。

### 1.2 非目标（放到 1B 之后）

- 完整 external-peer 邮箱：ack/lease/长轮询/外部收件箱、持久 outbox、`已领取/已处理` 状态（老方案第 2 期）。
- Codex 的 `steer` / `abort`；Codex 新开 thread 或自动发现所有 thread。
- 自动启动 Codex daemon / `--remote` 续接 / 唤醒未运行的 Codex / 假设存在桌面注入 API。
- 跨 Codex thread 的全局回执；Codex 桌面端没有可用的外部注入接口时不做承诺。

## 2. 核心抽象

- **总线侧看到的对象是 peer**：`peerId` + 显示名 + 能力 + 适配器。DSH 会话与 Codex thread 都是 peer；模型只按 peer 名/ID 对话。
- **适配器知道 transport**：
  - `dsh` adapter：现有 `agents.json` + `resolveAgent` + inbox（行为完全不变）；
  - `codex` adapter：新 `peers.json` 记录 + `codex queue` 子进程。
- **来源须诚实**：Codex 发出的消息显示为来自 `codex:<thread-uuid>`（或旧 `codex`），不是 owner / user。
- **能力显式声明**：Codex peer `supportsQueue=true, supportsSteer=false, supportsAbort=false, supportsAck=false`；不能假装支持。

## 3. 数据模型

### 3.1 peerId

- DSH 会话：继续用原来的 `session-…` id（不改）。
- Codex thread：**`codex:<thread-uuid>`**（thread uuid 小写、标准 36 字符 UUID；非法格式拒绝）。显示名默认 `Codex · <name>` 或用户注册时的 `name`。
- `peerId` 由服务端从 `threadId` 派生；客户端不能自定义 `peerId` 或跨命名空间（不能注册 `session-…`、不能改 DSH agent）。

### 3.2 存储：`~/.dsh/session-bus/peers.json`（新文件）

`agents.json` **保持原样**，不混入外部 peer。`peers.json` 独立版本化文件：

```json
{
  "version": 1,
  "peers": [
    {
      "peerId": "codex:01a2ccd8-004c-7462-99e1-a8ee1826ec31",
      "adapter": "codex",
      "adapterRef": { "threadId": "01a2ccd8-004c-7462-99e1-a8ee1826ec31" },
      "name": "Codex · 当前会话",
      "role": "",
      "enabled": true,
      "capabilities": { "queue": true, "steer": false, "abort": false, "ack": false },
      "createdAt": "2027-01-01T00:35:00+08:00",
      "updatedAt": "2027-01-01T00:35:00+08:00"
    }
  ]
}
```

- 写入走现有 `withStoreLock`，保持原子写；默认上限（建议 64 个 Codex peer）、`name` ≤80 字、`role` ≤300 字。
- 1B 只支持 `adapter: "codex"`；未来别的 adapter 加文件结构即可，不改模型侧协议。
- 注册/注销写 `state/registry.jsonl` 审计（沿用现有审计文件，事件标注 `by:"codex"` / peerId / 字段 / 时间；不写任何 token）。

### 3.3 适配器配置（仅 owner 可改）

Codex CLI 二进制路径/版本属于**本机运维配置**，不接受外部注册写入：

- 建议放在 `settings.json` 的 `codexAdapter` 段（或独立 `codex-adapter.json`）：
  - `enabled: true|false`（默认 false，显式开启才允许投递）
  - `binary: "C:\\Users\\Lenovo\\AppData\\Local\\OpenAI\\Codex\\bin\\61932a3e1699bb65\\codex.exe"`（已验证的 0.180.0-alpha.5.1）
  - `requiredVersion: "0.180.0-alpha.5.1"`（`--version` 不匹配则拒绝投递，不自动换成默认旧 `codex.exe`）
  - `timeoutMs: 45000`（CLI 调用超时）
  - `maxPeers: 64`
- 这不是外部 peer 能改的字段；`codex` token 无权读写设置。
- 固定版本只适用于当前 alpha 环境。Codex 升级后必须重新验收 CLI 输出格式和续接行为；升级时由 owner 修改 `requiredVersion`，适配器不自动切换版本。

## 4. 外部注册 API

认证沿用 **Codex scoped send token**：header `x-bus-send-token: <send-token>`（1A 已发的 `send-token.txt`；不是 owner `token.txt`）。只接受 loopback；所有新路由仍需 `auth:'anonymous'` + handler 内 token 校验。**不开放匿名注册、不接受 owner 路由权限。**

### 4.1 `POST /api/session-bus/codex/register`

请求：

```json
{
  "threadId": "01a2ccd8-004c-7462-99e1-a8ee1826ec31",
  "name": "Codex · SkyWorld",
  "role": "Codex desktop session"
}
```

- `threadId` 必填、标准 UUID；`name`/`role` 可选。
- 服务端计算 `peerId = "codex:" + threadId.toLowerCase()`；忽略/拒绝 body 里的 `peerId`、`adapter`、`capabilities`、`from`、`enabled`（不让客户端伪造能力）。
- upsert：同 peerId 重复注册只更新 name/role/updatedAt，**不新增重复项**；返回 `{ok:true, outcome:"created"|"updated", peer:{...}}`。
- 注册本身**不发消息、不唤醒 thread**；只是让总线知道这个 peer 存在。
- 失败：缺/错 token 401；UUID 非法/字段超长 400；超过 peer 上限 409；限频 429（如每 token 每分钟 30 次，可调）。
- 注销：`POST /api/session-bus/codex/unregister` `{threadId}`（同样 scoped token，只能注销 `codex:` 自己的 peer）；owner/admin 仍可在设置/管理动作里禁用或删除任意 peer。

### 4.2 只读目录（建议纳入 1B）

`GET /api/session-bus/codex/peers`（header 同上）：

- 返回 DSH 会话 + Codex peer 的**公开元数据**：`peerId`, `name`, `role`, `knows`, `adapter`, `capabilities`, 状态（DSH live 状态；Codex 为 `external`/unknown）。不返回 settings、token、inbox 内容、pending counts。
- 目的：Codex 不需要读 `agents.json` 也能发现“小回/卡扣/七巧板”等并向其发送；与 `bus_peers` 语义一致（只是字段少些）。
- 如 RS 暂不想要这个读接口，可先不放；Codex 仍可只读 `agents.json` 获取 DSH id，但这会增加对 DSH 存储的耦合，建议放。

### 4.3 Codex 怎么知道自己的 threadId？

- 注册接口要求 Codex 传入自己的 thread UUID。**当前测试可以通过桌面会话列表工具识别当前 UUID**；但不能假定所有 Codex 运行环境都能自动取得（用户提供/环境/CLI 各不相同）。
- 指南会告诉 Codex：在需要时用自己的 thread UUID 调一次 register；不需要每次发送都注册。
- 未来如 Codex 暴露“当前 thread UUID”环境变量/命令，桥可在 helper 里自动填充；1B 不假设存在该接口。

## 5. 发送路径

### 5.1 Codex → DSH：扩展 `/api/session-bus/external/send`（向后兼容）

在 1A body 基础上新增可选字段 **`threadId`**：

```json
{ "sessionId": "session-…", "text": "…", "kind": "decision", "ref": "topic", "hop": 1, "threadId": "01a2ccd8-…" }
```

- 无 `threadId`：行为同 1A，来源 `codex`、显示名 `Codex`（兼容旧客户端/测试）。
- 有 `threadId`：必须已通过 `/codex/register` 注册（否则 409 `unknown-codex-peer`；防止拼错 UUID 显示成陌生 peer）；来源设为 `codex:<threadId>`，显示名取该 peer 的 `name`。
- `from` 永远由凭证/threadId 派生，body 的 `from` 忽略；`threadId` 也必须是合法 UUID，不能用来冒充 DSH session。
- `hop` 已支持（缺省 1）；DSH 侧 `maxHop` 限制继续生效。
- 其余校验/配额/合并规则不变；响应里可带 `fromPeerId` 与 `fromName` 便于调试。

### 5.2 DSH → Codex：`bus_deliver` 路由 + `codex queue` 适配器

**发现**：`bus_peers` 合并两类 peer：

- DSH peer：现有字段不变（`sessionId, name, role, knows, …, pendingWaits, pendingMessages, status`）。
- Codex peer：`sessionId: "codex:<uuid>"`（工具入参仍叫 `sessionId`，避免破坏现有 schema）、`name`, `role`, `knows: []`, `adapter:"codex"`, `capabilities:{queue:true,steer:false,abort:false,ack:false}`, `enabled`, `status:"external"`（unknown）；`pendingWaits:0`, `pendingMessages:null`（未知，**不要伪报 0**）；不加 memoryPool 等 DSH 专属字段。
- `bus_deliver` 工具描述补一句：目标可以是 DSH sessionId 或 Codex peer 的 `codex:<uuid>`；Codex 只支持 queue。

**投递分支**（在 `deliverOnce` 调 `resolveAgent` 之前）：

1. 校验 hop / `allowFrom`（Codex peer 的 allowFrom 默认 `["*"]`，可设白名单）/ 速率限制。**Codex 只有 `queue`**：收到 `steer`/`abort` 明确返回错误（例如 `unsupported-mode`，不静默当 queue，除非工具描述写明并返回 note；建议直接拒绝）。
2. 取适配器配置，检查 `enabled`、二进制存在、`--version` 匹配 `requiredVersion`（失败：`adapter-unavailable` / `adapter-version-mismatch`，不调用旧二进制）。
   - **运行状态门**：先确认 Codex 正在运行（本机可见 Codex 桌面进程：`ChatGPT.exe`（路径含 `OpenAI.Codex`）以及 Codex 的常驻 `codex.exe`；进程名/路径仅作为可替换的检测实现）。**Codex 未运行 → 立即返回 `codex-not-running`，不入队、不调 CLI、不尝试唤起**；如未来 Codex 侧提供更准确的 presence/心跳，可替换这个检测。
3. 构造统一信封文本（见 §6），用 `execFile(binary, ['queue','--thread',threadId,'--message',message])`，**不带 `--resume`**，参数数组、不经 shell、不拼字符串；`windowsHide:true`、超时、继承必要环境；不要记录 token。
4. 解析 CLI 输出与状态口径：
   - 退出 0 且出现 `Queued message <queueId> for thread <uuid>.` → `queued`（已确认入队）：记 `queueId`；不调用 `--resume`，所以不报告“已唤醒”，可带 `wake:"not-attempted"`（运行中的 Codex 是否消费并产生新 turn 由阶段 0 实测/验收确认）；
   - `--resume` 已从主路径移除；若未来可选配置仍尝试它并出现 `could not resume` 警告，只能记 `wake:"unconfirmed"`，**不能写成“已唤醒”**；
   - **`deliveryUnknown`**：进程已启动但结果不确定时（超时/被杀、CLI 崩溃、输出无法识别、退出非 0 但没有明确“未入队”证据等），必须返回 `status:"deliveryUnknown"`，并在 recent/audit 记为 `deliveryUnknown`；它**既不是成功也不是失败**，**不得自动重试**，也不要直接再发一次；需要人/模型先查 Codex 队列/会话再决定；
   - 只有**明确可判定**的失败才记 `failed`：启动前校验失败（配置关闭、二进制缺失、版本不符、UUID 非法、未注册 thread 等），或 CLI 明确报告未入队；
   - **不在适配器内自动重试**（避免重复投递）；`ref` 只是话题/关联标记，不是幂等键——人工/模型重发也可能产生重复消息，必须在结果和指南里写明。
5. 每 thread 串行化（host 内简单锁）避免并发 queue；现有 `reserveSlot` 限频仍生效（对方 peerId 计数）。
6. 记录 `recent.jsonl` / `deliveries.jsonl`：新增 `adapter:"codex"`, `adapterRef:{queueId}`, `wake:"unconfirmed"`, `resumeWarning` 摘要；`recent` 继续存 ≤4000 字供 DSH UI/审计。

**`bus_recent` 语义**：对 Codex peer，状态为 `queued`（CLI 已接收入队）、`deliveryUnknown`（结果不确定，禁止自动重试/先查证）或 `failed`（明确失败）；**不返回** DSH 的 `pending/taken/unknown` 语义，也不承诺 `processed`。工具返回或描述里明确这是 adapter 状态。

**`ref` 的定位**：`ref` 只用于同话题关联与 DSH 队列里的 `[旧]/[最新]` 标记，**不是幂等键**；1B 没有 messageId 去重。保留“不自动重试”的设计，同时明确人工重发也可能重复，需由发送方自行确认后再发。

**现有 DSH↔DSH 路径不变**：只有目标在 `peers.json` 且 `adapter:"codex"` 才走适配器；其他仍走 `resolveAgent`/inbox。

## 6. 统一消息信封（模型可见格式）

DSH 会话收到（1A 现有格式，加 `hop` 可选字段）：

```
[session-bus | 卡扣 → Codex · SkyWorld | external | 00:35 | kind=decision | ref=skyworld/bus | hop=1]
正文…
```

Codex thread 收到（由适配器把以下文本放进 `--message`，适配器负责加头，不把裸正文塞给 Codex）：

```
[session-bus | 卡扣 → Codex · SkyWorld | external | 00:35 | kind=decision | ref=skyworld/bus | hop=1]
正文…
```

- 第三段沿用 `external` 作为 Codex 通道标记（DSH 的 `session`/owner 的 `direct` 保留）；**模型只按 `kind/ref` 理解语义，不按第三段判断对方类型**。
- `hop` 作为可选字段写进头（新 1B 起）；它只是**协作约定**，不能保证所有模型回复都正确递增（不能把它当强安全边界）；`parseBusHeader` 当前忽略未知字段，不需改解析即可兼容。
- 回复规则（指南 + 工具描述）：
  - `decision` 需要回答；`blocker` 需要行动；`handoff` 交接材料、`notice` 仅告知；**notice/handoff 不自动回复**；
  - Codex 回复时调用 `/external/send`，带 `threadId`、`kind`、**相同的 `ref`**，并把收到的 `hop`+1 放进 `hop`（防回路）；DSH→Codex→DSH 的 hop 靠这条约定衔接；
  - 不回复自己发出的消息；同一 `ref` 不无休止来回；总线 `maxHop` 与限频是硬边界。
- **来源显示**：Codex peer 显示名默认 `name`（如 `Codex · SkyWorld`）；旧无 threadId 的消息仍显示 `Codex`。DSH 侧 `deliverOnce` 的 relay source 仍用 `agent-message`/`relay`，客户端现有来源气泡直接复用（header 里的发送者名会显示 peer 名）。

## 7. 认证、安全与边界

- **同一把 Codex scoped token**（`send-token.txt`）用于：`/external/send`（含 `threadId`）、`/codex/register`、`/codex/unregister`、可选只读 `/codex/peers`。它**不能**调 `/agents`、`/waiting`、`/log`、`/admin`（401），也不能写 DSH agents；owner `token.txt` 绝不交给 Codex。
- 注册只能写 `codex:` 命名空间，`peerId` 由服务端从 UUID 派生；`name/role` 长度限制和字符清洗；UUID 校验；不开放匿名；新路由 `auth:'anonymous'` 只是让 DSH Web 层放行，handler 自己的 loopback + scoped token 校验必须保留。
- 外部注册/投递限频（注册 429；投递复用 maxPerMinute/minIntervalMs）；所有写操作走 `withStoreLock` 原子写；不把 token 写日志/审计；不拼接 shell。
- 适配器只能执行 owner 配置的二进制和固定参数；`threadId` 必须通过 UUID 校验；消息文本作为单独 argv 元素传入，不经过 cmd.exe。
- Codex 的 CLI 调用可能把消息文本写进 Codex 队列/rollout（这是 Codex 自己的持久化）；bus 的 `recent.jsonl` 也会存正文 ≤4000 字。两者都是本机用户数据；提醒 Codex 不要在正文写密钥。
- 安全边界：Token 泄露者可以注册任意 UUID 的 `codex:` peer 并向 DSH 发消息（与 1A 发送能力同级），但不能读注册表/管理/以 DSH 身份发；需要时轮换 `send-token.txt`。

## 8. Codex 帮助文档改动（与 1B 一起交付）

更新 `docs/CODEX-GUIDE.md`，并新增/引用共享 `docs/PEER-MESSAGE-FORMAT.md`：

1. **注册**：如何用自己的 thread UUID 调 `POST /api/session-bus/codex/register`；重复调用幂等；注销；怎么列 peers。
2. **发消息**：`/external/send` body 新增 `threadId` 的用途；新示例（PowerShell/curl）；`threadId` 未注册时的错误。
3. **收消息与读格式**：`[session-bus | 发送者 → 接收者 | external | HH:MM | kind=… | ref=… | hop=…]` 逐字段解释；kind 的回复规则；`[旧]/[最新]`；`[steer]/[abort]/[bus]` 是系统注记；多段合并、正文可能在头之后。
4. **回复**：用 `/external/send` 带 `threadId` + 同 `ref` + `hop+1`；不要对 notice/handoff 自动回复；不要回复自己；不要自动回执；必要时由 RS 人工转达。
5. **限制**：只有 queue；无 ack/processed、无 inbox；Codex CLI warning 与 `wake:"unconfirmed"` 的含义；`codex queue` 是否真正续接以开新 turn 的证据为准，不凭退出码 0。

## 9. 测试与验收

### 9.1 单元测试（不碰真实 thread）

- 注册：合法 UUID → created；重复 → updated 不增加条目；非法 UUID/超长 name/缺 token/错 token/owner token → 401/400；send token 调 `/agents`、`/admin` 仍 401；注册不能写 DSH agent。
- `/external/send`：带已注册 `threadId` → source=`codex:<uuid>`、header 显示 name、忽略 body.from；未注册 threadId → 409；无 threadId → 兼容旧 `codex`。
- 适配器（mock runner）：参数数组精确、无 shell、版本不符拒绝、CLI queued 解析、resume warning → `wake:"unconfirmed"` 仍 200/ok 但带 warning、非 0/超时/无输出 → 失败、不重试。
- 路由：`bus_peers` 含 Codex peer + capabilities；`bus_deliver` queue 走 adapter 不调用 resolveAgent；steer/abort → 明确拒绝；hop > maxHop → 409；DSH↔DSH 原测试全过；`bus_recent` 对 Codex 返回 queued 而非 pending/taken。
- 回信/回路：Codex 通过 `/external/send` 带 threadId+ref 回到 DSH；hop 超限拒绝；通知类不自动回复由文档/测试校验。

### 9.2 实机验收（需要 RS 指定一次性测试 thread）

**仅有 `Queued message` 输出或退出码 0 不算验收通过。** 必须观察目标会话**实际产生一个新 turn**，并且由 Codex 经总线回信：

1. Codex 用 scoped token 注册 `codex:<测试 thread uuid>`；`bus_peers` 看到它，`/codex/peers` 看到全部 peer。
2. DSH 会话（例如卡扣）`bus_deliver` 到该 peer，文本带 `kind=decision, ref=…`；DSH 返回 `ok:true, accepted:true, queueId…`（或 `deliveryUnknown` → 不重试、先查证）。
3. **检查 Codex 目标会话的 rollout**：必须出现由该次 queue 触发的新 turn（`turn_attribution.turn_trigger:"queue"` 且时间/文本对得上），且该 turn 收到带标准头的消息（不是裸正文）；**不重试**；如有 `could not resume` 警告要记录并如实报告 `wake:"unconfirmed"`，不得宣称自动唤起成功。
4. Codex 用 1A `/external/send` 带 `threadId`、同 `ref`、`hop+1` 回复 → 原 DSH 会话收到，source/name 为 `codex:<thread uuid>`；验证无重复、无自动回环。
5. 注销/禁用该 peer 后 `bus_peers` 不再列；向它投递返回明确错误；原有 DSH↔DSH 行为、设置页、`bus_peers` 正常。

## 9.3 阶段 0（按 RS 新口径修订）：运行中 Codex 的 queue 投递实测

**不再验证 daemon/`--remote` 续接；不唤醒未运行的 Codex。** 只在 Codex 正在运行时验证普通 `codex queue` 能否被消费：

1. 确认 Codex 正在运行（本机有 `ChatGPT.exe`（路径含 `OpenAI.Codex`）/Codex 常驻进程），且目标 thread 在桌面会话列表中可见；记录时间与 UUID。
2. **只发一条**测试消息：`codex queue --thread <uuid> --message "<标准头 + 正文>"`，**不带 `--resume`**；不重试。
3. 观察：
   - CLI 输出是否有 `Queued message <queueId> for thread <uuid>.`；
   - 目标 thread 的 rollout 是否出现由该 queue 触发的**实际新 turn**（`turn_trigger:"queue"`），且时间/文本对得上；
   - Codex 是否读到标准头里的 `kind/ref`，并按约定经 `/external/send`（带 `threadId`、同 `ref`、`hop+1`）回信；
   - 退出码 0 / `Queued message` **单独不算成功**。
4. 判定：
   - **PASS**：观察到实际新 turn + 回信 → 启动 1B-1/2/3；
   - **FAIL**：运行中仍无法确认新 turn → 暂停自动投递承诺，先交付“注册 + 可观测入队（`queued`/`deliveryUnknown`）”能力，标 `wake:"not-attempted"`/未确认，不承诺双向自动通信；
   - **Codex 未运行**：适配器直接返回 `codex-not-running`，不排队、不调 CLI、不尝试唤醒。

**历史记录更正**：之前一次 `codex queue --resume` 命令退出 0，但输出 `could not resume ...` 警告；消息随后出现在用户输入中。按评审意见，这一观察**不足以确认自动唤起成功**——只记为“入队成功、续接未确认”，不得再引用为“实测成功”。

### 9.4 阶段 0 首轮尝试（2027-01-01，未发送测试消息）

- 只读检查：`codex app-server daemon version` → `failed to connect to ...\app-server-control.sock`（daemon 未运行）；本机 0.180.0-alpha.5.1 的 `codex queue --help` 说明 `--resume` 只是“尝试在 local daemon 或 `--remote` server 续接，失败仅 warning，仍退出 0”。
- 尝试 `codex app-server daemon start`（同一 0.180.0-alpha.5.1）→ 退出 1：
  `Error: this CLI has no complete local package; install a packaged Codex CLI or use the standalone installer`
- `codex doctor`：version `0.180.0-alpha.5.1`，install method `other`，`package root —`，`managed by npm/bun/pnpm: no`（说明当前哈希目录的二进制是 standalone 形式，缺完整 local package）。
- 默认 PATH 旁 `codex.exe` 为 0.130.0-alpha.5，其 `app-server` 没有 `daemon` 子命令，不能拿它的 daemon 代替。
- **未发送任何 queue 消息**。该结果只说明 daemon 路径不可用；按 RS 2027-01-01 新口径（Codex 未运行不要求唤起），**daemon 不再是前置条件**。下一步按修订后的 §9.3 验证：Codex 运行中时，不带 `--resume` 的普通 `codex queue` 是否能被消费并产生新 turn。

### 9.5 阶段 0 第二轮：PASS（2027-01-01，普通 queue，无 `--resume`）

- **操作**：Codex 桌面端在运行。用 0.180.0-alpha.5.1 的 `codex.exe` 执行一次（不重试）：
  `codex queue --thread 01a2ccd8-004c-7462-99e1-a8ee1826ec31 --message "<标准头+正文>"`，不带 `--resume`。
- **CLI**：退出 0，输出 `Queued message 01a2cd02-64c4-78f3-9b61-56f183b2cca7 for thread …`，没有 `could not resume` 警告。
- **实际新 turn（rollout）**：本地时间 00:50:19.644（UTC 16:50:19.644Z）出现 `task_started`，`turn_attribution.turn_trigger:"queue"`，turn_id `01a2cd02-7357-7ac1-91fe-3c07b82de004`；同一秒的 user message 文本以
  `[session-bus | 卡扣 → Codex | external | 00:50 | kind=decision | ref=DSH#Codex续接实验2 | hop=1]` 开头并包含换行后的正文（**多行文本经 argv 正常送达**）。
- **Codex 反应**：turn 中推理到 00:52:00；明确表示「看到了标准头和实验 2 正文」，随后按约定回信；00:52:13 `task_complete`。
- **回信**：`listRecent from=codex` 在 00:52:07 记录到 `to=卡扣, kind=decision, ref=DSH#Codex续接实验2, text='Codex 已收到卡扣的 queue 投递（实验2）'`；Codex 称 `accepted=true, flushed=true`。
- **结论**：**PASS**——运行中的 Codex 会被普通 `codex queue` 消费并产生新 turn，标准头可读，经 1A 的往返链路成立；无需 daemon/`--remote`。仍未验证/不需要验证：Codex 未运行时的唤起（按 RS 口径不做）；独立 daemon `--resume` 路径（已不采用）。

## 10. 实施拆分与工作量（1B 最小版）

**实施顺序（按 RS 2027-01-01 口径调整）**：不等待 daemon/`--remote`；阶段 0 只验证“Codex 正在运行时，普通 `codex queue` 是否被消费并产生新 turn”。通过后启动 1B 实现；若失败，先交付“注册 + 可观测入队（`queued`/`deliveryUnknown`）”能力，未运行时不排队。

| 阶段 | 内容 | 估时 |
|---|---|---:|
| **0（前置验证）** | 运行中 Codex 的普通 `codex queue` 投递实测（不带 `--resume`）：确认目标 thread 实际新 turn + Codex 回信 | 0.25–0.5 天 |
| 1B-1 | peers.json 存储 + 注册/注销 + 可选只读 `/codex/peers` + `/external/send` 的 `threadId`/来源派生 + `hop` 进入头 | 0.5–1 天 |
| 1B-2 | Codex adapter（binary/version/config、execFile、解析、warning、`deliveryUnknown`、并发锁、错误码）+ `deliverOnce`/`bus_peers`/`bus_recent` 分支 | 1–1.5 天 |
| 1B-3 | 指南/协议文档、单测、实机验收、版本/README、回滚验证 | 0.5–1 天 |

总计约 **2–3.5 天**（含阶段 0；不含完整 external mailbox）。

## 11. 待确认 / 风险清单

1. **Codex thread UUID 获取**：1B 注册 API 需要 Codex 自己知道当前 thread UUID。**本次可通过桌面会话列表工具识别当前 UUID**，但不能假定所有 Codex 运行环境都能自动取得；需 Codex 侧确认通用方式。
2. **二进制路径与版本**：已验证的是 `...\bin\61932a3e1699bb65\codex.exe`（0.180.0-alpha.5.1）；默认 `codex.exe` 是 0.130。固定版本适用于当前 alpha 环境；Codex 升级后需重新验收 queue 输出格式与消费行为，并由 owner 更新 `requiredVersion`/路径。
3. **`codex queue --message` 多行/长文本**：1A 的测试只验证了单行；实现前要验证标准头+换行+中文正文经 argv 是否能被 CLI 接受（若不行需改传参方式，不能静默截断）。
4. **不再要求 `--resume`/daemon**：只在 Codex 运行中用不带 `--resume` 的 `codex queue`；历史 `could not resume` 警告属于 daemon 路径，已不再是主路径。**此前消息出现在用户输入中，只能确认它到达了会话，不能证明 CLI 独立自动续接。** 阶段 0 需验证运行中 Codex 是否真正消费 queue 并产生新 turn；退出 0/`Queued message` 不是成功证明。`deliveryUnknown` 时不能当失败后重发。
5. **外部注册安全**：单个共享 send token 让持有者可注册任意合法 UUID 的 `codex:` peer；不授予 admin/DSH 写权限；是否还要为每个 thread 发单独 token，可后置。
6. **可选读接口**：是否纳入 `/codex/peers`（减少 Codex 读 `agents.json`）；建议纳入。
7. **回环提示**：`hop` 属于协作约定，不能保证所有模型回复都正确递增；不遵守时仅靠总线限频/maxHop + 人工规则，非强保证；完整 ack/防回路在 2 期。`ref` 也不是幂等键。
8. **“Codex 正在运行”的判定**：1B 先用本机进程存在做近似检测（`ChatGPT.exe`/Codex 常驻进程）；若进程在但目标 thread 未打开或 queue 不被消费，结果仍只是 `queued`/未确认，不能保证投递成功。若进程不在 → `codex-not-running`，不排队。后续可由 Codex 侧提供更准确的 presence 信号替换。
