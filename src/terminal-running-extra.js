/** Explicit native turn events for CLIs without a per-launch status extension. */
import { constants } from 'node:fs'
import { open, stat, opendir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { validTerminalSessionId } from './terminal-lifecycle.js'
import { kimiWorkspaceKey } from './terminal-titles.js'

const require = createRequire(import.meta.url)
const MAX_READ = 128 * 1024
const MAX_JSON = 64 * 1024
const STALE_BUSY_MS = 15 * 60 * 1000
const UNKNOWN = 'unknown'
const metadata = new Map()

function sameCwd(a, b) { return typeof a === 'string' && typeof b === 'string' && resolve(a) === resolve(b) }
function env(bridge, key, fallback) { return bridge.type?.env?.[key] ?? process.env[key] ?? fallback }
function inside(path, root) { const absolute = resolve(path); return absolute.startsWith(resolve(root) + sep) }
async function bounded(path, offset, size) {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const info = await handle.stat()
    if (!info.isFile()) return undefined
    const begin = offset === 'tail' ? Math.max(0, info.size - size) : offset
    const buffer = Buffer.alloc(Math.max(0, Math.min(size, info.size - begin)))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, begin)
    const bytes = buffer.subarray(0, bytesRead)
    return { bytes, text: bytes.toString('utf8'), offset: begin, info }
  } catch { return undefined }
  finally { await handle?.close() }
}
async function jsonMetadata(path) {
  let info
  try { info = await stat(path); if (!info.isFile() || info.size > MAX_JSON) return undefined } catch { return undefined }
  const key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
  const cached = metadata.get(path)
  if (cached?.key === key) return cached.value
  const page = await bounded(path, 0, MAX_JSON)
  if (!page) return undefined
  let value
  try {
    const parsed = JSON.parse(page.text)
    value = { id: parsed.id, cwd: parsed.cwd, archived: parsed.archived }
  } catch { return undefined }
  // Retain identities/paths only, not arbitrary native metadata content.
  if (metadata.size > 128) metadata.clear()
  metadata.set(path, { key, value })
  return value
}
function bindings(bridge, agent) {
  const record = bridge.store?.get?.(bridge.sessionId)
  if (!record || record.ptyType !== bridge.type?.id || record.ptySuspended || !sameCwd(record.ptyCwd, bridge.cwd)) return undefined
  return validTerminalSessionId(record.ptySessionId, agent) ? record : undefined
}

/** Only turn boundaries are state signals; model text and tool output are not. */
export function nativeTurnActivity(agent, entry) {
  if (!entry || typeof entry !== 'object') return undefined
  if (agent === 'codex' && entry.type === 'event_msg') {
    if (entry.payload?.type === 'task_started') return 'busy'
    if (['task_complete', 'task_completed', 'turn_aborted'].includes(entry.payload?.type)) return 'idle'
  }
  if (agent === 'kimi' && entry.agentId === 'main') {
    if (entry.type === 'turn.prompt') return 'busy'
    if (entry.type === 'context.append_loop_event' && entry.event?.type === 'step.begin') return 'busy'
    if (entry.type === 'turn.ended' && ['completed', 'cancelled', 'failed', 'blocked'].includes(entry.reason)) return 'idle'
  }
  return undefined
}

/** Bounded initial tail and incremental appends; malformed complete lines clear certainty. */
export function createNativeTurnTailReader({ now = Date.now } = {}) {
  const caches = new WeakMap()
  return async (bridge, path, agent, { signal } = {}) => {
    if (signal?.aborted) return UNKNOWN
    let info
    try { info = await stat(path); if (!info.isFile()) return UNKNOWN } catch { return UNKNOWN }
    const previous = caches.get(bridge)
    const identity = `${path}\0${info.dev}:${info.ino}`
    const unchanged = previous?.identity === identity && previous.size === info.size && previous.mtimeMs === info.mtimeMs
    const activity = (value, evidenceAt, mtimeMs) => {
      if (value !== 'busy') return value
      const startedAt = bridge.pty?.startedAt
      if (Number.isFinite(startedAt) && (!Number.isFinite(evidenceAt) || evidenceAt < startedAt)) return UNKNOWN
      return now() - mtimeMs > STALE_BUSY_MS ? UNKNOWN : value
    }
    if (unchanged) return activity(previous.value, previous.evidenceAt, info.mtimeMs)
    const incremental = previous?.identity === identity && info.size >= previous.size && info.size - previous.size <= MAX_READ
    const page = await bounded(path, incremental ? previous.size : 'tail', MAX_READ)
    if (!page || signal?.aborted) return UNKNOWN
    let bytes = incremental ? Buffer.concat([previous.partial, page.bytes]) : page.bytes
    let value = incremental ? previous.value : UNKNOWN
    let evidenceAt = incremental ? previous.evidenceAt : undefined
    if (!incremental && page.offset > 0) {
      const newline = bytes.indexOf(10)
      bytes = newline === -1 ? Buffer.alloc(0) : bytes.subarray(newline + 1)
    }
    const finalNewline = bytes.lastIndexOf(10)
    const lines = finalNewline === -1 ? [] : bytes.subarray(0, finalNewline).toString('utf8').split('\n')
    const partial = finalNewline === -1 ? bytes : bytes.subarray(finalNewline + 1)
    for (const line of lines) {
      if (!line.trim()) continue
      let entry
      try { entry = JSON.parse(line) } catch { value = UNKNOWN; evidenceAt = undefined; continue }
      const next = nativeTurnActivity(agent, entry)
      if (next) {
        value = next
        evidenceAt = typeof entry.time === 'number' ? entry.time : Date.parse(entry.timestamp ?? '')
      }
    }
    caches.set(bridge, { identity, size: page.offset + page.bytes.length, mtimeMs: page.info.mtimeMs, partial: partial.length <= MAX_READ ? partial : Buffer.alloc(0), value, evidenceAt })
    return activity(value, evidenceAt, page.info.mtimeMs)
  }
}

