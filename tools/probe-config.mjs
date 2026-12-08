// Probe session/set_config_option + session/set_mode against real `agy acp`.
import { spawn } from "node:child_process"

const CWD = "/tmp/opencode/acpprobe"
const proc = spawn("agy", ["acp", "--stdio", "--add-dir", CWD], {
  env: { ...process.env, PATH: process.env.PATH + ":" + process.env.HOME + "/.local/bin" },
  stdio: ["pipe", "pipe", "inherit"],
})

let buf = ""
let nextId = 0
const pending = new Map()

function request(method, params) {
  const id = ++nextId
  return new Promise((resolve) => {
    pending.set(id, { method, resolve })
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
}

proc.stdout.on("data", (d) => {
  buf += d.toString()
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (msg.id !== undefined && msg.method) {
      proc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }) + "\n",
      )
      continue
    }
    const p = pending.get(msg.id)
    if (p) {
      pending.delete(msg.id)
      console.log(`\n=== ${p.method} ===`)
      console.log(JSON.stringify(msg.result ?? msg.error, null, 2).slice(0, 800))
      p.resolve(msg.result ?? msg.error)
    }
  }
})

const show = async (label, method, params) => {
  const r = await request(method, params)
  return r
}

const init = await show("initialize", "initialize", {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
})
const created = await request("session/new", { cwd: CWD, mcpServers: [] })
const sessionId = created.sessionId
console.log("\n=== session/new ===")
console.log(
  JSON.stringify(
    {
      sessionId,
      configOptions: created.configOptions?.map((o) => ({
        id: o.id,
        category: o.category,
        currentValue: o.currentValue,
        options: o.options?.map((x) => x.value),
      })),
      modes: created.modes,
    },
    null,
    2,
  ).slice(0, 1400),
)

await show("set model", "session/set_config_option", {
  sessionId,
  optionId: "model",
  value: "gemini-4-carbon",
})
await show("set thought_level", "session/set_config_option", {
  sessionId,
  optionId: "thought_level",
  value: "low",
})
await show("set mode", "session/set_mode", { sessionId, modeId: "plan" })
await show("prompt", "session/prompt", {
  sessionId,
  prompt: [{ type: "text", text: "reply with exactly: OK" }],
})

setTimeout(() => proc.kill(), 300)
