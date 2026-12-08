#!/usr/bin/env node
// Live, human-readable view of a gateway transcript.
//
//   node tools/watch.mjs                       # list sessions
//   node tools/watch.mjs <session-id-prefix>   # follow one session
//
// Reads data/transcripts/<id>.jsonl (the gateway's own record). Never touches
// the agent process or its files.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const DIR = path.join(ROOT, "data", "transcripts")

const dim = (s) => `\x1b[2m${s}\x1b[0m`
const bold = (s) => `\x1b[1m${s}\x1b[0m`
const cyan = (s) => `\x1b[36m${s}\x1b[0m`
const green = (s) => `\x1b[32m${s}\x1b[0m`
const yellow = (s) => `\x1b[33m${s}\x1b[0m`
const red = (s) => `\x1b[31m${s}\x1b[0m`

function list() {
  let files
  try {
    files = fs.readdirSync(DIR).filter((f) => f.endsWith(".jsonl"))
  } catch {
    console.log("no transcripts yet (data/transcripts/ is empty)")
    return
  }
  const rows = files
    .map((f) => {
      const full = path.join(DIR, f)
      const st = fs.statSync(full)
      return { id: f.replace(/\.jsonl$/, ""), size: st.size, mtime: st.mtime }
    })
    .sort((a, b) => b.mtime - a.mtime)
  for (const r of rows) {
    console.log(
      `  ${cyan(r.id.slice(0, 8))}  ${String(Math.round(r.size / 1024)).padStart(6)} KB  ${dim(
        r.mtime.toLocaleString(),
      )}`,
    )
  }
  console.log(dim(`\n  ${rows.length} session(s). Watch one with: node tools/watch.mjs <id-prefix>`))
}

function render(entry) {
  const p = entry.payload
  const seq = dim(`#${entry.seq}`)
  switch (p.t) {
    case "user":
      return `${seq} ${bold(cyan("你"))}  ${p.text}`
    case "update": {
      const u = p.update ?? {}
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          return `${seq} ${bold(green("agy"))}  ${u.content?.text ?? ""}`
        case "agent_thought_chunk":
          return `${seq} ${dim("思考")}  ${dim(u.content?.text ?? "")}`
        case "user_message_chunk":
          return `${seq} ${bold(cyan("你"))}  ${u.content?.text ?? ""}`
        case "tool_call":
          return `${seq} ${yellow("▸ 工具")} ${u.name ?? ""} — ${u.title ?? ""} ${dim(`[${u.status ?? ""}]`)}`
        case "tool_call_update": {
          const out = (u.content ?? [])
            .map((c) => c.content?.text ?? (c.type === "diff" ? `diff ${c.path}` : ""))
            .filter(Boolean)
            .join(" ")
          return `${seq} ${yellow("  ↳")} ${dim(`[${u.status ?? ""}]`)} ${dim(out.slice(0, 200))}`
        }
        case "plan":
          return `${seq} ${yellow("计划")}  ${(u.entries ?? []).map((e) => e.content).join(" | ")}`
        case "session_info_update":
          return `${seq} ${dim(`标题: ${u.title ?? ""}`)}`
        case "usage_update":
          return `${seq} ${dim(`用量 ${u.used}/${u.size}`)}`
        case "available_commands_update":
          return `${seq} ${dim(`可用命令 ${(u.availableCommands ?? []).length} 个`)}`
        case "config_option_update":
          return `${seq} ${dim("配置变更")} ${(u.configOptions ?? []).map((o) => `${o.id}=${o.currentValue}`).join(" ")}`
        default:
          return `${seq} ${dim(u.sessionUpdate ?? "?")}`
      }
    }
    case "permission": {
      const opts = (p.options ?? []).map((o) => o.name).join(" / ")
      return `${seq} ${red(bold("⚠ 需要确认"))} ${p.toolCall?.title ?? ""}  ${dim(`[${opts}]`)}`
    }
    case "end":
      return `${seq} ${dim(`— 回合结束 (${p.stopReason}) —`)}`
    case "status":
      return `${seq} ${dim(`状态 ${p.state}${p.busy ? " · 运行中" : ""}`)}`
    case "error":
      return `${seq} ${red("错误")}  ${p.message}`
    default:
      return `${seq} ${dim(p.t)}`
  }
}

function follow(file) {
  let pos = 0
  const pump = () => {
    let size
    try {
      size = fs.statSync(file).size
    } catch {
      return
    }
    if (size <= pos) return
    const fd = fs.openSync(file, "r")
    const buf = Buffer.alloc(size - pos)
    fs.readSync(fd, buf, 0, buf.length, pos)
    fs.closeSync(fd)
    pos = size
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        console.log(render(JSON.parse(line)))
      } catch {}
    }
  }
  pump()
  console.log(dim(`\n— 跟随 ${path.basename(file)}，Ctrl+C 退出 —\n`))
  fs.watchFile(file, { interval: 400 }, pump)
}

const arg = process.argv[2]
if (!arg) {
  console.log(bold("\n会话列表\n"))
  list()
  process.exit(0)
}

const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.startsWith(arg) && f.endsWith(".jsonl")) : []
if (!files.length) {
  console.log(red(`没有以 "${arg}" 开头的会话`))
  list()
  process.exit(1)
}
follow(path.join(DIR, files[0]))
