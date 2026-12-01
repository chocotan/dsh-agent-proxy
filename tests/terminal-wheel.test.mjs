import test from 'node:test'
import assert from 'node:assert/strict'
import { terminalWheelUsesArrowFallback, installTerminalWheel } from '../src/client/terminal-wheel.js'

test('normal terminal history scrolls, while a screen without history never fabricates arrow keys', () => {
  const terminal = { buffer: { active: { type: 'normal' } }, options: { scrollback: 1000 }, modes: { mouseTrackingMode: 'none' } }
  assert.equal(terminalWheelUsesArrowFallback(terminal), false)
  terminal.buffer.active.type = 'alternate'
  assert.equal(terminalWheelUsesArrowFallback(terminal), true)
  terminal.buffer.active.type = 'normal';terminal.options.scrollback = 0
  assert.equal(terminalWheelUsesArrowFallback(terminal), true)
  terminal.modes.mouseTrackingMode = 'sgr'
  assert.equal(terminalWheelUsesArrowFallback(terminal), false)
})
test('wheel guard preserves TUI mouse protocols and browser zoom without generating input', () => {
  let handler;const terminal = { buffer: { active: { type: 'alternate' } }, options: { scrollback: 1000 }, modes: { mouseTrackingMode: 'none' }, attachCustomWheelEventHandler(fn) { handler = fn } }
  const dispose = installTerminalWheel(terminal)
  let prevented = 0
  const event = { preventDefault() { prevented++ }, stopPropagation() {} }
  assert.equal(handler(event), false)
  assert.equal(prevented, 1)
  terminal.modes.mouseTrackingMode = 'sgr'
  assert.equal(handler(event), true)
  assert.equal(handler({ ...event, ctrlKey: true }), false)
  assert.equal(prevented, 1)
  dispose();assert.equal(handler(event), true)
})
