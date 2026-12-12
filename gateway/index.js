import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import crypto from "node:crypto"
import { WebSocketServer } from "ws"

import { ROOT, loadConfig } from "./config.js"
import { SshManager } from "./ssh.js"
import { SessionManager } from "./sessions.js"
import { JsonStore } from "./store.js"
import { PromptGuard, ComplianceError } from "./compliance.js"
import { openSshSession } from "./sshsession.js"
import {
  openTerminal,
  listTerminalSessions,
  killTerminalSession,
  renameTerminalSession,
  killDetachedTerminalSessions,
} from "./terminal.js"
import { listConversations, deleteConversation } from "./conversations.js"
import { scrapeResume, attachIds } from "./resume.js"
import { Renamer } from "./renamer.js"
import { issueSession, verifySession, matchesToken } from "./auth.js"
import { getUsage } from "./usage.js"

const { config: cfg, configPath } = loadConfig()
const WEB_DIR = path.join(ROOT, "web")
const DATA_DIR = path.join(ROOT, "data")

const ssh = new SshManager(cfg.ssh)
const store = new JsonStore(path.join(DATA_DIR, "sessions.json"), { sessions: [] })
const guard = new PromptGuard({
  maxPerMinute: cfg.compliance.maxPromptsPerMinute,
  auditFile: path.resolve(ROOT, cfg.compliance.auditLog || "data/audit.log"),
})
let convCache = null
let usageCache = null
const resumeStore = new JsonStore(path.join(DATA_DIR, "resume-cache.json"), { resume: null })
let resumeBusy = false

/**
 * The agent's own `/resume` list, read off its screen. Cached on disk so the
 * sidebar loads instantly; only an explicit refresh pays the scrape cost.
 */
async function buildResume({ force }) {
  const cached = resumeStore.data.resume
  if (!force && cached?.items?.length) return cached
  if (resumeBusy) return cached ?? { items: [], total: 0, scrapedAt: null }
  resumeBusy = true
  try {
    const cwd = normalizeWorkdir(cfg.ssh.defaultWorkdir || cfg.ssh.workdirRoot)
    const scraped = await scrapeResume({ cfg, ssh, cwd })
    const conversations = await listConversations({ cfg, ssh })
    const body = { ...scraped, items: attachIds(scraped.items, conversations) }
    resumeStore.data.resume = body
    resumeStore.save()
    return body
  } finally {
    resumeBusy = false
  }
}
const sessions = new SessionManager({
  cfg,
  ssh,
  guard,
  store,
  historyDir: path.join(DATA_DIR, "transcripts"),
})
// §6: an evicted agent process is recorded so the audit log can show the number
// of live agents never exceeded `sessions.maxLive`.
sessions.on("session-evicted", ({ id, acpSessionId }) => {
  guard.audit("gateway", { event: "session_evicted", id, acpSessionId })
})
const renamer = new Renamer({ cfg, ssh })

// ------------------------------------------------------------------ helpers

