# agyssh

**English** · [中文](README.md)

A web UI and a Node.js gateway that drive the **unmodified** Google Antigravity CLI (`agy`) on a remote Linux box over SSH, speaking **ACP** (Agent Client Protocol). The agent's OAuth token never leaves the machine you logged in on.

```
browser (opencode-web style UI)
   │  WebSocket (JSON)
   ▼
gateway (Node.js + ssh2)
   │  one long-lived SSH connection, reused exec channels
   ▼
remote Linux: agy-runner (forced command)
   └─ agy acp --stdio      ← uses the remote, already-logged-in session
```

**Credentials never cross the wire.** The gateway never reads, copies or forwards an Antigravity OAuth token, and the browser never sees one.

> The terms basis and the guardrails that enforce it are in [`docs/COMPLIANCE.md`](docs/COMPLIANCE.md). **Read it before deploying.**

## Why this exists

Antigravity's terms let you wrap the *unmodified* harness with a third-party UI through its supported interfaces — ACP is named explicitly — as long as a human is driving the session. This project is exactly that: your browser, your account, the official binary, no proxying of the model API and no credential handling.

## Features

- **Native rendering, not a terminal.** ACP events become web parts: streaming output, collapsed reasoning with real durations, tool-call cards with input/output/diff, plan checklists, permission prompts, slash-command completion, and model / reasoning-effort / mode selectors.
- **Tool activity in the agent's own wording** — `Thought for 1m 16s`, `Ran 2 commands (+1 · …)`, `Edited 6 files (a.js, b.js, c.js, +3)`, `… 4 more actions (1 edit, 3 commands: 2 failed) …`.
- **Conversation list is a 1:1 copy of the agent's own `/resume` picker** — same rows, same order, nothing re-sorted. Only the picker's `CLI` tab is read; conversations created by the Antigravity app/IDE in other workspaces (the `Other` tab) are never listed, renamed or deleted.
- **Rename and delete through the agent itself.** Rename drives its TUI over SSH (`/resume` → `title:` filter → F2 → new title), because there is no CLI or ACP method for it; delete uses `agy conversations clean --yes <id>`; quota comes from `agy usage --json`. Every result is verified against the agent's own listing rather than trusting a screen.
- **Reading history starts no agent.** Opening a saved conversation replays the gateway's own transcript, so it is instant; the first message you send is what connects an `agy acp` process.
- **Bounded concurrency.** At most `sessions.maxLive` (default 3) agent processes stay alive; the least recently used one is evicted and the conversation stays on disk for `session/load` to bring back. A session a browser is attached to, or one mid-turn, is never evicted.
- **Terminal panel** — a real SSH PTY running the agent's native TUI for the current conversation, draggable, with copy/paste, font size and Esc-to-abort. The PTY dies with the gateway, so no orphan agent is left behind.
- **Login with an expiring session.** The access token is only accepted by `POST /api/login`; afterwards the browser carries an HMAC-signed HttpOnly cookie that stops working on its own after `server.sessionTtlHours` (default 24).
- **Reconnects and restarts.** Each session keeps a ring buffer of events, so a reconnect resumes by `seq` and unanswered permission requests are re-sent. A gateway restart can still resume a conversation.
- **SSH key lockdown.** The remote key can be pinned with `command=` in `authorized_keys` so it can only start `agy acp` — no shell, no port forwarding.

## Quick start

### 1. Install

```bash
npm install
```

> `ssh2` ships native modules. After a Node major upgrade run `npm rebuild ssh2 cpu-features`, otherwise the gateway segfaults at startup.

### 2. Prepare the remote box

The remote machine needs `agy` installed and already logged in. `remote/install-remote.sh` sets up the forced-command runner and the `authorized_keys` entry.

### 3. Configure

```bash
cp config.example.json config.json
chmod 600 config.json
```

Edit at least `server.host`, `server.authToken`, and the `ssh.*` block. A long random `authToken` is required whenever `server.host` is not loopback.

### 4. Run

```bash
npm start
# [agyssh] listening on http://<host>:8977
```

Open `http://<host>:8977/` in a browser. You are sent to the login page; paste `server.authToken`. The session lasts 24 hours, and the top bar has a **Log out** button.

## Configuration

| Key | Meaning |
|---|---|
| `server.host` / `port` | Listen address. **The gateway refuses to start on a non-loopback address without `authToken`** — sharing an entitlement across users is not allowed |
| `server.authToken` | Access token. Accepted **only** by `POST /api/login` |
| `server.sessionTtlHours` | Login session lifetime (default 24). Expired sessions get 401 on every API call and WebSocket |
| `ssh.mode` | `ssh` (production) or `local` (run `agy` on this machine, for development) |
| `ssh.hostFingerprint` | Pin the remote host key (SHA256 base64, `SHA256:` prefix allowed) |
| `ssh.useRunner` | `true` uses the remote forced-command script; `false` runs `cd <workdir> && agy acp --stdio` directly |
| `ssh.workdirRoot` | Root of the directories the agent may be pointed at; anything outside is rejected |
| `acp.authMethod` | `oauth-personal` / `gemini-api-key` / `agent-platform` |
| `acp.defaultThoughtLevel` | Reasoning effort for a brand new conversation (default `medium`). Saved conversations keep their own |
| `acp.autoApprove` | Auto-approve tool permissions. **Default false** — a human should approve |
| `sessions.maxLive` | Cap on live `agy acp` processes (default 3). Raising it makes the traffic look more like automation; **not recommended** |
| `compliance.maxPromptsPerMinute` | Per-session prompt rate limit, so the gateway cannot be used as an unattended driver |
| `compliance.auditLog` | Audit log path (default `data/audit.log`) |

