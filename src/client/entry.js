import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { createTerminalWorkspace } from './terminal-workspace.js'
import { createAgentPicker } from './agent-menu.js'
import { createPresetPicker } from './preset-picker.js'
import { registerTerminalLocales, useTerminalI18n } from './locales.js'
import { registerPiChildRecords } from './pi-child-records.js'
import { registerTerminalActivity } from './terminal-activity.js'
const React = require('react')
const { createPortal } = require('react-dom')
const { StateDot } = require('@deepseek-ai/dsh-client-ui-primitives')
export const inject = ['slots', 'modelDirectories', 'webTerminals', 'sidebarRight', 'theme', 'locale', 'sessions', 'uiWorkspace', 'remote', 'remote.agentPresets', 'contextMenus']
export function apply(ctx) {
  ctx.effect(() => registerTerminalLocales(ctx), 'agent-proxy.locale')
  const useT = () => useTerminalI18n(React, ctx)
  const AgentPicker = createAgentPicker(React, createPortal, useT)
  const PresetPicker = createPresetPicker(React, AgentPicker, useT)
  // Cordis creates a caller-bound face on access. Capture it once for this
  // plugin lifetime; reading ctx.remote in render changes the picker's load
  // dependency on every draft update and flashes its loading state.
  const presetRemote = ctx.remote
  const terminals = createTerminalWorkspace(React, { Terminal, FitAddon, AgentPicker, cssText: __XTERM_CSS__ })
  registerTerminalActivity(ctx, React, StateDot)
  registerPiChildRecords(ctx, React)
  // Old transcripts can still contain the retired wire name. Suppress that
  // obsolete presentation without rewriting history or drawing a fallback card.
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: 'acp_tool',
  }, () => null))
  ctx.slots.inject('conversation.hero.agentPreset', () => ctx.slots.register({
    name: 'conversation.hero.agentPreset', priority: -20, locale: 'settings.agentPreset',
  }, props => React.createElement(PresetPicker, { ...props, remote: presetRemote })))
  return terminals.apply(ctx)
}
