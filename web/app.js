// Chat view: renders the agent's ACP events as native web parts, the way the
// OpenCode web shell does. The backend is a thin SSH + ACP transport; all of
// this is presentation.

import { mountTopbar, setTopbarTitle } from "/shell.js"
import { apiFetch, sessionAlive, toLogin } from "/auth.js"
import { createTerminal, installTermMenu, getTermFont } from "/terminal.js"
import { mountBlackHole } from "/blackhole.js"

const $ = (id) => document.getElementById(id)

const els = {
  stream: $("stream"),
  empty: $("empty"),
  input: $("input"),
  form: $("composer-form"),
  send: $("send"),
  stop: $("stop"),
  configBox: $("config-selects"),
  usage: $("usage"),
  title: $("ch-title"),
  working: $("working"),
  workingSpin: $("working-spin"),
  cHint: $("c-hint"),
  workingText: $("working-text"),
  slash: $("slash-menu"),
  lList: $("l-list"),
  lSearch: $("l-search"),
  lCount: $("l-count"),
  lRefresh: $("l-refresh"),
  right: $("right"),
  rightHost: $("r-host"),
  rightStatus: $("r-status"),
  rightTitle: $("r-title"),
  rightInput: $("r-input"),
  resizerR: $("resizer-r"),
}

const state = {
  ws: null,
  sessionId: null,
  conversationId: null,
  lastSeq: 0,
  busy: false,
  ready: false,
  commands: [],
  // Ordered parts of the current turn.
  parts: [],
  pendingSessionId: null,
  pendingConversation: null,
  defaultCwd: "",
  // Text typed before a session exists; sent once the session is created.
  pendingPrompt: null,
  // "No approval" mode for the conversation on screen.
  autoApprove: false,
  syncing: false,
  backoff: 500,
  reconnectTimer: null,
  slashItems: [],
  slashIndex: 0,
  turnStartedAt: 0,
  convItems: [],
  term: null,
  rightOpen: false,
  renaming: false,
  deleting: false,
}

// --------------------------------------------------------------- markdown

const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])

// Anything that must survive the remaining passes untouched is parked in
// `stash` and put back at the end: code spans (never linkified) and the anchors
// we build (so the bare-URL pass cannot re-wrap a URL already inside an href).
function linkHtml(href, text) {
  const remote = /^file:/i.test(href)
  const title = remote
    ? ' title="远端机器上的路径（file://）—— 本机浏览器打不开，右键可复制地址"'
    : ""
  return `<a href="${href}" target="_blank" rel="noopener noreferrer"${title}>${text}</a>`
}

function inline(src) {
  let out = esc(src)
  const stash = []
  const keep = (html) => {
    stash.push(html)
    return `\u0000${stash.length - 1}\u0000`
  }

  out = out.replace(/`([^`\n]+)`/g, (_, c) => {
    // The agent habitually wraps paths and URLs in backticks. A code span that
    // is exactly a URL is rendered as a plain link instead of a grey code chip:
    // the one link the user wants must not be the one that is dead, and a link
    // reads better as a link than as code.
    const t = c.trim()
    if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(t)) return keep(linkHtml(t, t))
    return keep(`<code>${c}</code>`)
  })
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>")

  // Markdown links, whatever the scheme — the agent writes file:// links for
  // paths on the remote machine, and those used to stay as raw text.
  out = out.replace(
    /\[([^\]\n]+)\]\(([a-z][a-z0-9+.-]*:\/\/[^\s)]+|mailto:[^\s)]+)\)/gi,
    (_, text, url) => keep(linkHtml(url, text)),
  )
  // Bare URLs.
  out = out.replace(
    /(^|[\s(（【"'：:])(https?:\/\/[^\s<>"'）】，。、；：]+)/g,
    (_, pre, url) => `${pre}${keep(linkHtml(url, url))}`,
  )

  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)])
  return out
}

function blocks(src) {
  const lines = src.split("\n")
  let html = ""
  let list = null
  let para = []
  const flushPara = () => {
    if (para.length) {
      html += `<p>${inline(para.join(" "))}</p>`
      para = []
    }
  }
  const flushList = () => {
    if (list) {
      html += `</${list}>`
      list = null
    }
  }
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "")
    if (!line.trim()) {
      flushPara()
      flushList()
      continue
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      flushPara()
      flushList()
      const n = Math.min(3, h[1].length)
      html += `<h${n}>${inline(h[2])}</h${n}>`
      continue
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flushPara()
      flushList()
      html += "<hr>"
      continue
    }
    const q = line.match(/^>\s?(.*)$/)
    if (q) {
      flushPara()
      flushList()
      html += `<blockquote>${inline(q[1])}</blockquote>`
      continue
    }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/)
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ul || ol) {
      flushPara()
      const want = ul ? "ul" : "ol"
      if (list !== want) {
        flushList()
        html += `<${want}>`
        list = want
      }
      html += `<li>${inline((ul ?? ol)[1])}</li>`
      continue
    }
    flushList()
    para.push(line.trim())
  }
  flushPara()
  flushList()
  return html
}

function md(src) {
  const parts = String(src ?? "").split(/(```[\s\S]*?```)/g)
  return parts
    .map((part) => {
      if (!part.startsWith("```")) return blocks(part)
      const m = part.match(/^```([\w+-]*)\n?([\s\S]*?)```$/)
      const lang = m?.[1] ?? ""
      const code = esc((m?.[2] ?? "").replace(/\n$/, ""))
      return `<div class="codeblock"><div class="codeblock-head"><span class="code-lang">${
        esc(lang) || "text"
      }</span><button class="copy-btn" type="button">复制</button></div><pre><code>${code}</code></pre></div>`
    })
    .join("")
}

// ------------------------------------------------------------- tool labels

const TOOL_LABEL = {
  bash: "Shell",
  shell: "Shell",
  run_command: "Shell",
  run_shell_command: "Shell",
  execute_command: "Shell",
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  create_file: "Create",
  delete_file: "Delete",
  list_dir: "List",
  find_by_name: "Find",
  grep_search: "Search",
  search: "Search",
  update_steps: "Steps",
  todo_write: "Todo",
}

function toolLabel(u) {
  const raw = u?.name ?? ""
  if (!raw) return "Tool"
  if (TOOL_LABEL[raw]) return TOOL_LABEL[raw]
  // Anything carrying a command line is a shell, whatever it is called.
  const ri = u?.rawInput
  if (ri && typeof ri === "object" && (ri.CommandLine || ri.Command || ri.command)) return "Shell"
  return raw.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase())
}

