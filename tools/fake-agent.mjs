#!/usr/bin/env node
// A fake ACP agent used to exercise gateway paths that a real `agy` will not
// reliably trigger: permission requests, agent->client fs requests, and the
// credential-path refusal. Speaks the same newline-delimited JSON-RPC as
// `agy acp --stdio`.
//
// Usage: node tools/fake-agent.mjs            (driven by the gateway)
//
// The gateway also runs `agy usage --json` and `agy conversations list` through
// the configured binary. This fake agent speaks neither, and used to wait
// forever on stdin for a JSON-RPC line that never came — one stuck process per
// call. Anything that is not an ACP stdio server exits immediately.

const args = process.argv.slice(2)
if (!args.includes("--stdio")) {
  process.exit(0)
}

let buf = ""
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n")

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result })
}

function request(method, params) {
  return new Promise((resolve) => {
    const id = Math.floor(Math.random() * 1e9)
    pending.set(id, resolve)
    send({ jsonrpc: "2.0", id, method, params })
  })
}

const pending = new Map()

process.stdin.on("data", (d) => {
  buf += d.toString()
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.id !== undefined && pending.has(msg.id)) {
      const r = pending.get(msg.id)
      pending.delete(msg.id)
      r(msg)
      continue
    }
    if (msg.id !== undefined && msg.method) return void handle(msg)
    if (msg.id !== undefined) return void reply(msg.id, msg.result ?? {})
    if (msg.method === "session/cancel") return
  }
})

async function handle(msg) {
  const { id, method, params } = msg
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: 1,
        agentInfo: { name: "fake-agent", version: "0" },
        agentCapabilities: { loadSession: false },
      })
    case "session/new":
      return reply(id, {
        sessionId: "fake-session",
        models: { availableModels: [{ modelId: "fake", name: "Fake" }], currentModelId: "fake" },
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        configOptions: [],
      })
    case "session/load":
      return reply(id, {})
    case "session/prompt":
      await runTurn(id, params.sessionId)
      return
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method}` } })
  }
}

async function runTurn(promptId, sessionId) {
  const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } })

  update({
    sessionUpdate: "tool_call",
    toolCallId: "call_1",
    name: "write_file",
    kind: "edit",
    status: "pending",
    title: "Write /tmp/fake.txt",
    rawInput: { Path: "/tmp/fake.txt", Content: "hi" },
  })

  const decision = await request("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "call_1", title: "Write /tmp/fake.txt", kind: "edit" },
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ],
  })
  const outcome = decision.result?.outcome
  update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: outcome?.outcome === "selected" ? "completed" : "failed" })

  // Try to read a credential file through the gateway's fs proxy. The gateway
  // must refuse this.
  const fsRead = await request("fs/read_text_file", {
    sessionId,
    path: "/home/agy/.gemini/antigravity-cli/antigravity-oauth-token",
  })
  const refused = !!fsRead.error

  update({
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: `permission=${outcome?.outcome}:${outcome?.optionId ?? "-"} credential_read_refused=${refused}`,
    },
  })
  reply(promptId, { stopReason: "end_turn", usage: { totalTokens: 1 } })
}