function parseCookies(header = "") {
  const out = {}
  for (const part of header.split(";")) {
    const i = part.indexOf("=")
    if (i < 0) continue
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

// Sessions: the configured access token is only ever used to log in. What the
// browser then carries is an HMAC-signed cookie that expires, so a leaked
// cookie stops working on its own instead of being a permanent key.
const SESSION_COOKIE = "agyssh_session"
const SESSION_TTL_MS = Math.max(1, Number(cfg.server.sessionTtlHours ?? 24)) * 3600_000

function sessionCookieHeader(token, maxAgeSec) {
  return `agyssh_session=${token}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Strict`
}

// The cookie an older build left behind. It is only ever read to trade it for
// a session, and logging out has to clear it too — otherwise the next page load
// would silently sign the user back in.
function legacyCookieHeader(value, maxAgeSec) {
  return `agyssh_token=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Strict`
}

/** The live session on this request, or null. */
function sessionOf(req) {
  const token = cfg.server.authToken
  if (!token) return { iat: Date.now(), exp: Date.now() + SESSION_TTL_MS }
  const cookie = parseCookies(req.headers.cookie)[SESSION_COOKIE]
  return cookie ? verifySession(token, cookie) : null
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, { location, "cache-control": "no-store", ...headers })
  res.end()
}

// Reachable without a session: the login page and what it needs to render.
const PUBLIC_PATHS = new Set(["/login.html", "/login.js", "/style.css", "/favicon.ico"])

function isLoopbackAddr(addr = "") {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1"
}

/**
 * Single-user gate. Antigravity ToS §6(c) forbids sharing an entitlement
 * across users, so there is no user model here at all: one login, one person.
 *
 * Only a live session counts. The access token itself is accepted solely by
 * `POST /api/login` (and by the `?token=` shortcut on a page load, which
 * trades it for a session), so nothing keeps working once the session expires.
 */
function authorized(req) {
  if (!cfg.server.authToken) return isLoopbackAddr(req.socket.remoteAddress)
  return Boolean(sessionOf(req))
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body)
  res.writeHead(status, {
    "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  })
  res.end(payload)
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
}

function serveStatic(req, res, pathname, extraHeaders = {}) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  const file = path.resolve(WEB_DIR, rel)
  if (!file.startsWith(WEB_DIR + path.sep)) return send(res, 403, "forbidden")
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, "not found")
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] || "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...extraHeaders,
    })
    res.end(buf)
  })
}

function normalizeWorkdir(input) {
  const root = cfg.ssh.workdirRoot
  const requested = input || cfg.ssh.defaultWorkdir || root
  if (!path.posix.isAbsolute(requested)) throw new Error("workdir must be an absolute path")
  const normalized = path.posix.normalize(requested)
  if (normalized !== root && !normalized.startsWith(root + "/")) {
    throw new Error(`workdir must live under ${root}`)
  }
  return normalized
}

