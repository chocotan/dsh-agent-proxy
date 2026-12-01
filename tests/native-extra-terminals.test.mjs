import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  terminalAgent, terminalLaunchSpec, validTerminalSessionId, bindTerminalSession,
  nativeSessionIdFromScreen, captureTerminalIdentity, suspendTerminal,
} from '../src/terminal-lifecycle.js'
import { terminalEnvironment, terminalCommandLine } from '../src/terminal-environment.js'

const UUID = '11111111-2222-4333-8444-555555555555'
const KIMI = `session_${UUID}`
const ACP = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const OPENCODE = 'ses_1234567890abcdef1234567890'
function fixture(id) {
  let record = { acpSessionId: ACP }
  const store = { get: () => record, set(_id, patch) { record = { ...record, ...patch }; return record } }
  const agent = { id: 'session-dsh' }
  const bridge = { sessionId: agent.id, cwd: '/project', store, log() {}, ctx: { get() {}, agents: { get: () => agent } } }
  const type = { id, title: id, command: id.replace(/-tui$/, ''), args: [], env: {} }
  bridge.type = type
  return { bridge, type, store, agent }
}

test('Kimi and OpenCode are recognized as native terminal CLIs without changing other types', () => {
  for (const name of ['kimi', 'opencode']) {
    assert.equal(terminalAgent({ id: `${name}-tui`, command: name }), name)
    assert.equal(terminalAgent({ id: 'custom', command: `/usr/bin/${name}` }), name)
  }
  assert.equal(terminalAgent({ id: 'shell-tui' }), undefined)
  for (const name of ['pi', 'pie', 'codex', 'agy', 'claude']) assert.equal(terminalAgent({ id: `${name}-tui` }), name)
})

test('Kimi UUID namespaces and OpenCode session IDs are isolated and reject traversal', () => {
  for (const id of [KIMI, `ses_${UUID}`, UUID]) assert.equal(validTerminalSessionId(id, 'kimi'), true)
  assert.equal(validTerminalSessionId(OPENCODE, 'opencode'), true)
  assert.equal(validTerminalSessionId(OPENCODE, 'claude'), false)
  assert.equal(validTerminalSessionId(KIMI, 'opencode'), false)
  for (const id of ['../session_id', 'ses_../../etc/passwd', 'session_foo', 'ses_123', OPENCODE + '; command']) {
    assert.equal(validTerminalSessionId(id, 'kimi'), false)
    assert.equal(validTerminalSessionId(id, 'opencode'), false)
  }
})

test('OpenCode reserves one exact native ID and uses it for both first launch and restart', () => {
  const f = fixture('opencode-tui')
  const first = terminalLaunchSpec(f.bridge, f.type, '/project')
  assert.equal(validTerminalSessionId(first.nativeSessionId, 'opencode'), true)
  assert.deepEqual(first.args, ['--standalone', '--session', first.nativeSessionId])
  assert.equal(first.captureNativeId, undefined)
  const next = terminalLaunchSpec(f.bridge, f.type, '/project')
  assert.equal(next.nativeSessionId, first.nativeSessionId)
  assert.deepEqual(next.args, first.args)
  assert.equal(f.store.get().acpSessionId, ACP)
  assert.equal(f.store.get().ptyType, 'opencode-tui')
  assert.equal(f.store.get().ptyCwd, '/project')
})

test('OpenCode preserves an explicitly selected server and does not duplicate --standalone', () => {
  for (const args of [['--standalone'], ['--server', 'http://localhost:9000'], ['--server=http://localhost:9000']]) {
    const f = fixture('opencode-tui'); f.type.args = args
    const spec = terminalLaunchSpec(f.bridge, f.type, '/project')
    assert.deepEqual(spec.args.slice(0, args.length), args)
    assert.equal(spec.args.filter(arg => arg === '--standalone').length, args.includes('--standalone') ? 1 : 0)
  }
})

test('Kimi first launch captures its own generated ID then resumes that exact ID', () => {
  const f = fixture('kimi-tui')
  const first = terminalLaunchSpec(f.bridge, f.type, '/project')
  assert.equal(first.captureNativeId, true)
  assert.deepEqual(first.args, [])
  assert.equal(f.store.get().ptySessionId, undefined)
  bindTerminalSession(f.bridge, f.type, '/project', KIMI)
  const resumed = terminalLaunchSpec(f.bridge, f.type, '/project')
  assert.deepEqual(resumed.args, ['--session', KIMI])
  assert.equal(resumed.nativeSessionId, KIMI)
  assert.equal(f.store.get().acpSessionId, ACP)
})

