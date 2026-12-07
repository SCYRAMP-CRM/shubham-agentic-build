import { readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  MAX_QUEUE_FILE_BYTES,
  addItems,
  editItem,
  findItem,
  parseQueue,
  queueForWire,
  removeItem,
  reorder,
  serializeQueue,
  setFailure,
  type QueueFile,
  type QueueItem,
  type QueuePatch,
  type QueueRead,
  type QueueRefusal,
  type QueueWire,
} from '../../shared/prompt-queue.ts'
import { utf8Bytes } from '../../shared/prompts.ts'
import { writeAtomic } from '../config.ts'
import { lockToThisUser } from '../appdb/connection.ts'
import type { Logger } from '../log.ts'

// F-457 slice 2: the store of a person's QUEUE of prompts to run later (shared/prompt-queue.ts holds the rules), in the app's own small file NEXT TO the floors' prompts file and never inside it (floor-prompt-queue.json: an older build
// rebuilds the floor prompts file from the floors it knows and would drop a field it does not know; a sibling file is not opened by it at all, so a rollback loses nothing and rewrites nothing). ONE module names the file; the human-only routes in
// agent/agentic/prompt-queue-routes.ts are its only callers (a test pins that no other module opens it, and that this module never opens the prompts file). The file is the app's own and holds what a person typed: mode 0600 and, on
// Windows, locked to this user (the same helper the prompts file uses), read only through this door, never sent to a chat or an agent, never logged (a log line is a count). A DAMAGED file (it is there but is not what this module writes) is never read
// and never written over: every call says "unreadable" and the file stays as it is. A missing file is "an empty queue". Written whole to a temp name and renamed. Everything here is synchronous and single-threaded, so one call never sees half of another.

export const PROMPT_QUEUE_FILE = 'floor-prompt-queue.json'

export class QueueError extends Error {
  readonly kind: 'unreadable' | 'write-failed' | QueueRefusal
  /** For a refused add: which pasted text (from 0). */
  readonly index?: number
  constructor(kind: QueueError['kind'], index?: number) {
    super(kind)
    this.kind = kind
    if (index !== undefined) this.index = index
  }
}

export interface PromptQueueStore {
  /** This person's rows in his order. Throws QueueError('unreadable') for a damaged file. */
  list(personId: string): QueueWire
  /** One row, or null. */
  get(personId: string, id: string): QueueItem | null
  /** Rows added at the end, in the order given, all or nothing. Throws QueueError (empty / long with the index of the text, full, bad, unreadable, write-failed). */
  add(personId: string, texts: readonly unknown[]): QueueItem[]
  /** A row's text and/or place changed. Throws QueueError('none' | 'empty' | 'long' | 'bad' | ...). */
  edit(personId: string, id: string, patch: QueuePatch): QueueItem
  remove(personId: string, id: string): void
  /** His order (see shared reorder). Never loses a row. */
  order(personId: string, ids: readonly unknown[]): void
  /** The reason the last send did not finish (kept on the row), or null to clear it. Never throws: a log line at most. */
  fail(personId: string, id: string, failure: { code: string; words: string } | null): void
}

export function createPromptQueue(o: {
  dir: string
  log?: Pick<Logger, 'info' | 'warn'>
  /** A test's own reader: the text of the file, or null when there is none. */
  readText?: (file: string) => string | null
  now?: () => number
  newId?: () => string
  /** Locks the file to this user (default: the app DB's helper; a no-op off Windows). */
  lock?: (file: string) => boolean
}): PromptQueueStore {
  const file = path.join(o.dir, PROMPT_QUEUE_FILE)
  const now = o.now ?? Date.now
  const newId = o.newId ?? randomUUID
  const lock = o.lock ?? lockToThisUser
  let cache: { sig: string; file: QueueFile } | null = null
  /** The signature of a file seen damaged: the same file is not parsed again and again. */
  let bad: string | null = null
  const iso = () => new Date(now()).toISOString()

  const sigOf = (): string | null => {
    try {
      const s = statSync(file)
      return `${s.mtimeMs}:${s.size}`
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : null
    }
  }

  function read(): QueueRead {
    try {
      if (o.readText) {
        const got = parseQueue(o.readText(file))
        if (!got.ok) o.log?.warn('prompt queue: the file could not be read; nothing is changed and nothing is written over it')
        return got
      }
      const sig = sigOf()
      if (sig === null) return { ok: false }
      if (cache && cache.sig === sig) return { ok: true, file: cache.file }
      if (bad === sig) return { ok: false }
      let got: QueueRead
      if (sig === 'none') got = parseQueue(null)
      else if (statSync(file).size > MAX_QUEUE_FILE_BYTES) got = { ok: false }
      else got = parseQueue(readFileSync(file, 'utf8'))
      if (got.ok) {
        cache = { sig, file: got.file }
        bad = null
      } else {
        bad = sig
        o.log?.warn('prompt queue: the file could not be read; nothing is changed and nothing is written over it')
      }
      return got
    } catch {
      // any other trouble reading a file that may be there: not "an empty queue", never a write over it
      return { ok: false }
    }
  }
  const mustRead = (): QueueFile => {
    const got = read()
    if (!got.ok) throw new QueueError('unreadable')
    return got.file
  }
  /** The ONE place a change is written. A file over MAX_QUEUE_FILE_BYTES reads as damaged at the next start, so no writer may leave one: it is refused as "full" and the old file stays. */
  const save = (next: QueueFile, what: string) => {
    const text = serializeQueue(next)
    if (utf8Bytes(text) > MAX_QUEUE_FILE_BYTES) {
      o.log?.warn('prompt queue not saved (the file would pass its size limit)')
      throw new QueueError('full')
    }
    try {
      writeAtomic(file, text, 0o600)
      try {
        lock(file)
      } catch {
        // best effort: the state folder is this user's own
      }
    } catch {
      o.log?.warn('prompt queue not saved (write failed)')
      throw new QueueError('write-failed')
    }
    cache = o.readText ? null : { sig: sigOf() ?? 'none', file: next }
    bad = null
    o.log?.info(`prompt queue ${what}: ${Object.values(next.people).reduce((n, p) => n + p.items.length, 0)} rows`)
  }

  return {
    list: personId => queueForWire(mustRead(), personId),
    get: (personId, id) => findItem(mustRead(), personId, id),
    add(personId, texts) {
      const before = mustRead()
      const done = addItems(before, personId, texts, iso(), newId)
      if ('refused' in done) throw new QueueError(done.refused, done.index)
      save(done.file, `added ${done.added.length}`)
      return done.added
    },
    edit(personId, id, patch) {
      const before = mustRead()
      const done = editItem(before, personId, id, patch, iso())
      if ('refused' in done) throw new QueueError(done.refused)
      if (done.file !== before) save(done.file, 'edited')
      return done.item
    },
    remove(personId, id) {
      const before = mustRead()
      const done = removeItem(before, personId, id)
      if ('refused' in done) throw new QueueError('none')
      save(done.file, 'removed')
    },
    order(personId, ids) {
      const before = mustRead()
      const next = reorder(before, personId, ids)
      if (next !== before) save(next, 'reordered')
    },
    fail(personId, id, failure) {
      try {
        const before = mustRead()
        const next = setFailure(before, personId, id, failure, iso())
        if (next !== before) save(next, failure ? 'send failed' : 'failure cleared')
      } catch {
        o.log?.warn('prompt queue: a send failure was not recorded')
      }
    },
  }
}
