/**
 * Tests for real PTY task activity: the pi/pie lifecycle extension, the marker
 * reader, and the launch-spec additions. No test touches the real ~/.dsh home:
 * every marker lives under an allocated tmpdir and is removed afterwards.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import statusExtension from '../src/terminal-status-extension.mjs'
import {
  TERMINAL_RUNNING_ENV, readTerminalRunning, registerTerminalRunningSource, terminalAgentKey,
  terminalRunningAgent, terminalRunningFile, terminalRunningSpec,
} from '../src/terminal-running.js'

const allocated = []
function tempDir(prefix = 'dsh-terminal-running-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  allocated.push(dir)
  return dir
}
test.after(() => {
  for (const dir of allocated) {
    try {
      assert.equal(resolve(dir).startsWith(resolve(tmpdir())), true)
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

/** A bridge shaped exactly like the plugin's PTY state holder. */
function bridgeFor({ sessionId = 'session-a', typeId = 'pi-tui', dir = tempDir(), command } = {}) {
  return {
    sessionId,
    cwd: '/workspace/project',
    type: { id: typeId, transport: 'pty', ...(command === undefined ? {} : { command }) },
    pty: {},
    store: { file: join(dir, 'sessions.json'), get: () => undefined, set: () => {} },
  }
}

const ENV_SAVED = {}
function useStatusEnv(file, sessionId, token) {
  for (const key of Object.values(TERMINAL_RUNNING_ENV)) ENV_SAVED[key] = process.env[key]
  if (file === undefined) delete process.env[TERMINAL_RUNNING_ENV.file]
  else process.env[TERMINAL_RUNNING_ENV.file] = file
  if (sessionId === undefined) delete process.env[TERMINAL_RUNNING_ENV.session]
  else process.env[TERMINAL_RUNNING_ENV.session] = sessionId
  if (token === undefined) delete process.env[TERMINAL_RUNNING_ENV.token]
  else process.env[TERMINAL_RUNNING_ENV.token] = token
  return () => {
    for (const key of Object.values(TERMINAL_RUNNING_ENV)) {
      if (ENV_SAVED[key] === undefined) delete process.env[key]
      else process.env[key] = ENV_SAVED[key]
    }
  }
}

/** Simulate pi's extension API: collect handlers exactly as pi calls them. */
function fakePi() {
  const handlers = new Map()
  return {
    handlers,
    pi: {
      on(name, handler) { handlers.set(name, handler) },
    },
  }
}

