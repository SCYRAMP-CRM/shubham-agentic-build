import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  CRM_SYNC_DAYS,
  CRM_SYNC_KEEP,
  SYNC_NAME_MAX,
  SYNC_REASON_MAX,
  cleanSyncText,
  readSyncDone,
  type CrmSyncActive,
  type CrmSyncDirection,
  type CrmSyncDone,
  type CrmSyncView,
} from '../../shared/crm-sync.ts'

// F-415 (slice 1): the SYNC LOG. What the agent knew before: the waiting saves (the spool) and a count. A transfer that goes straight through was recorded nowhere, so "how many files are
// syncing now" and "what has synced" could not be answered. This is a small recorder for exactly that:
//   - the transfers in flight now (up to the CRM / down from it): name, folder, size, bytes so far when known, since when;
//   - a bounded history of finished ones: name, folder, size, direction, done or failed with the plain reason, when. The last 200 and none older than 7 days, oldest dropped.
// It is kept in this PC's agent state folder (<state>/crm-sync-log.json), written whole or not at all (a temporary file, then a rename), a little after a change and never on the hot path.
// A missing or damaged file is an empty history, never an error. Names only: never file content, never a secret, and NEVER a name in a log line (a log travels). Memory is bounded: 200 finished
// lines and a few in flight.
// The recorder never changes how a sync works: every call into it is swallowed if it throws (`track`), nothing is awaited for it, and a transfer it cannot record simply goes unrecorded.

/** How many transfers may be in flight at once in the recorder (a stuck program cannot grow it; the sync itself is never limited by this). */
export const SYNC_ACTIVE_MAX = 100
/** A transfer that never reported an end (a fault) is dropped from the live list after this long. */
export const SYNC_ACTIVE_STALE_MS = 24 * 60 * 60 * 1000
/** The file is written at most this often (a burst of small files is one write). */
export const SYNC_SAVE_MS = 1000

const DAY_MS = 24 * 60 * 60 * 1000

export interface SyncStart {
  direction: CrmSyncDirection
  name: string
  folder?: string | null
  size?: number | null
}

/** One transfer being recorded. None of these throws. */
export interface SyncTransfer {
  /** Bytes so far (a number; cheap: it is only kept). */
  progress(bytes: number): void
  /** It did not happen after all (a file left alone on purpose): it leaves the live list and is not in the history. */
  cancel(): void
  done(): void
  fail(why: unknown): void
}

export interface SyncLog {
  /** Starts recording a transfer; null when it cannot be recorded (too many in flight, or a fault). Never throws. */
  begin(s: SyncStart): SyncTransfer | null
  /** The live list and the history, newest first. A copy. */
  view(): CrmSyncView
  /** Writes the file now (a stop, and the tests). */
  flush(): void
  /** Writes the file and stops the timer. */
  close(): void
}

export interface SyncLogOptions {
  /** Where it is kept; null = not kept (a test, or a PC with no state folder). */
  file: string | null
  now?: () => number
  keep?: number
  days?: number
  saveMs?: number
  activeMax?: number
  /** Only fixed sentences, never a name. */
  log?: { warn(m: string): void }
}

/** A failure in plain words for the history: the words of a refusal of this app (they carry a status number), else a fixed sentence (a program's own error can hold a path). */
export function syncReason(e: unknown): string {
  const x = e as { status?: unknown; message?: unknown } | null
  if (x && typeof x === 'object' && typeof x.status === 'number' && typeof x.message === 'string') {
    const first = x.message.split(String.fromCharCode(10))[0]
    const words = cleanSyncText(first, SYNC_REASON_MAX)
    if (words) return words
  }
  return 'It did not go through. It is tried again.'
}

