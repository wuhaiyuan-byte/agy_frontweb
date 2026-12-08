import { hostRun, resolveCommand } from "./terminal.js"
import { shq } from "./ssh.js"

// One row of `agy conversations list`:
//   <uuid>  <size>  <YYYY-MM-DD HH:MM>  <status>  <title…>
const ROW =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+(.+?)\s+(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})\s+(\w+)\s*(.*)$/

const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/

/**
 * Every conversation the agent has saved, read through its own CLI.
 *
 * The gateway runs `agy conversations list` on the agent host and parses the
 * table. It never opens the agent's database or any of its files, and it never
 * calls the destructive `clean` / `compact` subcommands.
 */
export async function listConversations({ cfg, ssh }) {
  const bin = cfg.conversations?.command || cfg.acp.agentBinary
  // Ask for the host clock in the same call so relative times are correct even
  // when the gateway and the agent host are in different timezones.
  const { stdout } = await hostRun(
    cfg,
    ssh,
    `date +%s; date '+%Y-%m-%d %H:%M'; ${bin} conversations list --limit 0 --sort age 2>/dev/null || true`,
  )
  const lines = stdout.split("\n")
  const remoteNow = Number(lines[0]) * 1000
  const nowLocal = LOCAL_TIME.exec((lines[1] ?? "").trim())
  const offset = nowLocal
    ? remoteNow -
      Date.UTC(+nowLocal[1], +nowLocal[2] - 1, +nowLocal[3], +nowLocal[4], +nowLocal[5])
    : 0

  const out = []
  for (const line of lines) {
    const m = ROW.exec(line.trim())
    if (!m) continue
    const [, id, size, Y, M, D, h, min, status, title] = m
    out.push({
      id,
      size: size.trim(),
      status,
      title: title.trim() || "(untitled)",
      modified: `${Y}-${M}-${D} ${h}:${min}`,
      modifiedAt: Date.UTC(+Y, +M - 1, +D, +h, +min) + offset,
    })
  }
  return out.sort((a, b) => b.modifiedAt - a.modifiedAt)
}

/**
 * Deletes a saved conversation through the agent's own CLI.
 *
 * `agy conversations clean --yes <id>` is the documented command; flags have
 * to precede the id. The result is verified against a fresh listing rather
 * than trusting the command's exit code alone.
 */
export async function deleteConversation({ cfg, ssh, id }) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) throw new Error("unsafe conversation id")
  const bin = await resolveCommand({
    cfg,
    ssh,
    command: cfg.conversations?.command || cfg.acp.agentBinary,
  })
  const { code, stdout, stderr } = await hostRun(
    cfg,
    ssh,
    `${shq(bin)} conversations clean --yes ${shq(id)} 2>&1`,
  )
  const out = `${stdout}${stderr}`.trim()
  if (/not found/i.test(out)) throw new Error(`conversation ${id} not found`)
  if (code !== 0 || !/Deleted \d+ conversation/i.test(out)) {
    throw new Error(out.split("\n").slice(-3).join(" ") || `clean exited with ${code}`)
  }

  const after = await listConversations({ cfg, ssh })
  if (after.some((c) => c.id === id)) {
    throw new Error(`the agent still lists ${id} after the delete`)
  }
  return { ok: true, id, output: out.split("\n").slice(-1)[0] }
}
