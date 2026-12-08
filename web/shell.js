// Shared top bar for every view. The icons mirror the OpenCode web shell:
// Home / Search sessions / History on the left, the view switcher next to
// them, and a "new session" action on the right.

import { mountUsage } from "./usage.js"
import { toLogin } from "./auth.js"

const ICON = {
  home: '<path d="M2 7.5 8 2.5l6 5V14a.5.5 0 0 1-.5.5H10V10H6v4.5H2.5A.5.5 0 0 1 2 14z"/>',
  search:
    '<path d="M7 2a5 5 0 1 0 3.02 8.98l3 3a.75.75 0 0 0 1.06-1.06l-3-3A5 5 0 0 0 7 2M3.5 7a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0"/>',
  history:
    '<path d="M8 2a6 6 0 1 0 6 6 .75.75 0 0 0-1.5 0A4.5 4.5 0 1 1 8 3.5c1.2 0 2.29.47 3.1 1.23L9.5 6.3a.4.4 0 0 0 .28.7H13a.4.4 0 0 0 .4-.4V4a.4.4 0 0 0-.68-.28l-.66.66A5.98 5.98 0 0 0 8 2m-.75 2.75v3.19l2.03 1.35a.75.75 0 1 0 .84-1.24L8.75 7.1V4.75a.75.75 0 0 0-1.5 0"/>',
  terminal:
    '<path d="M2 3.5A1.5 1.5 0 0 1 3.5 2h9A1.5 1.5 0 0 1 14 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5zm1.5 0v9h9v-9zm1.72 1.72a.75.75 0 0 1 1.06 0L8.06 7l-1.78 1.78a.75.75 0 1 1-1.06-1.06L6.94 7 5.22 5.28a.75.75 0 0 1 0-1.06M9 9.25h2.5a.75.75 0 0 1 0 1.5H9a.75.75 0 0 1 0-1.5"/>',
  chat: '<path d="M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 11H7.62l-2.78 2.32A.4.4 0 0 1 4.2 13V11A1.5 1.5 0 0 1 2.5 9.5z"/>',
  plus: '<path d="M8 2.75a.75.75 0 0 1 .75.75v3.75h3.75a.75.75 0 0 1 0 1.5H8.75v3.75a.75.75 0 0 1-1.5 0V8.75H3.5a.75.75 0 0 1 0-1.5h3.75V3.5A.75.75 0 0 1 8 2.75"/>',
}

const svg = (d) => `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">${d}</svg>`

/**
 * @param {object} opts
 * @param {"chat"|"term"|"sessions"} opts.active
 * @param {string} [opts.title]   shown next to the icons (session / project)
 * @param {string} [opts.newHref]   unused: "new conversation" lives in the left
 *   sidebar of the chat view, next to the /resume refresh button
 * @param {string} [opts.extra]   raw HTML appended to the right side
 * @param {() => void} [opts.onTerminal]  when set, the terminal icon becomes a
 *   toggle for an in-page panel instead of a link to /term.html
 */
export function mountTopbar({ active, title = "", newHref = "/?new=1", extra = "", onTerminal } = {}) {
  const el = document.getElementById("topbar")
  if (!el) return
  const termIcon = onTerminal
    ? `<button class="tb-icon${active === "term" ? " on" : ""}" id="tb-terminal" type="button" title="终端（当前对话的 SSH 终端）">${svg(ICON.terminal)}</button>`
    : `<a class="tb-icon${active === "term" ? " on" : ""}" href="/term.html" title="终端视图（SSH 原生）">${svg(ICON.terminal)}</a>`
  el.innerHTML = `
    <div class="tb-left">
      <a class="tb-icon" href="/sessions" title="Home（会话列表）">${svg(ICON.home)}</a>
      <a class="tb-icon" href="/sessions#search" title="搜索会话">${svg(ICON.search)}</a>
      <a class="tb-icon" href="/sessions" title="历史">${svg(ICON.history)}</a>
      <span class="tb-sep"></span>
      <a class="tb-icon${active === "chat" ? " on" : ""}" href="/" title="聊天视图">${svg(ICON.chat)}</a>
      ${termIcon}
      <span class="tb-title" id="tb-title"></span>
    </div>
    <div class="tb-right">
      ${extra}
      <span id="ag-blackhole-slot" class="tb-slot"></span>
      <span id="ag-usage-slot" class="tb-slot usage"></span>
      <button class="tb-btn" id="tb-logout" type="button" title="退出登录（会话失效后需重新登录）">退出</button>
    </div>`
  const t = document.getElementById("tb-title")
  if (t) t.textContent = title
  if (onTerminal) {
    document.getElementById("tb-terminal")?.addEventListener("click", onTerminal)
  }
  // Quota lives in the bar on every view; it refreshes only when asked to.
  mountUsage()
  document.getElementById("tb-logout")?.addEventListener("click", async () => {
    await fetch("/api/logout", { method: "POST" }).catch(() => {})
    toLogin()
  })
}

/** Updates the title text without rebuilding the bar. */
export function setTopbarTitle(text) {
  const t = document.getElementById("tb-title")
  if (t) t.textContent = text ?? ""
}
