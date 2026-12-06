// F-335 (Akash's request, relayed by the Lead on 24 Nov 2026, his words: "we already have individual goals i want that to be in a reminder"): the rules of a goal REMINDER, pure so a test pins every
// one. A reminder is one person's own "tell me about this goal at this time", once or every day or every week. The goals are the CRM's and stay the CRM's: a reminder holds ONLY the goal's id, the
// time, the repeat and when it was made. It never holds a word of a goal (the page reads the title from the CRM, on the person's own sign-in, when it shows the reminder), so the file is safe to log
// the size of and to keep next to the app's other small files (goal-floors.json is the same kind of file).
//   - INDIVIDUAL: every reminder belongs to one person (the CRM id of whoever was signed in). The person is never taken from a body or a path; the store is asked for "this person's" only.
//   - Times are instants (an ISO time with Z or an offset). A repeat adds whole days (daily) or whole weeks (weekly) to the time the person chose, the ANCHOR, so snoozing one reminder for an hour
//     does not move tomorrow's. (No daylight-saving rule: the people of this app are in India, which has none.)
//   - A reminder is `waiting` until its time, `due` from its time until the person deals with it (done, or snoozed), and `done` (a once-only one that was dealt with; kept a week, then dropped).

import { GOAL_ID_RE } from './goal-floors.ts'

export const REMINDER_REPEATS = ['none', 'daily', 'weekly'] as const
export type ReminderRepeat = (typeof REMINDER_REPEATS)[number]
export const REPEAT_WORDS: Record<ReminderRepeat, string> = { none: 'Once', daily: 'Every day', weekly: 'Every week' }
const DAY_MS = 86_400_000
const PERIOD_MS: Record<ReminderRepeat, number> = { none: 0, daily: DAY_MS, weekly: 7 * DAY_MS }

/** An id the page made for a new reminder (so sending one twice makes it once): the shape tasks use. */
export const REMINDER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
/** A person's CRM id (a UUID). */
export const PERSON_ID_RE = /^[0-9a-fA-F-]{8,64}$/
export const MAX_PER_PERSON = 200
export const MAX_REMINDERS = 5000
/** A file bigger than this is not read at all (fail closed to "no reminders"). */
export const MAX_FILE_BYTES = 2_000_000
export const FILE_VERSION = 1
/** The furthest ahead a reminder may be set. */
export const MAX_AHEAD_MS = 2 * 365 * DAY_MS
/** A time up to this long ago is "now" (the page's clock and the hub's differ a little); older is refused. */
export const PAST_GRACE_MS = 5 * 60_000
/** A once-only reminder that was dealt with is kept this long (the page shows it under "Done"), then dropped. */
export const KEEP_DONE_MS = 7 * DAY_MS
export const SNOOZE_MIN_MINUTES = 1
export const SNOOZE_MAX_MINUTES = 7 * 24 * 60

/** As stored. `at` is when it is (next) due; `anchor` is the time the person chose, which a repeat counts from. */
export interface Reminder {
  id: string
  goalId: string
  at: string
  anchor: string
  repeat: ReminderRepeat
  createdAt: string
  /** When a once-only reminder was dealt with; null while it is open (a repeating one never gets one). */
  doneAt: string | null
}

export type ReminderState = 'waiting' | 'due' | 'done'

/** What the page is sent: no anchor, and the state worked out by the hub's clock. */
export interface ReminderWire {
  id: string
  goalId: string
  at: string
  repeat: ReminderRepeat
  createdAt: string
  doneAt: string | null
  state: ReminderState
}

/** GET /reminders. `now` is the hub's clock, so a page whose own clock is wrong can still say how far away a reminder is. */
export interface RemindersAnswer {
  reminders: ReminderWire[]
  now: string
}

export type ReminderWhy =
  | 'body'
  | 'goal'
  | 'time'
  | 'time-past'
  | 'time-far'
  | 'repeat'
  | 'id'
  | 'action'
  | 'minutes'
  | 'empty'
  | 'done'

/** Fixed sentences: what the person is told, whatever was sent (never an echo of it). */
export const REMINDER_WHY_WORDS: Record<ReminderWhy, string> = {
  body: 'That is not a reminder I can read.',
  goal: 'Pick a goal to be reminded about.',
  time: 'Pick a time for the reminder.',
  'time-past': 'That time has already passed.',
  'time-far': 'That is too far ahead: two years at most.',
  repeat: 'The repeat is once, every day or every week.',
  id: 'That reminder id is not valid.',
  action: 'That is not something a reminder can do.',
  minutes: `Snooze for ${SNOOZE_MIN_MINUTES} to ${SNOOZE_MAX_MINUTES} minutes.`,
  empty: 'Nothing to change: give a time, a repeat, or what to do with it.',
  done: 'That reminder is done already.',
}

const isoOk = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v))
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** A full ISO time with its zone: "2026-11-25T09:00:00Z", "...+05:30". A bare day or a time with no zone is refused (it would mean the hub's zone, not the person's). */
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/

