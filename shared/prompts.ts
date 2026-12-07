import { LINK_ID_RE } from './goal-floors.ts'
import { hideKeys, hideSecrets } from './hide-secrets.ts'
import { INVISIBLE } from './invisible.ts'

// F-453 (Shubham, 7 Dec 2026: "we require something called prompts in the Alt M ... Alt P ... It would track each prompt that is given by the user to any agent or any chat on the floor ... Below that there will be a status written by agents ...
// This has to be cyclical"; then "two tabs in the prompts: one to execute and one which has already been executed"): a floor's PROMPTS, a third tab of the Alt+G curtain. A prompt is what a PERSON sent to a chat of the floor, recorded by the app's
// own capture at the human send routes (agent/agentic/index.ts capturePrompt): NO tool, key or route an agent can reach makes, edits or deletes a prompt's text, author or time. What an agent may write is a STATUS line on the prompt of its own
// chat (prompt_status), and nothing else. Pure, so a test pins every rule and a mutant can break each one.
//
// WHAT A ROW IS (the rework of 7 Dec 2026, his words: "whenever I type something into any of the floors, it has automatically gone into or it should automatically go into Executed because it has been executed"): EVERY prompt a person sent is Executed,
// at once, in time order. There is no "to execute" state of a sent prompt any more (what he lines up to run LATER is his own queue, shared/prompt-queue.ts, a separate list the app never fills by itself). Under every row stays the thread:
// the chip (the chat's own state, or what its agent said last) and the agent's status lines. The stored field `list` is LEGACY: it is read (a file written by an older build still parses, and an older build still reads what this one writes: new rows
// carry 'done'), nothing decides anything by it, and no row is rewritten to change it. Whether a prompt is still being worked on is derived from the chip alone (isOpen).

export const PROMPTS_VERSION = 1
/** The most characters of one prompt kept (UTF-16 units). A longer one is cut and marked `cut`. */
export const PROMPT_TEXT_MAX = 4_000
/** A prompt that came over a wire or a route is never read past this many characters before it is cut (a hostile string is not scanned whole). */
export const PROMPT_RAW_MAX = 40_000
/** The status lines kept for one prompt (newest first); the oldest drop. */
export const PROMPT_UPDATES_MAX = 20
/** One status line (what an agent writes), in characters of the cleaned text. */
export const STATUS_LINE_MAX = 300
export const STATUS_RAW_MAX = 3_000
/** Newest this many prompts are kept per floor, and in all floors together; the file may not pass the byte cap. Older ones are dropped when a newer one is written (finished ones first); a capture is never refused for room. */
export const MAX_PROMPTS_PER_FLOOR = 500
export const MAX_PROMPTS_TOTAL = 2_000
export const MAX_PROMPTS_FILE_BYTES = 8_000_000
/** Rate brake for an agent's status lines: at least this long between two lines for one prompt, and this many an hour for one agent. */
export const STATUS_MIN_GAP_MS = 5_000
export const STATUS_HOURLY_MAX = 120
/** A prompt that is only "sent" when its chat is seen idle must be at least this old for that to mean "the turn ended" (a chat that was idle before the send has not started yet). */
export const SETTLE_MS = 60_000

export const PROMPT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const IMPORT_KEY_RE = /^[A-Za-z0-9._:-]{8,120}$/

/** LEGACY stored field: every row is Executed now (see the top of this file); older files hold 'todo' on rows an older build left open. */
export type PromptList = 'todo' | 'done'
export type PromptVia = 'chat-box' | 'send-as-me' | 'direct' | 'assistant' | 'imported'
export const PROMPT_VIAS: readonly PromptVia[] = ['chat-box', 'send-as-me', 'direct', 'assistant', 'imported']

/** What the app itself sees (chat-level: the app knows the chat's state, not which turn is his), what an agent may write, what a person does, and an imported row's. */
export const APP_STATES = ['sending', 'sent', 'not-delivered', 'not-confirmed', 'chat-working', 'chat-idle', 'at-question', 'stopped'] as const
export const AGENT_STATES = ['working', 'done', 'blocked', 'needs-you'] as const
export const HUMAN_STATES = ['marked-done', 'reopened'] as const
export const UNKNOWN_STATE = 'unknown' as const
export type AppState = (typeof APP_STATES)[number]
export type AgentState = (typeof AGENT_STATES)[number]
export type PromptState = AppState | AgentState | (typeof HUMAN_STATES)[number] | typeof UNKNOWN_STATE
export const ALL_STATES: readonly PromptState[] = [...APP_STATES, ...AGENT_STATES, ...HUMAN_STATES, UNKNOWN_STATE]
/**
 * A chip that says the prompt's own turn is OVER (nothing is working on it or waiting for it): its agent said Done, a person marked it done (an older build), it was imported (nothing is known), its chat went idle again, its chat was stopped,
 * or it never reached its chat. Any other chip is a prompt still being worked on or waiting: sending, sent, chat working, a chat that is asking, and the agent's own Working, Blocked and Needs you. With Mark done gone, this is what "open" has to mean:
 * a chat that went idle did answer (or was ended), and an agent's Done with no number must not land on a prompt that was answered days ago.
 */
const FINISHED: readonly PromptState[] = ['done', 'marked-done', UNKNOWN_STATE, 'chat-idle', 'stopped', 'not-delivered', 'not-confirmed']
/** Derived from the chip ALONE (never from the legacy `list`): still being worked on, or waiting. The size rule keeps these rows longest, and an agent's status line without a number lands on the oldest of them. */
export const isOpen = (p: { state: PromptState }): boolean => !FINISHED.includes(p.state)
export const isAgentState = (v: unknown): v is AgentState => typeof v === 'string' && (AGENT_STATES as readonly string[]).includes(v)

/** The words on the chips: the app's are chat-level and say so. */
export const STATE_WORDS: Record<PromptState, string> = {
  sending: 'Sending',
  sent: 'Sent',
  'not-delivered': 'Not delivered',
  'not-confirmed': 'Not confirmed',
  'chat-working': 'Chat working',
  'chat-idle': 'Chat idle again',
  'at-question': 'Chat is asking',
  stopped: 'Chat stopped',
  working: 'Working',
  done: 'Done',
  blocked: 'Blocked',
  'needs-you': 'Needs you',
  'marked-done': 'Done (marked by you)',
  reopened: 'Reopened',
  unknown: 'Status unknown',
}

