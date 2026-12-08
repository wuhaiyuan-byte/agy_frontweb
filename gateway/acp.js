import { EventEmitter } from "node:events"

/**
 * The client half of the Agent Client Protocol, speaking JSON-RPC 2.0 over a
 * newline-delimited transport (the `agy acp --stdio` transport).
 *
 * @param {object} streams
 * @param {NodeJS.WritableStream} streams.input   where we write requests (agent stdin)
 * @param {NodeJS.ReadableStream} streams.output  where we read replies  (agent stdout)
 *
 * Events:
 *   - "notification" ({ method, params })
 *   - "request"      ({ id, method, params })   agent -> client, needs an answer
 *   - "close"        ()
 */
export class AcpPeer extends EventEmitter {
  #input
  #output
  #pending = new Map()
  #buf = ""
  #nextId = 0
  #closed = false

  constructor({ input, output }) {
    super()
    this.#input = input
    this.#output = output
    output.on("data", (d) => this.#onData(d))
    output.on("error", (err) => {
      this.emit("error", err)
      this.#fail(err)
    })
    output.on("close", () => this.#handleClose())
    output.on("end", () => this.#handleClose())
  }

  get closed() {
    return this.#closed
  }

  #handleClose() {
    if (this.#closed) return
    this.#closed = true
    this.#fail(new Error("agent process closed"))
    this.emit("close")
  }

  #onData(chunk) {
    this.#buf += chunk.toString("utf8")
    let idx
    while ((idx = this.#buf.indexOf("\n")) >= 0) {
      const line = this.#buf.slice(0, idx).trim()
      this.#buf = this.#buf.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.emit("parse-error", line)
        continue
      }
      this.#dispatch(msg)
    }
  }

  #dispatch(msg) {
    if (msg.id !== undefined && msg.method) {
      // agent -> client request
      this.emit("request", { id: msg.id, method: msg.method, params: msg.params ?? {} })
      return
    }
    if (msg.id !== undefined) {
      const waiter = this.#pending.get(msg.id)
      if (!waiter) return
      this.#pending.delete(msg.id)
      if (msg.error) {
        const err = new Error(msg.error.message || "acp error")
        err.code = msg.error.code
        err.data = msg.error.data
        waiter.reject(err)
      } else {
        waiter.resolve(msg.result)
      }
      return
    }
    if (msg.method) this.emit("notification", { method: msg.method, params: msg.params ?? {} })
  }

  #fail(err) {
    for (const [, waiter] of this.#pending) waiter.reject(err)
    this.#pending.clear()
  }

  request(method, params) {
    if (this.#closed) return Promise.reject(new Error("agent process is closed"))
    const id = ++this.#nextId
    const payload = { jsonrpc: "2.0", id, method, params }
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      this.#write(payload)
    })
  }

  notify(method, params) {
    this.#write({ jsonrpc: "2.0", method, params })
  }

  respond(id, result) {
    this.#write({ jsonrpc: "2.0", id, result })
  }

  respondError(id, code, message, data) {
    this.#write({ jsonrpc: "2.0", id, error: { code, message, data } })
  }

  #write(obj) {
    if (this.#input.destroyed || this.#input.writableEnded) return
    this.#input.write(JSON.stringify(obj) + "\n")
  }

  close() {
    try {
      this.#input.end()
    } catch {}
    this.#closed = true
  }
}
