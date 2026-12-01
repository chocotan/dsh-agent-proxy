/** Native CLI identity and shutdown for PTY sessions. Never uses --last/--continue. */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, openSync, readSync, closeSync, statSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { terminalError } from './terminal-errors.js'

const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const UUID = new RegExp(`^${UUID_SOURCE}$`, 'i')
const KIMI_ID = new RegExp(`^(?:(?:session|ses)_)?${UUID_SOURCE}$`, 'i')
const OPENCODE_ID = /^ses_[a-zA-Z0-9]{16,64}$/
const NATIVE_AGENTS = ['pi', 'pie', 'codex', 'claude', 'agy', 'kimi', 'opencode']

/** Native IDs belong to their CLI; ACP IDs and unsafe paths are never substituted. */
export function validTerminalSessionId(id, agent) {
  if (typeof id !== 'string') return false
  return agent === 'kimi' ? KIMI_ID.test(id) : agent === 'opencode' ? OPENCODE_ID.test(id) : UUID.test(id)
}
const AMBIGUOUS_FLAGS = new Set(['--last', '--continue', '--resume', '-r', '--session', '--session-id', '--conversation'])

export function terminalAgent(type) {
  const key = type.id?.replace(/-tui$/, '')
  if (NATIVE_AGENTS.includes(key)) return key
  const command = basename(type.command ?? '').replace(/\.exe$/i, '')
  return NATIVE_AGENTS.includes(command) ? command : undefined
}

function savedRecord(bridge, type, cwd) {
  const record = bridge.store?.get?.(bridge.sessionId)
  if (!record?.ptyType) return undefined
  if (record.ptyType !== type.id || resolve(record.ptyCwd ?? cwd) !== resolve(cwd)) {
    throw terminalError('resume.bindingMismatch', '此终端已绑定到其它 CLI 类型或项目，不能静默恢复到另一个会话')
  }
  if (record.ptySessionId !== undefined && !validTerminalSessionId(record.ptySessionId, terminalAgent(type))) {
    throw terminalError('resume.invalidId', 'The saved native terminal session ID is invalid; recovery was refused.')
  }
  return record
}