// -------------------------------------------------------------------- HTTP

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`)

  // ---- auth: the access token buys a session, nothing else ----
  if (url.pathname === "/api/login" && req.method === "POST") {
    let body = ""
    try {
      for await (const chunk of req) body += chunk
    } catch {
      return send(res, 400, { error: "could not read the request body" })
    }
    let submitted
    try {
      submitted = String(JSON.parse(body || "{}").token ?? "")
    } catch {
      return send(res, 400, { error: "invalid JSON" })
    }
    const remote = req.socket.remoteAddress
    if (!cfg.server.authToken) return send(res, 200, { ok: true, expiresAt: Date.now() + SESSION_TTL_MS })
    if (!matchesToken(submitted, cfg.server.authToken)) {
      guard.audit("gateway", { event: "auth_failed", remote })
      return send(res, 401, { error: "invalid token" })
    }
    const { token, exp } = issueSession(cfg.server.authToken, SESSION_TTL_MS)
    guard.audit("gateway", { event: "auth_login", remote, expiresAt: exp })
    return send(res, 200, { ok: true, expiresAt: exp }, { "set-cookie": sessionCookieHeader(token, SESSION_TTL_MS / 1000) })
  }

  if (url.pathname === "/api/logout" && req.method === "POST") {
    guard.audit("gateway", { event: "auth_logout", remote: req.socket.remoteAddress })
    return send(res, 200, { ok: true }, {
      "set-cookie": [sessionCookieHeader("", 0), legacyCookieHeader("", 0)],
    })
  }

  if (url.pathname === "/api/auth" && req.method === "GET") {
    const session = sessionOf(req)
    return send(res, 200, { authenticated: Boolean(session), expiresAt: session?.exp ?? null })
  }

  if (url.pathname === "/api/health") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    return send(res, 200, {
      ok: true,
      sshMode: cfg.ssh.mode,
      sshHost: cfg.ssh.mode === "ssh" ? cfg.ssh.host : null,
      authMethod: cfg.acp.authMethod,
      workdirRoot: cfg.ssh.workdirRoot,
      defaultWorkdir: cfg.ssh.defaultWorkdir || cfg.ssh.workdirRoot,
      terminalPersistent: cfg.terminal.persistent,
    })
  }

  if (url.pathname === "/api/sessions") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    if (req.method === "GET") return send(res, 200, { sessions: sessions.list() })
    return send(res, 405, "method not allowed")
  }

  const del = url.pathname.match(/^\/api\/sessions\/([\w-]+)$/)
  if (del && req.method === "DELETE") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    try {
      const ok = await sessions.destroy(del[1])
      return send(res, ok ? 200 : 404, { ok })
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }

  // Saved agent conversations, read through the agent's own CLI. `running`
  // marks the ones that already have a terminal attached.
  if (url.pathname === "/api/conversations" && req.method === "GET") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    const now = Date.now()
    if (convCache && now - convCache.at < 5000) return send(res, 200, convCache.body)
    try {
      const [conversations, terminals] = await Promise.all([
        listConversations({ cfg, ssh }),
        cfg.terminal.enabled
          ? listTerminalSessions({ cfg, ssh }).catch(() => [])
          : Promise.resolve([]),
      ])
      const live = new Set(terminals.map((t) => t.name))
      const body = {
        conversations: conversations.map((c) => ({
          ...c,
          running: live.has(`${cfg.terminal.sessionPrefix}-${c.id.slice(0, 8)}`),
        })),
      }
      convCache = { at: now, body }
      return send(res, 200, body)
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }

  // Is our transcript for this conversation behind the agent's? Compares what
  // `agy conversations list` reports now with the snapshot taken when the
  // transcript was last built. No snapshot yet means "cannot tell" — and a
  // conversation the gateway has never synced may well be behind.
  const cstale = url.pathname.match(/^\/api\/conversations\/([0-9a-f-]{36})\/stale$/)
  if (cstale && req.method === "GET") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    try {
      const info = sessions.transcriptInfo(cstale[1])
      const row = (await listConversations({ cfg, ssh })).find((c) => c.id === cstale[1])
      const now = row ? { size: row.size ?? null, modifiedAt: row.modifiedAt ?? null } : null
      const snap = info?.snapshot ?? null
      // `agy conversations list` reports the modification time to the minute and
      // the gateway re-derives a clock offset on every call, so the same
      // untouched conversation can come back a few seconds apart. Only a real
      // change — a different size, or a different minute — counts.
      const movedBy = now && snap ? Math.abs((now.modifiedAt ?? 0) - (snap.modifiedAt ?? 0)) : 0
      const stale = Boolean(
        info &&
          now &&
          // A snapshot only proves anything if the agent's own replay confirmed
          // our transcript at the time. Older records carry none.
          (!snap || snap.verified !== true || snap.size !== now.size || movedBy > 90_000),
      )
      return send(res, 200, {
        stale,
        reason: !info
          ? "no transcript"
          : !snap || snap.verified !== true
            ? "never synced"
            : stale
              ? "changed elsewhere"
              : null,
        agent: now,
        snapshot: snap,
        transcriptAt: info?.transcriptAt ?? null,
      })
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }

  // Rebuild the transcript from the agent's own history.
  const csync = url.pathname.match(/^\/api\/conversations\/([0-9a-f-]{36})\/sync$/)
  if (csync && req.method === "POST") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    try {
      const cwd = normalizeWorkdir(cfg.ssh.defaultWorkdir || cfg.ssh.workdirRoot)
      const s = await sessions.syncConversation({ conversationId: csync[1], cwd })
      const row = (await listConversations({ cfg, ssh })).find((c) => c.id === csync[1])
      if (row) {
        sessions.recordSnapshot(csync[1], {
          size: row.size ?? null,
          modifiedAt: row.modifiedAt ?? null,
          verified: true,
        })
      }
      guard.audit("gateway", { event: "conversation_sync", id: csync[1], session: s.id })
      return send(res, 200, { ok: true, sessionId: s.id, events: s.events.length })
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }

  // Delete a saved conversation through the agent's own CLI.
  const cdel = url.pathname.match(/^\/api\/conversations\/([0-9a-f-]{36})$/)
  if (cdel && req.method === "DELETE") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    try {
      const result = await deleteConversation({ cfg, ssh, id: cdel[1] })
      guard.audit("gateway", { event: "conversation_delete", id: cdel[1] })
      // Drop any gateway session that was driving that conversation, and drop
      // the cached listings that still mention it.
      for (const s of sessions.list()) {
        if (s.acpSessionId === cdel[1]) await sessions.destroy(s.id)
      }
      convCache = null
      resumeStore.data.resume = null
      resumeStore.save()
      return send(res, 200, result)
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }

  // Rename a saved conversation. The agent has no CLI or ACP method for this,
  // so the gateway drives its own TUI over SSH (see gateway/renamer.js).
  const rname = url.pathname.match(/^\/api\/conversations\/([0-9a-f-]{36})\/rename$/)
  if (rname && req.method === "POST") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    let body = ""
    try {
      for await (const chunk of req) body += chunk
    } catch {
      return send(res, 400, { error: "could not read the request body" })
    }
    let title
    try {
      title = String(JSON.parse(body || "{}").title ?? "")
    } catch {
      return send(res, 400, { error: "invalid JSON" })
    }
    if (!title.trim()) return send(res, 400, { error: "title must not be empty" })
    if (title.length > 200) return send(res, 400, { error: "title is too long" })
    try {
      const list = await listConversations({ cfg, ssh })
      const row = list.find((c) => c.id === rname[1])
      if (!row) return send(res, 404, { error: "no such conversation" })
      const result = await renamer.rename(rname[1], row.title, title)
      guard.audit("gateway", { event: "conversation_rename", id: rname[1], title: result.title })
      // The cached resume list still shows the old title.
      convCache = null
      resumeStore.data.resume = null
      resumeStore.save()
      return send(res, 200, result)
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }

  // Account quota, from the agent's own `agy usage --json`. Quota moves slowly
  // and the command costs a couple of seconds, so it is cached briefly.
  if (url.pathname === "/api/usage" && req.method === "GET") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    const now = Date.now()
    const fresh = url.searchParams.get("fresh") === "1"
    if (!fresh && usageCache && now - usageCache.at < 30_000) {
      return send(res, 200, usageCache.body)
    }
    try {
      const body = await getUsage({ cfg, ssh })
      usageCache = { at: now, body }
      return send(res, 200, body)
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }

  // The agent's own `/resume` list. GET serves the cache, POST re-reads the
  // screen (a few seconds, so it is only ever triggered by hand).
  if (url.pathname === "/api/resume") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    if (!cfg.terminal.enabled) return send(res, 404, { error: "terminal view is disabled" })
    if (req.method === "GET") {
      // A failed screen scrape must never take the gateway down: this runs on
      // every page load, and the agent's TUI can be slow or busy.
      try {
        return send(res, 200, (await buildResume({ force: false })) ?? { items: [] })
      } catch (err) {
        return send(res, 500, { error: err.message })
      }
    }
    if (req.method === "POST") {
      try {
        return send(res, 200, await buildResume({ force: true }))
      } catch (err) {
        return send(res, 500, { error: err.message })
      }
    }
    return send(res, 405, "method not allowed")
  }

  // tmux sessions behind the terminal view. Listing only; opening a terminal
  // still requires the WebSocket.
  if (url.pathname === "/api/tmux" && req.method === "GET") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    if (!cfg.terminal.enabled) return send(res, 404, { error: "terminal view is disabled" })
    try {
      return send(res, 200, { sessions: await listTerminalSessions({ cfg, ssh }) })
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }
  // Kill every session nobody is attached to, on demand.
  if (url.pathname === "/api/tmux/cleanup" && req.method === "POST") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    try {
      const killed = await killDetachedTerminalSessions({ cfg, ssh, minutes: 0 })
      guard.audit("gateway", { event: "terminal_cleanup", killed })
      return send(res, 200, { killed })
    } catch (err) {
      return send(res, 500, { error: err.message })
    }
  }
  const tkill = url.pathname.match(/^\/api\/tmux\/([\w-]+)$/)
  if (tkill && req.method === "DELETE") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    try {
      await killTerminalSession({ cfg, ssh, name: tkill[1] })
      return send(res, 200, { ok: true })
    } catch (err) {
      return send(res, 400, { error: err.message })
    }
  }
  const trename = url.pathname.match(/^\/api\/tmux\/([\w-]+)\/rename$/)
  if (trename && req.method === "POST") {
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" })
    let body = ""
    try {
      for await (const chunk of req) body += chunk
    } catch {
      return send(res, 400, { error: "could not read the request body" })
    }
    let to
    try {
      to = JSON.parse(body || "{}").to
    } catch {
      return send(res, 400, { error: "invalid JSON" })
    }
    try {
      await renameTerminalSession({ cfg, ssh, name: trename[1], to: String(to) })
      return send(res, 200, { ok: true })
    } catch (err) {
      return send(res, 400, { error: err.message })
    }
  }

  // Anything else is the static UI. No endpoint accepts a prompt over HTTP:
  // turns can only be started from an authenticated browser session over the
  // WebSocket, so the gateway cannot be scripted as an unattended driver.
  if (url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" })

  const isPage = url.pathname === "/" || url.pathname.endsWith(".html")
  const queryToken = url.searchParams.get("token")

  if (!authorized(req)) {
    // A token in the URL, or the cookie an older build left behind, is traded
    // for a session once and then dropped from the URL.
    const legacy = parseCookies(req.headers.cookie).agyssh_token
    const offered = queryToken || legacy
    // Never on the login page itself: someone who deliberately went there to
    // sign out must not be signed back in by a stale cookie.
    if (offered && url.pathname !== "/login.html" && matchesToken(offered, cfg.server.authToken)) {
      const { token } = issueSession(cfg.server.authToken, SESSION_TTL_MS)
      const next = new URL(url.href)
      next.searchParams.delete("token")
      guard.audit("gateway", { event: "auth_login", remote: req.socket.remoteAddress, via: queryToken ? "url" : "legacy-cookie" })
      return redirect(res, next.pathname + next.search, {
        "set-cookie": sessionCookieHeader(token, SESSION_TTL_MS / 1000),
      })
    }
    if (isPage && !PUBLIC_PATHS.has(url.pathname)) {
      return redirect(res, `/login.html?next=${encodeURIComponent(url.pathname + url.search)}`)
    }
    if (!PUBLIC_PATHS.has(url.pathname)) return send(res, 401, { error: "unauthorized" })
  }

  serveStatic(req, res, url.pathname)
})


// --------------------------------------------------------------- WebSocket

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
let activeClients = 0

// Reap half-open sockets. Without this, a browser that vanishes without a
// clean close leaves a counted connection (and a leaked tmux client on the
// agent host) behind, and the concurrency cap eventually locks everyone out.
function trackHeartbeat(ws) {
  ws.isAlive = true
  ws.on("pong", () => {
    ws.isAlive = true
  })
}
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate()
      continue
    }
    ws.isAlive = false
    try {
      ws.ping()
    } catch {}
  }
}, 30_000)
heartbeat.unref?.()
wss.on("close", () => clearInterval(heartbeat))

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`)
  if (url.pathname !== "/ws" && url.pathname !== "/ws/term") return socket.destroy()
  if (!authorized(req)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n")
    return socket.destroy()
  }
  if (url.pathname === "/ws/term" && !cfg.terminal.enabled) {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n")
    return socket.destroy()
  }
  // §6(c): one entitlement, one person. A second simultaneous browser is
  // almost always the same human in another tab, but a handful of them is a
  // hard stop: this gateway is not a shared service.
  if (activeClients >= cfg.compliance.maxConcurrentClients) {
    guard.audit("gateway", {
      event: "connection_rejected_too_many_clients",
      activeClients,
      remote: req.socket.remoteAddress,
    })
    socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n")
    return socket.destroy()
  }
  // Same-origin check: the browser must be talking to this origin, so a page
  // on another site cannot open a socket with the user's cookie.
  const origin = req.headers.origin
  if (origin) {
    const host = req.headers.host
    if (new URL(origin).host !== host) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n")
      return socket.destroy()
    }
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req))
})

