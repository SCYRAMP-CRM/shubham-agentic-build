import { LINK_ID_RE } from './goal-floors.ts'
import { hideKeys, hideSecrets } from './hide-secrets.ts'

// F-447 (Shubham: "the notes in the chat windows alt+g is goals alt+m in the same goal a tab for notes only written by human for tracking each floor"): a floor's own NOTES, a second tab of the Alt+G curtain. A note is
// plain text a person typed for one floor. They are kept on the hub, in the app's own small file (floor-notes.json, next to goal-floors.json), ONE list per floor. A person's notes are written by ONE door only: the first owner's own page
// (agent/agentic/floor-notes.ts is the store, the four routes in agent/agentic/index.ts the door): no tool, no chat key, no machine key and no agent can edit, delete or read one.
// F-453 (Shubham, 7 Dec 2026: "the MCP should have the ability to put it in the notes"): his new words win over F-447's "no agent may add": ONE tool, floor_note_add, ADDS a note for the agent's own floor, append only, marked `by: 'agent'` with the agent's name
// (the page draws it differently, and says so). An agent's note is second-class: it has its own small caps and never counts against a person's room, it is evicted before a person's note is ever refused, an agent can neither edit nor delete one (he can delete
// any), and a person's edit of an agent's note is refused (it would pass his words off as the agent's). Not the AI notebook (agent/agentic/memory-notebook.ts, notebook_add), not the CRM's own notebook (the overlay's Notes tab, Alt+N): nothing here touches either. Pure, so a test pins every rule.

export const NOTES_VERSION = 1
/** The most characters (UTF-16 units, what a text field's maxLength counts) one note may hold. */
export const NOTE_MAX_CHARS = 2_000
/** At most this many notes are kept for one floor, and in all floors together. A floor that is full says so; nothing is dropped. */
export const MAX_NOTES_PER_FLOOR = 300
export const MAX_NOTES_TOTAL = 2_000
/** F-453: an agent's notes have their own caps (they never use up a person's room): per floor and in all floors together; past them the OLDEST agent note goes, never a person's. */
export const MAX_AGENT_NOTES_PER_FLOOR = 50
export const MAX_AGENT_NOTES_TOTAL = 300
/** An agent's note is shorter than a person's (characters). */
export const AGENT_NOTE_MAX_CHARS = 1_000
/** The author id of an agent's note starts with this, then the agent's id (cut to the 64 an author id may hold). */
export const AGENT_AUTHOR_PREFIX = 'agent:'
/** The file may not pass this size: a bigger one is not read (it is "damaged": nothing is written over it), and a save that would make one is refused as "full". */
export const MAX_NOTES_FILE_BYTES = 2_000_000
/** The words of the search box (the same cap as the goals' own search). */
export const NOTE_SEARCH_MAX = 80
/** A request id (one press of Add, kept 10 minutes by the route so a double tap is ONE note). */
export const NOTE_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
export const NOTE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface FloorNote {
  id: string
  /** Plain text only (see normalizeNoteText). */
  text: string
  /** ISO time it was made. */
  created: string
  /** ISO time of the last change (the same as `created` until it is edited). */
  edited: string
  /** The person who wrote it: a person who signed in on the page (the first owner); for an agent's note (`by: 'agent'`) the agent: id `agent:<agent id>`, name the agent's name. */
  author: { id: string; name: string }
  /** F-453: present ONLY on a note an agent added (floor_note_add). Absent on every note a person wrote (and on every note made before F-453: those rows read as they always did). */
  by?: 'agent'
}

export interface FloorNotesFile {
  version: typeof NOTES_VERSION
  /** floor id -> its notes, OLDEST first (as they were made); the page is sent them newest first. */
  floors: Record<string, FloorNote[]>
}

export const emptyFloorNotes = (): FloorNotesFile => ({ version: NOTES_VERSION, floors: {} })

