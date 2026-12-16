// @ts-check
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** No display names, account ids, credentials or raw host ids are persisted here.
 * @typedef {{automatic:boolean,lastConnected?:number,revoked?:boolean}} Preference */
export class DevicePreferences {
  /** @type {Map<string,Preference>} */ #entries = new Map()
  #writing = Promise.resolve()
  /** @param {string} directory */
  constructor(directory) {
    this.directory = directory
    this.file = join(directory, 'devices.json')
    this.ready = this.#load()
  }

  async #load() {
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8'))
      for (const [key, entry] of Object.entries(value)) {
        if (!/^[0-9a-f]{64}$/.test(key) || typeof entry?.automatic !== 'boolean') continue
        this.#entries.set(key, { automatic: entry.automatic && !entry.revoked, revoked: entry.revoked === true,
          ...(Number.isSafeInteger(entry.lastConnected) ? { lastConnected: entry.lastConnected } : {}) })
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.failed = true
    }
  }
  failed = false
  get enabled() { return [...this.#entries.values()].some(entry => entry.automatic) }
  /** @param {string} key */
  get(key) { return this.#entries.get(key) }
  /** @param {string} key @param {Partial<Preference>|null} changes */
  update(key, changes) {
    const write = this.#writing.then(async () => {
      await this.ready
      const updated = new Map(this.#entries)
      if (changes === null) updated.delete(key)
      else updated.set(key, { automatic: false, ...updated.get(key), ...changes })
      const tmp = `${this.file}.${randomUUID()}.tmp`
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        await writeFile(tmp, JSON.stringify(Object.fromEntries(updated)), { flag: 'wx', mode: 0o600, flush: true })
        await rename(tmp, this.file)
        this.#entries = updated
        this.failed = false
      } catch {
        this.failed = true
        throw Object.assign(new Error('preferences-unavailable'), { code: 'preferences-unavailable' })
      } finally { await rm(tmp, { force: true }).catch(() => {}) }
    })
    this.#writing = write.catch(() => {})
    return write
  }
  drain() { return this.#writing }
}
