/**
 * ACP transport: drive a long-lived external agent process through the Agent
 * Client Protocol.
 *
 * One ACP client (child process + JSON-RPC connection) and one ACP session are
 * bound to each DSH session. ACP session updates become DSH stream chunks:
 * assistant text, reasoning/thought, and — when a tool call settles — a native
 * DSH tool row. The adapter's own model list and thinking levels are published
 * to the DSH model catalog and applied with `session/set_config_option` before
 * each prompt. Cancelling the DSH turn sends ACP `session/cancel`; disposing the
 * DSH session terminates the child.
 */
import { AcpClient } from '../acp/client.js'
import { ChunkStream } from '../chunks.js'
import { prepareNativeToolReport, externalResultObjects, toolOutputText } from '../tools.js'
import { createPiActivity, nextExternalPrompt } from '../pi-activity.js'

/** Per-bridge ACP state. */
function acpState(bridge) {
  if (bridge.acp === undefined) {
    bridge.acp = {
      client: undefined,
      sessionId: undefined,
      sessionResult: undefined,
      starting: undefined,
      opening: undefined,
      prompt: undefined,
      toolCalls: new Map(),
      lastUsage: undefined,
    }
  }
  return bridge.acp
}

/** Map an ACP stop reason onto a DSH finish reason. */
function finishReason(stopReason, signal) {
  if (signal?.aborted) {
    return { kind: 'aborted', failure: { message: 'external agent turn cancelled', code: 'ABORTED' } }
  }
  switch (stopReason) {
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'cancelled':
      return { kind: 'aborted', failure: { message: 'external agent turn cancelled', code: 'ABORTED' } }
    default:
      return { kind: 'stop' }
  }
}

/** Turn an ACP error into a readable DSH failure. */
function readableError(error, exitInfo) {
  const message = error instanceof Error ? error.message : String(error)
  const suffix = exitInfo === null || exitInfo === undefined
    ? ''
    : ` (adapter exit code=${String(exitInfo.code)}, signal=${String(exitInfo.signal)})`
  return new Error(`agent-proxy ACP: ${message}${suffix}`)
}

/**
 * Ask the DSH approval surface for one ACP permission decision.
 *
 * The external agent's request becomes a normal approval card in the session;
 * the answer maps back onto the ACP permission options. When no answerer is
 * available (headless profile, no UI), the type's fallback policy decides.
 */
function approvalResolver(bridge, type) {
  return async ({ title, kind }) => {
    const approval = bridge.ctx.get('approval')
    const agent = bridge.ctx.agents.get(bridge.sessionId)
    if (approval === undefined || agent === undefined) return undefined
    const label = title === '' ? `external ${type.title} tool` : title
    try {
      const outcome = await approval.request({
        agent,
        toolName: `acp:${kind ?? 'tool'}`,
        reason: label,
        displayReason: {
          en: `External ${type.title} agent requests permission: ${label}`,
          zh: `外部 ${type.title} agent 请求权限：${label}`,
        },
      })
      bridge.log(`approval outcome: ${outcome}`)
      if (outcome === 'allowed-once') return 'allow'
      if (outcome === 'rejected' || outcome === 'cancelled') return 'reject'
      return undefined
    } catch (error) {
      bridge.log(`approval request failed: ${String(error)}`)
      return undefined
    }
  }
}

/** Create the ACP client and initialize the protocol. */
async function startClient({ type, cwd, log, permission, state, bridge }) {
  const client = new AcpClient({
    command: type.command,
    args: type.args,
    cwd,
    env: type.env,
    log,
    permission,
    permissionFallback: type.acp?.permissionFallback ?? 'allow',
    onPermission: permission === 'ask' ? approvalResolver(bridge, type) : undefined,
    authMethodId: type.acp?.authMethodId,
    clientInfo: { name: 'dsh-agent-proxy', version: '0.1.0' },
  }).start()
  try {
    await client.initialize()
  } catch (error) {
    await client.close()
    throw readableError(error)
  }
  state.client = client
  return client
}

