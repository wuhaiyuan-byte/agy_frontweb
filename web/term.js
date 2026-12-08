// Web SSH terminal.
//
// The backend is a plain SSH client: it opens a PTY on the agent host, runs the
// command, and streams bytes both ways. Everything here is presentation — the
// remote program draws whatever it draws, this page just renders it.

import { initSidebarResize } from "/sidebar.js"
import { mountTopbar, setTopbarTitle } from "/shell.js"
import { apiFetch, sessionAlive, toLogin } from "/auth.js"
import { mountBlackHole } from "/blackhole.js"

const $ = (id) => document.getElementById(id)
const params = new URLSearchParams(location.search)
const cwdParam = params.get("cwd") || ""
const statusEl = $("term-status")
const panesEl = $("term-panes")
const tabsEl = $("term-tabs")

// Shared top bar; the terminal-specific actions live in its right-hand slot.
mountTopbar({
  active: "term",
  title: "",
  newHref: "/term.html",
  extra: `
    <button id="term-font-dec" class="tb-btn" type="button" title="缩小字号">A-</button>
    <button id="term-font-inc" class="tb-btn" type="button" title="放大字号">A+</button>
    <button id="term-abort" class="tb-btn" type="button" title="中断当前操作（等同按 Esc）">终止</button>
    <button id="term-conversations" class="tb-btn" type="button" title="打开 agy 自己的对话列表（/resume）">对话</button>
    <button id="term-cleanup" class="tb-btn" type="button" title="关掉所有没连着的会话">清理 <b id="ts-clean-count"></b></button>`,
})

function setStatus(text, isError = false) {
  statusEl.textContent = text
  statusEl.classList.toggle("err", isError)
}

// ------------------------------------------------------------------ theme

const DARK = {
  background: "#0b0d10",
  foreground: "#e6e8eb",
  cursor: "#e6e8eb",
  selectionBackground: "rgba(255,255,255,0.22)",
  black: "#1c1f24",
  red: "#f17471",
  green: "#6bd586",
  yellow: "#f2cf76",
  blue: "#7698fd",
  magenta: "#9e99f7",
  cyan: "#65d9eb",
  white: "#dbdbdb",
  brightBlack: "#808080",
  brightRed: "#f29b96",
  brightGreen: "#96e3a6",
  brightYellow: "#f3da9b",
  brightBlue: "#a2bcff",
  brightMagenta: "#b9b8f5",
  brightCyan: "#a3e4ef",
  brightWhite: "#fafafa",
}

const Terminal = window.Terminal
const CanvasAddon = window.CanvasAddon?.CanvasAddon ?? window.CanvasAddon

let fontSize = Number(localStorage.getItem("agyssh-term-font")) || 13

function makeTerminal() {
  const term = new Terminal({
    cursorBlink: true,
    allowProposedApi: true,
    // The DOM renderer repaints a node per cell, which is what makes heavy
    // output stutter. The canvas renderer draws to one surface instead.
    scrollback: 10000,
    fontFamily:
      'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace',
    fontSize,
    lineHeight: 1.35,
    theme: DARK,
  })
  // Canvas renderer, when the addon is available.
  if (CanvasAddon) {
    try {
      term.loadAddon(new CanvasAddon())
    } catch {}
  }
  return term
}

// -------------------------------------------------------------------- tabs

const tabs = []
let activeId = null
let nextId = 1

function activeTab() {
  return tabs.find((t) => t.id === activeId) ?? null
}

/** Character cell size, measured once from the real font. */
let cell = null
function measureCell() {
  if (cell) return cell
  const probe = document.createElement("span")
  probe.style.cssText =
    'position:absolute;visibility:hidden;white-space:pre;font:13px ui-monospace,Menlo,Consolas,monospace'
  probe.textContent = "MMMMMMMMMM"
  document.body.appendChild(probe)
  const w = probe.getBoundingClientRect().width / 10
  probe.remove()
  cell = { w: w > 2 ? w : 7.8, h: 13 * 1.35 }
  return cell
}

function measure(tab) {
  const c = measureCell()
  const box = tab.host.getBoundingClientRect()
  const pad = 18
  const cols = Math.floor((box.width - pad) / c.w)
  const rows = Math.floor((box.height - pad) / c.h)
  // Before layout settles the box can be ~0; fall back rather than ask the
  // remote for a 5-row terminal it would then have to redraw.
  return {
    cols: cols > 20 ? Math.min(500, cols) : 100,
    rows: rows > 5 ? Math.min(200, rows) : 30,
  }
}

function fit(tab, force = false) {
  if (!tab) return
  const { cols, rows } = measure(tab)
  if (!force && cols === tab.cols && rows === tab.rows) return
  tab.cols = cols
  tab.rows = rows
  tab.term.resize(cols, rows)
  if (tab.ready) tab.ws?.send(JSON.stringify({ t: "resize", cols, rows }))
}

