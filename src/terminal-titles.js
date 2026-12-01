/** Native terminal titles -> durable DSH session titles. Never derives titles from prompt/screen text. */
import { constants } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const PROVIDER = 'agent-proxy-terminal'
const MAX_JSON_BYTES = 512 * 1024
const MAX_TAIL_BYTES = 4 * 1024 * 1024
const titleOwners = new WeakMap()
const titleSnapshots = new WeakMap()
const kimiPaths = new WeakMap()

/** OSC 0/2 values and native metadata are untrusted strings, not markup. */
export function normalizeTerminalTitle(value) {
  if (typeof value !== 'string') return undefined
  const text = value
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/gu, ' ').trim()
  return text ? Array.from(text).slice(0, 160).join('') : undefined
}

function latestTitle(ctx, session) {
  const reader = ctx.get?.('sessionTitle')
  if (typeof reader?.get !== 'function') return { unavailable: true }
  const cached = titleSnapshots.get(session)
  if (cached && Number.isInteger(session.seq) && cached.seq === session.seq) return cached.value
  const value = reader.get(session)
  if (Number.isInteger(session.seq)) titleSnapshots.set(session, { seq: session.seq, value })
  return value
}

/** Native default timestamp labels are placeholders, not a conversation name. */
export function usableNativeTitle(value) {
  const title = normalizeTerminalTitle(value)
  if (!title || /^(?:New (?:child )?session|New conversation|Untitled)(?:\s*[-–—:]\s*\d{4}[-/]\d{2}[-/]\d{2}.*)?$/i.test(title)) return undefined
  return title
}

function ownerFor(ctx, registry, sessionId, terminalId) {
  const bridge = registry.bridges.get(sessionId)
  const terminal = bridge?.pty?.terminal
  const agent = ctx.agents.get(sessionId)
  if (bridge?.type?.transport !== 'pty' || terminal?.id !== terminalId || !agent || terminal.info?.state !== 'running') return undefined
  if (ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(sessionId)) return undefined
  return { bridge, terminal, agent }
}

/**
 * Public integration for a client's genuine xterm.onTitleChange (OSC 0/2).
 * The caller must authenticate the request before invoking this operation.
 * source.kind=user pins always win, including a rename racing queued maintenance.
 */
export async function setTerminalTitle(ctx, registry, sessionId, terminalId, rawTitle, { origin = 'osc' } = {}) {
  const title = usableNativeTitle(rawTitle)
  if (!title) return { applied: false, reason: 'empty' }
  const owner = ownerFor(ctx, registry, sessionId, terminalId)
  if (!owner) return { applied: false, reason: 'unavailable' }
  let outcome = { applied: false, reason: 'unavailable' }
  await owner.agent.runMaintenance(async () => {
    if (ownerFor(ctx, registry, sessionId, terminalId)?.terminal !== owner.terminal) return
    const current = latestTitle(ctx, owner.agent.session)
    if (current?.unavailable) return
    if (current?.source?.kind === 'user') { outcome = { applied: false, reason: 'manual' }; return }
    // The CLI's exact session metadata is canonical when it has a known name;
    // avoid oscillating between a stable native title and OSC activity labels.
    const prior = titleOwners.get(owner.terminal)
    if (origin === 'osc' && prior?.origin === 'metadata') {
      outcome = { applied: false, reason: 'metadata' }
      return
    }
    if (current?.title === title) {
      titleOwners.set(owner.terminal, { title, origin })
      outcome = { applied: false, reason: 'unchanged' }
      return
    }
    owner.agent.session.append('session/title', {
      title, messageSeqs: [], source: { kind: 'provider', provider: PROVIDER },
    })
    titleOwners.set(owner.terminal, { title, origin })
    await ctx.sessions.flush(owner.agent.session)
    outcome = { applied: true }
  })
  return outcome
}

