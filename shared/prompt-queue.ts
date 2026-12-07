import { LINK_ID_RE } from './goal-floors.ts'
import { MESSAGE_ID_RE, PROMPT_TEXT_MAX, isoOk, normalizePromptText, utf8Bytes } from './prompts.ts'

// F-457 slice 2 (Shubham: "'To be executed' is something which I add one after the other. Let's say if I want to add 10 prompts, I will add 10 prompts together and that will show one by one in 'to be executed.' Then I will select which floor,
// which chat of this floor, I want to add it on." and "Put a plus button over there so I can line up prompts over there and I can drag and reorder them."): HIS OWN QUEUE of prompts to run later. ONE list per person (the first owner), the same
// from any floor's curtain, NOT a floor's list: the app never puts anything here by itself, only he does (the plus, the paste-many box, "Queue again" on an Executed row). A row is text, the place it is meant for (a floor, then a chat of that
// floor: both chosen AFTER adding, empty at first) and, when its last send failed, the plain reason. Sending a row is a normal typed send to that chat (the hub does it: shared with the chat box's own route); the prompt lands in EXECUTED on that
// floor with its thread, and the row leaves the queue only when the send worked. Pure rules, so a test pins every one and a mutant can break each one.
//
// WHERE IT LIVES: its own file (floor-prompt-queue.json), NEVER a field of floor-prompts.json: an older build rebuilds that file from the floors it knows and would drop an unknown top-level field at its next write (a queue lost on a rollback);
// a sibling file is simply not opened by it. The file is the app's own and holds what he typed: mode 0600, never logged, never sent to a chat or an agent.

export const QUEUE_VERSION = 1
/** The most rows one person queues. */
export const MAX_QUEUE_ITEMS = 200
/** The most characters of one queued prompt: a longer one is REFUSED (never cut: a cut prompt sent to a chat is a different prompt). */
export const MAX_QUEUE_TEXT = PROMPT_TEXT_MAX
/** The most rows one call adds (paste many). */
export const MAX_QUEUE_ADD = MAX_QUEUE_ITEMS
/** The most people with a queue in the file (only the first owner has one; the cap keeps a hand-edited file bounded). */
export const MAX_QUEUE_PEOPLE = 50
/** The file's size: a bigger one reads as damaged, and no writer may leave one. */
export const MAX_QUEUE_FILE_BYTES = 8_000_000
/** The longest failure sentence kept on a row. */
export const QUEUE_FAILURE_MAX = 300

export interface QueueFailure {
  at: string
  /** A short machine code (not-running, delivery-unconfirmed, ...). */
  code: string
  /** One plain sentence for the person. */
  words: string
}

export interface QueueItem {
  id: string
  /** The prompt, as it will be sent. 1 to MAX_QUEUE_TEXT characters. */
  text: string
  /** When it was added. */
  at: string
  /** When its text was last changed by hand, or null. */
  editedAt: string | null
  /** The floor it is meant for, or null (not chosen yet). */
  floorId: string | null
  /** The chat of that floor it is meant for, or null. Never set without a floor. */
  agentId: string | null
  /** Why the last send did not finish, or null. Cleared by an edit of the text or the place. */
  failed: QueueFailure | null
}

export interface QueueFile {
  version: typeof QUEUE_VERSION
  /** By the signed-in person's id. A person's items are in HIS order. */
  people: Record<string, { items: QueueItem[] }>
}

export const emptyQueue = (): QueueFile => ({ version: QUEUE_VERSION, people: {} })

export const QUEUE_ID_RE = MESSAGE_ID_RE

// ---- the words ----

export const QUEUE_WORDS = {
  empty: 'Nothing queued: add prompts here.',
  addOne: 'Add a prompt to run later',
  full: `Your queue is full (${MAX_QUEUE_ITEMS} prompts). Send or delete some first.`,
  tooLong: `A queued prompt can hold ${MAX_QUEUE_TEXT.toLocaleString('en-US')} characters at most. It is not cut: shorten it.`,
  noText: 'There is no text to queue.',
  missing: 'That queued prompt is not there any more.',
  request: 'That request is not a queue request.',
  unreadable: 'The queue file could not be read, so nothing was changed. It is left as it is.',
  write: 'The queue could not be saved just now. Nothing was changed.',
  noTarget: 'Choose a floor and a chat first.',
  noChat: 'Choose a chat of that floor.',
  busy: 'That prompt is being sent right now.',
  sentAlready: 'That prompt had already reached its chat: it was taken off the queue and nothing was sent again.',
} as const

