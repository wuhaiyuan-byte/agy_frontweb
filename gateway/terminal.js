import { spawn, exec, execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { shq } from "./ssh.js"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const SAFE_NAME = /^[A-Za-z0-9_-]{1,48}$/

/**
 * A non-interactive SSH exec gets a minimal PATH, so a bare command name like
 * `agy` often will not resolve even though an interactive login shell would
 * find it. Look the binary up once on the agent host and cache the result.
 */
const resolved = new Map()

export async function resolveCommand({ cfg, ssh, command }) {
  if (command.includes("/")) return command
  if (resolved.has(command)) return resolved.get(command)
  const { stdout } = await hostRun(
    cfg,
    ssh,
    `command -v ${shq(command)} 2>/dev/null || ` +
      `for d in "$HOME/.local/bin" "$HOME/bin" /usr/local/bin; do ` +
      `[ -x "$d/${command}" ] && echo "$d/${command}" && break; done`,
  )
  const path = stdout.trim().split("\n")[0]?.trim()
  const out = path || command
  resolved.set(command, out)
  return out
}

/** Runs a command on the agent host (over SSH, or locally in dev mode). */
export async function hostRun(cfg, ssh, command) {
  if (cfg.ssh.mode === "local") {
    return new Promise((resolve) => {
      exec(command, { maxBuffer: 1 << 20 }, (err, stdout, stderr) =>
        resolve({ code: err ? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "" }),
      )
    })
  }
  return ssh.run(command)
}

/**
 * Every tmux session on the agent host, with the metadata needed to tell them
 * apart: when it was created, when it last saw activity, whether a browser is
 * attached, what is running in it, and the last few lines of its screen.
 *
 * tmux carries no conversation title, so the preview and a user-chosen name
 * are what make a list of sessions navigable.
 */
export async function listTerminalSessions({ cfg, ssh }) {
  const fmt = [
    "#{session_name}",
    "#{session_created}",
    "#{session_activity}",
    "#{session_windows}",
    "#{session_attached}",
  ].join("\t")
  const { stdout } = await hostRun(cfg, ssh, `tmux list-sessions -F ${shq(fmt)} 2>/dev/null || true`)

  const sessions = []
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue
    const [name, created, activity, windows, attached] = line.split("\t")
    if (!SAFE_NAME.test(name)) continue
    const detail = await hostRun(
      cfg,
      ssh,
      `tmux display-message -p -t ${shq(name)} '#{pane_current_command}' 2>/dev/null; ` +
        `tmux capture-pane -p -t ${shq(name)} 2>/dev/null | grep -v '^[[:space:]]*$' | tail -3`,
    )
    const [cmd = "", ...preview] = detail.stdout.split("\n")
    sessions.push({
      name,
      created: Number(created) * 1000,
      activity: Number(activity) * 1000,
      windows: Number(windows) || 1,
      attached: Number(attached) || 0,
      command: cmd.trim(),
      preview: preview.map((l) => l.trimEnd()).filter(Boolean),
    })
  }
  return sessions.sort((a, b) => b.activity - a.activity)
}

export async function killTerminalSession({ cfg, ssh, name }) {
  if (!SAFE_NAME.test(name)) throw new Error("unsafe terminal session name")
  await hostRun(cfg, ssh, `tmux kill-session -t ${shq(name)} 2>&1 || true`)
}

export async function renameTerminalSession({ cfg, ssh, name, to }) {
  if (!SAFE_NAME.test(name) || !SAFE_NAME.test(to)) throw new Error("unsafe terminal session name")
  await hostRun(cfg, ssh, `tmux rename-session -t ${shq(name)} ${shq(to)} 2>&1 || true`)
}

/**
 * Kills sessions nobody is attached to. Without this, every conversation
 * opened in the terminal view leaves an agent process running forever.
 * `minutes` of 0 means "all detached sessions, regardless of age".
 */
export async function killDetachedTerminalSessions({ cfg, ssh, minutes = 0 }) {
  const sessions = await listTerminalSessions({ cfg, ssh })
  const cutoff = minutes > 0 ? Date.now() - minutes * 60_000 : Infinity
  const killed = []
  for (const s of sessions) {
    if (s.attached > 0) continue
    if (minutes > 0 && s.activity && s.activity > cutoff) continue
    await killTerminalSession({ cfg, ssh, name: s.name })
    killed.push(s.name)
  }
  return killed
}

/**
 * tmux attach-or-create. tmux lives on the agent host, so the session keeps
 * running across browser reloads, network drops and device changes — this is
 * what makes the terminal view "stay on screen".
 */
export function buildTmuxCommand({ name, cwd, command, options = [] }) {
  if (!SAFE_NAME.test(name)) throw new Error("unsafe terminal session name")
  // Same UTF-8 locale requirement as the direct SSH path — see sshsession.js.
  const run = `exec env LANG=C.UTF-8 LC_ALL=C.UTF-8 TERM=xterm-256color ${shq(command)}`
  const create = [
    `tmux new-session -d -s ${shq(name)} -c ${shq(cwd)} ${shq(`sh -c ${JSON.stringify(run)}`)}`,
    ...options.map((o) => `tmux set-option -t ${shq(name)} ${o}`),
    `exec tmux attach-session -t ${shq(name)}`,
  ].join("; ")
  return (
    `tmux has-session -t ${shq(name)} 2>/dev/null ` +
    `&& exec tmux attach-session -t ${shq(name)} ` +
    `|| { ${create}; }`
  )
}

/**
 * Opens a PTY on the agent host and returns a duplex-ish handle.
 * `resize(cols, rows)` forwards a window change to the remote PTY.
 */
export async function openTerminal({ cfg, ssh, name, cwd, cols, rows, command }) {
  const cmd = buildTmuxCommand({
    name,
    cwd,
    command: await resolveCommand({ cfg, ssh, command: command ?? cfg.terminal.command }),
    options: cfg.terminal.tmuxOptions,
  })

  if (cfg.ssh.mode === "local") {
    // Node has no PTY. `script` would give us one but with a 0x0 window, so
    // tmux falls back to 80x24. A small Python bridge allocates a real PTY at
    // the requested size and accepts live resizes over a FIFO.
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
    child.on("close", cleanup)
    child.on("error", cleanup)
    return {
      input: child.stdin,
      output: child.stdout,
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
  return {
    input: ch,
    output: ch,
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