export interface PromptUpdate {
  /** ISO time. */
  at: string
  /** Who wrote this line: the app, the agent of the chat, or the person (mark done, reopen). */
  by: 'app' | 'agent' | 'you'
  state: PromptState
  /** One cleaned line (empty for the app's own chips). */
  line: string
}

export interface Prompt {
  id: string
  /** This floor's own number for the prompt, 1, 2, 3 ... (what an agent's answer says: "#12"). */
  n: number
  /** ISO time it was sent (an imported prompt keeps its original time). */
  at: string
  /** The person who sent it: a signed-in person, never an agent. An imported prompt's person is not known unless the file says: id '' and the name "Unknown person". */
  author: { id: string; name: string }
  chat: { agentId: string; agentName: string }
  via: PromptVia
  /** The page's own id for the send (a retry of the same send is the same prompt). */
  messageId: string | null
  /** An imported prompt's source row (the chat's session and the row's id): running the import twice adds nothing. */
  importKey: string | null
  /** Plain text. */
  text: string
  /** The text was longer than PROMPT_TEXT_MAX and was cut. */
  cut: boolean
  /** THE one field that says which list the row is in. */
  list: PromptList
  /** The chip. */
  state: PromptState
  /** Status lines, newest first. */
  updates: PromptUpdate[]
}

export interface FloorPrompts {
  /** The last number given on this floor. */
  last: number
  /** OLDEST first. */
  items: Prompt[]
}
export interface PromptsFile {
  version: typeof PROMPTS_VERSION
  floors: Record<string, FloorPrompts>
}
export const emptyPrompts = (): PromptsFile => ({ version: PROMPTS_VERSION, floors: {} })

export const UNKNOWN_PERSON = 'Unknown person'

/** The fixed words of every refusal (a route's `error`): never a word of a prompt or an id. */
export const PROMPTS_WORDS = {
  unreadable: 'The prompts could not be read, so nothing was changed. They are still in their file.',
  write: 'The change could not be saved.',
  missing: 'That prompt is not there any more.',
  request: 'Those prompts cannot be read.',
  imported: 'Nothing was imported: the preview is out of date. Look at it again.',
  busy: 'An import is already running. Try again in a moment.',
  importRead: 'The saved chats could not be read, so nothing was imported.',
} as const

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
export const isoOk = (v: unknown): v is string => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v))

/** Control characters out (all but the newline and the tab), the C1 range, and the two Unicode line separators (by code). */
function dropControls(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 0x0a || c === 0x09 || (c >= 0x20 && c < 0x7f) || (c > 0x9f && c !== 0x2028 && c !== 0x2029)) out += s[i]
  }
  return out
}

/**
 * What a sent prompt is kept as: a string only; CRLF and a lone CR are one newline; control characters other than the newline and the tab are dropped; the ends are trimmed. Nothing else is changed (it is his own words, kept as he typed
 * them; a password typed by mistake is removed by deleting the row, never by guessing). Returns null for anything that is not a string or is empty after that; a longer text is cut to PROMPT_TEXT_MAX and marked.
 */
export function normalizePromptText(raw: unknown): { text: string; cut: boolean } | null {
  if (typeof raw !== 'string') return null
  const text = dropControls((raw.length > PROMPT_RAW_MAX ? raw.slice(0, PROMPT_RAW_MAX) : raw).replace(/\r\n?/g, '\n')).trim()
  if (text.length === 0) return null
  return text.length > PROMPT_TEXT_MAX ? { text: text.slice(0, PROMPT_TEXT_MAX), cut: true } : { text, cut: false }
}

// oxlint-disable-next-line no-control-regex -- matching them is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c]/g

/** A status line an agent wrote: plain text only, one line; control characters and line breaks become a space; invisible marks go; secret-shaped tokens are hidden BEFORE the cut. Null when nothing is left or it is a wall of text. */
export function cleanStatusLine(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > STATUS_RAW_MAX) return null
  const masked = hideKeys(hideSecrets(raw.replace(CONTROL, ' ').replace(INVISIBLE, ''))).replace(/\s+/g, ' ').trim()
  if (!masked) return null
  const points = Array.from(masked)
  return points.length > STATUS_LINE_MAX ? `${points.slice(0, STATUS_LINE_MAX - 1).join('').trimEnd()}…` : masked
}

/** A person as a row holds one: a name and an id. An id may be empty ONLY on an imported row ("Unknown person": the old history does not say who typed it). */
const personOf = (v: unknown, allowEmptyId = false): { id: string; name: string } | null => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const p = v as Record<string, unknown>
  if (typeof p.id !== 'string' || p.id.length > 64 || (p.id.length === 0 && !allowEmptyId) || typeof p.name !== 'string' || p.name.length === 0 || p.name.length > 120) return null
  return { id: p.id, name: p.name }
}

function updateOf(v: unknown): PromptUpdate | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const u = v as Record<string, unknown>
  if (!isoOk(u.at) || (u.by !== 'app' && u.by !== 'agent' && u.by !== 'you') || !ALL_STATES.includes(u.state as PromptState)) return null
  if (typeof u.line !== 'string' || u.line.length > STATUS_LINE_MAX + 2) return null
  return { at: u.at, by: u.by, state: u.state as PromptState, line: u.line }
}

function promptOf(v: unknown): Prompt | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const p = v as Record<string, unknown>
  if (typeof p.id !== 'string' || !PROMPT_ID_RE.test(p.id) || !Number.isSafeInteger(p.n) || (p.n as number) < 1 || !isoOk(p.at)) return null
  const author = personOf(p.author, p.via === 'imported')
  const chatRaw = typeof p.chat === 'object' && p.chat !== null && !Array.isArray(p.chat) ? (p.chat as Record<string, unknown>) : null
  if (author === null) return null
  if (!chatRaw || typeof chatRaw.agentId !== 'string' || !LINK_ID_RE.test(chatRaw.agentId) || typeof chatRaw.agentName !== 'string' || chatRaw.agentName.length > 120) return null
  if (!PROMPT_VIAS.includes(p.via as PromptVia) || (p.messageId !== null && (typeof p.messageId !== 'string' || !MESSAGE_ID_RE.test(p.messageId)))) return null
  if (p.importKey !== null && (typeof p.importKey !== 'string' || !IMPORT_KEY_RE.test(p.importKey))) return null
  if (typeof p.text !== 'string' || p.text.length === 0 || p.text.length > PROMPT_TEXT_MAX || typeof p.cut !== 'boolean') return null
  if ((p.list !== 'todo' && p.list !== 'done') || !ALL_STATES.includes(p.state as PromptState) || !Array.isArray(p.updates) || p.updates.length > PROMPT_UPDATES_MAX) return null
  const updates: PromptUpdate[] = []
  for (const u of p.updates) {
    const one = updateOf(u)
    if (!one) return null
    updates.push(one)
  }
  if ((p.via === 'imported') !== (p.importKey !== null)) return null
  return {
    id: p.id, n: p.n as number, at: p.at, author,
    chat: { agentId: chatRaw.agentId, agentName: chatRaw.agentName },
    via: p.via as PromptVia, messageId: p.messageId as string | null, importKey: p.importKey as string | null,
    text: p.text, cut: p.cut, list: p.list, state: p.state as PromptState, updates,
  }
}