/** The fixed words of every refusal (a route's `error`): never a word of a note or an id. */
export const NOTES_WORDS = {
  agentNote: "That note was written by an agent: you can delete it, but not edit it.",
  bad: 'A note is one to 2000 characters of plain text.',
  full: 'This floor has as many notes as it can keep. Delete one to add another.',
  fullAll: 'The floors together have as many notes as can be kept. Delete one to add another.',
  big: 'The notes file is full. Delete a note to make room.',
  unreadable: 'The floor notes could not be read, so nothing was changed. They are still in their file.',
  write: 'The note could not be saved.',
  missing: 'That note is not there any more.',
  request: 'Those notes cannot be read.',
} as const

/** The fixed sentences an agent is told by floor_note_add: never a word of a note. */
export const AGENT_NOTE_WORDS = {
  bad: `A note is plain text, 1 to ${AGENT_NOTE_MAX_CHARS} characters.`,
  tooSoon: 'You added a note a moment ago. Add the next one when there is something worth keeping.',
  hourly: 'Too many notes this hour. Add only what is worth keeping.',
  unreadable: 'The floor notes could not be read, so nothing was written.',
  write: 'The note could not be saved.',
  ok: "Added to this floor's notes, marked as written by you. You cannot edit or delete it; Shubham can.",
} as const

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const isoOk = (v: unknown): v is string => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v))

/** Control characters out (C0 but the newline and the tab, DEL, C1) and the two Unicode line separators (by code, so no odd character sits in this source). */
function dropControls(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    const keep = c === 0x0a || c === 0x09 || (c >= 0x20 && c < 0x7f) || (c > 0x9f && c !== 0x2028 && c !== 0x2029)
    if (keep) out += s[i]
  }
  return out
}

/**
 * What a typed note becomes: a string only; CRLF and a lone CR are one newline; control characters other than the newline and the tab are dropped (a note is text, never a terminal command), a tab stays;
 * three or more newlines in a row are two (one blank line); the ends are trimmed. Returns null for anything that is not a string, or is empty after that, or is longer than NOTE_MAX_CHARS. The rule is the page's too:
 * a note the page shows as saved is what the route kept, character for character.
 */
export function normalizeNoteText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  // a hostile string can be huge: do not run a pass over it before the length is known
  if (raw.length > NOTE_MAX_CHARS * 4) return null
  const text = dropControls(raw.replace(/\r\n?/g, '\n')).replace(/\n{3,}/g, '\n\n').trim()
  if (text.length === 0 || text.length > NOTE_MAX_CHARS) return null
  return text
}

/** True when a floor id may be a floor id at all (the same shape every goal route checks). */
export const floorIdOk = (id: unknown): id is string => typeof id === 'string' && LINK_ID_RE.test(id)

export type NotesRead = { ok: true; file: FloorNotesFile } | { ok: false }

function noteOf(v: unknown): FloorNote | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const n = v as Record<string, unknown>
  if (typeof n.id !== 'string' || !NOTE_ID_RE.test(n.id)) return null
  const text = normalizeNoteText(n.text)
  if (text === null || text !== n.text) return null
  if (!isoOk(n.created) || !isoOk(n.edited)) return null
  const a = n.author
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return null
  const by = a as Record<string, unknown>
  if (typeof by.id !== 'string' || by.id.length === 0 || by.id.length > 64 || typeof by.name !== 'string' || by.name.length > 120) return null
  // F-453: a note has `by` 'agent' with an agent author, or no `by` with a person author: never the one wearing the other's id
  if (n.by !== undefined && n.by !== 'agent') return null
  const agentId = by.id.startsWith(AGENT_AUTHOR_PREFIX)
  if ((n.by === 'agent') !== agentId) return null
  if (n.by === 'agent' && text.length > AGENT_NOTE_MAX_CHARS) return null
  return { id: n.id, text, created: n.created, edited: n.edited, author: { id: by.id, name: by.name }, ...(n.by === 'agent' ? { by: 'agent' as const } : {}) }
}

