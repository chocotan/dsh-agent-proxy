/** Runtime UI dictionaries, separate from the plugin-market metadata. */
export const LOCALE_NS = 'agentProxy'
export const en = {
  'goal.record': 'Goal', 'goal.open': 'View goal record', 'goal.openFailed': 'Could not open the goal record.',
  'child.records': 'Execution records', 'child.open': 'View {name}', 'child.openFailed': 'Could not open the child execution record.',
  'session.type': 'Session type', 'session.chat': 'Chat', 'terminal.name': 'Terminal',
  'terminal.agent': 'Terminal agent', 'terminal.create': 'Create terminal', 'terminal.creating': 'Creating…',
  'terminal.opening': 'Opening terminal…', 'terminal.closed': 'Terminal closed.', 'terminal.failed': 'Could not open terminal.',
  'terminal.ended': 'The terminal has ended. Try again to reopen it.', 'terminal.screen': '{name} terminal',
  'terminal.running': 'Running', 'action.retry': 'Retry', 'state.loading': 'Loading…', 'state.switching': 'Switching…',
  'picker.choose': 'Select agent', 'picker.empty': 'No agents available', 'preset.label': 'Mode',
  'clipboard.copy': 'Copy', 'clipboard.paste': 'Paste',
  'clipboard.copyFailed': 'Could not copy. Allow clipboard access in your browser and try again.',
  'clipboard.pasteFailed': 'Could not read the clipboard. Allow clipboard access in your browser or use the browser paste action.',
  'preset.unavailable': 'The mode service is not connected. Try again shortly.',
  'preset.loadFailed': 'Could not load modes.', 'preset.selectFailed': 'Could not change mode.',
  'error.authRequired': 'Sign in to this DSH page again.', 'error.ownerOnly': 'Only the workspace owner can use this terminal.',
  'error.noSession': 'The workspace session is not connected. Try again shortly.',
  'error.invalidType': 'Select a terminal or a supported CLI agent.', 'error.agentBusy': 'Stop the current task before creating a terminal.',
  'error.existingChat': 'Create a new terminal entry in the workspace to keep this conversation.',
  'error.archived': 'This terminal is archived. Restore it first.', 'error.openFailed': 'Could not open the terminal. Try again.',
  'error.requestTooLarge': 'The request is too large.', 'error.invalidRequest': 'Invalid terminal parameters.',
  'error.unsupportedMethod': 'Unsupported request method.', 'error.workspaceUnavailable': 'The workspace service is unavailable.',
  'error.terminalUnavailable': 'The terminal service or session is not connected.',
  'error.policyUnavailable': 'Could not read the terminal permissions. Try again or check the session permissions.',
  'error.statusFailed': 'Could not read terminal status ({status}).', 'error.createFailed': 'Could not create terminal ({status}).',
  'error.missingTerminalId': 'The terminal service returned no terminal ID.',
  'error.commandMissing': 'The command “{command}” is not installed or is not on PATH.',
  'error.resume.bindingMismatch': 'This terminal is bound to a different CLI or project.',
  'error.resume.invalidId': 'The saved CLI session ID is invalid.',
  'error.resume.conflictingFlags': 'The terminal configuration contains conflicting session arguments.',
  'error.resume.identityUnavailable': 'The CLI session ID could not be confirmed. Automatic resume is unavailable.',
}
export const zh = {
  'goal.record': '目标', 'goal.open': '查看目标记录', 'goal.openFailed': '无法打开目标记录',
  'child.records': '执行记录', 'child.open': '查看 {name}', 'child.openFailed': '无法打开子智能体执行记录',
  'session.type': '会话类型', 'session.chat': '对话', 'terminal.name': '终端',
  'terminal.agent': '终端 Agent', 'terminal.create': '创建终端', 'terminal.creating': '创建中…',
  'terminal.opening': '正在打开终端…', 'terminal.closed': '终端已关闭。', 'terminal.failed': '终端打开失败。',
  'terminal.ended': '终端已结束，可重试打开。', 'terminal.screen': '{name} 终端',
  'terminal.running': '运行中', 'action.retry': '重试', 'state.loading': '加载中…', 'state.switching': '切换中…',
  'picker.choose': '选择 Agent', 'picker.empty': '没有可用的 Agent', 'preset.label': '模式',
  'clipboard.copy': '复制', 'clipboard.paste': '粘贴',
  'clipboard.copyFailed': '复制失败，请允许浏览器访问剪贴板后重试',
  'clipboard.pasteFailed': '无法读取剪贴板，请允许浏览器访问剪贴板，或使用浏览器的粘贴操作',
  'preset.unavailable': '模式服务尚未连接，请稍后重试', 'preset.loadFailed': '无法读取模式列表', 'preset.selectFailed': '切换模式失败',
  'error.authRequired': '请重新登录当前 DSH 页面', 'error.ownerOnly': '仅工作区所有者可操作终端',
  'error.noSession': '工作区会话尚未连接，请稍后重试', 'error.invalidType': '请选择终端或支持的 CLI Agent',
  'error.agentBusy': '请先停止当前任务，再创建终端', 'error.existingChat': '请在工作区中新建终端条目，保留当前对话',
  'error.archived': '终端已归档，请先恢复', 'error.openFailed': '未能打开终端，请重试',
  'error.requestTooLarge': '请求过大', 'error.invalidRequest': '无效的终端参数', 'error.unsupportedMethod': '不支持的请求方法',
  'error.workspaceUnavailable': '工作区服务不可用', 'error.terminalUnavailable': '终端服务或会话尚未连接',
  'error.policyUnavailable': '无法读取终端权限，请重试或检查会话权限',
  'error.statusFailed': '读取终端状态失败（{status}）', 'error.createFailed': '创建终端失败（{status}）',
  'error.missingTerminalId': '终端服务未返回终端标识', 'error.commandMissing': '未安装命令“{command}”，或该命令不在 PATH 中',
  'error.resume.bindingMismatch': '此终端已绑定到其它 CLI 类型或项目', 'error.resume.invalidId': '保存的 CLI 会话标识无效',
  'error.resume.conflictingFlags': '终端配置包含冲突的会话恢复参数',
  'error.resume.identityUnavailable': '未能确认 CLI 会话标识，无法自动恢复',
}

