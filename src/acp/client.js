/**
 * Minimal, dependency-free ACP (Agent Client Protocol) client over stdio.
 *
 * Framing is newline-delimited JSON-RPC 2.0, the transport used by ACP
 * adapters such as `@agentclientprotocol/codex-acp` and `pi-acp`. We implement
 * the client side only: it starts the adapter process, initializes it, creates
 * or loads a session, submits prompts, forwards cancellation, and answers
 * permission requests.
 */
import { spawn } from 'node:child_process'
import { AsyncQueue } from '../async-queue.js'

/** JSON-RPC error carrying the wire error object. */
export class AcpError extends Error {
  constructor(message, code, data) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.data = data
  }
}

/**
 * One ACP adapter child process plus its JSON-RPC connection.
 */
export class AcpClient {
  /**
   * @param options.command - executable to spawn.
   * @param options.args - arguments passed to it.
   * @param options.cwd - working directory for the child.
   * @param options.env - extra environment variables (merged over the parent).
   * @param options.log - debug logger scoped to the session.
   * @param options.permission - `allow` / `reject` / `ask` policy for permission requests.
   * @param options.onPermission - optional async resolver for the `ask` policy; receives
   *   `{ title, kind, options, signal }` and returns `allow`, `reject`, or undefined.
   * @param options.clientInfo - client name/version reported in `initialize`.
   */
  constructor(options) {
    this.options = options
    this.log = options.log
    this.nextId = 1
    this.pending = new Map()
    this.updateListeners = new Set()
    this.closed = false
    this.exitInfo = null
    this.stderrTail = []
    this.sessionId = undefined
    this.initializeResult = undefined
  }