function renderTabs() {
  tabsEl.innerHTML = ""
  for (const t of tabs) {
    const el = document.createElement("div")
    el.className = `tab${t.id === activeId ? " active" : ""}`
    el.innerHTML = `<span class="n"></span><span class="x" title="关闭">×</span>`
    el.querySelector(".n").textContent = t.title
    el.addEventListener("click", () => switchTab(t.id))
    el.querySelector(".x").addEventListener("click", (e) => {
      e.stopPropagation()
      closeTab(t.id)
    })
    tabsEl.appendChild(el)
  }
  const add = document.createElement("div")
  add.className = "tab tab-new"
  add.textContent = "+"
  add.title = "新终端"
  add.addEventListener("click", () => createTab({}))
  tabsEl.appendChild(add)
}

function switchTab(id) {
  activeId = id
  for (const t of tabs) t.pane.classList.toggle("active", t.id === id)
  renderTabs()
  const tab = activeTab()
  if (tab) {
    setTopbarTitle(tab.label)
    fit(tab, true)
    tab.term.focus()
  }
  renderConversations()
}

function closeTab(id) {
  const i = tabs.findIndex((t) => t.id === id)
  if (i < 0) return
  const [tab] = tabs.splice(i, 1)
  try {
    tab.ws?.close()
  } catch {}
  try {
    tab.term.dispose()
  } catch {}
  tab.pane.remove()
  if (activeId === id) {
    const next = tabs[i] ?? tabs[i - 1]
    activeId = next ? next.id : null
  }
  if (!tabs.length) createTab({})
  else switchTab(activeId)
}

function createTab({ conversationId, name, command }) {
  // Reuse an existing tab for the same conversation.
  if (conversationId) {
    const existing = tabs.find((t) => t.conversationId === conversationId)
    if (existing) return switchTab(existing.id)
  }

  const id = nextId++
  const pane = document.createElement("div")
  pane.className = "term-pane"
  const host = document.createElement("div")
  host.className = "term-host"
  pane.appendChild(host)
  panesEl.appendChild(pane)

  const term = makeTerminal()
  term.open(host)

  const tab = {
    id,
    pane,
    host,
    term,
    ws: null,
    ready: false,
    cols: 0,
    rows: 0,
    backoff: 500,
    conversationId: conversationId ?? null,
    command: command ?? null,
    title: conversationId ? conversationId.slice(0, 8) : (name ?? `终端 ${id}`),
    label: "",
    selection: "",
  }
  tabs.push(tab)

  term.onData((data) => {
    if (tab.ws?.readyState === WebSocket.OPEN && tab.ready) {
      tab.ws.send(new TextEncoder().encode(data))
    }
  })
  term.onSelectionChange(() => {
    tab.selection = term.getSelection()
  })

  pane.addEventListener("contextmenu", (e) => {
    e.preventDefault()
    showMenu(e.clientX, e.clientY, tab)
  })

  switchTab(id)
  connect(tab)
  return tab
}

