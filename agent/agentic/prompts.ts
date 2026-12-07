import { readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  MAX_PROMPTS_FILE_BYTES,
  agentStatus,
  statusTarget,
  capture,
  chatMoved,
  humanDone,
  humanReopen,
  importPrompts,
  parsePrompts,
  planImport,
  promptsForWire,
  removePrompt,
  serializePrompts,
  setDelivery,
  shrinkToCap,
  utf8Bytes,
  type CaptureInput,
  type ChatEvent,
  type ImportRow,
  type Prompt,
  type PromptsFile,
  type PromptsRead,
  type PromptsWire,
  type StatusRefusal,
} from '../../shared/prompts.ts'
import { writeAtomic } from '../config.ts'
import { lockToThisUser } from '../appdb/connection.ts'
import type { Logger } from '../log.ts'

// F-453 (Shubham: "prompts ... tracks each prompt that is given by the user to any agent or any chat on the floor ... a status written by agents ... cyclical"): the store of a floor's prompts, in the app's own small file next to the notes file, on the
// hub (a member PC keeps its own for the floors made on it). ONE module names the file (floor-prompts.json); the capture at the human send routes, the chat-state hook, the agent's status tool and the human-only routes of agent/agentic/index.ts are its ONLY
// callers (a test pins that: no other module opens it). The rules are shared/prompts.ts. The file is the app's own: mode 0600 and, on Windows, locked to this user (the same helper the app DB password file uses); it is read only through the human-only
// door, never sent to a chat, never logged (a log line is a floor id and a count). A DAMAGED file (it is there but is not what this module writes) is never read and never written over: every call says "unreadable" and the file stays as it is.
// A missing file is "no prompts". Written whole to a temp name and renamed. Everything here is synchronous and single-threaded, so one call never sees half of another.

export const PROMPTS_FILE = 'floor-prompts.json'

export class PromptsError extends Error {
  readonly kind: 'unreadable' | 'bad' | 'missing' | 'write-failed' | StatusRefusal
  constructor(kind: PromptsError['kind']) {
    super(kind)
    this.kind = kind
  }
}

export interface ImportPreview {
  /** Prompts an import would add. */
  fresh: number
  /** Prompts already in the list (imported before, or captured live). */
  already: number
  oldest: string | null
  newest: string | null
  /** Per chat of this floor: how many. Names and counts only, never a word of a prompt. */
  chats: { agentId: string; agentName: string; count: number }[]
  /** New prompts that were found but do not fit (this floor's 500, the file's 2,000 and 8 MB): the route puts this in notRead. */
  noRoom: number
}

export interface PromptsStore {
  /** This floor's prompts, newest first. Throws PromptsError('unreadable') for a damaged file. */
  list(floorId: string): PromptsWire
  /** A person's send recorded as a new row in To execute. The same messageId seen again is the row it made. Throws PromptsError. */
  capture(input: CaptureInput): { prompt: Prompt; existed: boolean }
  /** What the send came to. Never throws (a log line at most). `chatNow`: what the chat is seen doing at this moment, so a turn that began before the receipt came is not lost. */
  delivery(floorId: string, promptId: string, outcome: 'sent' | 'not-delivered' | 'not-confirmed', chatNow?: 'running' | 'question'): void
  /** What the chat of an agent is seen doing. Never throws, writes only when a chip changes. */
  chatEvent(floorId: string, agentId: string, event: ChatEvent): void
  /** True when this agent has a prompt the chat's state may still move (so a caller can skip the rest). */
  watching(agentId: string): boolean
  /** True when any chat has a prompt to move, or nothing was read yet: a caller that has nothing to tell skips its lookups. */
  anyWatching(): boolean
  /** An agent's status line on a prompt of its own chat. Throws PromptsError('bad-state' | 'bad-line' | 'none' | 'not-yours' | ...). */
  agentStatus(floorId: string, agentId: string, state: unknown, line: unknown, n?: unknown): { prompt: Prompt; kind: 'set' | 'line-only' }
  /** The number a status line without a number would land on for this chat (read only: the tool's rate gate keys on it), or null. */
  statusTarget(floorId: string, agentId: string): number | null
  /** A person marks a prompt done / reopens it / deletes it (the human-only door of the routes). */
  done(floorId: string, promptId: string): Prompt
  reopen(floorId: string, promptId: string): Prompt
  remove(floorId: string, promptId: string): void
  /** The human-only import: what it would add (nothing is written), then the same rows added. */
  importPreview(floorId: string, rows: readonly ImportRow[]): ImportPreview
  importRun(floorId: string, rows: readonly ImportRow[]): { added: number; already: number }
}

