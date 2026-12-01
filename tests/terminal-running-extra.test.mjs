import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createExtraTerminalRunningReaders, createNativeTurnTailReader, nativeTurnActivity, registerExtraTerminalRunningSources } from '../src/terminal-running-extra.js'
import { kimiWorkspaceKey } from '../src/terminal-titles.js'

const ID = '01a2169d-be97-7891-8c5f-852a60a63612'
const KIMI = 'session_11111111-2222-4333-8444-555555555555'
const cwd = '/project'
function fixture(agent, home, id = agent === 'kimi' ? KIMI : ID) {
  const record = { ptySessionId: id, ptyCwd: cwd, ptyType: `${agent}-tui` }
  const bridge = { sessionId: `dsh-${agent}`, cwd, type: { id: record.ptyType, env: { CODEX_HOME: home, KIMI_CODE_HOME: home } }, store: { get: () => record } }
  return { bridge, record }
}
function scoped(fn) { const dir = mkdtempSync(join(tmpdir(), 'dsh-running-extra-')); return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true })) }
function jsonl(...entries) { return entries.map(entry => JSON.stringify(entry) + '\n').join('') }
function codexFile(root, id = ID, folderCwd = cwd) {
  const ms = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
  const day = new Date(ms).toISOString().slice(0, 10).split('-')
  const folder = join(root, 'sessions', ...day); mkdirSync(folder, { recursive: true })
  const path = join(folder, `rollout-time-${id}.jsonl`)
  writeFileSync(path, jsonl({ type: 'session_meta', payload: { id, cwd: folderCwd } }))
  return path
}
function kimiFile(root, id = KIMI, metadata = {}) {
  const folder = join(root, 'sessions', kimiWorkspaceKey(cwd), id)
  mkdirSync(join(folder, 'agents', 'main'), { recursive: true })
  writeFileSync(join(folder, 'state.json'), JSON.stringify({ id, cwd, ...metadata }))
  const path = join(folder, 'agents', 'main', 'wire.jsonl')
  writeFileSync(path, jsonl({ type: 'metadata', protocol_version: '1.5' }))
  return path
}
const codexStart = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }
const codexEnd = { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }

test('only explicit native turn events report activity; model words and process state do not', () => {
  assert.equal(nativeTurnActivity('codex', codexStart), 'busy')
  assert.equal(nativeTurnActivity('codex', codexEnd), 'idle')
  assert.equal(nativeTurnActivity('codex', { type: 'response_item', payload: { content: 'task_started' } }), undefined)
  assert.equal(nativeTurnActivity('kimi', { type: 'turn.prompt', agentId: 'main' }), 'busy')
  assert.equal(nativeTurnActivity('kimi', { type: 'turn.prompt', agentId: 'child-agent' }), undefined)
  assert.equal(nativeTurnActivity('kimi', { type: 'context.append_loop_event', agentId: 'main', event: { type: 'step.begin' } }), 'busy')
  assert.equal(nativeTurnActivity('kimi', { type: 'context.append_loop_event', agentId: 'main', event: { type: 'tool.result' } }), undefined)
  for (const reason of ['completed', 'cancelled', 'failed', 'blocked']) assert.equal(nativeTurnActivity('kimi', { type: 'turn.ended', agentId: 'main', reason }), 'idle')
})

test('Codex exact rollout starts busy and settles on task_complete or turn_aborted', () => scoped(async root => {
  const path = codexFile(root), { bridge } = fixture('codex', root)
  const readers = createExtraTerminalRunningReaders()
  assert.equal(await readers.codex(bridge), 'unknown')
  appendFileSync(path, jsonl(codexStart)); assert.equal(await readers.codex(bridge), 'busy')
  appendFileSync(path, jsonl(codexEnd)); assert.equal(await readers.codex(bridge), 'idle')
  appendFileSync(path, jsonl(codexStart)); assert.equal(await readers.codex(bridge), 'busy')
  appendFileSync(path, jsonl({ type: 'event_msg', payload: { type: 'turn_aborted' } })); assert.equal(await readers.codex(bridge), 'idle')
}))

test('Codex refuses wrong project metadata and never chooses another recent rollout', () => scoped(async root => {
  const path = codexFile(root, ID, '/other-project')
  appendFileSync(path, jsonl(codexStart))
  const { bridge } = fixture('codex', root)
  assert.equal(await createExtraTerminalRunningReaders().codex(bridge), 'unknown')
  const another = ID.replace(/12$/, '13'); codexFile(root, another)
  const missing = fixture('codex', root, ID.replace(/12$/, '14'))
  assert.equal(await createExtraTerminalRunningReaders().codex(missing.bridge), 'unknown')
}))

test('Codex exact SQLite thread lookup fences native ID and cwd before reading its rollout', () => scoped(async root => {
  const { DatabaseSync } = await import('node:sqlite')
  const path = codexFile(root), { bridge } = fixture('codex', root)
  appendFileSync(path, jsonl(codexStart))
  const db = new DatabaseSync(join(root, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT)')
  db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ID, cwd, path)
  db.close()
  assert.equal(await createExtraTerminalRunningReaders().codex(bridge), 'busy')
}))