/** Exact per-project Claude transcript path, without inspecting auth/config files. */
export function claudeTranscriptPath(cwd, id, env = {}) {
  const directory = env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
  return join(directory, 'projects', resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`)
}

/** Exact rollout lookup for modern Codex UUIDv7 IDs; never pick a latest file. */
export function codexTranscriptExists(id, env = {}) {
  if (!UUID.test(id) || id[14] !== '7') return undefined
  const milliseconds = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
  const date = new Date(milliseconds)
  if (!Number.isFinite(date.getTime())) return undefined
  const home = env.CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const [year, month, day] = date.toISOString().slice(0, 10).split('-')
  const path = join(home, 'sessions', year, month, day)
  try { return readdirSync(path).some(file => file.endsWith(`-${id}.jsonl`)) }
  catch (error) { if (error.code === 'ENOENT') return false; return undefined }
}

/** Persist only PTY-owned fields; ACP identities in the same record stay untouched. */
export function bindTerminalSession(bridge, type, cwd, id, extra = {}) {
  if (!validTerminalSessionId(id, terminalAgent(type))) throw terminalError('resume.invalidId', 'The CLI returned an invalid native session ID.')
  bridge.store?.set?.(bridge.sessionId, {
    ptyType: type.id, ptyCwd: resolve(cwd), ptySessionId: id,
    ptySuspended: false, ptyResumeUnavailable: null, ...extra,
  })
  return id
}

/** Build native launch/resume arguments. Absence of a store keeps test/custom transports unchanged. */
export function terminalLaunchSpec(bridge, type, cwd) {
  if (type.id === 'shell-tui') {
    bridge.store?.set?.(bridge.sessionId, { ptyType: type.id, ptyCwd: resolve(cwd), ptySuspended: false })
    return { command: undefined, args: [], agent: undefined }
  }
  const agent = terminalAgent(type)
  const args = [...(Array.isArray(type.args) ? type.args : [])]
  const durable = typeof bridge.store?.get === 'function' && typeof bridge.store?.set === 'function'
  if (!durable || agent === undefined) return { command: type.command, args, agent }
  if (args.some(arg => AMBIGUOUS_FLAGS.has(arg) || (arg === '-c' && agent !== 'codex') || (agent === 'kimi' && arg === '-S') || (agent === 'opencode' && arg === '-s') || /^--(?:last|continue|resume|session|session-id|conversation)=/.test(arg))) {
    throw terminalError('resume.conflictingFlags', '终端类型包含冲突的会话恢复参数，请移除自定义恢复标志')
  }
  const saved = savedRecord(bridge, type, cwd)
  if (saved?.ptyResumeUnavailable && saved?.ptyLaunched) {
    throw terminalError('resume.identityUnavailable', saved.ptyResumeUnavailable, { agent: type.title })
  }
  if (agent === 'opencode') {
    // The installed CLI explicitly accepts --session for both exact creation
    // and continuation. Its ses_ namespace is distinct from UUID/ACP sessions.
    const id = saved?.ptySessionId ?? `ses_${randomUUID().replaceAll('-', '').slice(0, 26)}`
    bindTerminalSession(bridge, type, cwd, id)
    // A private server belongs to this PTY process range, so archive does not
    // leave a background OpenCode server generating after its frontend exits.
    const privateServer = args.some(arg => arg === '--standalone' || arg === '--server' || arg.startsWith('--server=')) ? [] : ['--standalone']
    return { command: type.command, args: [...args, ...privateServer, '--session', id], agent, nativeSessionId: id }
  }
  if (agent === 'kimi') {
    if (saved?.ptySessionId) {
      return { command: type.command, args: [...args, '--session', saved.ptySessionId], agent, nativeSessionId: saved.ptySessionId }
    }
    // Kimi starts session-less. A local /new command creates a durable session
    // without a model request, and its own welcome banner exposes the exact ID.
    bridge.store.set(bridge.sessionId, { ptyType: type.id, ptyCwd: resolve(cwd), ptySuspended: false })
    return { command: type.command, args, agent, captureNativeId: true }
  }
  if (agent === 'pi' || agent === 'pie') {
    const id = saved?.ptySessionId ?? randomUUID()
    bindTerminalSession(bridge, type, cwd, id)
    args.push('--session-id', id)
    const scheme = bridge.terminalColorScheme
    if ((scheme === 'light' || scheme === 'dark') && !args.includes('--use-theme')) args.push('--use-theme', scheme)
    return { command: type.command, args, agent, nativeSessionId: id }
  }
  if (agent === 'claude') {
    const id = saved?.ptySessionId ?? randomUUID()
    const persisted = existsSync(claudeTranscriptPath(cwd, id, type.env))
    bindTerminalSession(bridge, type, cwd, id)
    args.push(persisted ? '--resume' : '--session-id', id)
    return { command: type.command, args, agent, nativeSessionId: id }
  }
  if (agent === 'agy' && !args.includes('--log-file')) {
    const logRoot = bridge.store.file ? join(dirname(bridge.store.file), 'native-logs') : join(tmpdir(), 'dsh-agent-proxy-native')
    mkdirSync(logRoot, { recursive: true, mode: 0o700 })
    const logPath = saved?.ptyLogPath ?? join(logRoot, `${String(bridge.sessionId).replace(/[^a-zA-Z0-9_-]/g, '_')}.log`)
    bridge.store.set(bridge.sessionId, { ptyType: type.id, ptyCwd: resolve(cwd), ptyLogPath: logPath })
    args.push('--log-file', logPath)
  }
  if (agent === 'codex' && saved?.ptyEmpty === true) {
    // Codex does not persist an empty local /status-only thread. There is no
    // conversation to resume; start a new empty thread and capture its exact ID.
    bridge.store.set(bridge.sessionId, { ptySessionId: undefined, ptyEmpty: false, ptyResumeUnavailable: null })
    return { command: type.command, args, agent, captureNativeId: true }
  }
  if (saved?.ptySessionId) {
    const nativeArgs = agent === 'codex' ? ['resume', saved.ptySessionId] : ['--conversation', saved.ptySessionId]
    return { command: type.command, args: [...nativeArgs, ...args], agent, nativeSessionId: saved.ptySessionId }
  }
  // Codex and agy generate their own IDs. They are captured from this exact
  // terminal's status output; never infer a session by scanning newest files.
  return { command: type.command, args, agent, captureNativeId: true }
}

/** Extract only an explicitly labelled native ID from this terminal's own screen. */
export function nativeSessionIdFromScreen(text, agent) {
  const labels = agent === 'agy' ? '(?:Conversation(?: ID)?|conversationId|conversation_id|会话(?:ID|标识)?)' : '(?:Session(?: ID)?|会话(?:ID|标识)?)'
  const idSource = agent === 'kimi' ? `(?:(?:session|ses)_)?${UUID_SOURCE}` : agent === 'opencode' ? 'ses_[a-zA-Z0-9]{16,64}' : UUID_SOURCE
  const separator = agent === 'kimi' ? String.raw`(?:[\s"']*[:=：][\s"']*|[ \t]{2,})` : String.raw`[\s"']*[:=：][\s"']*`
  const pattern = new RegExp(`${labels}${separator}(${idSource})(?![a-zA-Z0-9_-])`, 'gi')
  const ids = [...String(text).matchAll(pattern)].map(match => match[1])
  const unique = [...new Set(ids)]
  return unique.length === 1 ? unique[0] : undefined
}

function ownNativeLog(bridge) {
  const path = bridge.store?.get?.(bridge.sessionId)?.ptyLogPath
  if (typeof path !== 'string' || !existsSync(path)) return ''
  const size = statSync(path).size
  const offset = Math.max(0, size - 131072)
  const data = Buffer.alloc(Math.min(size, 131072))
  const fd = openSync(path, 'r')
  try { return data.subarray(0, readSync(fd, data, 0, data.length, offset)).toString('utf8') }
  finally { closeSync(fd) }
}

/** Capture ID from a local status command, with a bounded wait and no model turn. */
export async function captureTerminalIdentity(bridge, type, terminal, cwd, spec, { timeoutMs = 10000 } = {}) {
  if (!spec.captureNativeId) return spec.nativeSessionId
  const deadline = Date.now() + timeoutMs
  let requested = false
  while (Date.now() < deadline) {
    const screen = terminal.read({ offset: 0, count: 200, maxBytes: 32768 }).text
    const id = nativeSessionIdFromScreen(`${screen}\n${ownNativeLog(bridge)}`, spec.agent)
    if (id) return bindTerminalSession(bridge, type, cwd, id, { ptyIdentitySource: spec.agent === 'agy' ? 'terminal-or-private-log' : 'terminal-status' })
    const localCommand = spec.agent === 'codex' && /Ask Codex|OpenAI Codex|›/.test(screen) ? '/status'
      : spec.agent === 'kimi' && /No session yet[^\n]*first message/i.test(screen) ? '/new' : undefined
    if (!requested && localCommand) {
      await terminal.write(localCommand)
      await new Promise(resolve => setTimeout(resolve, 200))
      await terminal.write('\r')
      requested = true
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  const message = `${type.title} could not confirm its native session ID from its own terminal; recovery will not guess the latest session.`
  bridge.store?.set?.(bridge.sessionId, { ptyType: type.id, ptyCwd: resolve(cwd), ptyResumeUnavailable: message })
  bridge.log?.(message)
  return undefined
}

/** Read a late native ID from this terminal/log only (for login-gated CLI startup). */
export function refreshTerminalIdentity(bridge, type, terminal, cwd, spec) {
  if (!spec?.captureNativeId) return spec?.nativeSessionId
  const screen = terminal.read({ offset: 0, count: 200, maxBytes: 32768 }).text
  const id = nativeSessionIdFromScreen(`${screen}\n${ownNativeLog(bridge)}`, spec.agent)
  if (id) bindTerminalSession(bridge, type, cwd, id)
  return id
}

/** Continue watching a login-gated CLI's private log until its native ID appears. */
export function watchTerminalIdentity(bridge, type, terminal, cwd, spec) {
  if (!spec?.captureNativeId || bridge.store?.get?.(bridge.sessionId)?.ptySessionId) return () => {}
  const timer = setInterval(() => {
    try {
      if (refreshTerminalIdentity(bridge, type, terminal, cwd, spec)) clearInterval(timer)
    } catch (error) { bridge.log?.(`native identity capture: ${String(error)}`) }
  }, 2000)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** Stop an archived terminal even after the user has taken keyboard control. */
export async function suspendTerminal(bridge, { archived = true } = {}) {
  const state = bridge.pty
  if (!state) return
  state.identityStop?.()
  state.identityStop = undefined
  const terminal = state.terminal
  if (terminal) {
    try {
      const screen = terminal.read({ offset: 0, count: 200, maxBytes: 32768 }).text
      const record = bridge.store?.get?.(bridge.sessionId)
      const noCodexHistory = state.nativeSpec?.agent === 'codex'
        && codexTranscriptExists(record?.ptySessionId, bridge.type?.env) === false
        && /0 total\s*\(0 input\s*\+\s*0 output\)/.test(screen)
      bridge.store?.set?.(bridge.sessionId, { ptyScreen: screen, ptyScreenAt: Date.now(), ...(noCodexHistory ? { ptyEmpty: true } : {}) })
      refreshTerminalIdentity(bridge, bridge.type ?? { id: state.nativeType, title: state.nativeType }, terminal,
        bridge.cwd, state.nativeSpec)
    } catch (error) { bridge.log?.(`terminal snapshot: ${String(error)}`) }
  }
  state.abort?.abort()
  if (terminal) {
    const controller = bridge.ctx.get('terminalController')
    const owner = bridge.ctx.agents.get(bridge.sessionId) ?? state.owner
    // Archive is the owner's explicit request to end the process, even after
    // keyboard takeover. The capability-only close refuses that situation.
    if (controller && owner) await controller.close(owner, terminal.id)
    else await terminal.close()
  }
  state.terminal = undefined
  state.id = undefined
  state.command = undefined
  bridge.prepared = false
  bridge.store?.set?.(bridge.sessionId, { ptySuspended: archived })
}