function toolDetail(u) {
  const ri = u?.rawInput
  if (ri && typeof ri === "object") {
    if (typeof ri.toolSummary === "string" && ri.toolSummary) return ri.toolSummary
    for (const k of ["Path", "path", "FilePath", "AbsolutePath", "TargetFile", "file"]) {
      if (typeof ri[k] === "string" && ri[k]) return ri[k]
    }
    for (const k of ["CommandLine", "Command", "command", "cmd"]) {
      if (typeof ri[k] === "string" && ri[k]) return ri[k]
    }
    for (const k of ["Query", "query", "Pattern", "pattern", "Prompt", "prompt"]) {
      if (typeof ri[k] === "string" && ri[k]) return ri[k]
    }
  }
  if (u?.title) return u.title
  if (u?.locations?.length) return u.locations.map((l) => l.path).join(", ")
  return ""
}

const MAX_BLOB = 20000
function clip(s) {
  const str = typeof s === "string" ? s : JSON.stringify(s, null, 2)
  return str.length > MAX_BLOB ? `${str.slice(0, MAX_BLOB)}\n… (${str.length - MAX_BLOB} 字符已截断)` : str
}

// ------------------------------------------------------------------ parts

function lastPart() {
  return state.parts[state.parts.length - 1]
}

/** Appends a part of `kind`, or returns the trailing one if it already matches. */
function ensurePart(kind, { adjacent = true } = {}) {
  const last = lastPart()
  if (adjacent && last && last.kind === kind && !last.closed) return last
  const part = { kind, el: document.createElement("div") }
  part.el.className = `p-${kind}`
  if (kind === "text") part.el.className = "p-text md"
  els.stream.appendChild(part.el)
  state.parts.push(part)
  return part
}

function closeParts() {
  for (const p of state.parts) p.closed = true
}

function hideEmpty() {
  els.empty.hidden = true
}

function atBottom() {
  return els.stream.scrollHeight - els.stream.scrollTop - els.stream.clientHeight < 90
}
function scroll(force = false) {
  if (force || atBottom()) els.stream.scrollTop = els.stream.scrollHeight
}

function clearStream() {
  els.stream.innerHTML = ""
  els.stream.appendChild(els.empty)
  els.empty.hidden = false
  state.parts = []
}

// Messages already painted the moment the user pressed send. The gateway echoes
// every prompt back as a `user` event; that echo must not paint the bubble twice.
const pendingEchoes = []

/** Paints the user's own message right away, before the gateway answers. */
function addUserNow(text) {
  pendingEchoes.push(text)
  addUser(text)
}

function addUser(text) {
  hideEmpty()
  closeParts()
  const part = ensurePart("user", { adjacent: false })
  part.el.innerHTML = `<div class="bubble"></div>`
  part.el.firstChild.textContent = text
  scroll(true)
}

function addNote(text) {
  hideEmpty()
  const part = ensurePart("note", { adjacent: false })
  part.el.textContent = text
  scroll()
}

function addError(text) {
  hideEmpty()
  const part = ensurePart("error", { adjacent: false })
  part.el.textContent = text
  scroll()
}

// --- thought ---------------------------------------------------------------
// agy TUI:  o Thought for 1m 16s (Automated test suite and continuous...)

function fmtDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const rs = sec % 60
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h}h ${rm}m` : `${h}h`
}

function pushThought(text) {
  hideEmpty()
  const part = ensurePart("thought")
  part.text = (part.text ?? "") + text
  part.running = true
  if (!part.startedAt) part.startedAt = Date.now()
  renderThought(part)
}

function renderThought(part) {
  const ms = part.ms ?? (part.running && part.startedAt ? Date.now() - part.startedAt : null)
  const marker = part.running ? "○" : "●"
  const dur = ms != null && ms >= 1000 ? ` for ${fmtDuration(ms)}` : ""
  const flat = (part.text ?? "").replace(/\s+/g, " ").trim()
  const short = flat.length > 50 ? `${flat.slice(0, 50)}…` : flat
  part.el.className = "p-act"
  part.el.innerHTML =
    `<details><summary><span class="mk">${marker}</span> Thought${dur}` +
    (short ? ` <span class="pv">(${esc(short)})</span>` : "") +
    `</summary><div class="p-detail"><pre></pre></div></details>`
  part.el.querySelector("pre").textContent = part.text ?? ""
  scroll()
}

/** The gateway measured how long the thought ran; apply it (also on replay). */
function endThought(ms) {
  for (let i = state.parts.length - 1; i >= 0; i--) {
    const p = state.parts[i]
    if (p.kind !== "thought" || p.ms != null) continue
    p.ms = ms
    p.running = false
    renderThought(p)
    return
  }
}

// --- actions ---------------------------------------------------------------
// agy TUI:
//   ● Ran 2 commands (+1 · ss -tlnp 2>/dev/null...)
//   ● Ran (node --check retro-breakout/en...) (ctrl+o to expand)
//   ● Edited 6 files (engine.js, audio.js, style.css, +3)
//   ● Edited 1 file (test.cjs)
//   … 4 more actions (1 edit, 3 commands: 2 failed) …

const CAT = {
  command: { verb: "Ran", one: "command", many: "commands", bOne: "command", bMany: "commands" },
  edit: { verb: "Edited", one: "file", many: "files", bOne: "edit", bMany: "edits" },
  read: { verb: "Read", one: "file", many: "files", bOne: "read", bMany: "reads" },
  search: { verb: "Searched", one: "time", many: "times", bOne: "search", bMany: "searches" },
  delete: { verb: "Deleted", one: "file", many: "files", bOne: "delete", bMany: "deletes" },
  other: { verb: "Ran", one: "tool", many: "tools", bOne: "tool", bMany: "tools" },
}

function categorize(u) {
  const name = u?.name ?? ""
  const ri = u?.rawInput ?? u?.args ?? {}
  if (name === "update_steps") return "steps"
  if (name === "run_command" || u?.kind === "execute" || ri.CommandLine || ri.command) return "command"
  if (name === "write_file" || name === "edit_file" || u?.kind === "edit") return "edit"
  if (name === "read_file" || u?.kind === "read") return "read"
  if (u?.kind === "search") return "search"
  if (u?.kind === "delete") return "delete"
  return "other"
}

function basename(p) {
  const t = String(p ?? "")
  return t.split("/").pop() || t
}

function commandPreview(u) {
  const ri = u?.rawInput ?? u?.args ?? {}
  const raw = ri.toolSummary || ri.CommandLine || ri.command || u?.title || ""
  const flat = String(raw).replace(/\s+/g, " ").trim()
  return flat.length > 40 ? `${flat.slice(0, 40)}…` : flat
}

function fileName(u) {
  const ri = u?.rawInput ?? u?.args ?? {}
  return basename(ri.Path ?? ri.path ?? u?.locations?.[0]?.path ?? u?.title ?? "")
}

function groupLine(g) {
  const calls = [...g.calls.values()]
  const n = calls.length
  const running = calls.some((c) => c.status === "in_progress" || c.status === "pending")
  const failed = calls.filter((c) => c.status === "failed").length
  const cat = CAT[g.cat] ?? CAT.other
  let head
  let detail
  if (g.cat === "command") {
    const pv = commandPreview(calls[0])
    if (n === 1) {
      head = cat.verb
      detail = pv ? `(${pv})` : ""
    } else {
      head = `${cat.verb} ${n} ${cat.many}`
      detail = `(+${n - 1}${pv ? ` · ${pv}` : ""})`
    }
  } else {
    head = `${cat.verb} ${n} ${n === 1 ? cat.one : cat.many}`
    const names = calls.map(fileName).filter(Boolean)
    const shown = names.slice(0, 3)
    const rest = names.length - shown.length
    detail = shown.length ? `(${shown.join(", ")}${rest > 0 ? `, +${rest}` : ""})` : ""
  }
  return {
    marker: running ? "○" : "●",
    head,
    detail,
    hint: g.cat === "command" && n === 1 ? `<span class="hint">(ctrl+o to expand)</span>` : "",
    failTag: "",
    calls,
  }
}

function collapseText(groups) {
  const counts = new Map()
  let failed = 0
  let total = 0
  for (const g of groups) {
    counts.set(g.cat, (counts.get(g.cat) ?? 0) + g.calls.size)
    total += g.calls.size
    for (const c of g.calls.values()) if (c.status === "failed") failed++
  }
  const parts = [...counts.entries()].map(([cat, n]) => {
    const c = CAT[cat] ?? CAT.other
    return `${n} ${n === 1 ? c.bOne : c.bMany}`
  })
  return `… ${total} more actions (${parts.join(", ")}${failed ? `: ${failed} failed` : ""}) …`
}

function pushAction(update) {
  hideEmpty()
  // All actions of one turn belong to a single block, so the TUI's
  // "first two / last two" collapse can work. Text parts in between are
  // rendered where they arrived; the action block stays where it started.
  let part = null
  for (let i = state.parts.length - 1; i >= 0; i--) {
    const p = state.parts[i]
    if (p.kind === "user") break
    if (p.kind === "actions") {
      part = p
      break
    }
  }
  if (!part) part = ensurePart("actions", { adjacent: false })
  part.groups ??= []
  part.nextId ??= 1
  const cat = categorize(update)
  let g = part.groups[part.groups.length - 1]
  if (!g || g.cat !== cat) {
    g = { id: part.nextId++, cat, calls: new Map() }
    part.groups.push(g)
  }
  g.calls.set(update.toolCallId, { ...(g.calls.get(update.toolCallId) ?? {}), ...update })
  renderActions(part)
  updateWorking()
}

function callDetailRows(box, calls) {
  for (const c of calls) {
    const row = document.createElement("div")
    row.className = "row"
    row.dataset.status = c.status ?? "pending"
    row.innerHTML = `<span class="nm"></span><span class="tt"></span><span class="st"></span>`
    row.querySelector(".nm").textContent = toolLabel(c)
    row.querySelector(".tt").textContent = toolDetail(c)
    row.querySelector(".st").textContent =
      { pending: "等待中", in_progress: "运行中", completed: "完成", failed: "失败" }[c.status] ?? ""
    box.appendChild(row)
    const extra = []
    const ri = c.rawInput ?? c.args
    if (ri && Object.keys(ri).length) extra.push(clip(ri))
    for (const item of c.content ?? []) {
      if (item.type === "content" && item.content?.type === "text") extra.push(clip(item.content.text))
      else if (item.type === "diff") extra.push(`${item.path}\n${clip(item.newText ?? "")}`)
    }
    if (c.rawOutput != null) extra.push(clip(c.rawOutput))
    if (extra.length) {
      const pre = document.createElement("pre")
      pre.textContent = extra.join("\n\n")
      box.appendChild(pre)
    }
  }
}

function renderActions(part) {
  const groups = part.groups
  const lines = groups.map((g) => ({ g, ...groupLine(g) }))
  // Same collapse rule as the TUI: first two and last two, everything between
  // summarised on one line.
  let visible = lines
  let hidden = null
  if (lines.length > 4) {
    hidden = groups.slice(2, -2)
    visible = [...lines.slice(0, 2), null, ...lines.slice(-2)]
  }

  part.el.className = "p-acts"
  part.el.innerHTML = ""
  part.open ??= new Set()

  for (const line of visible) {
    const d = document.createElement("details")
    if (!line) {
      d.className = "p-collapse"
      d.innerHTML = `<summary><span class="mk">…</span><span class="ct"></span></summary><div class="p-detail"></div>`
      d.querySelector(".ct").textContent = collapseText(hidden).replace(/^…\s*/, "").replace(/\s*…$/, "")
      d.open = part.open.has("collapse")
      d.addEventListener("toggle", () => {
        if (d.open) part.open.add("collapse")
        else part.open.delete("collapse")
      })
      const box = d.querySelector(".p-detail")
      for (const hid of hidden) {
        const hl = groupLine(hid)
        const row = document.createElement("div")
        row.className = "row"
        row.innerHTML = `<span class="nm"></span><span class="tt"></span><span class="st"></span>`
        row.querySelector(".nm").textContent = hl.head
        row.querySelector(".tt").textContent = hl.detail
        row.querySelector(".st").textContent = hid.cat
        box.appendChild(row)
      }
      part.el.appendChild(d)
      continue
    }
    d.className = "p-act"
    d.open = part.open.has(line.g.id)
    d.innerHTML =
      `<summary><span class="mk">${line.marker}</span><span class="hd"></span>` +
      `<span class="dt"></span>${line.hint}${line.failTag}</summary><div class="p-detail"></div>`
    d.querySelector(".hd").textContent = line.head
    d.querySelector(".dt").textContent = line.detail
    d.addEventListener("toggle", () => {
      if (d.open) part.open.add(line.g.id)
      else part.open.delete(line.g.id)
    })
    callDetailRows(d.querySelector(".p-detail"), line.calls)
    part.el.appendChild(d)
  }
  scroll()
}

// --- steps (update_steps is not an action) ---------------------------------

function pushSteps(steps) {
  hideEmpty()
  let part = state.parts.find((p) => p.kind === "steps")
  if (!part) {
    part = ensurePart("steps", { adjacent: false })
    part.el.className = "p-plan"
  }
  part.el.innerHTML = (steps ?? [])
    .map((e) => {
      const st = e.status === "done" ? "completed" : e.status
      const mk = st === "completed" ? "✓" : st === "in_progress" ? "●" : "○"
      return `<div class="it" data-status="${esc(st ?? "")}"><span class="mk">${mk}</span><span>${esc(
        e.title ?? e.content ?? "",
      )}</span></div>`
    })
    .join("")
  scroll()
}

// --- tools -----------------------------------------------------------------

function pushTool(update) {
  if (categorize(update) === "steps") {
    const ri = update.rawInput ?? update.args ?? {}
    pushSteps(ri.steps ?? [])
    return
  }
  pushAction(update)
}

// --- text ------------------------------------------------------------------

let textQueued = false
function pushText(text) {
  hideEmpty()
  const part = ensurePart("text")
  part.text = (part.text ?? "") + text
  if (textQueued) return
  textQueued = true
  requestAnimationFrame(() => {
    textQueued = false
    const p = state.parts.find((x) => x.kind === "text" && x.text != null && !x.rendered)
    for (const q of state.parts) {
      if (q.kind !== "text" || q.text == null) continue
      q.el.innerHTML = md(q.text)
      q.rendered = true
    }
    scroll()
  })
}

// --- plan ------------------------------------------------------------------

function pushPlan(entries) {
  hideEmpty()
  let part = state.parts.find((p) => p.kind === "plan")
  if (!part) {
    part = ensurePart("plan", { adjacent: false })
    part.el.className = "p-plan"
  }
  const items = (entries ?? [])
    .map((e) => {
      const mk = e.status === "completed" ? "✓" : e.status === "in_progress" ? "●" : "○"
      return `<div class="it" data-status="${esc(e.status ?? "")}"><span class="mk">${mk}</span><span>${esc(
        e.content ?? "",
      )}</span></div>`
    })
    .join("")
  part.el.innerHTML = `<div class="h">Planning next steps</div>${items}`
  scroll()
}

// --- permission ------------------------------------------------------------

// The agent's TUI words its prompt "Read: /path" / "Command: …"; ACP only
// sends a tool kind, so map it the same way.
const PERM_LABEL = { read: "Read", execute: "Command", edit: "Edit" }
// The agent only offers allow_once / reject_once over ACP — there is no
// "always" — so the wording says so instead of borrowing the TUI's, where
// "Yes, allow access" only reads as one-time because a permanent option sits
// next to it.
const PERM_BUTTON = {
  allow_once: "允许这一次",
  allow_always: "允许并记住",
  reject_once: "拒绝这一次",
  reject_always: "拒绝并记住",
}

function pushPermission(msg) {
  hideEmpty()
  const tc = msg.toolCall ?? {}
  const part = ensurePart("permission", { adjacent: false })
  part.el.className = "p-perm"
  part.requestId = msg.requestId

  const cat = msg.category || "Permission"
  const label = PERM_LABEL[tc.kind] || "Target"
  const target = msg.path || toolDetail(tc) || ""
  part.permSummary = `${cat}${target ? ` · ${label} ${target}` : ""}`

  if (msg.autoApproved) {
    part.el.className = "p-note"
    part.el.textContent = `⚡ 免审批自动放行：${part.permSummary}`
    return
  }

  if (msg.resolved) {
    part.el.className = "p-note"
    part.el.textContent = `✓ 已处理：${part.permSummary}`
    return
  }

  // Same shape as the agent's own TUI prompt: category, the thing it wants,
  // why, then the actions. `category` / `reason` / `path` come from the
  // gateway — ACP carries none of them.
  part.el.innerHTML = `
    <div class="hd"><span class="dot"></span><span class="cat"></span><span class="badge">需要确认</span></div>
    <div class="row"><span class="k"></span><span class="v"></span></div>
    <div class="row reason"><span class="k">Reason</span><span class="v"></span></div>
    <details><summary>查看详情</summary><pre></pre></details>
    <div class="acts"></div>
    <div class="hint">想永久允许？在终端视图里选第 2 项 —— 同一份 agy 配置，两边都生效。</div>`
  part.el.querySelector(".cat").textContent = cat
  part.el.querySelector(".row .k").textContent = label
  part.el.querySelector(".row .v").textContent = target
  const reasonRow = part.el.querySelector(".row.reason")
  reasonRow.hidden = !msg.reason
  reasonRow.querySelector(".v").textContent = msg.reason ?? ""

  const detail = []
  if (tc.rawInput) detail.push(typeof tc.rawInput === "string" ? tc.rawInput : JSON.stringify(tc.rawInput, null, 2))
  for (const c of tc.content ?? []) {
    if (c.type === "diff") detail.push(`${c.path}\n${c.newText ?? ""}`)
    else if (c.content?.text) detail.push(c.content.text)
  }
  for (const loc of tc.locations ?? []) detail.push(loc.path + (loc.line ? `:${loc.line}` : ""))
  part.el.querySelector("details").hidden = !detail.length
  part.el.querySelector("pre").textContent = clip(detail.join("\n\n"))

  const acts = part.el.querySelector(".acts")
  for (const opt of msg.options ?? []) {
    const b = document.createElement("button")
    b.type = "button"
    b.className = String(opt.kind).startsWith("allow") ? "btn-primary" : "btn-ghost"
    b.dataset.kind = opt.kind ?? ""
    b.textContent = PERM_BUTTON[opt.kind] || opt.name
    b.addEventListener("click", () => {
      send({ t: "permission", requestId: msg.requestId, optionId: opt.optionId })
      settlePermission(msg.requestId, opt.kind ?? opt.name)
    })
    acts.appendChild(b)
  }
  scroll(true)
}

function settlePermission(requestId, label) {
  const part = state.parts.find((p) => p.kind === "permission" && p.requestId === requestId)
  if (!part) return
  const allowed = String(label).startsWith("allow")
  part.el.className = "p-note"
  part.el.textContent = `${allowed ? "✓ 已允许" : "✕ 已拒绝"}：${part.permSummary || label}`
  scroll()
}

// --- working chip ----------------------------------------------------------

// The agent's own TUI shows a braille spinner plus "Generating..." for the
// whole turn, and swaps its footer hint to "esc to cancel". This mirrors that,
// so a plain chat turn is not silent while the model is thinking.
const SPIN_FRAMES = ["⡿", "⣾", "⣽", "⻻", "⢿", "⡟", "⣯", "⣷"]
// Where the indicator lives when no turn is running (between the stream and the
// composer); it is moved into the stream while a turn runs.
const workingHome = els.working.parentElement
const workingNext = els.working.nextElementSibling
let spinTimer = 0
let spinIndex = 0

function startSpinner() {
  if (spinTimer) return
  spinTimer = setInterval(() => {
    spinIndex = (spinIndex + 1) % SPIN_FRAMES.length
    els.workingSpin.textContent = SPIN_FRAMES[spinIndex]
  }, 110)
}

function stopSpinner() {
  clearInterval(spinTimer)
  spinTimer = 0
  spinIndex = 0
  els.workingSpin.textContent = SPIN_FRAMES[0]
}

function updateWorking() {
  let running = 0
  const names = []
  for (const p of state.parts) {
    if (p.kind !== "actions" || !p.groups) continue
    for (const g of p.groups) {
      for (const c of g.calls.values()) {
        if (c.status === "in_progress" || c.status === "pending") {
          running++
          const l = toolLabel(c).toLowerCase()
          if (!names.includes(l)) names.push(l)
        }
      }
    }
  }
  // Shown for the whole turn, not only while a tool is running.
  const show = state.busy
  els.working.hidden = !show
  els.cHint.hidden = !show
  if (!show) {
    stopSpinner()
    // Put it back where it lives when idle, so the stream holds only messages.
    if (els.working.parentElement !== workingHome) {
      workingHome.insertBefore(els.working, workingNext)
    }
    return
  }
  els.workingText.textContent = running > 0 ? `${running} ${names.join(", ")}` : "Generating…"
  startSpinner()
  // It belongs in the conversation, directly under the last message — not
  // pinned above the composer. appendChild moves it, so it stays last however
  // many parts were added since.
  els.stream.appendChild(els.working)
  scroll()
}

function setBusy(busy) {
  state.busy = busy
  els.send.hidden = busy
  els.stop.hidden = !busy
  if (busy && !state.turnStartedAt) state.turnStartedAt = Date.now()
  if (!busy) state.turnStartedAt = 0
  updateWorking()
}

// ------------------------------------------------------------------ socket

function send(obj) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj))
}

function connect() {
  clearTimeout(state.reconnectTimer)
  const proto = location.protocol === "https:" ? "wss:" : "ws:"
  const ws = new WebSocket(`${proto}//${location.host}/ws`)
  state.ws = ws

  ws.addEventListener("open", () => {
    state.backoff = 500
    if (state.sessionId) send({ t: "attach", sessionId: state.sessionId, since: state.lastSeq })
    else if (state.pendingSessionId) send({ t: "attach", sessionId: state.pendingSessionId, since: 0 })
    else if (state.pendingConversation) {
      send({
        t: "viewConversation",
        conversationId: state.pendingConversation,
        cwd: state.defaultCwd,
      })
    }
    // Deliberately nothing else: opening the page must not start an agent.
    // A session is created when the first message is sent (see submit()).
  })

  ws.addEventListener("message", (ev) => {
    let msg
    try {
      msg = JSON.parse(ev.data)
    } catch {
      return
    }
    if (msg.seq) state.lastSeq = Math.max(state.lastSeq, msg.seq)
    handle(msg)
  })

  ws.addEventListener("close", () => {
    state.ready = false
    // A turn in flight can no longer report back; do not leave the composer
    // stuck on the stop button.
    setBusy(false)
    // An expired session closes the socket with 401; reconnecting would only
    // spin, so check once and hand over to the login page.
    sessionAlive().then((alive) => {
      if (!alive) return toLogin()
      state.reconnectTimer = setTimeout(connect, state.backoff)
      state.backoff = Math.min(state.backoff * 2, 8000)
    })
  })
  ws.addEventListener("error", () => ws.close())
}