/**
 * What a file says. A FILE THAT IS NOT THERE is "no notes" (`text` null). A file that is there but is not exactly what this app writes (it does not parse, the wrong version, an odd shape, a note that is not a note, a
 * repeated id, a cap passed, bigger than MAX_NOTES_FILE_BYTES) is NOT read at all: `{ ok: false }`, and the store then refuses every write, so a torn or hand-edited file is never written over and the notes in it are never lost.
 * (The goal order's rule, "odd means empty", is right for a list of ids that can be rebuilt; it is wrong for words a person typed.)
 */
export function parseFloorNotes(text: string | null): NotesRead {
  if (text === null) return { ok: true, file: emptyFloorNotes() }
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_NOTES_FILE_BYTES) return { ok: false }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false }
  const file = raw as { version?: unknown; floors?: unknown }
  if (file.version !== NOTES_VERSION || typeof file.floors !== 'object' || file.floors === null || Array.isArray(file.floors)) return { ok: false }
  const out = emptyFloorNotes()
  const seen = new Set<string>()
  let total = 0
  let agentTotal = 0
  for (const [floorId, list] of Object.entries(file.floors as Record<string, unknown>)) {
    if (!floorIdOk(floorId) || !Array.isArray(list)) return { ok: false }
    if (list.length > MAX_NOTES_PER_FLOOR + MAX_AGENT_NOTES_PER_FLOOR) return { ok: false }
    const notes: FloorNote[] = []
    let agents = 0
    for (const item of list) {
      const note = noteOf(item)
      if (note === null || seen.has(note.id)) return { ok: false }
      seen.add(note.id)
      notes.push(note)
      if (note.by === 'agent') agents++
      else total++
    }
    agentTotal += agents
    if (agents > MAX_AGENT_NOTES_PER_FLOOR || notes.length - agents > MAX_NOTES_PER_FLOOR) return { ok: false }
    if (total > MAX_NOTES_TOTAL || agentTotal > MAX_AGENT_NOTES_TOTAL) return { ok: false }
    if (notes.length) out.floors[floorId] = notes
  }
  return { ok: true, file: out }
}

export const serializeFloorNotes = (file: FloorNotesFile): string => `${JSON.stringify({ version: NOTES_VERSION, floors: file.floors })}\n`

/** What one floor's page is sent: its notes, NEWEST first. (A copy: the file is never handed out.) */
export const notesForWire = (file: FloorNotesFile, floorId: string): FloorNote[] => [...(file.floors[floorId] ?? [])].reverse()

export type NoteChange = { file: FloorNotesFile; note: FloorNote } | { refused: 'bad' | 'full' | 'full-all' | 'big' | 'missing' | 'agent-note' }

/** A person's notes only: an agent's notes have their own caps. */
const countAll = (file: FloorNotesFile) => Object.values(file.floors).reduce((n, l) => n + l.filter(x => x.by !== 'agent').length, 0)
const humans = (list: readonly FloorNote[]) => list.filter(n => n.by !== 'agent').length
const agentsOf = (list: readonly FloorNote[]) => list.length - humans(list)
const withFloor = (file: FloorNotesFile, floorId: string, list: FloorNote[]): FloorNotesFile => {
  const floors = { ...file.floors }
  if (list.length) floors[floorId] = list
  else delete floors[floorId]
  return { version: NOTES_VERSION, floors }
}
/** 'big' when the saved text would be over the file cap. */
const fits = (file: FloorNotesFile) => serializeFloorNotes(file).length <= MAX_NOTES_FILE_BYTES

/** A new note at the end of this floor's list (the page shows it first). `id` and `now` are the caller's, so a test can fix them. */
export function addNote(file: FloorNotesFile, floorId: string, raw: unknown, author: { id: string; name: string }, now: string, id: string): NoteChange {
  const text = normalizeNoteText(raw)
  if (text === null || !floorIdOk(floorId) || !NOTE_ID_RE.test(id) || !isoOk(now)) return { refused: 'bad' }
  const list = file.floors[floorId] ?? []
  if (humans(list) >= MAX_NOTES_PER_FLOOR) return { refused: 'full' }
  if (countAll(file) >= MAX_NOTES_TOTAL) return { refused: 'full-all' }
  // F-453: a person's id can never be an agent's (the page's "written by an agent" mark is the author's id)
  if (author.id.startsWith(AGENT_AUTHOR_PREFIX)) return { refused: 'bad' }
  const note: FloorNote = { id, text, created: now, edited: now, author: { id: author.id.slice(0, 64), name: author.name.slice(0, 120) } }
  // an agent's notes are second-class: they go (oldest first) before a person's note is ever refused for room
  const next = makeRoom(withFloor(file, floorId, [...list, note]), note.id)
  return next !== null ? { file: next, note } : { refused: 'big' }
}

