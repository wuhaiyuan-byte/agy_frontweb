// Reproduce: does chat history survive a page reload (re-attach) and a gateway restart?
import WebSocket from "ws"

const host = process.env.AGYSSH_HOST || "127.0.0.1"
const port = process.env.AGYSSH_PORT || "8977"
const token = process.env.AGYSSH_TOKEN || ""
const cwd = process.env.AGYSSH_CWD || "./work"
const url = `ws://${host}:${port}/ws${token ? `?token=${encodeURIComponent(token)}` : ""}`

const mode = process.argv[2] // "create" | "reload"
const sessionId = process.argv[3]

const ws = new WebSocket(url)
const seen = []

ws.on("open", () => {
  if (mode === "create") ws.send(JSON.stringify({ t: "new", cwd }))
  else ws.send(JSON.stringify({ t: "attach", sessionId, since: 0 }))
})

ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString())
  seen.push(msg)
  if (msg.t === "error") {
    console.log("GATEWAY ERROR:", msg.message)
    return
  }
  if (msg.t === "ready") {
    if (mode === "create") {
      ws.send(JSON.stringify({ t: "prompt", text: "remember the code word BANANA" }))
    } else {
      // Wait for the replay that follows `ready` before reporting.
      setTimeout(() => {
        const counts = {}
        for (const m of seen) counts[m.t] = (counts[m.t] ?? 0) + 1
        const chunks = seen.filter((m) => m.t === "update" && m.update?.sessionUpdate === "agent_message_chunk")
        const userEvents = seen.filter((m) => m.t === "user")
        const userChunks = seen.filter((m) => m.t === "update" && m.update?.sessionUpdate === "user_message_chunk")
        console.log("RELOAD sessionId=", msg.session.id)
        console.log("  event types:", JSON.stringify(counts))
        console.log("  user events (gateway):", userEvents.length, userEvents.map((u) => u.text).join(" | ").slice(0, 80))
        console.log("  user chunks (agent replay):", userChunks.length)
        console.log("  assistant chunks:", chunks.length)
        console.log("  assistant text:", chunks.map((c) => c.update.content?.text).join("").slice(0, 120))
        console.log("  tool calls:", seen.filter((m) => m.t === "update" && m.update?.sessionUpdate === "tool_call").length)
        ws.close()
      }, 1500)
    }
  } else if (msg.t === "end" && mode === "create") {
    console.log("CREATED sessionId=", msg.seq ? "" : "")
    ws.close()
  }
})

ws.on("close", () => {
  if (mode === "create") {
    const ready = seen.find((m) => m.t === "ready")
    console.log("CREATED sessionId=" + ready?.session.id)
    console.log("  events:", seen.length, "types:", JSON.stringify(seen.reduce((a, m) => ((a[m.t] = (a[m.t] ?? 0) + 1), a), {})))
  }
  process.exit(0)
})
ws.on("error", (e) => {
  console.error("WS ERROR", e.message)
  process.exit(1)
})
setTimeout(() => {
  console.error("TIMEOUT")
  process.exit(1)
}, 170_000)
