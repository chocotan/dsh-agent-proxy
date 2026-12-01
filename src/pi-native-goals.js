/**
 * pie's built-in session goal, distinct from the optional pi-goal-x extension.
 *
 * Verified against installed @earendil-works/pi-coding-agent/dist/extensions/goal/index.js:
 * - GOAL_STATE_ENTRY = 'pie.goal', appendEntry(type, { goal });
 * - goal = { objective, status: active|paused|complete, rounds, maxRounds,
 *            createdAt, updatedAt }; null means clear;
 * - GoalSet/Get/Update return { goal, armed, roundsRemaining, ... } in details
 *   and as JSON text. No goal UUID and no scheduler.owner exist in this schema.
 * Only consume entries from the already validated exact native session/branch.
 */
const statuses = new Set(['active', 'paused', 'complete'])
const OWN_MAPPINGS = new WeakMap()

function normalizeGoal(value) {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (typeof value.objective !== 'string' || !value.objective.trim() || value.objective.length > 16_384) return undefined
  if (!statuses.has(value.status) || !Number.isInteger(value.rounds) || value.rounds < 0) return undefined
  if (!Number.isInteger(value.maxRounds) || value.maxRounds < 1 || value.maxRounds > 1000) return undefined
  if (!Number.isFinite(value.createdAt) || value.createdAt <= 0 || !Number.isFinite(value.updatedAt) || value.updatedAt < value.createdAt) return undefined
  return { objective: value.objective.trim(), status: value.status, rounds: value.rounds,
    maxRounds: value.maxRounds, createdAt: value.createdAt, updatedAt: value.updatedAt }
}
function toolGoal(entry) {
  const message = entry?.type === 'message' ? entry.message : undefined
  if (message?.role !== 'toolResult' || message.isError || !['GoalSet', 'GoalGet', 'GoalUpdate'].includes(message.toolName)) return undefined
  if (message.details && Object.hasOwn(message.details, 'goal')) return normalizeGoal(message.details.goal)
  for (const part of Array.isArray(message.content) ? message.content : []) {
    if (part?.type !== 'text' || typeof part.text !== 'string' || part.text.length > 128 * 1024) continue
    try {
      const value = JSON.parse(part.text)
      if (value && Object.hasOwn(value, 'goal')) return normalizeGoal(value.goal)
    } catch {}
  }
  return undefined
}

/** Last recognized native snapshot, undefined when absent; null explicitly clears. */
export function reduceNativeGoal(entriesOrEntry, previous = undefined) {
  if (Array.isArray(entriesOrEntry)) {
    let state = previous
    for (const entry of entriesOrEntry) state = reduceNativeGoal(entry, state)
    return state
  }
  const entry = entriesOrEntry
  let next
  if (entry?.type === 'custom' && entry.customType === 'pie.goal' && entry.data && Object.hasOwn(entry.data, 'goal')) {
    next = normalizeGoal(entry.data.goal)
  } else next = toolGoal(entry)
  return next === undefined ? previous : next
}

/** Read exact-session durable identity without borrowing another session's goal. */
function mappingFor(bridge, key) {
  const record = bridge.store?.get?.(bridge.sessionId)?.[key]
  return record && typeof record === 'object' ? record : OWN_MAPPINGS.get(bridge)?.[key]
}
function saveMapping(bridge, key, value) {
  const current = OWN_MAPPINGS.get(bridge) ?? {}
  OWN_MAPPINGS.set(bridge, { ...current, [key]: value })
  const stored = bridge.store?.get?.(bridge.sessionId)?.[key]
  if (JSON.stringify(stored) !== JSON.stringify(value)) bridge.store?.set?.(bridge.sessionId, { [key]: value })
}
function sameRef(view, mapping) {
  return !!view && !!mapping && view.id === mapping.id && view.revision === mapping.revision
}

/**
 * Synchronize a validated exact-session pie snapshot to the public DSH goal API.
 * A human-created/revised DSH goal wins. Native continuation never arms DSH.
 * Native rounds are retained in the sidecar; DSH's own round counter is not forged.
 */
