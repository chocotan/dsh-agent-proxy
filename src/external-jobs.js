/** Adopt already-running external background processes into ctx.jobs. Never spawns commands. */
import { constants, openSync, closeSync, readSync, fstatSync, readFileSync } from 'node:fs'
import { resolve, isAbsolute } from 'node:path'

/** Linux start time fences PID reuse. No command line or environment is read. */
export function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (tail[0] === 'Z' || tail[0] === 'X') return undefined
    return `${pid}:${tail[19]}` // stat field 22 (starttime)
  } catch { return undefined }
}

/** Registry-pumped output source, preserving the external tool's real output filename. */
export function externalFileSource(filename, cwd) {
  const path = isAbsolute(filename) ? filename : resolve(cwd, filename)
  return {
    channel: 'stdout',
    read(fromByte) {
      let fd
      try {
        // Refuse final-component symlinks; this operation reads only a tool-reported output file.
        fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
        const stat = fstatSync(fd)
        if (!stat.isFile()) return { text: '', nextOffset: fromByte, lossy: false }
        const size = stat.size
        const requested = fromByte > size ? 0 : Math.max(0, fromByte)
        const start = Math.max(requested, size - 1024 * 1024)
        const length = size - start
        const bytes = Buffer.alloc(length)
        const read = length === 0 ? 0 : readSync(fd, bytes, 0, length, start)
        return { text: bytes.subarray(0, read).toString('utf8'), nextOffset: start + read, lossy: fromByte > size || start > requested, spillPath: path }
      } catch (error) {
        if (error?.code !== 'ENOENT') return { text: '', nextOffset: fromByte, lossy: false }
        return { text: '', nextOffset: fromByte, lossy: false }
      } finally { if (fd !== undefined) closeSync(fd) }
    },
  }
}

/**
 * Per-bridge producer manager. ctx.jobs owns job ids, output rings, observers,
 * owner fencing, wait/kill and lifecycle events; this producer owns observation
 * of the external process and forwards a requested kill to that exact PID.
 */