  /** Spawn the adapter process and wire the JSON-RPC transport. */
  start() {
    const { command, args, cwd, env } = this.options
    this.log(`spawn: ${command} ${args.join(' ')} (cwd=${cwd})`)
    this.child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child.on('error', error => {
      this.log(`spawn error: ${String(error)}`)
      this.#failAll(new AcpError(`failed to start ACP adapter "${command}": ${String(error)}`, 'SPAWN'))
    })
    this.child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal }
      this.log(`adapter exited: code=${String(code)} signal=${String(signal)}`)
      const detail = this.stderrTail.slice(-6).join('\n')
      this.#failAll(new AcpError(
        `ACP adapter exited (code=${String(code)}, signal=${String(signal)})${detail === '' ? '' : `: ${detail}`}`,
        'EXIT',
      ))
    })
    this.child.stdin.on('error', error => this.log(`stdin error: ${String(error)}`))
    this.child.stdout.setEncoding('utf8')
    this.child.stderr.setEncoding('utf8')
    let buffer = ''
    this.child.stdout.on('data', chunk => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line !== '') this.#receiveLine(line)
        newline = buffer.indexOf('\n')
      }
    })
    this.child.stderr.on('data', chunk => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim() === '') continue
        this.stderrTail.push(line)
        if (this.stderrTail.length > 40) this.stderrTail.shift()
        this.log(`adapter stderr: ${line}`)
      }
    })
    return this
  }

  /** Send one notification (no id, no response). */
  notify(method, params) {
    this.#send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  /** Send one request and await its result. */
  request(method, params, signal) {
    if (this.closed) return Promise.reject(new AcpError('ACP client is closed', 'CLOSED'))
    const id = this.nextId++
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method })
    })
    this.#send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    if (signal !== undefined) {
      if (signal.aborted) this.#cancelPending(id, signal)
      else {
        const listener = () => this.#cancelPending(id, signal)
        signal.addEventListener('abort', listener, { once: true })
        const settle = () => signal.removeEventListener('abort', listener)
        promise.then(settle, settle)
      }
    }
    return promise
  }

  #cancelPending(id, signal) {
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.pending.delete(id)
    entry.reject(new AcpError('request cancelled', 'CANCELLED', { cause: signal.reason }))
  }

  #send(message) {
    if (this.closed || this.child === undefined || this.child.stdin.destroyed) return
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch (error) {
      this.log(`write failed: ${String(error)}`)
    }
  }

  #receiveLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.log(`ignoring non-JSON stdout line: ${line.slice(0, 200)}`)
      return
    }
    // Response to one of our requests.
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const entry = this.pending.get(message.id)
      if (entry === undefined) return
      this.pending.delete(message.id)
      if (message.error !== undefined) {
        entry.reject(new AcpError(message.error.message ?? 'ACP request failed', message.error.code, message.error.data))
      } else {
        entry.resolve(message.result)
      }
      return
    }
    // Request from the adapter to this client.
    if (message.method !== undefined && message.id !== undefined) {
      this.#handleIncomingRequest(message)
      return
    }
    // Notification from the adapter.
    if (message.method !== undefined) {
      this.#handleNotification(message)
      return
    }
  }

  #handleNotification(message) {
    if (message.method === 'session/update') {
      const params = message.params ?? {}
      for (const listener of this.updateListeners) {
        try {
          listener(params)
        } catch (error) {
          this.log(`update listener failed: ${String(error)}`)
        }
      }
      return
    }
    this.log(`unhandled notification: ${String(message.method)}`)
  }

  async #handleIncomingRequest(message) {
    try {
      if (message.method === 'session/request_permission') {
        const params = message.params ?? {}
        const optionId = await this.#choosePermission(params)
        if (optionId === undefined) {
          this.#send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } })
        } else {
          this.#send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId } } })
        }
        return
      }
      // Filesystem/terminal capabilities are not advertised, so any other
      // request is answered with method-not-found rather than hanging.
      this.#send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `method not supported by dsh-agent-proxy: ${String(message.method)}` },
      })
    } catch (error) {
      this.log(`incoming request failed: ${String(error)}`)
      this.#send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: String(error instanceof Error ? error.message : error) },
      })
    }
  }

  /** Apply the configured permission policy to one request. */
  async #choosePermission(params) {
    const options = Array.isArray(params.options) ? params.options : []
    const allow = options.find(option => option.kind === 'allow_once' || option.kind === 'allow_always')
    const reject = options.find(option => option.kind === 'reject_once' || option.kind === 'reject_always')
    const title = params.toolCall?.title ?? params.toolCall?.kind ?? 'tool call'
    const policy = this.options.permission ?? 'allow'
    this.log(`permission requested (${policy}): ${String(title)}`)
    if (policy === 'allow') return allow?.optionId
    if (policy === 'reject') return reject?.optionId
    const decide = this.options.onPermission
    if (typeof decide === 'function') {
      let verdict
      try {
        verdict = await decide({
          title: String(title),
          kind: typeof params.toolCall?.kind === 'string' ? params.toolCall.kind : undefined,
          options,
          signal: this.options.signal,
        })
      } catch (error) {
        this.log(`permission resolver failed: ${String(error)}`)
        verdict = undefined
      }
      if (verdict === 'allow') return allow?.optionId
      if (verdict === 'reject') return reject?.optionId
    }
    const fallback = this.options.permissionFallback ?? 'allow'
    this.log(`permission fallback: ${fallback}`)
    return fallback === 'allow' ? allow?.optionId : reject?.optionId
  }

  #failAll(error) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.reject(error)
    }
    for (const listener of this.updateListeners) {
      try {
        listener({ sessionUpdate: '__closed', error })
      } catch {}
    }
  }

  /** Register a `session/update` listener; returns its disposer. */
  onUpdate(listener) {
    this.updateListeners.add(listener)
    return () => this.updateListeners.delete(listener)
  }

  /** Perform the ACP `initialize` handshake. */
  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: this.options.clientInfo ?? { name: 'dsh-agent-proxy', version: '0.1.0' },
    })
    this.initializeResult = result
    this.log(`initialize: protocolVersion=${String(result?.protocolVersion)} authMethods=${String(result?.authMethods?.length ?? 0)}`)
    const authMethods = Array.isArray(result?.authMethods) ? result.authMethods : []
    const wanted = this.options.authMethodId
    if (wanted !== undefined) {
      await this.request('authenticate', { methodId: wanted })
      this.log(`authenticated with ${wanted}`)
    } else if (authMethods.length > 0) {
      this.log(`adapter advertises auth methods: ${authMethods.map(method => method.id).join(', ')}`)
    }
    return result
  }

  /** Create a fresh ACP session in `cwd`. */
  async newSession(cwd) {
    const result = await this.request('session/new', { cwd, mcpServers: [] })
    if (typeof result?.sessionId !== 'string') {
      throw new AcpError('ACP session/new returned no sessionId', 'PROTOCOL')
    }
    this.sessionId = result.sessionId
    this.log(`session/new: ${result.sessionId}`)
    return result
  }

  /** Whether the adapter advertised `session/load` support. */
  get supportsLoadSession() {
    const caps = this.initializeResult?.agentCapabilities
    return caps?.loadSession === true
  }

  /** Reopen a persisted ACP session, restoring its conversation. */
  async loadSession(sessionId, cwd) {
    const result = await this.request('session/load', { sessionId, cwd, mcpServers: [] })
    this.sessionId = sessionId
    this.log(`session/load: ${sessionId}`)
    return result
  }

  /** Send one prompt and stream its updates until the turn settles. */
  async *prompt({ sessionId, text, signal, images }) {
    const queue = new AsyncQueue()
    const dispose = this.onUpdate(params => {
      if (params.sessionId !== undefined && params.sessionId !== sessionId) return
      queue.push({ kind: 'update', update: params.update })
    })
    const settle = (() => {
      let settled = false
      return {
        resolve: value => {
          if (settled) return
          settled = true
          queue.push(value)
        },
      }
    })()
    const prompt = [{ type: 'text', text }]
    if (Array.isArray(images)) {
      for (const image of images) prompt.push(image)
    }
    const request = this.request('session/prompt', { sessionId, prompt }, signal)
    let failure
    request.then(
      result => settle.resolve({
        kind: 'done',
        stopReason: result?.stopReason ?? 'end_turn',
        usage: result?.usage ?? undefined,
      }),
      error => {
        failure = error
        settle.resolve({ kind: 'error', error })
      },
    )
    if (signal !== undefined) {
      const onAbort = () => {
        this.log('cancel requested')
        try {
          this.notify('session/cancel', { sessionId })
        } catch {}
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      try {
        for (;;) {
          const { value, done } = await queue.next()
          if (done) break
          yield value
          if (value.kind === 'done' || value.kind === 'error') break
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
        dispose()
      }
    } else {
      try {
        for (;;) {
          const { value, done } = await queue.next()
          if (done) break
          yield value
          if (value.kind === 'done' || value.kind === 'error') break
        }
      } finally {
        dispose()
      }
    }
    if (failure !== undefined && !(failure instanceof AcpError && failure.code === 'CANCELLED')) {
      throw failure
    }
  }

  /** Close stdin and terminate the adapter process with escalation. */
  async close() {
    if (this.closed) return
    this.closed = true
    const child = this.child
    if (child === undefined) return
    this.#failAll(new AcpError('ACP client closed', 'CLOSED'))
    try {
      child.stdin.end()
    } catch {}
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = new Promise(resolve => child.once('exit', resolve))
    try {
      child.kill('SIGTERM')
    } catch {}
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        this.log('adapter did not exit after SIGTERM; sending SIGKILL')
        try {
          child.kill('SIGKILL')
        } catch {}
      }
    }, 3000)
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))])
    clearTimeout(timer)
  }
}