export async function syncNativeGoal(bridge, nativeGoal) {
  if (nativeGoal === undefined) return { applied: false, reason: 'absent' }
  const normalized = normalizeGoal(nativeGoal)
  if (normalized === undefined) return { applied: false, reason: 'invalid' }
  const nativeId = bridge.acp?.sessionId
  if (typeof nativeId !== 'string' || !nativeId) return { applied: false, reason: 'identity' }
  const goals = bridge.ctx?.get?.('goals')
  const agent = bridge.ctx?.agents?.get?.(bridge.sessionId)
  if (!goals || !agent) return { applied: false, reason: 'unavailable' }
  const key = `pieNativeGoal:${nativeId}`
  const operation = async () => {
    const mapping = mappingFor(bridge, key)
    let view = goals.get(agent)
    // A different id or revision is another owner (including a user edit/clear).
    if (view && !sameRef(view, mapping)) return { applied: false, reason: 'manual' }
    if (!view && mapping?.id) return { applied: false, reason: 'manual' }
    if (normalized === null) {
      if (!view) return { applied: false, reason: 'unchanged' }
      goals.disarm(agent)
      const tombstone = goals.clear(agent, { id: view.id, revision: view.revision })
      saveMapping(bridge, key, { nativeId, cleared: true, revision: tombstone.revision })
      await flush(bridge, agent)
      return { applied: true, phase: 'cleared' }
    }
    // A native goal has no id; createdAt is its durable generation within this
    // exact native session. A new generation may replace only our own DSH goal.
    const identity = `${nativeId}:${normalized.createdAt}`
    let changed = false
    if (view && mapping.identity !== identity) {
      goals.disarm(agent)
      goals.clear(agent, { id: view.id, revision: view.revision })
      view = undefined
      changed = true
    }
    if (!view) {
      view = goals.create(agent, { objective: normalized.objective, maxGoalRounds: normalized.maxRounds })
      goals.disarm(agent)
      changed = true
    } else if (view.objective !== normalized.objective || view.maxGoalRounds !== normalized.maxRounds) {
      view = goals.edit(agent, { id: view.id, revision: view.revision }, {
        objective: normalized.objective, maxGoalRounds: normalized.maxRounds,
      })
      changed = true
    }
    const ref = () => ({ id: view.id, revision: view.revision })
    try {
      if (normalized.status === 'paused' && view.phase === 'active') { view = goals.pause(agent, ref()); changed = true }
      else if (normalized.status === 'complete' && view.phase !== 'complete') { view = goals.complete(agent, ref()); changed = true }
      else if (normalized.status === 'active' && ['paused', 'blocked'].includes(view.phase)) { view = goals.resume(agent, ref()); changed = true }
      // A completed native generation cannot legitimately return to active;
      // pie itself rejects that transition and requires GoalSet (new createdAt).
      else if (normalized.status === 'active' && view.phase === 'complete') return { applied: false, reason: 'invalid-transition' }
    } finally {
      goals.disarm(agent)
    }
    saveMapping(bridge, key, { nativeId, identity, id: view.id, revision: view.revision,
      nativeStatus: normalized.status, nativeRounds: normalized.rounds,
      nativeMaxRounds: normalized.maxRounds, nativeUpdatedAt: normalized.updatedAt })
    if (changed) await flush(bridge, agent)
    return { applied: changed, reason: changed ? undefined : 'unchanged', id: view.id, phase: view.phase }
  }
  // Goal APIs are also callable by tools during a running turn. Maintenance is
  // idle-only; calling it from ACP's own active turn would throw (agent.ts:204).
  return typeof agent.runMaintenance === 'function' && agent.status !== 'running'
    ? await agent.runMaintenance(operation) : await operation()
}
async function flush(bridge, agent) {
  const sessions = bridge.ctx?.get?.('sessions')
  if (sessions?.flush) await sessions.flush(agent.session)
}
