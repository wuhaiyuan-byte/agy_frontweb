import fs from "node:fs"
import path from "node:path"

/**
 * Compliance guardrails.
 *
 * Google Antigravity Additional Terms §6 permits wrapping the unmodified
 * Antigravity harness with a third-party user interface (e.g. over the Agent
 * Client Protocol). It forbids:
 *   (a) using Antigravity credentials (OAuth tokens) directly in third-party
 *       software outside the official runtime,
 *   (b) modifying/bypassing the runtime or repurposing the harness as a raw
 *       model proxy for an external agent loop,
 *   (c) sharing, pooling or reselling individual entitlements across users.
 *
 * This module enforces the machine-checkable parts of that:
 *   - the gateway never reads credential files (see assertNotCredentialPath)
 *   - prompts are rate limited and audited (see PromptGuard)
 *   - the service is single-user (enforced in index.js via auth)
 */

/** Paths the gateway must never read or write on the agent's behalf. */
const CREDENTIAL_PATTERNS = [
  // Antigravity / Gemini
  /(^|\/)\.gemini(\/|$)/,
  /(^|\/)antigravity-oauth-token$/,
  /(^|\/)jetski-standalone-oauth-token$/,
  // Google Cloud
  /(^|\/)\.config\/gcloud(\/|$)/,
  /(^|\/)gcloud\/application_default_credentials\.json$/,
  /(^|\/)application_default_credentials\.json$/,
  /(^|\/)service[_-]?account[^/]*\.json$/i,
  // Generic secrets
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.netrc$/,
  /(^|\/)\.env$/,
  // .env.local, .env.production, ... but NOT the committed templates
  /(^|\/)\.env\.(?!example|sample|template|dist)[\w.-]+$/,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)$/,
  /(^|\/)[^/]*\.pem$/,
  /(^|\/)[^/]*\.key$/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)\.git-credentials$/,
]

export class ComplianceError extends Error {
  constructor(message) {
    super(message)
    this.name = "ComplianceError"
  }
}

/**
 * Throws if the path points at (or inside) a credential location.
 * Used by the ACP fs/* proxy so the web UI can never be used to exfiltrate
 * the Antigravity OAuth token or any other secret from the agent host.
 */
export function assertNotCredentialPath(filePath) {
  const p = path.posix.normalize(String(filePath).replace(/\\/g, "/"))
  for (const re of CREDENTIAL_PATTERNS) {
    if (re.test(p)) {
      throw new ComplianceError(
        `refusing to touch a credential path from the web UI: ${p}`,
      )
    }
  }
  return p
}

/** Sliding-window rate limiter, one bucket per session. */
class Window {
  constructor(limit, windowMs) {
    this.limit = limit
    this.windowMs = windowMs
    this.hits = []
  }
  take(now = Date.now()) {
    const cutoff = now - this.windowMs
    while (this.hits.length && this.hits[0] < cutoff) this.hits.shift()
    if (this.hits.length >= this.limit) return false
    this.hits.push(now)
    return true
  }
}

/**
 * Gates every prompt turn.
 *
 * - hard rate limit, so the gateway cannot be used as an unattended batch
 *   driver (a human cannot out-type this, an automation script can)
 * - append-only audit log, so interactive human use can be demonstrated if
 *   automated enforcement ever flags the account
 */
export class PromptGuard {
  #limit
  #windowMs
  #auditFile
  #buckets = new Map()

  constructor({ maxPerMinute = 12, auditFile } = {}) {
    this.#limit = maxPerMinute
    this.#windowMs = 60_000
    this.#auditFile = auditFile
  }

  /** @returns {true} or throws ComplianceError */
  check(sessionId, meta = {}) {
    let w = this.#buckets.get(sessionId)
    if (!w) {
      w = new Window(this.#limit, this.#windowMs)
      this.#buckets.set(sessionId, w)
    }
    if (!w.take()) {
      this.#audit(sessionId, { event: "prompt_rejected_rate_limit", ...meta })
      throw new ComplianceError(
        `rate limit: at most ${this.#limit} prompts per minute per session. ` +
          `This gateway is for interactive human use only.`,
      )
    }
    this.#audit(sessionId, { event: "prompt", ...meta })
    return true
  }

  audit(sessionId, record) {
    this.#audit(sessionId, record)
  }

  #audit(sessionId, record) {
    if (!this.#auditFile) return
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      sessionId,
      ...record,
    })
    try {
      fs.mkdirSync(path.dirname(this.#auditFile), { recursive: true })
      fs.appendFileSync(this.#auditFile, line + "\n")
    } catch {
      // Auditing must never break a session.
    }
  }
}