// ---- the text ----

export type QueueText = { ok: true; text: string } | { ok: false; why: 'empty' | 'long' }

/** What a queued prompt holds: cleaned as a sent prompt is (control characters out, line breaks kept), never cut: too long or nothing at all is refused. */
export function queueText(raw: unknown): QueueText {
  if (typeof raw !== 'string') return { ok: false, why: 'empty' }
  // a very long text is judged before it is cleaned (the cleaning costs time per character)
  if (raw.length > 2 * MAX_QUEUE_TEXT) return { ok: false, why: 'long' }
  const t = normalizePromptText(raw)
  if (t === null) return { ok: false, why: 'empty' }
  if (t.cut) return { ok: false, why: 'long' }
  return { ok: true, text: t.text }
}

/**
 * "Paste many": one box, several prompts, each separated from the next by a line that holds only three dashes (a prompt may hold blank lines, so a blank line is not the separator). Empty pieces are skipped. Pure and shared, so the page
 * counts what the hub will add.
 */
export function splitMany(raw: string): string[] {
  const out: string[] = []
  let cur: string[] = []
  for (const line of raw.split(/\r\n|\r|\n/)) {
    if (line.trim() === '---') {
      out.push(cur.join('\n'))
      cur = []
    } else cur.push(line)
  }
  out.push(cur.join('\n'))
  return out.map(s => s.trim()).filter(s => s.length > 0)
}

// ---- reading and writing the file ----

const failureOf = (v: unknown): QueueFailure | null | undefined => {
  if (v === null) return null
  if (typeof v !== 'object' || Array.isArray(v)) return undefined
  const f = v as Record<string, unknown>
  if (!isoOk(f.at) || typeof f.code !== 'string' || f.code.length === 0 || f.code.length > 60 || typeof f.words !== 'string' || f.words.length === 0 || f.words.length > QUEUE_FAILURE_MAX) return undefined
  return { at: f.at, code: f.code, words: f.words }
}

function itemOf(v: unknown): QueueItem | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const p = v as Record<string, unknown>
  if (typeof p.id !== 'string' || !QUEUE_ID_RE.test(p.id) || !isoOk(p.at) || (p.editedAt !== null && !isoOk(p.editedAt))) return null
  if (typeof p.text !== 'string' || p.text.length === 0 || p.text.length > MAX_QUEUE_TEXT) return null
  if (p.floorId !== null && (typeof p.floorId !== 'string' || !LINK_ID_RE.test(p.floorId))) return null
  if (p.agentId !== null && (typeof p.agentId !== 'string' || !LINK_ID_RE.test(p.agentId) || p.floorId === null)) return null
  const failed = failureOf(p.failed)
  if (failed === undefined) return null
  return { id: p.id, text: p.text, at: p.at, editedAt: p.editedAt as string | null, floorId: p.floorId as string | null, agentId: p.agentId as string | null, failed }
}

export type QueueRead = { ok: true; file: QueueFile } | { ok: false }

/**
 * What a file says. A FILE THAT IS NOT THERE is "an empty queue" (`text` null). A file that is there but is not exactly what this app writes (it does not parse, the wrong version, an odd shape, a row that is not a row, a cap passed, bigger
 * than MAX_QUEUE_FILE_BYTES) is NOT read at all: `{ ok: false }`, and the store then refuses every write, so a torn or hand-edited file is never written over and the prompts in it are never lost.
 */
export function parseQueue(text: string | null): QueueRead {
  if (text === null) return { ok: true, file: emptyQueue() }
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_QUEUE_FILE_BYTES || utf8Bytes(text) > MAX_QUEUE_FILE_BYTES) return { ok: false }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false }
  const f = raw as { version?: unknown; people?: unknown }
  if (f.version !== QUEUE_VERSION || typeof f.people !== 'object' || f.people === null || Array.isArray(f.people)) return { ok: false }
  const out = emptyQueue()
  const ids = new Set<string>()
  const entries = Object.entries(f.people as Record<string, unknown>)
  if (entries.length > MAX_QUEUE_PEOPLE) return { ok: false }
  for (const [personId, rec] of entries) {
    if (!LINK_ID_RE.test(personId) || typeof rec !== 'object' || rec === null || Array.isArray(rec)) return { ok: false }
    const items = (rec as { items?: unknown }).items
    if (!Array.isArray(items) || items.length > MAX_QUEUE_ITEMS) return { ok: false }
    const rows: QueueItem[] = []
    for (const raw1 of items) {
      const it = itemOf(raw1)
      if (it === null || ids.has(it.id)) return { ok: false }
      ids.add(it.id)
      rows.push(it)
    }
    if (rows.length > 0) out.people[personId] = { items: rows }
  }
  return { ok: true, file: out }
}

