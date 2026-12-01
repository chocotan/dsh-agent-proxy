/**
 * dsh-agent-proxy — run external AI CLI agents as DeepSeek Harness sessions.
 *
 * The plugin owns one Host row and three responsibilities:
 *
 * 1. Publish the `agent-proxy` LLM provider route. Its models are the
 *    configured agent types and, once an adapter reports them, the concrete
 *    models and thinking levels that agent offers. Session "type" selection
 *    therefore travels through the ordinary model selector, and the DSH agent
 *    loop keeps owning turns, streaming, persistence, resume and cancellation.
 * 2. Keep the DSH model catalog in sync with each ACP adapter's own model list
 *    and thinking levels.
 * 3. Own the external process lifecycle: a per-session bridge starts the ACP
 *    adapter on demand, applies the selected model/thinking level, serializes
 *    prompts, forwards cancellation, and tears everything down with the agent.
 */
import { createDebug } from './src/debug.js'
import { AgentTypes, normalizeTypes } from './src/agent-types.js'
import { BridgeRegistry, registerTransport } from './src/bridges.js'
import { createAdapter } from './src/adapter.js'
import { BindingStore, CatalogStore } from './src/store.js'
import { Catalog, decodeModelId, encodeModelId } from './src/catalog.js'
import { acpTransport } from './src/transports/acp.js'
import { createShadowDefinition, NATIVE_SHADOW_NAMES } from './src/tools.js'
import { cliTransport } from './src/transports/cli.js'
import { ptyTransport } from './src/transports/pty.js'
import { registerTerminalApi } from './src/terminal-api.js'
import { registerTerminalArchive } from './src/terminal-archive.js'
import { registerPiActivityApi } from './src/pi-activity-api.js'
import { registerTerminalTitles } from './src/terminal-titles.js'
import { registerTerminalRunningSource } from './src/terminal-running.js'
import { registerExtraTerminalRunningSources } from './src/terminal-running-extra.js'
import { isReportOnlyDefinition, executeLegacyReport } from './src/legacy-report.js'

export const name = 'dsh-agent-proxy'
export const inject = ['llm', 'agents']

