/**
 * pi/pie extension: publish this CLI session's real agent activity.
 *
 * Loaded only through the plugin's explicit `--extension <this file>` launch
 * argument; it is never installed globally and never edits CLI configuration.
 * It observes session-level lifecycle events and writes one small marker file
 * for the DSH Host to read (see `terminal-running.js`). No model request, no
 * prompt, no UI: a turn costs exactly nothing extra.
 *
 * Pi's own contract matters here: `agent_end` is NOT a final idle signal — a
 * retry, recovery, compaction retry, or queued message starts another run — so
 * idle comes from `agent_settled` (and, for older runtimes, from `agent_end`
 * only after `ctx.isIdle()` confirms the run is really over).
 *
 * This file intentionally duplicates the marker environment names and schema
 * version from `terminal-running.js`: pi's extension loader must be able to
 * load it as one plain ESM file without reaching into the Host plugin graph.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const FILE_ENV = 'DSH_AGENT_PROXY_TERMINAL_STATUS_FILE'
const SESSION_ENV = 'DSH_AGENT_PROXY_TERMINAL_SESSION'
const TOKEN_ENV = 'DSH_AGENT_PROXY_TERMINAL_LAUNCH_TOKEN'
const VERSION = 1

/** Busy heartbeat: long real tasks stay fresh; the reader's stale window is 15min. */
const HEARTBEAT_MS = 15_000

/** Legacy settle recheck: first check after 25ms, doubling, capped at 250ms. */
const SETTLE_RECHECK_START_MS = 25
const SETTLE_RECHECK_MAX_MS = 250

/** Write the marker atomically: a reader never sees a half-written file. */
function writeMarker(file, payload) {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(temporary, `${JSON.stringify(payload)}\n`, { mode: 0o600 })
    renameSync(temporary, file)
  } catch {
    // A failed status write must never break the interactive CLI.
  }
}

/**
 * @param pi - pi's ExtensionAPI: only `pi.on` is used.
 * @returns nothing; the extension keeps no resources past `session_shutdown`.
 */
export default function (pi) {
  if (typeof pi?.on !== 'function') return
  const file = process.env[FILE_ENV]
  const dshSessionId = process.env[SESSION_ENV]
  // Loaded without the plugin's launch contract (a person's own `pi -e`):
  // stay completely inert rather than writing into an unknown location.
  if (typeof file !== 'string' || file === '' || typeof dshSessionId !== 'string' || dshSessionId === '') return
  const token = process.env[TOKEN_ENV]
  const pid = process.pid
  let closed = false
  let state = 'idle'
  let heartbeat
  let settleTimer
  let settleDelay = SETTLE_RECHECK_START_MS
  let settleChecks = 0

  const stopHeartbeat = () => {
    if (heartbeat !== undefined) clearInterval(heartbeat)
    heartbeat = undefined
  }

  const startHeartbeat = () => {
    if (heartbeat !== undefined) return
    heartbeat = setInterval(() => {
      if (closed || state !== 'busy') {
        stopHeartbeat()
        return
      }
      writeMarker(file, {
        v: VERSION, dshSessionId, token, state: 'busy', event: 'heartbeat', at: Date.now(), pid, heartbeat: true,
      })
    }, HEARTBEAT_MS)
    if (typeof heartbeat?.unref === 'function') heartbeat.unref()
  }

  const publish = (nextState, event, extra) => {
    state = nextState
    writeMarker(file, { v: VERSION, dshSessionId, token, state: nextState, event, at: Date.now(), pid, ...extra })
    if (nextState === 'busy') startHeartbeat()
    else stopHeartbeat()
  }

  const cancelSettle = () => {
    if (settleTimer !== undefined) clearTimeout(settleTimer)
    settleTimer = undefined
    settleDelay = SETTLE_RECHECK_START_MS
    settleChecks = 0
  }

  const busy = event => {
    if (closed) return
    cancelSettle()
    publish('busy', event)
  }

  const idle = (event, extra) => {
    cancelSettle()
    publish('idle', event, extra)
  }

  /**
   * Older runtimes end with `agent_end`; modern ones keep running and emit
   * `agent_settled` later. Ask `ctx.isIdle()` while it still exists, then give
   * up after a bounded wait — a wrong idle is worse than a brief busy.
   */
  const settleFromAgentEnd = (ctx, event) => {
    const canAsk = (() => {
      try {
        return typeof ctx?.isIdle === 'function'
      } catch {
        return false
      }
    })()
    if (!canAsk) {
      idle('agent_end')
      return
    }
    cancelSettle()
    settleChecks = 0
    settleDelay = SETTLE_RECHECK_START_MS
    const check = () => {
      settleTimer = undefined
      if (closed) return
      let isIdle
      try {
        isIdle = ctx.isIdle()
      } catch {
        // The session was replaced; its run is gone with it.
        idle('agent_end', { reason: 'context-replaced' })
        return
      }
      if (isIdle === true) {
        idle('agent_end')
        return
      }
      settleChecks += 1
      if (settleChecks > 8) {
        // Still not settled: keep busy; `agent_settled` or a stale-age read
        // clears it. Never flip to idle on a guess.
        return
      }
      settleTimer = setTimeout(check, settleDelay)
      settleDelay = Math.min(settleDelay * 2, SETTLE_RECHECK_MAX_MS)
      if (typeof settleTimer?.unref === 'function') settleTimer.unref()
    }
    settleTimer = setTimeout(check, settleDelay)
    if (typeof settleTimer?.unref === 'function') settleTimer.unref()
    void event
  }

  // A freshly loaded extension has no run in flight.
  publish('idle', 'loaded')

  pi.on('session_start', () => {
    if (closed) return
    idle('session_start')
  })
  // Pi counts a run as busy while it starts, including before_agent_start.
  pi.on('before_agent_start', () => {
    busy('before_agent_start')
  })
  pi.on('agent_start', () => {
    busy('agent_start')
  })
  pi.on('agent_end', (event, ctx) => {
    if (closed) return
    if (event?.willContinue === true) {
      busy('agent_end')
      return
    }
    settleFromAgentEnd(ctx, event)
  })
  pi.on('agent_settled', () => {
    if (closed) return
    idle('agent_settled')
  })
  pi.on('session_shutdown', () => {
    closed = true
    idle('session_shutdown', { ended: true })
  })
}