export function createPrompts(o: {
  dir: string
  log?: Pick<Logger, 'info' | 'warn'>
  /** A test's own reader/writer: the text of the file, or null when there is none. */
  readText?: (file: string) => string | null
  now?: () => number
  newId?: () => string
  /** Locks the file to this user (default: the app DB's helper; a no-op off Windows). */
  lock?: (file: string) => boolean
}): PromptsStore {
  const file = path.join(o.dir, PROMPTS_FILE)
  const now = o.now ?? Date.now
  const newId = o.newId ?? randomUUID
  const lock = o.lock ?? lockToThisUser
  let cache: { sig: string; file: PromptsFile } | null = null
  /** The signature of a file seen damaged: the same file is not parsed again and again (a chat's state changes often). */
  let bad: string | null = null
  let warm = false
  let movable = new Set<string>()
  const iso = () => new Date(now()).toISOString()

  const sigOf = (): string | null => {
    try {
      const s = statSync(file)
      return `${s.mtimeMs}:${s.size}`
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : null
    }
  }
  const remember = (f: PromptsFile, sig: string | null) => {
    cache = sig === null || o.readText ? null : { sig, file: f }
    bad = null
    warm = true
    const next = new Set<string>()
    for (const fl of Object.values(f.floors)) for (const p of fl.items) if (p.list === 'todo' && (p.state === 'sending' || p.state === 'sent' || p.state === 'chat-working' || p.state === 'at-question' || p.state === 'stopped')) next.add(p.chat.agentId)
    movable = next
  }

  function read(): PromptsRead {
    try {
      if (o.readText) {
        const got = parsePrompts(o.readText(file))
        if (got.ok) remember(got.file, null)
        else o.log?.warn('prompts: the file could not be read; nothing is changed and nothing is written over it')
        return got
      }
      const sig = sigOf()
      if (sig === null) return { ok: false }
      if (cache && cache.sig === sig) return { ok: true, file: cache.file }
      if (bad === sig) return { ok: false }
      let got: PromptsRead
      if (sig === 'none') got = parsePrompts(null)
      else {
        if (statSync(file).size > MAX_PROMPTS_FILE_BYTES) got = { ok: false }
        else got = parsePrompts(readFileSync(file, 'utf8'))
      }
      if (got.ok) remember(got.file, sig)
      else {
        bad = sig
        o.log?.warn('prompts: the file could not be read; nothing is changed and nothing is written over it')
      }
      return got
    } catch {
      // any other trouble reading a file that may be there: not "no prompts", never a write over it
      return { ok: false }
    }
  }
  const mustRead = (): PromptsFile => {
    const got = read()
    if (!got.ok) throw new PromptsError('unreadable')
    return got.file
  }
  /**
   * The ONE place a change is written. A file over MAX_PROMPTS_FILE_BYTES reads as damaged at the next start (and every call then answers unreadable), so no writer may leave one: capture and the import keep it under the cap themselves, the other
   * writers (a delivery receipt, a chip, a status line, a mark) only change a row and can push it over by a few bytes. Over the cap, the OLDEST finished rows (Executed) go, just enough (never a row in To execute, never `keep`, the row that was
   * touched); still over, the write is REFUSED (nothing is written, the old file stays, the caller sees a failed write) and a log line says the floor and a count. What is remembered is what was really written.
   */
  const save = (next: PromptsFile, floorId: string, what: string, keep?: string) => {
    let out = next
    let text = serializePrompts(next)
    if (utf8Bytes(text) > MAX_PROMPTS_FILE_BYTES) {
      const fitted = shrinkToCap(next, keep === undefined ? undefined : new Set([keep]))
      if (fitted === null) {
        o.log?.warn(`prompts not saved (the file would pass its size limit and only prompts to execute are left to drop): floor ${floorId.slice(0, 64)}, ${next.floors[floorId]?.items.length ?? 0} prompts`)
        throw new PromptsError('write-failed')
      }
      out = fitted.file
      text = serializePrompts(out)
      o.log?.info(`prompts: the file was at its size limit, ${fitted.dropped} finished prompts were dropped (the oldest first): floor ${floorId.slice(0, 64)}`)
    }
    try {
      writeAtomic(file, text, 0o600)
      try {
        lock(file)
      } catch {
        // best effort: the state folder is this user's own
      }
    } catch {
      o.log?.warn(`prompts not saved (write failed): floor ${floorId.slice(0, 64)}`)
      throw new PromptsError('write-failed')
    }
    remember(out, o.readText ? null : sigOf())
    o.log?.info(`prompt ${what}: floor ${floorId.slice(0, 64)}, ${(out.floors[floorId]?.items ?? []).length} prompts`)
  }
  const soft = (what: string, work: () => void) => {
    try {
      work()
    } catch {
      o.log?.warn(`prompts: ${what} was not recorded`)
    }
  }

  return {
    list: floorId => promptsForWire(mustRead(), floorId),
    capture(input) {
      const before = mustRead()
      const done = capture(before, input, iso(), newId())
      if ('refused' in done) throw new PromptsError('bad')
      if (!done.existed) save(done.file, input.floorId, 'captured', done.prompt.id)
      return { prompt: done.prompt, existed: done.existed }
    },
    delivery(floorId, promptId, outcome, chatNow) {
      soft('a delivery state', () => {
        const before = mustRead()
        let next = setDelivery(before, floorId, promptId, outcome, iso())
        const agentId = next.floors[floorId]?.items.find(p => p.id === promptId)?.chat.agentId
        if (outcome === 'sent' && chatNow && agentId) next = chatMoved(next, floorId, agentId, chatNow, iso())
        if (next !== before) save(next, floorId, `delivery ${outcome}`, promptId)
      })
    },
    watching: agentId => movable.has(agentId),
    anyWatching: () => !warm || movable.size > 0,
    chatEvent(floorId, agentId, event) {
      // the first call of a run looks at the file once; after that a chat that has nothing to move costs a set lookup
      if (!warm && !read().ok) return
      if (!movable.has(agentId)) return
      soft('a chat state', () => {
        const before = mustRead()
        const next = chatMoved(before, floorId, agentId, event, iso())
        if (next !== before) save(next, floorId, `chat ${event}`)
      })
    },
    agentStatus(floorId, agentId, state, line, n) {
      const before = mustRead()
      const done = agentStatus(before, floorId, agentId, state, line, n, iso())
      if ('refused' in done) throw new PromptsError(done.refused)
      save(done.file, floorId, `status ${done.prompt.state}`, done.prompt.id)
      return { prompt: done.prompt, kind: done.kind }
    },
    statusTarget(floorId, agentId) {
      return statusTarget(mustRead(), floorId, agentId)
    },
    done(floorId, promptId) {
      const before = mustRead()
      const done = humanDone(before, floorId, promptId, iso())
      if ('refused' in done) throw new PromptsError('missing')
      if (!done.same) save(done.file, floorId, 'marked done', promptId)
      return done.prompt
    },
    reopen(floorId, promptId) {
      const before = mustRead()
      const done = humanReopen(before, floorId, promptId, iso())
      if ('refused' in done) throw new PromptsError('missing')
      if (!done.same) save(done.file, floorId, 'reopened', promptId)
      return done.prompt
    },
    remove(floorId, promptId) {
      const before = mustRead()
      const done = removePrompt(before, floorId, promptId)
      if ('refused' in done) throw new PromptsError('missing')
      save(done.file, floorId, 'deleted')
    },
    importPreview(floorId, rows) {
      const plan = planImport(mustRead(), floorId, rows)
      const times = plan.fresh.map(r => Date.parse(r.at)).sort((a, b) => a - b)
      const per = new Map<string, { agentName: string; count: number }>()
      for (const r of plan.fresh) per.set(r.agentId, { agentName: r.agentName, count: (per.get(r.agentId)?.count ?? 0) + 1 })
      return {
        fresh: plan.fresh.length,
        already: plan.already,
        noRoom: plan.noRoom,
        oldest: times.length ? new Date(times[0]!).toISOString() : null,
        newest: times.length ? new Date(times[times.length - 1]!).toISOString() : null,
        chats: [...per].map(([agentId, v]) => ({ agentId, agentName: v.agentName, count: v.count })).sort((a, b) => b.count - a.count || a.agentName.localeCompare(b.agentName)),
      }
    },
    importRun(floorId, rows) {
      const before = mustRead()
      const done = importPrompts(before, floorId, rows, newId)
      if (done.file !== before) save(done.file, floorId, `imported ${done.added}`)
      return { added: done.added, already: done.already }
    },
  }
}
