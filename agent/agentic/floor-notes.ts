import { readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { MAX_NOTES_FILE_BYTES, addAgentNote, addNote, deleteNote, editNote, notesForWire, parseFloorNotes, serializeFloorNotes, type FloorNote, type FloorNotesFile, type NotesRead } from '../../shared/floor-notes.ts'
import { writeAtomic } from '../config.ts'
import type { Logger } from '../log.ts'

// F-447 (Shubham: "the notes in the chat windows alt+g is goals alt+m in the same goal a tab for notes only written by human for tracking each floor"): the store of a floor's notes, in the app's own small file next to the goal
// link file, on the hub. ONE module names the file (floor-notes.json); the four routes of agent/agentic/index.ts are its ONLY callers (a test pins that: no tool, no chat, no other module opens it). The rules (what a note is, the caps,
// plain text) are shared/floor-notes.ts. A DAMAGED file (it is there but is not what this module writes) is never read and never written over: every call says "unreadable", and the file is left exactly as it is, so a torn or hand-edited
// file never costs a person his words. A missing file is "no notes". Written whole to a temp name and renamed. The log lines are a floor id and a count: never a word of a note.

export const FLOOR_NOTES_FILE = 'floor-notes.json'
/** A press of Add is remembered this long by its request id: a double tap or a retry is ONE note. */
export const NOTE_REQUEST_KEEP_MS = 600_000
const NOTE_REQUESTS_MAX = 500

export class FloorNotesError extends Error {
  readonly kind: 'unreadable' | 'bad' | 'full' | 'full-all' | 'big' | 'missing' | 'write-failed' | 'agent-note'
  constructor(kind: FloorNotesError['kind']) {
    super(kind)
    this.kind = kind
  }
}

export interface FloorNotes {
  /** This floor's notes, newest first. Throws FloorNotesError('unreadable') for a damaged file. */
  list(floorId: string): FloorNote[]
  /** A new note. With a `requestId` seen in the last 10 minutes for this floor, the note that press made is returned and nothing new is written. */
  add(floorId: string, text: unknown, author: { id: string; name: string }, requestId?: string): FloorNote
  /** F-453: an agent's own note for its own floor (floor_note_add): append only, marked as the agent's; the oldest agent notes make room, a person's are never touched. */
  addAgent(floorId: string, text: unknown, agent: { id: string; name: string }): FloorNote
  edit(floorId: string, noteId: string, text: unknown): FloorNote
  remove(floorId: string, noteId: string): void
}

export function createFloorNotes(o: {
  dir: string
  log?: Pick<Logger, 'info' | 'warn'>
  /** A test's own reader: the text of the file, or null when there is none. */
  readText?: (file: string) => string | null
  now?: () => number
  newId?: () => string
}): FloorNotes {
  const file = path.join(o.dir, FLOOR_NOTES_FILE)
  const now = o.now ?? Date.now
  const newId = o.newId ?? randomUUID
  const presses = new Map<string, { at: number; note: FloorNote }>()

  function read(): NotesRead {
    try {
      if (o.readText) return parseFloorNotes(o.readText(file))
      try {
        if (statSync(file).size > MAX_NOTES_FILE_BYTES) return { ok: false }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return parseFloorNotes(null)
        return { ok: false }
      }
      return parseFloorNotes(readFileSync(file, 'utf8'))
    } catch {
      // any other trouble reading a file that may be there: not "no notes", never a write over it
      return { ok: false }
    }
  }
  const mustRead = (): FloorNotesFile => {
    const got = read()
    if (!got.ok) {
      o.log?.warn('floor notes: the file could not be read; nothing was changed')
      throw new FloorNotesError('unreadable')
    }
    return got.file
  }
  const save = (next: FloorNotesFile, floorId: string, what: string) => {
    try {
      writeAtomic(file, serializeFloorNotes(next))
    } catch {
      o.log?.warn(`floor notes not saved (write failed): floor ${floorId.slice(0, 64)}`)
      throw new FloorNotesError('write-failed')
    }
    o.log?.info(`floor note ${what}: floor ${floorId.slice(0, 64)}, ${(next.floors[floorId] ?? []).length} notes`)
  }
  const iso = () => new Date(now()).toISOString()

  return {
    list: floorId => notesForWire(mustRead(), floorId),
    add(floorId, text, author, requestId) {
      const t = now()
      for (const [k, v] of presses) if (t - v.at > NOTE_REQUEST_KEEP_MS) presses.delete(k)
      const key = requestId === undefined ? null : `${floorId}|${requestId}`
      const kept = key === null ? undefined : presses.get(key)
      if (kept) return kept.note
      const before = mustRead()
      const done = addNote(before, floorId, text, author, iso(), newId())
      if ('refused' in done) throw new FloorNotesError(done.refused)
      save(done.file, floorId, 'added')
      if (key !== null) {
        if (presses.size >= NOTE_REQUESTS_MAX) presses.delete(presses.keys().next().value as string)
        presses.set(key, { at: t, note: done.note })
      }
      return done.note
    },
    addAgent(floorId, text, agent) {
      const before = mustRead()
      const done = addAgentNote(before, floorId, text, agent, iso(), newId())
      if ('refused' in done) throw new FloorNotesError(done.refused)
      save(done.file, floorId, 'added by an agent')
      return done.note
    },
    edit(floorId, noteId, text) {
      const before = mustRead()
      const done = editNote(before, floorId, noteId, text, iso())
      if ('refused' in done) throw new FloorNotesError(done.refused)
      if (done.file !== before) save(done.file, floorId, 'edited')
      return done.note
    },
    remove(floorId, noteId) {
      const before = mustRead()
      const done = deleteNote(before, floorId, noteId)
      if ('refused' in done) throw new FloorNotesError(done.refused)
      save(done.file, floorId, 'deleted')
    },
  }
}
