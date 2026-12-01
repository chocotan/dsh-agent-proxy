/**
 * PTY transport: give a session a real, visible terminal tab.
 *
 * The `（终端）` agent types open an interactive sidebar terminal through the
 * terminal controller's Agent-terminal capability, run the CLI inside it, and
 * keep the handle so chat messages can be forwarded into the terminal and the
 * current screen can be echoed back as the chat reply. The person can take the
 * terminal over at any time; after that the plugin can only read it.
 */
import { ChunkStream } from '../chunks.js'
import { terminalError } from '../terminal-errors.js'
import { terminalRunningSpec } from '../terminal-running.js'
import { terminalLaunchSpec, captureTerminalIdentity, watchTerminalIdentity, suspendTerminal } from '../terminal-lifecycle.js'
import { terminalEnvironment, terminalCommandLine } from '../terminal-environment.js'

/** Per-bridge terminal state. */
function ptyState(bridge) {
  if (bridge.pty === undefined) {
    bridge.pty = { id: undefined, terminal: undefined, abort: undefined, opening: undefined, command: undefined }
  }
  return bridge.pty
}

/** Wait for a shell prompt to appear before typing into it. */
async function waitForShell(terminal, log) {
  const deadline = Date.now() + 8000
  let seen = ''
  while (Date.now() < deadline) {
    try {
      const page = terminal.read({ offset: 0, count: 40, maxBytes: 4096 })
      if (typeof page?.text === 'string' && page.text.trim() !== '') {
        seen = page.text
        if (/[$#%>]\s*$/.test(page.text.trimEnd())) return true
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  log(`terminal shell prompt not detected (last ${JSON.stringify(seen.slice(-80))})`)
  return false
}

export const ptyTransport = {
  /** Open (or reuse) this session's visible terminal and start the CLI in it. */
  async prepare({ bridge, type, cwd, log }) {
    const state = ptyState(bridge)
    if (state.opening !== undefined) return await state.opening
    if (state.terminal !== undefined && state.terminal.info.state === 'running') return state.terminal
    state.terminal = undefined
    state.opening = (async () => {
      const launch = terminalLaunchSpec(bridge, type, cwd)
      const running = terminalRunningSpec(bridge, type, cwd)
      if (running.args) launch.args.push(...running.args)
      state.runningToken = running.token
      state.runningFile = running.file
      state.nativeSpec = launch
      state.nativeType = type.id
      const controller = bridge.ctx.get('terminalController')
      const sandbox = bridge.ctx.get('sandboxPolicy')
      const agent = bridge.ctx.agents.get(bridge.sessionId)
      if (controller === undefined || agent === undefined) {
        throw terminalError('terminalUnavailable', 'The terminal service or session is not connected')
      }
      let policy
      try {
        policy = sandbox?.resolve({ session: agent.session })
      } catch (error) {
        log(`sandbox policy resolution failed: ${String(error)}`)
      }
      if (policy === undefined) {
        throw terminalError('policyUnavailable', 'Could not read terminal permissions')
      }
      state.startedAt = Date.now()
      state.owner = agent
      state.abort = new AbortController()
      try {
        const terminal = await controller.openForAgent(agent, {
          title: type.title.slice(0, 120),
          cwd,
          cols: 100,
          rows: 30,
          policy,
          preferredShells: ['bash', 'zsh', 'sh'],
          env: { ...terminalEnvironment(type), ...running.env },
        }, state.abort.signal)
        state.terminal = terminal
        state.id = terminal.id
        log(`terminal opened: ${terminal.id}`)
        await waitForShell(terminal, log)
        const command = terminalCommandLine(launch, type)
        if (command !== undefined) {
          state.command = command
          await terminal.write(`${command}\r`)
          log(`terminal ${terminal.id}: started "${command}"`)
        }
        state.nativeSessionId = await captureTerminalIdentity(bridge, type, terminal, cwd, launch, { timeoutMs: launch.agent === 'agy' ? 1000 : 10000 })
        state.identityStop = watchTerminalIdentity(bridge, type, terminal, cwd, launch)
        bridge.store?.set?.(bridge.sessionId, { ptyLaunched: true, ptySuspended: false })
        return terminal
      } catch (error) {
        log(`terminal open failed: ${String(error)}`)
        state.identityStop?.()
        state.identityStop = undefined
        state.abort?.abort()
        const created = state.terminal
        if (created) {
          try { await controller.close(agent, created.id) }
          catch (cleanupError) { log(`terminal startup cleanup: ${String(cleanupError)}`) }
        }
        state.terminal = undefined
        state.id = undefined
        throw error
      }
    })()
    try {
      return await state.opening
    } finally {
      state.opening = undefined
    }
  },

  /**
   * Forward a chat prompt into the terminal without producing chat output.
   *
   * A terminal session is operated in its sidebar tab, so the transcript stays
   * empty on purpose: the only thing the turn does is type the message into the
   * terminal the person is watching.
   */
  async *run({ bridge, prompt, options, type, cwd, log }) {
    const terminal = await ptyTransport.prepare({ bridge, type, cwd, log })
    const text = typeof prompt === 'string' ? prompt.trim() : ''
    if (terminal !== undefined && text !== '') {
      try {
        await terminal.write(`${text}\r`)
        await terminal.drain()
      } catch (error) {
        log(`terminal write failed: ${String(error)}`)
      }
    }
    const stream = new ChunkStream()
    stream.finish(options.signal?.aborted === true
      ? { kind: 'aborted', failure: { message: 'terminal turn cancelled', code: 'ABORTED' } }
      : { kind: 'stop' })
    yield* stream.drain()
  },

  async dispose(bridge) {
    await suspendTerminal(bridge, { archived: false })
  },
}
