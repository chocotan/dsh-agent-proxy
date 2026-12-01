/**
 * Tiny debug logger. Writes nothing unless the row config sets `debug: true`.
 * The log path can be overridden with DSH_AGENT_PROXY_LOG.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const LOG_PATH = process.env.DSH_AGENT_PROXY_LOG ?? '/tmp/dsh-agent-proxy.log'

export function createDebug(enabled) {
  if (!enabled) {
    const noop = () => {}
    noop.child = () => noop
    return noop
  }
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true })
  } catch {}
  const write = (scope, args) => {
    const line = `${new Date().toISOString()} [agent-proxy${scope === '' ? '' : `:${scope}`}] ${args
      .map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
      .join(' ')}\n`
    try {
      appendFileSync(LOG_PATH, line)
    } catch {}
  }
  const debug = (...args) => write('', args)
  debug.child = scope => (...args) => write(scope, args)
  return debug
}