export type PromptsRead = { ok: true; file: PromptsFile } | { ok: false }

/**
 * What a file says. A FILE THAT IS NOT THERE is "no prompts" (`text` null). A file that is there but is not exactly what this app writes (it does not parse, the wrong version, an odd shape, a row that is not a row, a repeated id or number,
 * a cap passed, bigger than MAX_PROMPTS_FILE_BYTES) is NOT read at all: `{ ok: false }`, and the store then refuses every write, so a torn or hand-edited file is never written over and the prompts in it are never lost.
 */
export function parsePrompts(text: string | null): PromptsRead {
  if (text === null) return { ok: true, file: emptyPrompts() }
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_PROMPTS_FILE_BYTES || utf8Bytes(text) > MAX_PROMPTS_FILE_BYTES) return { ok: false }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false }
  const f = raw as { version?: unknown; floors?: unknown }
  if (f.version !== PROMPTS_VERSION || typeof f.floors !== 'object' || f.floors === null || Array.isArray(f.floors)) return { ok: false }
  const out = emptyPrompts()
  const ids = new Set<string>()
  let total = 0
  for (const [floorId, fl] of Object.entries(f.floors as Record<string, unknown>)) {
    if (!LINK_ID_RE.test(floorId) || typeof fl !== 'object' || fl === null || Array.isArray(fl)) return { ok: false }
    const rec = fl as { last?: unknown; items?: unknown }
    if (!Number.isSafeInteger(rec.last) || (rec.last as number) < 0 || !Array.isArray(rec.items) || rec.items.length > MAX_PROMPTS_PER_FLOOR) return { ok: false }
    const items: Prompt[] = []
    const numbers = new Set<number>()
    for (const raw1 of rec.items) {
      const p = promptOf(raw1)
      if (p === null || ids.has(p.id) || numbers.has(p.n) || p.n > (rec.last as number)) return { ok: false }
      ids.add(p.id)
      numbers.add(p.n)
      items.push(p)
      total++
    }
    if (total > MAX_PROMPTS_TOTAL) return { ok: false }
    if (items.length || (rec.last as number) > 0) out.floors[floorId] = { last: rec.last as number, items }
  }
  return { ok: true, file: out }
}

/** The size of a text as the file holds it (UTF-8 bytes): the unit the cap is in, here and where the store reads it back. */
export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).byteLength

export const serializePrompts = (file: PromptsFile): string => `${JSON.stringify({ version: PROMPTS_VERSION, floors: file.floors })}\n`

// ---- room: the newest are kept ----

const countAll = (file: PromptsFile) => Object.values(file.floors).reduce((n, f) => n + f.items.length, 0)

/** The index of the row to drop from a list (oldest first): the oldest FINISHED one, else the oldest. */
const dropAt = (items: readonly Prompt[]): number => {
  const done = items.findIndex(p => !isOpen(p))
  return done >= 0 ? done : 0
}

/**
 * The file with the caps held: this floor's newest 500, the newest 2,000 in all, and at most MAX_PROMPTS_FILE_BYTES UTF-8 bytes (what a read checks), with a tenth of room to spare once it had to trim. Finished rows go first, then the oldest.
 * Never refuses, and never writes a file it would then refuse to read; returns the same object when nothing had to go.
 */
export function fit(file: PromptsFile, floorId: string): PromptsFile {
  let floors = file.floors
  const own = floors[floorId]
  if (own && own.items.length > MAX_PROMPTS_PER_FLOOR) {
    const items = [...own.items]
    while (items.length > MAX_PROMPTS_PER_FLOOR) items.splice(dropAt(items), 1)
    floors = { ...floors, [floorId]: { last: own.last, items } }
  }
  let next: PromptsFile = floors === file.floors ? file : { version: PROMPTS_VERSION, floors }
  while (countAll(next) > MAX_PROMPTS_TOTAL) next = dropOldest(next)?.file ?? next
  let bytes = utf8Bytes(serializePrompts(next))
  if (bytes <= MAX_PROMPTS_FILE_BYTES) return next
  while (bytes > MAX_PROMPTS_FILE_BYTES * 0.9 && countAll(next) > 1) {
    const dropped = dropOldest(next)
    if (!dropped) break
    next = dropped.file
    bytes -= utf8Bytes(JSON.stringify(dropped.row)) + 1
  }
  // the running sum is an estimate: the real size decides
  while (countAll(next) > 1 && utf8Bytes(serializePrompts(next)) > MAX_PROMPTS_FILE_BYTES) next = dropOldest(next)?.file ?? next
  return next
}

/**
 * The file made to fit MAX_PROMPTS_FILE_BYTES by the GENTLEST means, for a writer that only changed one row (a delivery receipt, a status line, a chip): while it is over, the OLDEST finished row (its agent said Done, or it was imported or marked done by an older build) of any floor goes, just enough
 * and no more; a prompt still open (isOpen: its chat or agent has not finished it) never does, and neither does a row in `keep` (the row that was just touched). The same object when it already fits; null when it is still over with no finished row left to drop (the writer then refuses).
 * Rows go by their time, then their floor, then their place in the floor. The real serialized size decides.
 */
