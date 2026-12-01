import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import {
  terminalLaunchSpec, bindTerminalSession, nativeSessionIdFromScreen,
  captureTerminalIdentity, claudeTranscriptPath, suspendTerminal, codexTranscriptExists,
} from '../src/terminal-lifecycle.js'
import { ptyTransport } from '../src/transports/pty.js'

const ID = '11111111-2222-4333-8444-555555555555'
const ACP_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
function fixture(id = 'pi-tui') {
  const values = new Map([['dsh-session', { acpSessionId: ACP_ID }]])
  const store = { get: key => values.get(key), set(key, next) { values.set(key, { ...values.get(key), ...next }); return values.get(key) } }
  const agent = { id: 'dsh-session', session: { header: { cwd: '/project' } } }
  const bridge = { sessionId: agent.id, cwd: '/project', store, prepared: true, log() {}, ctx: { agents: { get: () => agent }, get: () => undefined } }
  return { bridge, store, type: { id, command: id.replace(/-tui$/, ''), args: [], env: {}, title: id }, agent }
}

test('pi and pie allocate isolated exact native IDs and preserve ACP bindings', () => {
  for (const name of ['pi-tui', 'pie-tui']) {
    const f = fixture(name)
    const first = terminalLaunchSpec(f.bridge, f.type, '/project')
    const second = terminalLaunchSpec(f.bridge, f.type, '/project')
    assert.equal(first.nativeSessionId, second.nativeSessionId)
    assert.deepEqual(first.args, ['--session-id', first.nativeSessionId])
    assert.equal(f.store.get('dsh-session').acpSessionId, ACP_ID)
    assert.equal(f.store.get('dsh-session').ptyType, name)
  }
})

test('pi/pie theme is session-local and added only when requested', () => {
  const f = fixture('pie-tui'); f.bridge.terminalColorScheme = 'light'
  const spec = terminalLaunchSpec(f.bridge, f.type, '/project')
  assert.deepEqual(spec.args.slice(-2), ['--use-theme', 'light'])
})

test('Claude creates its reserved UUID before any history, then resumes that exact transcript', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-claude-native-test-'))
  try {
    const f = fixture('claude-tui'); f.type.env.CLAUDE_CONFIG_DIR = dir
    const first = terminalLaunchSpec(f.bridge, f.type, '/project')
    assert.deepEqual(first.args, ['--session-id', first.nativeSessionId])
    const transcript = claudeTranscriptPath('/project', first.nativeSessionId, f.type.env)
    mkdirSync(dirname(transcript), { recursive: true }); writeFileSync(transcript, '{}\n')
    const resumed = terminalLaunchSpec(f.bridge, f.type, '/project')
    assert.deepEqual(resumed.args, ['--resume', first.nativeSessionId])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Codex and agy resume exact native IDs and never an ACP id or --last', () => {
  for (const name of ['codex-tui', 'agy-tui']) {
    const f = fixture(name)
    bindTerminalSession(f.bridge, f.type, '/project', ID)
    const spec = terminalLaunchSpec(f.bridge, f.type, '/project')
    assert.deepEqual(spec.args.slice(0, 2), [name === 'codex-tui' ? 'resume' : '--conversation', ID])
    assert.ok(!spec.args.includes(ACP_ID)); assert.ok(!spec.args.includes('--last'))
  }
})

test('screen capture accepts only a labelled unique ID from this terminal', () => {
  assert.equal(nativeSessionIdFromScreen(`tool ${ACP_ID}\nSession: ${ID}`, 'codex'), ID)
  assert.equal(nativeSessionIdFromScreen(`Session: ${ID}\nSession: ${ACP_ID}`, 'codex'), undefined)
  assert.equal(nativeSessionIdFromScreen(`path /tmp/${ID}`, 'codex'), undefined)
})

test('agy may bind from its explicitly allocated per-session log, without scanning foreign history', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-agy-native-test-'))
  try {
    const f = fixture('agy-tui'); f.store.file = join(root, 'bindings.json')
    const spec = terminalLaunchSpec(f.bridge, f.type, '/project')
    assert.ok(spec.args.includes('--log-file'))
    const logPath = f.store.get('dsh-session').ptyLogPath
    writeFileSync(logPath, JSON.stringify({ conversationId: ID }) + '\n')
    const result = await captureTerminalIdentity(f.bridge, f.type, { read: () => ({ text: 'ready' }) }, '/project', spec, { timeoutMs: 20 })
    assert.equal(result, ID)
    assert.equal(f.store.get('dsh-session').ptySessionId, ID)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('wrong CLI/project binding and ambiguous resume flags fail closed', () => {
  const f = fixture()
  bindTerminalSession(f.bridge, f.type, '/project', ID)
  assert.throws(() => terminalLaunchSpec(f.bridge, { ...f.type, id: 'pie-tui' }, '/project'), /其它 CLI/)
  assert.throws(() => terminalLaunchSpec(f.bridge, f.type, '/other'), /其它 CLI/)
  assert.throws(() => terminalLaunchSpec(f.bridge, { ...f.type, args: ['--continue'] }, '/project'), /冲突/)
})

test('archive closes a user-controlled terminal through the owner controller and preserves native resume ID', async () => {
  const f = fixture(); const calls = []
  bindTerminalSession(f.bridge, f.type, '/project', ID)
  const terminal = { id: 'pty-id', close: () => { throw new Error('user has taken over') } }
  f.bridge.pty = { terminal, id: terminal.id, abort: new AbortController(), command: 'pi' }
  f.bridge.ctx.get = key => key === 'terminalController' ? { close: async (owner, id) => calls.push([owner.id, id]) } : undefined
  await suspendTerminal(f.bridge)
  assert.deepEqual(calls, [['dsh-session', 'pty-id']])
  assert.equal(f.bridge.pty.terminal, undefined)
  assert.equal(f.store.get('dsh-session').ptySessionId, ID)
  assert.equal(f.store.get('dsh-session').ptySuspended, true)
})


test('Codex empty native sessions are never redirected to the newest unrelated thread', () => {
  const f = fixture('codex-tui')
  bindTerminalSession(f.bridge, f.type, '/project', ID, { ptyEmpty: true })
  const launch = terminalLaunchSpec(f.bridge, f.type, '/project')
  assert.equal(launch.captureNativeId, true)
  assert.deepEqual(launch.args, [])
  assert.equal(f.store.get('dsh-session').ptySessionId, undefined)
  assert.equal(f.store.get('dsh-session').acpSessionId, ACP_ID)
})

test('Codex native transcript lookup is by exact UUID and day, not directory recency', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-codex-native-test-'))
  const id = '01a21c0c-bac7-7270-8403-4a6a6d036b95'
  try {
    assert.equal(codexTranscriptExists(id, { CODEX_HOME: root }), false)
    const date = new Date(Number.parseInt(id.replaceAll('-', '').slice(0,12), 16)).toISOString().slice(0,10).split('-')
    const folder = join(root, 'sessions', ...date)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, `rollout-unrelated-${ID}.jsonl`), '{}\n')
    assert.equal(codexTranscriptExists(id, { CODEX_HOME: root }), false)
    writeFileSync(join(folder, `rollout-time-${id}.jsonl`), '{}\n')
    assert.equal(codexTranscriptExists(id, { CODEX_HOME: root }), true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
