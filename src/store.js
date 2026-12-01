/**
 * Durable sidecar records for external-agent sessions.
 *
 * DSH owns the session log; this store keeps only what the external agent
 * needs across DSH restarts: which ACP session belongs to a DSH session, and
 * the facts needed to reopen it. It is host-side state, invisible to the model,
 * and pruned by age.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const VERSION = 1
const MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000

/** Resolve the Harness home directory that owns sidecar state. */
export function harnessHome() {
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '') return process.env.DSH_HOME
  if (typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR !== '') {
    // <home>/profiles/<name>
    return dirname(dirname(process.env.DSH_PROFILE_DIR))
  }
  return join(homedir(), '.dsh')
}

/** Read-modify-write JSON store with atomic replacement. */
export class BindingStore {
  constructor(log, file) {
    this.log = log
    this.file = file ?? join(harnessHome(), 'agent-proxy', 'sessions.json')
    this.state = { version: VERSION, sessions: {} }
    this.loaded = false
  }

  load() {
    if (this.loaded) return this
    this.loaded = true
    try {
      const text = readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && parsed.version === VERSION && typeof parsed.sessions === 'object') {
        this.state = { version: VERSION, sessions: { ...parsed.sessions } }
      } else {
        this.log(`ignoring sidecar store with unsupported shape: ${this.file}`)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log(`sidecar store unreadable (${this.file}): ${String(error)}`)
    }
    this.prune()
    return this
  }

  /** Forget records older than the retention window. */
  prune(now = Date.now()) {
    let changed = false
    for (const [sessionId, record] of Object.entries(this.state.sessions)) {
      if (record === null || typeof record !== 'object' || typeof record.updatedAt !== 'number' || now - record.updatedAt > MAX_AGE_MS) {
        delete this.state.sessions[sessionId]
        changed = true
      }
    }
    if (changed) this.flush()
  }

  /** Re-read durable bindings so another Host cannot be erased by a stale cache. */
  refresh() {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
      if (parsed?.version === VERSION && parsed.sessions && typeof parsed.sessions === 'object') {
        this.state = { version: VERSION, sessions: { ...parsed.sessions } }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  /** Read one session's record. */
  get(sessionId) {
    this.load()
    this.refresh()
    const record = this.state.sessions[sessionId]
    return record === null || typeof record !== 'object' ? undefined : record
  }

  /** Merge and persist one session's record. */
  set(sessionId, record) {
    this.load()
    this.refresh()
    this.state.sessions[sessionId] = { ...this.state.sessions[sessionId], ...record, updatedAt: Date.now() }
    this.flush()
    return this.state.sessions[sessionId]
  }

  /** Drop one session's record. */
  delete(sessionId) {
    this.load()
    this.refresh()
    if (this.state.sessions[sessionId] === undefined) return
    delete this.state.sessions[sessionId]
    this.flush()
  }

  /** Write the current state atomically. */
  flush() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const temporary = `${this.file}.tmp-${process.pid}`
      writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, this.file)
    } catch (error) {
      this.log(`sidecar store write failed (${this.file}): ${String(error)}`)
    }
  }
}


/**
 * Durable per-type ACP capability snapshots.
 *
 * The model catalog is otherwise memory-only: after a process restart the menu
 * would fall back to bare type names until each adapter is spawned again. This
 * store keeps the last known models / reasoning levels / current model so the
 * menu and the composer label stay truthful across restarts.
 */
export class CatalogStore {
  constructor(log, file) {
    this.log = log
    this.file = file ?? join(harnessHome(), 'agent-proxy', 'catalog.json')
    this.state = { version: 1, types: {} }
    this.loaded = false
  }

  load() {
    if (this.loaded) return this
    this.loaded = true
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.types === 'object') {
        this.state = { version: 1, types: { ...parsed.types } }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log(`catalog store unreadable: ${String(error)}`)
    }
    return this
  }

  /** The persisted snapshot for one type. */
  get(typeId) {
    return this.load().state.types[typeId]
  }

  /** Every persisted snapshot keyed by type id. */
  all() {
    return this.load().state.types
  }

  /** Persist one type's snapshot. */
  set(typeId, snapshot) {
    this.load()
    this.state.types[typeId] = { ...snapshot, updatedAt: Date.now() }
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const temporary = `${this.file}.tmp-${process.pid}`
      writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, this.file)
    } catch (error) {
      this.log(`catalog store write failed: ${String(error)}`)
    }
  }
}