function markerOf(bridge) {
  const path = terminalRunningFile(bridge)
  return { path, value: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('launch spec adds an explicit extension and session-scoped marker for pi/pie only', () => {
  const dir = tempDir()
  const pi = bridgeFor({ dir, typeId: 'pi-tui' })
  const pie = bridgeFor({ dir, typeId: 'pie-tui' })
  const codex = bridgeFor({ dir, typeId: 'codex-tui' })
  const shell = bridgeFor({ dir, typeId: 'shell-tui' })

  const piSpec = terminalRunningSpec(pi, pi.type, pi.cwd)
  assert.equal(piSpec.agent, 'pi')
  assert.equal(piSpec.env[TERMINAL_RUNNING_ENV.session], 'session-a')
  assert.equal(piSpec.env[TERMINAL_RUNNING_ENV.file], piSpec.file)
  assert.equal(typeof piSpec.token, 'string')
  assert.equal(piSpec.env[TERMINAL_RUNNING_ENV.token], piSpec.token)
  assert.notEqual(terminalRunningSpec(pi, pi.type, pi.cwd).token, piSpec.token)
  assert.equal(piSpec.file, join(dirname(pi.store.file), 'terminal-running', 'session-a.json'))
  assert.deepEqual(piSpec.args, ['--extension', resolve('src/terminal-status-extension.mjs')])
  assert.equal(existsSync(piSpec.args[1]), true)

  assert.equal(terminalRunningSpec(pie, pie.type, pie.cwd).agent, 'pie')
  assert.equal(terminalRunningSpec(codex, codex.type, codex.cwd).agent, undefined)
  assert.equal(terminalRunningSpec(codex, codex.type, codex.cwd).args, undefined)
  assert.equal(terminalRunningSpec(shell, shell.type, shell.cwd).args, undefined)

  // A custom command basename is the fallback identity for re-typed terminals.
  const custom = bridgeFor({ dir, typeId: 'custom', command: '/usr/local/bin/pi' })
  assert.equal(terminalRunningAgent(custom.type), 'pi')
  assert.equal(terminalAgentKey({ id: 'gemini-tui' }), undefined)
})

test('spec honours an explicit running file and the running-dir override', () => {
  const dir = tempDir()
  const bridge = bridgeFor({ dir })
  bridge.pty.runningFile = join(dir, 'custom-marker.json')
  assert.equal(terminalRunningSpec(bridge, bridge.type, bridge.cwd).file, join(dir, 'custom-marker.json'))

  const stored = bridgeFor({ dir })
  stored.store.get = () => ({ ptyRunningFile: join(dir, 'stored-marker.json') })
  assert.equal(terminalRunningFile(stored), join(dir, 'stored-marker.json'))

  const overridden = bridgeFor({ dir })
  const previous = process.env[TERMINAL_RUNNING_ENV.dir]
  process.env[TERMINAL_RUNNING_ENV.dir] = join(dir, 'override-dir')
  try {
    assert.equal(terminalRunningFile(overridden), join(dir, 'override-dir', 'session-a.json'))
  } finally {
    if (previous === undefined) delete process.env[TERMINAL_RUNNING_ENV.dir]
    else process.env[TERMINAL_RUNNING_ENV.dir] = previous
  }
})

test('pi extension reports busy/idle from session-level callbacks only', async () => {
  const bridge = bridgeFor()
  const spec = terminalRunningSpec(bridge, bridge.type, bridge.cwd)
  bridge.pty.runningToken = spec.token
  const restore = useStatusEnv(spec.file, bridge.sessionId, spec.token)
  try {
    const { handlers, pi } = fakePi()
    await statusExtension(pi)
    assert.deepEqual(handlers.has('agent_start'), true)
    let marker = markerOf(bridge).value
    assert.equal(marker.state, 'idle')
    assert.equal(marker.event, 'loaded')
    assert.equal(marker.dshSessionId, bridge.sessionId)

    await handlers.get('before_agent_start')({}, {})
    assert.equal(markerOf(bridge).value.state, 'busy')
    await handlers.get('agent_start')({}, {})
    assert.equal(markerOf(bridge).value.event, 'agent_start')
    // Mid-run agent_end means "more work starts another run"; it must stay busy.
    await handlers.get('agent_end')({ willContinue: true }, {})
    assert.equal(markerOf(bridge).value.state, 'busy')
    await handlers.get('agent_settled')({}, {})
    assert.equal(markerOf(bridge).value.state, 'idle')
    assert.equal(markerOf(bridge).value.event, 'agent_settled')
  } finally {
    restore()
  }
})

test('legacy runtimes idle on agent_end; modern ones wait for ctx.isIdle', async () => {
  const legacy = bridgeFor()
  let legacySpec = terminalRunningSpec(legacy, legacy.type, legacy.cwd)
  legacy.pty.runningToken = legacySpec.token
  let restore = useStatusEnv(legacySpec.file, legacy.sessionId, legacySpec.token)
  try {
    const { handlers, pi } = fakePi()
    await statusExtension(pi)
    await handlers.get('agent_start')({}, {})
    // No ctx.isIdle at all: agent_end is the only end signal this runtime has.
    await handlers.get('agent_end')({}, {})
    assert.equal(markerOf(legacy).value.state, 'idle')
    assert.equal(markerOf(legacy).value.event, 'agent_end')
  } finally {
    restore()
  }

  const modern = bridgeFor()
  const modernSpec = terminalRunningSpec(modern, modern.type, modern.cwd)
  modern.pty.runningToken = modernSpec.token
  restore = useStatusEnv(modernSpec.file, modern.sessionId, modernSpec.token)
  try {
    const { handlers, pi } = fakePi()
    await statusExtension(pi)
    let calls = 0
    const ctx = { isIdle() { calls += 1; return calls >= 3 } }
    await handlers.get('agent_start')({}, ctx)
    await handlers.get('agent_end')({}, ctx)
    // Mid-run agent_end while not idle must never publish idle.
    assert.equal(markerOf(modern).value.state, 'busy')
    await waitFor(() => markerOf(modern).value.state === 'idle')
    assert.equal(calls >= 3, true)
  } finally {
    restore()
  }
})

test('agent_end that never settles keeps busy rather than guessing idle', async () => {
  const bridge = bridgeFor()
  const spec = terminalRunningSpec(bridge, bridge.type, bridge.cwd)
  bridge.pty.runningToken = spec.token
  const restore = useStatusEnv(spec.file, bridge.sessionId, spec.token)
  try {
    const { handlers, pi } = fakePi()
    await statusExtension(pi)
    await handlers.get('agent_start')({}, {})
    const ctx = { isIdle() { return false } }
    await handlers.get('agent_end')({}, ctx)
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(markerOf(bridge).value.state, 'busy')
    await handlers.get('agent_settled')({}, {})
    assert.equal(markerOf(bridge).value.state, 'idle')
  } finally {
    restore()
  }
})

test('session_shutdown publishes ended idle and ignores later activity', async () => {
  const bridge = bridgeFor()
  const spec = terminalRunningSpec(bridge, bridge.type, bridge.cwd)
  bridge.pty.runningToken = spec.token
  const restore = useStatusEnv(spec.file, bridge.sessionId, spec.token)
  try {
    const { handlers, pi } = fakePi()
    await statusExtension(pi)
    await handlers.get('agent_start')({}, {})
    await handlers.get('session_shutdown')({ reason: 'quit' }, {})
    const marker = markerOf(bridge).value
    assert.equal(marker.state, 'idle')
    assert.equal(marker.ended, true)
    await handlers.get('agent_start')({}, {})
    assert.equal(markerOf(bridge).value.state, 'idle')
  } finally {
    restore()
  }
})

test('busy heartbeat keeps a long real task fresh and stops at idle', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000 })
  const bridge = bridgeFor()
  const spec = terminalRunningSpec(bridge, bridge.type, bridge.cwd)
  bridge.pty.runningToken = spec.token
  const restore = useStatusEnv(spec.file, bridge.sessionId, spec.token)
  try {
    const { handlers, pi } = fakePi()
    await statusExtension(pi)
    const startedAt = markerOf(bridge).value.at
    await handlers.get('agent_start')({}, {})
    const busyAt = markerOf(bridge).value.at
    assert.equal(markerOf(bridge).value.state, 'busy')
    // The reader's freshness window is 15min; a heartbeat inside it refreshes the marker.
    for (let i = 0; i < 4; i += 1) t.mock.timers.tick(15_000)
    assert.ok(markerOf(bridge).value.at > busyAt)
    assert.equal(markerOf(bridge).value.state, 'busy')
    assert.equal(markerOf(bridge).value.event, 'heartbeat')
    await handlers.get('agent_settled')({}, {})
    const idleAt = markerOf(bridge).value.at
    assert.equal(markerOf(bridge).value.state, 'idle')
    t.mock.timers.tick(60_000)
    assert.equal(markerOf(bridge).value.at, idleAt)
    assert.equal(markerOf(bridge).value.state, 'idle')
    assert.ok(startedAt <= busyAt)
  } finally {
    restore()
  }
})

