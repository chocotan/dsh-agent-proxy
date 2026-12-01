/**
 * The `agent-proxy` LLM adapter.
 *
 * DSH's agent loop drives every session: it assembles the prompt, opens a
 * turn/step, calls the selected provider route, and commits the reply into the
 * session log. This adapter claims one provider route whose "models" are the
 * configured external agent types (`codex`, `pi`, …) and, once a type's ACP
 * adapter has told us what it supports, the concrete models that agent offers.
 *
 * Conversation requests are forwarded to the external agent. Auxiliary requests
 * that the harness makes on the same route (`session-title`, `compaction`) are
 * answered locally: they must never become prompts for the external agent.
 */
import { decodeModelId, encodeModelId } from './catalog.js'

/** Read the text blocks of one message. */
function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** The newest user-role text in a request. */
function lastText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = messageText(message)
    if (text !== '') return text
  }
  return ''
}

/** Derive a short session title without calling any model. */
export function heuristicTitle(messages) {
  const text = lastText(messages)
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned === '') return '外部 agent 会话'
  const cut = [...cleaned].slice(0, 24).join('')
  return cleaned.length > [...cut].length ? `${cut}…` : cut
}

/** Collect every non-empty string value inside a JSON value. */
function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, out)
    return out
  }
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) collectStrings(entry, out)
  }
  return out
}

/** The session's first human prompt, read from the live session log. */
function firstHumanText(ctx, sessionId) {
  if (sessionId === undefined) return ''
  let agent
  try {
    agent = ctx.agents.get(sessionId)
  } catch {
    return ''
  }
  const events = agent?.session?.events
  if (!Array.isArray(events)) return ''
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'user') continue
    const text = lastText([event.data])
    if (text.trim() !== '') return text
  }
  return ''
}

/** Session title for an auxiliary `session-title` request. */
function titleFromTitleRequest(ctx, options) {
  const fromSession = firstHumanText(ctx, options.sessionId)
  if (fromSession !== '') return heuristicTitle([{ role: 'user', content: [{ type: 'text', text: fromSession }] }])
  const instruction = lastText(options.messages)
  const start = instruction.indexOf('[')
  if (start !== -1) {
    try {
      const strings = collectStrings(JSON.parse(instruction.slice(start)))
      if (strings.length > 0) {
        return heuristicTitle([{ role: 'user', content: [{ type: 'text', text: strings.join(' ').slice(0, 200) }] }])
      }
    } catch {}
  }
  return heuristicTitle(options.messages)
}

