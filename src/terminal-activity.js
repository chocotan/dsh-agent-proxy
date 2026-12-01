import { readTerminalRunning } from './terminal-running.js'
/** Read real PTY activity without changing the Agent's chat-loop status. */
export async function terminalActivitySnapshot(ctx, registry) {
  const archived = ctx.get('workspaceRegistry')?.archivedSessionIds ?? []
  const controller = ctx.get('terminalController')
  const entries = [...registry.bridges.entries()].filter(([id, bridge]) =>
    bridge.type?.transport === 'pty' && !archived.includes(id))
  return await Promise.all(entries.map(async ([sessionId, bridge]) => {
    const terminal = bridge.pty?.terminal
    let activity = bridge.pty?.opening ? 'busy' : 'idle'
    if (terminal?.info.state === 'running' && !bridge.pty?.opening) {
      const agent = ctx.agents.get(sessionId)
      try { activity = bridge.type.id === 'shell-tui'
        ? agent && controller ? await controller.inspectActivity(agent, terminal.id) : 'unknown'
        : await readTerminalRunning(bridge) }
      catch { activity = 'unknown' }
    }
    return { sessionId, activity, running: activity === 'busy' }
  }))
}
