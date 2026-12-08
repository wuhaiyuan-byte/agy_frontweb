// Shared sidebar behaviour: drag-to-resize and scroll persistence.
// Loaded by both the chat and the terminal view.

const KEY = "agyssh-sidebar-w"
const MIN = 180
const MAX = 560
const DEFAULT = 260

export function initSidebarResize(handleId = "sidebar-resizer") {
  const handle = document.getElementById(handleId)
  if (!handle) return

  const apply = (w) => {
    const clamped = Math.max(MIN, Math.min(MAX, Math.round(w)))
    document.documentElement.style.setProperty("--sidebar-w", `${clamped}px`)
    return clamped
  }

  const saved = Number(localStorage.getItem(KEY))
  if (saved >= MIN && saved <= MAX) apply(saved)

  let dragging = false
  handle.addEventListener("mousedown", (e) => {
    dragging = true
    handle.classList.add("dragging")
    document.body.style.userSelect = "none"
    e.preventDefault()
  })
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return
    const w = apply(e.clientX)
    localStorage.setItem(KEY, String(w))
  })
  window.addEventListener("mouseup", () => {
    if (!dragging) return
    dragging = false
    handle.classList.remove("dragging")
    document.body.style.userSelect = ""
  })
  // Double-click restores the default width.
  handle.addEventListener("dblclick", () => {
    apply(DEFAULT)
    localStorage.removeItem(KEY)
  })
}