export function shrinkToCap(file: PromptsFile, keep: ReadonlySet<string> = new Set()): { file: PromptsFile; dropped: number } | null {
  const size = utf8Bytes(serializePrompts(file))
  if (size <= MAX_PROMPTS_FILE_BYTES) return { file, dropped: 0 }
  const rows: Array<{ floorId: string; id: string; time: number; at: number; bytes: number }> = []
  const left = new Map<string, number>()
  for (const [floorId, f] of Object.entries(file.floors)) {
    left.set(floorId, f.items.length)
    f.items.forEach((p, at) => {
      if (!isOpen(p) && !keep.has(p.id)) rows.push({ floorId, id: p.id, time: Date.parse(p.at), at, bytes: utf8Bytes(JSON.stringify(p)) })
    })
  }
  rows.sort((a, b) => a.time - b.time || (a.floorId < b.floorId ? -1 : a.floorId > b.floorId ? 1 : 0) || a.at - b.at)
  const gone = new Set<string>()
  const without = (): PromptsFile => {
    const floors: PromptsFile['floors'] = {}
    for (const [floorId, f] of Object.entries(file.floors)) floors[floorId] = { last: f.last, items: f.items.filter(p => !gone.has(`${floorId}\0${p.id}`)) }
    return { version: PROMPTS_VERSION, floors }
  }
  let i = 0
  let over = size - MAX_PROMPTS_FILE_BYTES
  // the rows that take off the bytes that are over (taking one of m rows out of a floor saves its text and one comma, none when it was the only row), then the real size decides
  while (over > 0 && i < rows.length) {
    const r = rows[i++]!
    const m = left.get(r.floorId)!
    over -= r.bytes + (m > 1 ? 1 : 0)
    left.set(r.floorId, m - 1)
    gone.add(`${r.floorId}\0${r.id}`)
  }
  let next = without()
  while (utf8Bytes(serializePrompts(next)) > MAX_PROMPTS_FILE_BYTES) {
    if (i >= rows.length) return null
    const r = rows[i++]!
    gone.add(`${r.floorId}\0${r.id}`)
    next = without()
  }
  return { file: next, dropped: gone.size }
}

/** One row off the whole file: the oldest finished row of any floor, else the oldest row of any floor. Null when there is none. */
function dropOldest(file: PromptsFile): { file: PromptsFile; row: Prompt } | null {
  let pick: { floorId: string; at: number; time: number; done: boolean } | null = null
  for (const [floorId, f] of Object.entries(file.floors)) {
    const i = dropAt(f.items)
    const p = f.items[i]
    if (!p) continue
    const done = !isOpen(p)
    const time = Date.parse(p.at)
    if (!pick || (done && !pick.done) || (done === pick.done && time < pick.time)) pick = { floorId, at: i, time, done }
  }
  if (!pick) return null
  const f = file.floors[pick.floorId]!
  return { file: withItems(file, pick.floorId, f.last, f.items.filter((_, i) => i !== pick!.at)), row: f.items[pick.at]! }
}

const withItems = (file: PromptsFile, floorId: string, last: number, items: Prompt[]): PromptsFile => ({ version: PROMPTS_VERSION, floors: { ...file.floors, [floorId]: { last, items } } })
const stamp = (u: Omit<PromptUpdate, 'line'> & { line?: string }): PromptUpdate => ({ at: u.at, by: u.by, state: u.state, line: u.line ?? '' })
const withUpdate = (p: Prompt, u: PromptUpdate, patch: Partial<Prompt>): Prompt => ({ ...p, ...patch, updates: [u, ...p.updates].slice(0, PROMPT_UPDATES_MAX) })

// ---- capture ----

export interface CaptureInput {
  floorId: string
  agentId: string
  agentName: string
  author: { id: string; name: string }
  via: Exclude<PromptVia, 'imported'>
  messageId: string | null
  text: unknown
}
export type CaptureResult = { file: PromptsFile; prompt: Prompt; existed: boolean } | { refused: 'bad' }

/**
 * A prompt captured at a human send: it is EXECUTED at once (his words, 7 Dec 2026: "whenever I type something ... it should automatically go into Executed"), with the chip "Sending". The same page send (its messageId) seen again is the SAME prompt (nothing new is made). Never refused for room: the oldest finished rows go first.
 * `id` and `now` are the caller's, so a test can fix them.
 */
export function capture(file: PromptsFile, input: CaptureInput, now: string, id: string): CaptureResult {
  const t = normalizePromptText(input.text)
  // a name is only for showing: a name that is missing or too long never costs him his prompt (only a bad id or no text does)
  const shownName = (typeof input.author?.name === 'string' ? input.author.name.trim() : '') || UNKNOWN_PERSON
  const author = personOf({ id: input.author?.id, name: shownName.slice(0, 120) })
  const agentName = (typeof input.agentName === 'string' ? input.agentName : '').slice(0, 120)
  if (t === null || author === null || !LINK_ID_RE.test(input.floorId) || !LINK_ID_RE.test(input.agentId) || !isoOk(now) || !PROMPT_ID_RE.test(id)) return { refused: 'bad' }
  if (input.messageId !== null && !MESSAGE_ID_RE.test(input.messageId)) return { refused: 'bad' }
  const fl = file.floors[input.floorId] ?? { last: 0, items: [] }
  if (input.messageId !== null) {
    const same = fl.items.find(p => p.messageId === input.messageId && p.chat.agentId === input.agentId && p.author.id === author.id)
    if (same) return { file, prompt: same, existed: true }
  }
  const n = fl.last + 1
  const prompt: Prompt = {
    id, n, at: now, author, chat: { agentId: input.agentId, agentName }, via: input.via, messageId: input.messageId, importKey: null,
    text: t.text, cut: t.cut, list: 'done', state: 'sending', updates: [stamp({ at: now, by: 'app', state: 'sending' })],
  }
  return { file: fit(withItems(file, input.floorId, n, [...fl.items, prompt]), input.floorId), prompt, existed: false }
}

/**
 * Did a send with this message id, by this person, to this chat, REACH the chat? True only for a row whose delivery is no longer "sending", "not delivered" or "not confirmed" (the chat took it: sent, and whatever the chat or its agent made of
 * it since). The queue asks it before it sends a row again, so a send that worked while the queue write after it failed is never sent twice.
 */
export function messageReached(file: PromptsFile, floorId: string, agentId: string, personId: string, messageId: string): boolean {
  const p = file.floors[floorId]?.items.find(x => x.messageId !== null && x.messageId.toLowerCase() === messageId.toLowerCase() && x.chat.agentId === agentId && x.author.id === personId)
  return !!p && p.state !== 'sending' && p.state !== 'not-delivered' && p.state !== 'not-confirmed'
}

/**
 * What the send came to: a prompt that is "sending" becomes "sent", "not delivered" or "not confirmed". A retry of the same send (the same messageId) that is then confirmed turns "not delivered" / "not confirmed" into "sent". Any other
 * state is left as it is (the chat or an agent may already have moved it), so a late "not delivered" never undoes "sent". Never touches the list.
 */
