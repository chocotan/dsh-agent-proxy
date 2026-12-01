/** PTY launch environment. Keep Harness headless defaults out of interactive TUI colors. */
export function isAgyTerminal(type) {
  return type?.id === 'agy-tui' || /(?:^|[\\/])agy(?:\.exe)?$/.test(type?.command ?? '')
}
export function isColorTerminal(type) {
  return isAgyTerminal(type) || ['kimi-tui', 'opencode-tui'].includes(type?.id)
    || /(?:^|[\\/])(?:kimi|opencode)(?:\.exe)?$/.test(type?.command ?? '')
}
export function terminalEnvironment(type) {
  if (!isColorTerminal(type)) return type.env
  return { TERM: 'xterm-256color', COLORTERM: 'truecolor', ...type.env }
}
function shellQuote(value) { return `'${String(value).replace(/'/g, `'\\''`)}'` }
export function terminalCommandLine(launch, type, platform = process.platform) {
  if (typeof launch.command !== 'string' || !launch.command) return undefined
  const command = [shellQuote(launch.command), ...(launch.args ?? []).map(shellQuote)].join(' ')
  // openForAgent inherits the parent environment and interactive shell startup
  // files may export NO_COLOR again. Unset it at the final CLI exec boundary.
  // An explicit type-level NO_COLOR remains an intentional user override.
  if (!isColorTerminal(type) || platform === 'win32') return command
  const env = terminalEnvironment(type)
  const clearInherited = !Object.hasOwn(type.env ?? {}, 'NO_COLOR')
  return ['env', ...(clearInherited ? ['-u', 'NO_COLOR'] : []),
    shellQuote(`TERM=${env.TERM}`), shellQuote(`COLORTERM=${env.COLORTERM}`), command].join(' ')
}