test('Kimi screen IDs must be complete labelled IDs from this PTY', () => {
  assert.equal(nativeSessionIdFromScreen(`│ Session:   ${KIMI} │`, 'kimi'), KIMI)
  assert.equal(nativeSessionIdFromScreen(`Session     ${KIMI}`, 'kimi'), KIMI)
  assert.equal(nativeSessionIdFromScreen(`/tmp/${KIMI}`, 'kimi'), undefined)
  assert.equal(nativeSessionIdFromScreen(`Session: ${KIMI}\nSession: session_${ACP}`, 'kimi'), undefined)
  assert.equal(nativeSessionIdFromScreen(`Session: ${KIMI}truncated`, 'kimi'), undefined)
  assert.equal(nativeSessionIdFromScreen(`Session: ${OPENCODE}`, 'opencode'), OPENCODE)
})

test('Kimi creates a native empty session with local /new only, without an LLM prompt', async () => {
  const f = fixture('kimi-tui')
  const spec = terminalLaunchSpec(f.bridge, f.type, '/project')
  const writes = []
  let created = false
  const terminal = {
    read: () => ({ text: created ? `Session: ${KIMI}` : 'Welcome to Kimi Code!\nNo session yet — one will be created on your first message.' }),
    async write(data) { writes.push(data); if (data === '\r') created = true },
  }
  const actual = await captureTerminalIdentity(f.bridge, f.type, terminal, '/project', spec, { timeoutMs: 1200 })
  assert.equal(actual, KIMI)
  assert.deepEqual(writes, ['/new', '\r'])
  assert.equal(f.store.get().ptySessionId, KIMI)
  assert.equal(f.store.get().ptyResumeUnavailable, null)
})

test('unconfirmed Kimi identity refuses a later restore rather than guessing a latest session', async () => {
  const f = fixture('kimi-tui')
  const spec = terminalLaunchSpec(f.bridge, f.type, '/project')
  await captureTerminalIdentity(f.bridge, f.type, { read: () => ({ text: 'Login required' }) }, '/project', spec, { timeoutMs: 1 })
  f.store.set('session-dsh', { ptyLaunched: true })
  assert.throws(() => terminalLaunchSpec(f.bridge, f.type, '/project'), error => error.code === 'resume.identityUnavailable')
})

test('new terminal restore flags cannot be supplied as ambiguous custom arguments', () => {
  for (const [id, flags] of [['kimi-tui', ['-S', '--session', '--session=x', '--continue', '--last']], ['opencode-tui', ['-s', '--session', '--session=x', '--continue', '-c']]]) {
    for (const flag of flags) {
      const f = fixture(id); f.type.args = [flag]
      assert.throws(() => terminalLaunchSpec(f.bridge, f.type, '/project'), error => error.code === 'resume.conflictingFlags')
    }
  }
})

test('Kimi and OpenCode reject a native identity saved for another project', () => {
  for (const [type, id] of [['kimi-tui', KIMI], ['opencode-tui', OPENCODE]]) {
    const f = fixture(type)
    bindTerminalSession(f.bridge, f.type, '/project', id)
    assert.throws(() => terminalLaunchSpec(f.bridge, f.type, '/elsewhere'), error => error.code === 'resume.bindingMismatch')
  }
})

test('archive terminates an owned extra CLI and preserves its exact native ID for resume', async () => {
  for (const [type, id] of [['kimi-tui', KIMI], ['opencode-tui', OPENCODE]]) {
    const f = fixture(type), closes = []
    bindTerminalSession(f.bridge, f.type, '/project', id)
    f.bridge.ctx.get = key => key === 'terminalController' ? { close: async (owner, terminal) => closes.push([owner.id, terminal]) } : undefined
    f.bridge.pty = { terminal: { id: 'pty-extra', read: () => ({ text: `Session: ${id}` }) }, abort: new AbortController(), nativeSpec: { agent: terminalAgent(f.type), nativeSessionId: id } }
    await suspendTerminal(f.bridge)
    assert.deepEqual(closes, [['session-dsh', 'pty-extra']])
    assert.equal(f.store.get().ptySessionId, id)
    assert.equal(f.store.get().ptySuspended, true)
    assert.equal(terminalLaunchSpec(f.bridge, f.type, '/project').nativeSessionId, id)
  }
})

test('new interactive terminals advertise truecolor and discard only inherited NO_COLOR at exec', () => {
  for (const name of ['kimi', 'opencode']) {
    const type = { id: `${name}-tui`, env: {} }
    assert.deepEqual(terminalEnvironment(type), { TERM: 'xterm-256color', COLORTERM: 'truecolor' })
    const probe = { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({term:process.env.TERM,color:process.env.COLORTERM,noColor:Object.hasOwn(process.env,"NO_COLOR")}))'] }
    const command = terminalCommandLine(probe, type, 'linux')
    const result = JSON.parse(execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', TERM: 'dumb' } }))
    assert.deepEqual(result, { term: 'xterm-256color', color: 'truecolor', noColor: false })
    assert.ok(!terminalCommandLine(probe, { ...type, env: { NO_COLOR: '1' } }, 'linux').includes('-u NO_COLOR'))
  }
})