export type Parsed<T> = { ok: true; v: T } | { ok: false; why: ReminderWhy }
const fail = (why: ReminderWhy): { ok: false; why: ReminderWhy } => ({ ok: false, why })

/** A time the person chose, as the instant it is (an ISO string in UTC), or why not. */
export function checkAt(v: unknown, now: number): Parsed<string> {
  if (typeof v !== 'string' || v.length > 40 || !ZONED.test(v)) return fail('time')
  const t = Date.parse(v)
  if (Number.isNaN(t)) return fail('time')
  if (t < now - PAST_GRACE_MS) return fail('time-past')
  if (t > now + MAX_AHEAD_MS) return fail('time-far')
  return { ok: true, v: new Date(t).toISOString() }
}

const checkRepeat = (v: unknown): Parsed<ReminderRepeat> => (typeof v === 'string' && (REMINDER_REPEATS as readonly string[]).includes(v) ? { ok: true, v: v as ReminderRepeat } : fail('repeat'))

export interface NewReminder {
  goalId: string
  at: string
  repeat: ReminderRepeat
  id?: string
}

/** The body of POST /reminders: exactly { goalId, at, repeat?, id? }. Any other key is refused (nothing odd is kept). */
export function parseNew(body: unknown, now: number): Parsed<NewReminder> {
  if (!isObject(body)) return fail('body')
  for (const k of Object.keys(body)) if (k !== 'goalId' && k !== 'at' && k !== 'repeat' && k !== 'id') return fail('body')
  if (typeof body.goalId !== 'string' || !GOAL_ID_RE.test(body.goalId)) return fail('goal')
  const at = checkAt(body.at, now)
  if (!at.ok) return at
  let repeat: ReminderRepeat = 'none'
  if (body.repeat !== undefined) {
    const r = checkRepeat(body.repeat)
    if (!r.ok) return r
    repeat = r.v
  }
  if (body.id !== undefined && (typeof body.id !== 'string' || !REMINDER_ID_RE.test(body.id))) return fail('id')
  return { ok: true, v: { goalId: body.goalId, at: at.v, repeat, ...(typeof body.id === 'string' ? { id: body.id } : {}) } }
}

export type ReminderPatch =
  | { kind: 'done' }
  | { kind: 'snooze'; minutes: number }
  | { kind: 'edit'; at?: string; repeat?: ReminderRepeat }

/**
 * The body of PATCH /reminders/:id: one of { action: 'done' }, { action: 'snooze', minutes }, or { at?, repeat? } (a change of time or repeat). Not a mix.
 */
export function parsePatch(body: unknown, now: number): Parsed<ReminderPatch> {
  if (!isObject(body)) return fail('body')
  const keys = Object.keys(body)
  if (!keys.length) return fail('empty')
  if ('action' in body) {
    if (body.action === 'done') return keys.length === 1 ? { ok: true, v: { kind: 'done' } } : fail('body')
    if (body.action === 'snooze') {
      if (keys.length !== 2 || !('minutes' in body)) return fail('minutes')
      const m = body.minutes
      if (typeof m !== 'number' || !Number.isInteger(m) || m < SNOOZE_MIN_MINUTES || m > SNOOZE_MAX_MINUTES) return fail('minutes')
      return { ok: true, v: { kind: 'snooze', minutes: m } }
    }
    return fail('action')
  }
  for (const k of keys) if (k !== 'at' && k !== 'repeat') return fail('body')
  const out: { kind: 'edit'; at?: string; repeat?: ReminderRepeat } = { kind: 'edit' }
  if (body.at !== undefined) {
    const at = checkAt(body.at, now)
    if (!at.ok) return at
    out.at = at.v
  }
  if (body.repeat !== undefined) {
    const r = checkRepeat(body.repeat)
    if (!r.ok) return r
    out.repeat = r.v
  }
  if (out.at === undefined && out.repeat === undefined) return fail('empty')
  return { ok: true, v: out }
}

export function stateOf(r: Pick<Reminder, 'at' | 'doneAt'>, now: number): ReminderState {
  if (r.doneAt !== null) return 'done'
  return Date.parse(r.at) <= now ? 'due' : 'waiting'
}

/** The first moment after `now` that the anchor's repeat lands on; null for a once-only reminder. Whole days or weeks from the anchor: it never drifts. */
export function nextOccurrence(anchor: string, repeat: ReminderRepeat, now: number): number | null {
  const period = PERIOD_MS[repeat]
  if (!period) return null
  const a = Date.parse(anchor)
  if (a > now) return a
  return a + (Math.floor((now - a) / period) + 1) * period
}

export const makeReminder = (v: NewReminder, id: string, now: number): Reminder => ({ id, goalId: v.goalId, at: v.at, anchor: v.at, repeat: v.repeat, createdAt: new Date(now).toISOString(), doneAt: null })

/**
 * Deals with a reminder: a once-only one is done; a repeating one moves to its next time (counted from its anchor, so a day or week missed is skipped, never replayed). A reminder that is done
 * already is a refusal.
 */
