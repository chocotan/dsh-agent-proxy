import test from 'node:test'
import assert from 'node:assert/strict'
import { terminalAppearance } from '../src/client/terminal-theme.js'
import { createAdapter } from '../src/adapter.js'
import { AgentTypes, normalizeTypes } from '../src/agent-types.js'
import { Catalog } from '../src/catalog.js'

test('light and dark terminals follow the active DSH scheme instead of a hardcoded dark fallback', () => {
  const light = terminalAppearance({ active: { colorScheme: 'light' } })
  const dark = terminalAppearance({ active: { colorScheme: 'dark' } })
  assert.equal(light.palette.background, '#ffffff')
  assert.equal(light.scheme, 'light')
  assert.equal(dark.scheme, 'dark')
  assert.notEqual(light.palette.background, dark.palette.background)
  assert.notEqual(light.palette.foreground, dark.palette.foreground)
})

test('terminal reads resolved colors of its own themed surface', () => {
  const value = terminalAppearance({ active: { colorScheme: 'light' } }, { background: 'rgb(255, 255, 255)', foreground: 'rgb(15, 17, 21)' })
  assert.equal(value.palette.background, 'rgb(255, 255, 255)')
  assert.equal(value.palette.foreground, 'rgb(15, 17, 21)')
  assert.equal(value.palette.cursorAccent, value.palette.background)
})

test('PTY and CLI variants are internal session types and are absent from the model picker', async () => {
  const types = new AgentTypes(normalizeTypes())
  const adapter = createAdapter({ ctx: {}, provider: 'agent-proxy', types, registry: {}, catalog: new Catalog(() => {}), log() {} })
  const models = await adapter.listModels('agent-proxy')
  assert.deepEqual(models.map(m => m.id), ['pi', 'pie', 'codex', 'claude'])
  assert.equal(types.get('agy-tui').command, 'agy')
  assert.equal((await adapter.resolveModel('agent-proxy', 'agy-tui')).id, 'agy-tui')
})
