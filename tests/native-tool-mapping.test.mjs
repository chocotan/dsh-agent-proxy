import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { toolOutputText, nativeToolCall, prepareNativeToolReport, createShadowDefinition, NATIVE_SHADOW_NAMES, backgroundDetails } from '../src/tools.js'
import { createExternalJobs, externalFileSource } from '../src/external-jobs.js'

const native = new Set(NATIVE_SHADOW_NAMES)
const result = { content: [{ type: 'text', text: 'worker output' }], details: { jobId: 'bg-17', pid: 121212, status: 'running', outputFile: '/tmp/bg-17.output', cwd: '/workspace' } }

function fakeJobs() {
  const records = []; let attached = 0
  return {
    records,
    attachController() { attached++; return () => { attached-- } },
    get attached() { return attached },
    start(spec) {
      const id = `bash-test-${records.length + 1}`
      const record = { id, spec, chunks: [], progress: undefined, outcome: undefined }
      record.hooks = spec.run({ id, append: text => record.chunks.push(text), updateProgress: text => { record.progress = text } })
      record.hooks.done.then(outcome => { record.outcome = outcome })
      records.push(record)
      return id
    },
    kill(id, caller, reason) {
      const record = records.find(entry => entry.id === id)
      assert.equal(caller, record.spec.owner)
      record.hooks.cancel(reason)
      return 'requested'
    },
  }
}
function deadline(promise, ms = 2500) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('test deadline')), ms) })]).finally(() => clearTimeout(timer))
}

// Credential-looking commands are opaque input data. Tests never execute them.
test('bg_run uses rawInput.command, not a nested JSON dump, and keeps credentials-looking strings opaque', () => {
  const command = 'printf "$TAVILY_API_KEY"'
  const call = { id: 'call_abc', title: 'bg_run', kind: 'other', rawInput: { command, cwd: '/workspace' }, rawOutput: result }
  const mapped = nativeToolCall(call, native)
  assert.equal(mapped.name, 'bash')
  assert.equal(mapped.args.command, command)
  assert.equal(mapped.args.workdir, '/workspace')
  assert.equal(mapped.args.run_in_background, true)
  assert.equal(mapped.args.callId, undefined)
  assert.equal(mapped.args.description, '运行后台命令')
})

test('content/details/rawOutput copies unwrap into one output text', () => {
  const nested = { content: [{ type: 'text', text: 'same output' }], details: { content: [{ type: 'text', text: 'same output' }] } }
  assert.equal(toolOutputText({ rawOutput: nested, content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(nested) } }] }), 'same output')
})

test('background metadata is discovered through serialized content/details wrappers', () => {
  const call = { title: 'bg_run', rawInput: { command: 'node worker.js' }, rawOutput: { content: [{ type: 'text', text: JSON.stringify(result) }], details: result } }
  assert.deepEqual(backgroundDetails(call, '/fallback'), { command: 'node worker.js', cwd: '/workspace', externalTool: 'bg_run', externalId: 'bg-17', outputFile: '/tmp/bg-17.output', pid: 121212, status: 'running' })
})

test('unknown tools and external subagent controls emit no fallback UI', () => {
  const bridge = { cwd: '/workspace', nativeTools: native, toolOutputs: new Map() }
  for (const title of ['some_unknown_tool', 'Agent', 'get_subagent_result']) {
    assert.equal(prepareNativeToolReport({ id: title, title, kind: 'other', rawInput: { task: 'Example task' } }, bridge), undefined)
  }
  assert.equal(bridge.toolOutputs.size, 0)
  assert.equal(bridge.externalToolDiagnostics.length, 3)
})

test('a native match is skipped if its report-only shadow was not registered', () => {
  assert.equal(nativeToolCall({ kind: 'execute', title: 'bg_run', rawInput: { command: 'echo no-repeat' } }, new Set(['read'])), undefined)
})

test('file and search tools retain the shipped DSH parameter names', () => {
  assert.deepEqual(nativeToolCall({ title: 'read', rawInput: { path: '/workspace/a.txt' } }, native), { name: 'read', args: { file_path: '/workspace/a.txt' } })
  assert.deepEqual(nativeToolCall({ title: 'glob', rawInput: { pattern: '*.js' } }, native), { name: 'glob', args: { pattern: '*.js' } })
  assert.deepEqual(nativeToolCall({ title: 'web_search', rawInput: { query: 'release notes' } }, native), { name: 'web_search', args: { query: 'release notes' } })
})