export function setDelivery(file: PromptsFile, floorId: string, promptId: string, outcome: 'sent' | 'not-delivered' | 'not-confirmed', now: string): PromptsFile {
  const fl = file.floors[floorId]
  const at = fl ? fl.items.findIndex(p => p.id === promptId) : -1
  const state = fl && at >= 0 ? fl.items[at]!.state : null
  if (!fl || at < 0 || !isoOk(now) || !(state === 'sending' || (outcome === 'sent' && (state === 'not-delivered' || state === 'not-confirmed')))) return file
  return withItems(file, floorId, fl.last, fl.items.map((p, i) => (i === at ? withUpdate(p, stamp({ at: now, by: 'app', state: outcome }), { state: outcome }) : p)))
}

// ---- the chat's own state (chat-level chips) ----

export type ChatEvent = 'running' | 'question' | 'idle' | 'ended'
/** The app states a chat-level event may move a row out of: only these, so an agent's or a person's state is never overwritten and a finished row never changes. */
const MOVABLE: readonly PromptState[] = ['sent', 'chat-working', 'at-question', 'stopped']

/**
 * What the chat of a floor's agent is seen doing, as chips on ITS prompts that are still in an app state. A chat going idle does not mean a prompt is finished (only its agent's Done does). running: sent / asking -> working; question:
 * sent / working -> asking; idle: working / asking -> idle, and "sent" only when the prompt has been out longer than SETTLE_MS (a chat idle before the send has not started yet); ended: -> stopped; and a chat that is
 * working again after it stopped (resumed) -> working.
 */
export function chatMoved(file: PromptsFile, floorId: string, agentId: string, event: ChatEvent, now: string): PromptsFile {
  const fl = file.floors[floorId]
  if (!fl || !isoOk(now)) return file
  const t = Date.parse(now)
  let changed = false
  const items = fl.items.map(p => {
    if (p.chat.agentId !== agentId || !MOVABLE.includes(p.state)) return p
    let to: PromptState | null = null
    if (event === 'running') to = p.state === 'sent' || p.state === 'at-question' || p.state === 'stopped' ? 'chat-working' : null
    else if (event === 'question') to = p.state === 'sent' || p.state === 'chat-working' ? 'at-question' : null
    else if (event === 'idle') to = p.state === 'chat-working' || p.state === 'at-question' || (p.state === 'sent' && t - Date.parse(p.at) >= SETTLE_MS) ? 'chat-idle' : null
    else if (event === 'ended') to = 'stopped'
    if (to === null || to === p.state) return p
    changed = true
    return withUpdate(p, stamp({ at: now, by: 'app', state: to }), { state: to })
  })
  return changed ? withItems(file, floorId, fl.last, items) : file
}

// ---- what an agent may write ----

export type StatusRefusal = 'bad-state' | 'bad-line' | 'none' | 'not-yours'
export type StatusResult = { file: PromptsFile; prompt: Prompt; kind: 'set' | 'line-only' } | { refused: StatusRefusal }

/**
 * An agent's status line on a prompt of ITS OWN chat: the state (working, done, blocked, needs-you) and one cleaned line. The prompt is the one named by its number (`n`), else the chat's OLDEST open prompt (isOpen: no Done yet), else its newest
 * prompt at all (a late line). Only a prompt of this agent's chat: another chat's number is refused. On a prompt whose turn is over (isOpen false: its agent said Done, its chat went idle or was stopped, an older build's mark) it ONLY adds the line: the chip stays. On an open prompt the chip
 * becomes the agent's state. The text, author and time of a prompt are not reachable from here at all, and no state moves a row anywhere: every sent prompt is Executed.
 */
export function agentStatus(file: PromptsFile, floorId: string, agentId: string, state: unknown, rawLine: unknown, n: unknown, now: string): StatusResult {
  if (!isAgentState(state)) return { refused: 'bad-state' }
  const line = cleanStatusLine(rawLine)
  if (line === null || !isoOk(now)) return { refused: 'bad-line' }
  const fl = file.floors[floorId]
  if (!fl) return { refused: 'none' }
  let at = -1
  if (n !== undefined && n !== null) {
    if (!Number.isSafeInteger(n)) return { refused: 'none' }
    at = fl.items.findIndex(p => p.n === n)
    if (at < 0) return { refused: 'none' }
    if (fl.items[at]!.chat.agentId !== agentId) return { refused: 'not-yours' }
  } else {
    // no number: the OLDEST open prompt of this chat (the Lead's ruling of 7 Dec: the harmful mistake is hiding an unfinished prompt, and a chat works through what it was sent in order); with none open, its newest prompt (a late line)
    for (let i = 0; i < fl.items.length && at < 0; i++) if (fl.items[i]!.chat.agentId === agentId && isOpen(fl.items[i]!)) at = i
    for (let i = fl.items.length - 1; i >= 0 && at < 0; i--) if (fl.items[i]!.chat.agentId === agentId) at = i
    if (at < 0) return { refused: 'none' }
  }
  const p = fl.items[at]!
  const u = stamp({ at: now, by: 'agent', state, line })
  const finished = !isOpen(p)
  const next = finished ? withUpdate(p, u, {}) : withUpdate(p, u, { state })
  return { file: withItems(file, floorId, fl.last, fl.items.map((x, i) => (i === at ? next : x))), prompt: next, kind: finished ? 'line-only' : 'set' }
}

/** The number a status line WITHOUT a number would land on for this chat (the oldest open prompt, else its newest), or null: read only, for the rate gate's key. */
export function statusTarget(file: PromptsFile, floorId: string, agentId: string): number | null {
  const fl = file.floors[floorId]
  if (!fl) return null
  const open = fl.items.find(p => p.chat.agentId === agentId && isOpen(p))
  if (open) return open.n
  for (let i = fl.items.length - 1; i >= 0; i--) if (fl.items[i]!.chat.agentId === agentId) return fl.items[i]!.n
  return null
}

