import fs from "node:fs"
import path from "node:path"

/** Tiny JSON-file store with atomic writes. */
export class JsonStore {
  #file
  #data

  constructor(file, fallback = {}) {
    this.#file = file
    try {
      this.#data = JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {
      this.#data = fallback
    }
  }

  get data() {
    return this.#data
  }

  save() {
    fs.mkdirSync(path.dirname(this.#file), { recursive: true })
    const tmp = `${this.#file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.#data, null, 2))
    fs.renameSync(tmp, this.#file)
  }
}
