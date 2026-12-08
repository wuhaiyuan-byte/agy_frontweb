import { openSshSession } from "./sshsession.js"
import { listConversations } from "./conversations.js"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Key bytes, all verified against the agent's TUI.
const F2 = "\x1b[12~" // enter inline rename on the selected row
const CTRL_U = "\x15" // clear the inline editor
const CR = "\r"
const ESC = "\x1b"

const TUI_READY = /for shortcuts/
const PICKER_READY = /Type to search conversations/

/**
 * Renames agent conversations by driving the agent's own TUI over SSH.
 *
 * There is no CLI or ACP method for this (the agent answers `session/set_title`
 * with "Method not found"), so the only way to make a rename stick is to do
 * what a person at an SSH prompt would do: open the `/resume` picker, filter to
 * the row, press F2, type the new title, confirm.
 *
 * One long-lived helper session is kept open so renames do not pay the TUI
 * cold start each time. A helper that never sends a message leaves no entry in
 * the conversation list.
 */
export class Renamer {
  #cfg
  #ssh
  #session = null
  #buf = ""
  #starting = null
  #idleTimer = null

  constructor({ cfg, ssh }) {
    this.#cfg = cfg
    this.#ssh = ssh
  }

  #write(data) {
    this.#session?.input.write(data)
  }

  async #wait(re, timeoutMs) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (re.test(this.#buf)) return true
      await sleep(120)
    }
    return false
  }

  async #ensure() {
    if (this.#session) return this.#session
    if (this.#starting) return this.#starting
    this.#starting = (async () => {
      const cwd = this.#cfg.ssh.defaultWorkdir || this.#cfg.ssh.workdirRoot
      const s = await openSshSession({
        cfg: this.#cfg,
        ssh: this.#ssh,
        command: this.#cfg.terminal.command,
        cwd,
        cols: 200,
        rows: 50,
      })
      this.#session = s
      this.#buf = ""
      s.output.on("data", (d) => {
        this.#buf += d.toString("utf8")
        if (this.#buf.length > 200_000) this.#buf = this.#buf.slice(-100_000)
      })
      const drop = () => {
        if (this.#session === s) this.#session = null
      }
      s.events?.on("close", drop)
      s.events?.on("exit", drop)
      if (!(await this.#wait(TUI_READY, 25_000))) {
        this.#session = null
        s.close()
        throw new Error("the agent TUI did not start")
      }
      this.#starting = null
      return s
    })()
    return this.#starting
  }

  #bumpIdle() {
    clearTimeout(this.#idleTimer)
    this.#idleTimer = setTimeout(() => this.close(), 10 * 60_000)
    this.#idleTimer.unref?.()
  }

  /**
   * @param {string} conversationId
   * @param {string} currentTitle  what the picker currently shows for it
   * @param {string} newTitle
   * @returns {Promise<{ok: true, title: string}>}
   */
  async rename(conversationId, currentTitle, newTitle) {
    if (!newTitle || !newTitle.trim()) throw new Error("title must not be empty")
    const wanted = newTitle.trim()

    await this.#ensure()
    this.#bumpIdle()

    let lastError = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.#drive(currentTitle, wanted)
        // Verify against the agent's own listing rather than trusting the screen.
        const after = await listConversations({ cfg: this.#cfg, ssh: this.#ssh })
        const row = after.find((c) => c.id === conversationId)
        if (!row) throw new Error(`conversation ${conversationId} is no longer listed`)
        if (row.title !== wanted) {
          throw new Error(`the agent kept "${row.title}" instead of "${wanted}"`)
        }
        return { ok: true, title: row.title }
      } catch (err) {
        lastError = err
        await sleep(1200)
      }
    }
    throw new Error(`${lastError?.message ?? "rename failed"} (after 3 attempts)`)
  }

  /** One pass: back to a clean prompt, open the picker, filter, rename. */
  async #drive(currentTitle, wanted) {
    // Esc clears the search box first and only then closes the picker, so send
    // it twice to guarantee we are back at the prompt with nothing typed.
    this.#write(ESC)
    await sleep(350)
    this.#write(ESC)
    await sleep(500)

    this.#buf = ""
    this.#write(`/resume${CR}`)
    if (!(await this.#wait(PICKER_READY, 15_000))) {
      const tail = this.#buf.replace(/\s+/g, " ").slice(-160)
      throw new Error(`could not open the resume picker (screen tail: ${tail})`)
    }
    await sleep(400)

    // Filter to exactly the row we mean to rename.
    this.#write(`title:${currentTitle}`)
    if (!(await this.#wait(/Search:/, 6_000))) {
      throw new Error("the picker's search box did not accept the title filter")
    }
    await sleep(900)

    // F2 -> clear -> type -> confirm.
    this.#write(F2)
    await sleep(600)
    this.#write(CTRL_U)
    await sleep(400)
    this.#write(wanted)
    await sleep(700)
    this.#write(CR)
    await sleep(1200)
    this.#write(ESC)
    await sleep(350)
    this.#write(ESC)
    await sleep(400)
  }

  close() {
    clearTimeout(this.#idleTimer)
    try {
      this.#session?.close()
    } catch {}
    this.#session = null
    this.#starting = null
  }
}
