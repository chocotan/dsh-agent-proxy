import test from 'node:test'
import assert from 'node:assert/strict'
import { terminalActivitySnapshot } from '../src/terminal-activity.js'

test('a terminal marker follows real busy/idle command activity and clears on exit', async () => {
  let state = 'idle'
  const terminal = { id: 'pty-1', info: { state: 'running' } }
  const bridge = { type: { id: 'shell-tui', transport: 'pty' }, pty: { terminal } }
  const registry = { bridges: new Map([['session-1', bridge]]) }
  const ctx = { agents: { get: () => ({ id: 'session-1' }) }, get: key => key === 'terminalController' ? { inspectActivity: async () => state } : undefined }
  assert.equal((await terminalActivitySnapshot(ctx, registry))[0].running, false)
  state = 'busy'
  assert.equal((await terminalActivitySnapshot(ctx, registry))[0].running, true)
  state = 'idle'
  assert.equal((await terminalActivitySnapshot(ctx, registry))[0].running, false)
  terminal.info.state = 'exited'
  state = 'busy'
  assert.equal((await terminalActivitySnapshot(ctx, registry))[0].running, false)
})
test('archived and ACP sessions never receive terminal running indicators', async () => {
  const registry = { bridges: new Map([
    ['archived', { type: { transport: 'pty' }, pty: { opening: Promise.resolve() } }],
    ['chat', { type: { transport: 'acp' } }],
    ['starting', { type: { transport: 'pty' }, pty: { opening: Promise.resolve() } }],
  ]) }
  const ctx = { agents: { get() {} }, get: key => key === 'workspaceRegistry' ? { archivedSessionIds: ['archived'] } : undefined }
  assert.deepEqual(await terminalActivitySnapshot(ctx, registry), [{ sessionId: 'starting', activity: 'busy', running: true }])
})