wss.on("connection", (ws, req) => {
  trackHeartbeat(ws)
  activeClients++
  guard.audit("gateway", { event: "client_connected", remote: req.socket.remoteAddress })
  const pathname = new URL(req.url, "http://x").pathname
  if (pathname === "/ws/term") return handleTerminal(ws, req)

  let session = null
  const onEvent = (entry) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ seq: entry.seq, ...entry.payload }))
  }

  const detach = () => {
    if (!session) return
    session.off("event", onEvent)
    sessions.unpin(session.id)
  }

  const fail = (message) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "error", message }))
  }

  /**
   * Remembers what `agy conversations list` reports for a conversation, so a
   * later change can be recognised as "it moved on somewhere else". Only taken
   * when a real agent session was built — a read-only view must stay instant.
   */
  const snapshotConversation = async (id, verified = false) => {
    if (!id) return
    try {
      const row = (await listConversations({ cfg, ssh })).find((c) => c.id === id)
      if (row) {
        sessions.recordSnapshot(id, {
          size: row.size ?? null,
          modifiedAt: row.modifiedAt ?? null,
          // Only a transcript the agent's replay has confirmed is trustworthy;
          // otherwise the freshness check must keep offering a sync.
          verified: Boolean(verified),
        })
      }
    } catch {}
  }

  const attach = (s, since) => {
    detach()
    session = s
    // Pinned while a browser is watching it, so the LRU pool cannot close the
    // conversation the user is looking at.
    sessions.pin(s.id)
    session.on("event", onEvent)
    if (process.env.AGYSSH_DEBUG) {
      console.log(`[debug] attach id=${s.id.slice(0, 8)} since=${since} buffered=${s.events.length} seq=${s.seq}`)
    }
    ws.send(
      JSON.stringify({
        t: "ready",
        session: s.summary(),
        models: s.models ?? null,
        modes: s.modes ?? null,
        configOptions: s.configOptions ?? [],
        agentInfo: s.agentInfo ?? null,
      }),
    )
    for (const entry of s.replay(since)) {
      const payload = entry.payload
      // A permission request from the transcript is only actionable if it is
      // still waiting; otherwise it would reappear as a live Allow/Deny card.
      if (payload.t === "permission") {
        ws.send(
          JSON.stringify({
            seq: entry.seq,
            ...payload,
            resolved: !s.isPending(payload.requestId),
          }),
        )
      } else {
        ws.send(JSON.stringify({ seq: entry.seq, ...payload }))
      }
    }
    for (const p of s.pendingPermissions()) {
      ws.send(JSON.stringify({ ...p, replayed: true }))
    }
    if (!s.isView) void snapshotConversation(s.acpSessionId, s.inSync)
  }

  ws.on("message", async (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return fail("invalid JSON")
    }

    try {
      switch (msg.t) {
        case "new": {
          const cwd = normalizeWorkdir(msg.cwd)
          // The switch may already be on before the first message creates the
          // session, so carry it over instead of silently starting with it off.
          const s = await sessions.create({ cwd, autoApprove: Boolean(msg.autoApprove) })
          attach(s, 0)
          break
        }
        case "attach": {
          const cwd = msg.cwd ? normalizeWorkdir(msg.cwd) : undefined
          const s = await sessions.attach(msg.sessionId, { cwd })
          if (process.env.AGYSSH_DEBUG) {
            console.log(
              `[debug] attach resolved id=${s.id.slice(0, 8)} state=${s.state} buffered=${s.events.length} seq=${s.seq} acp=${s.acpSessionId}`,
            )
          }
          attach(s, msg.since ?? 0)
          break
        }
        case "viewConversation": {
          // Reading history: served from the gateway's own transcript, no agent
          // process. Falls back to loading one when the gateway has never seen
          // this conversation.
          const cwd = normalizeWorkdir(msg.cwd)
          const s = await sessions.viewConversation({
            conversationId: String(msg.conversationId),
            cwd,
          })
          attach(s, 0)
          break
        }
        case "loadConversation": {
          const cwd = normalizeWorkdir(msg.cwd)
          const s = await sessions.loadConversation({
            conversationId: String(msg.conversationId),
            cwd,
          })
          attach(s, 0)
          break
        }
        case "prompt": {
          if (!session) return fail("no session")
          const text = String(msg.text ?? "").trim()
          if (!text) return
          if (text.length > 200_000) return fail("prompt is too long")
          if (session.isView) {
            // The conversation was only being read. Echo the message straight
            // away so the browser does not wait for the agent, then connect and
            // send it for real.
            session.push({ t: "user", text })
            session.push({ t: "status", state: "view", busy: true })
            const live = await sessions.upgrade(session)
            attach(live, live.seq)
            session = live
            void snapshotConversation(live.acpSessionId, live.inSync)
            live.prompt(text, { remote: req.socket.remoteAddress, echo: false }).catch((err) => {
              if (err instanceof ComplianceError) fail(err.message)
            })
            break
          }
          // Fire and forget: the turn streams back as session/update events.
          session.prompt(text, { remote: req.socket.remoteAddress }).catch((err) => {
            if (err instanceof ComplianceError) fail(err.message)
          })
          break
        }
        case "cancel":
          session?.cancel()
          break
        case "permission":
          if (!session) return fail("no session")
          if (!session.answerPermission(msg.requestId, msg.optionId)) {
            fail("that permission request is no longer pending")
          }
          break
        case "autoApprove": {
          // Per-session "no approval" mode. Off by default; the user turns it
          // on for the conversation they are looking at.
          if (!session) return fail("no session")
          const value = Boolean(msg.value)
          if (!sessions.setAutoApprove(session.id, value)) return fail("no session")
          guard.audit("gateway", {
            event: value ? "auto_approve_on" : "auto_approve_off",
            session: session.id,
            remote: req.socket.remoteAddress,
          })
          ws.send(JSON.stringify({ t: "autoApprove", value, sessionId: session.id }))
          break
        }
        case "config":
          if (!session) return fail("no session")
          if (session.isView) return fail("先发一条消息连上 agent，再切换模型 / 强度")
          await session.setConfigOption(msg.configId, msg.value)
          break
        case "mode":
          if (!session) return fail("no session")
          if (session.isView) return fail("先发一条消息连上 agent，再切换模式")
          await session.setMode(msg.modeId)
          break
        default:
          fail(`unknown message type: ${msg.t}`)
      }
    } catch (err) {
      fail(err.message)
    }
  })

  ws.on("close", () => {
    detach()
    session = null
    activeClients = Math.max(0, activeClients - 1)
    guard.audit("gateway", { event: "client_disconnected" })
  })
})

