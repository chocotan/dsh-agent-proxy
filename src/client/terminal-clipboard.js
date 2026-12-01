import { LOCALE_NS } from './locales.js'

export function terminalClipboardShortcut(event, mac = false) {
  if (event.altKey) return undefined
  const chord = (event.ctrlKey && event.shiftKey && !event.metaKey) || (mac && event.metaKey && !event.ctrlKey)
  if (!chord) return undefined
  const key = event.key?.toLowerCase()
  return key === 'c' ? 'copy' : key === 'v' ? 'paste' : undefined
}

/** Clipboard gestures only; Ctrl+C remains the CLI's interrupt. */
export function installTerminalClipboard({ ctx, node, xterm, guards, writable, markTyped, label }) {
  let active = true
  const t = ctx.locale.bind(LOCALE_NS)
  const mac = /Mac|iPhone|iPad/.test(navigator.platform ?? '')
  const notify = key => ctx.get('contextMenus')?.notify(t(key), false)
  // xterm owns its selection. On Linux its hidden textarea also retains the
  // primary-selection copy; document.getSelection() is not the screen selection.
  const selectedText = () => xterm.getSelection()
  const hasSelection = () => !!selectedText()
  const selectionChanged = xterm.onSelectionChange(() => { node.dataset.terminalSelection = hasSelection() ? 'true' : 'false' })
  node.dataset.terminalSelection = 'false'
  const copyEvent = event => {
    const selected = selectedText()
    if (!selected) return
    event.clipboardData?.setData('text/plain', selected)
    event.preventDefault()
  }
  node.addEventListener('copy', copyEvent)
  const clearSelection = () => {
    xterm.clearSelection()
    const selection = document.getSelection()
    if (selection?.anchorNode && node.contains(selection.anchorNode)) selection.removeAllRanges()
    node.dataset.terminalSelection = 'false'
  }
  const mouse = event => {
    if (guards?.isComposing()) return
    if (event.button === 0 && event.detail === 1 && !event.shiftKey && hasSelection()) clearSelection()
  }
  node.addEventListener('mousedown', mouse, { capture: true })
  const copy = async () => {
    const selected = selectedText()
    if (!selected) return
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(selected)
      else if (!document.execCommand('copy')) throw new Error('Copy unavailable')
    } catch { if (!document.execCommand('copy')) notify('clipboard.copyFailed') }
  }
  const paste = async () => {
    if (!writable()) return
    try {
      const text = await navigator.clipboard.readText()
      if (!active || !writable() || guards?.isComposing()) return
      // Clipboard permission may settle later than the input gesture window.
      markTyped()
      clearSelection()
      xterm.paste(text)
      xterm.focus()
    } catch { if (active) notify('clipboard.pasteFailed') }
  }
  xterm.attachCustomKeyEventHandler(event => {
    if (guards?.shouldSkipKeyEvent(event)) return true
    const action = terminalClipboardShortcut(event, mac)
    if (!action) {
      if (event.type === 'keydown' && event.key === 'Escape' && hasSelection()) {
        clearSelection()
        xterm.focus()
        event.preventDefault()
        event.stopPropagation()
        return false
      }
      if (event.type === 'keydown' && !event.metaKey && !event.altKey &&
          (event.key?.length === 1 || ['Enter', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key))) clearSelection()
      return true
    }
    event.preventDefault()
    event.stopPropagation()
    if (event.type === 'keydown' && !event.repeat) void (action === 'copy' ? copy() : paste())
    return false
  })
  const menus = ctx.get('contextMenus')
  // Captured callbacks stay in the native registry, not in a serializable target.
  const key = `agent-proxy-terminal:${crypto.randomUUID()}`
  const unregister = menus?.register({
    id: key, target: 'agent-proxy-terminal', order: 0,
    observe: () => [ctx.locale],
    resolve: target => target.key !== key ? [] : [
      { id: 'copy', label: t('clipboard.copy'), disabled: !hasSelection(), failureLabel: t('clipboard.copyFailed'), run: copy },
      { id: 'paste', label: t('clipboard.paste'), disabled: !writable(), failureLabel: t('clipboard.pasteFailed'), run: paste },
    ],
  })
  const contextmenu = event => {
    if (!menus) return
    event.preventDefault()
    event.stopPropagation()
    menus.open({ kind: 'agent-proxy-terminal', value: { key, label } }, { x: event.clientX, y: event.clientY })
  }
  node.addEventListener('contextmenu', contextmenu)
  return () => {
    active = false
    selectionChanged.dispose()
    unregister?.()
    node.removeEventListener('mousedown', mouse, { capture: true })
    node.removeEventListener('copy', copyEvent)
    node.removeEventListener('contextmenu', contextmenu)
    xterm.attachCustomKeyEventHandler(() => true)
  }
}
