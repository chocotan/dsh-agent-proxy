import { useTerminalI18n } from './locales.js'
/** Add the native ongoing marker to idle-chat rows backed by a busy PTY. */
export function registerTerminalActivity(ctx, React, StateDot) {
  const listeners = new Set()
  let busy = new Set()
  let active = true
  let timer
  let pending
  const publish = next => {
    if (next.size === busy.size && [...next].every(id => busy.has(id))) return
    busy = next
    for (const listener of listeners) listener()
  }
  const poll = async () => {
    clearTimeout(timer)
    if (!active || pending || document.visibilityState === 'hidden' || listeners.size === 0) return
    pending = new AbortController()
    try {
      const response = await fetch('/api/agent-proxy/terminal?activity=1', { credentials: 'same-origin', signal: pending.signal })
      if (!response.ok) throw new Error('terminal activity unavailable')
      const data = await response.json()
      if (active) publish(new Set((data.terminals ?? []).filter(row => row.running).map(row => row.sessionId)))
    } catch { if (active) publish(new Set()) }
    finally {
      pending = undefined
      if (active && listeners.size > 0 && document.visibilityState !== 'hidden') timer = setTimeout(poll, 800)
    }
  }
  const subscribe = listener => {
    listeners.add(listener)
    if (listeners.size === 1) void poll()
    return () => { listeners.delete(listener); if (listeners.size === 0) clearTimeout(timer) }
  }
  function TerminalActivity({ sessionId }) {
    const t = useTerminalI18n(React, ctx)
    const running = React.useSyncExternalStore(subscribe, () => busy.has(sessionId), () => false)
    if (!running) return null
    return React.createElement('span', { role: 'status', 'aria-label': t('terminal.running'), 'data-terminal-loading': sessionId, style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
      React.createElement(StateDot, { state: 'ongoing' }))
  }
  ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
    name: 'sidebar.session.row.leading', id: 'agent-proxy-terminal-loading', order: 0,
  }, TerminalActivity))
  ctx.effect(() => {
    const visible = () => { if (document.visibilityState === 'visible') void poll(); else clearTimeout(timer) }
    document.addEventListener('visibilitychange', visible)
    return () => {
      active = false
      clearTimeout(timer)
      pending?.abort()
      document.removeEventListener('visibilitychange', visible)
      listeners.clear()
    }
  }, 'agent-proxy.terminal-activity')
}