/** Ensure a client for this bridge exists (restarting a dead adapter). */
async function ensureClient(bridge, type, cwd, log) {
  const state = acpState(bridge)
  if (state.client !== undefined && state.client.closed !== true && state.client.exitInfo === null) {
    return state.client
  }
  if (state.starting !== undefined) return await state.starting
  const permission = type.acp?.permission ?? 'ask'
  state.starting = startClient({ type, cwd, log, permission, state, bridge })
    .then(client => {
      state.starting = undefined
      return client
    })
    .catch(error => {
      state.starting = undefined
      throw error
    })
  return await state.starting
}

/** Pick up or create the ACP session for this DSH session. */
async function openSession(bridge, client, type, cwd, store, log) {
  const state = acpState(bridge)
  const record = store?.get(bridge.sessionId)
  const previous = typeof record?.acpSessionId === 'string' ? record.acpSessionId : undefined
  if (previous !== undefined && client.supportsLoadSession) {
    try {
      state.replaying = true
      const result = await client.loadSession(previous, cwd)
      state.sessionId = previous
      state.sessionResult = result
      // `session/load` replays stored history as `session/update`; let it settle
      // so replayed text is never mistaken for the next prompt's answer and
      // never rewrites the session's todo list.
      await new Promise(resolve => setTimeout(resolve, 350))
      state.replaying = false
      log(`resumed ACP session ${previous}`)
      return
    } catch (error) {
      log(`session/load failed for ${previous}: ${String(error)}; starting a new ACP session`)
    }
  } else if (previous !== undefined) {
    log('adapter cannot load sessions; starting a new ACP session (DSH history is not replayed)')
  }
  const created = await client.newSession(cwd)
  state.sessionId = created.sessionId
  state.sessionResult = created
  store?.set(bridge.sessionId, {
    typeId: type.id,
    transport: 'acp',
    acpSessionId: created.sessionId,
    cwd,
  })
}

/** Ensure the ACP client and session exist; returns the live session result. */
async function acpReady(bridge, type, cwd, log, store) {
  const state = acpState(bridge)
  if (state.sessionId !== undefined && state.sessionResult !== undefined) {
    return { client: state.client, sessionId: state.sessionId, result: state.sessionResult }
  }
  if (state.opening !== undefined) return await state.opening
  state.opening = (async () => {
    const client = await ensureClient(bridge, type, cwd, log)
    await openSession(bridge, client, type, cwd, store, log)
    return { client: state.client, sessionId: state.sessionId, result: state.sessionResult }
  })()
  try {
    return await state.opening
  } finally {
    state.opening = undefined
  }
}

/** Publish this type's ACP capability snapshot into the DSH model catalog. */
function publishCatalog(catalog, onCatalogChanged, type, result, log) {
  if (catalog === undefined || result === undefined) return
  try {
    if (catalog.record(type.id, result) && typeof onCatalogChanged === 'function') {
      onCatalogChanged(type.id)
    }
  } catch (error) {
    log(`catalog update failed: ${String(error)}`)
  }
}

/** Apply the selected model and thinking level to the ACP session. */
async function applySessionConfig({ client, sessionId, type, acpModelId, reasoningEffort, catalog, log }) {
  const snapshot = catalog?.get(type.id)
  if (snapshot === undefined) return
  if (acpModelId !== undefined && snapshot.modelConfigId !== undefined && snapshot.currentModelId !== acpModelId) {
    try {
      await client.request('session/set_config_option', {
        sessionId,
        configId: snapshot.modelConfigId,
        value: acpModelId,
      })
      snapshot.currentModelId = acpModelId
      log(`model set: ${type.id} -> ${acpModelId}`)
    } catch (error) {
      log(`set model failed (${String(error)}), trying session/set_model`)
      try {
        await client.request('session/set_model', { sessionId, modelId: acpModelId })
        snapshot.currentModelId = acpModelId
      } catch (nested) {
        log(`set_model failed: ${String(nested)}`)
      }
    }
  }
  if (reasoningEffort !== undefined && snapshot.thought !== undefined) {
    if (!snapshot.thought.values.includes(reasoningEffort)) {
      log(`thinking level ${String(reasoningEffort)} not offered by ${type.id}; leaving it unchanged`)
      return
    }
    if (snapshot.thought.current === reasoningEffort) return
    try {
      await client.request('session/set_config_option', {
        sessionId,
        configId: snapshot.thought.configId,
        value: reasoningEffort,
      })
      snapshot.thought.current = reasoningEffort
      log(`thinking level set: ${type.id} -> ${reasoningEffort}`)
    } catch (error) {
      log(`set thinking level failed: ${String(error)}`)
    }
  }
}

