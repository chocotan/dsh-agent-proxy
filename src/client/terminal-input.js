/**
 * IME-safe terminal input bookkeeping, independent of React and Harness modules.
 *
 * xterm 5.5 owns composition: its custom key handler runs BEFORE
 * CompositionHelper.keydown, and CompositionHelper commits compositionend on a
 * zero-delay timer. We must neither cancel those target handlers nor forward
 * composition event.data ourselves (Chromium's event.data is not authoritative).
 */

const FOCUS_REPORTS = new Set(['\x1b[I', '\x1b[O'])
const GESTURES = ['keydown', 'beforeinput', 'paste', 'drop', 'mousedown', 'touchstart']
const KEY_EVENTS = ['keydown', 'keypress', 'keyup']

/** True for browser composition keys that custom clipboard/selection must leave alone. */
export function isTerminalCompositionKey(event) {
  return event?.isComposing === true || event?.keyCode === 229 || event?.which === 229
    || event?.key === 'Process' || event?.key === 'Dead'
}

/**
 * Install bookkeeping after xterm.open(node), before the clipboard key handler.
 *
 * Integration:
 *   const guards = installTerminalInputGuards({ node, xterm })
 *   // clipboard handler's FIRST branch:
 *   if (guards.shouldSkipKeyEvent(event)) return true
 *   // onData, once only (this module deliberately does not subscribe/send):
 *   view.write(data, guards.isTypedInput(data))
 *   // any automatic focus effect:
 *   if (guards.shouldFocus()) xterm.focus()
 *   // cleanup:
 *   guards.dispose()
 *
 * `markTyped` can be passed to asynchronous paste actions. `isComposing` includes
 * a short pending-commit interval, so focus/selection code never races xterm's
 * deferred commit. Timers only manage bookkeeping; they never touch textarea
 * values, cancel composition, synthesize key events, or send data to the PTY.
 */
export function installTerminalInputGuards({
  node,
  xterm,
  now = () => globalThis.performance?.now?.() ?? Date.now(),
  window: suppliedWindow,
  document: suppliedDocument,
  typedWindowMs = 250,
} = {}) {
  if (!node?.addEventListener || !xterm) throw new TypeError('Terminal input guards require node and xterm')
  const doc = suppliedDocument ?? node.ownerDocument ?? globalThis.document
  const win = suppliedWindow ?? doc?.defaultView ?? globalThis.window
  const schedule = win?.setTimeout ? win.setTimeout.bind(win) : globalThis.setTimeout
  const unschedule = win?.clearTimeout ? win.clearTimeout.bind(win) : globalThis.clearTimeout
  const removers = []
  let disposed = false
  let composing = false
  let pendingCommit = false
  let typedUntil = Number.NEGATIVE_INFINITY
  let endTimer
  let resetTimer

  const listen = (target, type, listener, capture = false) => {
    if (!target?.addEventListener) return
    target.addEventListener(type, listener, capture)
    removers.push(() => target.removeEventListener(type, listener, capture))
  }
  const clearTimers = () => {
    if (endTimer !== undefined) unschedule(endTimer)
    if (resetTimer !== undefined) unschedule(resetTimer)
    endTimer = resetTimer = undefined
  }
  const markTyped = () => {
    if (!disposed) typedUntil = now() + typedWindowMs
  }
  const inside = target => target !== null && target !== undefined
    && (target === node || node.contains?.(target) === true)
  const fromInput = event => {
    const target = event?.target
    const textarea = xterm.textarea
    return inside(target) && (textarea === undefined || target === textarea || textarea.contains?.(target) === true)
  }
  const reset = () => {
    clearTimers()
    composing = false
    pendingCommit = false
    typedUntil = Number.NEGATIVE_INFINITY
  }
  const start = event => {
    if (!fromInput(event)) return
    clearTimers()
    composing = true
    pendingCommit = false
    markTyped()
  }
  const update = event => {
    if (!fromInput(event)) return
    // Some engines omit a start when the terminal receives focus mid-IME.
    composing = true
    markTyped()
  }
  const end = event => {
    if (!fromInput(event)) return
    clearTimers()
    composing = false
    pendingCommit = true
    markTyped()
    // This capture listener runs before xterm's target compositionend listener.
    // Its first timer therefore precedes xterm's timer: clear after a second
    // task, allowing xterm to commit exactly once with its own textarea diff.
    endTimer = schedule(() => {
      endTimer = undefined
      resetTimer = schedule(() => {
        resetTimer = undefined
        pendingCommit = false
      }, 0)
    }, 0)
  }
  const gesture = event => {
    if (!inside(event?.target)) return
    if (event.type === 'keydown' && isTerminalCompositionKey(event)) markTyped()
    else markTyped()
  }
  const keyboardBoundary = event => {
    if (!fromInput(event)) return
    // Bubble phase is essential: xterm's textarea capture/target handlers and
    // CompositionHelper have already run. Stop page shortcuts after terminal
    // processing, but never preventDefault or stopImmediatePropagation here.
    event.stopPropagation()
  }
  const focusOut = event => {
    if (!fromInput(event) || inside(event.relatedTarget)) return
    // Do not steal focus back from the IME candidate window or another control.
    // Keep a real compositionend commit valid through the current event task.
    if (pendingCommit) return
    reset()
  }
  const visibility = () => { if (doc?.visibilityState === 'hidden') reset() }

  listen(node, 'compositionstart', start, true)
  listen(node, 'compositionupdate', update, true)
  listen(node, 'compositionend', end, true)
  for (const type of GESTURES) listen(node, type, gesture, true)
  for (const type of KEY_EVENTS) listen(node, type, keyboardBoundary)
  listen(node, 'focusout', focusOut)
  listen(win, 'blur', reset)
  listen(doc, 'visibilitychange', visibility)

  return {
    isComposing: () => !disposed && (composing || pendingCommit),
    shouldSkipKeyEvent: event => !disposed && (composing || pendingCommit || isTerminalCompositionKey(event)),
    markTyped,
    isTypedInput: data => !disposed && !FOCUS_REPORTS.has(data)
      && (composing || pendingCommit || now() <= typedUntil),
    shouldFocus: () => {
      if (disposed || composing || pendingCommit || doc?.visibilityState === 'hidden') return false
      const active = doc?.activeElement
      // An already-focused textarea needs no focus() call; repeated calls during
      // browser/IME focus transitions are a known source of lost candidates.
      if (active === xterm.textarea) return false
      return active === undefined || active === null || active === doc?.body || active === node
    },
    dispose() {
      if (disposed) return
      disposed = true
      reset()
      for (const remove of removers.splice(0)) remove()
    },
  }
}

export default installTerminalInputGuards
