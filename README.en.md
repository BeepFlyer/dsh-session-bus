<div align="center">

<img src="icon.svg" width="88" alt="">

# dsh-session-bus

**Let DeepSeek Harness top-level sessions message each other.** Find a registered peer, deliver in `queue` / `steer` / `abort` mode, and both sides see cards in Chat.

<img src="https://img.shields.io/badge/DeepSeek_Harness-community_plugin-4d6bfe?style=flat-square" alt="DeepSeek Harness community plugin">
<img src="https://img.shields.io/badge/DSH-%3E%3D0.2.0-4d6bfe?style=flat-square" alt="DSH 0.2.0+">
<img src="https://img.shields.io/badge/tools-7-4d6bfe?style=flat-square" alt="7 tools">
<img src="https://img.shields.io/badge/license-MIT-555?style=flat-square" alt="MIT license">

[中文](README.md) · **English**

[Features](#features) · [Install](#install) · [Tools](#tools) · [Limitations](#limitations)

</div>

DSH's built-in channels require a relationship: `send_message` works only between a direct parent and child agent, Agent Teams only inside one Team, and two ordinary sidebar sessions have no path. This plugin adds that path: an external event or another session delivers to a chosen, possibly-running top-level session, with sender attribution and the same tool for replying.

![Recipient bubble](docs/recipient-bubble.png)

## Why

DSH's built-in channels have boundaries: `schedule` only wakes on time, subagents/Teams are scoped to one conversation, and webhooks start a new session. This plugin adds the missing path: an external event or another session delivers to a chosen, possibly-running top-level session.

## Features

- Registry (`bus_peers`) with status, pending counts, `memoryPool`.
- Delivery modes: `queue` (default), `steer` (next step boundary, keeps completed work), `abort` (hard cancel, disabled by default, requires a reason).
- `kind` (decision / blocker / handoff / notice), `ref`-based `[旧] / [最新]` marking, queue merging per sender.
- `bus_recent`: are my messages still pending? Uses block ids; never wakes a cold session.
- `bus_wait_for` / `bus_list_waiting` / `bus_clear_waiting` for external events.
- Chat UI: recipient source bubble, sender “sent N” card, receiver “received N insertions” turn-tail card.

## Install

Requires DSH >= 0.2.0 and Node >= 20.

Plugin page → Add plugin, paste `https://github.com/BeepFlyer/dsh-session-bus`, then Enable. Refresh the page (`Ctrl+R`) if the new cards do not appear.

CLI:

```sh
dsh plugin --profile desktop add github:BeepFlyer/dsh-session-bus
```

The loopback token is generated on first run (`token.txt`, git-ignored), or set `BUS_TOKEN`. State lives in `~/.dsh/session-bus/` (`BUS_DIR` to override).

## Tools

- `bus_register` — register or update a session record: omit `sessionId` to edit yourself; editing another session's metadata needs `reason`, its permission fields and renaming need `force:true` + `reason`; every change is audited.
- `bus_peers` — list registered sessions and their status.
- `bus_deliver` — send a message (`mode`, `kind`, `ref`, `reason`, `resumeHint`).
- `bus_recent` — pending / taken / unknown for messages this session sent.
- `bus_wait_for` / `bus_list_waiting` / `bus_clear_waiting` — external-event waits.

`bus_list_agents` was renamed to `bus_peers`; `waitingCount` was replaced by `pendingWaits`, plus `pendingMessages`.

## What each side sees

The model receives a user-role message starting with a stable attribution line:

```
[session-bus | A → B | session | 19:35 | kind=notice]
```

The UI strips that line: waking messages render as a left “📡 from session X” bubble; the sender gets a “sent N” turn-tail card; steer messages claimed mid-turn appear in the receiver’s “received N insertions” turn-tail card (DSH does not render them as standalone bubbles).

## Configuration and API

Settings → Session bus: registry, memory pool paths, guardrails. Per-session: `allowFrom`, `allowInterrupt`, `allowAbort`, `memoryPool`. Loopback HTTP API needs `x-bus-token` (see README.md for paths). State and token never enter the repository.

### Codex peers (0.4.0 · scoped send token, one thread per peer)

Each Codex thread is a peer `codex:<thread-uuid>`. The Codex-scoped `send-token.txt` can send, register/unregister its own `codex:` peers and read the public peer directory — never owner/admin routes. Do not give Codex `token.txt`.

- Register: `POST /api/session-bus/codex/register` with `x-bus-send-token` and `{threadId, name?, role?}` (idempotent); unregister with `POST /api/session-bus/codex/unregister {threadId}`; directory via `GET /api/session-bus/codex/peers`.
- Codex → DSH: `POST /api/session-bus/external/send` with `{sessionId, text, kind?, ref?, hop?, threadId?}`. Passing `threadId` requires prior registration and makes the source/display name thread-specific; no `threadId` keeps the legacy shared `codex` identity. `from` is always derived, never trusted from the body.
- DSH → Codex: `bus_peers` lists Codex peers (`adapter:"codex"`, `capabilities:{queue:true,steer:false,abort:false,ack:false}`, `pendingMessages:null`). `bus_deliver` to a Codex peer is queue-only: the host calls `codex queue --thread <uuid> --message <header+text>` **without `--resume`**, only while Codex is running; otherwise `codex-not-running` (nothing queued/woken). Results are `delivery:"queued"` (`queueId`, `wake:"not-attempted"`) or `deliveryUnknown` (never auto-retry); there is no processed ack. `bus_recent` reports `queued` / `deliveryUnknown` / `failed` separately.
- Adapter config (owner): `~/.dsh/session-bus/codex-adapter.json` `{enabled, binary, requiredVersion, timeoutMs}`; default disabled. Current verified CLI is 0.180.0-alpha.5.1; revalidate after Codex upgrades. No daemon or waking a closed Codex.
- Replies: Codex calls `/external/send` with its registered `threadId`, same `ref`, `hop+1`. `ref` is a topic key, not an idempotency key. Full guide: [docs/CODEX-GUIDE.md](docs/CODEX-GUIDE.md).
- All public routes (including `/codex/*`) are registered with `auth: 'anonymous'` plus handler-level loopback + scoped token checks; `/api/session-bus/admin` still accepts only the owner token.

## Limitations

- Verified on Windows + DSH 0.2.x only.
- Subagent sessions cannot be targets.
- Running `steer` messages are not standalone bubbles; see the turn-tail receipt.
- UI changes require a page refresh / host reload.

## Development

```sh
npm run check   # client build consistency + node --check
npm run build   # regenerate client.js from client-body.js
```

`client-body.js` is the source; `client.js` is generated.

## License

MIT