function handle(msg) {
  switch (msg.t) {
    case "ready": {
      const prevConv = state.conversationId
      state.ready = true
      state.sessionId = msg.session.id
      state.conversationId = msg.session.acpSessionId ?? null
      els.title.textContent = msg.session.title || "新会话"
      setTopbarTitle(msg.session.title || "新会话")
      fillConfig(msg.configOptions, msg.models, msg.modes, Boolean(msg.session?.view))
      setAutoApprove(Boolean(msg.session?.autoApprove), false)
      checkStale()
      renderList()
      if (state.pendingPrompt) {
        const pending = state.pendingPrompt
        state.pendingPrompt = null
        send({ t: "prompt", text: pending })
      }
      // The terminal panel drives its own agy process, so it has to be pointed
      // at the new conversation whenever the chat switches.
      if (state.rightOpen && state.conversationId !== prevConv) openTerminalPanel()
      break
    }
    case "status":
      setBusy(!!msg.busy)
      break
    case "user": {
      // The echo of a message already painted optimistically is dropped; a
      // replayed one (reconnect, attach) is painted.
      const text = msg.text ?? ""
      const i = pendingEchoes.indexOf(text)
      if (i >= 0) pendingEchoes.splice(i, 1)
      else addUser(text)
      break
    }
    case "thought_end":
      endThought(msg.ms ?? 0)
      break
    case "update":
      applyUpdate(msg.update)
      break
    case "permission":
      pushPermission(msg)
      break
    case "autoApprove":
      setAutoApprove(Boolean(msg.value), false)
      break
    case "permission_resolved":
      settlePermission(msg.requestId, msg.optionId ?? "已取消")
      break
    case "config":
      fillConfig(msg.configOptions)
      break
    case "end":
      closeParts()
      if (msg.usage) els.usage.textContent = `${(msg.usage.totalTokens ?? 0).toLocaleString()} tok`
      break
    case "error":
      addError(msg.message)
      break
    default:
      break
  }
}

