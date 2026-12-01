/** Owner-authenticated operations for workspace terminal entries. */
import { ptyTransport } from './transports/pty.js'
import { decodeModelId } from './catalog.js'
import { terminalActivitySnapshot } from './terminal-activity.js'
import { terminalError, terminalErrorPayload } from './terminal-errors.js'
import { setTerminalTitle } from './terminal-titles.js'

export const TERMINAL_API = '/api/agent-proxy/terminal'
const failure = (status, code, message) => terminalError(code, message, {}, status)

export function registerTerminalApi(ctx, { registry, types, provider, log }) {
  return ctx.inject(['connection', 'webServer', 'terminalController', 'agents', 'sessions'], apiCtx => {
    const pending = new Map()
    const send = (res, status, value) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    const selectedTypeOf = agent => {
      const selection = agent.model.current()
      return selection?.provider === provider ? types.get(decodeModelId(selection.model).typeId) : undefined
    }
    const requireAgent = sessionId => {
      const agent = apiCtx.agents.get(sessionId)
      if (!agent) throw failure(409, 'noSession', 'The workspace session is not connected')
      return agent
    }
    async function open(sessionId, typeId, colorScheme, locale) {
      const agent = requireAgent(sessionId)
      if (apiCtx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId)) throw failure(409, 'archived', 'Restore this archived terminal first')
      const selectedType = selectedTypeOf(agent)
      const requestedType = typeof typeId === 'string' ? types.get(typeId) : selectedType
      if (requestedType?.transport !== 'pty') throw failure(400, 'invalidType', 'Select a terminal or a supported CLI agent')
      if (agent.status !== 'idle') throw failure(409, 'agentBusy', 'Stop the current task before creating a terminal')
      const hasTurns = apiCtx.agents.turnBoundaryOf(agent.session).lastTurn > 0
      if (hasTurns && selectedType?.transport !== 'pty') throw failure(409, 'existingChat', 'Create a new terminal entry to keep this conversation')
      const bridge = registry.bridgeFor(sessionId, requestedType)
      if (colorScheme === 'light' || colorScheme === 'dark') {
        bridge.terminalColorScheme = colorScheme
        bridge.store?.set?.(sessionId, { ptyColorScheme: colorScheme })
      }
      const selection = agent.model.current()
      if (selection?.provider !== provider || selection.model !== requestedType.id) {
        await agent.runMaintenance(async () => agent.model.select({ provider, model: requestedType.id }))
      }
      const terminal = await ptyTransport.prepare({ bridge, type: requestedType, cwd: bridge.cwd, log: bridge.log })
      if (!terminal) throw failure(500, 'openFailed', 'Could not open terminal')
      // A terminal is a committed entry, not an unsent draft that New Session
      // can reuse. No user or assistant messages are fabricated.
      if (!hasTurns) {
        await agent.runMaintenance(async () => {
          if (apiCtx.agents.turnBoundaryOf(agent.session).lastTurn > 0) return
          const defaultTitle = requestedType.id === 'shell-tui' ? (String(locale ?? 'zh').startsWith('zh') ? '终端' : 'Terminal')
            : ({ 'pi-tui': 'pi', 'pie-tui': 'pie', 'codex-tui': 'Codex', 'claude-tui': 'Claude', 'agy-tui': 'agy', 'kimi-tui': 'Kimi', 'opencode-tui': 'OpenCode' }[requestedType.id] ?? requestedType.title)
          agent.session.append('session/title', { title: defaultTitle, messageSeqs: [], source: { kind: 'fallback' } })
          agent.session.append('turn/start', { turn: 1 })
          agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        })
      }
      await apiCtx.sessions.flush(agent.session)
      return { sessionId, typeId: requestedType.id, terminalId: terminal.id, info: terminal.info, cwd: bridge.cwd }
    }
    apiCtx.effect(() => apiCtx.webServer.register({
      kind: 'exact', path: TERMINAL_API,
      async handler(req, res) {
        const admitted = apiCtx.connection.admit(req)
        if ('rejection' in admitted) return send(res, admitted.rejection, { code: 'authRequired', error: 'Sign in to this DSH page again' })
        if (admitted.peer.principal.kind !== 'owner') return send(res, 403, { code: 'ownerOnly', error: 'Only the workspace owner can use the terminal' })
        try {
          let input
          if (req.method === 'GET') input = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams)
          else if (req.method === 'POST') {
            let text = ''
            for await (const chunk of req) {
              text += chunk.toString('utf8')
              if (Buffer.byteLength(text) > 16384) throw failure(413, 'requestTooLarge', 'The request is too large')
            }
            try { input = JSON.parse(text) } catch { throw failure(400, 'invalidRequest', 'Invalid terminal parameters') }
          } else throw failure(405, 'unsupportedMethod', 'Unsupported request method')
          if (req.method === 'GET' && input.activity === '1') {
            return send(res, 200, { terminals: await terminalActivitySnapshot(apiCtx, registry) })
          }
          const sessionId = input?.sessionId
          if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) throw failure(400, 'noSession', 'Missing workspace session ID')
          if (req.method === 'GET') {
            const agent = requireAgent(sessionId)
            const type = selectedTypeOf(agent)
            const owner = registry.bridges.get(sessionId)
            const terminal = owner?.pty?.opening ? undefined : owner?.pty?.terminal
            const info = terminal?.info
            return send(res, 200, {
              sessionId, typeId: type?.transport === 'pty' ? type.id : null,
              terminalId: info?.state === 'running' ? terminal.id : null, info: info ?? null,
              cwd: agent.session.header.cwd,
            })
          }
          if (input.action === 'title') {
            return send(res, 200, { sessionId, ...await setTerminalTitle(apiCtx, registry, sessionId, input.terminalId, input.title, { origin: 'osc' }) })
          }
          if (input.action === 'archive' || input.action === 'restore') {
            const workspaces = apiCtx.get('workspaceRegistry')
            if (!workspaces) throw failure(503, 'workspaceUnavailable', 'The workspace service is unavailable')
            if (input.action === 'archive') await workspaces.archiveSession(sessionId, { stopActivity: true })
            else await workspaces.unarchiveSession(sessionId)
            return send(res, 200, { sessionId, archived: input.action === 'archive' })
          }
          // The creation control and the terminal mount may race; serialize
          // both requests and re-check the latest state inside the transaction.
          const previous = pending.get(sessionId) ?? Promise.resolve()
          const job = previous.catch(() => {}).then(() => open(sessionId, input.typeId, input.colorScheme, input.locale))
          pending.set(sessionId, job)
          try { return send(res, 200, await job) }
          finally { if (pending.get(sessionId) === job) pending.delete(sessionId) }
        } catch (error) {
          log(`terminal API: ${String(error)}`)
          return send(res, error.status ?? 500, terminalErrorPayload(error))
        }
      },
    }), 'agent-proxy.terminal-api')
  })
}
