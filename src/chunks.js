/**
 * Block/stream chunk helpers for the `agent-proxy` LLM adapter.
 *
 * Every reply is emitted as one or more ordered blocks followed by exactly one
 * terminal `finish` chunk. A thrown error is normalized by the LLM runtime, so
 * error paths simply throw.
 */

/** Yield one complete text block plus a `stop` finish. */
export function* textResponse(text) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  yield { type: 'block-start', index: 0, blockType: 'text' }
  if (value !== '') yield { type: 'text-delta', index: 0, text: value }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: value } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** Yield one reasoning block plus a `stop` finish. */
export function* reasoningResponse(text) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  yield { type: 'block-start', index: 0, blockType: 'reasoning' }
  if (value !== '') yield { type: 'reasoning-delta', index: 0, text: value }
  yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: value } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/**
 * Incremental chunk builder used by adapters that fold an external event stream
 * (ACP updates, CLI stdout) into DSH stream chunks.
 *
 * Text and reasoning blocks are opened on demand, closed when the other kind
 * starts or when the transport reports a block boundary, and always closed
 * before the single terminal `finish` chunk.
 */
export class ChunkStream {
  constructor() {
    /** Chunks produced but not yet consumed. */
    this.pending = []
    /** Next block index handed to `block-start`. */
    this.nextIndex = 0
    /** Currently open block kind (`text` | `reasoning` | null). */
    this.open = null
    /** Index of the open block. */
    this.openIndex = -1
    /** Text accumulated for the open block. */
    this.openText = ''
    /** Whether the terminal finish chunk was emitted. */
    this.finished = false
  }

  closeBlock() {
    if (this.open === null) return
    const block = this.open === 'text'
      ? { type: 'text', text: this.openText }
      : { type: 'reasoning', text: this.openText }
    this.pending.push({ type: 'block-end', index: this.openIndex, block })
    this.open = null
    this.openIndex = -1
    this.openText = ''
  }

  begin(blockType) {
    if (this.open === blockType) return
    this.closeBlock()
    this.open = blockType
    this.openIndex = this.nextIndex++
    this.openText = ''
    this.pending.push({ type: 'block-start', index: this.openIndex, blockType })
  }

  /** Append visible assistant text. */
  text(delta) {
    if (typeof delta !== 'string' || delta === '') return
    this.begin('text')
    this.openText += delta
    this.pending.push({ type: 'text-delta', index: this.openIndex, text: delta })
  }

  /** Append reasoning/thought text. */
  reasoning(delta) {
    if (typeof delta !== 'string' || delta === '') return
    this.begin('reasoning')
    this.openText += delta
    this.pending.push({ type: 'reasoning-delta', index: this.openIndex, text: delta })
  }

  /** Emit one complete tool-call block (used to surface external tool calls). */
  toolCall({ id, name, args }) {
    this.closeBlock()
    const index = this.nextIndex++
    const serialized = typeof args === 'string' ? args : JSON.stringify(args ?? {})
    this.pending.push({ type: 'block-start', index, blockType: 'tool-call' })
    this.pending.push({ type: 'tool-call-delta', index, id, name, argumentsDelta: serialized })
    this.pending.push({
      type: 'block-end',
      index,
      block: { type: 'tool-call', id, name, arguments: serialized },
    })
  }

  /** Emit one token-accounting chunk (the loop records it on the step's message). */
  usage(usage) {
    this.pending.push({ type: 'usage', usage })
  }

  /** Close open blocks and emit the terminal finish chunk. */
  finish(reason = { kind: 'stop' }) {
    if (this.finished) return
    this.closeBlock()
    this.pending.push({ type: 'finish', reason })
    this.finished = true
  }

  /** Whether no visible block was produced yet. */
  get empty() {
    return !this.pending.some(chunk => chunk.type === 'block-end') && this.open === null
  }

  /** Take every chunk produced so far. */
  drain() {
    const out = this.pending
    this.pending = []
    return out
  }
}
