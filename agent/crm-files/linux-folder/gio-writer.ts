import { spawn } from 'node:child_process'
import { insideFolder } from './fuse-control.ts'
import { createEmblemPlanner, type MarkedPath } from './gio-emblems.ts'

// F-436 (Linux CRM Files folder), slice 1: the part that RUNS the planner's `gio set` calls (gio-emblems.ts), for the items a readdir has just listed. Bounded in every way, because one `gio` is one process:
// a few at a time, each with a time limit, at most `maxPerBatch` per listing (the rest is forgotten, so the next listing tries it again), and when `gio` is not on this PC at all the first failure
// stops everything and says so once. A call that fails makes the planner forget that path, so it is set again later. It changes only the person's own gvfs metadata (~/.local/share/gvfs-metadata): no file
// of the CRM, no file in the folder, no root. Dormant: nothing imports it yet; `run` is injected in tests.

/** The exit code `run` answers when gio could not be started at all (not installed), and when it ran out of time. */
export const GIO_MISSING = -2
export const GIO_TIMEOUT = -1
/** gio could not be started for a reason other than "not installed" (no processes left, no memory, no permission): this one call failed, gio may well be there for the next. */
export const GIO_SPAWN_FAILED = -3

/** G2 (Agent 14's second read): only a program that is NOT THERE (ENOENT) means "gio is missing" for good; any other reason it could not start (EAGAIN, EACCES, ENOMEM) is one failed call. */
export const exitCodeOfSpawnError = (e: unknown): number => ((e as { code?: string } | null)?.code === 'ENOENT' ? GIO_MISSING : GIO_SPAWN_FAILED)

export function runGio(args: string[], timeoutMs = 5_000): Promise<number> {
  return new Promise(resolve => {
    let thrown: unknown = null
    const child = (() => {
      try {
        return spawn('gio', args, { stdio: 'ignore' })
      } catch (e) {
        thrown = e
        return null
      }
    })()
    if (!child) {
      resolve(exitCodeOfSpawnError(thrown))
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      resolve(GIO_TIMEOUT)
    }, timeoutMs)
    timer.unref?.()
    child.on('error', e => {
      clearTimeout(timer)
      resolve(exitCodeOfSpawnError(e))
    })
    child.on('exit', code => {
      clearTimeout(timer)
      resolve(code ?? GIO_TIMEOUT)
    })
  })
}

export interface EmblemWriterOptions {
  /** Runs one `gio` with these arguments and answers its exit code (GIO_MISSING / GIO_TIMEOUT for the two ways it could not run). */
  run?: (args: string[]) => Promise<number>
  /** How many `gio` processes at once (default 4). */
  concurrency?: number
  /** The most calls made for one listing (default 400); the rest is forgotten and tried at the next listing. */
  maxPerBatch?: number
  /** How many batches may WAIT behind the one being applied (default 8); past it the oldest waiting one is dropped. */
  maxWaiting?: number
  /** The most gio processes started in any rolling minute, whatever the listings do (default 600). */
  maxPerMinute?: number
  /** The clock (tests). */
  now?: () => number
  /** G3 (Agent 14's second read): the folder the emblems may be set in. A path outside it is skipped and counted, whatever the caller gave (left out: no check, as before). */
  root?: string
  log?: (line: string) => void
}

export interface EmblemWriteResult {
  /** Calls that worked. */
  set: number
  /** Calls that failed (those paths are tried again at a later listing). */
  failed: number
  /** Paths gio cannot be given (an odd name): never tried. */
  skipped: number
  /** Calls left for the next listing because of the limit per listing, or because gio is not installed. */
  postponed: number
}

export function createEmblemWriter(o: EmblemWriterOptions = {}) {
  const run = o.run ?? ((args: string[]) => runGio(args))
  const concurrency = Math.max(1, o.concurrency ?? 4)
  const maxPerBatch = Math.max(1, o.maxPerBatch ?? 400)
  const maxWaiting = Math.max(1, o.maxWaiting ?? 8)
  const maxPerMinute = Math.max(1, o.maxPerMinute ?? 600)
  const now = o.now ?? Date.now
  const planner = createEmblemPlanner()
  let missing = false

  /** The path a planned call is for (gio set -t TYPE PATH ATTRIBUTE ...: always the fourth argument). */
  const pathOf = (args: string[]): string => args[3]

  // G1 (Agent 14's second read): the limits above are for ONE listing; many listings at once (find, du, a backup or an indexer walking the folder) would each start their own workers. So every apply() goes through
  // ONE queue (one batch at a time), at most `maxWaiting` batches wait (the oldest is dropped: it is no longer on screen), and a rolling per-minute budget caps the gio processes started whatever the listings do.
  const started: number[] = []
  const budgetLeft = (): boolean => {
    const t = now()
    while (started.length > 0 && t - started[0] >= 60_000) started.shift()
    return started.length < maxPerMinute
  }

  async function applyOne(batch: readonly MarkedPath[]): Promise<EmblemWriteResult> {
    const before = planner.skipped
    if (missing) return { set: 0, failed: 0, skipped: 0, postponed: batch.length }
    const inside = o.root === undefined ? batch : batch.filter(b => insideFolder(o.root!, b.path) !== null)
    const planned = planner.plan(inside)
    const result: EmblemWriteResult = { set: 0, failed: 0, skipped: planner.skipped - before + (batch.length - inside.length), postponed: 0 }
    const todo = planned.slice(0, maxPerBatch)
    for (const dropped of planned.slice(maxPerBatch)) {
      planner.forget(pathOf(dropped))
      result.postponed++
    }
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < todo.length) {
        const args = todo[next++]
        if (missing || !budgetLeft()) {
          planner.forget(pathOf(args))
          result.postponed++
          continue
        }
        started.push(now())
        let code: number
        try {
          code = await run(args)
        } catch {
          code = GIO_TIMEOUT
        }
        if (code === 0) result.set++
        else {
          planner.forget(pathOf(args))
          if (code === GIO_MISSING) {
            if (!missing) o.log?.('emblems: gio is not installed on this PC: no emblems will be set')
            missing = true
            result.postponed++
          } else result.failed++
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker))
    return result
  }

  const queue: Array<{ batch: readonly MarkedPath[]; resolve: (r: EmblemWriteResult) => void }> = []
  let pumping = false
  async function pump(): Promise<void> {
    if (pumping) return
    pumping = true
    try {
      for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
        let r: EmblemWriteResult
        try {
          r = await applyOne(job.batch)
        } catch {
          r = { set: 0, failed: job.batch.length, skipped: 0, postponed: 0 }
        }
        job.resolve(r)
      }
    } finally {
      pumping = false
    }
  }

  return {
    /** Sets the emblems for what was just listed; one batch at a time, never throws. A batch that waited too long behind others is dropped (answered "postponed"): the next listing of that folder asks again. */
    apply(batch: readonly MarkedPath[]): Promise<EmblemWriteResult> {
      return new Promise(resolve => {
        queue.push({ batch, resolve })
        while (queue.length > maxWaiting) {
          const old = queue.shift()!
          old.resolve({ set: 0, failed: 0, skipped: 0, postponed: old.batch.length })
        }
        void pump()
      })
    },
    /** A path was removed or renamed in the CRM: set its mark again if it comes back. */
    forget: (path: string) => planner.forget(path),
    /** gio was found missing: nothing more is tried. */
    get unavailable(): boolean {
      return missing
    },
  }
}
