import test from 'node:test'
import assert from 'node:assert/strict'
import { backgroundDetails } from '../src/tools.js'

test('pie bg_run task envelope preserves native task ID PID and output path', () => {
  const task = { id: 'external-task-123', name: 'musk-news', cwd: '/workspace/project', status: 'running', pid: 123456, outputPath: '/tmp/external-task-123.output' }
  const call = {
    title: 'bg_run', rawInput: { command: 'opaque command text', description: 'Research latest news' },
    rawOutput: { content: [{ type: 'text', text: JSON.stringify({ task }) }], details: { task } },
    content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ task }) }], details: { task } }) } }],
  }
  const details = backgroundDetails(call, '/fallback')
  assert.equal(details.externalId, task.id)
  assert.equal(details.outputFile, task.outputPath)
  assert.equal(details.pid, task.pid)
  assert.equal(details.cwd, task.cwd)
  assert.equal(details.status, 'running')
  assert.equal(details.label, 'Research latest news')
})