/** The oldest agent note of all floors that is not `keep`, taken out; null when there is none. */
function dropOldestAgent(file: FloorNotesFile, keep: string): FloorNotesFile | null {
  let pick: { floorId: string; id: string; time: number } | null = null
  for (const [floorId, list] of Object.entries(file.floors)) {
    for (const n of list) {
      if (n.by !== 'agent' || n.id === keep) continue
      const t = Date.parse(n.created)
      if (!pick || t < pick.time) pick = { floorId, id: n.id, time: t }
    }
  }
  if (!pick) return null
  return withFloor(file, pick.floorId, file.floors[pick.floorId]!.filter(n => n.id !== pick!.id))
}
/** The file as it is, or with the oldest agent notes taken out until it fits the byte cap (never the note `keep`, never a person's). Null when it cannot fit. */
function makeRoom(file: FloorNotesFile, keep: string): FloorNotesFile | null {
  let next: FloorNotesFile | null = file
  while (next !== null && !fits(next)) next = dropOldestAgent(next, keep)
  return next
}

/**
 * F-453: a note an AGENT adds to its OWN floor (the floor is the calling chat's, never an argument), append only. The text is plain (the same rules as a person's note, secret-shaped tokens hidden first, at most AGENT_NOTE_MAX_CHARS); the note
 * is marked `by: 'agent'` with author `agent:<id>` and the agent's name. Past MAX_AGENT_NOTES_PER_FLOOR on the floor or MAX_AGENT_NOTES_TOTAL in all, and past the byte cap, the OLDEST agent notes go: it is never refused for room (it is a
 * second-class note), and a person's note is never touched.
 */
export function addAgentNote(file: FloorNotesFile, floorId: string, raw: unknown, agent: { id: string; name: string }, now: string, id: string): NoteChange {
  if (typeof raw !== 'string' || raw.length > NOTE_MAX_CHARS * 4) return { refused: 'bad' }
  const text = normalizeNoteText(hideKeys(hideSecrets(raw)))
  if (text === null || text.length > AGENT_NOTE_MAX_CHARS || !floorIdOk(floorId) || !NOTE_ID_RE.test(id) || !isoOk(now) || typeof agent.id !== 'string' || agent.id.length === 0) return { refused: 'bad' }
  const note: FloorNote = { id, text, created: now, edited: now, author: { id: `${AGENT_AUTHOR_PREFIX}${agent.id}`.slice(0, 64), name: String(agent.name ?? '').slice(0, 120) }, by: 'agent' }
  let next = withFloor(file, floorId, [...(file.floors[floorId] ?? []), note])
  while (agentsOf(next.floors[floorId] ?? []) > MAX_AGENT_NOTES_PER_FLOOR) {
    const own = next.floors[floorId]!.find(n => n.by === 'agent' && n.id !== id)!
    next = withFloor(next, floorId, next.floors[floorId]!.filter(n => n.id !== own.id))
  }
  while (Object.values(next.floors).reduce((n, l) => n + agentsOf(l), 0) > MAX_AGENT_NOTES_TOTAL) {
    const dropped = dropOldestAgent(next, id)
    if (dropped === null) break
    next = dropped
  }
  const fitted = makeRoom(next, id)
  return fitted !== null ? { file: fitted, note } : { refused: 'big' }
}