test('an extension loaded without the launch contract stays inert', async () => {
  const bridge = bridgeFor()
  const restore = useStatusEnv(undefined, undefined, undefined)
  try {
    // No launch contract: the extension must not subscribe to anything.
    const { handlers, pi } = fakePi()
    await statusExtension(pi)
    assert.equal(handlers.size, 0)
    assert.equal(existsSync(terminalRunningFile(bridge)), false)
  } finally {
    restore()
  }
})

test('reader maps markers to busy/idle/unknown and never trusts stale or foreign data', async () => {
  const bridge = bridgeFor()
  await useStatusEnv(undefined, undefined, undefined)()
  assert.equal(await readTerminalRunning(bridge), 'unknown')

  const path = terminalRunningFile(bridge)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const write = value => writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  const base = { v: 1, dshSessionId: bridge.sessionId, at: Date.now(), pid: 123 }

  write({ ...base, state: 'busy', event: 'agent_start' })
  assert.equal(await readTerminalRunning(bridge), 'busy')
  write({ ...base, state: 'idle', event: 'agent_settled' })
  assert.equal(await readTerminalRunning(bridge), 'idle')
  // A busy marker older than the freshness window is unknown, never a permanent spinner.
  write({ ...base, state: 'busy', at: Date.now() - 16 * 60 * 1000 })
  assert.equal(await readTerminalRunning(bridge), 'unknown')
  write({ ...base, state: 'busy', dshSessionId: 'another-session' })
  assert.equal(await readTerminalRunning(bridge), 'unknown')
  write({ ...base, state: 'busy', v: 99 })
  assert.equal(await readTerminalRunning(bridge), 'unknown')
  writeFileSync(path, '{not json', { mode: 0o600 })
  assert.equal(await readTerminalRunning(bridge), 'unknown')

  // An earlier launch of the same Session must not steer the new terminal.
  bridge.pty.runningToken = 'launch-token-2'
  write({ ...base, state: 'busy', token: 'launch-token-1' })
  assert.equal(await readTerminalRunning(bridge), 'unknown')
  write({ ...base, state: 'busy' })
  assert.equal(await readTerminalRunning(bridge), 'unknown')
  write({ ...base, state: 'busy', token: 'launch-token-2' })
  assert.equal(await readTerminalRunning(bridge), 'busy')
})

