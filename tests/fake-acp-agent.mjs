// Minimal ACP agent used to verify dsh-agent-proxy's permission bridge.
import { createInterface } from 'node:readline'

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
let sessionId = 'fake-session-1'
let pendingPromptId = undefined

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  const text = line.trim()
  if (text === '') return
  let msg
  try { msg = JSON.parse(text) } catch { return }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } })
    return
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: [], models: { availableModels: [] } } })
    return
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } })
    return
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id
    const text = (msg.params?.prompt ?? []).map(part => part?.text ?? '').join(' ')
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'checking permission… ' } } } })
    send({
      jsonrpc: '2.0',
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'perm-call-1', title: `Run command: echo ${text.slice(0, 20)}`, kind: 'execute', status: 'pending' },
        options: [
          { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
          { optionId: 'no', name: 'No', kind: 'reject_once' },
        ],
      },
    })
    return
  }
  if (msg.id === 'perm-1') {
    const selected = msg.result?.outcome?.outcome === 'selected'
    const optionId = msg.result?.outcome?.optionId
    const allowed = selected && optionId === 'yes'
    const text = allowed ? 'APPROVED' : 'DENIED'
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
    if (pendingPromptId !== undefined) {
      send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } })
      pendingPromptId = undefined
    }
    return
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unsupported: ${msg.method ?? 'response'}` } })
})