// --------------------------------------------------------------- terminal
// Raw PTY passthrough: text frames are JSON control messages, binary frames
// are terminal bytes in both directions.

function handleTerminal(ws, req) {
  let term = null
  const fail = (message) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "error", message }))
  }

  const open = async (msg) => {
    if (term) return fail("terminal already open")
    let cwd
    try {
      cwd = normalizeWorkdir(msg.cwd)
    } catch (err) {
      return fail(err.message)
    }
    const cols = Math.max(20, Math.min(500, Number(msg.cols) || 100))
    const rows = Math.max(5, Math.min(200, Number(msg.rows) || 30))
    const conversationId = msg.conversationId ? String(msg.conversationId) : null
    const command = conversationId
      ? cfg.terminal.conversationCommand.replace("{id}", conversationId)
      : (msg.command || cfg.terminal.command)
    const name = conversationId
      ? `${cfg.terminal.sessionPrefix}-${conversationId.slice(0, 8)}`
      : `${cfg.terminal.sessionPrefix}-${String(msg.name || "main").replace(/[^A-Za-z0-9_-]/g, "")}`

    try {
      term = cfg.terminal.persistent
        ? await openTerminal({ cfg, ssh, name, cwd, cols, rows, command })
        : await openSshSession({ cfg, ssh, command, cwd, cols, rows })
    } catch (err) {
      return fail(`could not open a terminal: ${err.message}`)
    }
    guard.audit("gateway", {
      event: "terminal_open",
      name,
      cwd,
      conversationId,
      persistent: cfg.terminal.persistent,
      remote: req.socket.remoteAddress,
    })

    term.output.on("data", (buf) => {
      if (ws.readyState === ws.OPEN) ws.send(buf, { binary: true })
    })
    // The plain SSH path reports the real exit status; the tmux path only
    // tells us the attach ended.
    term.events?.on("exit", ({ code, signal }) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "exit", code, signal }))
    })
    term.events?.on("close", () => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "close" }))
    })
    term.output.on("close", () => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "close" }))
    })
    ws.send(
      JSON.stringify({
        t: "ready",
        name,
        cwd,
        cols,
        rows,
        conversationId,
        persistent: cfg.terminal.persistent,
      }),
    )
  }

  ws.on("message", async (raw, isBinary) => {
    if (isBinary) {
      if (term) term.input.write(raw)
      return
    }
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return fail("invalid JSON")
    }
    switch (msg.t) {
      case "open":
        await open(msg)
        break
      case "resize":
        if (term) {
          const cols = Math.max(20, Math.min(500, Number(msg.cols) || 100))
          const rows = Math.max(5, Math.min(200, Number(msg.rows) || 30))
          term.resize(cols, rows)
        }
        break
      case "kill":
        term?.close()
        term = null
        break
      default:
        fail(`unknown message type: ${msg.t}`)
    }
  })

  ws.on("close", () => {
    // Detach only: the tmux session keeps running on the agent host so the
    // next browser connection can attach to the same screen.
    term?.close()
    term = null
    activeClients = Math.max(0, activeClients - 1)
    guard.audit("gateway", { event: "terminal_disconnected" })
  })
}

