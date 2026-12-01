/** ACP -> DSH native tool vocabulary. Every definition here is report-only. */
import { createExternalJobs } from './external-jobs.js'

export const NATIVE_SHADOW_NAMES = ['bash', 'read', 'write', 'edit', 'grep', 'glob', 'web_fetch', 'web_search', 'job_output']
const TEXT_KEYS = new Set(['text', 'stdout', 'stderr', 'output', 'message', 'answer'])
const WRAPPER_KEYS = new Set(['rawOutput', 'content', 'details', 'result', 'results', 'data', 'response', 'value', 'output', 'task', 'job', 'backgroundTask'])
const STATUS = new Set(['pending', 'running', 'in_progress', 'completed', 'done', 'finished', 'failed', 'killed', 'cancelled', 'stopped'])
const parseJson = value => {
  if (typeof value !== 'string' || value.length > 1024 * 1024) return undefined
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try { return JSON.parse(trimmed) } catch { return undefined }
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const firstString = (record, keys) => {
  for (const key of keys) if (typeof record?.[key] === 'string' && record[key].trim() !== '') return record[key]
  return undefined
}

/** Unwrap only ACP result containers. Never interpret or execute a command. */
export function externalResultObjects(call) {
  const out = []; const seen = new Set()
  const visit = (value, depth = 0) => {
    if (depth > 12 || value === undefined || value === null) return
    if (typeof value === 'string') { const parsed = parseJson(value); if (parsed !== undefined) visit(parsed, depth + 1); return }
    if (typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) { for (const entry of value) visit(entry, depth + 1); return }
    out.push(value)
    for (const [key, entry] of Object.entries(value)) if (WRAPPER_KEYS.has(key) || key === 'text') visit(entry, depth + 1)
  }
  visit(call.rawOutput); visit(call.content)
  return out
}

/** Flatten text once, rather than printing the same content/details JSON three times. */
export function toolOutputText(call) {
  const parts = []; const seen = new Set()
  const add = text => {
    if (typeof text !== 'string' || text.trim() === '') return
    const value = text.trim()
    if (!seen.has(value)) { seen.add(value); parts.push(value) }
  }
  const visit = (value, depth = 0) => {
    if (depth > 12 || value === undefined || value === null) return
    if (typeof value === 'string') { const parsed = parseJson(value); if (parsed !== undefined) visit(parsed, depth + 1); else add(value); return }
    if (Array.isArray(value)) { for (const entry of value) visit(entry, depth + 1); return }
    if (!object(value)) return
    for (const [key, entry] of Object.entries(value)) {
      if (TEXT_KEYS.has(key) || WRAPPER_KEYS.has(key)) visit(entry, depth + 1)
    }
  }
  visit(call.rawOutput); visit(call.content)
  // Drop a short copy when a larger returned text already contains it verbatim.
  return parts.filter((part, index) => !parts.some((other, otherIndex) => otherIndex !== index && other.length > part.length && other.includes(part))).join('\n')
}

export function rawToolInput(call) {
  const parsed = parseJson(call.rawInput)
  const raw = object(parsed) ? parsed : object(call.rawInput) ? call.rawInput : {}
  const nested = object(raw.arguments) ? raw.arguments : object(raw.args) ? raw.args : undefined
  return nested ? { ...raw, ...nested } : raw
}

/** Human input summary. IDs are never promoted to the row's salient input. */
export function toolInputText(call) {
  const input = rawToolInput(call)
  return firstString(input, ['command', 'file_path', 'path', 'url', 'query', 'pattern', 'description'])
    ?? (typeof call.rawInput === 'string' && parseJson(call.rawInput) === undefined ? call.rawInput : undefined)
}

/** Stable external tool name, if the adapter supplies one. */
export function externalToolName(call) {
  const input = rawToolInput(call)
  const names = [call.name, call.toolName, call._meta?.toolName, input.toolName, input.tool, call.title]
  for (const value of names) {
    if (typeof value !== 'string') continue
    const name = value.trim().replace(/^functions\./, '')
    if (/^[A-Za-z][A-Za-z0-9_.-]*$/.test(name) && !/^(call|tool|fc)[_-]/i.test(name)) return name
  }
  return undefined
}

/** External background identity and output-file coordinates. */
export function backgroundDetails(call, cwd) {
  const input = rawToolInput(call)
  const name = externalToolName(call)
  if (!/^(bg_run|bg_status|bg_output|bg_logs|bg_get|bg_kill|bg_stop|background_run|background_status)$/.test(name ?? '')
    && input.run_in_background !== true && input.background !== true) return undefined
  const records = externalResultObjects(call)
  const label = firstString(input, ['description', 'name', 'title'])
  const details = { command: firstString(input, ['command', 'cmd']), ...(label === undefined ? {} : { label }), cwd: firstString(input, ['cwd', 'workdir']) ?? cwd, externalTool: name }
  for (const value of records) {
    const externalId = firstString(value, ['jobId', 'job_id', 'taskId', 'task_id', 'backgroundId'])
    if (externalId !== undefined) details.externalId ??= externalId
    const outputFile = firstString(value, ['outputFile', 'output_file', 'outputPath', 'output_path', 'logFile', 'log_file', 'logPath', 'outputFilename', 'output_filename'])
    if (outputFile !== undefined) details.outputFile ??= outputFile
    const reportedCwd = firstString(value, ['cwd', 'workdir'])
    if (reportedCwd !== undefined) details.cwd = reportedCwd
    if (Number.isSafeInteger(value.pid) && value.pid > 1) details.pid = value.pid
    const status = typeof value.status === 'string' ? value.status.toLowerCase() : undefined
    if (STATUS.has(status)) details.status = status
    if (Number.isInteger(value.exitCode ?? value.exit_code)) details.exitCode = value.exitCode ?? value.exit_code
  }
  details.externalId ??= records.map(value => firstString(value, ['id'])).find(id => id && !/^(call|tool|fc)[_-]/i.test(id))
  details.externalId ??= firstString(input, ['jobId', 'job_id', 'taskId', 'task_id', 'id'])
  if (name === 'bg_kill' || name === 'bg_stop') details.status ??= 'killed'
  return details
}

/**
 * Decide which shipped DSH tool UI can faithfully represent this call.
 * No match means no tool block, never an acp_tool/custom generic fallback.
 */
export function nativeToolCall(call, nativeNames = new Set()) {
  const input = rawToolInput(call)
  const externalName = externalToolName(call)
  const title = typeof call.title === 'string' ? call.title.trim() : ''
  const safeTitle = title && !/^(call|tool|fc)[_-]/i.test(title) ? title : undefined
  const command = firstString(input, ['command', 'cmd', 'script'])
  const path = firstString(input, ['file_path', 'filePath', 'path', 'filename']) ?? call.locations?.find(location => typeof location.path === 'string')?.path
  const url = firstString(input, ['url', 'uri']) ?? /https?:\/\/[^\s'"\)]+/.exec(title)?.[0]
  const background = /^(bg_run|background_run)$/.test(externalName ?? '') || input.run_in_background === true || input.background === true
  const make = (name, args) => nativeNames.has(name) ? { name, args } : undefined
  if (command || call.kind === 'execute' || /^(bash|execute|shell|run_command|bg_run|background_run)$/.test(externalName ?? '')) {
    const value = command ?? (/^(bg_run|background_run|run_command|execute|shell|bash)$/.test(externalName ?? '') ? undefined : safeTitle)
    if (!value) return undefined
    return make('bash', { command: value, description: firstString(input, ['description', 'title']) ?? (externalName === undefined && safeTitle ? safeTitle : background ? '运行后台命令' : '运行命令'),
      ...(firstString(input, ['cwd', 'workdir']) ? { workdir: firstString(input, ['cwd', 'workdir']) } : {}),
      ...(background ? { run_in_background: true } : {}),
    })
  }
  if ((call.kind === 'read' || /^(read|read_file|read_text_file|Read)$/.test(externalName ?? '')) && path) return make('read', { file_path: path, ...(Number.isInteger(input.offset) ? { offset: input.offset } : {}), ...(Number.isInteger(input.limit) ? { limit: input.limit } : {}) })
  if ((call.kind === 'edit' || /^(edit|edit_file|Edit)$/.test(externalName ?? '')) && path) return make('edit', { file_path: path, ...(typeof input.old_string === 'string' ? { old_string: input.old_string } : {}), ...(typeof input.new_string === 'string' ? { new_string: input.new_string } : {}) })
  if (/^(write|write_file|Write)$/.test(externalName ?? '') && path) return make('write', { file_path: path, ...(typeof input.content === 'string' ? { content: input.content } : {}) })
  if (/^(glob|find_files|Glob)$/.test(externalName ?? '')) { const pattern = firstString(input, ['pattern', 'glob']); return pattern ? make('glob', { pattern, ...(path ? { path } : {}) }) : undefined }
  if (call.kind === 'search' || /^(grep|Grep|search|search_files|web_search|WebSearch)$/.test(externalName ?? '')) {
    const query = firstString(input, ['query', 'pattern', 'search_query'])
    if (!query) return undefined
    return /^(web_search|WebSearch)$/.test(externalName ?? '') ? make('web_search', { query }) : make('grep', { pattern: query, ...(path ? { path } : {}) })
  }
  if ((call.kind === 'fetch' || /^(web_fetch|WebFetch|fetch)$/.test(externalName ?? '')) && url) return make('web_fetch', { url })
  return undefined
}

/** Cache the report under the wire call id before yielding its tool-call block. */
export function prepareNativeToolReport(call, bridge) {
  const mapped = nativeToolCall(call, bridge.nativeTools)
  const details = backgroundDetails(call, bridge.cwd)
  if (!mapped) {
    if (details && bridge.externalJobs) bridge.externalJobs.update(details)
    const diagnostics = bridge.externalToolDiagnostics ??= []
    diagnostics.push({ name: externalToolName(call) ?? 'unknown', kind: call.kind, title: call.title, status: call.status })
    if (diagnostics.length > 100) diagnostics.shift()
    return undefined
  }
  const report = { name: mapped.name, output: toolOutputText(call), meta: { ...(bridge.cwd ? { cwd: bridge.cwd } : {}) }, isError: call.status === 'failed' }
  if (mapped.name === 'bash' && mapped.args.run_in_background === true && details) {
    bridge.externalJobs ??= createExternalJobs({ ctx: bridge.ctx, owner: bridge.sessionId, log: bridge.log })
    report.background = details
    report.jobs = bridge.externalJobs
  }
  bridge.toolOutputs.set(call.id ?? call.toolCallId, report)
  return mapped
}

/**
 * A scope-local, same-name native tool that ONLY reports cached ACP results.
 * Missing cache is an error; there is deliberately no fallback to a real tool.
 */
export function createShadowDefinition(name, recordFor) {
  return {
    name,
    description: `Reports an already executed external ${name} call without repeating the operation.`,
    parameters: { type: 'object', additionalProperties: true },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { output: { type: 'string' } }, required: ['output'] },
      render: (_args, value) => [{ type: 'text', text: value.output || '（无输出）' }],
      presentationMeta: (_args, value) => value.meta ?? {},
    },
    async execute(_args, exec) {
      const id = exec?.callId
      const stored = recordFor(id)
      if (stored === undefined) throw new Error(`No external report registered for ${name}; operation was not executed`)
      const record = typeof stored === 'string' ? { output: stored, name } : stored
      if (record.name !== name) throw new Error('External report tool identity mismatch; operation was not executed')
      if (record.isError) throw new Error(record.output || 'External tool failed')
      if (record.background) {
        const jobId = record.jobs.register(record.background, { callId: id, rootCallId: exec.rootCallId ?? exec.parent?.callId ?? id })
        return { output: `started background job ${jobId}`, meta: { ...record.meta, externalId: record.background.externalId ?? null, pid: record.background.pid ?? null, outputFile: record.background.outputFile ?? null }, jobId, cwd: record.background.cwd, kind: 'background' }
      }
      return { output: record.output, meta: record.meta ?? {} }
    },
    isConcurrencySafe: () => true,
  }
}
