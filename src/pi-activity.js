import { reduceNativeGoal, syncNativeGoal } from './pi-native-goals.js'
import { createNativeBackgroundObserver } from './pi-native-background.js'
/** pi/pie extension state observed only through its exact ACP/native session. */
import { readFileSync, readdirSync, lstatSync, openSync, readSync, closeSync } from 'node:fs'
import { join, resolve, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/
const SERVICES = new WeakMap()
const textOf = value => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textOf).join('\n')
  if (value && typeof value === 'object') return typeof value.text === 'string' ? value.text : textOf(value.content)
  return ''
}
const readJson = (file, limit = 2 * 1024 * 1024) => {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw new Error('untrusted or oversized external state file')
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** Resolve only the adapter's exact id, and verify the native file header. No latest-file guesses. */
export function resolvePiSession(nativeId, cwd, mapPath = join(homedir(), '.pi', 'pi-acp', 'session-map.json')) {
  if (!SAFE.test(nativeId ?? '') || nativeId.includes('..')) return undefined
  try {
    const entry = readJson(mapPath).sessions?.[nativeId]
    if (entry?.sessionId !== nativeId || resolve(entry.cwd) !== resolve(cwd) || typeof entry.sessionFile !== 'string') return undefined
    const stat = lstatSync(entry.sessionFile)
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined
    const fd = openSync(entry.sessionFile, 'r'); let head
    try { const bytes = Buffer.alloc(8192); head = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString('utf8').split('\n', 1)[0] } finally { closeSync(fd) }
    const header = JSON.parse(head)
    if (header.type !== 'session' || header.id !== nativeId || resolve(header.cwd) !== resolve(cwd)) return undefined
    return { nativeId, cwd: resolve(cwd), file: entry.sessionFile }
  } catch { return undefined }
}

/** pi-goal-x writes a JSON metadata prefix followed by Markdown, not a JSON file. */
export function parsePiGoalFile(content) {
  const text = String(content).trimStart()
  if (!text.startsWith('{')) return undefined
  let depth = 0, quoted = false, escaped = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') {
      if (--depth === 0) { try { return JSON.parse(text.slice(0, index + 1)) } catch { return undefined } }
    }
  }
  return undefined
}

/** Last explicit focus in this exact native session, never the project-wide newest goal. */
export function focusedPiGoal(entries, cwd) {
  let focus
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === 'pi-goal-focus') focus = entry.data
  }
  const id = focus?.focusedGoalId
  if (!SAFE.test(id ?? '') || id.includes('..')) return undefined
  // storageRoot is the pool directory itself, and is emitted only for an
  // explicit goalsRoot/PI_GOAL_ROOT override. Native focus + scheduler owner
  // select one goal; never choose another project's newest goal by cwd.
  if (focus.storageRoot !== undefined && (typeof focus.storageRoot !== 'string' || !isAbsolute(focus.storageRoot) || focus.storageRoot.includes('\0'))) return undefined
  const dir = focus.storageRoot === undefined ? join(cwd, '.pi', 'goals') : resolve(focus.storageRoot)
  try {
    const root = lstatSync(dir)
    if (!root.isDirectory() || root.isSymbolicLink() || (process.getuid && root.uid !== process.getuid())) return undefined
    const files = readdirSync(dir).filter(file => file.startsWith('active_goal_') && file.endsWith(`_${id}.md`))
    if (files.length !== 1) return undefined
    const file = join(dir, files[0]), stat = lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) return undefined
    const goal = parsePiGoalFile(readFileSync(file, 'utf8'))
    return goal?.id === id ? goal : undefined
  } catch { return undefined }
}

