import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  MAX_UPSTREAM_FILE_BYTES,
  UPSTREAM_DIR,
  UPSTREAM_FILE,
  humanSet,
  parseUpstream,
  serializeUpstream,
  shrinkToCap,
  utf8Bytes,
  type HumanPatch,
  type UpstreamFile,
  type UpstreamRead,
  type UpstreamRow,
} from '../../../shared/hs-upstream.ts'
import { writeAtomic } from '../../config.ts'
import { lockToThisUser } from '../../appdb/connection.ts'
import type { Logger } from '../../log.ts'

// F-463 (Shubham: "when there is an update in the codebase of T3 ... and the Hindsight codebase ... we should have the ability to tell an agent: 'Go make this better'"): the store of the upstream rows, in the app's own hub.
// ONE file (<state>/agent/agentic/hindsight-t3/upstream.json), named only here; the watch (watch.ts) writes found changes through change() and the human-only routes (routes.ts) write a person's status through set(). The rules are
// shared/hs-upstream.ts. The file is the app's own: mode 0600 and, on Windows, locked to this user (the same helper the prompts file uses), never sent to a chat, never logged (a log line is a count). A DAMAGED file (it is there but is not
// exactly what this module writes) is never read and never written over: every call says "unreadable" until a person has looked at the file. A missing file is "nothing found yet". Written whole to a temp name and renamed. Everything
// here is synchronous and single-threaded, so one call never sees half of another (the watch's network waits happen OUTSIDE this module; only their result is applied here, in one step).

export class UpstreamError extends Error {
  readonly kind: 'unreadable' | 'bad' | 'missing' | 'write-failed'
  constructor(kind: UpstreamError['kind']) {
    super(kind)
    this.kind = kind
  }
}

export interface UpstreamStore {
  /** The whole file as it is now. Throws UpstreamError('unreadable') for a damaged file. */
  read(): UpstreamFile
  /** False when the file is damaged or cannot be read (the watch then makes no call at all: it could not count its budget). */
  readable(): boolean
  /** The ONE write path of the watch: `fn` gets the file as it is now (so a person's change made during a network wait is kept) and returns the next one. Throws UpstreamError('unreadable' | 'write-failed'). */
  change(fn: (f: UpstreamFile) => UpstreamFile, what: string): UpstreamFile
  /** A person's change to one row (status, note, module, feature). Throws UpstreamError('missing' | 'bad' | 'unreadable' | 'write-failed'). */
  set(id: string, patch: HumanPatch, by: string): UpstreamRow
}

export function createUpstreamStore(o: {
  /** The agentic state folder; the file is <dir>/hindsight-t3/upstream.json. */
  dir: string
  log?: Pick<Logger, 'info' | 'warn'>
  /** A test's own reader: the text of the file, or null when there is none. */
  readText?: (file: string) => string | null
  /** A test's own writer (the default writes atomically, mode 0600). */
  writeText?: (file: string, text: string) => void
  now?: () => number
  /** Locks the file to this user (default: the app DB's helper; a no-op off Windows). */
  lock?: (file: string) => boolean
}): UpstreamStore {
  const file = path.join(o.dir, UPSTREAM_DIR, UPSTREAM_FILE)
  const now = o.now ?? Date.now
  const lock = o.lock ?? lockToThisUser
  let cache: { sig: string; file: UpstreamFile } | null = null
  /** The signature of a file seen damaged: the same file is not parsed again and again. */
  let bad: string | null = null

  const sigOf = (): string | null => {
    try {
      const s = statSync(file)
      return `${s.mtimeMs}:${s.size}`
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : null
    }
  }
  function read0(): UpstreamRead {
    try {
      if (o.readText) {
        const got = parseUpstream(o.readText(file))
        if (!got.ok) o.log?.warn('upstream: the file could not be read; nothing is changed and nothing is written over it')
        return got
      }
      const sig = sigOf()
      if (sig === null) return { ok: false }
      if (cache && cache.sig === sig) return { ok: true, file: cache.file }
      if (bad === sig) return { ok: false }
      let got: UpstreamRead
      if (sig === 'none') got = parseUpstream(null)
      else if (statSync(file).size > MAX_UPSTREAM_FILE_BYTES) got = { ok: false }
      else got = parseUpstream(readFileSync(file, 'utf8'))
      if (got.ok) {
        cache = { sig, file: got.file }
        bad = null
      } else {
        bad = sig
        o.log?.warn('upstream: the file could not be read; nothing is changed and nothing is written over it')
      }
      return got
    } catch {
      // any other trouble reading a file that may be there: not "nothing found yet", never a write over it
      return { ok: false }
    }
  }
  const mustRead = (): UpstreamFile => {
    const got = read0()
    if (!got.ok) throw new UpstreamError('unreadable')
    return got.file
  }
  /**
   * The ONE place a change is written. Over the caps (5,000 rows, 2 MB) the OLDEST rows nobody has touched go, just enough (a row with a status, a note or a chosen module never does; neither does a row this very change added); still over,
   * the write is REFUSED (nothing is written, the old file stays, the caller sees a failed write). What is remembered is what was really written.
   */
  function save(prev: UpstreamFile, next: UpstreamFile, what: string): UpstreamFile {
    let out = next
    let text = serializeUpstream(next)
    if (next.rows.length > 5_000 || utf8Bytes(text) > MAX_UPSTREAM_FILE_BYTES) {
      const before = new Set(prev.rows.map(r => r.id))
      const fresh = new Set(next.rows.filter(r => !before.has(r.id)).map(r => r.id))
      const fitted = shrinkToCap(next, fresh)
      if (fitted === null) {
        o.log?.warn(`upstream not saved (the file would pass its size limit and only rows somebody touched are left to drop): ${next.rows.length} rows`)
        throw new UpstreamError('write-failed')
      }
      out = fitted.file
      text = serializeUpstream(out)
      o.log?.info(`upstream: the file was at its size limit, ${fitted.dropped} untouched rows were dropped (the oldest first)`)
    }
    try {
      if (o.writeText) o.writeText(file, text)
      else {
        writeAtomic(file, text, 0o600)
        try {
          lock(file)
        } catch {
          // best effort: the state folder is this user's own
        }
      }
    } catch {
      o.log?.warn(`upstream not saved (write failed): ${next.rows.length} rows`)
      throw new UpstreamError('write-failed')
    }
    cache = o.readText || o.writeText ? null : (() => { const sig = sigOf(); return sig === null ? null : { sig, file: out } })()
    bad = null
    o.log?.info(`upstream ${what}: ${out.rows.length} rows`)
    return out
  }

  return {
    read: mustRead,
    readable: () => read0().ok,
    change(fn, what) {
      const prev = mustRead()
      const next = fn(prev)
      if (next === prev) return prev
      return save(prev, next, what)
    },
    set(id, patch, by) {
      const prev = mustRead()
      const got = humanSet(prev, id, patch, by, new Date(now()).toISOString())
      if ('refused' in got) throw new UpstreamError(got.refused)
      save(prev, got.file, 'row changed by a person')
      return got.row
    },
  }
}
