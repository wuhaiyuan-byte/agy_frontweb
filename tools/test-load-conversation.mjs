// Verify that opening a saved agent conversation loads its history into the
// chat view. Uses the same WebSocket the browser does.
import WebSocket from "ws"

const host = process.env.AGYSSH_HOST || "192.0.2.10"
const port = process.env.AGYSSH_PORT || "8977"
const token = process.env.AGYSSH_TOKEN || ""
const cwd = process.env.AGYSSH_CWD || "./work"
const id = process.argv[2]

const ws = new WebSocket(`ws://${host}:${port}/ws?token=${encodeURIComponent(token)}`)
const seen = []
let reported = false

ws.on("open", () => ws.send(JSON.stringify({ t: "loadConversation", conversationId: id, cwd })))

ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString())
  seen.push(msg)
  if (msg.t === "error") {
    console.log("GATEWAY ERROR:", msg.message)
    process.exit(1)
  }
  if (msg.t === "ready" && !reported) {
    reported = true
    // Let the agent's replay land before reporting.
    setTimeout(() => {
      const kinds = {}
      for (const m of seen) {
        const k = m.t === "update" ? `update:${m.update?.sessionUpdate}` : m.t
        kinds[k] = (kinds[k] ?? 0) + 1
      }
      const userChunks = seen.filter((m) => m.update?.sessionUpdate === "user_message_chunk")
      const agentChunks = seen.filter((m) => m.update?.sessionUpdate === "agent_message_chunk")
      const tools = seen.filter((m) => m.update?.sessionUpdate === "tool_call")
      console.log("READY session=", msg.session.id, "acp=", msg.session.acpSessionId)
      console.log("  事件类型:", JSON.stringify(kinds))
      console.log("  用户消息块:", userChunks.length)
      console.log("  助手消息块:", agentChunks.length)
      console.log("  工具调用:", tools.length)
      console.log("  第一条用户消息:", (userChunks[0]?.update?.content?.text ?? "").slice(0, 70))
      console.log(
        "  助手回复开头:",
        agentChunks.map((c) => c.update.content?.text ?? "").join("").slice(0, 90),
      )
      ws.close()
    }, 6000)
  }
})

ws.on("close", () => process.exit(0))
ws.on("error", (e) => {
  console.log("WS ERROR", e.message)
  process.exit(1)
})
setTimeout(() => {
  console.log("TIMEOUT, 收到", seen.length, "条")
  process.exit(1)
}, 90_000)
