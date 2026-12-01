/** Archive exits the exact CLI; restoration waits for cleanup and resumes its saved identity. */
import { suspendTerminal } from './terminal-lifecycle.js'
import { ptyTransport } from './transports/pty.js'
import { decodeModelId } from './catalog.js'

export function registerTerminalArchive(ctx, { registry, types, store, provider, log }) {
  return ctx.inject(['workspaceRegistry', 'sessionController', 'agents'], owner => {
    const cleanup = new Map()
    const work = new Set()
    let disposed = false
    const track = promise => {
      work.add(promise)
      promise.then(() => work.delete(promise), error => { work.delete(promise); log(`terminal archive: ${String(error)}`) })
      return promise
    }
    const stop = ({ sessionId }) => {
      const bridge = registry.bridges.get(sessionId)
      if (bridge?.type.transport !== 'pty' || cleanup.has(sessionId)) return
      // The archive event is dispatched inside the workspace write queue. Own
      // the work here; do not hold that queue while the CLI flushes its files.
      const job = Promise.resolve().then(() => suspendTerminal(bridge, { archived: true }))
      cleanup.set(sessionId, job)
      track(job)
    }
    owner.on('workspace/session-stop', stop)
    owner.on('workspace/session-archived', stop)
    owner.on('workspace/session-unarchiving', async ({ sessionId }) => {
      const prior = cleanup.get(sessionId)
      if (prior) await prior
      cleanup.delete(sessionId)
      const record = store.get(sessionId)
      if (!record?.ptyType) return
      store.set(sessionId, { ptySuspended: false })
      track((async () => {
        // Wait for the archive transaction to release and actually remove the
        // id. Resolving an Agent while it is still archived is intentionally denied.
        for (let i = 0; i < 250 && !disposed; i++) {
          await new Promise(resolve => setTimeout(resolve, 20))
          if (owner.workspaceRegistry.archivedSessionIds.includes(sessionId)) continue
          const result = await owner.sessionController.resolveAgent(sessionId)
          if (result.error) throw result.error
          const selection = result.agent.model.current()
          const type = types.get(record.ptyType ?? decodeModelId(selection?.model).typeId)
          if (type?.transport !== 'pty') return
          const bridge = registry.bridgeFor(sessionId, type)
          await ptyTransport.prepare({ bridge, type, cwd: bridge.cwd, log: bridge.log })
          return
        }
      })())
    })
    owner.effect(() => async () => {
      disposed = true
      await Promise.allSettled([...work])
    }, 'agent-proxy.terminal-archive')
  })
}
