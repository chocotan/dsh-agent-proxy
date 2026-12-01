/**
 * Real task activity for interactive native CLIs running in a PTY.
 *
 * The shell foreground process is alive for the whole terminal session, so the
 * terminal controller's `inspectActivity` can only ever report "running" and is
 * not a task signal. This module reads an explicit, session-scoped marker that
 * the CLI itself writes through a small `--extension` (see
 * `terminal-status-extension.mjs`) on its own lifecycle events. No heuristic
 * (process alive, screen repaint, input waiting) ever turns into "busy".
 *
 * The marker is intentionally a file: pi/pie extensions run inside the CLI
 * process, and a file survives CLI restarts, is trivial to make atomic, and
 * needs no socket or port. It is scoped to one exact DSH Session id through an
 * environment variable, so two terminals can never read each other's state.
 *
 * Other native agents (`codex`, `claude`, `agy`, `kimi`, `opencode`, ...) are
 * only reported when a caller registers a trustworthy per-session native
 * source; without one the answer is `unknown`, which means "no spinner".
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Marker schema version; an unknown version is not interpreted. */
const VERSION = 1

/** Extension environment names; the extension duplicates these literals. */
export const TERMINAL_RUNNING_ENV = Object.freeze({
  file: 'DSH_AGENT_PROXY_TERMINAL_STATUS_FILE',
  session: 'DSH_AGENT_PROXY_TERMINAL_SESSION',
  token: 'DSH_AGENT_PROXY_TERMINAL_LAUNCH_TOKEN',
  dir: 'DSH_AGENT_PROXY_RUNNING_DIR',
})

/** Native agents whose own lifecycle extension reports activity. */
const EXTENSION_AGENTS = new Set(['pi', 'pie'])

/** Every native agent key this module can route, for native-source registration. */
const NATIVE_AGENTS = new Set(['pi', 'pie', 'codex', 'claude', 'agy', 'kimi', 'opencode'])

/** A marker larger than this is corrupted input, never a status update. */
const MAX_MARKER_BYTES = 16 * 1024

/** A busy marker older than this is stale; a spinner must not outlive a turn. */
const MAX_BUSY_AGE_MS = 15 * 60 * 1000

/** The extension file loaded with `--extension` for pi/pie terminals. */
const EXTENSION_PATH = fileURLToPath(new URL('./terminal-status-extension.mjs', import.meta.url))

/** Trusted per-agent native readers registered by the composition. */
const nativeSources = new Map()

/** Reduce a native session id to a safe file name without losing identity. */
export function terminalRunningFileName(sessionId) {
  const text = String(sessionId ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 200)
  return `${text === '' ? 'session' : text}.json`
}

/** Derive the per-agent key from a terminal type (id suffix or command name). */
export function terminalAgentKey(type) {
  const id = typeof type?.id === 'string' ? type.id : ''
  const fromId = id.replace(/-tui$/, '').split(':').at(-1)
  if (NATIVE_AGENTS.has(fromId)) return fromId
  const command = basename(typeof type?.command === 'string' ? type.command : '').replace(/\.exe$/i, '')
  return NATIVE_AGENTS.has(command) ? command : undefined
}

/** The agent whose explicit lifecycle extension can report activity. */
export function terminalRunningAgent(type) {
  const key = terminalAgentKey(type)
  return key !== undefined && EXTENSION_AGENTS.has(key) ? key : undefined
}

/** Directory that owns this bridge's marker files (077/0600 siblings are created by the writer). */
export function terminalRunningDir(bridge) {
  const override = process.env[TERMINAL_RUNNING_ENV.dir]
  if (typeof override === 'string' && override !== '') return resolve(override)
  const storeFile = bridge?.store?.file
  if (typeof storeFile === 'string' && storeFile !== '') return join(dirname(storeFile), 'terminal-running')
  return join(tmpdir(), 'dsh-agent-proxy-running')
}

/** The exact marker file for this bridge; deterministic and shared with the launch spec. */
export function terminalRunningFile(bridge) {
  const explicit = bridge?.pty?.runningFile
  if (typeof explicit === 'string' && explicit !== '') return resolve(explicit)
  try {
    const stored = bridge?.store?.get?.(bridge.sessionId)?.ptyRunningFile
    if (typeof stored === 'string' && stored !== '') return resolve(stored)
  } catch {
    // An unreadable store only loses the optional override.
  }
  return join(terminalRunningDir(bridge), terminalRunningFileName(bridge?.sessionId))
}

