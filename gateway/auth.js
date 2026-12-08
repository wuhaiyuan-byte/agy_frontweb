import crypto from "node:crypto"

// Session tokens are stateless: an HMAC over the payload, keyed by a value
// derived from the configured access token. Nothing is stored server-side, so
// sessions survive a gateway restart, and rotating `server.authToken`
// invalidates every session at once.

const LABEL = "agyssh-session-v1"

function key(authToken) {
  return crypto.createHmac("sha256", authToken).update(LABEL).digest()
}

/** @returns {{token: string, exp: number}} */
export function issueSession(authToken, ttlMs, now = Date.now()) {
  const payload = {
    iat: now,
    exp: now + ttlMs,
    n: crypto.randomBytes(8).toString("base64url"),
  }
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  const sig = crypto.createHmac("sha256", key(authToken)).update(body).digest("base64url")
  return { token: `${body}.${sig}`, exp: payload.exp }
}

/** @returns {{iat: number, exp: number} | null} null when malformed, forged or expired */
export function verifySession(authToken, token, now = Date.now()) {
  if (typeof token !== "string") return null
  const dot = token.indexOf(".")
  if (dot <= 0) return null
  const body = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const want = crypto.createHmac("sha256", key(authToken)).update(body).digest("base64url")
  const a = Buffer.from(sig)
  const b = Buffer.from(want)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  let payload
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"))
  } catch {
    return null
  }
  if (typeof payload?.exp !== "number" || payload.exp <= now) return null
  return { iat: payload.iat, exp: payload.exp }
}

/** Constant-time comparison of a submitted token with the configured one. */
export function matchesToken(candidate, authToken) {
  if (typeof candidate !== "string" || !authToken) return false
  const a = Buffer.from(candidate)
  const b = Buffer.from(authToken)
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true
  // URLSearchParams decodes "+" as a space, which breaks base64 tokens pasted
  // into a link unescaped. Accept both `a+b=` and `a b=`.
  const fixed = Buffer.from(candidate.replace(/ /g, "+"))
  return fixed.length === b.length && crypto.timingSafeEqual(fixed, b)
}