test('report-only shadow rejects missing or mismatched cache and cannot repeat the original command', async () => {
  const missing = createShadowDefinition('bash', () => undefined)
  await assert.rejects(missing.execute({ command: 'MUST_NOT_EXECUTE' }, { callId: 'x' }), /operation was not executed/)
  const mismatch = createShadowDefinition('bash', () => ({ name: 'read', output: 'no' }))
  await assert.rejects(mismatch.execute({}, { callId: 'x' }), /identity mismatch/)
  const report = createShadowDefinition('bash', () => ({ name: 'bash', output: 'cached output', meta: { cwd: '/workspace' } }))
  assert.deepEqual(await report.execute({ command: 'MUST_NOT_EXECUTE' }, { callId: 'x' }), { output: 'cached output', meta: { cwd: '/workspace' } })
})

test('output-file sources tail only new bytes and retain the native spill path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-external-output-'))
  try {
    const file = join(dir, 'task.log'); writeFileSync(file, 'first\n')
    const source = externalFileSource(file, dir)
    const one = source.read(0)
    assert.equal(one.text, 'first\n'); assert.equal(one.spillPath, file)
    appendFileSync(file, 'second\n')
    const two = source.read(one.nextOffset)
    assert.equal(two.text, 'second\n')
    assert.equal(two.nextOffset, Buffer.byteLength('first\nsecond\n'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('bg_run registers a real JobSpec linked to owner and root invocation instead of only a UI label', async () => {
  const jobs = fakeJobs(); const dir = mkdtempSync(join(tmpdir(), 'dsh-external-job-'))
  const file = join(dir, 'output.log'); writeFileSync(file, 'live output\n')
  const ctx = { get: key => key === 'jobs' ? jobs : undefined }
  const manager = createExternalJobs({ ctx, owner: 'owner-session', pollMs: 20 })
  try {
    const id = manager.register({ externalId: 'bg-1', command: 'opaque original command', cwd: dir, outputFile: file, status: 'running' }, { callId: 'call-1', rootCallId: 'root-1' })
    assert.equal(id, 'bash-test-1')
    assert.equal(jobs.records[0].spec.owner, 'owner-session')
    assert.deepEqual(jobs.records[0].spec.toolCall, { callId: 'call-1', rootCallId: 'root-1' })
    assert.equal(jobs.records[0].spec.kind, 'bash')
    assert.equal(jobs.records[0].spec.output[0].read(0).text, 'live output\n')
    assert.equal(manager.register({ externalId: 'bg-1', status: 'running' }, { callId: 'call-1', rootCallId: 'root-1' }), id)
    manager.update({ externalId: 'bg-1', status: 'completed', exitCode: 0 })
    assert.equal((await deadline(jobs.records[0].hooks.done)).status, 'completed')
  } finally { await manager.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('native shadow materializes a registry-owned background job id at tool execution', async () => {
  const jobs = fakeJobs(); const ctx = { get: () => jobs }
  const bridge = { ctx, cwd: '/workspace', sessionId: 'owner-session', log() {}, nativeTools: native, toolOutputs: new Map() }
  const call = { id: 'external-call', title: 'bg_run', kind: 'other', rawInput: { command: 'opaque command' }, rawOutput: { details: { id: 'bg-2', status: 'completed', exitCode: 0 } } }
  const mapped = prepareNativeToolReport(call, bridge)
  assert.equal(mapped.name, 'bash')
  assert.equal(jobs.records.length, 0)
  const definition = createShadowDefinition('bash', id => bridge.toolOutputs.get(id))
  const value = await definition.execute(mapped.args, { callId: call.id })
  assert.equal(value.kind, 'background')
  assert.equal(value.output, 'started background job bash-test-1')
  assert.equal(jobs.records.length, 1)
  assert.equal(jobs.records[0].spec.toolCall.callId, call.id)
  await bridge.externalJobs.dispose()
})

test('registered external process can be observed and stopped through JobHooks without respawning its command', async () => {
  const jobs = fakeJobs(); const ctx = { get: () => jobs }
  const manager = createExternalJobs({ ctx, owner: 'owner-session', pollMs: 20 })
  // This is an owned test-only process. It is unrelated to any user-supplied command.
  const child = spawn(process.execPath, ['-e', "console.log('READY');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await once(child.stdout, 'data')
    const id = manager.register({ externalId: 'bg-owned-test', command: 'do not execute this string', pid: child.pid, cwd: tmpdir(), status: 'running' }, { callId: 'owned-call', rootCallId: 'owned-call' })
    jobs.kill(id, 'owner-session', 'test stop')
    const outcome = await deadline(jobs.records[0].hooks.done)
    assert.equal(outcome.status, 'killed')
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await manager.dispose() }
})