/** The agent's own gate: how often it may write (the same shape as the goals' progress gate). */
export type StatusGateRefusal = 'too-soon' | 'hourly'
export interface StatusGate {
  allow(agentId: string, promptId: string): StatusGateRefusal | null
  record(agentId: string, promptId: string): void
}
export function createStatusGate(o: { now?: () => number; minGapMs?: number; hourlyMax?: number } = {}): StatusGate {
  const now = o.now ?? Date.now
  const minGap = o.minGapMs ?? STATUS_MIN_GAP_MS
  const hourly = o.hourlyMax ?? STATUS_HOURLY_MAX
  const last = new Map<string, number>()
  const hour = new Map<string, number[]>()
  return {
    allow(agentId, promptId) {
      const t = now()
      const at = last.get(`${agentId}\n${promptId}`)
      if (at !== undefined && t - at < minGap) return 'too-soon'
      if ((hour.get(agentId) ?? []).filter(x => t - x < 3_600_000).length >= hourly) return 'hourly'
      return null
    },
    record(agentId, promptId) {
      const t = now()
      last.set(`${agentId}\n${promptId}`, t)
      const live = (hour.get(agentId) ?? []).filter(x => t - x < 3_600_000)
      live.push(t)
      hour.set(agentId, live)
      if (last.size > 2_000) for (const [k, v] of last) if (t - v >= 3_600_000) last.delete(k)
    },
  }
}

// ---- what a person does (the human-only door): he deletes a row; nothing else changes a sent prompt ----

/** A prompt taken out of THIS floor's list (a password typed by mistake). */
export function removePrompt(file: PromptsFile, floorId: string, promptId: string): { file: PromptsFile } | { refused: 'missing' } {
  const fl = file.floors[floorId]
  const at = fl ? fl.items.findIndex(p => p.id === promptId) : -1
  if (!fl || at < 0) return { refused: 'missing' }
  return { file: withItems(file, floorId, fl.last, fl.items.filter((_, i) => i !== at)) }
}

// ---- the import of old prompts (human-only; the source is read by agent/agentic/prompts-import.ts) ----

export interface ImportRow {
  /** The source row: the chat's session and the row's own id. */
  key: string
  /** The original time. */
  at: string
  agentId: string
  agentName: string
  text: unknown
  /** The reader already cut the text to what a prompt keeps (so the cut is marked on the row). */
  cut?: boolean
}
/** A row's text as the prompt keeps it, and whether it was cut (by this or by the reader). Null: nothing left. */
const importText = (r: ImportRow): { text: string; cut: boolean } | null => {
  // a very long text is cut BEFORE it is cleaned (the reader does the same): the cleaning costs time per character, and only the first PROMPT_TEXT_MAX of what is left is ever kept
  const long = typeof r.text === 'string' && r.text.length > 2 * PROMPT_TEXT_MAX
  const t = normalizePromptText(long ? (r.text as string).slice(0, 2 * PROMPT_TEXT_MAX) : r.text)
  return t === null ? null : { text: t.text, cut: t.cut || long || r.cut === true }
}
export interface ImportPlan {
  /** Rows that would be added: not already imported, not already a live prompt of the same chat with the same words within two minutes, and only as many as there is FREE room for (the newest first). Oldest first. */
  fresh: ImportRow[]
  /** Rows that were already there. */
  already: number
  /** Rows that were found and are new, but do not fit (this floor holds 500 at most, the file 2,000 and 8 MB): they stay in the chat's history and are not added. */
  noRoom: number
}

const DUP_MS = 120_000
/** A row dated before this or more than a day after now is not a real prompt (it would pin itself in the list and push real ones out). */
export const IMPORT_MIN_AT = Date.UTC(2000, 0, 1)
export const IMPORT_AHEAD_MS = 86_400_000
const DUMMY_ID = '00000000-0000-4000-8000-000000000000'
const importedRow = (r: ImportRow, text: { text: string; cut: boolean }, id: string, n: number): Prompt => ({
  id, n, at: r.at, author: { id: '', name: UNKNOWN_PERSON }, chat: { agentId: r.agentId, agentName: r.agentName.slice(0, 120) }, via: 'imported', messageId: null, importKey: r.key,
  text: text.text, cut: text.cut, list: 'done', state: UNKNOWN_STATE, updates: [],
})
/**
 * Which rows an import would add, without adding them (the preview, and the second click's own recount). An import fills only FREE room: this floor's 500 less what it holds, the file's 2,000 less what it holds, and the byte cap
 * less what the file is; the newest rows first. It never makes room by dropping a row (its own floor's or another's), so what it adds is what is kept and a second run adds nothing.
 */
export function planImport(file: PromptsFile, floorId: string, rows: readonly ImportRow[], now: number = Date.now()): ImportPlan {
  const items = file.floors[floorId]?.items ?? []
  const keys = new Set(items.map(p => p.importKey).filter((k): k is string => k !== null))
  const candidates: Array<{ row: ImportRow; text: { text: string; cut: boolean }; time: number }> = []
  let already = 0
  const seen = new Set<string>()
  for (const r of rows) {
    const t = importText(r)
    if (t === null || !IMPORT_KEY_RE.test(r.key) || !isoOk(r.at)) continue
    const time = Date.parse(r.at)
    if (time < IMPORT_MIN_AT || time > now + IMPORT_AHEAD_MS) continue
    if (keys.has(r.key) || seen.has(r.key)) { already++; continue }
    if (items.some(p => p.chat.agentId === r.agentId && p.text === t.text && Math.abs(Date.parse(p.at) - time) <= DUP_MS)) { already++; continue }
    seen.add(r.key)
    candidates.push({ row: r, text: t, time })
  }
  const room = Math.min(MAX_PROMPTS_PER_FLOOR - items.length, MAX_PROMPTS_TOTAL - countAll(file))
  const taken: typeof candidates = []
  if (room > 0 && candidates.length > 0) {
    // a NEW floor costs its wrapper too (`,"<id>":{"last":N,"items":[...]}`: about 25 bytes and the id, up to 87 for a 64-character id), and the floor's counter may gain a few digits: the file is measured WITH an empty floor of this id, plus 8 bytes
    let bytes = utf8Bytes(serializePrompts(file.floors[floorId] ? file : withItems(file, floorId, 0, []))) + 8
    let n = (file.floors[floorId]?.last ?? 0) + candidates.length
    // the newest first, while there is room in all three ways
    for (const c of [...candidates].sort((a, b) => b.time - a.time || (a.row.key < b.row.key ? 1 : -1))) {
      if (taken.length >= room) break
      const add = utf8Bytes(JSON.stringify(importedRow(c.row, c.text, DUMMY_ID, n))) + 2
      if (bytes + add > MAX_PROMPTS_FILE_BYTES) continue
      bytes += add
      taken.push(c)
    }
  }
  taken.sort((a, b) => a.time - b.time || (a.row.key < b.row.key ? -1 : 1))
  return { fresh: taken.map(c => c.row), already, noRoom: candidates.length - taken.length }
}

