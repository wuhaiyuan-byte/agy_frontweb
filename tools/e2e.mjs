// End-to-end smoke test: drive the gateway over WebSocket exactly like the
// browser does. Usage: node tools/e2e.mjs [port] [prompt] [configChange]
// Needs AGYSSH_TOKEN (the gateway's server.authToken) when auth is on.
import WebSocket from "ws"

const port = process.argv[2] || "8799"
const host = process.env.AGYSSH_HOST || "127.0.0.1"
const token = process.env.AGYSSH_TOKEN || ""
const prompt = process.argv[3] || "reply with exactly: PONG"
const configChange = process.argv[4] // e.g. "model=gemini-4-carbon"

// The gateway accepts the access token only at POST /api/login; the WebSocket
// needs the session cookie that comes back. `?token=` on the socket no longer
// authenticates anything.
let cookie = ""
if (token) {
  const res = await fetch(`http://${host}:${port}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  })
  if (!res.ok) {
    console.error(`LOGIN FAILED: HTTP ${res.status}`)
    process.exit(1)
  }
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]
}

const ws = new WebSocket(`ws://${host}:${port}/ws`, { headers: cookie ? { cookie } : {} })
const seen = []
let done = false

const timer = setTimeout(() => {
  console.error("TIMEOUT")
  process.exit(1)
}, 180_000)

const cwd = process.env.AGYSSH_CWD || "/tmp/opencode/acpprobe"

ws.on("open", () => ws.send(JSON.stringify({ t: "new", cwd })))

ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString())
  seen.push(msg)
  if (msg.t === "ready") {
    console.log("READY session=", msg.session.id)
    console.log("  models:", (msg.models?.availableModels ?? []).length, "modes:", (msg.modes?.availableModes ?? []).length)
    console.log("  configOptions:", (msg.configOptions ?? []).map((o) => `${o.id}=${o.currentValue}`).join(", "))
    console.log("  agentInfo:", JSON.stringify(msg.agentInfo))
    if (configChange) {
      const [configId, ...rest] = configChange.split("=")
      console.log(`  -> set_config_option ${configId}=${rest.join("=")}`)
      ws.send(JSON.stringify({ t: "config", configId, value: rest.join("=") }))
    } else {
      ws.send(JSON.stringify({ t: "prompt", text: prompt }))
    }
  } else if (msg.t === "config") {
    console.log("  config now:", (msg.configOptions ?? []).map((o) => `${o.id}=${o.currentValue}`).join(", "))
    ws.send(JSON.stringify({ t: "prompt", text: prompt }))
  } else if (msg.t === "update") {
    const u = msg.update
    if (u.sessionUpdate === "agent_message_chunk") process.stdout.write(u.content?.text ?? "")
    else console.log(`\n[${u.sessionUpdate}]`, JSON.stringify(u).slice(0, 220))
  } else if (msg.t === "permission") {
    console.log("\n[permission]", JSON.stringify(msg.options))
    const allow = msg.options.find((o) => String(o.kind).startsWith("allow"))
    ws.send(JSON.stringify({ t: "permission", requestId: msg.requestId, optionId: allow?.optionId }))
  } else if (msg.t === "end") {
    console.log("\nEND stopReason=", msg.stopReason, "usage=", JSON.stringify(msg.usage))
    done = true
    clearTimeout(timer)
    ws.close()
  } else if (msg.t === "error") {
    console.log("\nERROR", msg.message)
  } else {
    console.log(`\n[${msg.t}]`, JSON.stringify(msg).slice(0, 200))
  }
})

ws.on("close", () => {
  console.log(`\nclosed (done=${done}, events=${seen.length})`)
  process.exit(done ? 0 : 1)
})
ws.on("error", (e) => {
  console.error("WS ERROR", e.message)
  process.exit(1)
})