/** Tasks are from the current stream's real Task* tools, not a project-global file. */
export function reducePiTasks(previous, call, output) {
  const next = new Map(previous)
  const name = call.name ?? call.title
  const raw = call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {}
  if (call.status === 'failed') return previous
  if (name === 'TaskCreate') {
    let structured; try { structured = JSON.parse(output) } catch {}
    if (structured && typeof structured.id !== 'undefined' && typeof structured.subject === 'string') {
      next.set(String(structured.id), { content: structured.subject, status: ['pending','in_progress','completed'].includes(structured.status) ? structured.status : 'pending' })
      return next
    }
    const id = /Task #([^\s]+) created successfully:/.exec(output)?.[1]
    if (id && typeof raw.subject === 'string') next.set(id, { content: raw.subject, status: 'pending' })
  } else if (name === 'TaskUpdate') {
    const id = String(raw.taskId ?? '')
    const old = next.get(id)
    if (old) {
      if (raw.status === 'deleted') next.delete(id)
      else next.set(id, { content: typeof raw.subject === 'string' ? raw.subject : old.content, status: ['pending', 'in_progress', 'completed'].includes(raw.status) ? raw.status : old.status })
    }
  } else if (name === 'TaskList') {
    const rows = [...output.matchAll(/^#([^\s]+) \[(pending|in_progress|completed)\] (.+)$/gm)]
    if (rows.length || /No tasks found/.test(output)) {
      next.clear()
      for (const row of rows) next.set(row[1], { content: row[3], status: row[2] })
    }
  }
  return next
}

/** Parse only native custom task notifications from this exact session log. */
export function piAgentNotification(entry) {
  if (entry.type === 'custom_message' && entry.customType === 'pie.subagent-completion') {
    const data = entry.details
    if (typeof data?.id === 'string' && ['completed','error','failed','aborted','stopped'].includes(data.status))
      return { id: data.id, status: data.status === 'failed' ? 'error' : data.status, output: data.output ?? textOf(entry.content), description: data.description ?? data.id }
  }
  const message = entry.type === 'message' ? entry.message : entry.type === 'custom_message' ? { role: 'custom', content: entry.content } : undefined
  if (!message || message.role !== 'custom') return undefined
  const text = textOf(message.content)
  if (!text.includes('<task-notification>')) return undefined
  const field = key => new RegExp(`<${key}>([\\s\\S]*?)</${key}>`).exec(text)?.[1]?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const id = field('task-id'), status = field('status')
  if (!id || !['completed', 'error', 'aborted', 'stopped', 'steered'].includes(status)) return undefined
  return { id, status, output: field('result') ?? '', description: field('summary') ?? id }
}

function serviceState(subagents) {
  let state = SERVICES.get(subagents) ?? subagents.getProvider?.('agent-proxy-pi-observer')?.agentProxyObserverState
  if (state) return state
  state = { runs: new Map(), observers: new Set(), owner: subagents }
  state.unregister = subagents.registerProvider({
    name: 'agent-proxy-pi-observer', inheritsParentContext: false, agentProxyObserverState: state,
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    async start(request) {
      const token = request.prompt?.[0]?.text
      const run = state.runs.get(token)
      if (!run || request.parent.id !== run.owner) throw new Error('External pi activation identity mismatch')
      return { id: run.childId, result: run.result, async dispose() {
        // ACP does not expose pi-extension child cancellation. Do not pretend
        // detaching an observer stopped the real external child process.
        if (!run.settled) throw new Error('Cannot stop this external pi child through ACP; use pi steer_subagent/TaskStop in its owning session')
      } }
    },
  })
  SERVICES.set(subagents, state)
  return state
}

/** Observe real external executions as cataloged DSH external activations (no fake local Agent). */
export function createPiActivity(bridge, { mapPath, pollMs = 1500 } = {}) {
  const tasks = new Map(), goalTasks = new Map(), children = new Map()
  const nativeId = bridge.acp?.sessionId
  const completionKey = `piCompleted:${nativeId}`
  const saved = bridge.store?.get(bridge.sessionId)?.[completionKey]
  const completed = new Set(Array.isArray(saved) ? saved : [])
  const pendingNotifications = new Map()
  const catalogKey = `piChildCatalog:${nativeId}`
  const publishedCatalog = new Set(bridge.store?.get(bridge.sessionId)?.[catalogKey] ?? [])
  const childrenKey = `piChildren:${nativeId}`
  const priorChildren = bridge.store?.get(bridge.sessionId)?.[childrenKey] ?? []
  const childFacts = new Map((Array.isArray(priorChildren) ? priorChildren : []).filter(item => item && typeof item.id === 'string').map(item => [item.id, item]))
  let restoredChildren = false
  const goalKey = `piGoal:${nativeId}`, focusKey = `piGoalFocus:${nativeId}`
  const savedGoal = bridge.store?.get(bridge.sessionId)?.[goalKey]
  let lastGoal = savedGoal && typeof savedGoal.externalId === 'string' && typeof savedGoal.id === 'string' ? savedGoal : undefined
  const savedFocus = bridge.store?.get(bridge.sessionId)?.[focusKey]
  let focusEntry = savedFocus?.nativeId === nativeId && typeof savedFocus.file === 'string' ? savedFocus.entry : undefined
  let focusHighWaterMark = Number.isSafeInteger(savedFocus?.highWaterMark) ? savedFocus.highWaterMark : 0
  let stopped = false, timer, lastTodos, source, sourceCheckedAt = 0, logOffset = 0, logRemainder = '', droppingLine = false
  let decoder = new StringDecoder('utf8')
  let providerState
  let nativeGoal
  const nativeBackground = createNativeBackgroundObserver(bridge)
  let polling = false, initialSize
  const log = bridge.log ?? (() => {})
  const parent = () => bridge.ctx.agents.get(bridge.sessionId)
  const appendTodos = items => {
    const serial = JSON.stringify(items)
    if (lastTodos === serial) return
    const agent = parent(); if (!agent) return
    agent.session.append('todo/write', { todos: items }); lastTodos = serial
  }
  const publishTodos = () => {
    const merged = new Map()
    for (const item of [...goalTasks.values(), ...tasks.values()]) merged.set(item.content, item)
    if (merged.size || lastTodos !== undefined) appendTodos([...merged.values()])
  }
  const finishChild = (id, status, output) => {
    const child = children.get(id)
    if (!child || child.settled || (completed.has(id) && !child.historical)) return
    if (!child.activation) { pendingNotifications.set(id, { id, status, output }); return }
    completed.add(id)
    try { bridge.store?.set(bridge.sessionId, { [completionKey]: [...completed].slice(-500) }) } catch (error) { log(`pi notification dedupe persistence failed: ${String(error)}`) }
    child.settled = true
    child.finish({ output: [{ type: 'text', text: output || `External agent ${status}` }], stopReason: ['error','failed'].includes(status) ? 'error' : ['aborted', 'stopped'].includes(status) ? 'aborted' : 'completed' })
  }
  const observeAgent = async (call, records, output, { replay = false } = {}) => {
    if (!['Agent', 'get_subagent_result'].includes(call.title)) return
    const details = records.find(record => typeof record.agentId === 'string' || (typeof record.id === 'string' && typeof record.agent === 'string' && typeof record.status === 'string'))
    const input = call.rawInput ?? {}
    const id = details?.agentId ?? details?.id ?? input.agent_id
    if (typeof id !== 'string' || !SAFE.test(id) || id.includes('..')) return
    if (details) {
      const facts = { ...childFacts.get(id), id, description: details.description ?? input.description ?? childFacts.get(id)?.description ?? id, ...(typeof details.sessionFile === 'string' ? { sessionFile: details.sessionFile } : {}) }
      if (JSON.stringify(childFacts.get(id)) !== JSON.stringify(facts)) {
        childFacts.set(id, facts)
        try { bridge.store?.set(bridge.sessionId, { [childrenKey]: [...childFacts.values()].slice(-100) }) } catch {}
      }
    }
    if (completed.has(id) && !replay) return
    let child = children.get(id)
    if (!child && call.title === 'Agent' && details) {
      const subagents = bridge.ctx.get('subagents'), agent = parent()
      if (!subagents || !agent) { log('pi subagent observation unavailable: subagents service or parent absent'); return }
      const state = serviceState(subagents)
      providerState = state
      if (!state.observers.has(bridge)) state.observers.add(bridge)
      const token = `${bridge.sessionId}:${bridge.acp?.sessionId}:${id}`
      let finish
      const result = new Promise(resolveResult => { finish = resolveResult })
      child = { owner: bridge.sessionId, childId: `external-pi-${createHash('sha256').update(token).digest('hex').slice(0, 32)}`, result, finish, settled: false, historical: replay && ['completed','error','failed','aborted','stopped'].includes(details.status) }
      children.set(id, child); state.runs.set(token, child)
      try {
        child.activation = await subagents.startActivation({ provider: 'agent-proxy-pi-observer', parent: agent, prompt: [{ type: 'text', text: token }], label: details.description ?? input.description ?? `External ${id}`, cwd: bridge.cwd, signal: new AbortController().signal, delivery: replay && ['completed','error','failed','aborted','stopped'].includes(details.status) ? 'caller' : 'parent' })
        if (child.historical) {
          // Caller delivery suppresses old notices, but unlike parent delivery
          // it does not add external membership. Restore that real discovery
          // fact separately through the native, versioned catalog event.
          const projections = bridge.ctx.get('sessionProjections')
          const catalog = projections?.snapshot(agent.session, ['subagentCatalog']).values.subagentCatalog
          if (!(Array.isArray(catalog) ? catalog.some(entry => entry.id === child.activation.childId) : publishedCatalog.has(id))) {
            agent.session.append('subagent/catalog', { version: 2, childId: child.activation.childId,
              childCreatedAt: Number.isFinite(details.startedAt) ? details.startedAt : Date.now(),
              mode: 'external', label: details.description ?? input.description ?? id })
            publishedCatalog.add(id)
            bridge.store?.set(bridge.sessionId, { [catalogKey]: [...publishedCatalog] })
            await bridge.ctx.get('sessions')?.flush(agent.session)
          }
        }
        log(`external pi child ${id} -> ${child.activation.childId}`)
        const pending = pendingNotifications.get(id)
        if (pending) { pendingNotifications.delete(id); finishChild(id, pending.status, pending.output) }
      } catch (error) { children.delete(id); state.runs.delete(token); log(`pi child activation failed: ${String(error)}`); return }
    }
    const status = details?.status ?? /Status: (completed|error|aborted|stopped|steered)/.exec(output)?.[1]
    if (status && ['completed', 'error', 'failed', 'aborted', 'stopped', 'steered'].includes(status)) finishChild(id, status, output)
  }
  return {
    async tool(call, records, output) {
      if (stopped) return
      const next = reducePiTasks(tasks, call, output)
      if (JSON.stringify([...next]) !== JSON.stringify([...tasks])) {
        tasks.clear(); for (const item of next) tasks.set(...item)
        publishTodos()
      }
      await observeAgent(call, records, output)
    },
    /** Called after ACP session/new/load resolved, never before its exact native id exists. */
    start() {
      if (timer || stopped) return
      void this.poll(); timer = setInterval(() => { void this.poll() }, pollMs); timer.unref?.()
    },
    async poll() {
      if (stopped || polling) return
      const id = bridge.acp?.sessionId
      if (id !== nativeId) return
      if (!source && Date.now() - sourceCheckedAt > 5000) { sourceCheckedAt = Date.now(); source = resolvePiSession(id, bridge.cwd, mapPath) }
      if (!source) return
      if (savedFocus?.file && savedFocus.file !== source.file) focusEntry = undefined
      polling = true
      try {
        if (!restoredChildren) {
          restoredChildren = true
          for (const facts of childFacts.values()) if (!completed.has(facts.id)) {
            void observeAgent({ title: 'Agent', rawInput: { description: facts.description } }, [{ agentId: facts.id, description: facts.description, status: 'background' }], '').catch(error => log(`pi child restore failed: ${String(error)}`))
          }
        }
        const stat = lstatSync(source.file)
        if (!stat.isFile() || stat.isSymbolicLink()) return
        if (stat.size < logOffset) {
          logOffset = 0; logRemainder = ''; focusEntry = undefined; focusHighWaterMark = 0; droppingLine = false; decoder = new StringDecoder('utf8')
          try { bridge.store?.set(bridge.sessionId, { [focusKey]: null }) } catch {}
        }
        // Read sequentially, at most 2 MiB per poll: tail-skipping permanently
        // loses an early focus entry and can join unrelated partial JSON lines.
        initialSize ??= stat.size
        const replay = logOffset < initialSize
        const childSnapshots = new Map()
        const start = logOffset
        const bytes = Buffer.alloc(Math.min(2 * 1024 * 1024, stat.size - start))
        const fd = openSync(source.file, 'r'); let chunk
        try { const count = readSync(fd, bytes, 0, bytes.length, start); chunk = decoder.write(bytes.subarray(0, count)); logOffset = start + count } finally { closeSync(fd) }
        if (droppingLine) {
          const newline = chunk.indexOf('\n')
          if (newline < 0) chunk = ''
          else { chunk = chunk.slice(newline + 1); droppingLine = false }
        }
        const lines = (logRemainder + chunk).split('\n'); logRemainder = lines.pop() ?? ''
        if (logRemainder.length > 1024 * 1024) { logRemainder = ''; droppingLine = true; log('pi activity ignored oversized incomplete JSONL entry') }
        for (const line of lines) {
          let entry; try { entry = JSON.parse(line) } catch { continue }
          nativeGoal = reduceNativeGoal(entry, nativeGoal)
          nativeBackground.observe(entry, { replay })
          if (entry.type === 'custom' && entry.customType === 'pie.tasks' && Array.isArray(entry.data?.tasks)) {
            tasks.clear()
            for (const task of entry.data.tasks) if (typeof task.subject === 'string') tasks.set(String(task.id), {
              content: task.subject, status: ['pending','in_progress','completed'].includes(task.status) ? task.status : 'pending',
            })
            publishTodos()
          }
          if (entry.type === 'custom' && entry.customType === 'pie.subagent' && typeof entry.data?.id === 'string') childSnapshots.set(entry.data.id, entry.data)
          const message = entry.type === 'message' ? entry.message : undefined
          if (message?.role === 'toolResult' && /^Task(Create|Update|List)$/.test(message.toolName ?? '')) {
            const input = message.details && typeof message.details === 'object' ? message.details : {}
            const next = reducePiTasks(tasks, { title: message.toolName, rawInput: input, status: message.isError ? 'failed' : 'completed' }, textOf(message.content))
            tasks.clear(); for (const item of next) tasks.set(...item)
            publishTodos()
          }
          if (entry.type === 'custom' && entry.customType === 'pi-goal-focus' && logOffset >= focusHighWaterMark) {
            focusEntry = entry; focusHighWaterMark = logOffset
            try { bridge.store?.set(bridge.sessionId, { [focusKey]: { nativeId, file: source.file, highWaterMark: focusHighWaterMark, entry } }) } catch (error) { log(`pi goal focus persistence failed: ${String(error)}`) }
          }
          const notification = piAgentNotification(entry)
          if (notification && !completed.has(notification.id)) {
            if (children.has(notification.id)) finishChild(notification.id, notification.status, notification.output)
            else pendingNotifications.set(notification.id, notification)
          }
        }
        for (const facts of childSnapshots.values()) await observeAgent({ title: 'Agent', rawInput: {} }, [facts], facts.output ?? '', { replay })
        await syncNativeGoal(bridge, nativeGoal)
        const goal = focusedPiGoal(focusEntry ? [focusEntry] : [], source.cwd)
        if (goal && goal.scheduler?.owner === source.nativeId) {
          const goals = bridge.ctx.get('goals'), agent = parent()
          if (goals && agent && (lastGoal?.externalId === goal.id || !goals.get(agent))) {
            let view = goals.get(agent)
            if (!view) {
              view = goals.create(agent, { objective: goal.objective }); goals.disarm(agent)
              lastGoal = { externalId: goal.id, id: view.id }
              try { bridge.store?.set(bridge.sessionId, { [goalKey]: lastGoal }) } catch (error) { log(`pi goal mapping persistence failed: ${String(error)}`) }
            }
            if (lastGoal?.id === view.id) {
              if (goal.status === 'paused' && view.phase === 'active') goals.pause(agent, { id: view.id, revision: view.revision })
              else if (['complete', 'completed'].includes(goal.status) && view.phase !== 'complete') goals.complete(agent, { id: view.id, revision: view.revision })
              else if (goal.status === 'active' && view.phase === 'paused') { goals.resume(agent, { id: view.id, revision: view.revision }); goals.disarm(agent) }
            }
          }
          if (Array.isArray(goal.taskList?.tasks)) {
            goalTasks.clear()
            for (const task of goal.taskList.tasks) if (typeof task.title === 'string') goalTasks.set(String(task.id ?? task.title), { content: task.title, status: ['complete', 'skipped', 'completed'].includes(task.status) ? 'completed' : task.status === 'in_progress' ? 'in_progress' : 'pending' })
            publishTodos()
          }
        }
      } catch (error) { log(`pi exact-session observation failed: ${String(error)}`) }
      finally { polling = false }
    },
    async dispose() {
      stopped = true; clearInterval(timer)
      await Promise.all([...children.values()].map(child => child.activation?.dispose().catch(error => { log(`External pi child remains controlled by pi: ${String(error)}`) })))
      if (providerState) {
        for (const [token, run] of providerState.runs) if (run.owner === bridge.sessionId) providerState.runs.delete(token)
        providerState.observers.delete(bridge)
        if (providerState.observers.size === 0) { await providerState.unregister(); SERVICES.delete(providerState.owner) }
      }
      children.clear(); pendingNotifications.clear()
    },
  }
}


/**
 * Durable forwarding cursor: settlement turns must forward the NEW notification,
 * never replay the last human command from historical request.messages.
 */
export function nextExternalPrompt(bridge, messages, fallback = '') {
  const key = `acpPromptCursor:${bridge.acp?.sessionId ?? 'unknown'}`
  bridge.externalPromptCursor ??= new Map()
  let seen = bridge.externalPromptCursor.get(key)
  if (!seen) { seen = new Set(bridge.store?.get(bridge.sessionId)?.[key] ?? []); bridge.externalPromptCursor.set(key, seen) }
  const user = (messages ?? []).filter(message => message?.role === 'user' && typeof message.id === 'string')
  bridge.externalPromptAnchors ??= new Map()
  const anchor = bridge.externalPromptAnchors.get(key) ?? bridge.store?.get(bridge.sessionId)?.[`${key}:anchor`]
  const anchorIndex = anchor ? user.findLastIndex(message => message.id === anchor) : -1
  const candidates = anchorIndex >= 0 ? user.slice(anchorIndex + 1) : user
  const freshHumans = candidates.filter(message => message.source?.kind === 'user' && !seen.has(message.id))
  const notices = candidates.filter(message => ['subagent-settled', 'tool-jobs', 'agent-message', 'goal-round', 'goal'].includes(message.source?.kind) && !seen.has(message.id))
  let selected
  if (freshHumans.length) selected = [freshHumans.at(-1), ...notices]
  else selected = notices
  // Bootstrap old histories once; mark ALL historical human ids so a resumed
  // turn cannot select an earlier old command after the newest was consumed.
  for (const message of user) if (message.source?.kind === 'user' || selected.includes(message)) seen.add(message.id)
  const ids = [...seen].slice(-500)
  const nextAnchor = selected.at(-1)?.id ?? anchor
  if (nextAnchor) bridge.externalPromptAnchors.set(key, nextAnchor)
  try { bridge.store?.set(bridge.sessionId, { [key]: ids, ...(nextAnchor ? { [`${key}:anchor`]: nextAnchor } : {}) }) } catch (error) { bridge.log?.(`ACP prompt cursor persistence failed: ${String(error)}`) }
  return selected.length ? selected.map(message => textOf(message.content)).filter(Boolean).join('\n\n') : user.length === 0 ? fallback : ''
}