/** A note's text changed. The same text is no change (`edited` stays); the author stays. Only a note of THIS floor can be changed. */
export function editNote(file: FloorNotesFile, floorId: string, noteId: string, raw: unknown, now: string): NoteChange {
  const text = normalizeNoteText(raw)
  if (text === null || !floorIdOk(floorId) || !isoOk(now)) return { refused: 'bad' }
  const list = file.floors[floorId] ?? []
  const at = list.findIndex(n => n.id === noteId)
  if (at < 0) return { refused: 'missing' }
  const was = list[at]!
  // F-453: a person's edit would pass his words off as the agent's
  if (was.by === 'agent') return { refused: 'agent-note' }
  if (was.text === text) return { file, note: was }
  const note: FloorNote = { ...was, text, edited: now }
  const next = withFloor(file, floorId, list.map((n, i) => (i === at ? note : n)))
  return fits(next) ? { file: next, note } : { refused: 'big' }
}

/** A note taken out of THIS floor's list. */
export function deleteNote(file: FloorNotesFile, floorId: string, noteId: string): NoteChange {
  const list = file.floors[floorId] ?? []
  const at = list.findIndex(n => n.id === noteId)
  if (at < 0) return { refused: 'missing' }
  return { file: withFloor(file, floorId, list.filter((_, i) => i !== at)), note: list[at]! }
}

/** What the page believes about an answer it was sent: each note re-checked (a line that came over a wire is never trusted); anything odd is dropped, never drawn. */
export function cleanNotes(raw: unknown): FloorNote[] | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !Array.isArray((raw as { notes?: unknown }).notes)) return null
  const out: FloorNote[] = []
  const seen = new Set<string>()
  for (const item of (raw as { notes: unknown[] }).notes.slice(0, MAX_NOTES_PER_FLOOR)) {
    const note = noteOf(item)
    if (note === null || seen.has(note.id)) continue
    seen.add(note.id)
    out.push(note)
  }
  return out
}

// ---- the search box and the lines of the page (kept here so a test can pin them without a browser) ----

/** What is typed in the search box, made ready: trimmed, lower case, at most NOTE_SEARCH_MAX characters. */
export const noteQueryOf = (typed: string): string => typed.slice(0, NOTE_SEARCH_MAX).trim().toLowerCase()

/** The notes whose text holds every word of the query (any case). An empty query shows them all. */
export function searchNotes(notes: readonly FloorNote[], typed: string): FloorNote[] {
  const q = noteQueryOf(typed)
  if (q === '') return [...notes]
  const words = q.split(/\s+/)
  return notes.filter(n => {
    const hay = n.text.toLowerCase()
    return words.every(w => hay.includes(w))
  })
}

export const NOTES_EMPTY = 'No notes for this floor yet.'
export const NOTES_NO_MATCH = 'No note matches.'
export const NOTES_ONLY_YOU = 'You write these notes. An agent can add a note, marked with its name; no agent can read, edit or delete any note.'
export const noteCount = (shown: number, all: number): string => (shown === all ? `${all} ${all === 1 ? 'note' : 'notes'}` : `${shown} of ${all}`)
export const noteStamp = (note: Pick<FloorNote, 'created' | 'edited'>, when: (iso: string) => string): string =>
  note.edited === note.created ? when(note.created) : `${when(note.created)} · edited ${when(note.edited)}`

/** The fixed sentence the page shows for a failure, by the route's `code` (never the server's own words, an address or a note). */
export function notesErrorWords(code: unknown, action: 'read' | 'write'): string {
  switch (code) {
    case 'floor-notes-read': return NOTES_WORDS.unreadable
    case 'floor-notes-full': return 'No more notes can be kept here. Delete one to add another.'
    case 'floor-note-text': return NOTES_WORDS.bad
    case 'floor-note-missing': return NOTES_WORDS.missing
    case 'floor-note-agent': return NOTES_WORDS.agentNote
    case 'sign-in': return 'Sign in again to use floor notes.'
    case 'not-yours':
    case 'admin-only': return 'Floor notes are for the first owner only.'
    default: return action === 'read' ? 'The floor notes could not be read.' : NOTES_WORDS.write
  }
}
