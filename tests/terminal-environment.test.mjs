import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { terminalEnvironment, terminalCommandLine } from '../src/terminal-environment.js'

const probe = { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({term:process.env.TERM,color:process.env.COLORTERM,noColorPresent:Object.hasOwn(process.env,"NO_COLOR")}))'] }
test('agy advertises real PTY truecolor defaults', () => {
  assert.deepEqual(terminalEnvironment({ id: 'agy-tui', env: {} }), { TERM: 'xterm-256color', COLORTERM: 'truecolor' })
})
test('agy clears inherited NO_COLOR at the final exec boundary even if the shell re-exported it', () => {
  const line = terminalCommandLine(probe, { id: 'agy-tui', env: {} }, 'linux')
  const actual = JSON.parse(execFileSync('/bin/sh', ['-c', line], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', TERM: 'dumb', COLORTERM: '' } }))
  assert.deepEqual(actual, { term: 'xterm-256color', color: 'truecolor', noColorPresent: false })
})
test('explicit user NO_COLOR settings are retained', () => {
  const line = terminalCommandLine(probe, { id: 'agy-tui', env: { NO_COLOR: '1' } }, 'linux')
  const actual = JSON.parse(execFileSync('/bin/sh', ['-c', line], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }))
  assert.equal(actual.noColorPresent, true)
})
test('other CLI launch environments remain as configured', () => {
  const type = { id: 'pi-tui', env: { TEST: 'value' } }
  assert.equal(terminalEnvironment(type), type.env)
  assert.equal(terminalCommandLine({ command: 'pi', args: ['--session-id', 'id'] }, type), "'pi' '--session-id' 'id'")
})
