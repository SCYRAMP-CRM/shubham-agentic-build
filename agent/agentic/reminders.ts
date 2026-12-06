import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  MAX_FILE_BYTES,
  MAX_PER_PERSON,
  MAX_REMINDERS,
  PERSON_ID_RE,
  REMINDER_ID_RE,
  REMINDER_WHY_WORDS,
  applyPatch,
  makeReminder,
  parseNew,
  parsePatch,
  parseReminders,
  pruneDone,
  serializeReminders,
  sortReminders,
  toWire,
  type Reminder,
  type ReminderWhy,
  type ReminderWire,
  type RemindersAnswer,
  type RemindersFile,
} from '../../shared/reminders.ts'
import { apiError } from '../api.ts'
import { writeAtomic } from '../config.ts'
import type { Logger } from '../log.ts'

// F-335 (Akash's request, relayed by the Lead on 24 Nov 2026: "we already have individual goals i want that to be in a reminder"): the goal reminders, one person's own, kept in the app's own small
// file next to its other state (reminders.json), written whole to a temp name and renamed. The rules (what a reminder may hold, the repeat, the caps) are shared/reminders.ts. The file holds goal ids,
// times and the person's CRM id, NEVER a title or any word of a goal, and nothing here logs one; the CRM is never called and never written. A missing, odd or oversize file is "no reminders".
//   - INDIVIDUAL: every call names the person (the caller's CRM id, taken by the route from the signed-in session, never from a body or a path). A reminder id is looked up among THAT person's reminders
//     only, so another person's id is "no such reminder" (404), the same answer as an id that never existed.
//   - There is no timer. A reminder is due when its time has come; the hub's clock says so in every answer (`state`), and a page that is open asks again about every half minute.

export const REMINDERS_FILE = 'reminders.json'

export interface Reminders {
  /** This person's reminders, sorted, with the hub's clock. */
  list(personId: string): RemindersAnswer
  /** Makes a reminder. With an id the person already has (or the same goal, time and repeat while it is open), the reminder that is there comes back and nothing is added (`created: false`). */
  add(personId: string, body: unknown): { reminder: ReminderWire; created: boolean }
  /** Done, snooze, or a new time/repeat. 404 for an id this person does not have. */
  patch(personId: string, id: string, body: unknown): ReminderWire
  /** Takes the reminder away altogether. 404 for an id this person does not have. */
  remove(personId: string, id: string): void
}

const refuse = (status: number, why: ReminderWhy) => Object.assign(apiError(status, REMINDER_WHY_WORDS[why]), { code: `reminder-${why}` })

export function createReminders(o: { dir: string; log?: Pick<Logger, 'info' | 'warn'>; now?: () => number }): Reminders {
  const file = path.join(o.dir, REMINDERS_FILE)
  const now = o.now ?? Date.now

  function read(): RemindersFile {
    try {
      if (statSync(file).size > MAX_FILE_BYTES) return parseReminders(null)
      return parseReminders(readFileSync(file, 'utf8'))
    } catch {
      return parseReminders(null)
    }
  }

  function write(f: RemindersFile) {
    try {
      writeAtomic(file, serializeReminders(f))
    } catch {
      o.log?.warn('reminders not saved (write failed)')
      throw Object.assign(apiError(503, 'The reminder could not be saved.'), { code: 'reminder-write' })
    }
  }

  const person = (id: unknown): string => {
    if (typeof id !== 'string' || !PERSON_ID_RE.test(id)) throw Object.assign(apiError(403, 'Sign in to use reminders.'), { code: 'reminder-person' })
    return id
  }

  /** The file with this person's list replaced (an empty list removes the person), and the done ones of a week ago dropped. */
  function with_(f: RemindersFile, p: string, list: Reminder[]): RemindersFile {
    const people = { ...f.people }
    const kept = pruneDone(list, now())
    if (kept.length) people[p] = kept
    else delete people[p]
    return { ...f, people }
  }

  return {
    list(personId) {
      const p = person(personId)
      const t = now()
      return { reminders: sortReminders((read().people[p] ?? []).map(r => toWire(r, t))), now: new Date(t).toISOString() }
    },

    add(personId, body) {
      const p = person(personId)
      const t = now()
      const parsed = parseNew(body, t)
      if (!parsed.ok) throw refuse(400, parsed.why)
      const f = read()
      const mine = f.people[p] ?? []
      const same = mine.find(r => (parsed.v.id !== undefined && r.id === parsed.v.id) || (r.doneAt === null && r.goalId === parsed.v.goalId && r.at === parsed.v.at && r.repeat === parsed.v.repeat))
      if (same) return { reminder: toWire(same, t), created: false }
      if (mine.length >= MAX_PER_PERSON) throw Object.assign(apiError(409, `You have ${MAX_PER_PERSON} reminders already: remove some first.`), { code: 'reminder-full' })
      if (Object.values(f.people).reduce((n, l) => n + l.length, 0) >= MAX_REMINDERS) throw Object.assign(apiError(409, 'There are too many reminders in this app already.'), { code: 'reminder-full' })
      const id = parsed.v.id ?? randomUUID()
      if (!REMINDER_ID_RE.test(id)) throw refuse(400, 'id')
      const made = makeReminder(parsed.v, id, t)
      write(with_(f, p, [...mine, made]))
      o.log?.info(`reminder added: person ${p.slice(0, 8)}, goal ${made.goalId}`)
      return { reminder: toWire(made, t), created: true }
    },

    patch(personId, id, body) {
      const p = person(personId)
      const t = now()
      const f = read()
      const mine = f.people[p] ?? []
      const at = mine.findIndex(r => r.id === id)
      if (at < 0) throw Object.assign(apiError(404, 'No such reminder.'), { code: 'reminder-none' })
      const parsed = parsePatch(body, t)
      if (!parsed.ok) throw refuse(400, parsed.why)
      const next = applyPatch(mine[at], parsed.v, t)
      if (!next.ok) throw refuse(409, next.why)
      write(with_(f, p, mine.map((r, i) => (i === at ? next.v : r))))
      return toWire(next.v, t)
    },

    remove(personId, id) {
      const p = person(personId)
      const f = read()
      const mine = f.people[p] ?? []
      if (!mine.some(r => r.id === id)) throw Object.assign(apiError(404, 'No such reminder.'), { code: 'reminder-none' })
      write(with_(f, p, mine.filter(r => r.id !== id)))
    },
  }
}
