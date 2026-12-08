// Client side of the login flow.
//
// The server sets an HttpOnly session cookie that expires; page JS never sees
// the access token. When a call comes back 401 the session is gone, so the page
// goes to the login page instead of rendering a broken UI.

export function toLogin() {
  location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`
}

/**
 * `fetch` for gateway APIs: a 401 sends the user to the login page.
 * It never resolves in that case, because the page is on its way out.
 */
export async function apiFetch(url, opts) {
  const res = await fetch(url, opts)
  if (res.status === 401) {
    toLogin()
    await new Promise(() => {})
  }
  return res
}

/** False once the session has expired; a network blip is not a logout. */
export async function sessionAlive() {
  try {
    const res = await fetch("/api/auth")
    if (!res.ok) return true
    const body = await res.json()
    return Boolean(body?.authenticated)
  } catch {
    return true
  }
}
