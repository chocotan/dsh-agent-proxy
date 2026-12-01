/** Read exact external pi/pie child records for the shipped Markdown viewer. */
import { constants, lstatSync, openSync, readSync, closeSync, realpathSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, basename, join, resolve, isAbsolute, sep } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_SOURCE = 16 * 1024 * 1024
const MAX_RENDER = 512 * 1024
const failure = message => Object.assign(new Error(message), { code: 'childTranscriptUnavailable', status: 404 })
const safeId = id => typeof id === 'string' && SAFE.test(id) && !id.includes('..')
function binding(bridge) {
  const record = bridge.store?.get?.(bridge.sessionId) ?? {}
  const nativeId = bridge.acp?.sessionId ?? record.acpSessionId
  if (!safeId(nativeId)) throw failure('The parent native session identity is unavailable.')
  return { record, nativeId }
}
function fields(value) {
  if (!value || typeof value !== 'object') return undefined
  const id = value.agentId ?? value.id
  if (!safeId(id)) return undefined
  return { id, description: typeof value.description === 'string' ? value.description : typeof value.agent === 'string' ? value.agent : id,
    status: typeof value.status === 'string' ? value.status : undefined,
    sessionFile: typeof value.sessionFile === 'string' ? value.sessionFile : undefined,
    nativeSessionId: typeof value.nativeSessionId === 'string' ? value.nativeSessionId : typeof value.sessionId === 'string' ? value.sessionId : undefined }
}
function sourceFacts(bridge) {
  const { record, nativeId } = binding(bridge)
  const values = record[`piChildren:${nativeId}`]
  const facts = new Map()
  for (const value of Array.isArray(values) ? values : []) { const fact = fields(value); if (fact) facts.set(fact.id, fact) }
  // Exact mapped parent log only. This recovers paths omitted by early sidecars;
  // no recency search, directory discovery or foreign conversation is involved.
  const mapPath = bridge.piSessionMapPath ?? process.env.DSH_AGENT_PROXY_PI_SESSION_MAP ?? join(homedir(), '.pi', 'pi-acp', 'session-map.json')
  try {
    const mapping = JSON.parse(readSafeFile(mapPath, 2 * 1024 * 1024)).sessions?.[nativeId]
    if (mapping?.sessionId !== nativeId || resolve(mapping.cwd) !== resolve(bridge.cwd)) return { nativeId, facts }
    const raw = readSafeFile(mapping.sessionFile)
    const lines = raw.split('\n');const header = JSON.parse(lines.shift())
    if (header.type !== 'session' || header.id !== nativeId || resolve(header.cwd) !== resolve(bridge.cwd)) return { nativeId, facts }
    for (const line of lines) {
      let entry;try { entry = JSON.parse(line) } catch { continue }
      const candidates = []
      if (entry.type === 'custom' && entry.customType === 'pie.subagent') candidates.push(entry.data)
      if (entry.type === 'message' && entry.message?.role === 'toolResult' && ['Agent', 'get_subagent_result'].includes(entry.message.toolName)) candidates.push(entry.message.details)
      for (const candidate of candidates) {
        const fact = fields(candidate)
        if (fact) facts.set(fact.id, { ...facts.get(fact.id), ...Object.fromEntries(Object.entries(fact).filter(([,value]) => value !== undefined)) })
      }
    }
  } catch {}
  return { nativeId, facts }
}
function readSafeFile(path, limit = MAX_SOURCE) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw failure('The transcript path is unavailable.')
  let fd
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > limit || (typeof process.getuid === 'function' && info.uid !== process.getuid())) throw failure('The transcript is not a bounded owner-controlled file.')
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const bytes = Buffer.alloc(info.size)
    const count = readSync(fd, bytes, 0, bytes.length, 0)
    return bytes.subarray(0, count).toString('utf8')
  } finally { if (fd !== undefined) closeSync(fd) }
}
export function listPiChildTranscripts(bridge) {
  const { facts } = sourceFacts(bridge)
  return [...facts.values()].map(({ id, description, status, sessionFile }) => ({ id, title: clean(description).slice(0, 160), status, available: !!sessionFile }))
}
function clean(text) {
  return String(text ?? '').replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
}
function redact(value, depth = 0) {
  if (depth > 12) return '[depth limit]'
  if (typeof value === 'string') return clean(value).replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|tvly-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g, '[redacted]')
  if (Array.isArray(value)) return value.map(item => redact(item, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /^(?:env|environment|authorization|api[_-]?key|access[_-]?token|secret|password|credentials)$/i.test(key) ? '[redacted]' : redact(item, depth + 1)]))
  return value
}
const fenced = text => {
  const value = String(text)
  const longest = Math.max(2, ...[...value.matchAll(/`+/g)].map(match => match[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}\n${value}\n${fence}`
}
/** Pure transcript conversion. Text is fenced so native output cannot create active HTML/links. */
export function piChildTranscriptMarkdown(entries, title) {
  const output = [`# ${clean(title).replace(/[\r\n#]/g, ' ').slice(0, 160)}`]
  let size = output[0].length, truncated = false
  for (const entry of entries) {
    const message = entry.type === 'message' ? entry.message : undefined
    if (!message || !['user', 'assistant', 'toolResult'].includes(message.role)) continue
    const role = message.role === 'toolResult' ? `Tool result: ${clean(message.toolName || 'tool')}` : message.role === 'assistant' ? 'Assistant' : 'User'
    const parts = []
    if (typeof message.content === 'string') parts.push(fenced(redact(message.content)))
    else for (const block of Array.isArray(message.content) ? message.content : []) {
      if (['text', 'thinking', 'reasoning'].includes(block.type)) parts.push(fenced(redact(block.text ?? block.thinking ?? '')))
      else if (['toolCall', 'tool-call'].includes(block.type)) parts.push(`### Tool: ${clean(block.name ?? 'tool')}\n\n${fenced(JSON.stringify(redact(block.arguments ?? block.args ?? {}), null, 2))}`)
      else if (block.type === 'image') parts.push('[Image omitted from text transcript]')
    }
    if (!parts.length) continue
    const section = `\n\n## ${role}\n\n${parts.join('\n\n')}`
    if (size + section.length > MAX_RENDER) { truncated = true;break }
    output.push(section);size += section.length
  }
  if (truncated) output.push('\n\n[Transcript truncated at the preview size limit.]')
  return { markdown: output.join('\n'), truncated }
}
export function readPiChildTranscript(bridge, externalId) {
  if (!safeId(externalId)) throw failure('Invalid external child identity.')
  const { nativeId, facts } = sourceFacts(bridge)
  const fact = facts.get(externalId)
  if (!fact?.sessionFile) throw failure('This child has not published an execution transcript.')
  const path = realpathSync(fact.sessionFile)
  if (path !== resolve(fact.sessionFile)) throw failure('Transcript symlinks are not accepted.')
  // Both shipped layouts embed the exact parent ID in an ancestor directory.
  const ancestors = dirname(path).split(sep)
  if (!ancestors.some(part => part === nativeId || part.endsWith(`_${nativeId}`))) throw failure('The child transcript is outside its exact parent session directory.')
  const raw = readSafeFile(path)
  const lines = raw.split('\n'), header = JSON.parse(lines.shift())
  const fileId = /_([0-9a-f-]{36})\.jsonl$/i.exec(basename(path))?.[1]
  const expected = fact.nativeSessionId ?? fileId
  if (header?.type !== 'session' || !UUID.test(header.id ?? '') || (expected && header.id !== expected) || resolve(header.cwd ?? '') !== resolve(bridge.cwd)) throw failure('Child transcript identity or project does not match.')
  const entries = []
  for (const line of lines) { try { entries.push(JSON.parse(line)) } catch {} }
  const title = clean(fact.description).slice(0, 160)
  return { id: externalId, nativeSessionId: header.id, title, ...piChildTranscriptMarkdown(entries, title), updatedAt: lstatSync(path).mtimeMs }
}
/** Materialize only an owner-private Markdown cache for the native file preview. */
export function materializePiChildTranscript(bridge, externalId) {
  const result = readPiChildTranscript(bridge, externalId)
  const root = join(bridge.store?.file ? dirname(bridge.store.file) : join(homedir(), '.dsh', 'agent-proxy'), 'child-transcripts', createHash('sha256').update(bridge.sessionId).digest('hex').slice(0, 24))
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = join(root, `${externalId}.md`), temporary = `${path}.tmp-${process.pid}`
  writeFileSync(temporary, result.markdown, { encoding: 'utf8', mode: 0o600 });renameSync(temporary, path)
  return { ...result, path }
}
export function piChildTranscriptAddress(sessionId, path) {
  const encode = value => encodeURIComponent(value).replace(/%3A/gi, ':')
  return `dsh-resource://file/session/${encode(sessionId)}/${path.replace(/\\/g, '/').split('/').map(encode).join('/')}`
}