// DSH resolves languages without a dictionary through their declared English
// fallback. A language switch never changes the CLI's own language settings.
export function registerTerminalLocales(ctx) {
  const off = [ctx.locale.register(LOCALE_NS, 'en', en), ctx.locale.register(LOCALE_NS, 'zh', zh)]
  return () => { for (const dispose of off.reverse()) dispose() }
}
export function useTerminalI18n(React, ctx) {
  const subscribe = React.useMemo(() => listener => ctx.locale.subscribe(listener), [ctx])
  const snapshot = React.useMemo(() => () => ctx.locale.getSnapshot(), [ctx])
  React.useSyncExternalStore(subscribe, snapshot, snapshot)
  return ctx.locale.bind(LOCALE_NS)
}
export const terminalTypeLabels = Object.freeze({
  'pi-tui': 'pi', 'pie-tui': 'pie', 'codex-tui': 'Codex', 'claude-tui': 'Claude',
  'agy-tui': 'agy', 'kimi-tui': 'Kimi', 'opencode-tui': 'OpenCode',
})
export function terminalTypeLabel(typeId, t) { return typeId === 'shell-tui' ? t('terminal.name') : terminalTypeLabels[typeId] ?? typeId }
export function terminalChoices(t) {
  return ['shell-tui', ...Object.keys(terminalTypeLabels)].map(typeId => ({ typeId, label: terminalTypeLabel(typeId, t) }))
}
export function ptyTypeId(id) { return id === 'shell-tui' || Object.hasOwn(terminalTypeLabels, id) }
