import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BindingStore, CatalogStore } from '../src/store.js'

test('catalog snapshots are available before spawning an ACP process after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-proxy-store-'))
  try {
    const file = join(dir, 'catalog.json')
    const snapshot = { models: [{ id: 'provider/model', name: 'Real model' }], currentModelId: 'provider/model' }
    new CatalogStore(() => {}, file).set('pi', snapshot)
    const restarted = new CatalogStore(() => {}, file).load()
    assert.equal(restarted.get('pi').currentModelId, 'provider/model')
    assert.equal(restarted.all().pi.models[0].name, 'Real model')
    assert.equal(statSync(file).mode & 0o777, 0o600)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a second Host refreshes durable native bindings instead of erasing the first Host updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-proxy-store-'))
  try {
    const file = join(dir, 'sessions.json')
    const a = new BindingStore(() => {}, file).load(), b = new BindingStore(() => {}, file).load()
    a.set('session-a', { ptySessionId: 'exact-a' })
    b.set('session-b', { ptySessionId: 'exact-b' })
    assert.equal(a.get('session-b').ptySessionId, 'exact-b')
    assert.equal(b.get('session-a').ptySessionId, 'exact-a')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