export function markDone(r: Reminder, now: number): Parsed<Reminder> {
  if (r.doneAt !== null) return fail('done')
  if (r.repeat === 'none') return { ok: true, v: { ...r, doneAt: new Date(now).toISOString() } }
  // After both now and the time it was set for, so ticking off one that is still waiting (or was snoozed ahead) skips that occurrence rather than leaving it where it was.
  const next = nextOccurrence(r.anchor, r.repeat, Math.max(now, Date.parse(r.at))) as number
  return { ok: true, v: { ...r, at: new Date(next).toISOString() } }
}

/** Not now: due again after `minutes`. The anchor stays, so a repeat is not moved. A done reminder is a refusal. */
export function snooze(r: Reminder, minutes: number, now: number): Parsed<Reminder> {
  if (r.doneAt !== null) return fail('done')
  return { ok: true, v: { ...r, at: new Date(now + minutes * 60_000).toISOString() } }
}

/** A change of time and/or repeat: the new time is the new anchor, and a reminder that was done is open again. */
export function edit(r: Reminder, p: { at?: string; repeat?: ReminderRepeat }): Reminder {
  return { ...r, ...(p.at !== undefined ? { at: p.at, anchor: p.at } : {}), ...(p.repeat !== undefined ? { repeat: p.repeat } : {}), doneAt: p.at !== undefined ? null : r.doneAt }
}

export function applyPatch(r: Reminder, p: ReminderPatch, now: number): Parsed<Reminder> {
  if (p.kind === 'done') return markDone(r, now)
  if (p.kind === 'snooze') return snooze(r, p.minutes, now)
  return { ok: true, v: edit(r, p) }
}

export function toWire(r: Reminder, now: number): ReminderWire {
  return { id: r.id, goalId: r.goalId, at: r.at, repeat: r.repeat, createdAt: r.createdAt, doneAt: r.doneAt, state: stateOf(r, now) }
}

/** Drops the once-only reminders that were dealt with more than a week ago. */
export const pruneDone = (list: readonly Reminder[], now: number): Reminder[] => list.filter(r => r.doneAt === null || Date.parse(r.doneAt) > now - KEEP_DONE_MS)

/** Due first (the oldest time first), then what is waiting (the soonest first), then the done ones (the latest first). */
export function sortReminders<T extends Pick<ReminderWire, 'state' | 'at' | 'doneAt'>>(list: readonly T[]): T[] {
  const rank = { due: 0, waiting: 1, done: 2 } as const
  return [...list].sort((a, b) => rank[a.state] - rank[b.state] || (a.state === 'done' ? Date.parse(b.doneAt ?? b.at) - Date.parse(a.doneAt ?? a.at) : Date.parse(a.at) - Date.parse(b.at)))
}

export interface RemindersFile {
  version: typeof FILE_VERSION
  /** Person id -> that person's reminders. */
  people: Record<string, Reminder[]>
}
export const emptyReminders = (): RemindersFile => ({ version: FILE_VERSION, people: {} })

/**
 * What a file says. Tolerant on purpose, as goal-floors.json is: a missing, empty, oversize, torn, odd or wrong-version file is "no reminders" (never a crash, never a guess), and a reminder that is
 * not exactly well formed is dropped, so a file made by hand or by a newer build cannot put a word of text into the app's view. Any extra key (a title) does not survive.
 */
export function parseReminders(text: unknown): RemindersFile {
  const out = emptyReminders()
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_FILE_BYTES) return out
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return out
  }
  if (!isObject(raw) || raw.version !== FILE_VERSION || !isObject(raw.people)) return out
  let total = 0
  for (const [person, list] of Object.entries(raw.people)) {
    if (!PERSON_ID_RE.test(person) || !Array.isArray(list)) continue
    const kept: Reminder[] = []
    for (const v of list) {
      if (total >= MAX_REMINDERS || kept.length >= MAX_PER_PERSON) break
      if (!isObject(v) || typeof v.id !== 'string' || !REMINDER_ID_RE.test(v.id) || typeof v.goalId !== 'string' || !GOAL_ID_RE.test(v.goalId)) continue
      if (!isoOk(v.at) || !isoOk(v.anchor) || !isoOk(v.createdAt) || typeof v.repeat !== 'string' || !(REMINDER_REPEATS as readonly string[]).includes(v.repeat)) continue
      if (v.doneAt !== null && !isoOk(v.doneAt)) continue
      if (kept.some(k => k.id === v.id)) continue
      kept.push({ id: v.id, goalId: v.goalId, at: v.at, anchor: v.anchor, repeat: v.repeat as ReminderRepeat, createdAt: v.createdAt, doneAt: v.doneAt as string | null })
      total++
    }
    if (kept.length) out.people[person] = kept
  }
  return out
}

export const serializeReminders = (file: RemindersFile): string => `${JSON.stringify({ version: FILE_VERSION, people: file.people })}\n`

/** "In 20 min", "In 3 h", "Tomorrow 9:00" style words are the page's (they need the person's own zone); this is the plain count the Assistant and the logs use. */
export function dueCount(list: readonly ReminderWire[]): number {
  return list.filter(r => r.state === 'due').length
}