/** The file with these rows (oldest first) added to the floor: their numbers go on from the floor's last, and the floor stays chronological. Adds nothing else, drops nothing. */
export function withImported(file: PromptsFile, floorId: string, rows: readonly ImportRow[], ids: () => string): PromptsFile {
  const fl = file.floors[floorId] ?? { last: 0, items: [] }
  let last = fl.last
  const made: Prompt[] = rows.map(r => {
    const t = importText(r)!
    last += 1
    return importedRow(r, t, ids(), last)
  })
  // chronological: the file keeps each floor oldest first
  const items = [...fl.items, ...made].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.n - b.n)
  return withItems(file, floorId, last, items)
}

/**
 * The rows (oldest first) added to the floor, and the file never over the cap in REAL serialized bytes (what a read checks: a file over it reads as damaged and every call then answers unreadable): while it is over, the OLDEST of the rows
 * goes (the newest are the ones an import prefers). planImport's estimate already keeps this from happening; this is the check of the size that is real. `kept` is how many rows are in the returned file.
 */
export function importWithinBytes(file: PromptsFile, floorId: string, rows: readonly ImportRow[], ids: () => string): { file: PromptsFile; kept: number } {
  const given = rows.map(() => ids())
  let from = 0
  for (;;) {
    const left = rows.length - from
    if (left === 0) return { file, kept: 0 }
    let k = from
    const out = withImported(file, floorId, rows.slice(from), () => given[k++]!)
    if (utf8Bytes(serializePrompts(out)) <= MAX_PROMPTS_FILE_BYTES) return { file: out, kept: left }
    from++
  }
}

/**
 * Old prompts imported into 'done', marked imported, status unknown, with their original time and no person (they cannot be known). Floor-scoped: it only touches this floor, and it never removes a row of any floor: it adds only what planImport
 * says fits in the free room, and never returns a file over the byte cap (importWithinBytes). Idempotent: a second run adds nothing. `ids` gives one fresh id per added row. `added` is what is kept.
 */
export function importPrompts(file: PromptsFile, floorId: string, rows: readonly ImportRow[], ids: () => string, now: number = Date.now()): { file: PromptsFile; added: number; already: number; noRoom: number } {
  const plan = planImport(file, floorId, rows, now)
  if (plan.fresh.length === 0 || !LINK_ID_RE.test(floorId)) return { file, added: 0, already: plan.already, noRoom: plan.noRoom }
  const done = importWithinBytes(file, floorId, plan.fresh, ids)
  if (done.kept === 0) return { file, added: 0, already: plan.already, noRoom: plan.noRoom + plan.fresh.length }
  return { file: done.file, added: done.kept, already: plan.already, noRoom: plan.noRoom + (plan.fresh.length - done.kept) }
}

// ---- what the page is sent ----

export interface PromptsWire {
  /** Newest first. */
  prompts: Prompt[]
  counts: { todo: number; done: number }
  keep: number
}
/** The row as a page is told of it: EVERY stored prompt is Executed (an older build's `list: 'todo'` is derived away here, the stored row is not changed). */
const executed = (p: Prompt): Prompt => (p.list === 'done' ? p : { ...p, list: 'done' })
/** One floor's prompts, newest first, all of them Executed (`todo` is 0: what he lines up to run later is his queue, not a floor's prompts). A copy: the file is never handed out. */
export function promptsForWire(file: PromptsFile, floorId: string): PromptsWire {
  const items = [...(file.floors[floorId]?.items ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.n - a.n).map(executed)
  return { prompts: items, counts: { todo: 0, done: items.length }, keep: MAX_PROMPTS_PER_FLOOR }
}

/** What the page believes about an answer it was sent: every row re-checked (a line that came over a wire is never trusted); anything odd is dropped, never drawn. */
export function cleanPrompts(raw: unknown): PromptsWire | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !Array.isArray((raw as { prompts?: unknown }).prompts)) return null
  const out: Prompt[] = []
  const seen = new Set<string>()
  for (const item of (raw as { prompts: unknown[] }).prompts.slice(0, MAX_PROMPTS_PER_FLOOR)) {
    const p = promptOf(item)
    if (p === null || seen.has(p.id)) continue
    seen.add(p.id)
    out.push(executed(p))
  }
  return { prompts: out, counts: { todo: 0, done: out.length }, keep: MAX_PROMPTS_PER_FLOOR }
}

// ---- the words of the page (kept here so a test can pin them without a browser) ----

/** The fixed sentences an agent is told (the tool's refusals and its yes): never a word of a prompt. */
export const PROMPT_STATUS_WORDS = {
  badState: 'state is one of: working, done, blocked, needs-you.',
  badLine: `line is one short line of plain text, at most ${STATUS_LINE_MAX} characters.`,
  none: 'There is no prompt of yours to write on: the app records a prompt when a person sends you one.',
  notYours: "That prompt number is not one of your own chat's.",
  tooSoon: 'You wrote a status on this prompt a moment ago. Write the next one when something has changed.',
  hourly: 'Too many status lines this hour. Write only the steps that matter.',
  unreadable: 'The prompts could not be read, so nothing was written.',
  write: 'The status could not be saved.',
  ok: 'Written. It shows under that prompt on the Prompts tab.',
} as const

export type PromptsListName = 'todo' | 'done'
export const LIST_WORDS: Record<PromptsListName, string> = { todo: 'To execute', done: 'Executed' }
export const listLabel = (list: PromptsListName, count: number): string => `${LIST_WORDS[list]} (${count})`
export const PROMPTS_EMPTY: Record<PromptsListName, string> = {
  todo: 'Nothing queued: add prompts here.',
  done: 'Nothing has been sent from this floor yet. Every prompt you send to a chat of it is listed here.',
}
/** How a prompt reached its chat, in words for the row (the plain chat box says nothing: it is the usual way). */
export const VIA_WORDS: Record<PromptVia, string> = {
  'chat-box': '',
  'send-as-me': 'sent from a held card',
  direct: 'spoken line',
  assistant: 'relayed by the Assistant',
  imported: 'imported from the chat\'s history',
}
/**
 * The line a row shows for one of its updates, or null for the app's own chips (they are the chip, not a line). An agent's line is "<state>: <its line>" (its words, drawn as plain text); a person's mark says so in the app's own words.
 */