function connect(tab) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:"
  const ws = new WebSocket(`${proto}//${location.host}/ws/term`)
  ws.binaryType = "arraybuffer"
  tab.ws = ws

  ws.addEventListener("open", () => {
    tab.backoff = 500
    const size = measure(tab)
    tab.cols = size.cols
    tab.rows = size.rows
    tab.term.resize(size.cols, size.rows)
    ws.send(
      JSON.stringify({
        t: "open",
        cols: size.cols,
        rows: size.rows,
        cwd: cwdParam,
        name: `t${tab.id}`,
        conversationId: tab.conversationId ?? undefined,
        command: tab.command ?? undefined,
      }),
    )
  })

  ws.addEventListener("message", (ev) => {
    if (ev.data instanceof ArrayBuffer) {
      tab.term.write(new Uint8Array(ev.data))
      return
    }
    let msg
    try {
      msg = JSON.parse(ev.data)
    } catch {
      return
    }
    if (msg.t === "ready") {
      tab.ready = true
      tab.label = `${msg.name} · ${msg.cwd}`
      if (tab.conversationId) tab.title = msg.conversationId.slice(0, 8)
      if (tab.id === activeId) {
        setTopbarTitle(tab.label)
        setStatus(
          msg.persistent
            ? "已连接（tmux 保持模式）— 刷新页面不会中断它。"
            : "已连接 — 直连 SSH。关掉这个页面远端进程就会结束。",
        )
      }
      renderTabs()
      fit(tab, true)
      renderConversations()
    } else if (msg.t === "exit") {
      const how = msg.signal ? `信号 ${msg.signal}` : `退出码 ${msg.code ?? 0}`
      tab.term.writeln(`\r\n\x1b[2m[进程已结束：${how}]\x1b[0m`)
      if (tab.id === activeId) setStatus(`远端进程已结束（${how}）`)
      tab.ready = false
    } else if (msg.t === "close") {
      tab.ready = false
    } else if (msg.t === "error") {
      tab.term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`)
      if (tab.id === activeId) setStatus(msg.message, true)
    }
  })

  ws.addEventListener("close", () => {
    sessionAlive().then((alive) => {
      if (!alive) toLogin()
    })
    tab.ready = false
    if (!tabs.includes(tab)) return
    if (tab.id === activeId) setStatus("连接断开，重连中…")
    setTimeout(() => {
      if (tabs.includes(tab)) connect(tab)
    }, tab.backoff)
    tab.backoff = Math.min(tab.backoff * 2, 8000)
  })

  ws.addEventListener("error", () => ws.close())
}

// ------------------------------------------------------------ copy / paste

async function copySelection(tab) {
  const text = tab.term.getSelection() || tab.selection
  if (!text) return setStatus("没有选中内容")
  try {
    await navigator.clipboard.writeText(text)
    setStatus(`已复制 ${text.length} 个字符`)
  } catch {
    setStatus("复制失败：浏览器拒绝了剪贴板访问", true)
  }
}

async function pasteClipboard(tab) {
  try {
    const text = await navigator.clipboard.readText()
    if (text && tab.ws?.readyState === WebSocket.OPEN && tab.ready) {
      tab.ws.send(new TextEncoder().encode(text))
    }
  } catch {
    setStatus("粘贴失败：浏览器拒绝了剪贴板访问", true)
  }
}

const menu = $("term-menu")
function showMenu(x, y, tab) {
  menu.hidden = false
  menu.style.left = `${Math.min(x, innerWidth - 170)}px`
  menu.style.top = `${Math.min(y, innerHeight - 130)}px`
  menu.dataset.tab = String(tab.id)
}
function hideMenu() {
  menu.hidden = true
}
menu.addEventListener("click", (e) => {
  const act = e.target.closest("button")?.dataset.act
  const tab = tabs.find((t) => String(t.id) === menu.dataset.tab)
  hideMenu()
  if (!tab || !act) return
  if (act === "copy") copySelection(tab)
  else if (act === "paste") pasteClipboard(tab)
  else if (act === "clear") tab.term.clear()
  else if (act === "selectall") tab.term.selectAll()
  tab.term.focus()
})
document.addEventListener("click", hideMenu)

// Ctrl+Shift+C / Ctrl+Shift+V, the terminal convention.
document.addEventListener("keydown", (e) => {
  const tab = activeTab()
  if (!tab) return
  if (e.ctrlKey && e.shiftKey && (e.key === "C" || e.key === "c")) {
    e.preventDefault()
    copySelection(tab)
  } else if (e.ctrlKey && e.shiftKey && (e.key === "V" || e.key === "v")) {
    e.preventDefault()
    pasteClipboard(tab)
  } else if (e.ctrlKey && (e.key === "=" || e.key === "+")) {
    e.preventDefault()
    setFont(fontSize + 1)
  } else if (e.ctrlKey && e.key === "-") {
    e.preventDefault()
    setFont(fontSize - 1)
  }
})

function setFont(size) {
  fontSize = Math.max(9, Math.min(24, size))
  localStorage.setItem("agyssh-term-font", String(fontSize))
  cell = null
  for (const t of tabs) {
    t.term.options.fontSize = fontSize
    fit(t, true)
  }
}
$("term-font-dec").addEventListener("click", () => setFont(fontSize - 1))
$("term-font-inc").addEventListener("click", () => setFont(fontSize + 1))

// ------------------------------------------------------- bottom input box

const inputBox = $("term-input")
$("term-input-row").addEventListener("submit", (e) => {
  e.preventDefault()
  sendInput()
})
inputBox.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.shiftKey) {
    e.preventDefault()
    const start = inputBox.selectionStart
    const end = inputBox.selectionEnd
    inputBox.value = inputBox.value.slice(0, start) + "\n" + inputBox.value.slice(end)
    inputBox.selectionStart = inputBox.selectionEnd = start + 1
  }
})

function sendInput() {
  const tab = activeTab()
  const text = inputBox.value
  if (!tab || !text || tab.ws?.readyState !== WebSocket.OPEN || !tab.ready) return
  tab.ws.send(new TextEncoder().encode(text + "\r"))
  inputBox.value = ""
  tab.term.focus()
}

// Abort: the agent's TUI treats Esc as "go back / dismiss", which is what
// interrupts a running turn.
$("term-abort").addEventListener("click", () => {
  const tab = activeTab()
  if (!tab || tab.ws?.readyState !== WebSocket.OPEN || !tab.ready) return
  tab.ws.send(new TextEncoder().encode("\x1b"))
  tab.term.focus()
})

// The conversation list is the agent's own picker — send the slash command
// into the PTY rather than re-implementing it. The TUI wants CR, not LF.
$("term-conversations").addEventListener("click", () => {
  const tab = activeTab()
  if (!tab || tab.ws?.readyState !== WebSocket.OPEN || !tab.ready) return
  tab.ws.send(new TextEncoder().encode("/resume\r"))
  tab.term.focus()
})

// ------------------------------------------------------- /resume list (1:1)
// Read off the agent's own picker screen by the gateway; nothing here touches
// the agent's database. Order is the picker's order — no re-sorting.

const tsConvs = $("ts-convs")
const tsSearch = $("ts-search")
const tsRefresh = $("ts-refresh")
const tsCount = $("ts-count")
let convCache = []

function renderConversations() {
  const raw = (tsSearch.value || "").trim()
  const scoped = /^title:(.*)$/i.exec(raw)
  const q = (scoped ? scoped[1] : raw).trim().toLowerCase()
  const rows = q ? convCache.filter((c) => c.title.toLowerCase().includes(q)) : convCache

  if (tsCount) tsCount.textContent = q ? `${rows.length}/${convCache.length}` : `${convCache.length}`

  const currentId = activeTab()?.conversationId ?? null
  tsConvs.innerHTML = ""
  if (!rows.length) {
    const empty = document.createElement("div")
    empty.className = "ts-item"
    empty.style.cursor = "default"
    empty.textContent = q ? "没有匹配的对话" : "（还没有数据，点「刷新」）"
    tsConvs.appendChild(empty)
    return
  }
  for (const c of rows) {
    const a = document.createElement("a")
    a.className = `ts-item${currentId && c.id === currentId ? " current" : ""}`
    a.title = `${c.title}\n${c.steps} steps · ${c.ago} ago${c.workspace ? `\n工作目录: ${c.workspace}` : ""}`
    a.innerHTML = `
      <div class="ts-top"><span class="ts-name"></span><span class="ts-steps"></span></div>`
    a.querySelector(".ts-name").textContent = c.title
    a.querySelector(".ts-steps").textContent = `${c.steps} steps · ${c.ago}`
    if (c.workspace) {
      const ws = document.createElement("span")
      ws.className = "ts-ws"
      ws.textContent = c.workspace
      a.appendChild(ws)
    }
    a.addEventListener("click", (e) => {
      e.preventDefault()
      if (!c.id) return
      createTab({ conversationId: c.id })
    })
    tsConvs.appendChild(a)
  }
}

async function loadResume(force = false) {
  if (tsRefresh) {
    tsRefresh.disabled = true
    tsRefresh.textContent = force ? "读取中…" : "刷新"
  }
  try {
    const res = await apiFetch("/api/resume", force ? { method: "POST" } : undefined)
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
    convCache = (await res.json()).items ?? []
    renderConversations()
  } catch (err) {
    tsConvs.innerHTML = ""
    const empty = document.createElement("div")
    empty.className = "ts-item"
    empty.style.cursor = "default"
    empty.textContent = `读取失败：${err.message}`
    tsConvs.appendChild(empty)
  } finally {
    if (tsRefresh) {
      tsRefresh.disabled = false
      tsRefresh.textContent = "刷新"
    }
  }
}

tsSearch.addEventListener("input", renderConversations)
tsRefresh?.addEventListener("click", () => loadResume(true))

// Cleanup only makes sense in tmux mode; hide the button otherwise.
apiFetch("/api/health")
  .then((r) => r.json())
  .then((h) => {
    if (!h.terminalPersistent) $("term-cleanup").hidden = true
  })
  .catch(() => {})

$("term-cleanup").addEventListener("click", async () => {
  const n = Number($("ts-clean-count")?.textContent || 0)
  if (!n) return setStatus("没有可清理的会话")
  if (!confirm(`关掉 ${n} 个没连着的终端会话？\n\n里面正在跑的 agent 进程会被杀掉。`)) return
  const res = await apiFetch("/api/tmux/cleanup", { method: "POST" })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) return setStatus(`清理失败：${body.error ?? res.status}`, true)
  setStatus(body.killed?.length ? `已关掉 ${body.killed.length} 个会话` : "没有可清理的会话")
})

// ------------------------------------------------------------------- boot

new ResizeObserver(() => fit(activeTab())).observe(panesEl)
window.addEventListener("resize", () => fit(activeTab()))

createTab({ conversationId: params.get("conversation") || null })
loadResume()
initSidebarResize()

mountBlackHole()