function envValue(type, name) { return type.env?.[name] ?? process.env[name] }
function nativeAgent(type) { return type.id?.replace(/-tui$/, '') }
function canonical(path) { return resolve(path) }
function matchingCwd(value, cwd) { return typeof value !== 'string' || canonical(value) === canonical(cwd) }
function validId(agent, id) {
  if (typeof id !== 'string') return false
  if (agent === 'kimi') return /^(?:session_|ses_)[a-f0-9-]{36}$/i.test(id) || UUID.test(id)
  if (agent === 'opencode') return /^ses_[a-z0-9]{8,80}$/i.test(id)
  return UUID.test(id)
}
function argValue(args, flag) {
  const at = args?.indexOf(flag) ?? -1
  if (at !== -1 && typeof args[at + 1] === 'string') return args[at + 1]
  return args?.find(arg => typeof arg === 'string' && arg.startsWith(`${flag}=`))?.slice(flag.length + 1)
}

/** Bounded reads of one exact metadata file; no symlink/config/credential access. */
async function readBounded(path, start, length) {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const info = await handle.stat()
    if (!info.isFile()) return undefined
    const offset = start === 'tail' ? Math.max(0, info.size - length) : start
    const buffer = Buffer.alloc(Math.min(length, Math.max(0, info.size - offset)))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), offset, size: info.size }
  } catch { return undefined }
  finally { await handle?.close() }
}
async function readJson(path) {
  const page = await readBounded(path, 0, MAX_JSON_BYTES)
  if (!page || page.size > MAX_JSON_BYTES) return undefined
  try { return JSON.parse(page.text) } catch { return undefined }
}
function parseLines(text, { partialFirst = false } = {}) {
  const lines = text.split('\n')
  if (partialFirst) lines.shift()
  const entries = []
  for (const line of lines) {
    try { entries.push(JSON.parse(line)) } catch {}
  }
  return entries
}

/** Pure extractor for pi/pie session_info entries and Claude's explicit custom-title entries. */
export function nativeJsonlTitle(agent, id, cwd, header, entries) {
  let title
  if (agent === 'pi' || agent === 'pie') {
    if (header?.type !== 'session' || header.id !== id || !matchingCwd(header.cwd, cwd)) return undefined
    for (const entry of entries) if (entry.type === 'session_info') title = entry.name
  } else if (agent === 'claude') {
    for (const entry of entries) if (entry.type === 'custom-title' && entry.sessionId === id) title = entry.customTitle
  }
  return usableNativeTitle(title)
}

function piDirectory(type, cwd, home) {
  const agent = nativeAgent(type)
  const prefix = agent === 'pie' ? 'PIE' : 'PI'
  const direct = argValue(type.args, '--session-dir') ?? envValue(type, `${prefix}_CODING_AGENT_SESSION_DIR`)
  if (direct) return resolve(direct)
  const base = envValue(type, `${prefix}_CODING_AGENT_DIR`) ?? join(home, agent === 'pie' ? '.pie' : '.pi/agent')
  const encoded = `--${canonical(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
  return join(base, 'sessions', encoded)
}
async function readPiTitle(type, id, cwd, home) {
  const directory = piDirectory(type, cwd, home)
  let names
  try { names = await readdir(directory) } catch { return undefined }
  const paths = names.filter(name => name.endsWith(`_${id}.jsonl`) || name === `${id}.jsonl`)
  if (paths.length !== 1) return undefined // exact-id ambiguity is not a recency contest
  const path = join(directory, paths[0])
  const head = await readBounded(path, 0, 16 * 1024)
  const tail = await readBounded(path, 'tail', MAX_TAIL_BYTES)
  if (!head || !tail) return undefined
  const header = parseLines(head.text)[0]
  return nativeJsonlTitle(nativeAgent(type), id, cwd, header, parseLines(tail.text, { partialFirst: tail.offset > 0 }))
}
async function readClaudeTitle(type, id, cwd, home) {
  const base = envValue(type, 'CLAUDE_CONFIG_DIR') ?? join(home, '.claude')
  const path = join(base, 'projects', canonical(cwd).replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`)
  const tail = await readBounded(path, 'tail', MAX_TAIL_BYTES)
  return tail ? nativeJsonlTitle('claude', id, cwd, undefined, parseLines(tail.text, { partialFirst: tail.offset > 0 })) : undefined
}