export function createExternalJobs({ ctx, owner, log = () => {}, pollMs = 250 }) {
  const jobs = ctx.get('jobs')
  const records = new Map()
  let controller
  let disposed = false
  const end = (record, outcome) => {
    if (record.settled) return
    record.settled = true
    clearInterval(record.timer)
    clearTimeout(record.escalation)
    record.resolve(outcome)
  }
  const refresh = (record, details) => {
    if (details) record.details = { ...record.details, ...details }
    const { status, exitCode, pid } = record.details
    if (status === 'failed' || (Number.isInteger(exitCode) && exitCode !== 0)) {
      return end(record, { status: 'failed', detail: Number.isInteger(exitCode) ? `exit code: ${exitCode}` : 'External background job failed' })
    }
    if (status === 'completed' || status === 'done' || status === 'finished') {
      return end(record, { status: 'completed', detail: Number.isInteger(exitCode) ? `exit code: ${exitCode}` : 'External background job completed' })
    }
    if (status === 'killed' || status === 'cancelled' || status === 'stopped') return end(record, { status: 'killed', detail: 'External background job stopped' })
    let alive = false
    if (Number.isInteger(pid) && pid > 1) {
      try { process.kill(pid, 0); alive = true } catch (error) { alive = error?.code !== 'ESRCH' }
    }
    if ((record.identity && processIdentity(pid) !== record.identity) || (Number.isInteger(pid) && !alive)) {
      end(record, { status: record.killing ? 'killed' : 'completed', detail: record.killing ? 'External process terminated' : 'External process exited; exit code unavailable' })
    }
  }
  return {
    /** Start one registry record without starting the external command again. */
    register(details, toolCall, { historical = false } = {}) {
      if (disposed) throw new Error('External background job manager is disposed')
      if (!jobs) throw new Error('DSH jobs service is unavailable; cannot adopt external background job')
      if (historical && (!['completed', 'done', 'finished', 'failed', 'killed', 'cancelled', 'stopped'].includes(details.status) || typeof jobs.wait !== 'function')) {
        throw new Error('Historical background adoption requires a terminal outcome and a registry wait collector')
      }
      const key = String(details.externalId ?? details.pid ?? details.outputFile ?? toolCall?.callId)
      const existing = records.get(key) ?? [...records.values()].find(record =>
        (Number.isSafeInteger(details.pid) && record.details.pid === details.pid)
        || (typeof details.outputFile === 'string' && record.details.outputFile === details.outputFile && record.details.cwd === details.cwd))
      if (existing) { refresh(existing, details); return existing.jobId }
      controller ??= jobs.attachController('agent-proxy external jobs')
      const record = { details: { ...details }, identity: processIdentity(details.pid), settled: false, killing: false, timer: undefined, resolve: undefined, jobId: undefined }
      const sources = typeof details.outputFile === 'string' && details.outputFile !== ''
        ? [externalFileSource(details.outputFile, details.cwd)] : undefined
      record.jobId = jobs.start({
        kind: 'bash', owner, label: details.label || details.command || 'External background command', toolCall,
        ...(sources ? { output: sources } : {}),
        run(handle) {
          const done = new Promise(resolveDone => { record.resolve = resolveDone })
          handle.updateProgress(`External ${details.externalId ?? 'job'}${Number.isInteger(details.pid) ? ` · PID ${details.pid}` : ''}`)
          // Give the registry its hooks before a synchronously known terminal outcome resolves.
          queueMicrotask(() => refresh(record))
          record.timer = setInterval(() => refresh(record), pollMs)
          record.timer.unref?.()
          return {
            done,
            cancel(reason) {
              if (record.settled) return
              const pid = record.details.pid
              if (!record.identity || processIdentity(pid) !== record.identity) {
                if (record.identity) { end(record, { status: 'killed', detail: 'External process no longer exists' }); return }
                throw new Error('Cannot safely stop this external job: no verified process identity was reported')
              }
              record.killing = true
              try {
                process.kill(pid, 'SIGTERM')
                record.escalation = setTimeout(() => {
                  if (!record.settled && processIdentity(pid) === record.identity) {
                    try { process.kill(pid, 'SIGKILL') } catch {}
                  }
                }, 1500)
                record.escalation.unref?.()
              }
              catch (error) {
                if (error?.code !== 'ESRCH') throw error
                end(record, { status: 'killed', detail: reason || 'External process already exited' })
              }
            },
          }
        },
      })
      // Register a live waiter before the queued producer settlement. The
      // native registry then emits awaited:true, and the standard tool-jobs
      // reporter does not replay an old completion into the model's inbox.
      if (historical) {
        void jobs.wait(record.jobId, 5000, owner).catch(error => log(`historical job collection failed: ${String(error)}`))
      }
      records.set(key, record)
      log(`external background job ${key} -> ${record.jobId}`)
      return record.jobId
    },
    /** Restore a known finished task and retained output without waking its owner. */
    registerHistorical(details) {
      return this.register(details, undefined, { historical: true })
    },
    /** Fold later bg_status/bg_output reports into an adopted registry job. */
    update(details) {
      const key = String(details.externalId ?? details.pid ?? details.outputFile ?? '')
      const record = records.get(key) ?? [...records.values()].find(entry =>
        (Number.isSafeInteger(details.pid) && entry.details.pid === details.pid)
        || (typeof details.outputFile === 'string' && entry.details.outputFile === details.outputFile))
      if (record) refresh(record, details)
      return record?.jobId
    },
    /** Stop owned external work and await producer observers at plugin/bridge teardown. */
    async dispose() {
      if (disposed) return
      disposed = true
      for (const record of records.values()) {
        if (record.settled) continue
        try { jobs.kill(record.jobId, owner, 'External ACP session disposed') }
        catch (error) {
          log(`external job stop unavailable: ${String(error)}`)
          end(record, { status: 'failed', detail: 'Observation ended; external process could not be safely stopped' })
        }
      }
      // Never keep the plugin teardown parked on an uncooperative external process.
      await Promise.all([...records.values()].map(async record => {
        if (record.settled) return
        const deadline = Date.now() + 2500
        while (!record.settled && Date.now() < deadline) await new Promise(resolveDelay => setTimeout(resolveDelay, 50))
        if (!record.settled) end(record, { status: 'failed', detail: 'External process did not terminate after SIGTERM' })
      }))
      if (controller) controller()
      records.clear()
    },
  }
}
