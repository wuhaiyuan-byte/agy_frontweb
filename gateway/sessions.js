import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { AcpPeer } from "./acp.js"
import { shq } from "./ssh.js"
import { SessionHistory } from "./history.js"
import { assertNotCredentialPath, ComplianceError } from "./compliance.js"

const RING_SIZE = 2000
const PERMISSION_TIMEOUT_MS = 10 * 60 * 1000
const LOAD_TIMEOUT_MS = 45 * 1000

/**
 * During a resume the agent replays its own history. When the gateway already
 * has a transcript for this session, that replay is dropped wholesale — no
 * knowledge of which update kinds count as history, just "ignore whatever the
 * agent pushes while it is loading". Config state is still accepted.
 */
const LOAD_WINDOW_KEEP = new Set(["config_option_update", "available_commands_update"])

function withTimeout(promise, ms, label) {
  let timer
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    }),
  ])
}

/** Resolve the agy binary for local mode (PATH plus the default install dir). */
function resolveBinary(bin) {
  if (bin.includes("/")) return bin
  const dirs = (process.env.PATH || "").split(":").concat([path.join(os.homedir(), ".local", "bin")])
  for (const d of dirs) {
    const p = path.join(d, bin)
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return p
    } catch {}
  }
  return bin
}

/**
 * One browser-facing session: an `agy acp --stdio` agent process (local or over
 * SSH) plus the ACP client that drives it.
 *
 * The agent owns its own login. This class never reads, copies or forwards any
 * Antigravity credential.
 */
/**
 * The user's own text, from either a transcript entry ({payload}) or a raw ACP
 * update ({sessionUpdate, content}). The load-time comparison feeds it both.
 */
function userTextOf(x) {
  const p = x?.payload
  if (p?.t === "user") return String(p.text ?? "")
  const u = p?.update ?? (x?.sessionUpdate ? x : null)
  if (u?.sessionUpdate === "user_message_chunk") return String(u.content?.text ?? "")
  return ""
}