// ------------------------------------------------------------------ startup

async function main() {
  if (cfg.ssh.mode === "ssh") {
    console.log(`[agyssh] connecting to ${cfg.ssh.username}@${cfg.ssh.host}:${cfg.ssh.port} ...`)
    await ssh.connect()
    console.log("[agyssh] ssh connected")
    ssh.on("disconnected", () => console.warn("[agyssh] ssh disconnected, will re-dial on next use"))
  }
  server.listen(cfg.server.port, cfg.server.host, () => {
    console.log(`[agyssh] config: ${configPath}`)
    console.log(`[agyssh] listening on http://${cfg.server.host}:${cfg.server.port}`)
    console.log(`[agyssh] agent auth method: ${cfg.acp.authMethod}`)
    if (!cfg.server.authToken) console.warn("[agyssh] no authToken set: only loopback clients are accepted")
  })

  // Sweep abandoned terminal sessions so agent processes do not pile up.
  if (cfg.terminal.enabled && cfg.terminal.persistent && cfg.terminal.idleKillMinutes > 0) {
    const sweep = async () => {
      try {
        const killed = await killDetachedTerminalSessions({
          cfg,
          ssh,
          minutes: cfg.terminal.idleKillMinutes,
        })
        if (killed.length) console.log(`[agyssh] closed idle terminals: ${killed.join(", ")}`)
      } catch {}
    }
    const timer = setInterval(sweep, 60_000)
    timer.unref?.()
  }
}

// One bad request must not kill the gateway: an unhandled rejection is logged
// and the process keeps serving. (Node 18 exits on an unhandled rejection by
// default, which is how a single failed `/resume` scrape used to take the whole
// web UI down.)
process.on("unhandledRejection", (err) => {
  console.error(`[agyssh] unhandled rejection: ${err?.stack ?? err}`)
})

const shutdown = async () => {
  await sessions.closeAll()
  ssh.close()
  server.close()
  process.exit(0)
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)

main().catch((err) => {
  console.error(`[agyssh] ${err.message}`)
  process.exit(1)
})