export function createSyncLog(o: SyncLogOptions): SyncLog {
  const now = o.now ?? Date.now
  const keep = Math.max(1, Math.floor(o.keep ?? CRM_SYNC_KEEP))
  const keepMs = Math.max(1, o.days ?? CRM_SYNC_DAYS) * DAY_MS
  const saveMs = o.saveMs ?? SYNC_SAVE_MS
  const activeMax = o.activeMax ?? SYNC_ACTIVE_MAX
  const active = new Map<string, CrmSyncActive>()
  /** Oldest first in memory; the view reverses. */
  let history: CrmSyncDone[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let dirty = false
  let closed = false
  let warned = false

  const stamp = (ms: number) => new Date(ms).toISOString()
  const fresh = (d: CrmSyncDone, t: number) => {
    const at = Date.parse(d.at)
    return Number.isFinite(at) && t - at <= keepMs
  }
  /** The bound: nothing older than the days, and at most `keep` lines (the newest). */
  function prune() {
    const t = now()
    history = history.filter(d => fresh(d, t))
    if (history.length > keep) history = history.slice(history.length - keep)
  }

  // What was kept before. A file that cannot be read or understood is an empty history (and one sentence in the log, with no name in it).
  if (o.file) {
    try {
      const raw = readFileSync(o.file, 'utf8')
      const j: unknown = JSON.parse(raw)
      const lines = typeof j === 'object' && j !== null && Array.isArray((j as { history?: unknown }).history) ? (j as { history: unknown[] }).history : []
      history = lines.map(readSyncDone).filter((d): d is CrmSyncDone => d !== null).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      prune()
    } catch (e) {
      history = []
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') o.log?.warn('crm sync log: the file could not be read; it starts empty')
    }
  }

  function save() {
    timer = null
    if (!o.file || !dirty) return
    dirty = false
    try {
      prune()
      mkdirSync(path.dirname(o.file), { recursive: true })
      const tmp = `${o.file}.tmp`
      // Owner-only on a PC that has file modes (like the token file): the history holds file names. (Windows ignores the mode; the state folder is the user's own.)
      writeFileSync(tmp, JSON.stringify({ v: 1, history }), { mode: 0o600 })
      try {
        renameSync(tmp, o.file)
      } catch (e) {
        rmSync(tmp, { force: true })
        throw e
      }
      warned = false
    } catch {
      dirty = true
      if (!warned) {
        warned = true
        o.log?.warn('crm sync log: the file could not be written; the history is kept in memory')
      }
    }
  }
  function later() {
    dirty = true
    if (timer || closed || !o.file) return
    timer = setTimeout(save, saveMs)
    timer.unref?.()
  }

  function flush() {
    if (timer) clearTimeout(timer)
    timer = null
    dirty = true
    save()
  }

  function dropStale() {
    const t = now()
    for (const [id, a] of active) if (t - Date.parse(a.since) > SYNC_ACTIVE_STALE_MS) active.delete(id)
  }

  function finish(id: string, result: 'done' | 'failed', reason: string | null) {
    const a = active.get(id)
    if (!a) return
    active.delete(id)
    history.push({ id: a.id, direction: a.direction, name: a.name, folder: a.folder, size: a.size, result, reason: result === 'failed' ? reason : null, at: stamp(now()) })
    prune()
    later()
  }

  return {
    begin(s) {
      try {
        if (closed) return null
        dropStale()
        if (active.size >= activeMax) return null
        const name = cleanSyncText(s.name, SYNC_NAME_MAX)
        if (!name || (s.direction !== 'up' && s.direction !== 'down')) return null
        const size = typeof s.size === 'number' && Number.isFinite(s.size) && s.size >= 0 ? Math.floor(s.size) : null
        const id = randomBytes(6).toString('hex')
        active.set(id, { id, direction: s.direction, name, folder: cleanSyncText(s.folder ?? '', SYNC_NAME_MAX), size, bytes: null, since: stamp(now()) })
        return {
          progress(bytes) {
            const a = active.get(id)
            if (a && Number.isFinite(bytes) && bytes >= 0) a.bytes = Math.floor(bytes)
          },
          cancel() {
            active.delete(id)
          },
          done() {
            try {
              finish(id, 'done', null)
            } catch {
              active.delete(id)
            }
          },
          fail(why) {
            try {
              finish(id, 'failed', syncReason(why))
            } catch {
              active.delete(id)
            }
          },
        }
      } catch {
        return null
      }
    },
    view() {
      try {
        dropStale()
        prune()
        return {
          active: [...active.values()].sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.id < b.id ? -1 : 1)).map(a => ({ ...a })),
          history: history.map(h => ({ ...h })).reverse(),
          keep,
          days: Math.round(keepMs / DAY_MS),
        }
      } catch {
        return { active: [], history: [], keep, days: Math.round(keepMs / DAY_MS) }
      }
    },
    flush,
    close() {
      if (closed) return
      flush()
      closed = true
    },
  }
}

/**
 * Runs one transfer and records it. The ONE call the sync code makes: `await track(log, { direction: 'up', name, folder, size }, t => doTheTransfer(t))`. What `run` answers or throws is passed on
 * unchanged; the recorder is only told. A fault in the recorder (a throw from begin, progress, done or fail) is swallowed: a recorder can never make a sync fail or wait.
 */
export async function track<T>(log: SyncLog | null | undefined, what: SyncStart, run: (t: SyncTransfer | null) => Promise<T>): Promise<T> {
  let raw: SyncTransfer | null = null
  try {
    raw = log?.begin(what) ?? null
  } catch {
    raw = null
  }
  // What `run` is given swallows a fault of the recorder in every call, so a progress report in the middle of a download cannot break it either.
  const quiet = (f: () => void) => {
    try {
      f()
    } catch {
      // never fails a sync
    }
  }
  const t: SyncTransfer | null = raw && {
    progress: b => quiet(() => raw.progress(b)),
    cancel: () => quiet(() => raw.cancel()),
    done: () => quiet(() => raw.done()),
    fail: why => quiet(() => raw.fail(why)),
  }
  let result: T
  try {
    result = await run(t)
  } catch (e) {
    t?.fail(e)
    throw e
  }
  t?.done()
  return result
}
