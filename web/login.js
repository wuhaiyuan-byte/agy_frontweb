// Login page: trades the access token for a session cookie (see
// gateway/auth.js). The token itself is never stored in the browser — the
// server sets an HttpOnly cookie that expires.

const form = document.getElementById("form")
const input = document.getElementById("token")
const err = document.getElementById("err")
const submit = document.getElementById("submit")

const params = new URLSearchParams(location.search)
// Only same-origin paths, so a crafted `next` cannot bounce the user elsewhere.
function safeNext() {
  const next = params.get("next") || "/"
  return next.startsWith("/") && !next.startsWith("//") ? next : "/"
}

form.addEventListener("submit", async (e) => {
  e.preventDefault()
  const token = input.value.trim()
  if (!token) {
    err.textContent = "请输入访问令牌"
    return
  }
  err.textContent = ""
  submit.disabled = true
  submit.textContent = "登录中…"
  try {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      err.textContent = res.status === 401 ? "令牌不对" : (body.error || `HTTP ${res.status}`)
      input.select()
      return
    }
    if (body.expiresAt) {
      const hours = Math.max(1, Math.round((body.expiresAt - Date.now()) / 3600_000))
      document.getElementById("ttl").textContent = String(hours)
    }
    location.replace(safeNext())
  } catch (e2) {
    err.textContent = `连不上网关：${e2.message}`
  } finally {
    submit.disabled = false
    submit.textContent = "登录"
  }
})

// Already logged in? Go straight through.
fetch("/api/auth")
  .then((r) => r.json())
  .then((d) => {
    if (d?.authenticated) location.replace(safeNext())
  })
  .catch(() => {})
