/**
 * Terminal transport: run a CLI agent as a one-shot child process per turn and
 * stream its stdout into the conversation.
 *
 * This is the transport for agents that ship no ACP adapter, or for users who
 * prefer the CLI's own non-interactive entry point (`codex exec`, `claude -p`,
 * …). Each turn spawns the command in the session's working directory; the
 * DSH turn's abort signal terminates it.
 */
import { spawn } from 'node:child_process'
import { AsyncQueue } from '../async-queue.js'
import { ChunkStream } from '../chunks.js'

/** Expand the `{prompt}` placeholder in a configured argument template. */
function buildArgs(type, prompt) {
  const template = Array.isArray(type.promptArgs) ? type.promptArgs : undefined
  if (template === undefined) return [...(type.args ?? []), prompt]
  return template.map(arg => (arg.includes('{prompt}') ? arg.split('{prompt}').join(prompt) : arg))
}

/** A human-readable failure for a non-zero exit or spawn error. */
function exitFailure(type, code, signal, stderrTail) {
  const detail = stderrTail.trim() === '' ? '' : `: ${stderrTail.trim().split('\n').slice(-4).join(' ')}`
  return new Error(
    `agent-proxy CLI: "${type.command}" exited with code=${String(code)} signal=${String(signal)}${detail}`,
  )
}

export const cliTransport = {
  async *run({ bridge, prompt, options, cwd, type, log }) {
    const args = buildArgs(type, prompt)
    log(`cli spawn: ${String(type.command)} ${JSON.stringify(args).slice(0, 400)} (cwd=${cwd})`)
    const queue = new AsyncQueue()
    const child = spawn(type.command, args, {
      cwd,
      env: { ...process.env, ...type.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    bridge.cli = child
    let stderrTail = ''
    let killed = false
    let exit = null

    const kill = (reason) => {
      if (killed || exit !== null) return
      killed = true
      log(`cli kill (${reason})`)
      try {
        child.kill('SIGTERM')
      } catch {}
      const timer = setTimeout(() => {
        if (exit === null) {
          try {
            child.kill('SIGKILL')
          } catch {}
        }
      }, 2500)
      timer.unref?.()
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', text => queue.push({ kind: 'out', text: String(text) }))
    child.stderr?.on('data', text => {
      const value = String(text)
      stderrTail += value
      if (stderrTail.length > 8000) stderrTail = stderrTail.slice(-4000)
      log(`cli stderr: ${value.trim().slice(0, 400)}`)
      queue.push({ kind: 'err', text: value })
    })
    child.on('error', error => {
      exit = { code: null, signal: null }
      queue.push({ kind: 'error', error })
      queue.end()
    })
    child.on('exit', (code, signal) => {
      exit = { code, signal }
      if (bridge.cli === child) bridge.cli = undefined
      queue.push({ kind: 'exit', code, signal })
      queue.end()
    })

    const onAbort = () => kill('abort')
    const signal = options.signal
    if (signal !== undefined) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    let timeoutTimer
    if (typeof type.timeoutMs === 'number' && type.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => kill('timeout'), type.timeoutMs)
      timeoutTimer.unref?.()
    }

    const stream = new ChunkStream()
    const stderr = []
    try {
      for (;;) {
        const { value, done } = await queue.next()
        if (done) break
        if (value.kind === 'out') {
          stream.text(value.text)
        } else if (value.kind === 'err') {
          stderr.push(value.text)
          if (stderr.length > 40) stderr.shift()
        } else if (value.kind === 'error') {
          stream.finish({ kind: 'error', failure: { message: String(value.error), code: 'TRANSPORT' } })
          yield* stream.drain()
          throw value.error
        } else if (value.kind === 'exit') {
          if (signal?.aborted) {
            stream.finish({ kind: 'aborted', failure: { message: 'external CLI turn cancelled', code: 'ABORTED' } })
          } else if (value.code !== 0 && stream.empty) {
            stream.finish({ kind: 'error', failure: { message: exitFailure(type, value.code, value.signal, stderrTail).message, code: 'TRANSPORT' } })
            yield* stream.drain()
            throw exitFailure(type, value.code, value.signal, stderrTail)
          } else {
            stream.finish({ kind: 'stop' })
          }
          yield* stream.drain()
          return
        }
        yield* stream.drain()
      }
      stream.finish(signal?.aborted
        ? { kind: 'aborted', failure: { message: 'external CLI turn cancelled', code: 'ABORTED' } }
        : { kind: 'stop' })
      yield* stream.drain()
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (exit === null) kill('turn settled')
    }
  },

  async dispose(bridge) {
    const child = bridge.cli
    if (child === undefined) return
    bridge.cli = undefined
    try {
      child.kill('SIGTERM')
    } catch {}
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
    }, 2000)
    timer.unref?.()
  },
}
