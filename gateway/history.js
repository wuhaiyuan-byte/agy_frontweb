import fs from "node:fs"
import path from "node:path"

/**
 * Append-only transcript for one session, stored by the gateway.
 *
 * The gateway owns the chat history: it never depends on the agent replaying
 * anything back. The agent is treated as a black box behind the SSH channel.
 */
export class SessionHistory {
  #file
  #limit

  constructor(dir, sessionId, limit = 2000) {
    this.#file = path.join(dir, `${sessionId}.jsonl`)
    this.#limit = limit
  }

  get file() {
    return this.#file
  }

  /** Last `limit` entries, oldest first. */
  load() {
    let lines
    try {
      lines = fs.readFileSync(this.#file, "utf8").split("\n").filter(Boolean)
    } catch {
      return []
    }
    const entries = []
    for (const line of lines) {
      try {
        const e = JSON.parse(line)
        if (e && typeof e.seq === "number" && e.payload) entries.push(e)
      } catch {
        // Tolerate a torn final line from an unclean shutdown.
      }
    }
    const kept = entries.slice(-this.#limit)
    // Compact the file when it has grown well past what we ever replay.
    if (lines.length > this.#limit * 3) this.#rewrite(kept)
    return kept
  }

  /** Empties the transcript, for when the agent's own history replaces ours. */
  reset() {
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true })
      fs.writeFileSync(this.#file, "")
    } catch {}
  }

  append(entry) {
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true })
      fs.appendFileSync(this.#file, JSON.stringify(entry) + "\n")
    } catch {
      // Losing durability must never break a live session.
    }
  }

  remove() {
    // Move to a trash folder instead of unlinking, so an accidental delete in
    // the UI never destroys a transcript for good.
    try {
      const dir = path.dirname(this.#file)
      const trash = path.join(dir, ".trash")
      fs.mkdirSync(trash, { recursive: true })
      fs.renameSync(this.#file, path.join(trash, path.basename(this.#file)))
    } catch {}
  }

  #rewrite(entries) {
    try {
      const tmp = `${this.#file}.tmp`
      fs.writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join("\n") + "\n")
      fs.renameSync(tmp, this.#file)
    } catch {}
  }
}
