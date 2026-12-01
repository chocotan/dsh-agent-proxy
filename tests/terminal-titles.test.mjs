import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { normalizeTerminalTitle, usableNativeTitle, setTerminalTitle, nativeJsonlTitle, readNativeTerminalTitle, kimiWorkspaceKey, registerTerminalTitles } from '../src/terminal-titles.js'

const UUID = '12345678-1234-4234-8234-123456789abc'
const CWD = '/workspace/project'
function fixture(source = { kind: 'fallback' }) {
  const events = [{ type: 'session/title', data: { title: 'pi', source } }]
  let flushes = 0
  const session = { get seq() { return events.length }, append(type, data) { events.push({ type, data }) } }
  const terminal = { id: 'pty-title', info: { state: 'running' } }
  const type = { id: 'pi-tui', transport: 'pty', env: {} }
  const agent = { id: 'session-title', session, async runMaintenance(fn) { return fn() } }
  let record = { ptyType: type.id, ptyCwd: CWD, ptySessionId: UUID }
  const store = { get: () => record, set: (_id, value) => { record = { ...record, ...value } } }
  const bridge = { sessionId: agent.id, type, cwd: CWD, pty: { terminal }, store }
  const registry = { bridges: new Map([[agent.id, bridge]]) }
  const ctx = { agents: { get: id => id === agent.id ? agent : undefined }, sessions: { async flush(value) { assert.equal(value, session); flushes++ } }, get: key => key === 'sessionTitle' ? { get: () => events.filter(e => e.type === 'session/title').at(-1)?.data } : undefined }
  return { ctx, registry, agent, events, terminal, bridge, store, flushes: () => flushes }
}
function metadataFixture(agent, run) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-terminal-title-'))
  const f = fixture()
  f.bridge.type = { id: `${agent}-tui`, transport: 'pty', env: {} }
  f.store.set(f.agent.id, { ptyType: f.bridge.type.id })
  return Promise.resolve().then(() => run({ ...f, home })).finally(() => {
    // home is the exact directory this test allocated above; remove only it.
    assert.equal(resolve(home).startsWith(resolve(tmpdir()) + '/dsh-terminal-title-'), true)
    rmSync(home, { recursive: true, force: true })
  })
}
function json(path, value) { mkdirSync(resolve(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value)) }

test('terminal title normalization removes controls/ANSI/bidi and caps Unicode characters', () => {
  assert.equal(normalizeTerminalTitle('\u001b[31mFix\u001b[0m\n Bug\u0000\u202e'), 'Fix Bug')
  assert.equal(normalizeTerminalTitle(' \u0000\u001b[0m '), undefined)
  assert.equal(Array.from(normalizeTerminalTitle('中😀'.repeat(100))).length, 160)
})

test('fallback title is replaced once with a durable provider title under maintenance', async () => {
  const f = fixture()
  assert.deepEqual(await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'Repair parser'), { applied: true })
  assert.deepEqual(f.events.at(-1).data, { title: 'Repair parser', messageSeqs: [], source: { kind: 'provider', provider: 'agent-proxy-terminal' } })
  assert.equal(f.flushes(), 1)
  assert.deepEqual(await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'Repair parser'), { applied: false, reason: 'unchanged' })
  assert.equal(f.events.length, 2)
  assert.equal(f.flushes(), 1)
})

test('an explicit user title is pinned, including an old default with user ownership', async () => {
  const f = fixture({ kind: 'user' })
  assert.deepEqual(await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'New native title'), { applied: false, reason: 'manual' })
  assert.equal(f.events.length, 1)
})

test('a user rename racing queued maintenance wins', async () => {
  const f = fixture()
  f.agent.runMaintenance = async fn => {
    f.events.push({ type: 'session/title', data: { title: 'My own name', source: { kind: 'user' } } })
    return fn()
  }
  const result = await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'Native name')
  assert.equal(result.reason, 'manual')
  assert.equal(f.events.at(-1).data.title, 'My own name')
  assert.equal(f.flushes(), 0)
})

test('stale terminal identity and archived sessions cannot update the left title', async () => {
  const f = fixture()
  assert.equal((await setTerminalTitle(f.ctx, f.registry, f.agent.id, 'another-terminal', 'Native name')).reason, 'unavailable')
  f.ctx.get = key => key === 'workspaceRegistry' ? { archivedSessionIds: [f.agent.id] } : key === 'sessionTitle' ? { get: () => f.events.at(-1)?.data } : undefined
  assert.equal((await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'Native name')).reason, 'unavailable')
  assert.equal(f.events.length, 1)
})

test('exact native metadata takes priority over generic OSC activity labels', async () => {
  const f = fixture()
  await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'Actual CLI session', { origin: 'metadata' })
  assert.equal((await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'bash')).reason, 'metadata')
  assert.equal(f.events.at(-1).data.title, 'Actual CLI session')
  const current = { id: 'pty-next', info: { state: 'running' } }
  f.bridge.pty.terminal = current
  assert.equal((await setTerminalTitle(f.ctx, f.registry, f.agent.id, current.id, 'New terminal title')).applied, true)
})

test('pi/pie use only exact native header identity and session_info.name', async () => {
  const header = { type: 'session', id: UUID, cwd: CWD }
  const entries = [{ type: 'message', message: { content: 'Do not derive this prompt' } }, { type: 'session_info', name: 'Saved pi title' }]
  assert.equal(nativeJsonlTitle('pi', UUID, CWD, header, entries), 'Saved pi title')
  assert.equal(nativeJsonlTitle('pie', UUID, '/other', header, entries), undefined)
  assert.equal(nativeJsonlTitle('pi', UUID, CWD, { ...header, id: 'foreign' }, entries), undefined)
  assert.equal(nativeJsonlTitle('pi', UUID, CWD, header, entries.slice(0, 1)), undefined)
})

