import { hostRun, resolveCommand } from "./terminal.js"
import { shq } from "./ssh.js"

/** Pulls the first JSON object out of the command output. */
function firstJson(text) {
  const trimmed = text.trim()
  try {
    return JSON.parse(trimmed)
  } catch {}
  for (const line of trimmed.split("\n")) {
    const t = line.trim()
    if (!t.startsWith("{")) continue
    try {
      return JSON.parse(t)
    } catch {}
  }
  return null
}

/**
 * Account quota usage, straight from the agent's own CLI: `agy usage --json`.
 *
 * Each model group shares a weekly and a 5-hour bucket; both report the
 * remaining fraction and when they reset. A reset_time at the epoch means the
 * bucket is untouched.
 */
export async function getUsage({ cfg, ssh }) {
  const bin = await resolveCommand({
    cfg,
    ssh,
    command: cfg.conversations?.command || cfg.acp.agentBinary,
  })
  const { code, stdout, stderr } = await hostRun(cfg, ssh, `${shq(bin)} usage --json 2>&1`)
  const raw = `${stdout}${stderr}`
  const parsed = firstJson(raw)
  if (!parsed) throw new Error(raw.trim().split("\n").slice(-2).join(" ") || `usage exited with ${code}`)
  if (parsed.status && parsed.status !== "SUCCESS") {
    throw new Error(`agy usage reported ${parsed.status}`)
  }

  const data = parsed?.command?.data
  if (!data?.groups?.length) throw new Error("agy usage returned no model groups")

  return {
    status: parsed.status ?? null,
    description: data.description ?? null,
    groups: data.groups.map((g) => ({
      name: g.name,
      // "Models within this group: A, B, C" -> "A, B, C"
      models: String(g.description ?? "").replace(/^Models within this group:\s*/i, "") || null,
      buckets: (g.buckets ?? []).map((b) => ({
        id: b.id,
        name: b.name,
        window: b.window ?? null,
        remaining: typeof b.remaining_fraction === "number" ? b.remaining_fraction : null,
        resetTime: b.reset_time ?? null,
        description: b.description ?? null,
      })),
    })),
    fetchedAt: Date.now(),
  }
}