function applyUpdate(u) {
  if (!u) return
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
      pushText(u.content?.text ?? "")
      break
    case "agent_thought_chunk":
      pushThought(u.content?.text ?? "")
      break
    case "user_message_chunk":
      addUser(u.content?.text ?? "")
      break
    case "tool_call":
    case "tool_call_update":
      pushTool(u)
      break
    case "plan":
      pushPlan(u.entries)
      break
    case "available_commands_update":
      state.commands = u.availableCommands ?? []
      break
    case "session_info_update":
      if (u.title) {
        els.title.textContent = u.title
        setTopbarTitle(u.title)
      }
      break
    case "config_option_update":
      fillConfig(u.configOptions)
      break
    case "usage_update":
      if (u.used != null && u.size) {
        els.usage.textContent = `${Math.round((u.used / u.size) * 100)}% 上下文`
      }
      break
    default:
      break
  }
}

// ACP assigns a display priority to each config category; render in that order
// and take the first option when a category appears more than once.
const CATEGORY_ORDER = ["model", "model_config", "thought_level", "speed", "mode"]

// Shown while a conversation is only being read: there is no agent to ask, so
// these are the values the session will start with, and they cannot be changed
// until the first message connects it.
const VIEW_DEFAULTS = [
  { category: "model", id: "model", label: "Gemini 4 Neon", value: "gemini-4-neon" },
  { category: "thought_level", id: "thought_level", label: "Medium", value: "medium" },
  { category: "mode", id: "mode", label: "Default", value: "default" },
]

