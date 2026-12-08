// Does `agy acp` replay conversation history on session/load?
import { spawn } from "node:child_process"

const CWD = "./work"

function makeAgent() {
  const proc = spawn("agy", ["acp", "--stdio", "--add-dir", CWD], {
    env: { ...process.env, PATH: process.env.PATH + ":" + process.env.HOME + "/.local/bin" },
    stdio: ["pipe", "pipe", "inherit"],
  })
  let buf = ""
  let nextId = 0
  const pending = new Map()
  const notes = []
  proc.stdout.on("data", (d) => {
    buf += d.toString()
    let i
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id !== undefined && msg.method) {
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }) + "\n")
        continue
      }
      if (msg.method === "session/update") {
        notes.push(msg.params.update)
        continue
      }
      const p = pending.get(msg.id)
      if (p) { pending.delete(msg.id); p(msg.result ?? msg.error) }
    }
  })
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++nextId
      pending.set(id, resolve)
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    })
  return { proc, request, notes }
}

const init = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } } }

// ---- process 1: create a session and have a real turn
const a = makeAgent()
await a.request("initialize", init)
const created = await a.request("session/new", { cwd: CWD, mcpServers: [] })
const sessionId = created.sessionId
console.log("session/new ->", sessionId)
await a.request("session/prompt", {
  sessionId,
  prompt: [{ type: "text", text: "remember the code word BANANA. reply with just: OK" }],
})
console.log("turn 1 notifications:", a.notes.map((u) => u.sessionUpdate).join(", "))
a.proc.kill()
await new Promise((r) => setTimeout(r, 1500))

// ---- process 2: fresh agent, session/load the same id
const b = makeAgent()
await b.request("initialize", init)
console.log("\n--- calling session/load ---")
const t0 = Date.now()
const loaded = await Promise.race([
  b.request("session/load", { sessionId, cwd: CWD, mcpServers: [] }),
  new Promise((r) => setTimeout(() => r({ __timeout: true }), 30000)),
])
console.log("session/load ->", JSON.stringify(loaded).slice(0, 300), `(${Date.now() - t0}ms)`)
await new Promise((r) => setTimeout(r, 3000))
console.log("notifications during load:", b.notes.length)
for (const u of b.notes) {
  const text = u.content?.text ?? u.title ?? ""
  console.log(`  [${u.sessionUpdate}] ${String(text).slice(0, 90)}`)
}
b.proc.kill()
process.exit(0)
