/**
 * Per-session bridge registry.
 *
 * One Bridge exists per DSH session that runs an external agent. It owns the
 * external process (ACP child or CLI subprocess), serializes prompts for that
 * session, forwards cancellation, publishes the adapter's model catalog, and is
 * disposed with the DSH agent.
 */
import { echoTransport } from './transports/echo.js'
import { startGoalMirror } from './goals.js'

const TRANSPORTS = new Map([['echo', echoTransport]])

/** Register one transport implementation. */
export function registerTransport(name, implementation) {
  TRANSPORTS.set(name, implementation)
}

/** The transport implementing one type, if any. */
export function transportFor(type) {
  return TRANSPORTS.get(type.transport)
}

/** Read the effective working directory for one live session. */
function sessionCwd(ctx, sessionId) {
  const agent = ctx.agents.get(sessionId)
  const session = agent?.session
  if (session !== undefined) {
    const directory = ctx.get('workingDirectory')
    if (directory !== undefined) {
      try {
        const value = directory.get(session)
        if (typeof value === 'string' && value !== '') return value
      } catch {}
    }
    const cwd = session.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') return cwd
  }
  return process.cwd()
}

/** Extract the text blocks of one message. */
function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * The human prompt of one request.
 *
 * A loop-built request also carries injected model-facing context (runtime
 * context, skill catalogs, notifications) as user-role messages. Only messages
 * whose source is the human (`kind === 'user'`) belong to the external agent;
 * when a request has none (a synthetic turn), fall back to the newest user text.
 */
export function lastUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    if (message.source?.kind !== 'user') continue
    const text = messageText(message)
    if (text !== '') return text
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = messageText(message)
    if (text !== '') return text
  }
  return ''
}

/** One session's external-agent bridge. */
export class Bridge {
  constructor({ ctx, sessionId, type, log, store, catalog, onCatalogChanged, toolOutputs }) {
    this.ctx = ctx
    this.sessionId = sessionId
    this.type = type
    this.log = log
    this.store = store
    this.terminalColorScheme = store?.get?.(sessionId)?.ptyColorScheme
    this.catalog = catalog
    this.onCatalogChanged = onCatalogChanged
    this.queue = Promise.resolve()
    this.disposed = false
    this.prepared = false
    this.goalStop = undefined
    /** Native DSH tool names whose views this session may reuse. */
    this.nativeTools = new Set()
    /** Report a concrete model back to the session so the composer names it. */
    this.onDefaultModel = undefined
    /** Per-call ACP output text, read back by the synthetic/shadow tools. */
    this.toolOutputs = toolOutputs ?? new Map()
  }

  /** Current working directory for the external process. */
  get cwd() {
    return sessionCwd(this.ctx, this.sessionId)
  }

  /** The transport implementation for this bridge's type. */
  get transport() {
    return transportFor(this.type)
  }

  /** Reflect the external agent's own goal ledger into this session's goal. */
  ensureGoalMirror() {
    if (this.goalStop !== undefined || this.disposed) return
    try {
      this.goalStop = startGoalMirror({ bridge: this, type: this.type, log: this.log })
    } catch (error) {
      this.log(`goal mirror failed to start: ${String(error)}`)
    }
  }

  /** Open the external connection/session ahead of the first prompt. */
  async prepare() {
    this.ensureGoalMirror()
    if (this.disposed || this.prepared) return
    const transport = this.transport
    if (transport === undefined || typeof transport.prepare !== 'function') return
    this.prepared = true
    try {
      await transport.prepare({
        bridge: this,
        type: this.type,
        cwd: this.cwd,
        log: this.log,
        store: this.store,
        catalog: this.catalog,
        onCatalogChanged: this.onCatalogChanged,
        onDefaultModel: this.onDefaultModel,
        toolOutputs: this.toolOutputs,
      })
    } catch (error) {
      this.prepared = false
      this.log(`prepare failed: ${String(error)}`)
    }
  }

  /**
   * Serialize one turn onto this session's external agent.
   * @returns an async generator yielding DSH stream chunks for that turn.
   */
  async *run(turn) {
    const previous = this.queue
    const settled = Promise.withResolvers()
    this.queue = settled.promise
    try {
      await previous
      if (this.disposed) throw new Error('this session agent has been disposed')
      const transport = this.transport
      if (transport === undefined) {
        throw new Error(`unknown transport "${this.type.transport}" for agent type "${this.type.id}"`)
      }
      this.ensureGoalMirror()
      this.prepared = true
      yield* transport.run({
        ...turn,
        bridge: this,
        store: this.store,
        catalog: this.catalog,
        onCatalogChanged: this.onCatalogChanged,
        onDefaultModel: this.onDefaultModel,
        toolOutputs: this.toolOutputs,
      })
    } finally {
      settled.resolve()
    }
  }