function fillConfig(configOptions, models, modes, view = false) {
  // ACP says configOptions supersede the older models/modes fields.
  const opts = configOptions?.length ? configOptions : legacyOptions(models, modes)
  const box = els.configBox
  if (!box) return
  box.innerHTML = ""

  if (view) {
    // Prefer what the agent last reported for this conversation; fall back to
    // the defaults for one the gateway has never connected.
    const known = new Map((configOptions ?? []).map((o) => [o.category ?? o.id, o]))
    for (const d of VIEW_DEFAULTS) {
      const real = known.get(d.category)
      const values = real ? flatten(real.options) : []
      const sel = document.createElement("select")
      sel.className = "select"
      sel.dataset.category = d.category
      sel.disabled = true
      sel.title = real
        ? "尚未连接 agent —— 这是该会话上次的配置，发送第一条消息后可切换"
        : "尚未连接 agent —— 显示默认值，发送第一条消息后以 agent 实际配置为准"
      if (values.length) {
        for (const v of values) {
          const o = document.createElement("option")
          o.value = v.value
          o.textContent = v.name ?? v.value
          if (v.value === real.currentValue) o.selected = true
          sel.appendChild(o)
        }
      } else {
        const o = document.createElement("option")
        o.value = d.value
        o.textContent = d.label
        o.selected = true
        sel.appendChild(o)
      }
      box.appendChild(sel)
    }
    return
  }

  const seen = new Set()
  const ordered = []
  for (const cat of CATEGORY_ORDER) {
    const o = opts.find((x) => x.category === cat && !seen.has(x.id))
    if (o) {
      ordered.push(o)
      seen.add(o.id)
    }
  }
  for (const o of opts) if (!seen.has(o.id)) ordered.push(o)

  const byCat = Object.fromEntries(ordered.map((o) => [o.category ?? o.id, o]))
  // The agent composes the model id from the base model and the effort, e.g.
  // gemini-4-neon + high -> gemini-4-neon-high.
  const composed =
    byCat.model && byCat.thought_level
      ? `${byCat.model.currentValue}-${byCat.thought_level.currentValue}`
      : (models?.currentModelId ?? null)

  for (const opt of ordered) {
    // Unknown option types must be ignored, per the spec.
    if (opt.type && opt.type !== "select") continue
    const values = flatten(opt.options)
    if (!values.length) continue

    const sel = document.createElement("select")
    sel.className = "select"
    sel.dataset.category = opt.category ?? opt.id
    sel.title =
      (opt.category === "model" || opt.id === "model") && composed
        ? `${opt.name ?? "Model"} — 实际生效: ${composed}`
        : (opt.description ?? opt.name ?? opt.id)

    for (const v of values) {
      const o = document.createElement("option")
      o.value = v.value
      o.textContent = v.name ?? v.value
      if (v.value === opt.currentValue) o.selected = true
      sel.appendChild(o)
    }
    sel.addEventListener("change", () => {
      send({ t: "config", configId: opt.id, value: sel.value })
    })
    box.appendChild(sel)
  }
}

function legacyOptions(models, modes) {
  const out = []
  if (models?.availableModels?.length) {
    out.push({
      id: "model",
      category: "model",
      currentValue: models.currentModelId,
      options: models.availableModels.map((m) => ({ value: m.modelId, name: m.name })),
    })
  }
  if (modes?.availableModes?.length) {
    out.push({
      id: "mode",
      category: "mode",
      currentValue: modes.currentModeId,
      options: modes.availableModes.map((m) => ({ value: m.id, name: m.name })),
    })
  }
  return out
}

function fillSelect(sel, opt, onChange) {
  sel.innerHTML = ""
  if (!opt) {
    sel.hidden = true
    return
  }
  sel.hidden = false
  const values = flatten(opt.options)
  for (const v of values) {
    const o = document.createElement("option")
    o.value = v.value
    o.textContent = v.name
    if (v.value === opt.currentValue) o.selected = true
    sel.appendChild(o)
  }
  sel.onchange = () => onChange(sel.value)
}

function flatten(options) {
  const out = []
  for (const o of options ?? []) {
    if (o.group) out.push(...flatten(o.options))
    else if (o.value != null) out.push(o)
  }
  return out
}

// ---------------------------------------------------------------- composer

function autosize() {
  els.input.style.height = "auto"
  els.input.style.height = `${Math.min(els.input.scrollHeight, 220)}px`
}

function submit() {
  const text = els.input.value.trim()
  if (!text || state.busy) return
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return

  // Paint first: starting an agent can take seconds, and the user should see
  // what they typed immediately, with "Generating…" right under it.
  addUserNow(text)
  els.input.value = ""
  autosize()
  hideSlash()
  setBusy(true)

  if (!state.sessionId) {
    // No session yet. Opening the page must not start an agent process on its
    // own — §6 is about a human driving the harness, and a page load is not
    // that. So the session is created here, by the first thing the user typed,
    // and the text goes out as soon as the agent reports ready.
    state.pendingPrompt = text
    send({ t: "new", cwd: state.defaultCwd, autoApprove: state.autoApprove })
    return
  }

  if (!state.ready) {
    // Attached but not ready yet: queue it, `ready` sends it.
    state.pendingPrompt = text
    return
  }
  send({ t: "prompt", text })
}

function hideSlash() {
  els.slash.hidden = true
  state.slashItems = []
}

function updateSlash() {
  const m = els.input.value.match(/^\/([\w-]*)$/)
  if (!m || !state.commands.length) return hideSlash()
  const q = m[1].toLowerCase()
  state.slashItems = state.commands.filter((c) => c.name.toLowerCase().startsWith(q))
  if (!state.slashItems.length) return hideSlash()
  state.slashIndex = 0
  els.slash.innerHTML = ""
  state.slashItems.forEach((c, i) => {
    const el = document.createElement("div")
    el.className = `slash-item${i === 0 ? " active" : ""}`
    el.innerHTML = `<span class="n"></span><span class="d"></span>`
    el.querySelector(".n").textContent = `/${c.name}`
    el.querySelector(".d").textContent = c.description ?? ""
    el.addEventListener("mousedown", (e) => {
      e.preventDefault()
      els.input.value = `/${c.name} `
      autosize()
      hideSlash()
      els.input.focus()
    })
    els.slash.appendChild(el)
  })
  els.slash.hidden = false
}

els.input.addEventListener("input", () => {
  autosize()
  updateSlash()
})

els.input.addEventListener("keydown", (e) => {
  if (!els.slash.hidden) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      const dir = e.key === "ArrowDown" ? 1 : -1
      state.slashIndex = (state.slashIndex + dir + state.slashItems.length) % state.slashItems.length
      ;[...els.slash.children].forEach((c, i) => c.classList.toggle("active", i === state.slashIndex))
      return
    }
    if (e.key === "Tab" || e.key === "Enter") {
      e.preventDefault()
      const c = state.slashItems[state.slashIndex]
      if (c) {
        els.input.value = `/${c.name} `
        autosize()
      }
      hideSlash()
      return
    }
    if (e.key === "Escape") return hideSlash()
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    submit()
  }
})

els.form.addEventListener("submit", (e) => {
  e.preventDefault()
  submit()
})
els.stop.addEventListener("click", () => send({ t: "cancel" }))

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.busy) {
    e.preventDefault()
    send({ t: "cancel" })
  }
})

// Copy button for code blocks. Delegated because markdown re-renders.
els.stream.addEventListener("click", async (e) => {
  const btn = e.target.closest(".copy-btn")
  if (!btn) return
  const code = btn.closest(".codeblock")?.querySelector("code")
  if (!code) return
  try {
    await navigator.clipboard.writeText(code.textContent ?? "")
    const prev = btn.textContent
    btn.textContent = "已复制"
    setTimeout(() => (btn.textContent = prev), 1200)
  } catch {}
})

// ------------------------------------------------------------------- boot