export function updateWords(u: Pick<PromptUpdate, 'by' | 'state' | 'line'>): string | null {
  if (u.by === 'app') return null
  // an older build let a person mark a prompt done or reopen it: the lines it wrote are still shown
  if (u.by === 'you') return u.state === 'reopened' ? 'You reopened it.' : 'You marked it done.'
  return u.line === '' ? STATE_WORDS[u.state] : `${STATE_WORDS[u.state]}: ${u.line}`
}
export const PROMPTS_ONLY_APP = 'Prompts are recorded by the app when you send them. No agent can write or change one; an agent writes only the status lines.'
export const PROMPTS_NOT_TERMINAL = 'Text typed in the Terminal view is not recorded here.'
export const promptsKept = (keep: number): string => `Only the newest ${keep} are kept.`
export const promptCount = (shown: number, all: number): string => (shown === all ? `${all} ${all === 1 ? 'prompt' : 'prompts'}` : `${shown} of ${all}`)

export function promptsErrorWords(code: unknown, action: 'read' | 'write'): string {
  switch (code) {
    case 'prompts-read': return PROMPTS_WORDS.unreadable
    case 'prompt-missing': return PROMPTS_WORDS.missing
    case 'prompts-import-stale': return PROMPTS_WORDS.imported
    case 'prompts-busy': return PROMPTS_WORDS.busy
    case 'prompts-import-read': return PROMPTS_WORDS.importRead
    case 'prompts-request': return PROMPTS_WORDS.request
    case 'sign-in': return 'Sign in again to use prompts.'
    case 'not-yours':
    case 'admin-only': return 'Prompts are for the first owner only.'
    default: return action === 'read' ? 'The prompts could not be read.' : PROMPTS_WORDS.write
  }
}

// ---- the import's preview, as the page reads it (counts, chat names and dates only: never a word of a prompt) ----

export interface ImportPreviewWire {
  fresh: number
  already: number
  oldest: string | null
  newest: string | null
  chats: { agentName: string; count: number }[]
  /** What was not taken: chats not read here (other PC, Codex or OpenCode, no saved file), a long file read in part, and new prompts that do not fit (`noRoom`). */
  notRead: { otherPc: number; otherEngine: number; missing: number; partial: number; noRoom: number }
}
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000 ? v : null)
/** What the page believes about a preview it was sent: every field re-checked; anything odd is null (never drawn). */
export function cleanImportPreview(raw: unknown): ImportPreviewWire | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const fresh = count(r.fresh)
  const already = count(r.already)
  if (fresh === null || already === null) return null
  const nr = typeof r.notRead === 'object' && r.notRead !== null ? (r.notRead as Record<string, unknown>) : null
  // `noRoom` came with the free-room rule: an answer without it is read as 0
  const notRead = { otherPc: count(nr?.otherPc), otherEngine: count(nr?.otherEngine), missing: count(nr?.missing), partial: count(nr?.partial), noRoom: nr?.noRoom === undefined ? 0 : count(nr.noRoom) }
  if (notRead.otherPc === null || notRead.otherEngine === null || notRead.missing === null || notRead.partial === null || notRead.noRoom === null) return null
  if (!Array.isArray(r.chats)) return null
  const chats: ImportPreviewWire['chats'] = []
  for (const c of r.chats.slice(0, 200)) {
    if (typeof c !== 'object' || c === null) continue
    const n = count((c as Record<string, unknown>).count)
    const name = (c as Record<string, unknown>).agentName
    if (n === null || typeof name !== 'string') continue
    chats.push({ agentName: name.slice(0, 120), count: n })
  }
  const date = (v: unknown) => (isoOk(v) ? v : null)
  return { fresh, already, oldest: date(r.oldest), newest: date(r.newest), chats, notRead: { otherPc: notRead.otherPc, otherEngine: notRead.otherEngine, missing: notRead.missing, partial: notRead.partial, noRoom: notRead.noRoom } }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
/** The plain lines the preview is shown as (counts, chats and dates; `when` formats a date for the person). */
export function importSummary(p: ImportPreviewWire, when: (iso: string) => string): string[] {
  const lines: string[] = []
  if (p.fresh === 0) lines.push(p.already > 0 ? `Nothing new to import: ${plural(p.already, 'earlier prompt is', 'earlier prompts are')} already listed.` : p.notRead.noRoom > 0 ? 'Nothing can be added right now.' : 'No earlier prompts were found in the chats this app can read.')
  else {
    const span = p.oldest !== null && p.newest !== null ? ` from ${when(p.oldest)} to ${when(p.newest)}` : ''
    lines.push(`${plural(p.fresh, 'earlier prompt', 'earlier prompts')} found in ${plural(p.chats.length, 'chat', 'chats')}${span}.`)
    const shownChats = p.chats.slice(0, 8).map(c => `${c.agentName} ${c.count}`)
    if (shownChats.length > 0) lines.push(`By chat: ${shownChats.join(', ')}${p.chats.length > 8 ? ` and ${p.chats.length - 8} more` : ''}.`)
    if (p.already > 0) lines.push(`${plural(p.already, 'is', 'are')} already listed and will not be added again.`)
  }
  const nr = p.notRead
  if (nr.noRoom > 0) lines.push(`${plural(nr.noRoom, 'older prompt does', 'older prompts do')} not fit: a floor keeps only its newest ${MAX_PROMPTS_PER_FLOOR} prompts (${MAX_PROMPTS_TOTAL.toLocaleString('en-US')} in all), and an import never removes one to make room.`)
  if (nr.otherPc > 0) lines.push(`${plural(nr.otherPc, 'saved conversation is', 'saved conversations are')} on other PCs and cannot be read here.`)
  if (nr.otherEngine > 0) lines.push(`${plural(nr.otherEngine, 'saved conversation is', 'saved conversations are')} run by Codex or OpenCode and ${nr.otherEngine === 1 ? 'is' : 'are'} not read.`)
  if (nr.missing > 0) lines.push(`${plural(nr.missing, 'conversation has', 'conversations have')} no saved file on this machine.`)
  if (nr.partial > 0) lines.push(`${plural(nr.partial, 'file is', 'files are')} very long: only part of ${nr.partial === 1 ? 'it was' : 'them were'} read (the newest part, as far as the time allowed).`)
  return lines
}
export const IMPORT_WORDS = {
  button: "Import earlier prompts from this floor's chats",
  what: 'They go into Executed, marked imported, with no person and the status unknown.',
  done: (added: number) => (added === 0 ? 'Nothing was added.' : `${plural(added, 'earlier prompt was', 'earlier prompts were')} added to Executed.`),
} as const

