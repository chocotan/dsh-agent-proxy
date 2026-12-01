import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createExternalJobs } from '../src/external-jobs.js'
import { nativeBackgroundDirectory, extractNativeBackground, createNativeBackgroundObserver } from '../src/pi-native-background.js'

function registry() {
  const records = new Map(), notices = []
  let sequence = 0
  return {
    records, notices, attachController: () => () => {},
    start(spec) {
      const id = `bash-${++sequence}`, record = { spec, waiters: [], status: 'running' }
      records.set(id, record)
      record.hooks = spec.run({ updateProgress() {}, append() {} })
      record.hooks.done.then(outcome => {
        record.status = outcome.status
        const awaited = record.waiters.length > 0
        for (const resolve of record.waiters) resolve({ id, ...outcome })
        record.waiters = []
        if (!awaited) notices.push(spec.owner)
      })
      return id
    },
    wait(id) { return new Promise(resolve => records.get(id).waiters.push(resolve)) },
    kill(id, caller) { assert.equal(records.get(id).spec.owner, caller); records.get(id).hooks.cancel() },
  }
}
function fixture() {
 const root = mkdtempSync(join(tmpdir(), 'pie-native-bg-')), jobs = registry()
 const bridge = { sessionId: 'dsh-owner', cwd: root, type: { id: 'pie', env: { PIE_CODING_AGENT_DIR: join(root, 'agent') } }, acp: { sessionId: 'exact-native-id' }, ctx: { get: key => key === 'jobs' ? jobs : undefined } }
 const dir = join(nativeBackgroundDirectory(bridge), 'shell-AbCd12');mkdirSync(dir, { recursive: true })
 const task = { id: 'b12345678', name: 'build', description: 'Owned build', command: 'opaque never executed', cwd: root, status: 'completed', outputPath: join(dir, 'b12345678.output'), pid: 99999999, exitCode: 0 }
 writeFileSync(task.outputPath, 'native output\n')
 return { root, bridge, task, jobs, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
const entry = task => ({ type: 'custom_message', customType: 'background-task-notification', details: task })

test('actual pie completion details resolve only in the exact native task output namespace', () => {
 const f = fixture()
 try {
  const details = extractNativeBackground(entry(f.task), f.bridge)
  assert.equal(details.externalId, f.task.id);assert.equal(details.outputFile, f.task.outputPath)
  assert.equal(extractNativeBackground(entry({ ...f.task, cwd: '/other-project' }), f.bridge), undefined)
  assert.equal(extractNativeBackground(entry({ ...f.task, outputPath: join(f.root, 'other.output') }), f.bridge), undefined)
  const sibling = { ...f.bridge, acp: { sessionId: 'another-native-id' } }
  assert.equal(extractNativeBackground(entry(f.task), sibling), undefined)
  assert.equal(extractNativeBackground({ ...entry(f.task), type: 'message' }, f.bridge), undefined)
 } finally { f.cleanup() }
})

test('historical completed jobs retain native output and settle through a live collector without notifying parent', async () => {
 const f = fixture(), observer = createNativeBackgroundObserver(f.bridge)
 try {
  const id = observer.observe(entry(f.task), { replay: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.jobs.records.get(id).status, 'completed')
  assert.equal(f.jobs.records.get(id).spec.owner, 'dsh-owner')
  assert.equal(f.jobs.records.get(id).spec.output[0].read(0).text, 'native output\n')
  assert.deepEqual(f.jobs.notices, [])
  observer.observe(entry(f.task), { replay: true });assert.equal(f.jobs.records.size, 1)
 } finally { await f.bridge.externalJobs?.dispose(); f.cleanup() }
})

test('new native completion notifies its exact parent once while running replay conveys no PID ownership', async () => {
 const f = fixture(), observer = createNativeBackgroundObserver(f.bridge)
 try {
  assert.equal(observer.observe(entry({ ...f.task, status: 'running' }), { replay: true }), undefined)
  const id = observer.observe(entry(f.task))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.jobs.records.get(id).status, 'completed')
  assert.deepEqual(f.jobs.notices, ['dsh-owner'])
  observer.observe(entry(f.task));assert.equal(f.jobs.records.size, 1)
 } finally { await f.bridge.externalJobs?.dispose(); f.cleanup() }
})

test('existing live bg_run job is updated rather than duplicated or silenced by replay', async () => {
 const f = fixture()
 try {
  f.bridge.externalJobs = createExternalJobs({ ctx: f.bridge.ctx, owner: f.bridge.sessionId })
  const id = f.bridge.externalJobs.register({ externalId: f.task.id, cwd: f.root, status: 'running', outputFile: f.task.outputPath })
  const observer = createNativeBackgroundObserver(f.bridge)
  assert.equal(observer.observe(entry(f.task), { replay: true }), id)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.jobs.records.size, 1);assert.deepEqual(f.jobs.notices, ['dsh-owner'])
 } finally { await f.bridge.externalJobs?.dispose(); f.cleanup() }
})