/** True while the OS still has a process with this pid. */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export class AgentSession extends EventEmitter {
  #cfg
  #ssh
  #guard

  constructor({
    cfg,
    ssh,
    guard,
    id,
    cwd,
    acpSessionId = null,
    title = "",
    history = null,
    explicitLoad = false,
    autoApprove = false,
    replaceTranscript = false,
  }) {
    super()
    this.#cfg = cfg
    this.#ssh = ssh
    this.#guard = guard
    this.id = id
    this.cwd = cwd
    this.acpSessionId = acpSessionId
    this.title = title
    this.createdAt = Date.now()
    this.updatedAt = Date.now()
    this.state = "starting"
    this.busy = false
    this.capabilities = null
    this.peer = null
    this.agentInfo = null
    this._permissions = new Map()
    this._proc = null
    this._history = history
    this._suppressReplay = false
    this._explicitLoad = explicitLoad
    // "The agent's history wins": rebuild our transcript from its replay.
    this._replaceTranscript = replaceTranscript
    this._loadBuffer = null
    // True once a load has shown our transcript matches the agent's history.
    this.inSync = false
    // What `agy conversations list` reported for this conversation when we
    // last (re)built its transcript — a change since then means it moved on
    // somewhere else (the terminal view runs its own agy on the same
    // conversation).
    this.snapshot = null
    // Per-session "no approval" mode. Off unless the user turns it on for this
    // session; `acp.autoApprove` in the config is the global equivalent.
    this.autoApprove = autoApprove
    this._thoughtStart = null

    // The gateway owns the transcript: restore it from its own store instead
    // of asking the agent to replay anything.
    this.events = history ? history.load() : []
    this.seq = this.events.reduce((max, e) => Math.max(max, e.seq), 0)

    // Replaying to a browser does not re-apply state to this object, so pick
    // the last title the agent ever reported back up from the transcript.
    for (const e of this.events) {
      const u = e.payload?.update
      if (u?.sessionUpdate === "session_info_update" && u.title) this.title = u.title
    }
  }

  /** Recent events, optionally only those after `since`. */
  replay(since = 0) {
    return this.events.filter((e) => e.seq > since)
  }

  #push(payload) {
    const entry = { seq: ++this.seq, payload }
    this.events.push(entry)
    if (this.events.length > RING_SIZE) this.events.splice(0, this.events.length - RING_SIZE)
    this._history?.append(entry)
    this.updatedAt = Date.now()
    this.emit("event", entry)
    return entry
  }

  #pushOnce(payload) {
    // Permission requests must survive a reconnect even though they are not in
    // the ring buffer twice, so they are re-sent on attach by the WS layer.
    return this.#push(payload)
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    const { input, output, proc } = await this.#spawnAgent()
    this._proc = proc
    const peer = new AcpPeer({ input, output })
    this.peer = peer

    peer.on("notification", ({ method, params }) => {
      if (method !== "session/update") return
      const update = params.update ?? {}
      if (update.sessionUpdate === "session_info_update" && update.title) {
        this.title = update.title
      }
      if (update.sessionUpdate === "config_option_update" && update.configOptions) {
        this.configOptions = update.configOptions
      }
      // Time each run of thought chunks so a replayed conversation can still
      // show "Thought for 1m 16s". The client cannot measure this itself,
      // because on replay every chunk arrives at once.
      if (update.sessionUpdate === "agent_thought_chunk") {
        if (this._thoughtStart == null) this._thoughtStart = Date.now()
      } else if (this._thoughtStart != null) {
        const ms = Date.now() - this._thoughtStart
        this._thoughtStart = null
        this.#push({ t: "thought_end", ms })
      }
      // While loading, nothing is pushed: the replay is buffered so we can
      // decide afterwards whether it replaces our transcript or is dropped.
      if (this._suppressReplay) {
        this._loadBuffer?.push(update)
        return
      }
      this.#push({ t: "update", update })
    })

    peer.on("request", (req) => this.#onAgentRequest(req))

    peer.on("close", () => {
      this.state = "closed"
      this.busy = false
      for (const [, p] of this._permissions) {
        clearTimeout(p.timer)
        p.resolve({ outcome: { outcome: "cancelled" } })
      }
      this._permissions.clear()
      this.#push({ t: "status", state: "closed", busy: false })
      this.emit("closed")
    })

    peer.on("parse-error", (line) => {
      this.#push({ t: "error", message: `agent sent a non-JSON line: ${line.slice(0, 200)}` })
    })

    const init = await peer.request("initialize", {
      protocolVersion: 1,
      // We do NOT advertise the `terminal` capability: agy then runs commands
      // with its own native tooling on the agent host, instead of asking the
      // gateway to host a terminal.
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
    })
    this.agentInfo = init.agentInfo ?? null
    this.capabilities = init.agentCapabilities ?? null

    // A conversation we already have an id for must be handed to the agent with
    // `session/load`: without it the agent process holds no session at all, so
    // the config options come back empty and `session/prompt` fails. Whether the
    // agent's replayed context is shown is a separate question, decided below
    // by whether the gateway already has a transcript of its own.
    const wantLoad = Boolean(this.acpSessionId)

    if (wantLoad) {
      // Two possible histories: the gateway's own transcript, and whatever the
      // agent replays. Ours is only authoritative while the conversation has
      // not moved on elsewhere — the agent's replay is what tells us that.
      const buffer = []
      this._loadBuffer = buffer
      this._suppressReplay = true
      try {
        const loaded = await withTimeout(
          this.peer.request("session/load", {
            sessionId: this.acpSessionId,
            cwd: this.cwd,
            mcpServers: [],
          }),
          LOAD_TIMEOUT_MS,
          "session/load",
        )
        this.acpSessionId = loaded?.sessionId ?? this.acpSessionId
        this.models = loaded?.models ?? null
        this.modes = loaded?.modes ?? null
        this.configOptions = loaded?.configOptions ?? this.configOptions ?? []

        const ours = this.events.map(userTextOf).filter(Boolean)
        const theirs = buffer.map(userTextOf).filter(Boolean)
        const behind = theirs.some((t) => !ours.includes(t))
        // The agent's history is authoritative; ours only counts while it has
        // not moved on without us.
        this.inSync = !behind
        if (this._replaceTranscript || (this.events.length > 0 && behind)) {
          // The agent knows about turns we never saw: its history replaces ours
          // instead of being dropped, so the web shows what the terminal shows.
          this._history?.reset()
          this.events = []
          this.seq = 0
          for (const update of buffer) this.#push({ t: "update", update })
        } else if (this.events.length === 0) {
          // First time we see this conversation: its replay is all there is.
          for (const update of buffer) this.#push({ t: "update", update })
        } else {
          // We are up to date; keep our transcript and take config state only.
          for (const update of buffer) {
            if (LOAD_WINDOW_KEEP.has(update.sessionUpdate)) this.#push({ t: "update", update })
          }
        }
      } catch (err) {
        this.acpSessionId = null
        this.#push({
          t: "error",
          message: `could not load that conversation (${err.message}); continuing in a new one`,
        })
      } finally {
        this._loadBuffer = null
        // Give late notifications a moment to land before re-enabling.
        setTimeout(() => {
          this._suppressReplay = false
        }, 500).unref?.()
      }
    }

    if (!this.acpSessionId) {
      const created = await peer.request("session/new", { cwd: this.cwd, mcpServers: [] })
      this.acpSessionId = created.sessionId
      this.models = created.models ?? null
      this.modes = created.modes ?? null
      this.configOptions = created.configOptions ?? []
      await this.#applyDefaultEffort()
    }

    this.state = "ready"
    this.#push({ t: "status", state: "ready", busy: false })
    return this
  }

  async #spawnAgent() {
    const { ssh, acp } = this.#cfg
    const env = acp.env ?? {}

    if (ssh.mode === "local") {
      const bin = resolveBinary(acp.agentBinary)
      const args = ["acp", "--stdio", "--add-dir", this.cwd]
      const child = spawn(bin, args, {
        cwd: this.cwd,
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      })
      child.stderr.on("data", (d) => {
        const line = d.toString().trim()
        if (line) console.error(`[agy ${this.id.slice(0, 8)}] ${line}`)
      })
      child.on("error", (err) => {
        this.#push({ t: "error", message: `failed to start ${bin}: ${err.message}` })
      })
      return { input: child.stdin, output: child.stdout, proc: child }
    }

    // SSH: either the locked-down forced-command runner, or a plain command.
    let command
    if (ssh.useRunner && ssh.runner) {
      // The runner is the security boundary: it only accepts a small,
      // conservatively-charset'd key=value grammar, so we must not shell-quote
      // here (it would arrive inside $SSH_ORIGINAL_COMMAND as literal quotes).
      const SAFE = /^[A-Za-z0-9._/@:+=-]+$/
      const kv = [`workdir=${this.cwd}`, `auth=${acp.authMethod || "oauth-personal"}`]
      for (const [k, v] of Object.entries(env)) {
        if (!SAFE.test(k) || !SAFE.test(String(v))) {
          throw new Error(`acp.env.${k} contains characters the remote runner rejects`)
        }
        kv.push(`env_${k}=${v}`)
      }
      for (const part of kv) {
        if (!SAFE.test(part)) throw new Error(`unsafe runner argument: ${part}`)
      }
      command = `${ssh.runner} ${kv.join(" ")}`
    } else {
      const envPrefix = Object.entries(env)
        .map(([k, v]) => `${k}=${shq(v)}`)
        .join(" ")
      command =
        `cd ${shq(this.cwd)} && exec ${envPrefix} ${acp.agentBinary} acp --stdio ` +
        `--add-dir ${shq(this.cwd)}`
    }
    const ch = await this.#ssh.exec(command)
    ch.stderr?.on("data", (d) => {
      const line = d.toString().trim()
      if (line) console.error(`[agy ${this.id.slice(0, 8)}] ${line}`)
    })
    return { input: ch, output: ch, proc: ch }
  }

  // ------------------------------------------------------------ agent -> us

  async #onAgentRequest({ id, method, params }) {
    try {
      switch (method) {
        case "session/request_permission":
          return this.#onPermissionRequest(id, params)
        case "fs/read_text_file": {
          const p = assertNotCredentialPath(params.path)
          const text = await this.#readFile(p)
          const { line, limit } = params
          if (line == null && limit == null) return this.peer.respond(id, { content: text })
          const lines = text.split("\n")
          const from = Math.max(0, (line ?? 1) - 1)
          const slice = limit == null ? lines.slice(from) : lines.slice(from, from + limit)
          return this.peer.respond(id, { content: slice.join("\n") })
        }
        case "fs/write_text_file": {
          const p = assertNotCredentialPath(params.path)
          await this.#writeFile(p, params.content ?? "")
          return this.peer.respond(id, {})
        }
        default:
          return this.peer.respondError(id, -32601, `method not supported by agyssh: ${method}`)
      }
    } catch (err) {
      const message = err instanceof ComplianceError ? err.message : `gateway error: ${err.message}`
      this.peer.respondError(id, -32000, message)
    }
  }

  async #readFile(p) {
    if (this.#cfg.ssh.mode === "local") return fs.promises.readFile(p, "utf8")
    return this.#ssh.readFile(p)
  }

  async #writeFile(p, content) {
    if (this.#cfg.ssh.mode === "local") return fs.promises.writeFile(p, content, "utf8")
    return this.#ssh.writeFile(p, content)
  }

  /**
   * The ACP request carries no category or reason, but the agent's own TUI
   * shows both ("File access" / "Reason: outside workspace"), so derive them
   * here — otherwise the browser card is a bare tool name with no context.
   */
  #describePermission(toolCall) {
    const kind = String(toolCall.kind ?? "")
    const category =
      kind === "read" ? "File access" : kind === "execute" ? "Command" : kind === "edit" ? "Edit" : "Permission"

    const path =
      toolCall.locations?.[0]?.path ??
      toolCall.args?.Path ??
      toolCall.args?.path ??
      toolCall.rawInput?.Path ??
      toolCall.rawInput?.path ??
      null

    let reason = ""
    const root = this.#cfg.ssh?.workdirRoot
    if (kind === "execute") {
      reason = "run a command"
    } else if (path && root && !String(path).startsWith(root)) {
      reason = "outside workspace"
    } else if (path) {
      reason = "inside workspace"
    }
    return { category, reason, path }
  }

  #onPermissionRequest(id, params) {
    const options = params.options ?? []
    const toolCall = params.toolCall ?? {}

    const auto = this.autoApprove || this.#cfg.acp.autoApprove
    if (auto) {
      const allow =
        options.find((o) => o.kind === "allow_once") ??
        options.find((o) => String(o.kind).startsWith("allow"))
      this.#guard?.audit(this.id, {
        event: "permission_auto_approved",
        toolCall: toolCall.title,
        scope: this.autoApprove ? "session" : "config",
      })
      // Still recorded, so the transcript shows what went through without a
      // prompt instead of silently hiding it.
      this.#pushOnce({
        t: "permission",
        requestId: `${this.id}:${id}`,
        toolCall,
        options,
        resolved: true,
        autoApproved: true,
        ...this.#describePermission(toolCall),
      })
      return this.peer.respond(id, {
        outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" },
      })
    }

    const requestId = `${this.id}:${id}`
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._permissions.delete(requestId)
        resolve({ outcome: { outcome: "cancelled" } })
      }, PERMISSION_TIMEOUT_MS)
      this._permissions.set(requestId, { resolve, timer, peerId: id })
    })

    this.#pushOnce({ t: "permission", requestId, toolCall, options, ...this.#describePermission(toolCall) })
    promise.then((result) => this.peer.respond(id, result))
  }

  /** Is this permission request still waiting for an answer? */
  isPending(requestId) {
    return this._permissions.has(requestId)
  }

  /** Browser answered a permission request. */
  answerPermission(requestId, optionId) {
    const p = this._permissions.get(requestId)
    if (!p) return false
    this._permissions.delete(requestId)
    clearTimeout(p.timer)
    this.#guard?.audit(this.id, { event: "permission_answer", optionId })
    this.#push({ t: "permission_resolved", requestId, optionId: optionId ?? null })
    p.resolve(optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } })
    return true
  }

  /** Permission requests still awaiting an answer (re-sent on reconnect). */
  pendingPermissions() {
    return this.events
      .filter((e) => e.payload.t === "permission")
      .map((e) => e.payload)
      .filter((p) => this._permissions.has(p.requestId))
  }

  // ------------------------------------------------------------ us -> agent

  async prompt(text, meta = {}) {
    if (this.state !== "ready") throw new Error(`session is ${this.state}`)
    if (this.busy) throw new Error("a turn is already running")

    // Hard rate limit + audit: this gateway is for interactive human use only.
    this.#guard?.check(this.id, { chars: text.length, ...meta })

    // Record the user's own message so a browser reload (which replays the
    // ring buffer) still shows what was asked. agy's own session/load replay
    // emits user_message_chunk instead, so the two never double up: this event
    // only exists on a session that was already running.
    // `echo: false` is for the view upgrade path, which already echoed the
    // message so the browser would not have to wait for the agent to start.
    if (meta.echo !== false) this.#push({ t: "user", text })

    this.busy = true
    this.#push({ t: "status", state: "ready", busy: true })
    try {
      const result = await this.peer.request("session/prompt", {
        sessionId: this.acpSessionId,
        prompt: [{ type: "text", text }],
      })
      this.#push({ t: "end", stopReason: result?.stopReason, usage: result?.usage })
      return result
    } catch (err) {
      this.#push({ t: "error", message: err.message })
      throw err
    } finally {
      this.busy = false
      this.#push({ t: "status", state: this.state, busy: false })
    }
  }

  cancel() {
    if (!this.peer || this.state !== "ready") return
    this.peer.notify("session/cancel", { sessionId: this.acpSessionId })
    for (const [requestId, p] of this._permissions) {
      this._permissions.delete(requestId)
      clearTimeout(p.timer)
      p.resolve({ outcome: { outcome: "cancelled" } })
    }
    this.#guard?.audit(this.id, { event: "cancel" })
  }

  /**
   * Puts a brand new session on the configured reasoning effort.
   *
   * `session/new` answers with the agent's own default (high), which is not
   * what the interactive TUI starts at, so a new conversation is moved to
   * `acp.defaultThoughtLevel` right after it is created. A conversation opened
   * with `session/load` is left alone: it keeps whatever it was saved with.
   */
  async #applyDefaultEffort() {
    const wanted = this.#cfg.acp?.defaultThoughtLevel
    if (!wanted) return
    const opt = (this.configOptions ?? []).find(
      (o) => o.id === "thought_level" || o.category === "thought_level",
    )
    if (!opt || opt.currentValue === wanted) return
    const values = (opt.options ?? []).map((o) => o.value)
    if (!values.includes(wanted)) return
    try {
      const result = await this.peer.request("session/set_config_option", {
        sessionId: this.acpSessionId,
        configId: opt.id,
        value: wanted,
      })
      this.configOptions = result?.configOptions ?? this.configOptions
      if (!result?.configOptions) opt.currentValue = wanted
    } catch (err) {
      console.error(`[agy ${this.id.slice(0, 8)}] could not set ${opt.id}=${wanted}: ${err.message}`)
    }
  }

  async setConfigOption(configId, value) {
    // ACP: the param is `configId`, and the reply carries the complete option
    // list (changing the model can change the available reasoning levels).
    const result = await this.peer.request("session/set_config_option", {
      sessionId: this.acpSessionId,
      configId,
      value,
    })
    if (result?.configOptions) {
      this.configOptions = result.configOptions
      this.#push({ t: "config", configOptions: this.configOptions })
    }
    return result
  }

  async setMode(modeId) {
    await this.peer.request("session/set_mode", { sessionId: this.acpSessionId, modeId })
    this.#push({ t: "mode", modeId })
  }

  /** Marks the session as recently used so the LRU pool keeps it alive. */
  touch() {
    this.updatedAt = Date.now()
  }

  summary() {
    return {
      id: this.id,
      acpSessionId: this.acpSessionId,
      cwd: this.cwd,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      state: this.state,
      busy: this.busy,
      buffered: this.events.length,
      seq: this.seq,
      // Remembered so a later read-only view can show the real model / effort
      // instead of a placeholder.
      configOptions: this.configOptions?.length ? this.configOptions : undefined,
      autoApprove: this.autoApprove,
      inSync: this.inSync,
      snapshot: this.snapshot,
    }
  }

  async close() {
    this.state = "closed"
    try {
      this.peer?.close()
    } catch {}
    const proc = this._proc
    try {
      proc?.kill?.("SIGTERM")
    } catch {}
    // Wait for the agent process to actually be gone. Without this the pool
    // cap would only hold on paper: a process that is still shutting down is
    // still drawing on the account.
    const pid = proc?.pid
    if (pid) {
      const deadline = Date.now() + 1500
      while (Date.now() < deadline) {
        if (!alive(pid)) break
        await new Promise((r) => setTimeout(r, 40))
      }
      if (alive(pid)) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
      }
    }
    try {
      proc?.close?.()
    } catch {}
  }
}

