import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(__dirname, "..")

const DEFAULTS = {
  server: {
    // How long a login lasts. The access token only buys a session; the session
    // is an HMAC-signed cookie that stops working on its own after this.
    sessionTtlHours: 24,
    host: "127.0.0.1",
    port: 8788,
    authToken: "",
  },
  ssh: {
    // "ssh" -> run the agent on the remote host through ssh2
    // "local" -> run the agent on this machine (development / same-box testing)
    mode: "ssh",
    host: "",
    port: 22,
    username: "",
    privateKeyPath: "",
    passphrase: "",
    password: "",
    // Force-command script installed on the remote box. See remote/agy-runner.
    runner: "/opt/agy-web/agy-runner",
    useRunner: true,
    // Only workdirs under this prefix may be handed to the agent.
    workdirRoot: "/srv",
    defaultWorkdir: "",
    readyTimeoutMs: 20000,
    keepAliveIntervalMs: 20000,
  },
  acp: {
    agentBinary: "agy",
    // Drop a browser session (and its agent process) after this idle time.
    idleTimeoutMs: 30 * 60 * 1000,
    // When true, permission requests are answered with the first allow_* option.
    // Leave false: a human should approve what the agent does.
    autoApprove: false,
    // Pure transport by default: the gateway never asks the agent to restore
    // anything, and makes no assumption about what the agent replays. The
    // transcript is the gateway's own. Set true to additionally call
    // session/load so the agent restores its own context after a restart
    // (the agent's replayed output is then dropped to avoid duplicates).
    // Kept for compatibility only. It used to skip `session/load` entirely,
    // which left the agent process without any session (empty config options,
    // and `session/prompt` failing). The load always happens now; the gateway
    // still drops the agent's replayed context whenever it has its own
    // transcript for the conversation.
    resumeAgentContext: false,
    // "oauth-personal" (consumer subscription login) or "gemini-api-key" /
    // "agent-platform" (Vertex AI). The latter two are governed by the Gemini
    // API / Google Cloud terms instead of consumer subscription OAuth and are
    // the safest choice for anything beyond personal single-user use.
    authMethod: "oauth-personal",
    // Reasoning effort a brand new conversation starts at. `session/new` comes
    // back with the agent's own default (high); this moves it to what the
    // interactive TUI shows. Empty = leave the agent's default alone.
    // Conversations opened from `/resume` keep their own saved value.
    defaultThoughtLevel: "medium",
  },
  compliance: {
    // Antigravity ToS §6(c): entitlements may not be shared across users.
    // The gateway is single-user by construction; this only makes it explicit.
    singleUserOnly: true,
    // Hard cap on prompt turns per session per minute (see gateway/compliance.js).
    maxPromptsPerMinute: 12,
    // Simultaneous browser connections. A few tabs plus a terminal is normal
    // for one human; this is a §6(c) guard against sharing, not a UX limit, so
    // keep it well above what one person realistically opens.
    maxConcurrentClients: 8,
    auditLog: "data/audit.log",
  },
  sessions: {
    // How many `agy acp` processes may be alive at once.
    //
    // Antigravity's terms permit a third-party UI to wrap the unmodified
    // harness while a human drives it (ToS §6, FAQ "Can I use third-party
    // software…"). A pile of unattended agent processes on one personal
    // account is not that, and Google's abuse controls read it as automation
    // (issue #1493: "automated abuse enforcement, rate limiting, or account
    // suspension"). So the pool is deliberately small: opening a conversation
    // evicts the least recently used process, and the conversation itself stays
    // on disk for `session/load` to bring back.
    maxLive: 3,
  },
  terminal: {
    // Raw PTY view of the agent's own TUI. This is the "web SSH" mode: the
    // browser shows exactly what an SSH client would, nothing re-implemented.
    //
    // NOTE: a PTY gives the remote user a shell, so the SSH key must NOT be
    // locked with `command=` in authorized_keys (a forced command would ignore
    // everything we send). Set ssh.useRunner=false when using this mode.
    enabled: true,
    // false (default) = plain SSH: the command runs straight on the PTY, so
    // scrolling stays local to the browser and closing the browser ends the
    // remote process, exactly like ssh(1).
    // true = wrap it in tmux so the screen survives reloads and disconnects,
    // at the cost of tmux intercepting the mouse and the wheel.
    persistent: false,
    // What runs in the terminal. `agy` = the interactive TUI.
    command: "agy",
    // Used when a specific saved conversation is opened. `{id}` is replaced
    // with the conversation UUID.
    conversationCommand: "agy --conversation {id}",
    sessionPrefix: "agyssh",
    // Only relevant when persistent is true.
    tmuxOptions: ["mouse off", "history-limit 20000"],
    // Only relevant when persistent is true: detached sessions are killed
    // after this many minutes. 0 disables the automatic sweep.
    idleKillMinutes: 30,
  },
  conversations: {
    // Binary used for `conversations list`. Falls back to acp.agentBinary.
    command: "",
  },
}

function deepMerge(base, override) {
  if (!override || typeof override !== "object" || Array.isArray(override)) return override ?? base
  const out = { ...base }
  for (const [k, v] of Object.entries(override)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(base?.[k] ?? {}, v) : v
  }
  return out
}

export function loadConfig(configPath = process.env.AGYSSH_CONFIG || path.join(ROOT, "config.json")) {
  let raw = {}
  if (fs.existsSync(configPath)) {
    try {
      raw = JSON.parse(fs.readFileSync(configPath, "utf8"))
    } catch (err) {
      throw new Error(`config file is not valid JSON (${configPath}): ${err.message}`)
    }
  }
  const cfg = deepMerge(DEFAULTS, raw)

  // §6(c): one entitlement, one person. A gateway listening on a public
  // interface without authentication would be a shared service, which the
  // Antigravity terms prohibit. Refuse to start in that configuration.
  const isLoopback = ["127.0.0.1", "::1", "localhost"].includes(cfg.server.host)
  if (!cfg.server.authToken && !isLoopback) {
    throw new Error(
      `server.host is "${cfg.server.host}" but server.authToken is empty.\n` +
        `Antigravity ToS §6(c) forbids sharing an entitlement across users, so this\n` +
        `gateway refuses to listen on a non-loopback address without authentication.\n` +
        `Set server.authToken (a long random string), or bind to 127.0.0.1.`,
    )
  }

  if (cfg.ssh.mode === "ssh") {
    if (!cfg.ssh.host) throw new Error("ssh.host is required (or set ssh.mode = \"local\")")
    if (!cfg.ssh.username) throw new Error("ssh.username is required")
    if (!cfg.ssh.privateKeyPath && !cfg.ssh.password)
      throw new Error("ssh.privateKeyPath or ssh.password is required")
  }
  if (cfg.ssh.defaultWorkdir && !cfg.ssh.defaultWorkdir.startsWith(cfg.ssh.workdirRoot))
    throw new Error(
      `ssh.defaultWorkdir (${cfg.ssh.defaultWorkdir}) must live under ssh.workdirRoot (${cfg.ssh.workdirRoot})`,
    )

  return { config: cfg, configPath }
}