test('two sessions never read each other’s marker', async () => {
  const dir = tempDir()
  const first = bridgeFor({ dir, sessionId: 'session-a' })
  const second = bridgeFor({ dir, sessionId: 'session-b' })
  mkdirSync(dirname(terminalRunningFile(first)), { recursive: true, mode: 0o700 })
  writeFileSync(terminalRunningFile(first), `${JSON.stringify({ v: 1, dshSessionId: 'session-a', state: 'busy', event: 'agent_start', at: Date.now() })}\n`, { mode: 0o600 })
  writeFileSync(terminalRunningFile(second), `${JSON.stringify({ v: 1, dshSessionId: 'session-b', state: 'idle', event: 'agent_settled', at: Date.now() })}\n`, { mode: 0o600 })
  assert.equal(await readTerminalRunning(first), 'busy')
  assert.equal(await readTerminalRunning(second), 'idle')
  assert.notEqual(terminalRunningFile(first), terminalRunningFile(second))
})

test('native agents without a trusted source stay unknown; registered sources decide', async () => {
  const bridge = bridgeFor({ typeId: 'codex-tui' })
  assert.equal(await readTerminalRunning(bridge), 'unknown')

  const dispose = registerTerminalRunningSource('codex', () => 'busy')
  try {
    assert.equal(await readTerminalRunning(bridge), 'busy')
  } finally {
    dispose()
  }
  assert.equal(await readTerminalRunning(bridge), 'unknown')

  const throwing = registerTerminalRunningSource('codex', () => { throw new Error('native read failed') })
  try {
    assert.equal(await readTerminalRunning(bridge), 'unknown')
  } finally {
    throwing()
  }

  const aborted = registerTerminalRunningSource('codex', () => 'busy')
  try {
    assert.equal(await readTerminalRunning(bridge, { signal: AbortSignal.abort() }), 'unknown')
  } finally {
    aborted()
  }

  assert.throws(() => registerTerminalRunningSource('', () => 'busy'), TypeError)
  assert.throws(() => registerTerminalRunningSource('codex', undefined), TypeError)
})

test('marker writes are atomic, private, and leave no temporary file behind', async () => {
  const bridge = bridgeFor()
  const spec = terminalRunningSpec(bridge, bridge.type, bridge.cwd)
  bridge.pty.runningToken = spec.token
  const restore = useStatusEnv(spec.file, bridge.sessionId, spec.token)
  try {
    const { handlers, pi } = fakePi()
    await statusExtension(pi)
    await handlers.get('agent_start')({}, {})
    const path = terminalRunningFile(bridge)
    const mode = statSync(path).mode & 0o777
    assert.equal(mode, 0o600)
    const directoryMode = statSync(dirname(path)).mode & 0o777
    assert.equal(directoryMode, 0o700)
    const entries = readdirSync(dirname(path))
    assert.deepEqual(entries.filter(name => name.includes('.tmp-')), [])
    assert.equal(entries.includes('session-a.json'), true)
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).v, 1)
  } finally {
    restore()
  }
})