export const serializeQueue = (file: QueueFile): string => `${JSON.stringify({ version: QUEUE_VERSION, people: file.people })}\n`

// ---- the rules ----

export const queueItems = (file: QueueFile, personId: string): readonly QueueItem[] => file.people[personId]?.items ?? []

const withItems = (file: QueueFile, personId: string, items: readonly QueueItem[]): QueueFile => {
  const people = { ...file.people }
  if (items.length === 0) delete people[personId]
  else people[personId] = { items: [...items] }
  return { version: QUEUE_VERSION, people }
}

export type QueueRefusal = 'empty' | 'long' | 'full' | 'bad' | 'none' | 'people'
export type QueueAdd = { file: QueueFile; added: QueueItem[] } | { refused: QueueRefusal; index?: number }

/**
 * Add rows at the END of this person's list, in the order given (he lines them up one after the other). All or nothing: one text that is empty or too long refuses the whole call and says WHICH one (`index`, from 0); more than the room
 * left refuses it too. A row has no place yet (a floor and a chat are chosen after adding). `newId` and `now` are the caller's, so a test can fix them.
 */
export function addItems(file: QueueFile, personId: string, texts: readonly unknown[], now: string, newId: () => string): QueueAdd {
  if (!LINK_ID_RE.test(personId) || !isoOk(now) || texts.length === 0 || texts.length > MAX_QUEUE_ADD) return { refused: 'bad' }
  const have = queueItems(file, personId)
  if (have.length + texts.length > MAX_QUEUE_ITEMS) return { refused: 'full' }
  if (!(personId in file.people) && Object.keys(file.people).length >= MAX_QUEUE_PEOPLE) return { refused: 'people' }
  const added: QueueItem[] = []
  const taken = new Set(Object.values(file.people).flatMap(p => p.items.map(i => i.id)))
  for (let i = 0; i < texts.length; i++) {
    const t = queueText(texts[i])
    if (!t.ok) return { refused: t.why, index: i }
    const id = newId()
    if (!QUEUE_ID_RE.test(id) || taken.has(id)) return { refused: 'bad' }
    taken.add(id)
    added.push({ id, text: t.text, at: now, editedAt: null, floorId: null, agentId: null, failed: null })
  }
  return { file: withItems(file, personId, [...have, ...added]), added }
}

export interface QueuePatch {
  text?: unknown
  /** undefined: unchanged. null: no floor (and no chat). A floor id: that floor; the chat is cleared unless `agentId` says one. */
  floorId?: string | null
  /** undefined: unchanged (cleared when the floor changed). null: no chat. */
  agentId?: string | null
}
export type QueueEdit = { file: QueueFile; item: QueueItem } | { refused: QueueRefusal }

/**
 * One row changed by hand: its text and/or its place. Changing the FLOOR clears the chat (the chat of the old floor means nothing on the new one) unless the same call names one; a chat is never set without a floor. Any change clears the
 * failure the last send left (it was about the old text or the old place). The row keeps its position.
 */