/**
 * Convert ACP's cumulative session token usage into one step's incremental
 * accounting (DSH records usage per model call, the footer sums the steps).
 */
function usageDelta(state, usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  const pick = name => (typeof usage[name] === 'number' && Number.isFinite(usage[name]) ? usage[name] : 0)
  const next = {
    inputTokens: pick('inputTokens'),
    outputTokens: pick('outputTokens'),
    totalTokens: pick('totalTokens'),
    cacheReadTokens: pick('cachedReadTokens'),
    cacheWriteTokens: pick('cachedWriteTokens'),
    reasoningTokens: pick('thoughtTokens'),
  }
  const previous = state.lastUsage
  state.lastUsage = next
  const delta = {
    inputTokens: Math.max(0, next.inputTokens - (previous?.inputTokens ?? 0)),
    outputTokens: Math.max(0, next.outputTokens - (previous?.outputTokens ?? 0)),
  }
  const total = Math.max(0, next.totalTokens - (previous?.totalTokens ?? 0))
  if (total > 0) delta.totalTokens = total
  const cacheRead = next.cacheReadTokens - (previous?.cacheReadTokens ?? 0)
  if (cacheRead > 0) delta.cacheReadTokens = cacheRead
  const cacheWrite = next.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0)
  if (cacheWrite > 0) delta.cacheWriteTokens = cacheWrite
  const reasoning = next.reasoningTokens - (previous?.reasoningTokens ?? 0)
  if (reasoning > 0) delta.reasoningTokens = reasoning
  if (delta.inputTokens === 0 && delta.outputTokens === 0 && delta.totalTokens === undefined) return undefined
  return delta
}

/** Track one ACP tool-call update, merging incremental updates by id. */
function mergeToolCall(state, active, update) {
  const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
  if (id === undefined) return undefined
  if (!active.callIds.includes(id)) active.callIds.push(id)
  const previous = state.toolCalls.get(id) ?? {}
  const next = { ...previous, ...update, id }
  state.toolCalls.set(id, next)
  return next
}

/** Completed or failed tool calls that have not been shown yet. */
function takeSettledCalls(state, active) {
  const settled = []
  for (const id of active.callIds) {
    if (active.emitted.has(id)) continue
    const call = state.toolCalls.get(id)
    if (call === undefined) continue
    if (call.status !== 'completed' && call.status !== 'failed') continue
    active.emitted.add(id)
    settled.push(call)
  }
  return settled
}

/** Stream assistant text and reasoning until the turn ends or a tool settles. */
async function* pumpTurn({ bridge, state, active, stream, log, catalog, onCatalogChanged }) {
  for (;;) {
    const { value, done } = await active.iterator.next()
    if (done) return { kind: 'end' }
    if (value.kind === 'update') {
      const update = value.update
      if (update === null || typeof update !== 'object') continue
      if (update.sessionUpdate === 'usage_update') {
        // ACP reports the live context window here; publish it as this type's
        // model context so the composer's context meter is truthful.
        if (catalog !== undefined && catalog.recordContext(bridge.type.id, update.size) && typeof onCatalogChanged === 'function') {
          onCatalogChanged(bridge.type.id)
        }
        continue
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        mergeToolCall(state, active, update)
        const settled = takeSettledCalls(state, active)
        if (settled.length > 0) return { kind: 'tools', calls: settled }
        continue
      }
      applyUpdate(stream, update, log, bridge, state)
      if (stream.pending.length > 0) yield* stream.drain()
      continue
    }
    if (value.kind === 'done') {
      active.stopReason = value.stopReason
      active.usage = value.usage
      return { kind: 'end' }
    }
    if (value.kind === 'error') return { kind: 'error', error: value.error }
  }
}

