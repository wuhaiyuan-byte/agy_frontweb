// Quota usage in the top bar, straight from the agent's own CLI:
// `agy usage --json`.
//
// Compact by default: one thin bar per bucket (Weekly / 5H). Hovering opens a
// card with everything the command reported. Refreshing is manual only — the
// numbers do not move fast enough to justify polling the remote host.
//
// Monochrome by design: only the greys already defined in style.css.

import { apiFetch } from "./auth.js"

const DEFAULTS = {
  // Third-party model quota is not shown; only the Gemini group.
  exclude: /claude|gpt/i,
  width: 320,
}

const label = (b) => {
  const w = String(b.window ?? "").toLowerCase()
  if (w === "weekly") return "Weekly"
  if (w === "5h") return "5H"
  const n = `${b.id ?? ""} ${b.name ?? ""}`.toLowerCase()
  if (n.includes("week")) return "Weekly"
  if (n.includes("5h") || n.includes("five hour")) return "5H"
  return b.name ?? b.id ?? "—"
}

function pct(v, digits = 1) {
  if (typeof v !== "number") return "—"
  return `${(v * 100).toFixed(v * 100 >= 99.995 ? 0 : digits)}%`
}

function relTime(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t) || t <= 0) return "未使用，无需重置"
  const diff = t - Date.now()
  if (diff <= 0) return "已刷新"
  const m = Math.floor(diff / 60_000)
  if (m < 60) return `${m} 分钟后重置`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时 ${m % 60} 分后重置`
  const d = Math.floor(h / 24)
  return `${d} 天 ${h % 24} 小时后重置`
}

function localTime(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t) || t <= 0) return ""
  return new Date(t).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function clock(ms) {
  if (!ms) return ""
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false })
}

export function mountUsage(opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  const host = document.getElementById("ag-usage-slot")
  if (!host) return null

  const wrap = document.createElement("button")
  wrap.type = "button"
  wrap.className = "ag-usage"
  wrap.title = "点击刷新 · 鼠标悬浮查看全部信息"
  host.appendChild(wrap)

  const card = document.createElement("div")
  card.className = "ag-u-card"
  card.setAttribute("role", "tooltip")
  document.body.appendChild(card)

  const state = { data: null, error: null }

  // ------------------------------------------------------------ compact row
  function renderCompact() {
    wrap.textContent = ""
    const groups = keep(state.data?.groups)
    const buckets = groups.flatMap((g) => g.buckets ?? [])
    const rows = buckets.length
      ? buckets
      : [
          { window: "weekly", remaining: null },
          { window: "5h", remaining: null },
        ]

    for (const b of rows) {
      const item = document.createElement("span")
      item.className = "ag-u-item"

      const l = document.createElement("span")
      l.className = "ag-u-label"
      l.textContent = label(b)

      const bar = document.createElement("span")
      bar.className = "ag-u-bar"
      const fill = document.createElement("span")
      fill.className = "ag-u-fill"
      const p = typeof b.remaining === "number" ? Math.max(0, Math.min(100, b.remaining * 100)) : 0
      fill.style.width = `${p}%`
      bar.appendChild(fill)

      const v = document.createElement("span")
      v.className = "ag-u-pct"
      v.textContent = b.remaining == null ? "—" : pct(b.remaining)

      item.append(l, bar, v)
      wrap.appendChild(item)
    }
    wrap.classList.toggle("is-error", Boolean(state.error))
  }

  // ------------------------------------------------------------------- card
  function renderCard() {
    card.textContent = ""

    if (state.error) {
      const e = document.createElement("div")
      e.className = "ag-u-err"
      e.textContent = `读取失败：${state.error}`
      card.appendChild(e)
    }

    const groups = keep(state.data?.groups)
    for (const g of groups) {
      const head = document.createElement("div")
      head.className = "ag-u-gname"
      head.textContent = g.name ?? "—"
      card.appendChild(head)
      if (g.models) {
        const ms = document.createElement("div")
        ms.className = "ag-u-models"
        ms.textContent = g.models
        card.appendChild(ms)
      }

      for (const b of g.buckets ?? []) {
        const bk = document.createElement("div")
        bk.className = "ag-u-bucket"

        const top = document.createElement("div")
        top.className = "ag-u-btop"
        const nm = document.createElement("span")
        nm.className = "ag-u-bname"
        nm.textContent = b.name ?? label(b)
        const pc = document.createElement("span")
        pc.className = "ag-u-pct"
        pc.textContent = b.remaining == null ? "—" : pct(b.remaining, 2)
        top.append(nm, pc)

        const bar = document.createElement("div")
        bar.className = "ag-u-bar wide"
        const fill = document.createElement("span")
        fill.className = "ag-u-fill"
        const p = typeof b.remaining === "number" ? Math.max(0, Math.min(100, b.remaining * 100)) : 0
        fill.style.width = `${p}%`
        bar.appendChild(fill)

        const meta = document.createElement("div")
        meta.className = "ag-u-meta"
        const used = typeof b.remaining === "number" ? `${(100 - b.remaining * 100).toFixed(2)}%` : "—"
        const at = localTime(b.resetTime)
        meta.textContent = [
          b.window ? `窗口 ${b.window}` : "",
          `已用 ${used}`,
          `剩余 ${b.remaining == null ? "—" : pct(b.remaining, 2)}`,
        ]
          .filter(Boolean)
          .join(" · ")

        const reset = document.createElement("div")
        reset.className = "ag-u-meta"
        reset.textContent = [
          `重置：${relTime(b.resetTime)}`,
          at ? `（${at}）` : "",
          b.resetTime ? `· ${b.resetTime}` : "",
        ]
          .filter(Boolean)
          .join(" ")

        bk.append(top, bar, meta, reset)
        if (b.description) {
          const d = document.createElement("div")
          d.className = "ag-u-desc"
          d.textContent = b.description
          bk.appendChild(d)
        }
        card.appendChild(bk)
      }
    }

    if (state.data?.description) {
      const note = document.createElement("div")
      note.className = "ag-u-desc rule"
      note.textContent = state.data.description
      card.appendChild(note)
    }

    const foot = document.createElement("div")
    foot.className = "ag-u-foot"
    const src = document.createElement("span")
    src.textContent = state.data?.fetchedAt
      ? `agy usage --json · 读取于 ${clock(state.data.fetchedAt)}`
      : "agy usage --json"
    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "ag-u-refresh"
    btn.textContent = "刷新"
    btn.addEventListener("click", (e) => {
      e.stopPropagation()
      load(true)
    })
    foot.append(src, btn)
    card.appendChild(foot)
  }

  function keep(groups) {
    return (groups ?? []).filter((g) => !o.exclude.test(`${g.name ?? ""} ${g.models ?? ""}`))
  }

  // ------------------------------------------------------------------ hover
  let hideTimer = 0
  function place() {
    const r = wrap.getBoundingClientRect()
    const w = Math.min(o.width, window.innerWidth - 16)
    card.style.width = `${w}px`
    const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))
    card.style.left = `${left}px`
    card.style.top = `${r.bottom + 6}px`
  }
  function show() {
    clearTimeout(hideTimer)
    if (!card.classList.contains("open")) {
      renderCard()
      card.classList.add("open")
    }
    place()
  }
  function hide() {
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => card.classList.remove("open"), 140)
  }

  wrap.addEventListener("mouseenter", show)
  wrap.addEventListener("mouseleave", hide)
  wrap.addEventListener("focus", show)
  wrap.addEventListener("blur", hide)
  card.addEventListener("mouseenter", () => clearTimeout(hideTimer))
  card.addEventListener("mouseleave", hide)
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") card.classList.remove("open")
  })
  window.addEventListener("resize", () => card.classList.contains("open") && place())
  wrap.addEventListener("click", () => load(true))

  // ------------------------------------------------------------------- load
  async function load(fresh = false) {
    wrap.classList.add("is-loading")
    try {
      // `fresh` skips the gateway's short cache so a click really re-reads.
      const res = await apiFetch(
        fresh ? "/api/usage?fresh=1" : "/api/usage",
        fresh ? { cache: "no-store" } : undefined,
      )
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      state.data = body
      state.error = null
    } catch (err) {
      state.error = err.message
    } finally {
      wrap.classList.remove("is-loading")
      renderCompact()
      if (card.classList.contains("open")) {
        renderCard()
        place()
      }
    }
  }

  renderCompact()
  load()

  return {
    el: wrap,
    refresh: () => load(true),
    destroy() {
      clearTimeout(hideTimer)
      wrap.remove()
      card.remove()
    },
  }
}
