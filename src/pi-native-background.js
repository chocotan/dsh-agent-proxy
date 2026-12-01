/** Exact-session pie background history. Live execution stays with external-jobs. */
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createExternalJobs } from './external-jobs.js'

const TERMINAL = new Set(['completed', 'failed', 'killed', 'cancelled', 'stopped'])
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,160}$/
const own = value => value && typeof value === 'object' && !Array.isArray(value)

/** Registry source: BackgroundRegistry.createDirectory uses this exact hash. */
export function nativeBackgroundDirectory(bridge) {
  const id = bridge.acp?.sessionId
  if (typeof id !== 'string' || !id) return undefined
  const isPie = bridge.type?.id === 'pie'
  const variable = isPie ? 'PIE_CODING_AGENT_DIR' : 'PI_CODING_AGENT_DIR'
  const configured = bridge.type?.env?.[variable] ?? process.env[variable]
  const agentDir = configured || join(homedir(), isPie ? '.pie' : '.pi', ...(isPie ? [] : ['agent']))
  return join(resolve(agentDir), 'tasks', createHash('sha256').update(id).digest('hex').slice(0, 24))
}

function safeOutputPath(path, root, id) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return false
  const rel = relative(root, path)
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return false
  const parts = rel.split(sep)
  if (parts.length !== 2 || !/^shell-[A-Za-z0-9_-]+$/.test(parts[0]) || parts[1] !== `${id}.output`) return false
  // A completed log can have been removed. Existing ancestors may never redirect
  // a session-scoped output read through symlinks into another source.
  try {
    for (const component of [root, join(root, parts[0]), path]) {
      try { if (lstatSync(component).isSymbolicLink()) return false }
      catch (error) { if (error.code !== 'ENOENT') return false }
    }
    if (lstatSync(root).isDirectory() && realpathSync(root) !== resolve(root)) return false
  } catch (error) { if (error.code !== 'ENOENT') return false }
  return true
}

/** Real persisted completion is custom_message/background-task-notification. */
export function extractNativeBackground(entry, bridge) {
  let task
  if (entry?.type === 'custom_message' && entry.customType === 'background-task-notification') task = entry.details
  if (!own(task)) return undefined
  const root = nativeBackgroundDirectory(bridge)
  if (!root || !TASK_ID.test(task.id ?? '') || task.id.includes('..')) return undefined
  if (typeof task.cwd !== 'string' || resolve(task.cwd) !== resolve(bridge.cwd)) return undefined
  if (!['running', ...TERMINAL].includes(task.status)) return undefined
  if (!safeOutputPath(task.outputPath, root, task.id)) return undefined
  return {
    externalId: task.id, label: typeof task.description === 'string' ? task.description : task.name,
    command: typeof task.command === 'string' ? task.command : undefined,
    cwd: resolve(task.cwd), outputFile: task.outputPath, status: task.status,
    ...(Number.isSafeInteger(task.pid) && task.pid > 1 ? { pid: task.pid } : {}),
    ...(Number.isInteger(task.exitCode) ? { exitCode: task.exitCode } : {}),
    nativeSessionId: bridge.acp.sessionId,
  }
}

/** Fold exact native notifications; never infer process ownership from old files. */
export function createNativeBackgroundObserver(bridge) {
  const observed = new Set()
  return {
    observe(entry, { replay = false } = {}) {
      const details = extractNativeBackground(entry, bridge)
      if (!details) return undefined
      const key = `${details.externalId}:${details.status}:${details.exitCode ?? ''}`
      if (observed.has(key)) return undefined
      // A running replay record is not authority to control an old PID. Current
      // bg_run calls still adopt their real child via the existing report path.
      if (replay && !TERMINAL.has(details.status)) return undefined
      bridge.externalJobs ??= createExternalJobs({ ctx: bridge.ctx, owner: bridge.sessionId, log: bridge.log })
      const existing = bridge.externalJobs.update(details)
      if (existing) { observed.add(key); return existing }
      const result = replay ? bridge.externalJobs.registerHistorical(details) : bridge.externalJobs.register(details)
      observed.add(key)
      return result
    },
  }
}