/** Map ACP plan entries onto the DSH `todo/write` whole-list shape. */
function planTodos(entries) {
  if (!Array.isArray(entries)) return []
  const statuses = new Set(['pending', 'in_progress', 'completed'])
  return entries
    .map(entry => {
      if (entry === null || typeof entry !== 'object') return undefined
      const content = typeof entry.content === 'string' ? entry.content.trim() : ''
      if (content === '') return undefined
      const status = statuses.has(entry.status) ? entry.status : 'pending'
      return { content, status }
    })
    .filter(todo => todo !== undefined)
}

/**
 * Publish an ACP plan snapshot as the session's task list. `todo/write` is a
 * known, log-only event type whose projection feeds the UI's todo card.
 */
function publishPlan(bridge, state, entries, log) {
  if (state.replaying) return
  const todos = planTodos(entries)
  if (todos.length === 0) return
  const serialized = JSON.stringify(todos)
  if (state.lastPlan === serialized) return
  state.lastPlan = serialized
  const agent = bridge.ctx.agents.get(bridge.sessionId)
  if (agent === undefined) return
  try {
    agent.session.append('todo/write', { todos })
    log(`plan mapped to todos (${todos.length})`)
  } catch (error) {
    log(`todo/write failed: ${String(error)}`)
  }
}

/** Map one ACP `session/update` onto stream chunks. */
function applyUpdate(stream, update, log, bridge, state) {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = update.content?.type === 'text' ? update.content.text : undefined
      if (typeof text === 'string') stream.text(text)
      return
    }
    case 'agent_thought_chunk': {
      const text = update.content?.type === 'text' ? update.content.text : undefined
      if (typeof text === 'string') stream.reasoning(text)
      return
    }
    case 'plan':
      publishPlan(bridge, state, update.entries, log)
      return
    case 'user_message_chunk':
    case '__closed':
      return
    default:
      log(`ignored session update: ${String(update.sessionUpdate)}`)
  }
}

/** Forget the current ACP session (next use opens a fresh one). */
function resetSession(state, store, sessionId) {
  state.sessionId = undefined
  state.sessionResult = undefined
  state.prompt = undefined
  state.lastUsage = undefined
  state.lastPlan = undefined
  if (store !== undefined && sessionId !== undefined) store.delete(sessionId)
}

/** Start extension-state observation only for pi/pie after exact ACP identity exists. */
function ensurePiActivity(bridge, type) {
  if (!['pi', 'pie'].includes(type.id)) return
  if (bridge.piActivityNativeId !== bridge.acp?.sessionId) {
    void bridge.piActivity?.dispose().catch(error => bridge.log(`pi activity reset: ${String(error)}`))
    bridge.piActivity = undefined
    bridge.piActivityNativeId = bridge.acp?.sessionId
  }
  bridge.piActivity ??= createPiActivity(bridge, { mapPath: process.env.DSH_AGENT_PROXY_PI_SESSION_MAP })
  bridge.piActivity.start()
}

