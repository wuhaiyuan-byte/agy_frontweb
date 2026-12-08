import { spawn, execFileSync } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { shq } from "./ssh.js"
import { resolveCommand } from "./terminal.js"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/**
 * A non-interactive SSH exec has no locale at all (LANG/LC_ALL unset, charmap
 * falls back to ASCII). An agent TUI running under that mangles UTF-8 titles,
 * so every session we start gets an explicit UTF-8 locale.
 */
export const SESSION_ENV = "env LANG=C.UTF-8 LC_ALL=C.UTF-8 TERM=xterm-256color"

/**
 * `cd <cwd> && exec <binary> [args...]`, with the binary resolved on the agent
 * host — a non-interactive SSH exec has a minimal PATH.
 *
 * Only the first word is touched; the rest of the command is passed through
 * verbatim so quoted arguments survive.
 */
export async function buildSessionCommand({ cfg, ssh, command, cwd }) {
  const m = /^(\S+)([\s\S]*)$/.exec(String(command).trim())
  const bin = m ? m[1] : String(command).trim()
  const rest = m ? m[2] : ""
  const resolved = await resolveCommand({ cfg, ssh, command: bin })
  return `cd ${shq(cwd)} && exec ${SESSION_ENV} ${shq(resolved)}${rest}`
}

/**
 * One terminal session: a PTY on the agent host running `command`.
 *
 * This is the plain SSH path — nothing wraps the program, so scrolling stays
 * local to the browser, closing the browser ends the remote process, and the
 * exit code / signal come back untouched. Events: "exit" ({code, signal}),
 * "close".
 */
export async function openSshSession({ cfg, ssh, command, cwd, cols, rows }) {
  const cmd = await buildSessionCommand({ cfg, ssh, command, cwd })
  const events = new EventEmitter()

  if (cfg.ssh.mode === "local") {
    // Node has no PTY. `script` would give us one with a 0x0 window, so a
    // small Python bridge allocates a real PTY at the requested size and
    // accepts live resizes over a FIFO.
    const fifo = path.join(os.tmpdir(), `agyssh-pty-${process.pid}-${Date.now()}`)
    try {
      execFileSync("mkfifo", [fifo])
    } catch (err) {
      throw new Error(`could not create a pty control fifo: ${err.message}`)
    }
    const bridge = path.join(ROOT, "tools", "pty-bridge.py")
    const child = spawn("python3", [bridge, String(cols), String(rows), fifo, cmd], {
      env: { ...process.env, TERM: "xterm-256color" },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const cleanup = () => {
      try {
        fs.rmSync(fifo, { force: true })
      } catch {}
    }
    child.on("close", (code, signal) => {
      cleanup()
      events.emit("exit", { code, signal })
      events.emit("close")
    })
    child.on("error", (err) => {
      cleanup()
      events.emit("error", err)
    })
    return {
      input: child.stdin,
      output: child.stdout,
      events,
      resize(c, r) {
        try {
          fs.writeFileSync(fifo, `${c}x${r} `)
        } catch {}
      },
      close() {
        try {
          child.kill("SIGTERM")
        } catch {}
        cleanup()
      },
    }
  }

  const ch = await ssh.exec(cmd, {
    pty: { term: "xterm-256color", cols, rows, height: 0, width: 0 },
  })
  ch.on("exit", (code, signal) => events.emit("exit", { code, signal }))
  ch.on("close", () => events.emit("close"))
  return {
    input: ch,
    output: ch,
    events,
    resize(c, r) {
      try {
        ch.setWindow(r, c, 0, 0)
      } catch {}
    },
    close() {
      try {
        ch.close()
      } catch {}
    },
  }
}