/**
 * A conversation shown from the gateway's own transcript, with no agent process
 * behind it.
 *
 * Reading history does not need an agent: the gateway already has the
 * transcript on disk. Starting `agy acp` and asking it to `session/load` costs
 * seconds, so opening a conversation would otherwise mean paying that on every
 * click — and leaving an agent process running just to look at old messages is
 * exactly the unattended traffic §6's abuse controls look for.
 *
 * The view is upgraded to a live AgentSession (same id, same transcript) the
 * moment the user actually sends something.
 */
export class ViewSession extends EventEmitter {
  constructor({ id, cwd, acpSessionId, title = "", history = null, configOptions = [], autoApprove = false }) {
    super()
    this.id = id
    this.cwd = cwd
    this.acpSessionId = acpSessionId
    this.title = title
    // Carried over when the view is upgraded to a live session.
    this.autoApprove = autoApprove
    // What the agent last reported for this conversation, if the gateway has
    // seen it; empty for a conversation it has never connected.
    this.configOptions = configOptions ?? []
    this.createdAt = Date.now()
    this.updatedAt = Date.now()
    this.state = "view"
    this.busy = false
    this.isView = true
    this._history = history
    this.events = history ? history.load() : []
    this.seq = this.events.reduce((max, e) => Math.max(max, e.seq), 0)

    for (const e of this.events) {
      const u = e.payload?.update
      if (u?.sessionUpdate === "session_info_update" && u.title) this.title = u.title
    }
  }