test('Kimi uses durable main-agent prompt and end events from its exact session', () => scoped(async root => {
  const path = kimiFile(root), { bridge } = fixture('kimi', root)
  const readers = createExtraTerminalRunningReaders()
  assert.equal(await readers.kimi(bridge), 'unknown')
  appendFileSync(path, jsonl({ type: 'turn.prompt', agentId: 'main', time: Date.now() }))
  assert.equal(await readers.kimi(bridge), 'busy')
  appendFileSync(path, jsonl({ type: 'turn.ended', agentId: 'main', reason: 'completed', time: Date.now() }))
  assert.equal(await readers.kimi(bridge), 'idle')
  appendFileSync(path, jsonl({ type: 'turn.prompt', agentId: 'child', time: Date.now() }))
  assert.equal(await readers.kimi(bridge), 'idle')
}))

test('Kimi rejects metadata for a different ID or cwd and archive state', () => scoped(async root => {
  const { bridge, record } = fixture('kimi', root)
  for (const metadata of [{ id: 'session_wrong' }, { cwd: '/other' }, { archived: true }]) {
    const path = kimiFile(root, KIMI, metadata)
    appendFileSync(path, jsonl({ type: 'turn.prompt', agentId: 'main' }))
    assert.equal(await createExtraTerminalRunningReaders().kimi(bridge), 'unknown')
  }
  record.ptySuspended = true
  assert.equal(await createExtraTerminalRunningReaders().kimi(bridge), 'unknown')
}))

test('unchanged stale busy evidence becomes unknown without forging idle', () => scoped(async root => {
  const path = codexFile(root), { bridge } = fixture('codex', root)
  appendFileSync(path, jsonl(codexStart))
  const old = Date.now() - 20 * 60 * 1000; utimesSync(path, old / 1000, old / 1000)
  const readers = createExtraTerminalRunningReaders()
  assert.equal(await readers.codex(bridge), 'unknown')
  appendFileSync(path, jsonl({ type: 'event_msg', payload: { type: 'token_count' } }))
  assert.equal(await readers.codex(bridge), 'busy')
}))

test('incremental tails handle split UTF-8/JSON, resets and corruption without retaining transcripts', () => scoped(async root => {
  const path = join(root, 'wire.jsonl'), bridge = {}
  const read = createNativeTurnTailReader()
  writeFileSync(path, jsonl(codexStart)); assert.equal(await read(bridge, path, 'codex'), 'busy')
  const end = Buffer.from(JSON.stringify({ ...codexEnd, text: '结束' }) + '\n')
  const split = end.indexOf(Buffer.from('结束')) + 1
  appendFileSync(path, end.subarray(0, split)); assert.equal(await read(bridge, path, 'codex'), 'busy')
  appendFileSync(path, end.subarray(split)); assert.equal(await read(bridge, path, 'codex'), 'idle')
  appendFileSync(path, 'invalid json\n'); assert.equal(await read(bridge, path, 'codex'), 'unknown')
  writeFileSync(path, jsonl(codexStart)); assert.equal(await read(bridge, path, 'codex'), 'busy')
}))

test('initial tail is bounded and does not claim busy if the only start is outside retained bytes', () => scoped(async root => {
  const path = join(root, 'rollout.jsonl'), read = createNativeTurnTailReader()
  writeFileSync(path, jsonl(codexStart) + jsonl({ type: 'response_item', output: 'x'.repeat(160 * 1024) }))
  assert.equal(await read({}, path, 'codex'), 'unknown')
  appendFileSync(path, jsonl(codexEnd)); assert.equal(await read({}, path, 'codex'), 'idle')
}))

test('native readers isolate bridges, missing bindings, aborts and unsupported agents', () => scoped(async root => {
  const path = codexFile(root); appendFileSync(path, jsonl(codexStart))
  const { bridge, record } = fixture('codex', root), readers = createExtraTerminalRunningReaders()
  assert.equal(await readers.codex(bridge), 'busy')
  assert.equal(await readers.codex({ ...bridge, cwd: '/other' }), 'unknown')
  assert.equal(await readers.codex(bridge, { signal: AbortSignal.abort() }), 'unknown')
  record.ptySessionId = undefined; assert.equal(await readers.codex(bridge), 'unknown')
  assert.equal(readers.claude, undefined); assert.equal(readers.agy, undefined); assert.equal(readers.opencode, undefined)
}))

test('a new PTY ignores unfinished busy evidence from an older launch but preserves old idle', () => scoped(async root => {
  const path = join(root, 'wire.jsonl'), startedAt = Date.now(), bridge = { pty: { startedAt } }
  const read = createNativeTurnTailReader()
  writeFileSync(path, jsonl({ ...codexStart, timestamp: new Date(startedAt - 10000).toISOString() }))
  assert.equal(await read(bridge, path, 'codex'), 'unknown')
  appendFileSync(path, jsonl({ ...codexEnd, timestamp: new Date(startedAt - 9000).toISOString() }))
  assert.equal(await read(bridge, path, 'codex'), 'idle')
  appendFileSync(path, jsonl({ ...codexStart, timestamp: new Date(startedAt + 1).toISOString() }))
  assert.equal(await read(bridge, path, 'codex'), 'busy')
  bridge.pty.startedAt = startedAt + 100
  assert.equal(await read(bridge, path, 'codex'), 'unknown')
  appendFileSync(path, jsonl({ ...codexStart }))
  assert.equal(await read(bridge, path, 'codex'), 'unknown')
}))

test('registrar owns only verified sources and disposes both symmetrically', () => {
  const added = [], removed = []
  const dispose = registerExtraTerminalRunningSources((name, reader) => { added.push([name, typeof reader]); return () => removed.push(name) })
  assert.deepEqual(added, [['codex', 'function'], ['kimi', 'function']])
  dispose(); assert.deepEqual(removed, ['kimi', 'codex'])
})