export function kimiWorkspaceKey(cwd) {
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  let slug = basename(normalized).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/^-+|-+$/g, '')
  if (!slug || slug === '.' || slug === '..') slug = 'workspace'
  return `wd_${slug}_${createHash('sha256').update(normalized).digest('hex').slice(0, 12)}`
}
async function readKimiTitle(bridge, type, id, cwd, home) {
  const base = envValue(type, 'KIMI_CODE_HOME') ?? join(home, '.kimi-code')
  const root = join(base, 'sessions')
  const key = `${root}\0${id}\0${cwd}`
  let cache = kimiPaths.get(bridge)
  if (cache?.key !== key) { cache = { key, nextSearch: 0 }; kimiPaths.set(bridge, cache) }
  const read = async path => {
    const metadata = await readJson(path)
    if (metadata?.id !== id || !matchingCwd(metadata.cwd, cwd)) return undefined
    return { path, title: usableNativeTitle(metadata.title ?? metadata.customTitle) }
  }
  if (cache.path) {
    const current = await read(cache.path)
    if (current) return current.title
    cache.path = undefined
  }
  // Normal launches need exactly one metadata read. Discover a parent-rooted
  // Kimi workspace at most once a minute, and keep only the exact ID's path.
  const preferred = kimiWorkspaceKey(cwd)
  const direct = await read(join(root, preferred, id, 'state.json'))
  if (direct) { cache.path = direct.path; return direct.title }
  if (Date.now() < cache.nextSearch) return undefined
  cache.nextSearch = Date.now() + 60000
  let dirs
  try { dirs = await readdir(root, { withFileTypes: true }) } catch { return undefined }
  const candidates = dirs.filter(entry => entry.isDirectory() && entry.name !== preferred && /^wd_[a-z0-9._-]+_[0-9a-f]{12}$/.test(entry.name)).slice(0, 1024)
  const matches = []
  for (const entry of candidates) {
    const found = await read(join(root, entry.name, id, 'state.json'))
    if (found) matches.push(found)
  }
  if (matches.length !== 1) return undefined
  cache.path = matches[0].path
  return matches[0].title
}

function readSqlite(path, sql, id) {
  let db
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(path, { readOnly: true })
    return db.prepare(sql).get(id)
  } catch { return undefined }
  finally { db?.close() }
}
async function existing(path) {
  try { return (await stat(path)).isFile() } catch { return false }
}
async function readDatabaseTitle(agent, type, id, cwd, home) {
  if (agent === 'codex') {
    const base = envValue(type, 'CODEX_HOME') ?? join(home, '.codex')
    const path = join(base, 'state_5.sqlite')
    if (!await existing(path)) return undefined
    const record = readSqlite(path, 'SELECT id, name, title, cwd FROM threads WHERE id = ?', id)
      ?? readSqlite(path, 'SELECT id, title, cwd FROM threads WHERE id = ?', id)
    return record?.id === id && matchingCwd(record.cwd, cwd) ? usableNativeTitle(record.name || record.title) : undefined
  }
  if (agent === 'agy') {
    const path = join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
    if (!await existing(path)) return undefined
    const record = readSqlite(path, 'SELECT conversation_id, title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?', id)
    if (record?.conversation_id !== id) return undefined
    if (record.workspace_uris) {
      let uris
      try { uris = JSON.parse(record.workspace_uris) } catch { return undefined }
      if (Array.isArray(uris) && uris.length && !uris.some(uri => {
        try { return canonical(uri.startsWith('file:') ? fileURLToPath(uri) : uri) === canonical(cwd) } catch { return false }
      })) return undefined
    }
    return usableNativeTitle(record.title)
  }
  if (agent === 'opencode') {
    const root = join(envValue(type, 'XDG_DATA_HOME') ?? join(home, '.local', 'share'), 'opencode')
    const titles = []
    for (const name of ['opencode.db', 'opencode-prod.db']) {
      const path = join(root, name)
      if (!await existing(path)) continue
      const record = readSqlite(path, 'SELECT id, title, directory FROM session WHERE id = ?', id)
      if (record?.id === id && matchingCwd(record.directory, cwd)) {
        const title = usableNativeTitle(record.title)
        if (title) titles.push(title)
      }
    }
    const unique = [...new Set(titles)]
    return unique.length === 1 ? unique[0] : undefined
  }
  return undefined
}

