import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolvePiSession, focusedPiGoal, reducePiTasks, piAgentNotification, createPiActivity, nextExternalPrompt, parsePiGoalFile } from '../src/pi-activity.js'
import { backgroundDetails } from '../src/tools.js'

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-activity-'))
  const file = join(cwd, 'native-session.jsonl'), mapPath = join(cwd, 'session-map.json')
  const nativeId = 'native-exact-1'
  writeFileSync(file, JSON.stringify({ type: 'session', id: nativeId, cwd }) + '\n')
  writeFileSync(mapPath, JSON.stringify({ version: 1, sessions: { [nativeId]: { sessionId: nativeId, cwd, sessionFile: file } } }))
  return { cwd, file, mapPath, nativeId, cleanup: () => rmSync(cwd, { recursive: true, force: true }) }
}

function notification(id, text = 'child result') {
  return { type: 'message', message: { role: 'custom', customType: 'subagent-result', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<result>${text}</result>\n</task-notification>` } }
}

test('native session resolution requires exact adapter mapping, header identity and cwd', () => {
  const f = fixture()
  try {
    assert.equal(resolvePiSession(f.nativeId, f.cwd, f.mapPath).file, f.file)
    assert.equal(resolvePiSession('other-session', f.cwd, f.mapPath), undefined)
    assert.equal(resolvePiSession(f.nativeId, '/other-project', f.mapPath), undefined)
    writeFileSync(f.file, JSON.stringify({ type: 'session', id: 'other-session', cwd: f.cwd }) + '\n')
    assert.equal(resolvePiSession(f.nativeId, f.cwd, f.mapPath), undefined)
  } finally { f.cleanup() }
})

test('goal selection follows only explicit focus of that exact session, never newest project goal', () => {
  const f = fixture()
  try {
    const dir = join(f.cwd, '.pi', 'goals'); mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'active_goal_old_goal-1.md'), JSON.stringify({ id: 'goal-1', objective: 'owned' }))
    writeFileSync(join(dir, 'active_goal_new_goal-2.md'), JSON.stringify({ id: 'goal-2', objective: 'sibling' }))
    const entries = [{ type: 'custom', customType: 'pi-goal-focus', data: { version: 1, focusedGoalId: 'goal-1' } }]
    assert.equal(focusedPiGoal(entries, f.cwd).objective, 'owned')
    assert.equal(focusedPiGoal([], f.cwd), undefined)
    assert.equal(focusedPiGoal([{ type: 'custom', customType: 'pi-goal-focus', data: { focusedGoalId: '../goal-1' } }], f.cwd), undefined)
  } finally { f.cleanup() }
})

test('real pi TaskCreate text, TaskUpdate input and TaskList snapshot update native todos', () => {
  let tasks = new Map()
  tasks = reducePiTasks(tasks, { title: 'TaskCreate', rawInput: { subject: 'Read code' } }, 'Task #1 created successfully: Read code')
  tasks = reducePiTasks(tasks, { title: 'TaskUpdate', rawInput: { taskId: '1', status: 'in_progress' } }, 'Updated')
  assert.deepEqual([...tasks.values()], [{ content: 'Read code', status: 'in_progress' }])
  tasks = reducePiTasks(tasks, { title: 'TaskList' }, '#2 [pending] Write tests\n#1 [completed] Read code')
  assert.deepEqual([...tasks.values()], [{ content: 'Write tests', status: 'pending' }, { content: 'Read code', status: 'completed' }])
  assert.equal(reducePiTasks(tasks, { title: 'TaskList' }, 'No tasks found').size, 0)
})

test('task notifications must be native custom messages, not assistant-invented tags', () => {
  assert.equal(piAgentNotification(notification('worker-1')).id, 'worker-1')
  assert.equal(piAgentNotification({ type: 'message', message: { role: 'assistant', content: '<task-notification><task-id>x</task-id><status>completed</status></task-notification>' } }), undefined)
})

test('actual pi bg_logs taskId schema identifies an existing external job', () => {
  assert.equal(backgroundDetails({ title: 'bg_logs', rawInput: { taskId: 'task-real-1' } }, '/workspace').externalId, 'task-real-1')
})

test('external activation completion follows exact native log and notifies only its real parent once', async () => {
  const f = fixture()
  const events = [], notices = [], runs = new Map()
  const agent = { id: 'dsh-owner-1', session: { append: (type, data) => events.push({ type, data }) } }
  let provider
  const subagents = {
    registerProvider(value) { provider = value; return () => {} },
    async startActivation(spec) {
      const run = await provider.start(spec)
      runs.set(run.id, run)
      run.result.then(result => notices.push({ owner: spec.parent.id, result }))
      return { childId: run.id, result: run.result, dispose: run.dispose }
    },
  }
  const bridge = { cwd: f.cwd, sessionId: agent.id, acp: { sessionId: f.nativeId }, log() {}, ctx: { agents: { get: id => id === agent.id ? agent : undefined }, get: name => name === 'subagents' ? subagents : undefined } }
  const observer = createPiActivity(bridge, { mapPath: f.mapPath })
  try {
    await observer.tool({ title: 'Agent', status: 'completed', rawInput: { description: 'Inspect parser' } }, [{ agentId: 'worker-1', status: 'background', description: 'Inspect parser' }], 'Agent started')
    assert.equal(runs.size, 1)
    appendFileSync(f.file, JSON.stringify(notification('sibling-worker', 'must not notify')) + '\n')
    await observer.poll(); await Promise.resolve(); assert.equal(notices.length, 0)
    appendFileSync(f.file, JSON.stringify(notification('worker-1', 'Verified child result')) + '\n')
    await observer.poll(); await observer.poll(); await Promise.resolve()
    assert.equal(notices.length, 1)
    assert.equal(notices[0].owner, agent.id)
    assert.equal(notices[0].result.output[0].text, 'Verified child result')
    assert.equal(notices[0].result.stopReason, 'completed')
  } finally { await observer.dispose(); f.cleanup() }
})

test('goal scheduler must also own native id and synced goals remain disarmed', async () => {
  const f = fixture(); const calls = []; let view
  const goals = {
    get: () => view,
    create(_agent, request) { calls.push(['create', request.objective]); return view = { id: 'dsh-goal', revision: 1, phase: 'active' } },
    disarm() { calls.push(['disarm']) },
  }
  const agent = { id: 'owner', session: { append() {} } }
  const bridge = { cwd: f.cwd, sessionId: agent.id, acp: { sessionId: f.nativeId }, log() {}, ctx: { agents: { get: () => agent }, get: name => name === 'goals' ? goals : undefined } }
  const observer = createPiActivity(bridge, { mapPath: f.mapPath })
  try {
    const dir = join(f.cwd, '.pi', 'goals'); mkdirSync(dir, { recursive: true })
    const goalFile = join(dir, 'active_goal_date_goal-1.md')
    const goal = { id: 'goal-1', status: 'active', objective: 'real goal', scheduler: { owner: 'other-native-session' } }
    writeFileSync(goalFile, JSON.stringify(goal))
    appendFileSync(f.file, JSON.stringify({ type: 'custom', customType: 'pi-goal-focus', data: { focusedGoalId: 'goal-1' } }) + '\n')
    await observer.poll(); assert.deepEqual(calls, [])
    goal.scheduler.owner = f.nativeId; writeFileSync(goalFile, JSON.stringify(goal))
    await observer.poll(); assert.deepEqual(calls, [['create', 'real goal'], ['disarm']])
  } finally { void observer.dispose(); f.cleanup() }
})


test('notification turn forwards only new settlement instead of repeating the previous human command', () => {
  const persisted = {}
  const store = { get: () => persisted, set: (_id, value) => Object.assign(persisted, value) }
  const bridge = { sessionId: 'dsh-parent', acp: { sessionId: 'native-exact' }, store }
  const human = { role: 'user', id: 'human-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the build exactly once' }] }
  const runtime = { role: 'user', id: 'runtime-1', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'runtime info' }] }
  const notice = { role: 'user', id: 'notice-1', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'Worker completed: all tests passed' }] }
  assert.equal(nextExternalPrompt(bridge, [human, runtime]), 'Run the build exactly once')
  assert.equal(nextExternalPrompt(bridge, [human, runtime, notice]), 'Worker completed: all tests passed')
  assert.equal(nextExternalPrompt(bridge, [human, runtime, notice]), '')
  // Restart the plugin observer while preserving exact-native-session cursor.
  const resumed = { sessionId: bridge.sessionId, acp: bridge.acp, store }
  assert.equal(nextExternalPrompt(resumed, [human, runtime, notice]), '')
  const job = { role: 'user', id: 'job-1', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: 'Background build finished' }] }
  assert.equal(nextExternalPrompt(resumed, [human, runtime, notice, job]), 'Background build finished')
})

test('goal task snapshots and Task* tasks are merged instead of alternately overwriting', async () => {
  const f = fixture(), written = []
  const agent = { id: 'owner', session: { append(type, data) { if (type === 'todo/write') written.push(data.todos) } } }
  const bridge = { cwd: f.cwd, sessionId: agent.id, acp: { sessionId: f.nativeId }, log() {}, ctx: { agents: { get: () => agent }, get: () => undefined } }
  const observer = createPiActivity(bridge, { mapPath: f.mapPath })
  try {
    const dir = join(f.cwd, '.pi', 'goals'); mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'active_goal_date_goal-1.md'), JSON.stringify({ id: 'goal-1', scheduler: { owner: f.nativeId }, taskList: { tasks: [{ id: 'g1', title: 'Goal task', status: 'pending' }] } }))
    appendFileSync(f.file, JSON.stringify({ type: 'custom', customType: 'pi-goal-focus', data: { focusedGoalId: 'goal-1' } }) + '\n')
    await observer.poll()
    await observer.tool({ title: 'TaskCreate', status: 'completed', rawInput: { subject: 'Extension task' } }, [], 'Task #1 created successfully: Extension task')
    await observer.poll()
    assert.deepEqual(written.at(-1), [{ content: 'Goal task', status: 'pending' }, { content: 'Extension task', status: 'pending' }])
    assert.equal(written.length, 2)
  } finally { await observer.dispose(); f.cleanup() }
})


test('old human messages falling out of bounded cursor retention are never resent', () => {
  const bridge = { sessionId: 'owner', acp: { sessionId: 'native' } }
  const messages = Array.from({ length: 650 }, (_, index) => ({ role: 'user', id: `human-${index}`, source: { kind: 'user' }, content: [{ type: 'text', text: `Human command ${index}` }] }))
  assert.equal(nextExternalPrompt(bridge, messages), 'Human command 649')
  assert.equal(nextExternalPrompt(bridge, messages), '')
  const notice = { role: 'user', id: 'notice-final', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: 'New completion' }] }
  assert.equal(nextExternalPrompt(bridge, [...messages, notice]), 'New completion')
})


test('synced goal mapping survives observer reload and continues updates without overwriting another goal', async () => {
  const f = fixture(), persisted = {}, calls = []; let view
  const store = { get: () => persisted, set: (_id, value) => Object.assign(persisted, value) }
  const goals = {
    get: () => view,
    create(_agent, request) { calls.push(['create', request.objective]); return view = { id: 'owned-goal', revision: 1, phase: 'active' } },
    disarm() { calls.push(['disarm']) },
    pause(_agent, ref) { assert.equal(ref.id, 'owned-goal'); calls.push(['pause']); view = { ...view, phase: 'paused', revision: view.revision + 1 } },
    complete(_agent, ref) { assert.equal(ref.id, 'owned-goal'); calls.push(['complete']); view = { ...view, phase: 'complete', revision: view.revision + 1 } },
  }
  const agent = { id: 'owner', session: { append() {} } }
  const bridge = { cwd: f.cwd, sessionId: agent.id, store, acp: { sessionId: f.nativeId }, log() {}, ctx: { agents: { get: () => agent }, get: name => name === 'goals' ? goals : undefined } }
  let observer = createPiActivity(bridge, { mapPath: f.mapPath })
  try {
    const dir = join(f.cwd, '.pi', 'goals'); mkdirSync(dir, { recursive: true })
    const file = join(dir, 'active_goal_date_goal-1.md')
    const goal = { id: 'goal-1', status: 'active', objective: 'Owned native goal', scheduler: { owner: f.nativeId } }
    writeFileSync(file, JSON.stringify(goal))
    appendFileSync(f.file, JSON.stringify({ type: 'custom', customType: 'pi-goal-focus', data: { focusedGoalId: goal.id } }) + '\n')
    await observer.poll(); assert.equal(view.id, 'owned-goal')
    assert.deepEqual(persisted[`piGoal:${f.nativeId}`], { externalId: goal.id, id: view.id })
    assert.equal(persisted[`piGoalFocus:${f.nativeId}`].entry.data.focusedGoalId, goal.id)
    await observer.dispose()
    goal.status = 'paused'; writeFileSync(file, JSON.stringify(goal))
    observer = createPiActivity(bridge, { mapPath: f.mapPath }); await observer.poll()
    assert.equal(view.phase, 'paused'); assert.equal(calls.filter(call => call[0] === 'create').length, 1)
    // If a person replaces the DSH goal, an old mapping must not mutate it.
    view = { id: 'human-goal', revision: 1, phase: 'active' }
    goal.status = 'completed'; writeFileSync(file, JSON.stringify(goal)); await observer.poll()
    assert.equal(view.id, 'human-goal'); assert.equal(view.phase, 'active')
    assert.equal(calls.filter(call => call[0] === 'complete').length, 0)
  } finally { await observer.dispose(); f.cleanup() }
})

test('focus earlier than the last 2 MiB remains discoverable with bounded sequential reads', async () => {
  const f = fixture(); const calls = []
  const agent = { id: 'owner', session: { append() {} } }; let view
  const goals = { get: () => view, create(_agent, request) { calls.push(request.objective); return view = { id: 'dsh-goal', revision: 1, phase: 'active' } }, disarm() {} }
  const bridge = { cwd: f.cwd, sessionId: agent.id, acp: { sessionId: f.nativeId }, log() {}, ctx: { agents: { get: () => agent }, get: name => name === 'goals' ? goals : undefined } }
  const observer = createPiActivity(bridge, { mapPath: f.mapPath })
  try {
    const dir = join(f.cwd, '.pi', 'goals'); mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'active_goal_date_goal-1.md'), JSON.stringify({ id: 'goal-1', status: 'active', objective: 'Early focus', scheduler: { owner: f.nativeId } }))
    appendFileSync(f.file, JSON.stringify({ type: 'custom', customType: 'pi-goal-focus', data: { focusedGoalId: 'goal-1' } }) + '\n')
    const line = JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'x'.repeat(8192) } }) + '\n'
    appendFileSync(f.file, line.repeat(300))
    await observer.poll(); await observer.poll()
    assert.deepEqual(calls, ['Early focus'])
  } finally { await observer.dispose(); f.cleanup() }
})

test('split UTF8 JSONL data and an oversized partial line do not corrupt later notifications', async () => {
  const f = fixture(), notices = []; let provider
  const subagents = {
    registerProvider(value) { provider = value; return () => {} },
    async startActivation(spec) { const run = await provider.start(spec); run.result.then(result => notices.push(result)); return { childId: run.id, result: run.result, dispose: run.dispose } },
  }
  const agent = { id: 'owner', session: { append() {} } }
  const bridge = { cwd: f.cwd, sessionId: agent.id, acp: { sessionId: f.nativeId }, log() {}, ctx: { agents: { get: () => agent }, get: name => name === 'subagents' ? subagents : undefined } }
  const observer = createPiActivity(bridge, { mapPath: f.mapPath })
  try {
    await observer.tool({ title: 'Agent', rawInput: {} }, [{ agentId: 'worker-utf8', status: 'background' }], '')
    await observer.poll()
    const encoded = Buffer.from(JSON.stringify(notification('worker-utf8', '中文完成')) + '\n')
    const at = encoded.indexOf(Buffer.from('中文')) + 1
    appendFileSync(f.file, encoded.subarray(0, at)); await observer.poll(); assert.equal(notices.length, 0)
    appendFileSync(f.file, encoded.subarray(at)); await observer.poll(); await Promise.resolve()
    assert.equal(notices[0].output[0].text, '中文完成')
    await observer.tool({ title: 'Agent', rawInput: {} }, [{ agentId: 'worker-after-oversize', status: 'background' }], '')
    appendFileSync(f.file, '{"ignored":"' + 'z'.repeat(1024 * 1024 + 100)); await observer.poll()
    appendFileSync(f.file, 'zz"}\n' + JSON.stringify(notification('worker-after-oversize', 'Recovered')) + '\n')
    await observer.poll(); await Promise.resolve()
    assert.equal(notices.length, 2); assert.equal(notices[1].output[0].text, 'Recovered')
  } finally { await observer.dispose(); f.cleanup() }
})


test('pi-goal-x storageRoot denotes the goal pool and its JSON metadata precedes Markdown', async () => {
  const f = fixture(), calls = [], pool = join(f.cwd, 'explicit-goals-root'); mkdirSync(pool)
  const goal = { version: 3, id: 'goal-real-format', objective: 'Braces in text: { quoted } and \"escaped\"', status: 'complete', scheduler: { owner: f.nativeId }, taskList: { tasks: [{ id: 't1', title: 'Complete external task', status: 'complete' }, { id: 't2', title: 'Skip external task', status: 'skipped' }] } }
  const serialized = JSON.stringify(goal, null, 2) + '\n\n# Goal Prompt\n\n' + goal.objective + '\n\n## Progress\n- Status: complete\n'
  const focus = { type: 'custom', customType: 'pi-goal-focus', data: { version: 1, focusedGoalId: goal.id, reason: 'created', storageRoot: pool } }
  const agent = { id: 'owner', session: { append(type, data) { if (type === 'todo/write') calls.push(['todos', data.todos]) } } }; let view
  const goals = { get: () => view, create() { return view = { id: 'synced-goal', revision: 1, phase: 'active' } }, disarm() {}, complete() { calls.push(['complete']); view = { ...view, phase: 'complete' } } }
  const bridge = { cwd: f.cwd, sessionId: agent.id, acp: { sessionId: f.nativeId }, log() {}, ctx: { agents: { get: () => agent }, get: name => name === 'goals' ? goals : undefined } }
  const observer = createPiActivity(bridge, { mapPath: f.mapPath })
  try {
    writeFileSync(join(pool, `active_goal_timestamp_${goal.id}.md`), serialized)
    assert.deepEqual(parsePiGoalFile(serialized), goal)
    assert.equal(focusedPiGoal([focus], f.cwd).id, goal.id)
    appendFileSync(f.file, JSON.stringify(focus) + '\n'); await observer.poll()
    assert.equal(view.phase, 'complete')
    assert.deepEqual(calls.find(call => call[0] === 'todos')[1], [{ content: 'Complete external task', status: 'completed' }, { content: 'Skip external task', status: 'completed' }])
  } finally { await observer.dispose(); f.cleanup() }
})