export const acpTransport = {
  /**
   * Open the connection and session without prompting, so the model catalog and
   * thinking levels are known before the first turn (and as soon as a session
   * selects this type).
   */
  async prepare({ bridge, type, cwd, log, store, catalog, onCatalogChanged, onDefaultModel }) {
    const ready = await acpReady(bridge, type, cwd, log, store)
    publishCatalog(catalog, onCatalogChanged, type, ready.result, log)
    ensurePiActivity(bridge, type)
    // Tell the session which concrete model this adapter actually runs, so the
    // composer shows `jkl/Grok 4.7` instead of the bare type name.
    const current = catalog?.get(type.id)?.currentModelId
    if (typeof current === 'string' && current !== '' && typeof onDefaultModel === 'function') {
      try {
        onDefaultModel(bridge.sessionId, type.id, current)
      } catch (error) {
        log(`default model report failed: ${String(error)}`)
      }
    }
    return ready
  },

  async *run({ bridge, prompt, options, cwd, type, log, store, catalog, onCatalogChanged, onDefaultModel, acpModelId, reasoningEffort }) {
    const state = acpState(bridge)
    let attempt = 0
    for (;;) {
      let ready = await acpReady(bridge, type, cwd, log, store)
      publishCatalog(catalog, onCatalogChanged, type, ready.result, log)
    ensurePiActivity(bridge, type)

      let active = state.prompt
      if (active === undefined) {
        if (state.forceFresh === true) {
          state.forceFresh = false
          resetSession(state, store, bridge.sessionId)
          ready = await acpReady(bridge, type, cwd, log, store)
          publishCatalog(catalog, onCatalogChanged, type, ready.result, log)
    ensurePiActivity(bridge, type)
        }
        await applySessionConfig({
          client: ready.client,
          sessionId: ready.sessionId,
          type,
          acpModelId,
          reasoningEffort,
          catalog,
          log,
        })
        active = {
          iterator: ready.client.prompt({ sessionId: ready.sessionId, text: nextExternalPrompt(bridge, options.messages, prompt) || 'Continue after the completed background operation; do not repeat the original command.', signal: options.signal }),
          stopReason: 'end_turn',
          callIds: [],
          emitted: new Set(),
        }
        state.prompt = active
      }

      const stream = new ChunkStream()
      let keepAlive = false
      let retrying = false
      try {
        for (;;) {
          const step = yield* pumpTurn({ bridge, state, active, stream, log, catalog, onCatalogChanged })
          if (step.kind === 'tools') {
            // Show the settled external tool calls as native DSH tool rows, then
            // let the loop execute them; the next step continues this same turn.
            if (bridge.piActivity) {
              for (const call of step.calls) await bridge.piActivity.tool(call, externalResultObjects(call), toolOutputText(call))
              bridge.piActivity.poll()
            }
            const mapped = step.calls.map(call => ({ call, native: prepareNativeToolReport(call, bridge) }))
              .filter(entry => entry.native !== undefined)
            // ACP-private tools and subagent controls without a faithful native
            // representation remain diagnostics only; do not invent a generic UI.
            if (mapped.length === 0) continue
            stream.closeBlock()
            for (const { call, native } of mapped) {
              log(`emit native tool kind=${String(call.kind)} native=${native.name}`)
              stream.toolCall({ id: call.id, name: native.name, args: native.args })
            }
            keepAlive = true
            stream.finish({ kind: 'tool-calls' })
            yield* stream.drain()
            return
          }
          if (step.kind === 'error') {
            const message = step.error instanceof Error ? step.error.message : String(step.error)
            const contextExhausted = /prompt is too long|context.{0,20}(window|length)|too many tokens/i.test(message)
            if (contextExhausted && attempt === 0) {
              // A restored session can already sit past the adapter's context
              // window. Retry this same prompt once on a fresh external session.
              attempt += 1
              retrying = true
              yield* stream.drain()
              log('adapter context exhausted; retrying this prompt on a fresh ACP session')
              resetSession(state, store, bridge.sessionId)
              break
            }
            if (contextExhausted) {
              resetSession(state, store, bridge.sessionId)
              state.forceFresh = true
              log('adapter context exhausted again; the next turn starts a fresh ACP session')
            }
            stream.finish(finishReason(active.stopReason, options.signal))
            yield* stream.drain()
            throw readableError(step.error, ready.client.exitInfo)
          }
          // Turn ended: record this step's token usage before the terminal chunk.
          const delta = usageDelta(state, active.usage)
          if (delta !== undefined) {
            stream.usage(delta)
            log(`usage +${delta.inputTokens}in/+${delta.outputTokens}out`)
          }
          const cancelled = options.signal?.aborted === true || active.stopReason === 'cancelled'
          stream.finish(finishReason(active.stopReason, options.signal))
          yield* stream.drain()
          if (cancelled) log('ACP turn cancelled')
          return
        }
        if (retrying) continue
      } finally {
        if (!keepAlive && !retrying) state.prompt = undefined
      }
    }
  },

  async dispose(bridge) {
    await bridge.piActivity?.dispose()
    bridge.piActivity = undefined
    if (bridge.externalJobs) {
      await bridge.externalJobs.dispose()
      bridge.externalJobs = undefined
    }
    const state = bridge.acp
    if (state?.client === undefined) return
    state.prompt = undefined
    await state.client.close()
    bridge.acp = undefined
  },
}