  /** Release every resource owned by this bridge. */
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.goalStop !== undefined) {
      try {
        this.goalStop()
      } catch {}
      this.goalStop = undefined
    }
    try {
      await this.transport?.dispose?.(this)
    } catch (error) {
      this.log(`dispose failed for ${this.sessionId}: ${String(error)}`)
    }
  }
}

/** Registry of live bridges keyed by DSH session id. */
export class BridgeRegistry {
  constructor({ ctx, types, log, store, catalog, onCatalogChanged, toolOutputs, onDefaultModel }) {
    this.ctx = ctx
    this.types = types
    this.log = log
    this.store = store
    this.catalog = catalog
    this.onCatalogChanged = onCatalogChanged
    this.onDefaultModel = onDefaultModel
    this.toolOutputs = toolOutputs ?? new Map()
    this.bridges = new Map()
    /** Native tool names per session, registered before the bridge exists. */
    this.nativeNames = new Map()
  }

  /** Record the native DSH tool names that were successfully shadowed. */
  markNative(sessionId, names) {
    this.nativeNames.set(sessionId, new Set(names))
  }

  /** The bridge for one session, created on first use. */
  bridgeFor(sessionId, type) {
    let bridge = this.bridges.get(sessionId)
    if (bridge === undefined) {
      bridge = new Bridge({
        ctx: this.ctx,
        sessionId,
        type,
        log: this.log.child(sessionId),
        store: this.store,
        catalog: this.catalog,
        onCatalogChanged: this.onCatalogChanged,
        onDefaultModel: this.onDefaultModel,
        toolOutputs: this.toolOutputs,
      })
      const native = this.nativeNames.get(sessionId)
      if (native !== undefined) bridge.nativeTools = native
      bridge.onDefaultModel = this.onDefaultModel
      this.bridges.set(sessionId, bridge)
      this.log(`bridge opened: ${sessionId} (${type.id}/${type.transport})`)
    } else if (bridge.type.id !== type.id) {
      this.log(`bridge type changed for ${sessionId}: ${bridge.type.id} -> ${type.id}`)
      const previous = bridge
      this.bridges.delete(sessionId)
      // A new type has a new owner. Never mutate a bridge while its asynchronous
      // teardown can still close resources belonging to the replacement.
      const disposal = previous.dispose()
      bridge = this.bridgeFor(sessionId, type)
      bridge.queue = Promise.resolve(disposal).catch(error => this.log(`previous bridge cleanup: ${String(error)}`))
    }
    return bridge
  }

  /** Open the external session (or terminal) early, as soon as a type is chosen. */
  prefetch(sessionId, type) {
    const transport = transportFor(type)
    if (typeof transport?.prepare !== 'function') return
    const bridge = this.bridgeFor(sessionId, type)
    void bridge.prepare()
  }

  /** Run one turn for a session, creating its bridge when needed. */
  async *run({ sessionId, type, options, acpModelId, reasoningEffort }) {
    // Guarantee the transcript tools exist before any tool call is emitted.
    try {
      this.ensureTools?.(sessionId)
    } catch (error) {
      this.log(`ensureTools failed: ${String(error)}`)
    }
    const bridge = this.bridgeFor(sessionId, type)
    this.log(`run ${sessionId}: nativeTools=${bridge.nativeTools.size}`)
    const prompt = lastUserText(options.messages)
    yield* bridge.run({
      prompt,
      options,
      cwd: bridge.cwd,
      type,
      types: this.types,
      log: this.log,
      acpModelId,
      reasoningEffort,
    })
  }

  /** Dispose one session's bridge. */
  async disposeSession(sessionId) {
    const bridge = this.bridges.get(sessionId)
    if (bridge === undefined) return
    this.bridges.delete(sessionId)
    this.log(`bridge closed: ${sessionId}`)
    await bridge.dispose()
  }

  /** Dispose every bridge (plugin unload). */
  async dispose() {
    const sessions = [...this.bridges.keys()]
    await Promise.allSettled(sessions.map(sessionId => this.disposeSession(sessionId)))
  }
}
