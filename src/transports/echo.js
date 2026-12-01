/**
 * Echo transport: no external process. Used to verify the session-type chain
 * end to end (preset card → route → stream → chat) without launching an agent.
 */
export const echoTransport = {
  async *run({ prompt, type }) {
    const text = prompt.trim() === ''
      ? `[echo/${type.id}] 就绪：这条回复由 dsh-agent-proxy 的本地路由生成，没有启动任何外部进程。`
      : `[echo/${type.id}] ${prompt}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
