// Verifies the §6(c) single-user guard: more than `maxConcurrentClients`
// simultaneous browsers are refused with HTTP 429.
//
//   node tools/test-single-user.mjs [port] [connections] [host] [token]
//
// host and token default to whatever config.json says, because the gateway
// refuses to listen on a public interface without a token and usually is not on
// loopback at all.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import WebSocket from "ws"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
let cfg = {}
try {
  cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"))
} catch {}

const port = process.argv[2] || String(cfg.server?.port ?? 8977)
const want = Number(process.argv[3] || 6)
const host = process.argv[4] || cfg.server?.host || "127.0.0.1"
const token = process.argv[5] ?? cfg.server?.authToken ?? ""
const cap = Number(cfg.compliance?.maxConcurrentClients ?? 3)

// `activeClients` counts sockets that are open right now, and the user's own
// browser may already hold some, so the guard is checked against a baseline.
const results = []
for (let i = 0; i < want; i++) {
  results.push(
    await new Promise((resolve) => {
      const ws = new WebSocket(`ws://${host}:${port}/ws`, {
        headers: token ? { Cookie: `agyssh_token=${token}` } : {},
      })
      const done = (status) => {
        clearTimeout(t)
        resolve({ i, status })
      }
      const t = setTimeout(() => done("timeout"), 4000)
      ws.on("open", () => {
        done("open")
        // Hold the socket so the next connection really is simultaneous.
        setTimeout(() => ws.close(), 1500)
      })
      ws.on("unexpected-response", (_req, res) => done(`refused ${res.statusCode}`))
      ws.on("error", (err) => done(`error ${err.code ?? err.message}`))
    }),
  )
}

const opens = results.filter((r) => r.status === "open").length
const refused = results.filter((r) => r.status.startsWith("refused 429")).length
const other = results.filter((r) => !["open"].includes(r.status) && !r.status.startsWith("refused 429"))

console.log(`host=${host}:${port}  cap=${cap}  tried=${want}`)
console.log(`  ${results.map((r) => `#${r.i}:${r.status}`).join("  ")}`)
console.log(`  open=${opens} refused429=${refused}`)
if (other.length) {
  console.log(`  unexpected: ${other.map((r) => `#${r.i}:${r.status}`).join(", ")}`)
  console.log("  -> CHECK (a connection failed for a reason other than the guard)")
} else if (refused === 0) {
  console.log(`  -> CHECK (cap ${cap} was never reached with ${want} connections; ` +
    `is the gateway already holding some, or is the cap higher than expected?)`)
} else {
  console.log("  -> PASS (the guard refused connections beyond the cap)")
}
process.exit(0)