/**
 * Launch additions for one PTY terminal.
 *
 * Only pi/pie contribute: an explicit `--extension` (never a global install or
 * CLI config edit) plus the session-scoped marker file. Every other agent gets
 * no additions, so their activity stays `unknown` until a native source exists.
 * @param bridge - owning session bridge.
 * @param type - terminal agent type being launched.
 * @param cwd - launch working directory (unused; kept for the launch spec shape).
 * @returns `{agent, file, args, env}` where args/env are absent when unchanged.
 */
export function terminalRunningSpec(bridge, type, cwd) {
  void cwd
  const file = terminalRunningFile(bridge)
  const agent = terminalRunningAgent(type)
  if (agent === undefined) return { agent: undefined, file }
  // One token per launch: a marker left by an earlier process of the same DSH
  // Session can never be mistaken for this terminal's state. The caller stores
  // it on `bridge.pty.runningToken` (the reader validates against that).
  const token = randomUUID()
  return {
    agent,
    file,
    token,
    args: ['--extension', EXTENSION_PATH],
    env: {
      [TERMINAL_RUNNING_ENV.file]: file,
      [TERMINAL_RUNNING_ENV.session]: String(bridge.sessionId),
      [TERMINAL_RUNNING_ENV.token]: token,
    },
  }
}

/** Read and validate this bridge's marker without trusting its contents. */
function readMarker(file, sessionId) {
  let text
  try {
    const info = statSync(file)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_MARKER_BYTES) return undefined
    text = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  if (parsed.v !== VERSION) return undefined
  // The exact DSH Session id prevents one terminal's marker from steering another.
  if (parsed.dshSessionId !== String(sessionId)) return undefined
  if (parsed.state !== 'busy' && parsed.state !== 'idle') return undefined
  if (!Number.isFinite(parsed.at)) return undefined
  return parsed
}

/** A marker from another launch of the same Session must not steer this terminal. */
function launchMatches(marker, bridge) {
  const expected = bridge?.pty?.runningToken
  if (typeof expected !== 'string' || expected === '') return true
  return marker.token === expected
}

/** Map one marker to the public activity union; stale busy is unknown, never busy. */
function markerActivity(marker) {
  if (marker.state === 'idle') return 'idle'
  return Date.now() - marker.at <= MAX_BUSY_AGE_MS ? 'busy' : 'unknown'
}

/**
 * Register a trustworthy native activity source for one agent.
 *
 * A reader runs per bridge and must return `'busy'`, `'idle'`, or `'unknown'`;
 * any throw, abort, or other value becomes `unknown`. The returned disposer
 * restores the previous reader, so plugin unload is symmetric.
 * @param agent - native agent key (`codex`, `claude`, `agy`, `kimi`, `opencode`, ...).
 * @param reader - `(bridge, { signal }) => 'busy'|'idle'|'unknown' | Promise<...>`.
 * @returns disposer restoring the previous registration.
 */
export function registerTerminalRunningSource(agent, reader) {
  if (typeof agent !== 'string' || agent === '') throw new TypeError('terminal agent key is required')
  if (typeof reader !== 'function') throw new TypeError('terminal running source must be a function')
  const key = agent.replace(/-tui$/, '')
  const previous = nativeSources.get(key)
  nativeSources.set(key, reader)
  return () => {
    if (nativeSources.get(key) !== reader) return
    if (previous === undefined) nativeSources.delete(key)
    else nativeSources.set(key, previous)
  }
}

/**
 * Resolve one terminal's real activity.
 *
 * `busy` is only returned from an explicit native signal; `unknown` means "do
 * not show a spinner". The optional signal aborts a native source read.
 * @param bridge - owning session bridge.
 * @param options - abort signal for native sources.
 * @returns `'busy'`, `'idle'`, or `'unknown'`.
 */
export async function readTerminalRunning(bridge, { signal } = {}) {
  if (signal?.aborted === true) return 'unknown'
  const key = terminalAgentKey(bridge?.type)
  if (key === undefined) return 'unknown'
  if (EXTENSION_AGENTS.has(key)) {
    const marker = readMarker(terminalRunningFile(bridge), bridge.sessionId)
    if (marker === undefined || !launchMatches(marker, bridge)) return 'unknown'
    return markerActivity(marker)
  }
  const reader = nativeSources.get(key)
  if (reader === undefined) return 'unknown'
  try {
    const value = await reader(bridge, { signal })
    if (signal?.aborted === true) return 'unknown'
    return value === 'busy' || value === 'idle' ? value : 'unknown'
  } catch {
    return 'unknown'
  }
}