test('pi/pie read the matching ID file and never use the latest unrelated session', async () => {
  await metadataFixture('pie', async f => {
    const dir = join(f.home, '.pie', 'sessions', '--workspace-project--')
    mkdirSync(dir, { recursive: true })
    const own = [{ type: 'session', id: UUID, cwd: CWD }, { type: 'session_info', name: 'Native pie task' }]
    writeFileSync(join(dir, `2026-12-01_${UUID}.jsonl`), own.map(v => JSON.stringify(v)).join('\n'))
    writeFileSync(join(dir, '2026-12-02_ffffffff-ffff-4fff-8fff-ffffffffffff.jsonl'), JSON.stringify({ type: 'session_info', name: 'Unrelated newest title' }))
    assert.equal(await readNativeTerminalTitle(f.bridge, f.bridge.type, { home: f.home }), 'Native pie task')
    own.push({ type: 'session_info', name: 'Renamed inside pie' })
    writeFileSync(join(dir, `2026-12-01_${UUID}.jsonl`), own.map(v => JSON.stringify(v)).join('\n'))
    assert.equal(await readNativeTerminalTitle(f.bridge, f.bridge.type, { home: f.home }), 'Renamed inside pie')
  })
})

test('Kimi reads an exact session metadata path with ID and project checks', async () => {
  await metadataFixture('kimi', async f => {
    const id = `session_${UUID}`
    f.store.set(f.agent.id, { ptySessionId: id })
    assert.equal(kimiWorkspaceKey('/home/developer/projects/example'), 'wd_example_ed40d7c14991')
    const path = join(f.home, '.kimi-code', 'sessions', kimiWorkspaceKey(CWD), id, 'state.json')
    json(path, { id, cwd: CWD, title: 'Kimi explicit session title' })
    assert.equal(await readNativeTerminalTitle(f.bridge, f.bridge.type, { home: f.home }), 'Kimi explicit session title')
    json(path, { id, cwd: '/different-project', title: 'Wrong project title' })
    assert.equal(await readNativeTerminalTitle(f.bridge, f.bridge.type, { home: f.home }), undefined)
  })
})

test('OpenCode metadata uses exact session id and leaves the native database unchanged', async () => {
  await metadataFixture('opencode', async f => {
    const id = 'ses_1234567890abcdef1234567890'
    f.store.set(f.agent.id, { ptySessionId: id })
    const root = join(f.home, '.local', 'share', 'opencode')
    mkdirSync(root, { recursive: true })
    const path = join(root, 'opencode.db')
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE session(id TEXT PRIMARY KEY, title TEXT, directory TEXT)')
    db.prepare('INSERT INTO session VALUES(?,?,?)').run(id, 'OpenCode native name', CWD)
    db.prepare('INSERT INTO session VALUES(?,?,?)').run('ses_unrelated_newest', 'Never use this title', CWD)
    db.close()
    assert.equal(await readNativeTerminalTitle(f.bridge, f.bridge.type, { home: f.home }), 'OpenCode native name')
    const check = new DatabaseSync(path, { readOnly: true })
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM session').get().n, 2)
    check.close()
  })
})

test('Codex and agy query exact metadata titles with project fencing', async () => {
  for (const name of ['codex', 'agy']) await metadataFixture(name, async f => {
    const root = name === 'codex' ? join(f.home, '.codex') : join(f.home, '.gemini', 'antigravity-cli')
    mkdirSync(root, { recursive: true })
    const db = new DatabaseSync(join(root, name === 'codex' ? 'state_5.sqlite' : 'conversation_summaries.db'))
    if (name === 'codex') {
      db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,cwd TEXT)')
      db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(UUID, 'Explicit rename', 'Generated Codex title', CWD)
    } else {
      db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT)')
      db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)').run(UUID, 'Agy native session title', JSON.stringify(['file:///workspace/project']))
    }
    db.close()
    assert.equal(await readNativeTerminalTitle(f.bridge, f.bridge.type, { home: f.home }), name === 'codex' ? 'Explicit rename' : 'Agy native session title')
  })
})

test('title registration owns and drains its polling lifetime', async () => {
  const f = fixture()
  const effects = []
  const scope = { ...f.ctx, effect(fn) { const dispose = fn(); effects.push(dispose) } }
  registerTerminalTitles({ inject(_keys, fn) { return fn(scope) } }, { registry: f.registry, pollMs: 10000 })
  for (const dispose of effects) await dispose()
  assert.equal(f.events.length, 1)
})

test('missing ownership service refuses automatic changes rather than guessing a manual title', async () => {
  const f = fixture()
  f.ctx.get = () => undefined
  assert.equal((await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'Native title')).reason, 'unavailable')
  assert.equal(f.events.length, 1)
})

test('unchanged session sequences reuse the public title snapshot', async () => {
  const f = fixture()
  let reads = 0
  f.ctx.get = key => key === 'sessionTitle' ? { get: () => { reads++; return f.events.at(-1)?.data } } : undefined
  for (let i = 0; i < 10; i++) await setTerminalTitle(f.ctx, f.registry, f.agent.id, f.terminal.id, 'pi')
  assert.equal(reads, 1)
  assert.equal(f.events.length, 1)
})

test('native timestamp placeholders never replace meaningful terminal labels', () => {
  for (const name of ['New session', 'New session - 2026-12-01T12:00:00.000Z', 'New conversation', 'Untitled']) assert.equal(usableNativeTitle(name), undefined)
  assert.equal(usableNativeTitle('Repair session title handling'), 'Repair session title handling')
})
