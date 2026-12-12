import { shq } from "./ssh.js"
import { hostRun } from "./terminal.js"

// The agent's own `/resume` picker renders one row per conversation:
//   > [CURRENT] <title>   [<workspace>]   <n> steps   <age> ago
// and a footer telling us which slice of the list is on screen.
// A row ends with its step count and an age, and the agent uses three forms:
// "just now", a relative age ("9m ago", "2d ago") and, for older ones, a
// calendar date ("Dec 8"). Matching only some of them silently dropped
// conversations — and because a page is only accepted when it holds as many
// rows as the footer claims, one unmatched row can fail the whole scrape.
const TAIL =
  /(\d+)\s+steps\s+(just now|\d+[smhd]\s+ago|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2})\s*$/
const FOOT = /\[(\d+)-(\d+)\s+of\s+(\d+)\s+items\]/
// The picker is on screen once its search hint is. The pagination footer is not
// a reliable signal: the picker only prints it when the list needs more than
// one page, so a short list has no footer at all.
const PICKER = /Type to search conversations/

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseRows(screen) {
  const rows = []
  for (const raw of screen.split("\n")) {
    const line = raw.replace(/\s+$/, "")
    if (!line.trim()) continue
    const m = TAIL.exec(line)
    if (!m) continue
    const current = /\[CURRENT\]/.test(line)
    const head = line
      .slice(0, m.index)
      .trim()
      .replace(/^>\s*/, "")
      .replace(/^\[CURRENT\]\s+/, "")
    const parts = head
      .split(/\s{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
    rows.push({
      title: parts[0] ?? "",
      // The picker shows the workspace only when it differs from the current one.
      workspace: parts.length > 1 ? parts[parts.length - 1] : null,
      steps: Number(m[1]),
      ago: m[2],
      current,
    })
  }
  return rows
}

/**
 * Reads the agent's `/resume` picker off the screen.
 *
 * Nothing here opens the agent's database or files: a throwaway tmux session
 * runs the agent, `/resume` is typed into it, and the rendered pane is read
 * back — exactly what you would do by eye over SSH. The scratch session is
 * always killed afterwards.
 *
 * Scope: only the picker's **CLI** tab, which is what `/resume` opens on. The
 * `Other` tab lists conversations the Antigravity app / IDE / hub created;
 * those are not the CLI's conversations, so this gateway never shows, renames
 * or deletes them. `Tab` is never sent and every scrape starts a fresh tmux
 * session, so the picker is always on its CLI tab.
 *
 * Note that the CLI tab itself is not limited to the current directory: a
 * conversation the CLI started elsewhere shows up there with a workspace
 * column, and that row is part of the list.
 */
export async function scrapeResume({ cfg, ssh, cwd }) {
  const name = `${cfg.terminal.sessionPrefix}-scrape`
  const capture = async () =>
    (await hostRun(cfg, ssh, `tmux capture-pane -p -t ${shq(name)} 2>/dev/null || true`)).stdout
  const keys = async (key, times = 1) => {
    for (let i = 0; i < times; i++) {
      await hostRun(cfg, ssh, `tmux send-keys -t ${shq(name)} ${key}`)
      await sleep(250)
    }
  }

  await hostRun(cfg, ssh, `tmux kill-session -t ${shq(name)} 2>/dev/null || true`)
  await hostRun(
    cfg,
    ssh,
    `tmux new-session -d -s ${shq(name)} -x 220 -y 60 -c ${shq(cwd)} ${shq(cfg.terminal.command)}`,
  )

  try {
    let booted = false
    for (let i = 0; i < 40 && !booted; i++) {
      await sleep(500)
      const out = await capture()
      if (/for shortcuts/.test(out)) booted = true
      else if (/trust the contents/i.test(out)) {
        throw new Error(
          "the agent is asking whether to trust this workspace; open the terminal view once and accept it",
        )
      }
    }
    if (!booted) throw new Error("the agent TUI did not start")

    // The TUI can swallow the first keystrokes while it is still settling, so
    // `/resume` is re-sent a few times before giving up.
    let ready = false
    for (let attempt = 0; attempt < 4 && !ready; attempt++) {
      await hostRun(cfg, ssh, `tmux send-keys -t ${shq(name)} '/resume' Enter`)
      for (let i = 0; i < 15 && !ready; i++) {
        await sleep(500)
        ready = PICKER.test(await capture())
      }
      if (!ready) await sleep(500)
    }
    if (!ready) throw new Error("the resume picker did not appear")

    await keys("Left", 8) // back to the first page

    // When the list needs more than one page the footer says which slice each
    // capture holds, so pages are placed by index instead of being guessed from
    // order. The footer can appear before the last row is painted, so a page is
    // only accepted once it actually holds as many rows as the footer claims.
    //
    // With no footer the whole list is on screen: accept it once two captures
    // in a row agree, so a half-painted screen is not mistaken for the list.
    const byIndex = new Map()
    let total = null
    let previous = null
    let agreed = 0
    for (let page = 0; page < 40; page++) {
      let placed = false
      for (let attempt = 0; attempt < 8 && !placed; attempt++) {
        const out = await capture()
        const f = FOOT.exec(out)
        const rows = parseRows(out)
        // Scope note: the CLI tab legitimately lists conversations the CLI
        // started in *other* directories too, and prints a workspace column for
        // those. So a workspace column is not a sign that we drifted onto the
        // `Other` tab — it is just another CLI conversation, and it belongs in
        // the list. What keeps us on the CLI tab is that `Tab` is never sent
        // and every scrape runs in a fresh tmux session, where the picker opens
        // on CLI.
        if (!f) {
          const key = rows.map((r) => `${r.title}|${r.steps}|${r.ago}`).join("\n")
          agreed = key && key === previous ? agreed + 1 : 0
          previous = key
          if (rows.length && agreed >= 1) {
            // No footer: either the whole list fits on one page, or the footer
            // has not been painted yet. A half-painted screen used to be taken
            // as the complete list, so ask the picker: page right once. A single
            // page does not move; a longer list repaints and shows its footer.
            await keys("Right")
            await sleep(450)
            const probe = await capture()
            const probedRows = parseRows(probe)
            const probeKey = probedRows.map((r) => `${r.title}|${r.steps}|${r.ago}`).join("\n")
            if (FOOT.test(probe) || probeKey !== key) {
              // There is more than one page: go back to the first one and let
              // the pagination branch place every slice by index.
              await keys("Left", 8)
              await sleep(450)
              agreed = 0
              previous = null
              continue
            }
            rows.forEach((row, i) => byIndex.set(i, { ...row, rank: i }))
            total = rows.length
            placed = true
            page = 99
            break
          }
          await sleep(300)
          continue
        }
        const from = Number(f[1])
        const to = Number(f[2])
        total = Number(f[3])
        if (rows.length !== to - from + 1) {
          await sleep(300)
          continue
        }
        rows.forEach((row, i) => byIndex.set(from - 1 + i, { ...row, rank: from - 1 + i }))
        placed = true
        if (to >= total) {
          page = 99
          break
        }
      }
      if (!placed) break
      if (page === 99) break
      await keys("Right")
      await sleep(400)
    }

    const items = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
    if (!items.length) throw new Error("the resume picker rendered no rows")
    if (total != null && items.length !== total) {
      throw new Error(`resume list is incomplete: read ${items.length} of ${total}`)
    }
    return { items, total, scrapedAt: Date.now() }
  } finally {
    await hostRun(cfg, ssh, `tmux kill-session -t ${shq(name)} 2>/dev/null || true`)
  }
}

/**
 * The picker shows titles, not ids, so pair each row with a conversation from
 * `agy conversations list` by title. Both lists are recency-ordered, so
 * duplicates line up in order. Rows that cannot be paired stay id-less.
 *
 * The conversation list also carries the absolute modification time, which the
 * picker only shows as a relative age — that is what lets the list page group
 * entries by day.
 */
export function attachIds(resumeItems, conversations) {
  const pool = new Map()
  for (const c of conversations) {
    if (!pool.has(c.title)) pool.set(c.title, [])
    pool.get(c.title).push(c)
  }
  return resumeItems.map((r) => {
    const c = pool.get(r.title)?.shift()
    return {
      ...r,
      id: c?.id ?? null,
      modifiedAt: c?.modifiedAt ?? null,
      size: c?.size ?? null,
      status: c?.status ?? null,
    }
  })
}