  replay(since = 0) {
    return this.events.filter((e) => e.seq > since)
  }

  touch() {
    this.updatedAt = Date.now()
  }

  push(payload) {
    const entry = { seq: ++this.seq, payload }
    this.events.push(entry)
    if (this.events.length > RING_SIZE) this.events.splice(0, this.events.length - RING_SIZE)
    this._history?.append(entry)
    this.updatedAt = Date.now()
    this.emit("event", entry)
    return entry
  }

  summary() {
    return {
      id: this.id,
      acpSessionId: this.acpSessionId,
      cwd: this.cwd,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      state: "view",
      busy: false,
      buffered: this.events.length,
      seq: this.seq,
      view: true,
      configOptions: this.configOptions?.length ? this.configOptions : undefined,
      autoApprove: this.autoApprove,
    }
  }

  pendingPermissions() {
    return []
  }

  isPending() {
    return false
  }

  answerPermission() {
    return false
  }

  cancel() {}

  async setConfigOption() {
    throw new Error("this conversation is not connected to an agent yet")
  }

  async setMode() {
    throw new Error("this conversation is not connected to an agent yet")
  }

  async close() {
    this.state = "closed"
    this.emit("closed")
  }
}

export class SessionManager extends EventEmitter {
  #cfg
  #ssh
  #guard
  #store
  #sessions = new Map()
  /** Durable records so a gateway restart can still resume an agy conversation. */
  #records = new Map()
  /** Sessions a live browser socket is attached to. Never evicted. */
  #pins = new Map()
  #persistTimer = null
  #historyDir

