/**
 * External agent type registry.
 *
 * A "type" is one selectable session type: a Codex ACP session, a pi ACP
 * session, a terminal/CLI session, … Each type carries its transport, the
 * command that starts it, and the agent-preset card metadata shown in the
 * new-task picker.
 */

/**
 * Shipped defaults. `config.types` merges over these; `config.typesOnly: true`
 * replaces them entirely.
 */
export const DEFAULT_TYPES = {
  pi: {
    title: 'pi',
    description: '通过 pi-acp 接入 pi CLI（ACP 模式）。模型与思考等级由 pi 自身提供。',
    transport: 'acp',
    command: 'pi-acp',
    args: [],
    order: 20,
    piGoals: true,
  },
  pie: {
    title: 'pie',
    description: '通过 pi-acp 驱动 pie CLI（ACP 模式，PI_ACP_PI_COMMAND=pie）。',
    transport: 'acp',
    command: 'pi-acp',
    args: [],
    env: { PI_ACP_PI_COMMAND: 'pie' },
    order: 21,
    piGoals: true,
  },
  codex: {
    title: 'Codex',
    description: '通过 codex-acp 接入 OpenAI Codex CLI（ACP 模式）。',
    transport: 'acp',
    command: 'codex-acp',
    args: [],
    order: 22,
  },
  claude: {
    title: 'Claude',
    description: '通过 claude-agent-acp 接入 Claude Code（ACP 模式）。',
    transport: 'acp',
    command: 'claude-agent-acp',
    args: [],
    order: 23,
  },
  'shell-tui': {
    title: '终端',
    description: '打开当前工作区的交互式 Shell，不启动 AI CLI。',
    transport: 'pty', order: 29,
  },
  'pi-tui': {
    title: 'pi（终端）',
    description: '真正的终端：选中即在会话右侧打开可交互终端并运行 pi（可在终端里直接输入，聊天消息会转发进去）。',
    transport: 'pty',
    command: 'pi',
    order: 30,
  },
  'pie-tui': {
    title: 'pie（终端）',
    description: '真正的终端：选中即在会话右侧打开可交互终端并运行 pie。',
    transport: 'pty',
    command: 'pie',
    order: 31,
  },
  'codex-tui': {
    title: 'Codex（终端）',
    description: '真正的终端：选中即在会话右侧打开可交互终端并运行 codex。',
    transport: 'pty',
    command: 'codex',
    order: 32,
  },
  'claude-tui': {
    title: 'Claude（终端）',
    description: '真正的终端：选中即在会话右侧打开可交互终端并运行 claude。',
    transport: 'pty',
    command: 'claude',
    order: 33,
  },
  'agy-tui': {
    title: 'agy（终端）',
    description: '在当前项目的终端里运行 agy。',
    transport: 'pty', command: 'agy', order: 34,
  },
  'kimi-tui': {
    title: 'Kimi', description: '', transport: 'pty', command: 'kimi', order: 35,
  },
  'opencode-tui': {
    title: 'OpenCode', description: '', transport: 'pty', command: 'opencode', order: 36,
  },
  echo: {
    title: 'Echo（自检）',
    description: '不启动外部进程、只回显输入的诊断类型，默认不出现在列表中。',
    transport: 'echo',
    order: 900,
    hidden: true,
  },
}


/**
 * Rows composed into a type's agent preset. The DSH agent in a proxy session is
 * only the bridge to the external process, so the composition stays minimal:
 * one persona row keeps the session a real, normal composition instead of an
 * empty plugin list (which would hide session-scoped UI such as the permission
 * control).
 */
export const DEFAULT_PRESET_PLUGINS = [
  {
    id: 'persona',
    name: '@deepseek-ai/dsh-persona',
    config: {
      prefix: 'This session is driven by an external CLI agent through dsh-agent-proxy. Keep chat replies brief; the external agent does the work.',
    },
  },
]

const SAFE_ID = /^[a-z0-9][a-z0-9-]*$/

