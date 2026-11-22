/**
 * Preset library storage for the Prompt Injector host half.
 *
 * The library is the plugin's own Config (`config.presets`), so it participates
 * in the profile patch document the Harness Settings UI already knows how to
 * edit. When the `settings` service is mounted the store writes through it, so
 * the edit lands in the profile patch file. When it is not, the store degrades
 * to an in-memory library with an optional JSON file as its durable copy — the
 * same rules, no dependency on a settings provider.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { normalizeLibrary, normalizeMode, normalizePreset } from './core.js'

/**
 * @typedef {import('./core.js').Preset} Preset
 */

/** Version stamped into the JSON fallback document. */
export const STORE_VERSION = 1

/**
 * Normalize a session id used as a map key.
 * @param {unknown} value
 * @returns {string}
 */
function toKey(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Read a JSON document, returning `undefined` for a missing or unreadable file.
 * @param {string} path
 * @returns {Promise<unknown>}
 */
async function readJson(path) {
  try {
    const body = await readFile(path, 'utf8')
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

/**
 * Atomically publish a JSON document: temp file in the same directory, then a
 * rename so a crash can never leave a half-written library behind.
 * @param {string} path
 * @param {unknown} value
 * @returns {Promise<void>}
 */
async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporary, path)
}

/**
 * The library store. One instance owns one plugin instance's library.
 */
export class PresetStore {
  /**
   * @param {object} options
   * @param {readonly Preset[]} [options.initial] - library already resolved from Config
   * @param {((presets: Preset[]) => Promise<void>) | undefined} [options.persist]
   *   write-through sink, normally the settings namespace
   * @param {string | undefined} [options.filePath] - JSON fallback location
   * @param {(message: string, error?: unknown) => void} [options.report]
   */
  constructor({ initial, persist, filePath, report } = {}) {
    /** @type {Preset[]} */
    this.presets = normalizeLibrary(initial ?? [])
    /** @type {((presets: Preset[]) => Promise<void>) | undefined} */
    this.persist = persist
    /** @type {string | undefined} */
    this.filePath = filePath
    /** @type {(message: string, error?: unknown) => void} */
    this.report = report ?? (() => {})
    /** @type {Promise<void>} */
    this.queue = Promise.resolve()
    /**
     * Session-scoped picker selection: session id -> { presetId, mode }.
     *
     * This lives in process memory on purpose. The browser half owns the
     * selection (it is a UI gesture), and the composer has no supported way for
     * a third-party plugin to write into its draft, so the selection travels to
     * the host instead of into the message text. A restart clears it, which
     * matches "a selection is a session-local intent".
     *
     * `mode` is what keeps the injection honest: `once` (the default) covers the
     * next message only and is consumed by the pre-step listener, while `sticky`
     * repeats until the user cancels. Injecting into every send is therefore an
     * explicit choice rather than the price of picking a preset at all.
     * @type {Map<string, { presetId: string, mode: import('./core.js').InjectionMode }>}
     */
    this.activeBySession = new Map()
  }

  /**
   * Remember (or clear) one session's selected preset and its mode.
   * @param {unknown} sessionId
   * @param {unknown} presetId
   * @param {unknown} [mode]
   * @returns {{ sessionId: string, presetId: string, mode: import('./core.js').InjectionMode }}
   */
  setActive(sessionId, presetId, mode) {
    const key = toKey(sessionId)
    const id = typeof presetId === 'string' ? presetId.trim() : ''
    const activeMode = normalizeMode(mode)
    if (key.length === 0) return { sessionId: '', presetId: '', mode: activeMode }
    if (id.length === 0) this.activeBySession.delete(key)
    else this.activeBySession.set(key, { presetId: id, mode: activeMode })
    return { sessionId: key, presetId: id, mode: activeMode }
  }

  /**
   * Drop one session's selection. The pre-step listener calls this after a
   * one-shot injection so the next send is clean.
   * @param {unknown} sessionId
   * @returns {boolean} whether anything was cleared
   */
  clearActive(sessionId) {
    const key = toKey(sessionId)
    if (key.length === 0) return false
    return this.activeBySession.delete(key)
  }

  /**
   * Read one session's selection, dropping an entry whose preset vanished.
   * @param {unknown} sessionId
   * @returns {{ presetId: string, mode: import('./core.js').InjectionMode }}
   */
  getSelection(sessionId) {
    const key = toKey(sessionId)
    const empty = { presetId: '', mode: /** @type {const} */ ('once') }
    if (key.length === 0) return { ...empty }
    const entry = this.activeBySession.get(key)
    if (entry === undefined) return { ...empty }
    if (!this.presets.some((preset) => preset.id === entry.presetId)) {
      this.activeBySession.delete(key)
      return { ...empty }
    }
    return { presetId: entry.presetId, mode: normalizeMode(entry.mode) }
  }

  /**
   * Read the selection that governs one session, preferring its own pick over
   * the shared `global` fallback the browser uses before a session id exists.
   *
   * `key` is the map entry the pick actually lives under, so a one-shot release
   * clears the right record instead of guessing.
   * @param {unknown} sessionId
   * @returns {{ presetId: string, mode: import('./core.js').InjectionMode, key: string }}
   */
  getSelectionFor(sessionId) {
    const key = toKey(sessionId)
    const own = this.getSelection(key)
    if (own.presetId.length > 0) return { ...own, key }
    const shared = this.getSelection('global')
    return { ...shared, key: shared.presetId.length > 0 ? 'global' : key }
  }

  /**
   * Every live selection, for the picker to restore its chip on reload.
   * @returns {Record<string, { presetId: string, mode: import('./core.js').InjectionMode }>}
   */
  activeSelections() {
    /** @type {Record<string, { presetId: string, mode: import('./core.js').InjectionMode }>} */
    const live = {}
    for (const key of [...this.activeBySession.keys()]) {
      // `getSelection` prunes an entry whose preset was deleted mid-session.
      const selection = this.getSelection(key)
      if (selection.presetId.length > 0) live[key] = selection
    }
    return live
  }

  /**
   * Replace the in-memory library and (best effort) its durable copy.
   * @param {unknown} raw
   * @param {{ persist?: boolean }} [options]
   * @returns {Promise<Preset[]>}
   */
  async replace(raw, { persist = true } = {}) {
    const next = normalizeLibrary(raw)
    this.presets = next
    if (persist) await this.save()
    return next
  }

  /**
   * Insert or update one preset, keyed by id.
   * @param {unknown} raw
   * @returns {Promise<Preset>}
   */
  async upsert(raw) {
    const preset = normalizePreset(raw, this.presets.length)
    const index = this.presets.findIndex((entry) => entry.id === preset.id)
    if (index < 0) this.presets = [...this.presets, preset]
    else this.presets = this.presets.map((entry, at) => (at === index ? preset : entry))
    await this.save()
    return preset
  }

  /**
   * Remove one preset.
   * @param {unknown} id
   * @returns {Promise<boolean>} whether anything was removed
   */
  async remove(id) {
    const wanted = typeof id === 'string' ? id : ''
    const next = this.presets.filter((preset) => preset.id !== wanted)
    if (next.length === this.presets.length) return false
    this.presets = next
    await this.save()
    return true
  }

  /**
   * Serialize writes so two concurrent edits cannot interleave their durable
   * copies.
   *
   * The profile configuration is the primary copy; the JSON file is mirrored on
   * every successful write. Mirroring keeps the fallback in step with the
   * profile, so clearing the library cannot resurrect an older list from disk
   * the next time the plugin starts.
   * @returns {Promise<void>}
   */
  async save() {
    const snapshot = this.presets
    this.queue = this.queue.then(async () => {
      const persist = this.persist
      if (persist !== undefined) {
        try {
          await persist(snapshot)
        } catch (error) {
          this.report('settings write failed; falling back to the JSON copy', error)
        }
      }
      if (this.filePath !== undefined) {
        try {
          await writeJsonAtomic(this.filePath, { version: STORE_VERSION, presets: snapshot })
        } catch (error) {
          this.report(`could not write ${this.filePath}`, error)
        }
      }
    })
    return this.queue
  }

  /**
   * Re-read the JSON fallback when Config carried no library.
   * @returns {Promise<Preset[]>}
   */
  async loadFromFile() {
    if (this.filePath === undefined || this.presets.length > 0) return this.presets
    const document = await readJson(this.filePath)
    if (document === undefined) return this.presets
    const raw = document !== null && typeof document === 'object' && Array.isArray(document.presets)
      ? document.presets
      : document
    this.presets = normalizeLibrary(raw)
    return this.presets
  }
}

/**
 * Default JSON fallback location for one plugin instance.
 * @param {string} home - DSH home directory
 * @param {string} id - plugin entry id
 * @returns {string}
 */
export function defaultLibraryPath(home, id) {
  return join(home, 'prompt-injector', `${id}.json`)
}