function codexDbPath(home, id, cwd) {
  let db
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
    const row = db.prepare('SELECT id, cwd, rollout_path FROM threads WHERE id = ?').get(id)
    if (row?.id !== id || !sameCwd(row.cwd, cwd) || typeof row.rollout_path !== 'string') return undefined
    return inside(row.rollout_path, join(home, 'sessions')) || inside(row.rollout_path, join(home, 'archived_sessions')) ? row.rollout_path : undefined
  } catch { return undefined }
  finally { db?.close() }
}
async function codexDayPath(home, id) {
  if (id[14] !== '7') return undefined
  const date = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
  if (!Number.isFinite(date)) return undefined
  const matches = []
  // Rollout directories may use local time; inspect only the exact UUID's day
  // and adjacent days, never a global/latest-session search.
  for (const delta of [0, -1, 1]) {
    let dir
    try {
      const parts = new Date(date + delta * 86400000).toISOString().slice(0, 10).split('-')
      const folder = join(home, 'sessions', ...parts)
      dir = await opendir(folder)
      let count = 0
      for await (const entry of dir) {
        if (++count > 2048) break
        if (entry.isFile() && entry.name.endsWith(`-${id}.jsonl`)) matches.push(join(folder, entry.name))
      }
    } catch {}
    finally { if (dir) { try { await dir.close() } catch {} } }
  }
  return matches.length === 1 ? matches[0] : undefined
}
async function codexHeaderMatches(path, id, cwd, cache) {
  let info
  try { info = await stat(path) } catch { return false }
  const signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
  if (cache.headerSignature === signature) return cache.headerMatches
  const head = await bounded(path, 0, MAX_READ)
  if (!head) return false
  const first = head.text.split('\n', 1)[0]
  let matches = false
  try {
    const entry = JSON.parse(first)
    matches = entry.type === 'session_meta' && entry.payload?.id === id && sameCwd(entry.payload?.cwd, cwd)
  } catch {}
  cache.headerSignature = signature
  cache.headerMatches = matches
  return matches
}

/** Readers are per-registration so caches cannot survive a disposed plugin generation. */
export function createExtraTerminalRunningReaders({ now = Date.now } = {}) {
  const tail = createNativeTurnTailReader({ now })
  const codexPaths = new WeakMap()
  return {
    async codex(bridge, options = {}) {
      const record = bindings(bridge, 'codex')
      if (!record || options.signal?.aborted) return UNKNOWN
      const home = env(bridge, 'CODEX_HOME', join(homedir(), '.codex'))
      const key = `${home}\0${record.ptySessionId}\0${bridge.cwd}`
      let cached = codexPaths.get(bridge)
      if (cached?.key !== key) { cached = { key, nextSearch: 0 }; codexPaths.set(bridge, cached) }
      if (!cached.path && now() >= cached.nextSearch) {
        cached.path = codexDbPath(home, record.ptySessionId, bridge.cwd) ?? await codexDayPath(home, record.ptySessionId)
        cached.nextSearch = now() + 2000
      }
      if (!cached.path) return UNKNOWN
      if (!await codexHeaderMatches(cached.path, record.ptySessionId, bridge.cwd, cached)) {
        cached.path = undefined
        return UNKNOWN
      }
      return tail(bridge, cached.path, 'codex', options)
    },
    async kimi(bridge, options = {}) {
      const record = bindings(bridge, 'kimi')
      if (!record || options.signal?.aborted) return UNKNOWN
      const home = env(bridge, 'KIMI_CODE_HOME', join(homedir(), '.kimi-code'))
      const folder = join(home, 'sessions', kimiWorkspaceKey(bridge.cwd), record.ptySessionId)
      const state = await jsonMetadata(join(folder, 'state.json'))
      if (state?.id !== record.ptySessionId || !sameCwd(state.cwd, bridge.cwd) || state.archived === true) return UNKNOWN
      return tail(bridge, join(folder, 'agents', 'main', 'wire.jsonl'), 'kimi', options)
    },
  }
}

export function registerExtraTerminalRunningSources(register) {
  if (typeof register !== 'function') throw new TypeError('terminal running source registrar is required')
  const readers = createExtraTerminalRunningReaders()
  const disposers = Object.entries(readers).map(([agent, reader]) => register(agent, reader))
  return () => { for (const dispose of disposers.reverse()) dispose() }
}

export const EXTRA_TERMINAL_RUNNING_COVERAGE = Object.freeze({
  codex: 'Exact rollout session_meta plus event_msg task_started/task_complete/turn_aborted',
  kimi: 'Exact session metadata plus durable main-agent turn.prompt/step.begin/turn.ended',
  claude: 'unknown: no confirmed per-launch native turn marker configured',
  agy: 'unknown: summaries/log identity is not a confirmed busy/idle signal',
  opencode: 'unknown: session metadata has no authoritative running status field',
})
