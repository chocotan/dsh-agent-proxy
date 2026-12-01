import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { ptyTransport } from '../src/transports/pty.js'
import { registerTerminalApi } from '../src/terminal-api.js'

function fixture() {
  const events = []
  let selection
  const terminal = {
    id: 'pty-1', info: { state: 'running', cwd: '/workspace/project' },
    writes: [], read: () => ({ text: 'project $ ' }),
    async write(data) { this.writes.push(data) }, async close() {},
  }
  const agent = {
    id: 'session-1', status: 'idle',
    session: { header: { cwd: '/workspace/project' }, events,
      append(type, data) { events.push({ type, data }) }, async flush() {} },
    model: { current: () => selection, select(next) { selection = next } },
    async runMaintenance(fn) { return fn() },
  }
  const type = { id: 'pi-tui', transport: 'pty', command: 'pi', args: [], title: 'pi（终端）', env: { TEST: 'yes' } }
  let opened = 0
  const controller = { async openForAgent(owner, req) {
    opened++; assert.equal(owner, agent); assert.equal(req.cwd, '/workspace/project');
    assert.equal(req.env.TEST, type.env.TEST)
    if (type.id === 'pi-tui') {
      assert.equal(req.env.DSH_AGENT_PROXY_TERMINAL_SESSION, agent.id)
      assert.match(req.env.DSH_AGENT_PROXY_TERMINAL_LAUNCH_TOKEN, /^[0-9a-f-]{36}$/)
    }
    return terminal
  } }
  const ctx = {
    sessions: { async flush() {} },
    agents: { get: id => id === agent.id ? agent : undefined, turnBoundaryOf: () => ({ lastTurn: events.filter(e => e.type === 'turn/start').length }) },
    get(key) { return { terminalController: controller, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/workspace/project' }) }, workingDirectory: { get: () => '/workspace/project' } }[key] },
  }
  const bridge = { ctx, sessionId: agent.id, cwd: '/workspace/project', log() {} }
  return { ctx, type, bridge, agent, terminal, opened: () => opened, controller }
}

test('terminal initialization is idempotent and uses the workspace cwd and env', async () => {
  const f = fixture()
  const options = { bridge: f.bridge, type: f.type, cwd: f.bridge.cwd, log() {} }
  const [a, b] = await Promise.all([ptyTransport.prepare(options), ptyTransport.prepare(options)])
  assert.equal(a, b)
  assert.equal(f.opened(), 1)
  assert.equal(f.terminal.writes.length, 1)
  assert.match(f.terminal.writes[0], /^'pi' /)
  assert.match(f.terminal.writes[0], /terminal-status-extension\.mjs/)
  assert.ok(f.terminal.writes[0].endsWith('\r'))
})

test('a plain terminal opens the workspace shell without starting a CLI and can reopen after archival', async () => {
  const f = fixture()
  f.type.id = 'shell-tui'; f.type.title = '终端'; f.type.command = undefined
  f.controller.close = async () => {}
  let saved = {}
  f.bridge.store = { get: () => saved, set: (_id, patch) => { saved = { ...saved, ...patch } } }
  const options = { bridge: f.bridge, type: f.type, cwd: f.bridge.cwd, log() {} }
  await ptyTransport.prepare(options)
  assert.deepEqual(f.terminal.writes, [])
  assert.equal(saved.ptyType, 'shell-tui')
  assert.equal(saved.ptyCwd, '/workspace/project')
  await ptyTransport.dispose(f.bridge)
  await ptyTransport.prepare(options)
  assert.equal(f.opened(), 2)
  assert.deepEqual(f.terminal.writes, [])
})

test('terminal startup failures are reported and a subsequent retry is possible', async () => {
  const f = fixture(); let attempts = 0
  f.controller.openForAgent = async () => { if (++attempts === 1) throw new Error('spawn failed'); return f.terminal }
  const options = { bridge: f.bridge, type: f.type, cwd: f.bridge.cwd, log() {} }
  await assert.rejects(ptyTransport.prepare(options), /spawn failed/)
  assert.equal((await ptyTransport.prepare(options)).id, 'pty-1')
})

async function apiRequest(f, body, auth = true, method = 'POST') {
  let route
  const apiCtx = { ...f.ctx, connection: { admit: () => auth ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } }, webServer: { register(r) { route = r; return () => {} } }, effect: fn => fn() }
  registerTerminalApi({ inject: (_keys, fn) => fn(apiCtx) }, {
    registry: { bridges: new Map(), bridgeFor: () => f.bridge }, types: { get: id => id === f.type.id ? f.type : undefined }, provider: 'agent-proxy', log() {},
  })
  const req = Readable.from(method === 'POST' ? [JSON.stringify(body)] : [])
  req.url = method === 'GET' ? '/api/agent-proxy/terminal?sessionId=session-1' : '/api/agent-proxy/terminal'
  req.method = method; req.headers = {}
  let status, result
  const res = { writeHead(n) { status = n }, end(text) { result = JSON.parse(text) } }
  await route.handler(req, res)
  return { status, result }
}

test('creation commits a named nonblank workspace terminal without chat messages', async () => {
  const f = fixture()
  const response = await apiRequest(f, { sessionId: f.agent.id, typeId: f.type.id })
  assert.equal(response.status, 200)
  assert.equal(response.result.terminalId, 'pty-1')
  assert.equal(response.result.cwd, '/workspace/project')
  assert.deepEqual(f.agent.session.events.map(e => e.type), ['session/title', 'turn/start', 'turn/end'])
  assert.equal(f.agent.model.current().model, 'pi-tui')
})

test('terminal endpoint fails closed for anonymous requests and invalid types', async () => {
  const f = fixture()
  assert.equal((await apiRequest(f, { sessionId: f.agent.id, typeId: f.type.id }, false)).status, 401)
  assert.equal((await apiRequest(f, { sessionId: f.agent.id, typeId: 'shell; rm' })).status, 400)
  assert.equal(f.opened(), 0)
})

test('an existing conversation is not silently converted and hidden', async () => {
  const f = fixture(); f.agent.session.events.push({ type: 'turn/start', data: { turn: 1 } })
  const response = await apiRequest(f, { sessionId: f.agent.id, typeId: f.type.id })
  assert.equal(response.status, 409)
  assert.equal(f.opened(), 0)
})
