/**
 * Per-type ACP capability catalog.
 *
 * An ACP adapter tells us its available models and session configuration
 * options only after `session/new` (or `session/load`). This cache keeps the
 * newest snapshot per agent type so the model list, the reasoning-effort list,
 * and the outgoing `session/set_config_option` calls all agree on the same
 * vocabulary.
 *
 * Model ids cross the DSH boundary as `"<typeId>::<acpModelId>"`; a bare
 * `"<typeId>"` means "the type's own default model".
 */

const SEPARATOR = '::'

/** Encode a DSH model id for one external agent type. */
export function encodeModelId(typeId, acpModelId) {
  return acpModelId === undefined || acpModelId === null || acpModelId === ''
    ? typeId
    : `${typeId}${SEPARATOR}${acpModelId}`
}

/** Split a DSH model id into its agent type and optional ACP model id. */
export function decodeModelId(model) {
  const value = typeof model === 'string' ? model : ''
  const at = value.indexOf(SEPARATOR)
  if (at === -1) return { typeId: value, acpModelId: undefined }
  return { typeId: value.slice(0, at), acpModelId: value.slice(at + SEPARATOR.length) }
}

/** Read the select options of one ACP configuration option. */
function optionValues(option) {
  if (option === null || typeof option !== 'object') return []
  const options = Array.isArray(option.options) ? option.options : []
  return options
    .map(entry => (entry === null || typeof entry !== 'object' ? undefined : entry.value))
    .filter(value => typeof value === 'string')
}

/** The session's real model list plus its selectable reasoning levels. */
function snapshotFrom(sessionResult) {
  const result = sessionResult !== null && typeof sessionResult === 'object' ? sessionResult : {}
  const options = Array.isArray(result.configOptions) ? result.configOptions : []
  const modelOption = options.find(option => option?.category === 'model' || option?.id === 'model')
  const thoughtOption = options.find(option => option?.category === 'thought_level')
    ?? options.find(option => typeof option?.id === 'string' && /think|reason/i.test(option.id))
  const advertised = Array.isArray(result.models?.availableModels) ? result.models.availableModels : []
  const models = advertised
    .map(entry => (entry === null || typeof entry !== 'object' ? undefined : {
      id: entry.modelId,
      name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.modelId,
      ...(typeof entry.description === 'string' && entry.description !== '' ? { description: entry.description } : {}),
    }))
    .filter(entry => entry !== undefined && typeof entry.id === 'string')
  // Some adapters advertise no `models` array but do offer a model select
  // option (claude-agent-acp: sonnet/opus/haiku). Use those values instead.
  if (models.length === 0 && Array.isArray(modelOption?.options)) {
    for (const option of modelOption.options) {
      if (typeof option?.value !== 'string') continue
      models.push({
        id: option.value,
        name: typeof option.name === 'string' && option.name !== '' ? option.name : option.value,
        ...(typeof option.description === 'string' && option.description !== '' ? { description: option.description } : {}),
      })
    }
  }
  const modelValues = optionValues(modelOption)
  const thoughtValues = optionValues(thoughtOption)
  return {
    models,
    modelConfigId: typeof modelOption?.id === 'string' ? modelOption.id : 'model',
    currentModelId: typeof modelOption?.currentValue === 'string'
      ? modelOption.currentValue
      : typeof result.models?.currentModelId === 'string'
        ? result.models.currentModelId
        : (modelValues.length > 0 ? modelValues[0] : undefined),
    thought: thoughtOption === undefined || thoughtValues.length === 0
      ? undefined
      : {
          configId: thoughtOption.id,
          values: thoughtValues,
          names: Object.fromEntries((thoughtOption.options ?? [])
            .filter(entry => typeof entry?.value === 'string')
            .map(entry => [entry.value, typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.value])),
          current: typeof thoughtOption.currentValue === 'string' ? thoughtOption.currentValue : undefined,
        },
  }
}

/** Newest ACP capability snapshot per agent type. */
export class Catalog {
  constructor(log, persisted = {}) {
    this.log = log
    /** @type {Map<string, ReturnType<typeof snapshotFrom>>} */
    this.byType = new Map()
    for (const [typeId, snapshot] of Object.entries(persisted ?? {})) {
      if (snapshot === null || typeof snapshot !== 'object') continue
      const models = Array.isArray(snapshot.models) ? snapshot.models : []
      const thought = snapshot.thought !== null && typeof snapshot.thought === 'object' ? snapshot.thought : undefined
      if (models.length === 0 && thought === undefined) continue
      this.byType.set(typeId, {
        models,
        modelConfigId: typeof snapshot.modelConfigId === 'string' ? snapshot.modelConfigId : 'model',
        currentModelId: typeof snapshot.currentModelId === 'string' ? snapshot.currentModelId : undefined,
        thought,
        ...(typeof snapshot.contextWindow === 'number' ? { contextWindow: snapshot.contextWindow } : {}),
      })
    }
    if (this.byType.size > 0) this.log(`catalog restored for ${[...this.byType.keys()].join(',')}`)
  }

  /** Snapshot of every type, for durable persistence. */
  toJSON() {
    return Object.fromEntries(this.byType.entries())
  }

  /**
   * Record one session's ACP capabilities for its type.
   * @returns whether the snapshot changed (and listeners should refresh).
   */
  record(typeId, sessionResult) {
    const next = snapshotFrom(sessionResult)
    if (next.models.length === 0 && next.thought === undefined && this.byType.has(typeId)) return false
    const previous = this.byType.get(typeId)
    // A `session/load` response can omit the model list the earlier `session/new`
    // advertised. Never trade a populated catalog for an empty one.
    if (previous !== undefined) {
      if (next.models.length === 0 && previous.models.length > 0) next.models = previous.models
      if (next.thought === undefined && previous.thought !== undefined) next.thought = previous.thought
      if (next.currentModelId === undefined) next.currentModelId = previous.currentModelId
      if (next.contextWindow === undefined) next.contextWindow = previous.contextWindow
    }
    const serialized = JSON.stringify(next)
    if (previous !== undefined && JSON.stringify(previous) === serialized) return false
    this.byType.set(typeId, next)
    this.log(`catalog updated for ${typeId}: ${next.models.length} models, thinking=${next.thought === undefined ? 'no' : next.thought.values.join('/')}`)
    return true
  }

  /**
   * Remember the context window an ACP adapter reported for its session.
   * @returns whether the value changed.
   */
  recordContext(typeId, size) {
    if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return false
    const previous = this.byType.get(typeId)
    if (previous === undefined) {
      this.byType.set(typeId, { models: [], modelConfigId: 'model', currentModelId: undefined, thought: undefined, contextWindow: size })
      return true
    }
    if (previous.contextWindow === size) return false
    previous.contextWindow = size
    this.log(`context window for ${typeId}: ${size}`)
    return true
  }

  /** Merge one session's model list without clearing other knowledge. */

  /** The snapshot for one type, when a session has been opened. */
  get(typeId) {
    return this.byType.get(typeId)
  }

  /** Look up one ACP model entry by its id. */
  model(typeId, acpModelId) {
    return this.get(typeId)?.models.find(entry => entry.id === acpModelId)
  }

  /** Reasoning efforts advertised by the type's ACP adapter. */
  efforts(typeId) {
    const thought = this.get(typeId)?.thought
    if (thought === undefined) return []
    return thought.values.map(value => ({ id: value, name: thought.names[value] ?? value }))
  }
}
