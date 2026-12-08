// Session list. The content is the agent's own `/resume` picker, read off its
// screen by the gateway, in the picker's order. Only the day grouping is added
// here, using the absolute timestamp from `agy conversations list`.

import { mountTopbar } from "/shell.js"
import { apiFetch } from "/auth.js"
import { mountBlackHole } from "/blackhole.js"

const $ = (id) => document.getElementById(id)
const inner = $("s-inner")
const search = $("s-search")
const refreshBtn = $("s-refresh")

mountTopbar({ active: "sessions", title: "会话" })

let items = []

function dayBucket(ms) {
  if (!ms) return "更早"
  const now = new Date()
  const d = new Date(ms)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfYesterday = startOfToday - 86_400_000
  if (d.getTime() >= startOfToday) return "今天"
  if (d.getTime() >= startOfYesterday) return "昨天"
  return "更早"
}

const AVATAR_COLORS = ["#5c5c5c", "#3b5cf6", "#2eaf5a", "#ee7330", "#e4429e", "#623be2", "#0096b8"]

function avatarFor(title) {
  let h = 0
  for (const ch of title) h = (h * 31 + ch.codePointAt(0)) >>> 0
  return { letter: (title.trim()[0] ?? "?").toUpperCase(), color: AVATAR_COLORS[h % AVATAR_COLORS.length] }
}

function render() {
  const raw = search.value.trim()
  const scoped = /^title:(.*)$/i.exec(raw)
  const q = (scoped ? scoped[1] : raw).trim().toLowerCase()
  const rows = q ? items.filter((c) => c.title.toLowerCase().includes(q)) : items

  inner.innerHTML = ""
  if (!rows.length) {
    const e = document.createElement("div")
    e.className = "s-empty"
    e.textContent = q ? "没有匹配的会话" : "（还没有数据，点左侧「刷新列表」）"
    inner.appendChild(e)
    return
  }

  // Keep the picker's order; only insert day headers when the bucket changes.
  let lastBucket = null
  let group = null
  for (const c of rows) {
    const bucket = dayBucket(c.modifiedAt)
    if (bucket !== lastBucket) {
      group = document.createElement("div")
      group.className = "s-group"
      const h = document.createElement("div")
      h.className = "s-group-h"
      h.textContent = bucket
      group.appendChild(h)
      inner.appendChild(group)
      lastBucket = bucket
    }

    const a = document.createElement("a")
    a.className = "s-row"
    a.href = c.id ? `/?c=${encodeURIComponent(c.id)}` : "#"
    const av = avatarFor(c.title)
    a.innerHTML = `
      <span class="s-avatar" style="background:${av.color}"></span>
      <span class="s-title"></span>
      <span class="s-meta"></span>
      <span class="s-proj"></span>`
    a.querySelector(".s-avatar").textContent = av.letter
    a.querySelector(".s-title").textContent = c.title
    a.querySelector(".s-meta").textContent = `${c.steps} steps · ${c.ago}`
    a.querySelector(".s-proj").textContent = c.workspace ?? ""
    a.title = `${c.title}\n${c.steps} steps · ${c.ago} ago${c.workspace ? `\n工作目录: ${c.workspace}` : ""}`
    if (!c.id) a.style.cursor = "default"
    group.appendChild(a)
  }
}

async function load(force = false) {
  if (refreshBtn) refreshBtn.textContent = force ? "读取中…" : "刷新列表"
  try {
    const res = await apiFetch("/api/resume", force ? { method: "POST" } : undefined)
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
    items = (await res.json()).items ?? []
    render()
  } catch (err) {
    inner.innerHTML = ""
    const e = document.createElement("div")
    e.className = "s-empty"
    e.textContent = `读取失败：${err.message}`
    inner.appendChild(e)
  } finally {
    if (refreshBtn) refreshBtn.textContent = "刷新列表"
  }
}

search.addEventListener("input", render)
refreshBtn?.addEventListener("click", () => load(true))

if (location.hash === "#search") search.focus()
load()

mountBlackHole()
