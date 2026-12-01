/** Keep viewport scrolling; suppress xterm's fallback wheel-to-arrow conversion. */
export function terminalWheelUsesArrowFallback(terminal) {
  const localHistory = terminal.buffer.active.type === 'normal' && terminal.options.scrollback > 0
  return !localHistory && terminal.modes.mouseTrackingMode === 'none'
}
export function installTerminalWheel(terminal) {
  terminal.attachCustomWheelEventHandler(event => {
    // Leave browser zoom gestures to the browser.
    if (event.ctrlKey || event.metaKey) return false
    // Real application mouse reporting remains available for TUI scroll panes.
    if (!terminalWheelUsesArrowFallback(terminal)) return true
    event.preventDefault()
    event.stopPropagation()
    return false
  })
  return () => terminal.attachCustomWheelEventHandler(() => true)
}
