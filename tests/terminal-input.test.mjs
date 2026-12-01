import test from 'node:test'
import assert from 'node:assert/strict'
import { installTerminalInputGuards, isTerminalCompositionKey } from '../src/client/terminal-input.js'

/** Event harness verifies guard behavior, not an imitation of the OS IME. */
class Target {
  constructor() { this.listeners = new Map() }
  addEventListener(type, fn, capture = false) {
    const list = this.listeners.get(type) ?? []
    list.push({ fn, capture }); this.listeners.set(type, list)
  }
  removeEventListener(type, fn, capture = false) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(item => item.fn !== fn || item.capture !== capture))
  }
  emit(type, event = {}, capture) {
    event.type = type
    for (const item of this.listeners.get(type) ?? []) {
      if (capture === undefined || item.capture === capture) item.fn(event)
    }
  }
  get count() { return [...this.listeners.values()].reduce((n, list) => n + list.length, 0) }
}

function fixture() {
  let time = 0, nextTimer = 1
  const timers = new Map()
  const win = new Target()
  win.setTimeout = fn => { const id = nextTimer++; timers.set(id, fn); return id }
  win.clearTimeout = id => timers.delete(id)
  const doc = new Target()
  doc.defaultView = win; doc.body = {}; doc.activeElement = doc.body; doc.visibilityState = 'visible'
  const node = new Target(), textarea = {}
  node.ownerDocument = doc; node.contains = target => target === textarea
  const xterm = { textarea }
  const guards = installTerminalInputGuards({ node, xterm, now: () => time })
  const event = overrides => ({
    target: textarea, prevented: false, stopped: false,
    preventDefault() { this.prevented = true },
    stopPropagation() { this.stopped = true },
    ...overrides,
  })
  return {
    guards, node, textarea, doc, win, event, timers,
    advance(ms) { time += ms },
    task() { const current = [...timers]; timers.clear(); for (const [, fn] of current) fn() },
    emit(type, overrides) { const e = event(overrides); node.emit(type, e); return e },
  }
}

test('composition key detection covers Chromium/Safari flags without swallowing normal control keys', () => {
  for (const event of [{ isComposing: true }, { keyCode: 229 }, { which: 229 }, { key: 'Process' }, { key: 'Dead' }]) {
    assert.equal(isTerminalCompositionKey(event), true)
  }
  for (const event of [{ key: 'c', ctrlKey: true }, { key: 'Escape' }, { key: 'Enter' }]) {
    assert.equal(isTerminalCompositionKey(event), false)
  }
})

test('long IME composition remains typed, while xterm retains sole ownership of composed text', () => {
  const f = fixture()
  const start = f.emit('compositionstart', { data: '' })
  assert.equal(f.guards.isComposing(), true)
  f.advance(8000)
  const update = f.emit('compositionupdate', { data: '拼音候选' })
  assert.equal(f.guards.isTypedInput('中文'), true)
  assert.equal(f.guards.isTypedInput('\x1b[I'), false)
  assert.equal(f.guards.shouldFocus(), false)
  assert.equal(start.prevented || start.stopped || update.prevented || update.stopped, false)
  // The guard never modifies textarea.value, forwards data, or synthesizes input.
  assert.equal(Object.hasOwn(f.textarea, 'value'), false)
  f.guards.dispose()
})

test('compositionend preserves the pending commit until after xterm zero-delay finalization', () => {
  const f = fixture(), calls = []
  f.emit('compositionstart')
  f.advance(4000)
  const end = f.event({ data: '最终中文' })
  f.node.emit('compositionend', end, true)
  // The real xterm target listener is later than our capture listener. Its
  // CompositionHelper schedules a zero-delay task that emits committed text.
  f.win.setTimeout(() => calls.push({ typed: f.guards.isTypedInput('最终中文'), pending: f.guards.isComposing() }), 0)
  assert.equal(f.guards.shouldSkipKeyEvent({ key: 'Escape' }), true)
  assert.equal(f.guards.shouldFocus(), false)
  f.task()
  assert.deepEqual(calls, [{ typed: true, pending: true }])
  f.task()
  assert.equal(f.guards.isComposing(), false)
  assert.equal(f.guards.shouldSkipKeyEvent({ key: 'Escape' }), false)
  assert.equal(end.prevented || end.stopped, false)
  f.guards.dispose()
})

test('keyboard propagation is bounded after target processing, never before CompositionHelper', () => {
  const f = fixture(), order = []
  const e = f.event({ key: 'Process', keyCode: 229 })
  f.node.emit('keydown', e, true)
  assert.equal(e.stopped, false)
  assert.equal(e.prevented, false)
  order.push('xterm-custom-key-handler')
  assert.equal(f.guards.shouldSkipKeyEvent(e), true) // caller returns TRUE here
  order.push('xterm-CompositionHelper')
  f.node.emit('keydown', e, false)
  order.push('terminal-boundary')
  assert.deepEqual(order, ['xterm-custom-key-handler', 'xterm-CompositionHelper', 'terminal-boundary'])
  assert.equal(e.stopped, true)
  assert.equal(e.prevented, false)
  // Ctrl+C passes through the target as usual; the guard is not its executor.
  const interrupt = f.emit('keydown', { key: 'c', ctrlKey: true })
  assert.equal(f.guards.shouldSkipKeyEvent(interrupt), false)
  assert.equal(interrupt.prevented, false)
  f.guards.dispose()
})

test('automatic focus never steals focus from candidates or another control', () => {
  const f = fixture()
  assert.equal(f.guards.shouldFocus(), true)
  f.doc.activeElement = f.textarea
  assert.equal(f.guards.shouldFocus(), false)
  f.doc.activeElement = { name: 'model menu' }
  assert.equal(f.guards.shouldFocus(), false)
  f.doc.activeElement = f.doc.body
  f.emit('compositionstart')
  assert.equal(f.guards.shouldFocus(), false)
  f.emit('compositionend')
  assert.equal(f.guards.shouldFocus(), false)
  f.task(); f.task()
  assert.equal(f.guards.shouldFocus(), true)
  f.doc.visibilityState = 'hidden'
  f.doc.emit('visibilitychange')
  assert.equal(f.guards.shouldFocus(), false)
  f.guards.dispose()
})

test('blur/visibility/disposal reset stale composition state and cancel all work', () => {
  const f = fixture()
  f.emit('compositionstart')
  f.win.emit('blur')
  assert.equal(f.guards.isComposing(), false)
  assert.equal(f.guards.isTypedInput('x'), false)
  f.emit('compositionstart'); f.emit('compositionend')
  assert.equal(f.timers.size, 1)
  f.guards.dispose()
  assert.equal(f.timers.size, 0)
  assert.equal(f.node.count + f.win.count + f.doc.count, 0)
  f.guards.markTyped()
  assert.equal(f.guards.isTypedInput('x'), false)
  assert.equal(f.guards.shouldFocus(), false)
  f.guards.dispose()
})

test('async paste can mark its eventual xterm output typed without faking a composition', () => {
  const f = fixture()
  f.advance(5000)
  f.guards.markTyped()
  assert.equal(f.guards.isTypedInput('pasted text'), true)
  assert.equal(f.guards.isTypedInput('\x1b[O'), false)
  assert.equal(f.guards.isComposing(), false)
  f.advance(251)
  assert.equal(f.guards.isTypedInput('terminal protocol reply'), false)
  f.guards.dispose()
})