export function editItem(file: QueueFile, personId: string, id: string, patch: QueuePatch, now: string): QueueEdit {
  const list = queueItems(file, personId)
  const at = list.findIndex(i => i.id === id)
  if (at < 0) return { refused: 'none' }
  if (!isoOk(now)) return { refused: 'bad' }
  const cur = list[at]!
  let text = cur.text
  let editedAt = cur.editedAt
  if (patch.text !== undefined) {
    const t = queueText(patch.text)
    if (!t.ok) return { refused: t.why }
    if (t.text !== cur.text) {
      text = t.text
      editedAt = now
    }
  }
  let floorId = cur.floorId
  let agentId = cur.agentId
  if (patch.floorId !== undefined) {
    if (patch.floorId !== null && !LINK_ID_RE.test(patch.floorId)) return { refused: 'bad' }
    if (patch.floorId !== floorId) {
      floorId = patch.floorId
      agentId = null
    }
  }
  if (patch.agentId !== undefined) {
    if (patch.agentId !== null && (floorId === null || !LINK_ID_RE.test(patch.agentId))) return { refused: 'bad' }
    agentId = patch.agentId
  }
  const same = text === cur.text && floorId === cur.floorId && agentId === cur.agentId
  const item: QueueItem = same ? cur : { ...cur, text, editedAt, floorId, agentId, failed: null }
  if (same) return { file, item: cur }
  return { file: withItems(file, personId, list.map((x, i) => (i === at ? item : x))), item }
}

export function removeItem(file: QueueFile, personId: string, id: string): { file: QueueFile } | { refused: 'none' } {
  const list = queueItems(file, personId)
  if (!list.some(i => i.id === id)) return { refused: 'none' }
  return { file: withItems(file, personId, list.filter(i => i.id !== id)) }
}

/**
 * His order. `ids` is the list as he sees it now: the rows named keep that relative order and go first; a row that is not named (added from another screen meanwhile) follows, in its place order; a name that is not a row is ignored. So a
 * drag never loses or doubles a row, whatever happened in between. Returns the same file when nothing moved.
 */
export function reorder(file: QueueFile, personId: string, ids: readonly unknown[]): QueueFile {
  const list = queueItems(file, personId)
  const byId = new Map(list.map(i => [i.id, i]))
  const seen = new Set<string>()
  const first: QueueItem[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || seen.has(id)) continue
    const it = byId.get(id)
    if (!it) continue
    seen.add(id)
    first.push(it)
  }
  const next = [...first, ...list.filter(i => !seen.has(i.id))]
  return next.every((x, i) => x === list[i]) ? file : withItems(file, personId, next)
}

/** What the last send came to: the failure kept on the row (so the page says why it is still here), or null to clear it. A row that is not there changes nothing. */
export function setFailure(file: QueueFile, personId: string, id: string, failure: { code: string; words: string } | null, now: string): QueueFile {
  const list = queueItems(file, personId)
  const at = list.findIndex(i => i.id === id)
  if (at < 0 || !isoOk(now)) return file
  const next: QueueFailure | null = failure === null ? null : { at: now, code: failure.code.slice(0, 60) || 'failed', words: failure.words.slice(0, QUEUE_FAILURE_MAX) || 'It was not sent.' }
  if (next === null && list[at]!.failed === null) return file
  return withItems(file, personId, list.map((x, i) => (i === at ? { ...x, failed: next } : x)))
}

export const findItem = (file: QueueFile, personId: string, id: string): QueueItem | null => queueItems(file, personId).find(i => i.id === id) ?? null

/** What the page is told: the person's rows in his order, and the caps (the page shows "12 of 200" and stops a text at the limit). */
export interface QueueWire {
  items: QueueItem[]
  max: number
  maxText: number
}
export const queueForWire = (file: QueueFile, personId: string): QueueWire => ({ items: [...queueItems(file, personId)], max: MAX_QUEUE_ITEMS, maxText: MAX_QUEUE_TEXT })

/** The floors a person may pick from, re-checked: what is not a floor with named chats is dropped (a page never trusts the shape of an answer). */
export function cleanQueueFloors(raw: unknown): QueueFloorOption[] {
  if (!Array.isArray(raw)) return []
  const out: QueueFloorOption[] = []
  for (const f of raw.slice(0, 500)) {
    if (typeof f !== 'object' || f === null || Array.isArray(f)) continue
    const r = f as { id?: unknown; name?: unknown; chats?: unknown }
    if (typeof r.id !== 'string' || !LINK_ID_RE.test(r.id) || typeof r.name !== 'string' || !Array.isArray(r.chats)) continue
    const chats: QueueFloorOption['chats'] = []
    for (const c of r.chats.slice(0, 500)) {
      if (typeof c !== 'object' || c === null || Array.isArray(c)) continue
      const x = c as { id?: unknown; name?: unknown; role?: unknown }
      if (typeof x.id === 'string' && LINK_ID_RE.test(x.id) && typeof x.name === 'string') chats.push({ id: x.id, name: x.name.slice(0, 120), role: typeof x.role === 'string' ? x.role.slice(0, 120) : '' })
    }
    out.push({ id: r.id, name: r.name.slice(0, 120), chats })
  }
  return out
}

