import test from 'node:test'
import assert from 'node:assert/strict'
import { en, zh, terminalChoices, registerTerminalLocales } from '../src/client/locales.js'
import { terminalError, terminalErrorRecord, terminalErrorText } from '../src/terminal-errors.js'
import { terminalClipboardShortcut } from '../src/client/terminal-clipboard.js'

const translator = dict => (key, params = {}) => (dict[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? `{${name}}`))

test('terminal dictionaries are balanced and menus keep CLI brand names in both languages', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  assert.deepEqual(terminalChoices(translator(en)).map(item => item.label), ['Terminal', 'pi', 'pie', 'Codex', 'Claude', 'agy', 'Kimi', 'OpenCode'])
  assert.equal(terminalChoices(translator(zh))[0].label, '终端')
})
test('locale registrations own and dispose the two language dictionaries', () => {
  const registered = [], removed = []
  const off = registerTerminalLocales({ locale: { register(ns, language, dict) {
    registered.push({ ns, language, dict }); return () => removed.push(language)
  } } })
  assert.deepEqual(registered.map(entry => entry.language), ['en', 'zh'])
  off(); assert.deepEqual(removed, ['zh', 'en'])
})
test('an outstanding structured error changes language without a new request', () => {
  const error = terminalErrorRecord(terminalError('commandMissing', 'missing command', { command: 'kimi' }))
  assert.match(terminalErrorText(error, translator(zh)), /未安装.*kimi/)
  assert.match(terminalErrorText(error, translator(en)), /kimi.*not installed/)
  assert.equal(terminalErrorText({ message: 'native CLI diagnostic' }, translator(en)), 'native CLI diagnostic')
})
test('clipboard shortcuts preserve Ctrl+C interrupt and Ctrl+V application bindings', () => {
  assert.equal(terminalClipboardShortcut({ key: 'c', ctrlKey: true }), undefined)
  assert.equal(terminalClipboardShortcut({ key: 'v', ctrlKey: true }), undefined)
  assert.equal(terminalClipboardShortcut({ key: 'C', ctrlKey: true, shiftKey: true }), 'copy')
  assert.equal(terminalClipboardShortcut({ key: 'v', ctrlKey: true, shiftKey: true }), 'paste')
  assert.equal(terminalClipboardShortcut({ key: 'c', metaKey: true }, true), 'copy')
  assert.equal(terminalClipboardShortcut({ key: 'v', metaKey: true }, true), 'paste')
  assert.equal(terminalClipboardShortcut({ key: 'c', ctrlKey: true, shiftKey: true, altKey: true }), undefined)
})