async function boot() {
  const params = new URLSearchParams(location.search)
  const wantConversation = params.get("c")
  const hashId = location.hash.slice(1)

  // Nothing is connected yet; a `ready` event replaces this as soon as a
  // session (or a read-only view) is attached.
  fillConfig(null, null, null, true)

  let health = null
  try {
    const res = await apiFetch("/api/health")
    health = await res.json()
  } catch {}

  let existing = []
  try {
    const res = await apiFetch("/api/sessions")
    if (res.ok) existing = (await res.json()).sessions ?? []
  } catch {}

  if (wantConversation) {
    // Open that saved conversation; the gateway loads its history. The request
    // is sent from the socket's open handler so it cannot race the handshake.
    state.pendingConversation = wantConversation
    state.defaultCwd = health?.defaultWorkdir ?? ""
    connect()
    return
  }
  if (hashId) state.pendingSessionId = hashId
  state.defaultCwd = health?.defaultWorkdir ?? ""
  connect()
}

boot()

// ------------------------------------------------------- left: /resume list
// Content is the agent's own `/resume` picker, read off its screen by the
// gateway, in the picker's order. Nothing here re-sorts it.

function renderList() {
  const raw = (els.lSearch.value || "").trim()
  const scoped = /^title:(.*)$/i.exec(raw)
  const q = (scoped ? scoped[1] : raw).trim().toLowerCase()
  const rows = q ? state.convItems.filter((c) => c.title.toLowerCase().includes(q)) : state.convItems

  els.lCount.textContent = q ? `${rows.length}/${state.convItems.length}` : `${state.convItems.length}`

  els.lList.innerHTML = ""
  if (!rows.length) {
    const e = document.createElement("div")
    e.className = "l-item"
    e.style.cursor = "default"
    e.textContent = q ? "没有匹配的对话" : "（还没有数据，点「刷新」）"
    els.lList.appendChild(e)
    return
  }
  for (const c of rows) {
    const a = document.createElement("a")
    a.className = `l-item${c.id && c.id === state.conversationId ? " on" : ""}`
    a.title = `${c.title}\n${c.steps} steps · ${c.ago} ago${c.workspace ? `\n工作目录: ${c.workspace}` : ""}`
    a.innerHTML = `
      <div class="l-top"><span class="l-name"></span><span class="l-meta"></span></div>`
    a.querySelector(".l-name").textContent = c.title
    a.querySelector(".l-meta").textContent = `${c.steps} · ${c.ago}`
    if (c.workspace) {
      const ws = document.createElement("span")
      ws.className = "l-ws"
      ws.textContent = c.workspace
      a.appendChild(ws)
    }
    const pen = document.createElement("button")
    pen.type = "button"
    pen.className = "l-edit"
    pen.title = "改名"
    pen.textContent = "✎"
    pen.addEventListener("click", (e) => {
      e.preventDefault()
      e.stopPropagation()
      startRename(c, a)
    })
    const del = document.createElement("button")
    del.type = "button"
    del.className = "l-edit l-del"
    del.title = "删除会话"
    del.textContent = "×"
    del.addEventListener("click", (e) => {
      e.preventDefault()
      e.stopPropagation()
      startDelete(c)
    })
    a.querySelector(".l-top").append(pen, del)

    a.addEventListener("click", (e) => {
      e.preventDefault()
      if (!c.id) return
      openConversation(c.id)
    })
    els.lList.appendChild(a)
  }
}

async function loadResume(force = false) {
  if (els.lRefresh) {
    els.lRefresh.disabled = true
    els.lRefresh.textContent = force ? "读取中…" : "刷新"
  }
  try {
    const res = await apiFetch("/api/resume", force ? { method: "POST" } : undefined)
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
    state.convItems = (await res.json()).items ?? []
    renderList()
  } catch (err) {
    els.lList.innerHTML = ""
    const e = document.createElement("div")
    e.className = "l-item"
    e.style.cursor = "default"
    e.textContent = `读取失败：${err.message}`
    els.lList.appendChild(e)
  } finally {
    if (els.lRefresh) {
      els.lRefresh.disabled = false
      els.lRefresh.textContent = "刷新"
    }
  }
}

/** Loads a saved conversation into the chat and points the terminal at it. */
function openConversation(id) {
  if (id === state.conversationId && state.ready) return
  state.lastSeq = 0
  clearStream()
  state.sessionId = null
  state.conversationId = id
  state.ready = false
  state.pendingConversation = null
  renderList()
  if (state.ws?.readyState === WebSocket.OPEN) {
    // Reading history needs no agent: the gateway serves its own transcript.
    send({ t: "viewConversation", conversationId: id, cwd: state.defaultCwd })
  } else {
    // Socket still handshaking: let the open handler send it.
    state.pendingConversation = id
  }
  if (state.rightOpen) openTerminalPanel()
}

/**
 * Renames a conversation. The rename is applied locally right away so the list
 * responds instantly, then driven through the agent over SSH in the background.
 * A failure rolls the local title back and says so.
 */
async function startRename(c, rowEl) {
  if (!c.id || state.renaming) return
  const next = prompt("新的会话名字", c.title)
  if (next == null) return
  const wanted = next.trim()
  if (!wanted || wanted === c.title) return

  const previous = c.title
  c.title = wanted
  state.renaming = true
  renderList()
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(c.id)}/rename`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: wanted }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
    c.title = body.title ?? wanted
    renderList()
    addNote(`已改名：${c.title}`)
  } catch (err) {
    c.title = previous
    renderList()
    addError(`改名失败，已恢复原名：${err.message}`)
  } finally {
    state.renaming = false
  }
}

/**
 * Deletes a conversation through the agent's own CLI. The row disappears right
 * away and comes back with an explanation if the agent refuses.
 */
async function startDelete(c) {
  if (!c.id || state.deleting) return
  const ok = confirm(
    `删除会话「${c.title}」？\n\n` +
      `这会调用 agy conversations clean 真正删除远端记录，无法撤销。`,
  )
  if (!ok) return

  state.deleting = true
  const previous = state.convItems
  state.convItems = state.convItems.filter((x) => x.id !== c.id)
  renderList()
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(c.id)}`, { method: "DELETE" })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
    if (state.conversationId === c.id) {
      // The conversation we were looking at is gone; start clean.
      state.conversationId = null
      state.sessionId = null
      state.lastSeq = 0
      clearStream()
      els.title.textContent = "新会话"
      setTopbarTitle("新会话")
    }
    addNote(`已删除：${c.title}`)
  } catch (err) {
    state.convItems = previous
    renderList()
    addError(`删除失败，列表已恢复：${err.message}`)
  } finally {
    state.deleting = false
  }
}

/**
 * Starts a fresh conversation without reloading and without starting an agent:
 * the chat goes back to "not connected" and the first message creates the
 * session (see submit()). The gateway keeps whatever was open until then, so
 * nothing is torn down on a click that may be followed by nothing.
 */
