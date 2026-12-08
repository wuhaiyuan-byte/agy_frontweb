// Reusable web-SSH terminal.
//
// The backend is a plain SSH client: it opens a PTY on the agent host, runs the
// command, and streams bytes both ways. Everything here is presentation.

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

const FONT_KEY = "agyssh-term-font"
let fontSize = Number(localStorage.getItem(FONT_KEY)) || 13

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

function makeTerminal() {
  const Terminal = window.Terminal
  const CanvasAddon = window.CanvasAddon?.CanvasAddon ?? window.CanvasAddon
  const term = new Terminal({
    cursorBlink: true,
    allowProposedApi: true,
    // The DOM renderer repaints a node per cell, which makes heavy output
    // stutter. The canvas renderer draws to one surface instead.
    scrollback: 10000,
    fontFamily:
      'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace',
    fontSize,
    lineHeight: 1.35,
    theme: DARK,
  })
  if (CanvasAddon) {
    try {
      term.loadAddon(new CanvasAddon())
    } catch {}
  }
  return term
}

export function setTermFont(size) {
  fontSize = Math.max(9, Math.min(24, size))
  localStorage.setItem(FONT_KEY, String(fontSize))
  cell = null
  return fontSize
}

export function getTermFont() {
  return fontSize
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.host          where xterm mounts
 * @param {string} [opts.cwd]
 * @param {string} [opts.conversationId]   open this saved conversation
 * @param {string} [opts.command]          override the command
 * @param {string} [opts.name]
 * @param {(text: string, isError?: boolean) => void} [opts.onStatus]
 * @param {(info: object) => void} [opts.onReady]
 * @param {(info: object) => void} [opts.onExit]
 */
export function createTerminal({ host, cwd = "", conversationId = null, command = null, name = null, onStatus, onReady, onExit }) {
  const term = makeTerminal()
  term.open(host)

  const t = {
    term,
    ws: null,
    ready: false,
    cols: 0,
    rows: 0,
    backoff: 500,
    disposed: false,
    reconnectTimer: null,
    label: "",
    conversationId,
  }

  const say = (text, isError) => onStatus?.(text, isError)

  function measure() {
    const c = measureCell()
    const box = host.getBoundingClientRect()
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

  function fit(force = false) {
    if (t.disposed) return
    const { cols, rows } = measure()
    if (!force && cols === t.cols && rows === t.rows) return
    t.cols = cols
    t.rows = rows
    term.resize(cols, rows)
    if (t.ready) t.ws?.send(JSON.stringify({ t: "resize", cols, rows }))
  }

  function connect() {
    if (t.disposed) return
    const proto = location.protocol === "https:" ? "wss:" : "ws:"
    const ws = new WebSocket(`${proto}//${location.host}/ws/term`)
    ws.binaryType = "arraybuffer"
    t.ws = ws

    ws.addEventListener("open", () => {
      t.backoff = 500
      const size = measure()
      t.cols = size.cols
      t.rows = size.rows
      term.resize(size.cols, size.rows)
      ws.send(
        JSON.stringify({
          t: "open",
          cols: size.cols,
          rows: size.rows,
          cwd,
          name: name ?? `t${Math.floor(Math.random() * 1e6)}`,
          conversationId: t.conversationId ?? undefined,
          command: command ?? undefined,
        }),
      )
    })

    ws.addEventListener("message", (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data))
        return
      }
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (msg.t === "ready") {
        t.ready = true
        t.label = `${msg.name} · ${msg.cwd}`
        say(
          msg.persistent
            ? "已连接（tmux 保持模式）— 刷新页面不会中断它。"
            : "已连接 — 直连 SSH。关掉这个面板远端进程就会结束。",
        )
        fit(true)
        onReady?.(msg)
      } else if (msg.t === "exit") {
        const how = msg.signal ? `信号 ${msg.signal}` : `退出码 ${msg.code ?? 0}`
        term.writeln(`\r\n\x1b[2m[进程已结束：${how}]\x1b[0m`)
        say(`远端进程已结束（${how}）`)
        t.ready = false
        onExit?.(msg)
      } else if (msg.t === "close") {
        t.ready = false
      } else if (msg.t === "error") {
        term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`)
        say(msg.message, true)
      }
    })

    ws.addEventListener("close", () => {
      t.ready = false
      if (t.disposed) return
      say("连接断开，重连中…")
      t.reconnectTimer = setTimeout(connect, t.backoff)
      t.backoff = Math.min(t.backoff * 2, 8000)
    })
    ws.addEventListener("error", () => ws.close())
  }

  term.onData((data) => {
    if (t.ws?.readyState === WebSocket.OPEN && t.ready) {
      t.ws.send(new TextEncoder().encode(data))
    }
  })
  term.onSelectionChange(() => {
    t.selection = term.getSelection()
  })
  host.addEventListener("contextmenu", (e) => {
    e.preventDefault()
    onContextMenu?.(e, t)
  })

  connect()

  return {
    term,
    state: t,
    fit,
    get ready() {
      return t.ready
    },
    get label() {
      return t.label
    },
    /** Types text into the remote program, exactly as if typed. */
    sendText(text, { enter = true } = {}) {
      if (!t.ws || t.ws.readyState !== WebSocket.OPEN || !t.ready) return false
      t.ws.send(new TextEncoder().encode(enter ? `${text}\r` : text))
      return true
    },
    /** Esc — the agent's TUI treats it as "go back / dismiss". */
    abort() {
      if (!t.ws || t.ws.readyState !== WebSocket.OPEN || !t.ready) return false
      t.ws.send(new TextEncoder().encode("\x1b"))
      return true
    },
    async copySelection() {
      const text = term.getSelection() || t.selection
      if (!text) return say("没有选中内容")
      try {
        await navigator.clipboard.writeText(text)
        say(`已复制 ${text.length} 个字符`)
      } catch {
        say("复制失败：浏览器拒绝了剪贴板访问", true)
      }
    },
    async pasteClipboard() {
      try {
        const text = await navigator.clipboard.readText()
        if (text) t.ws?.send(new TextEncoder().encode(text))
      } catch {
        say("粘贴失败：浏览器拒绝了剪贴板访问", true)
      }
    },
    setFont(size) {
      const s = setTermFont(size)
      term.options.fontSize = s
      fit(true)
      return s
    },
    dispose() {
      t.disposed = true
      clearTimeout(t.reconnectTimer)
      try {
        t.ws?.close()
      } catch {}
      try {
        term.dispose()
      } catch {}
    },
  }
}

// Right-click menu, shared by every terminal instance.
let menuEl = null
let menuTarget = null

export function installTermMenu() {
  menuEl = document.createElement("div")
  menuEl.id = "term-menu"
  menuEl.hidden = true
  menuEl.innerHTML = `
    <button type="button" data-act="copy">复制</button>
    <button type="button" data-act="paste">粘贴</button>
    <button type="button" data-act="clear">清屏</button>
    <button type="button" data-act="selectall">全选</button>`
  document.body.appendChild(menuEl)
  menuEl.addEventListener("click", (e) => {
    const act = e.target.closest("button")?.dataset.act
    const target = menuTarget
    hideTermMenu()
    if (!target || !act) return
    if (act === "copy") target.copySelection()
    else if (act === "paste") target.pasteClipboard()
    else if (act === "clear") target.term.clear()
    else if (act === "selectall") target.term.selectAll()
    target.term.focus()
  })
  document.addEventListener("click", hideTermMenu)
  return menuEl
}

function onContextMenu(e, t) {
  if (!menuEl) return
  menuTarget = t
  menuEl.hidden = false
  menuEl.style.left = `${Math.min(e.clientX, innerWidth - 170)}px`
  menuEl.style.top = `${Math.min(e.clientY, innerHeight - 130)}px`
}

export function hideTermMenu() {
  if (menuEl) menuEl.hidden = true
}