/** Read only the saved native ID's title. Missing/unsupported metadata returns undefined. */
export async function readNativeTerminalTitle(bridge, type = bridge.type, { home = homedir() } = {}) {
  const record = bridge.store?.get?.(bridge.sessionId)
  const agent = nativeAgent(type)
  const id = record?.ptySessionId
  const cwd = record?.ptyCwd ?? bridge.cwd
  if (!validId(agent, id) || record.ptyType !== type.id || !cwd || canonical(cwd) !== canonical(bridge.cwd)) return undefined
  if (agent === 'pi' || agent === 'pie') return await readPiTitle(type, id, cwd, home)
  if (agent === 'claude') return await readClaudeTitle(type, id, cwd, home)
  if (agent === 'kimi') return await readKimiTitle(bridge, type, id, cwd, home)
  return await readDatabaseTitle(agent, type, id, cwd, home)
}

/**
 * Register once at plugin root; new/restored PTYs are picked up without a PTY hook.
 * Metadata polling never resolves/creates an Agent. Disposal aborts and drains it.
 */
export function registerTerminalTitles(ctx, { registry, types, store, log = () => {}, pollMs = 2000 }) {
  return ctx.inject(['agents', 'sessions', 'sessionTitle'], scope => {
    let active = true
    let timer
    let pending
    const scan = async () => {
      if (!active || pending) return
      pending = (async () => {
        for (const [sessionId, bridge] of registry.bridges) {
          const terminal = bridge.pty?.terminal
          if (!active) return
          if (bridge.type?.transport !== 'pty' || !terminal || terminal.info?.state !== 'running') continue
          const agent = scope.agents.get(sessionId)
          if (!agent || agent.status === 'running' || latestTitle(scope, agent.session)?.source?.kind === 'user') continue
          try {
            const beforeId = bridge.store?.get?.(sessionId)?.ptySessionId
            const title = await readNativeTerminalTitle(bridge)
            if (beforeId !== bridge.store?.get?.(sessionId)?.ptySessionId) continue
            if (active && title) await setTerminalTitle(scope, registry, sessionId, terminal.id, title, { origin: 'metadata' })
          } catch (error) { log(`terminal title sync failed (${error?.code ?? error?.name ?? 'error'})`) }
        }
      })()
      try { await pending }
      finally { pending = undefined; if (active) timer = setTimeout(scan, pollMs) }
    }
    scope.effect(() => {
      void scan()
      return async () => { active = false; clearTimeout(timer); await pending }
    }, 'agent-proxy.terminal-titles')
  })
}

/** Documented support surface; OSC may supply a title for every terminal type. */
export const TERMINAL_TITLE_SUPPORT = Object.freeze({
  pi: 'exact project session JSONL session_info.name',
  pie: 'exact project session JSONL session_info.name',
  kimi: 'exact session ID state.json title',
  opencode: 'exact session ID SQLite session.title',
  codex: 'exact thread ID SQLite threads.name/title',
  agy: 'exact conversation ID SQLite conversation_summaries.title',
  claude: 'exact project transcript custom-title only; generated titles via OSC',
  shell: 'OSC 0/2 supplied by the shell; no screen-line guessing',
})
