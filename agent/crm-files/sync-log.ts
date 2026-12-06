import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  type CrmSyncVia,
  type CrmSyncView,
  syncViaOf,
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
  /** F-429: where the transfer comes from (the drive and what goes with it, or the CRM Files folder in File Explorer). Left out = not said (the page shows it with the drive's). */
  via?: CrmSyncVia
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
      // N3 (Agent 14, 5 Dec): a folder made here (the per-person logs' own) is owner-only too, where the file system has modes: its file names are the people's ids. (An existing folder is left as it is.)
      mkdirSync(path.dirname(o.file), { recursive: true, mode: 0o700 })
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
    history.push({ id: a.id, direction: a.direction, ...(a.via ? { via: a.via } : {}), name: a.name, folder: a.folder, size: a.size, result, reason: result === 'failed' ? reason : null, at: stamp(now()) })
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
        const via = syncViaOf(s.via)
        active.set(id, { id, direction: s.direction, ...(via ? { via } : {}), name, folder: cleanSyncText(s.folder ?? '', SYNC_NAME_MAX), size, bytes: null, since: stamp(now()) })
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

// ---- one log PER PERSON (F-415 slice 2, job 1) ---------------------------------------------------------------------------------------------------------------------------------------------
// Everyone sees the Sync tab for their own device. A person who is not the first owner has no drive, spool or synced folder on this PC; what the agent does FOR them is what they send through the page (an upload, a new
// version), through a CRM files service of their own (index.ts `staff`). Each such service gets the log of THAT person, kept in a file of its own: a name can only reach the log of the person whose session made the
// transfer, by construction (nothing is filtered afterwards, and the route never takes a person from the request). The same bounds as the PC's log apply to every one of them, and the folder is bounded too.

/** How many person logs are kept open in memory at once (the least recently used is written and let go). */
export const SYNC_LOGS_OPEN = 32
/** How many person log FILES the folder may hold: past it the oldest are removed (a hub with many people must not grow the folder without limit). */
export const SYNC_LOGS_FILES = 64

/** A person's id as the CRM gives it: a UUID. Anything else never becomes a file name. */
const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface SyncLogs {
  /** The log of one person (the id lower-cased and checked); null for anything that is not a person's id. The same object for the same person while it is kept open. */
  forPerson(id: string): SyncLog | null
  /**
   * A log for a person's SERVICE to hold: it finds the person's log each time it is used, so a log that was let go (the least recently used) is opened again and no transfer of that person goes unrecorded.
   * Null for anything that is not a person's id.
   */
  bound(id: string): SyncLog | null
  /** How many are open now (tests). */
  openCount(): number
  /** Writes every open log and lets them go. */
  closeAll(): void
}

export interface SyncLogsOptions {
  /** The folder of the person files (<state>/crm-sync-log). */
  dir: string
  now?: () => number
  open?: number
  files?: number
  days?: number
  log?: { warn(m: string): void }
}

export function createSyncLogs(o: SyncLogsOptions): SyncLogs {
  const open = new Map<string, SyncLog>()
  const maxOpen = Math.max(1, Math.floor(o.open ?? SYNC_LOGS_OPEN))
  const maxFiles = Math.max(1, Math.floor(o.files ?? SYNC_LOGS_FILES))
  const keepMs = Math.max(1, o.days ?? CRM_SYNC_DAYS) * DAY_MS
  const now = o.now ?? Date.now
  let closed = false

  /**
   * The folder's bound: a file untouched for longer than the history keeps is empty by now (removed), and past `maxFiles` the oldest go; one that is open is never removed, and neither is the file of the
   * person being opened right now (`opening`): N2 (Agent 14, 5 Dec), the oldest file in an over-full folder could be the opener's own, and they would lose their history while someone idle kept theirs. Never throws.
   */
  function prune(opening: string) {
    try {
      const rows = readdirSync(o.dir)
        .filter(n => n.endsWith('.json') && PERSON_ID.test(n.slice(0, -5)))
        .map(n => ({ n, id: n.slice(0, -5), at: statSync(path.join(o.dir, n)).mtimeMs }))
        .filter(r => !open.has(r.id) && r.id !== opening)
        .sort((a, b) => a.at - b.at)
      // The opener's own file counts toward the cap (it stays), so the others make room for it.
      const mine = existsSync(path.join(o.dir, opening + '.json')) ? 1 : 0
      const total = rows.length + open.size + mine
      let over = Math.max(0, total - maxFiles)
      for (const r of rows) {
        if (over > 0 || now() - r.at > keepMs) {
          rmSync(path.join(o.dir, r.n), { force: true })
          over--
        }
      }
    } catch {
      // the folder is not there yet, or cannot be read: nothing to prune
    }
  }

  function forPerson(id: string): SyncLog | null {
    if (closed || typeof id !== 'string') return null
    const key = id.toLowerCase()
    if (!PERSON_ID.test(key)) return null
    const hit = open.get(key)
    if (hit) {
      // most recently used goes last
      open.delete(key)
      open.set(key, hit)
      return hit
    }
    prune(key)
    const made = createSyncLog({ file: path.join(o.dir, key + '.json'), now: o.now, log: o.log })
    open.set(key, made)
    if (open.size > maxOpen) {
      const oldest = open.keys().next().value
      if (oldest !== undefined) {
        open.get(oldest)?.close()
        open.delete(oldest)
      }
    }
    return made
  }

  return {
    forPerson,
    bound(id) {
      if (typeof id !== 'string') return null
      const key = id.toLowerCase()
      if (!PERSON_ID.test(key)) return null
      const forThem = () => (closed ? null : forPerson(key))
      return {
        begin: s => forThem()?.begin(s) ?? null,
        view: () => forThem()?.view() ?? { active: [], history: [], keep: CRM_SYNC_KEEP, days: CRM_SYNC_DAYS },
        flush: () => forThem()?.flush(),
        close: () => undefined,
      }
    },
    openCount: () => open.size,
    closeAll() {
      closed = true
      for (const l of open.values()) l.close()
      open.clear()
    },
  }
}
