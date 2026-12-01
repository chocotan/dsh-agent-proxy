/** Theme defaults for xterm. Host tokens and its active scheme take precedence. */
const DARK = {
  background: '#17191d', foreground: '#e6e6e6', cursor: '#e6e6e6', cursorAccent: '#17191d',
  selectionBackground: '#3b4b66', black: '#17191d', red: '#e06c75', green: '#98c379',
  yellow: '#e5c07b', blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#d7dae0',
  brightBlack: '#8d929c', brightRed: '#ff8b93', brightGreen: '#b4dc95', brightYellow: '#f4d990',
  brightBlue: '#8ac7ff', brightMagenta: '#dca5f3', brightCyan: '#83d0da', brightWhite: '#ffffff',
}
const LIGHT = {
  background: '#ffffff', foreground: '#24292f', cursor: '#24292f', cursorAccent: '#ffffff',
  selectionBackground: '#dce9fb', black: '#24292f', red: '#b4232c', green: '#246b27',
  yellow: '#825d00', blue: '#175eb8', magenta: '#853b9c', cyan: '#086f79', white: '#61666d',
  brightBlack: '#636b75', brightRed: '#bf2735', brightGreen: '#287630', brightYellow: '#8a6500',
  brightBlue: '#1265c5', brightMagenta: '#9547a9', brightCyan: '#087c85', brightWhite: '#747d88',
}
export function terminalAppearance(snapshot, surface) {
  const light = snapshot?.active?.colorScheme === 'light'
  const palette = { ...(light ? LIGHT : DARK) }
  if (surface?.background && surface.background !== 'rgba(0, 0, 0, 0)') palette.background = surface.background
  if (surface?.foreground) palette.foreground = surface.foreground
  palette.selectionForeground = palette.foreground
  palette.cursor = palette.foreground
  palette.cursorAccent = palette.background
  return {
    scheme: light ? 'light' : 'dark', palette,
    fontFamily: snapshot?.fontFamilies?.terminal || 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: Number.isFinite(snapshot?.fontSizes?.terminal) ? snapshot.fontSizes.terminal : 13,
  }
}
