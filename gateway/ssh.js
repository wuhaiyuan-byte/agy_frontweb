import fs from "node:fs"
import crypto from "node:crypto"
import { EventEmitter } from "node:events"
import { Client } from "ssh2"

/** POSIX single-quote escaping for remote shell commands. */
export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

export class SshManager extends EventEmitter {
  #cfg
  #client = null
  #connecting = null
  #closed = false

  constructor(cfg) {
    super()
    this.#cfg = cfg
  }

  get connected() {
    return !!this.#client?.sock?.remoteEPort
  }

  /** Opens (or reuses) the shared SSH connection. */
  connect() {
    if (this.#client) return Promise.resolve(this.#client)
    if (this.#connecting) return this.#connecting
    this.#connecting = new Promise((resolve, reject) => {
      const client = new Client()
      const onReady = () => {
        client.removeListener("error", onError)
        this.#client = client
        this.#connecting = null
        this.emit("connected")
        resolve(client)
      }
      const onError = (err) => {
        client.removeListener("ready", onReady)
        this.#connecting = null
        reject(err)
      }
      client.once("ready", onReady)
      client.once("error", onError)

      client.on("error", (err) => {
        // Socket-level errors: drop the connection so the next call re-dials.
        if (this.#client === client) {
          this.#client = null
          this.emit("disconnected", err)
        }
      })
      client.on("close", () => {
        if (this.#client === client) {
          this.#client = null
          this.emit("disconnected")
        }
      })

      const opts = {
        host: this.#cfg.host,
        port: this.#cfg.port || 22,
        username: this.#cfg.username,
        readyTimeout: this.#cfg.readyTimeoutMs || 20000,
        keepaliveInterval: this.#cfg.keepAliveIntervalMs || 20000,
        keepaliveCountMax: 3,
      }
      // Pin the host key when configured. Without this, ssh2 accepts any host
      // key, which is fine for a throwaway test but not for production.
      if (this.#cfg.hostFingerprint) {
        // Accept both "SHA256:abc..." and the bare base64, with or without the
        // trailing "=" padding that `ssh-keygen -l` strips.
        const norm = (s) => String(s).replace(/^SHA256:/i, "").replace(/=+$/, "").trim()
        const want = norm(this.#cfg.hostFingerprint)
        opts.hostVerifier = (key) => {
          const got = norm(crypto.createHash("sha256").update(key).digest("base64"))
          if (got !== want) {
            console.error(`[agyssh] host key mismatch: expected ${want}, got ${got}`)
            return false
          }
          return true
        }
      }
      if (this.#cfg.privateKeyPath) {
        opts.privateKey = fs.readFileSync(this.#cfg.privateKeyPath)
        if (this.#cfg.passphrase) opts.passphrase = this.#cfg.passphrase
      }
      if (this.#cfg.password) opts.password = this.#cfg.password
      client.connect(opts)
    })
    return this.#connecting
  }

  /**
   * Runs a command and resolves with a duplex channel (stdin writable, stdout readable).
   * The caller owns the channel. `options` is passed straight to ssh2, so
   * `{ pty: { term, cols, rows } }` allocates a real terminal — without it
   * anything that needs a TTY (tmux attach, a TUI) fails outright.
   */
  async exec(command, options = {}) {
    const client = await this.connect()
    return new Promise((resolve, reject) => {
      client.exec(command, options, (err, stream) => {
        if (err) return reject(err)
        // A failing command surfaces as a non-zero exit code, not a transport error.
        stream.on("error", () => {})
        resolve(stream)
      })
    })
  }

  /** Runs a command to completion and returns { code, stdout, stderr }. */
  async run(command, { stdin } = {}) {
    const ch = await this.exec(command)
    let stdout = ""
    let stderr = ""
    ch.on("data", (d) => (stdout += d.toString()))
    if (ch.stderr) ch.stderr.on("data", (d) => (stderr += d.toString()))
    const code = await new Promise((resolve) => {
      ch.on("close", (c) => resolve(c ?? 0))
    })
    if (stdin != null) ch.end(stdin)
    return { code, stdout, stderr }
  }

  /** Reads a remote file as text. */
  async readFile(filePath) {
    const { code, stdout, stderr } = await this.run(`cat -- ${shq(filePath)}`)
    if (code !== 0) throw new Error(stderr.trim() || `cat exited with ${code}`)
    return stdout
  }

  /** Writes a remote file as text (atomic-ish: write to a temp file, then move). */
  async writeFile(filePath, content) {
    const tmp = `${filePath}.agyssh-${process.pid}-${Date.now()}.tmp`
    const b64 = Buffer.from(content, "utf8").toString("base64")
    const cmd =
      `printf %s ${shq(b64)} | base64 -d > ${shq(tmp)} && mv -f ${shq(tmp)} ${shq(filePath)}`
    const { code, stderr } = await this.run(cmd)
    if (code !== 0) throw new Error(stderr.trim() || `write exited with ${code}`)
  }

  async stat(filePath) {
    const { code, stdout } = await this.run(`stat -c '%s %Y' -- ${shq(filePath)} 2>/dev/null || true`)
    if (code !== 0 || !stdout.trim()) return null
    const [size, mtime] = stdout.trim().split(/\s+/).map(Number)
    return { size, mtime: mtime ? mtime * 1000 : 0 }
  }

  close() {
    this.#closed = true
    this.#client?.end()
    this.#client = null
  }
}