export function apply(ctx, config = {}) {
  const log = createDebug(config.debug === true || process.env.DSH_AGENT_PROXY_DEBUG === '1')
  const provider = typeof config.provider === 'string' && config.provider !== ''
    ? config.provider
    : 'agent-proxy'
  const types = new AgentTypes(normalizeTypes(config))
  const store = new BindingStore(log.child('store')).load()
  const catalogStore = new CatalogStore(log.child('catalog')).load()
  const catalog = new Catalog(log, catalogStore.all())
  const notifyCatalogChanged = typeId => {
    try {
      if (typeof typeId === 'string') {
        const snapshot = catalog.get(typeId)
        if (snapshot !== undefined) catalogStore.set(typeId, snapshot)
      }
      ctx.emit('llm/models-updated', provider)
    } catch (error) {
      log(`catalog notification failed: ${String(error)}`)
    }
  }
  const toolOutputs = new Map()

  /**
   * Name the concrete model the external agent is really running.
   *
   * Selecting only a type leaves the session on `agent-proxy/<type>`, which the
   * composer can only label with the type. Once the ACP session reports its own
   * current model, record it as the session selection so the chip shows the real
   * model and its thinking level.
   */
  const onDefaultModel = (sessionId, typeId, acpModelId) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return
    const target = encodeModelId(typeId, acpModelId)
    const current = agent.model.current()
    if (current?.provider !== provider || current.model === target) return
    if (decodeModelId(current.model).acpModelId !== undefined) return
    try {
      void agent.runMaintenance(async () => {
        await new Promise(resolve => setTimeout(resolve, 0))
        try {
          agent.model.select({ provider, model: target })
          log(`session default model: ${sessionId} -> ${target}`)
        } catch (error) {
          log(`default model select failed: ${sessionId}: ${String(error)}`)
        }
      })
    } catch (error) {
      log(`default model deferred: ${sessionId}: ${String(error)}`)
    }
  }

  const registry = new BridgeRegistry({
    ctx,
    types,
    log,
    store,
    catalog,
    onCatalogChanged: notifyCatalogChanged,
    toolOutputs,
    onDefaultModel,
  })
  registerTransport('acp', acpTransport)
  registerTransport('cli', cliTransport)
  registerTransport('pty', ptyTransport)
  log(`apply provider=${provider} types=${types.values().map(type => `${type.id}/${type.transport}`).join(',')}`)

  const disposers = []
  ctx.effect(() => registerExtraTerminalRunningSources(registerTerminalRunningSource), 'agent-proxy.terminal-running-native')
  registerTerminalApi(ctx, { registry, types, provider, log })
  registerPiActivityApi(ctx, { registry, types, provider, log })
  registerTerminalArchive(ctx, { registry, types, store, provider, log })
  registerTerminalTitles(ctx, { registry, types, store, log })

  // --- optional: one agent-preset card per type -------------------------
  // Off by default: the type is selected through the model selector, not the
  // task-mode picker. Set `presets: true` to also publish cards.
  if (config.presets === true) {
    ctx.inject(['agentPresets'], (presetCtx) => {
      const presets = presetCtx.agentPresets
      if (presets === undefined) return
      for (const type of types.visible()) {
        const definition = {
          id: type.presetId,
          name: type.title,
          description: type.description,
          order: type.order,
          plugins: type.presetPlugins,
        }
        presetCtx.effect(() => {
          let cancelled = false
          let unregister
          Promise.resolve(presets.register(definition)).then(
            value => {
              if (cancelled) void value()
              else unregister = value
            },
            error => {
              const message = String(error)
              if (!message.includes('Duplicate agent preset')) {
                log(`preset registration failed: ${type.presetId}: ${message}`)
              }
            },
          )
          return () => {
            cancelled = true
            if (unregister !== undefined) void unregister()
          }
        }, `agent-proxy.preset(${type.presetId})`)
      }
    })
  }

  // The external agent's tool calls are surfaced as native DSH tool rows. The
  // loop executes a synthetic tool for each one, so that tool must be
  // registered on the *agent's* scope (native sessions never see it).
  const toolDisposers = new Map()
  const legacyShadows = new Map()
  const ensureTool = sessionId => {
    if (toolDisposers.has(sessionId)) return
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return
    const disposers = []
    // Report-only scoped shadows preserve native DSH views without executing
    // operations a second time; inherited tools are shadowed at this agent scope.
    const nativeNames = []
    const legacyNames = new Set()
    for (const name of NATIVE_SHADOW_NAMES) {
      try {
        disposers.push(agent.ctx.tools.register(
          createShadowDefinition(name, callId => (callId === undefined ? undefined : toolOutputs.get(callId))),
        ))
        nativeNames.push(name)
      } catch (error) {
        // Early generations lost their foreign-context disposers. Reuse only
        // those identifiable report registrations; never intercept a real tool.
        const existing = agent.ctx.tools.get(name, agent)
        if (isReportOnlyDefinition(existing)) { nativeNames.push(name); legacyNames.add(name) }
        else log(`shadow tool "${name}" failed for ${sessionId}: ${String(error)}`)
      }
    }
    toolDisposers.set(sessionId, () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {}
      }
    })
    legacyShadows.set(sessionId, legacyNames)
    registry.markNative(sessionId, nativeNames)
    log(`tools registered for ${sessionId}: [${nativeNames.join(',')}]`)
  }

  disposers.push(ctx.on('tools/execute', async (exec, next) => {
    if (!exec.agent || !legacyShadows.get(exec.agent.id)?.has(exec.name) || !toolOutputs.has(exec.callId)) return next()
    return executeLegacyReport(exec, id => toolOutputs.get(id))
  }))

  registry.ensureTools = ensureTool

  /** Open the agent early for a session whose selected model belongs to us. */
  const prefetchForModel = (sessionId, model) => {
    if (typeof model !== 'string') return
    const { typeId } = decodeModelId(model)
    const type = types.get(typeId)
    if (type === undefined) return
    if (type.transport === 'pty' && ctx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId)) return
    ensureTool(sessionId)
    registry.prefetch(sessionId, type)
  }

  // Selecting a type in the model selector records `model/selection`; open its
  // ACP session so the concrete model list and thinking levels become selectable.
  disposers.push(ctx.on('session/event', (session, event) => {
    if (event?.type !== 'model/selection') return
    if (event.data?.provider !== provider) return
    prefetchForModel(session.id, event.data.model)
  }))

  // Existing Agents survive a bundle reload: reconstruct observers for their
  // recorded selections too, rather than waiting for another model selection.
  for (const agent of ctx.agents.list()) {
    const current = agent.model.current()
    if (current?.provider === provider) prefetchForModel(agent.id, current.model)
  }

  // A resumed session restores its recorded selection without an event; also
  // covers sessions created from one of our optional preset cards.
  disposers.push(ctx.on('agent/created', ({ agent }) => {
    const current = agent.model.current()
    if (current?.provider === provider) prefetchForModel(agent.id, current.model)
  }))

  const typeForSession = sessionId => {
    const presets = ctx.get('agentPresets')
    const agent = ctx.agents.get(sessionId)
    if (presets === undefined || agent === undefined) return undefined
    let presetId = null
    try {
      presetId = presets.presetForSession(agent.session)
    } catch {
      presetId = null
    }
    return types.getByPreset(presetId ?? '')
  }

  // A preset card pins the provider route; selecting a model does that already.
  // This also keeps cards left over from an earlier plugin generation working.
  {
    const pinRoute = (sessionId, type) => {
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) return
      const current = agent.model.current()
      if (current?.provider === provider && current?.model === type.id) {
        prefetchForModel(sessionId, type.id)
        return
      }
      try {
        void agent.runMaintenance(async () => {
          // The maintenance task starts inside the selection transaction whose
          // append is still publishing; yield one macrotask first.
          await new Promise(resolve => setTimeout(resolve, 0))
          try {
            agent.model.select({ provider, model: type.id })
            log(`route pinned: ${sessionId} -> ${provider}/${type.id}`)
            prefetchForModel(sessionId, type.id)
          } catch (error) {
            log(`route pin failed: ${sessionId}: ${String(error)}`)
          }
        })
      } catch (error) {
        log(`route pin deferred: ${sessionId}: ${String(error)}`)
      }
    }
    disposers.push(ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
      const type = types.getByPreset(agentPreset)
      if (type !== undefined) pinRoute(sessionId, type)
    }))
    disposers.push(ctx.on('agent/created', ({ agent }) => {
      const type = typeForSession(agent.id)
      if (type !== undefined) pinRoute(agent.id, type)
    }))
  }

  // `/terminal [agent]` turns the current blank session into a terminal session
  // in this workspace, exactly like a normal conversation lives in its project.
  ctx.inject(['commands'], commandCtx => {
    const commands = commandCtx.commands
    if (commands === undefined) return
    commandCtx.effect(() => commands.register({
      definitionId: '@local/dsh-agent-proxy/terminal',
      name: 'terminal',
      description: 'Run a CLI agent in this session\'s workspace terminal (pi | pie | codex | claude)',
      input: { hint: '<agent>' },
      handler: async ({ agent, rawInput }) => {
        const wanted = String(rawInput ?? '').trim()
        const pick = wanted === '' ? 'pi' : wanted
        const terminalType = types.get(`${pick}-tui`) ?? types.get(pick)
        if (terminalType === undefined || terminalType.transport !== 'pty') {
          return { kind: 'error', text: `unknown terminal agent "${pick}" (available: ${types.values().filter(t => t.transport === 'pty').map(t => t.id.replace(/-tui$/, '')).join(', ')})` }
        }
        try {
          // Command execution already owns the idle maintenance phase. Starting
          // runMaintenance here again rejects, which the previous handler hid.
          agent.model.select({ provider, model: terminalType.id })
          const bridge = registry.bridgeFor(agent.id, terminalType)
          await ptyTransport.prepare({ bridge, type: terminalType, cwd: bridge.cwd, log: bridge.log })
          return { kind: 'success', text: `已打开 ${terminalType.title}，目录：${bridge.cwd}` }
        } catch (error) {
          return { kind: 'error', text: `终端创建失败：${error instanceof Error ? error.message : String(error)}` }
        }
      },
    }), 'agent-proxy.command(/terminal)')
  })

  disposers.push(ctx.on('agent/disposed', ({ agent }) => {
    toolDisposers.delete(agent.id)
    legacyShadows.delete(agent.id)
    void registry.disposeSession(agent.id)
  }))

  // --- provider route ----------------------------------------------------
  const adapter = createAdapter({ ctx, provider, types, registry, catalog, log })
  disposers.push(ctx.llm.registerAdapter([provider], adapter))

  ctx.effect(() => async () => {
    log('dispose')
    const pending = []
    for (const dispose of disposers.splice(0)) {
      try { pending.push(Promise.resolve(dispose())) }
      catch (error) { log(`disposer failed: ${String(error)}`) }
    }
    // Registrations on an Agent context have two owners. Unload our side too,
    // otherwise the next generation collides with stale report-only tools.
    for (const dispose of toolDisposers.values()) {
      try { pending.push(Promise.resolve(dispose())) } catch {}
    }
    toolDisposers.clear()
    legacyShadows.clear()
    await Promise.allSettled(pending)
    await registry.dispose()
  }, 'agent-proxy.dispose()')
}