/** The sentence for a refusal of the queue's routes, by its code (the routes' own fixed sentences; nothing else a server says is drawn). `server` is the route's own message, used only for a queue code (it names WHICH pasted prompt). */
export function queueErrorWords(code: unknown, server?: unknown): string {
  const c = typeof code === 'string' ? code : ''
  if ((c === 'queue-too-long' || c === 'queue-empty') && typeof server === 'string' && /^(Prompt \d{1,3}: )?[A-Za-z0-9 ,.:'()-]{1,200}$/.test(server)) return server
  switch (c) {
    case 'queue-read': return QUEUE_WORDS.unreadable
    case 'queue-write': return QUEUE_WORDS.write
    case 'queue-missing': return QUEUE_WORDS.missing
    case 'queue-full': return QUEUE_WORDS.full
    case 'queue-too-long': return QUEUE_WORDS.tooLong
    case 'queue-empty': return QUEUE_WORDS.noText
    case 'queue-no-target': return QUEUE_WORDS.noTarget
    case 'queue-busy': return QUEUE_WORDS.busy
    case 'queue-target-gone': return 'That floor or chat is not available any more: choose another.'
    case 'queue-target-not-allowed': return 'You may not type into that chat: choose another.'
    case 'admin-only': case 'sign-in': case 'not-yours': return 'The queue is for the owner of this app.'
    default: return 'The queue could not be changed just now. Nothing was changed.'
  }
}

/** What a page reads of the list answer: the person's rows in his order, the floors he may pick from and the caps. Null when it is not an answer of the queue. */
export function cleanQueueAnswer(raw: unknown): (QueueWire & { floors: QueueFloorOption[] }) | null {
  const q = cleanQueue(raw)
  if (q === null) return null
  return { ...q, floors: cleanQueueFloors((raw as { floors?: unknown }).floors) }
}

/** A re-check of what a page was told (the page never trusts the shape of an answer): rows that are not rows are dropped. */
export function cleanQueue(raw: unknown): QueueWire | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as { items?: unknown }
  if (!Array.isArray(r.items)) return null
  const items: QueueItem[] = []
  for (const x of r.items.slice(0, MAX_QUEUE_ITEMS)) {
    const it = itemOf(x)
    if (it) items.push(it)
  }
  return { items, max: MAX_QUEUE_ITEMS, maxText: MAX_QUEUE_TEXT }
}

// ---- what the page works out (pure, so a test pins it) ----

/** What the hub says a person may pick: the floors, and the chats of each that he may type into. */
export interface QueueFloorOption {
  id: string
  name: string
  chats: { id: string; name: string; role: string }[]
}

/**
 * Why a row cannot be sent yet, in one plain sentence, or null when it can. The Send button says it. The hub judges again at Send (a place can go away between the page's last read and the tap); this is only what the page can tell from
 * the floors and chats it was given.
 */
export function sendBlock(item: Pick<QueueItem, 'floorId' | 'agentId'>, floors: readonly QueueFloorOption[]): string | null {
  if (item.floorId === null) return 'Choose a floor and a chat first.'
  const floor = floors.find(f => f.id === item.floorId)
  if (!floor) return 'That floor is not available any more: choose another.'
  if (item.agentId === null) return `Choose a chat of ${floor.name}.`
  if (!floor.chats.some(c => c.id === item.agentId)) return 'That chat is not available any more: choose another.'
  return null
}

/** The ids with one moved to a new place (`to` counts in the list without it, from 0; out of range is the nearest end). The same list when nothing moves. */
export function moveTo(ids: readonly string[], id: string, to: number): string[] {
  const from = ids.indexOf(id)
  if (from < 0) return [...ids]
  const rest = ids.filter(x => x !== id)
  const at = Math.max(0, Math.min(rest.length, Math.trunc(to)))
  if (at === from) return [...ids]
  rest.splice(at, 0, id)
  return rest
}

/** Where a dragged row would land: how many of the OTHER rows have their middle above the pointer (`mids` are the other rows' middles, top to bottom). */
export function dropIndex(mids: readonly number[], pointerY: number): number {
  let n = 0
  for (const m of mids) if (m < pointerY) n++
  return n
}