/** Yield one text block and a stop finish. */
function* textReply(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  if (text !== '') yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** Strip a redundant "Thinking: " style prefix from an ACP option name. */
function effortName(optionName, value) {
  if (typeof optionName !== 'string' || optionName === '') return value
  const prefixed = /^[^:]{1,24}:\s*(.+)$/.exec(optionName)
  return prefixed === null ? optionName : prefixed[1]
}

/**
 * Build the adapter object handed to `ctx.llm.registerAdapter`.
 * @param options.ctx - plugin context.
 * @param options.provider - provider route key.
 * @param options.types - {@link import('./agent-types.js').AgentTypes} registry.
 * @param options.registry - bridge registry.
 * @param options.catalog - ACP capability catalog.
 * @param options.log - scoped debug logger.
 */
export function createAdapter({ ctx, provider, types, registry, catalog, log }) {
  const typeLabel = type => ({ pi: 'pi', pie: 'pie', codex: 'Codex', claude: 'Claude' }[type?.id] ?? type?.title ?? 'Agent')
  const acpName = (type, model) => `${typeLabel(type)} ACP${model ? ` · ${model}` : ''}`
  const badgeFor = type => {
    if (type.transport === 'pty') return { text: 'PTY', tone: 'success' }
    return {
      text: type.transport === 'acp' ? 'ACP' : type.transport === 'cli' ? 'CLI' : 'DEV',
      tone: type.transport === 'echo' ? 'warning' : 'info',
    }
  }

  const adapter = {
    providerInfo(route) {
      return { id: route, name: 'AI CLI agents' }
    },

    // The runtime reads these three through the adapter contract directly, so
    // a duck-typed adapter must provide them (they mirror LlmAdapter defaults).
    providerRetryPolicy() {
      return undefined
    },

    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_route, _model, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes }
    },

    async listModels(route) {
      const models = []
      for (const type of types.visible().filter(type => type.transport === 'acp')) {
        const snapshot = catalog.get(type.id)
        const currentName = snapshot?.currentModelId === undefined
          ? undefined
          : snapshot.models.find(item => item.id === snapshot.currentModelId)?.name
        models.push({
          provider: route,
          id: type.id,
          // The bare type tracks whatever the external agent runs, so name that
          // concrete model here instead of leaving the composer guessing.
          name: acpName(type, currentName),
          ...(type.description === '' ? {} : { description: type.description }),
          badge: badgeFor(type),
        })
        if (snapshot === undefined || snapshot.models.length === 0) continue
        for (const entry of snapshot.models) {
          models.push({
            provider: route,
            id: encodeModelId(type.id, entry.id),
            name: acpName(type, entry.name),
            ...(entry.description === undefined ? {} : { description: entry.description }),
            badge: badgeFor(type),
          })
        }
      }
      return models
    },

    async resolveModel(route, model) {
      const { typeId, acpModelId } = decodeModelId(model)
      const type = types.get(typeId)
      const snapshot = catalog.get(typeId)
      const entry = acpModelId === undefined ? undefined : snapshot?.models.find(item => item.id === acpModelId)
      const efforts = catalog.efforts(typeId)
      const current = snapshot?.thought?.current
      const name = entry?.name
        ?? (acpModelId === undefined ? (type?.title ?? typeId) : acpModelId)
      return {
        provider: route,
        id: model,
        name: type?.transport === 'acp' ? acpName(type, entry?.name ?? (acpModelId === undefined ? snapshot?.models.find(item => item.id === snapshot.currentModelId)?.name : acpModelId)) : name,
        ...(entry?.description === undefined ? {} : { description: entry.description }),
        context: { contextWindow: snapshot?.contextWindow ?? type?.contextWindow ?? 200_000 },
        defaultMaxTokens: type?.maxTokens ?? 8192,
        inputModalities: ['text'],
        ...(efforts.length === 0
          ? {}
          : {
              reasoning: {
                efforts: efforts.map(effort => ({ id: effort.id, name: effortName(effort.name, effort.id) })),
                ...(current !== undefined && snapshot.thought.values.includes(current) ? { defaultEffort: current } : {}),
              },
            }),
      }
    },

    async prepareCall(route, model, signal) {
      const resolved = await adapter.resolveModel(route, model, signal)
      return { model: resolved, stream: options => adapter.stream(options) }
    },

    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* textReply(titleFromTitleRequest(ctx, options))
        return
      }
      if (options.purpose !== undefined) {
        // Compaction and any future auxiliary call: answer locally so an
        // external agent never receives harness-internal prompts.
        yield* textReply('（该会话由外部 CLI agent 驱动，此辅助请求未转发。）')
        return
      }
      const { typeId, acpModelId } = decodeModelId(options.model)
      const type = types.get(typeId)
      if (type === undefined) {
        throw new Error(`agent-proxy: unknown agent type "${String(typeId)}"`)
      }
      const initiator = ctx.agents.currentInitiator()
      const sessionId = options.sessionId ?? initiator?.id
      if (sessionId === undefined) {
        throw new Error('agent-proxy: no session identity on this request')
      }
      log(`stream ${sessionId}: ${type.id}/${acpModelId ?? 'default'} effort=${String(options.reasoningEffort)}`)
      yield* registry.run({
        sessionId,
        type,
        options,
        acpModelId,
        reasoningEffort: options.reasoningEffort,
      })
    },
  }
  return adapter
}