  constructor({ cfg, ssh, guard, store, historyDir }) {
    super()
    this.#cfg = cfg
    this.#ssh = ssh
    this.#guard = guard
    this.#store = store
    this.#historyDir = historyDir
    for (const rec of store?.data?.sessions ?? []) {
      if (rec?.id && rec?.cwd) this.#records.set(rec.id, { ...rec, state: "detached", busy: false })
    }
  }

  get(id) {
    return this.#sessions.get(id)
  }

  /** §6: keep the number of live agent processes at or below the configured cap. */
  get maxLive() {
    return Math.max(1, Number(this.#cfg.sessions?.maxLive ?? 3))
  }

  /**
   * Turns "no approval" mode on or off for one session.
   *
   * The user decides per session; nothing is changed globally. Applies
   * immediately — no agent restart — because the gateway answers the agent's
   * permission request with the option the agent itself offered.
   */
  setAutoApprove(id, value) {
    const session = this.#sessions.get(id)
    if (!session) return false
    session.autoApprove = Boolean(value)
    const rec = this.#records.get(id)
    if (rec) rec.autoApprove = session.autoApprove
    this.#persist()
    return true
  }

  /**
   * What we recorded about a conversation when its transcript was last built,
   * plus the transcript's own last write.
   */
  transcriptInfo(conversationId) {
    const best = this.#bestRecord(conversationId)
    if (!best) return null
    let transcriptAt = 0
    try {
      transcriptAt = fs.statSync(this.#historyFor(best.id).file).mtimeMs
    } catch {}
    return {
      sessionId: best.id,
      transcriptAt,
      snapshot: best.snapshot ?? null,
      state: this.#sessions.get(best.id)?.state ?? best.state ?? null,
    }
  }

  /** Remembers what `agy conversations list` reports for a conversation now. */
  recordSnapshot(conversationId, snapshot) {
    for (const rec of this.#records.values()) {
      if (rec?.acpSessionId === conversationId) rec.snapshot = snapshot
    }
    const live = [...this.#sessions.values()].find((s) => s.acpSessionId === conversationId)
    if (live) live.snapshot = snapshot
    this.#persist()
  }

  /**
   * Rebuilds a conversation's transcript from the agent's own history.
   *
   * The terminal view runs its own `agy` on the same conversation, so the
   * gateway's transcript can be behind. This spawns an agent, loads the
   * conversation and replaces our transcript with the replay, so the web shows
   * exactly what the terminal shows.
   */
  async syncConversation({ conversationId, cwd }) {
    const existing = [...this.#sessions.values()].find((s) => s.acpSessionId === conversationId)
    const best = this.#bestRecord(conversationId)
    const id = existing?.id ?? best?.id ?? crypto.randomUUID()
    if (existing) {
      existing.destroyed = true
      this.#sessions.delete(id)
      await existing.close()
    }
    const session = new AgentSession({
      cfg: this.#cfg,
      ssh: this.#ssh,
      guard: this.#guard,
      id,
      cwd: existing?.cwd ?? cwd,
      acpSessionId: conversationId,
      title: existing?.title ?? best?.title ?? "",
      history: this.#historyFor(id),
      explicitLoad: true,
      replaceTranscript: true,
      autoApprove: Boolean(existing?.autoApprove ?? best?.autoApprove),
    })
    this.#sessions.set(id, session)
    this.#wire(session)
    try {
      await session.start()
    } finally {
      this.#records.set(id, session.summary())
      this.#persist()
    }
    await this.#evict(id)
    return session
  }

  /** A browser socket is now attached: this session must survive eviction. */
  pin(id) {
    this.#pins.set(id, (this.#pins.get(id) ?? 0) + 1)
    this.#sessions.get(id)?.touch()
  }

  unpin(id) {
    const n = (this.#pins.get(id) ?? 0) - 1
    if (n > 0) this.#pins.set(id, n)
    else this.#pins.delete(id)
  }

  /**
   * Evicts least-recently-used agent processes until at most `maxLive` remain.
   *
   * Closing one only kills the `agy acp` process: the conversation stays on
   * disk and the next open brings it back with `session/load`. A session a
   * browser is attached to, or one mid-turn, is never evicted.
   */
  async #evict(keepId, headroom = 0) {
    const live = [...this.#sessions.values()].filter(
      (s) => s.state === "ready" || s.state === "starting",
    )
    // `headroom` reserves a slot for a session that is about to start, so the
    // number of live agent processes never exceeds the cap even momentarily.
    let over = live.length + headroom - this.maxLive
    if (over <= 0) return
    const evictable = live
      .filter((s) => s.id !== keepId && !this.#pins.has(s.id) && !s.busy)
      .sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0))
    for (const s of evictable) {
      if (over <= 0) break
      over--
      this.emit("session-evicted", { id: s.id, acpSessionId: s.acpSessionId })
      await s.close()
    }
  }

  list() {
    const out = new Map(this.#records)
    for (const [id, s] of this.#sessions) out.set(id, s.summary())
    return [...out.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }

  #historyFor(id) {
    return this.#historyDir ? new SessionHistory(this.#historyDir, id, RING_SIZE) : null
  }

  async create({ cwd, autoApprove = false }) {
    await this.#evict(null, 1)
    const id = crypto.randomUUID()
    const session = new AgentSession({
      cfg: this.#cfg,
      ssh: this.#ssh,
      guard: this.#guard,
      id,
      cwd,
      history: this.#historyFor(id),
      autoApprove: Boolean(autoApprove),
    })
    this.#track(session)
    try {
      await session.start()
    } finally {
      this.#records.set(session.id, session.summary())
      this.#persist()
    }
    await this.#evict(session.id)
    return session
  }

  /** Reattach to a live session, restarting the agent process if it died. */
  async attach(id, { cwd } = {}) {
    const live = this.#sessions.get(id)
    if (live && live.state === "ready") {
      live.touch()
      return live
    }
    if (live) this.#sessions.delete(id)

    const rec = this.#records.get(id)
    const resolvedCwd = cwd ?? live?.cwd ?? rec?.cwd
    if (!resolvedCwd) throw new Error(`unknown session ${id}`)
    await this.#evict(null, 1)

    const session = new AgentSession({
      cfg: this.#cfg,
      ssh: this.#ssh,
      guard: this.#guard,
      id,
      cwd: resolvedCwd,
      acpSessionId: live?.acpSessionId ?? rec?.acpSessionId ?? null,
      title: live?.title ?? rec?.title ?? "",
      history: this.#historyFor(id),
    })
    this.#track(session)
    try {
      await session.start()
    } finally {
      this.#records.set(session.id, session.summary())
      this.#persist()
    }
    await this.#evict(session.id)
    return session
  }

  /**
   * Opens a saved agent conversation in the chat view. Reuses the live session
   * when that conversation is already open; otherwise starts a new one so the
   * conversation the user was in is not disturbed.
   */
  async loadConversation({ conversationId, cwd }) {
    for (const s of this.#sessions.values()) {
      if (s.acpSessionId === conversationId && s.state === "ready") {
        s.touch()
        return s
      }
    }
    await this.#evict(null, 1)
    const id = crypto.randomUUID()
    const session = new AgentSession({
      cfg: this.#cfg,
      ssh: this.#ssh,
      guard: this.#guard,
      id,
      cwd,
      acpSessionId: conversationId,
      explicitLoad: true,
      history: this.#historyFor(id),
    })
    this.#track(session)
    try {
      await session.start()
    } finally {
      this.#records.set(session.id, session.summary())
      this.#persist()
    }
    await this.#evict(session.id)
    return session
  }

  #track(session) {
    this.#sessions.set(session.id, session)
    this.#wire(session)
    this.#records.set(session.id, session.summary())
  }

  #wire(session) {
    session.on("event", (entry) => {
      this.emit("event", session.id, entry)
      // The durable record must follow the live session: acpSessionId only
      // exists after start(), and the title arrives mid-conversation. Without
      // this, a gateway restart could not resume and the transcript was lost.
      this.#schedulePersist()
    })
    session.on("closed", () => {
      this.#sessions.delete(session.id)
      // A session destroyed on purpose must not come back: `close()` emits
      // "closed" asynchronously, after destroy() already dropped the record.
      if (session.destroyed) return
      this.#records.set(session.id, { ...session.summary(), state: "detached", busy: false })
      this.emit("session-closed", session.id)
      this.#persist()
    })
  }

  /** The record with the longest transcript for a conversation, if any. */
  #bestRecord(conversationId) {
    let best = null
    for (const rec of this.#records.values()) {
      if (rec?.acpSessionId !== conversationId) continue
      if (!best || (rec.seq ?? 0) > (best.seq ?? 0)) best = rec
    }
    return best
  }

  /**
   * Opens a saved conversation for reading, without starting an agent.
   *
   * A live session for that conversation is reused as-is. Otherwise the
   * gateway's own transcript is served, which is instant. Only a conversation
   * the gateway has never seen falls back to `loadConversation`, which starts
   * an agent and asks it to replay — slow, but one time only, because the
   * replay lands in the transcript and every later open is instant.
   */
  async viewConversation({ conversationId, cwd }) {
    for (const s of this.#sessions.values()) {
      if (s.acpSessionId !== conversationId) continue
      if (s.state === "ready" || s.isView) {
        s.touch()
        return s
      }
    }
    const best = this.#bestRecord(conversationId)
    if (best) {
      // Same id as the record, so the transcript file stays the same one and
      // upgrading later keeps the history (and drops the agent's replay).
      const view = new ViewSession({
        id: best.id,
        cwd,
        acpSessionId: conversationId,
        title: best.title ?? "",
        history: this.#historyFor(best.id),
        configOptions: best.configOptions ?? [],
        autoApprove: Boolean(best.autoApprove),
      })
      if (view.events.length) {
        this.#track(view)
        this.#persist()
        return view
      }
    }
    return this.loadConversation({ conversationId, cwd })
  }

  /**
   * Connects a view to a real agent, keeping its id and transcript.
   *
   * The browser stays attached to the same session id, and because the
   * transcript is non-empty the agent's own `session/load` replay is dropped —
   * so the user does not see the history twice.
   */
  async upgrade(view) {
    if (!view?.isView) return view
    const session = new AgentSession({
      cfg: this.#cfg,
      ssh: this.#ssh,
      guard: this.#guard,
      id: view.id,
      cwd: view.cwd,
      acpSessionId: view.acpSessionId,
      title: view.title,
      history: this.#historyFor(view.id),
      explicitLoad: true,
      autoApprove: Boolean(view.autoApprove),
    })
    this.#sessions.set(session.id, session)
    this.#wire(session)
    try {
      await session.start()
    } finally {
      this.#records.set(session.id, session.summary())
      this.#persist()
    }
    await this.#evict(session.id)
    return session
  }

  #schedulePersist() {
    if (this.#persistTimer) return
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = null
      this.#persist()
    }, 1000)
    this.#persistTimer.unref?.()
  }

  async destroy(id) {
    const session = this.#sessions.get(id)
    const had = this.#records.delete(id)
    if (!session && !had) return false
    this.#sessions.delete(id)
    if (session) session.destroyed = true
    await session?.close()
    this.#historyFor(id)?.remove()
    this.#persist()
    return true
  }

  #persist() {
    if (!this.#store) return
    // Refresh the durable records from the live sessions first, otherwise a
    // title that arrived mid-conversation would never be saved.
    for (const [id, s] of this.#sessions) this.#records.set(id, s.summary())
    this.#store.data.sessions = [...this.#records.values()]
    try {
      this.#store.save()
    } catch {}
  }

  async closeAll() {
    await Promise.all([...this.#sessions.values()].map((s) => s.close()))
    this.#sessions.clear()
  }
}