function newConversation() {
  state.sessionId = null
  state.conversationId = null
  state.lastSeq = 0
  state.ready = false
  state.pendingPrompt = null
  state.pendingConversation = null
  clearStream()
  hideStale()
  els.title.textContent = "新会话"
  setTopbarTitle("新会话")
  // No agent yet, so show the defaults the session will start with.
  fillConfig(null, null, null, true)
  renderList()
  // The terminal panel is tied to a conversation; retarget it at a fresh TUI.
  if (state.rightOpen) openTerminalPanel()
  els.input.focus()
}

$("l-new")?.addEventListener("click", newConversation)

/** Reflects the session's "no approval" mode in the switch. */
function setAutoApprove(value, notify = true) {
  state.autoApprove = value
  const btn = $("auto-approve")
  if (btn) btn.setAttribute("aria-pressed", value ? "true" : "false")
  if (!notify) return
  // No session yet: the flag rides along when the first message creates one.
  if (state.sessionId) send({ t: "autoApprove", value })
  addNote(value ? "已开启免审批：这个会话的授权请求会自动放行" : "已关闭免审批：授权请求会再次询问")
}

$("auto-approve")?.addEventListener("click", () => setAutoApprove(!state.autoApprove))

// ------------------------------------------------- transcript freshness
// The gateway's transcript can be behind the agent's own history, because the
// terminal view runs its own `agy` on the same conversation. Opening a
// conversation is instant and reads our transcript, so ask whether it is stale
// and offer a one-click rebuild from the agent.

function hideStale() {
  const bar = $("stale-bar")
  if (bar) bar.hidden = true
}

async function checkStale() {
  hideStale()
  const id = state.conversationId
  if (!id) return
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}/stale`)
    if (!res.ok) return
    const body = await res.json()
    if (!body.stale || state.conversationId !== id) return
    const bar = $("stale-bar")
    $("stale-text").textContent =
      body.reason === "never synced"
        ? "这个对话还没和 agent 的历史对齐过，网页显示的可能不是最新。"
        : "这个对话在别处（终端）继续过，网页显示的不是最新。"
    bar.hidden = false
  } catch {
    /* a failed check must never block the chat */
  }
}

async function syncConversation() {
  const id = state.conversationId
  if (!id || state.syncing) return
  const btn = $("stale-sync")
  state.syncing = true
  btn.disabled = true
  btn.textContent = "同步中…"
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}/sync`, { method: "POST" })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
    hideStale()
    // Re-attach to the session that just rebuilt the transcript.
    state.lastSeq = 0
    clearStream()
    state.sessionId = null
    state.ready = false
    send({ t: "attach", sessionId: body.sessionId, since: 0 })
    addNote(`已从 agent 同步：${body.events} 条事件`)
  } catch (err) {
    addError(`同步失败：${err.message}`)
  } finally {
    state.syncing = false
    btn.disabled = false
    btn.textContent = "同步最新"
  }
}

$("stale-sync")?.addEventListener("click", syncConversation)

els.lSearch.addEventListener("input", renderList)
els.lRefresh?.addEventListener("click", () => loadResume(true))

// ------------------------------------------------- right: terminal panel

function setRightStatus(text, isError = false) {
  els.rightStatus.textContent = text
  els.rightStatus.classList.toggle("err", isError)
}

function openTerminalPanel() {
  els.right.hidden = false
  els.resizerR.hidden = false
  state.rightOpen = true
  document.getElementById("tb-terminal")?.classList.add("on")

  state.term?.dispose()
  state.term = null
  els.rightHost.innerHTML = ""

  state.term = createTerminal({
    host: els.rightHost,
    cwd: state.defaultCwd,
    conversationId: state.conversationId,
    onStatus: setRightStatus,
    onReady: (msg) => {
      els.rightTitle.textContent = msg.conversationId
        ? `终端 · ${msg.conversationId.slice(0, 8)}`
        : "终端"
    },
  })
  requestAnimationFrame(() => state.term?.fit(true))
}

function closeTerminalPanel() {
  state.term?.dispose()
  state.term = null
  els.right.hidden = true
  els.resizerR.hidden = true
  state.rightOpen = false
  document.getElementById("tb-terminal")?.classList.remove("on")
  els.input.focus()
}

function toggleTerminalPanel() {
  if (state.rightOpen) closeTerminalPanel()
  else openTerminalPanel()
}

$("r-close").addEventListener("click", closeTerminalPanel)
$("r-abort").addEventListener("click", () => state.term?.abort())
$("r-font-dec").addEventListener("click", () => state.term?.setFont(getTermFont() - 1))
$("r-font-inc").addEventListener("click", () => state.term?.setFont(getTermFont() + 1))

$("r-input-row").addEventListener("submit", (e) => {
  e.preventDefault()
  const text = els.rightInput.value
  if (!text || !state.term?.sendText(text)) return
  els.rightInput.value = ""
  state.term.term.focus()
})
els.rightInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.shiftKey) {
    e.preventDefault()
    const s = els.rightInput.selectionStart
    const t = els.rightInput.selectionEnd
    els.rightInput.value = `${els.rightInput.value.slice(0, s)}\n${els.rightInput.value.slice(t)}`
    els.rightInput.selectionStart = els.rightInput.selectionEnd = s + 1
  }
})

// Right panel width.
{
  const KEY = "agyssh-right-w"
  const MIN = 320
  const MAX = 900
  const apply = (w) => {
    const v = Math.max(MIN, Math.min(MAX, Math.round(w)))
    document.documentElement.style.setProperty("--right-w", `${v}px`)
    return v
  }
  const saved = Number(localStorage.getItem(KEY))
  if (saved >= MIN && saved <= MAX) apply(saved)
  let dragging = false
  els.resizerR.addEventListener("mousedown", (e) => {
    dragging = true
    els.resizerR.classList.add("dragging")
    document.body.style.userSelect = "none"
    e.preventDefault()
  })
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return
    const w = window.innerWidth - e.clientX - 18
    localStorage.setItem(KEY, String(apply(w)))
    state.term?.fit()
  })
  window.addEventListener("mouseup", () => {
    if (!dragging) return
    dragging = false
    els.resizerR.classList.remove("dragging")
    document.body.style.userSelect = ""
  })
}

new ResizeObserver(() => state.term?.fit()).observe(els.rightHost)

// ------------------------------------------------------- terminal wiring

installTermMenu()

mountTopbar({ active: "chat", title: "新会话", newHref: "/?new=1", onTerminal: toggleTerminalPanel })

document.addEventListener("keydown", (e) => {
  const tab = state.term
  if (!tab || !state.rightOpen) return
  if (e.ctrlKey && e.shiftKey && (e.key === "C" || e.key === "c")) {
    e.preventDefault()
    tab.copySelection()
  } else if (e.ctrlKey && e.shiftKey && (e.key === "V" || e.key === "v")) {
    e.preventDefault()
    tab.pasteClipboard()
  }
})

// boot() is defined above and runs last; make sure the list is loaded too.
loadResume()

mountBlackHole()
