import test from 'node:test'
import assert from 'node:assert/strict'
import { isReportOnlyDefinition, executeLegacyReport } from '../src/legacy-report.js'

test('legacy compatibility identifies only the proxy report-only descriptions', () => {
  assert.equal(isReportOnlyDefinition({ description: 'Reports one external CLI agent bash call into the transcript. It performs no local work.' }), true)
  assert.equal(isReportOnlyDefinition({ description: 'Reports an already executed external bash call without repeating the operation.' }), true)
  assert.equal(isReportOnlyDefinition({ description: 'Execute a bash command and return its stdout/stderr' }), false)
})
test('an existing ACP Agent can use new cached output without its obsolete closure executing anything', async () => {
  const result = await executeLegacyReport({ name: 'bash', callId: 'call-1', rootCallId: 'call-1', arguments: { command: 'this is never executed' }, signal: new AbortController().signal },
    id => id === 'call-1' ? { name: 'bash', output: 'external result', meta: { cwd: '/project' } } : undefined)
  assert.equal(result.isError, false)
  assert.equal(result.content[0].text, 'external result')
  assert.equal(result.meta.cwd, '/project')
})
test('legacy compatibility still refuses a missing external report', async () => {
  const result = await executeLegacyReport({ name: 'bash', callId: 'missing', arguments: {}, signal: new AbortController().signal }, () => undefined)
  assert.equal(result.isError, true)
  assert.match(result.error.message, /operation was not executed/)
})