/** Throw a descriptive error for an unusable type id. */
export function assertTypeId(id) {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) {
    throw new Error(`agent type id must match ${SAFE_ID}: got ${JSON.stringify(id)}`)
  }
  return id
}

/** Normalize the config's `types` value into an ordered array of definitions. */
export function normalizeTypes(config = {}) {
  const merged = new Map()
  if (config.typesOnly !== true) {
    for (const [id, definition] of Object.entries(DEFAULT_TYPES)) merged.set(id, { ...definition, id })
  }
  // Test hook: additional types from the environment are merged into this
  // process only (used by the deterministic approval/PLAN self-tests).
  let envTypes = {}
  if (typeof process.env.DSH_AGENT_PROXY_EXTRA_TYPES === 'string' && process.env.DSH_AGENT_PROXY_EXTRA_TYPES !== '') {
    try {
      const parsed = JSON.parse(process.env.DSH_AGENT_PROXY_EXTRA_TYPES)
      if (parsed !== null && typeof parsed === 'object') envTypes = parsed
    } catch {}
  }
  const raw = { ...envTypes, ...(config.types ?? {}) }
  const entries = Array.isArray(raw)
    ? raw.map(entry => [entry?.id, entry])
    : Object.entries(raw)
  for (const [key, entry] of entries) {
    if (entry === null || entry === undefined) continue
    if (typeof entry !== 'object') throw new Error(`agent type "${String(key)}" must be an object`)
    const id = assertTypeId(entry.id ?? key)
    if (entry.disabled === true) {
      merged.delete(id)
      continue
    }
    merged.set(id, { ...merged.get(id), ...entry, id })
  }
  return [...merged.values()]
    .map(definition => finalizeType(definition, config))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

function finalizeType(definition, config) {
  const id = definition.id
  const transport = definition.transport ?? 'acp'
  const args = Array.isArray(definition.args)
    ? definition.args.map(String)
    : definition.command === undefined
      ? []
      : []
  const orderBase = Number.isFinite(config.presetOrderBase) ? config.presetOrderBase : 40
  return {
    id,
    transport,
    title: definition.title ?? id,
    description: definition.description ?? '',
    command: definition.command,
    args,
    env: definition.env ?? {},
    cwd: definition.cwd,
    // CLI transport: template pieces. `{prompt}` becomes the prompt argument.
    promptArgs: Array.isArray(definition.promptArgs) ? definition.promptArgs.map(String) : undefined,
    resumeArgs: Array.isArray(definition.resumeArgs) ? definition.resumeArgs.map(String) : undefined,
    sessionArgs: Array.isArray(definition.sessionArgs) ? definition.sessionArgs.map(String) : undefined,
    acp: definition.acp ?? {},
    contextWindow: Number.isFinite(definition.contextWindow) ? definition.contextWindow : 200_000,
    maxTokens: Number.isFinite(definition.maxTokens) ? definition.maxTokens : 8192,
    timeoutMs: Number.isFinite(definition.timeoutMs) ? definition.timeoutMs : 0,
    order: Number.isFinite(definition.order) ? definition.order : orderBase + 50,
    hidden: definition.hidden === true,
    piGoals: definition.piGoals === true,
    presetId: definition.presetId ?? `proxy-${id}`,
    presetPlugins: Array.isArray(definition.plugins)
      ? definition.plugins
      : Array.isArray(config.presetPlugins)
        ? config.presetPlugins
        : DEFAULT_PRESET_PLUGINS,
    // Extra fields survive for transports that want them.
    extra: definition,
  }
}

/** Lookup helpers over the normalized type list. */
export class AgentTypes {
  constructor(definitions) {
    this.list = definitions
    this.byId = new Map(definitions.map(definition => [definition.id, definition]))
    this.byPreset = new Map(definitions.map(definition => [definition.presetId, definition]))
  }

  get(id) {
    return this.byId.get(id)
  }

  getByPreset(presetId) {
    if (typeof presetId !== 'string') return undefined
    return this.byPreset.get(presetId)
  }

  values() {
    return this.list
  }

  visible() {
    return this.list.filter(definition => !definition.hidden)
  }
}