## Authentication

1. `POST /api/login` with `{"token": "<server.authToken>"}` returns a signed `agyssh_session` cookie (`HttpOnly`, `SameSite=Strict`, `Max-Age` = `sessionTtlHours`).
2. Every API call and the WebSocket require that cookie. Once it expires, pages redirect to `/login.html`.
3. `POST /api/logout` clears it, and so does the **Log out** button in the top bar.
4. A legacy `/?token=…` link still works: the gateway trades it for a session and strips the token from the URL.

Sessions are stateless (HMAC keyed by a value derived from the access token), so they survive a gateway restart, and rotating `authToken` invalidates all of them at once. Logins, failures and logouts are written to the audit log.

## Security boundaries

- The gateway never reads, copies or forwards an Antigravity OAuth token; `agy` uses its own login on the remote host.
- The UI's file read/write proxy has a credential-path denylist, so the token cannot be fished out through the UI.
- Single user by construction: no registration, no multi-user, no invites. WebSocket upgrades are same-origin checked, and simultaneous browsers are capped by `compliance.maxConcurrentClients`.
- The remote SSH key can be locked to `agy acp` only (see `remote/agy-runner`).
- No endpoint accepts a prompt over HTTP: turns can only be started from an authenticated browser WebSocket.

## Compliance

Google Antigravity's Additional Terms §6 forbid using entitlements or credentials directly in third-party software, modifying or bypassing the runtime, repurposing the harness as a raw model proxy, and sharing or pooling entitlements — and they explicitly permit running the unmodified harness through its supported interfaces, "such as wrapping it with a third-party user interface (e.g., via agent client protocol)".

This project is that permitted case, and the code enforces three boundaries that keep it there:

1. **A human drives it.** Prompts can only come from an authenticated browser; there is no scheduler, queue, batch endpoint or scripting API.
2. **It is not a background worker.** Nothing generates prompts on your behalf; prompts are rate-limited and audited.
3. **It does not look like automation.** At most `sessions.maxLive` agent processes stay alive, and opening a conversation to read it starts none.

If you were ever suspended, the safest path is to authenticate with an API key or Vertex AI instead of a consumer subscription (`acp.authMethod: "gemini-api-key"` or `"agent-platform"`), which is governed by the Gemini API / Google Cloud terms rather than consumer OAuth. See [`docs/COMPLIANCE.md`](docs/COMPLIANCE.md) for the quoted terms and the code that maps to them.

## Local development

```bash
# run agy on this machine, no SSH involved
cat > config.json <<'EOF'
{
  "server": { "host": "127.0.0.1", "port": 8977 },
  "ssh": { "mode": "local", "workdirRoot": "/tmp/agywork", "defaultWorkdir": "/tmp/agywork" },
  "acp": { "agentBinary": "agy" }
}
EOF
mkdir -p /tmp/agywork && npm start

# end-to-end smoke test (drives the gateway the way a browser would)
node tools/e2e.mjs 8977 "reply with exactly: PONG"

# single-user guard: more browsers than the cap are refused with 429
node tools/test-single-user.mjs 8977 12
```

`tools/fake-agent.mjs` is a fake ACP agent used to deterministically exercise paths real `agy` does not always hit (permission requests, credential-path refusals).

## Known limitations

- Live sessions are managed by the `sessions.maxLive` LRU pool, but there is no idle-time reaper yet; `acp.idleTimeoutMs` is not wired up.
- The gateway's own transcript is authoritative and the agent's replayed context is dropped, so a conversation continued elsewhere (say, in the remote TUI) will not show the newer turns here.
- Text prompts only; ACP images, audio and embedded context are not wired up.
- `session/list`, `session/resume` and `session/fork` are declared by the agent but not exposed in the UI.
- The ACP `terminal` capability is deliberately not advertised, so `agy` runs commands with its own native tooling on the remote host.

## Third-party assets

| Path | Source | License |
|---|---|---|
| `web/vendor/xterm.js`, `xterm.css` | [xterm.js](https://xtermjs.org/) 5.5 | MIT |
| `web/vendor/addon-canvas.js` | `@xterm/addon-canvas` 0.7 | MIT |
| `web/fonts/Inter.ttf` | [Inter](https://rsms.me/inter/) | SIL OFL 1.1 |

Runtime dependencies are only `ssh2` and `ws`.

## License

[MIT](LICENSE). Third-party assets keep their own licenses.
