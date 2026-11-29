import type { Member } from './goals.ts'
import { NAME_MAX, cleanDisplay } from './named-agents.ts'

// F-383 step H1 (Shubham, 29 Nov 2026: "now till the can you plan and humans switcher here so we can access each human using tabs"): the list of humans on the Human tab of "Agents (Shubham)". A human is a CRM USER only:
// the list is the CRM's members (the same read the Goals page makes, src/goals/api.ts fetchMembers), NOTHING stored or copied. Pure: the members go in, the rows come out. The signed-in person is FIRST (a default,
// he can pick another), then the rest in the order the CRM gave them. A row is an id and a name, nothing else.

/** What the list shows of a person: their CRM id (it is the address's ?human=) and the name. */
export interface HumanRow {
  id: string
  name: string
}

/**
 * The name on a row: the CRM's full name, else the user name, else a plain word (a member with neither is still a person). It is CLEANED to be drawn (Agent 14's N1): the CRM's words are another's, and a name with a direction
 * mark or a zero-width character could reverse or hide letters in a row and make two people look the same. The cleaning is F-374's rule of what is hidden (shared/named-agents.ts cleanDisplay: control, format, bidi, zero-width, separators
 * are taken out, spaces made one, the name cut at NAME_MAX characters), so there is one definition of it; a name with nothing left is the next one, and at last "Unnamed". The id, not the name, is who they are.
 */
export const humanName = (m: Pick<Member, 'fullName' | 'username'>): string => cleanDisplay(m.fullName, NAME_MAX) || cleanDisplay(m.username, NAME_MAX) || 'Unnamed'

/**
 * The rows: a member with no id is not a row (nothing to open it by), a person listed twice is one row (the first), the signed-in person (`meId`, compared without regard to case) comes first, the rest keep the CRM's
 * order. `members` is whatever the CRM answered: anything that is not an object is left out.
 */
export function humanRows(members: readonly unknown[], meId: string | null): HumanRow[] {
  const seen = new Set<string>()
  const rows: HumanRow[] = []
  for (const raw of members) {
    if (typeof raw !== 'object' || raw === null) continue
    const m = raw as Partial<Member>
    if (typeof m.userId !== 'string' || m.userId.trim() === '') continue
    const key = m.userId.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({ id: m.userId, name: humanName({ fullName: m.fullName ?? '', username: m.username ?? '' }) })
  }
  const me = meId === null ? -1 : rows.findIndex(r => r.id.toLowerCase() === meId.toLowerCase())
  return me > 0 ? [rows[me], ...rows.slice(0, me), ...rows.slice(me + 1)] : rows
}

/** The most of the CRM's own words that is shown (Agent 14's N3): more is cut with an ellipsis. */
export const PROBLEM_MAX = 200

/**
 * The plain sentence for a members read that did not work, by what went wrong: the CRM is not signed in here, the CRM did not allow it, or anything else (the CRM's own words, cleaned and cut at PROBLEM_MAX, or the one below).
 * 'refused' (Agent 14's N2) is ANY 403: the hub's own refusal of a person who has neither the CRM page nor Goals, and the CRM's refusal of a person who has the CRM page open, look the same to the page, so the sentence is true for
 * both and says nothing of who may.
 */
export function humansProblem(kind: 'signin' | 'refused' | 'other', message: string | null): string {
  if (kind === 'signin') return 'The CRM is not signed in here, so its people cannot be listed. Sign in from the CRM page, then come back.'
  if (kind === 'refused') return 'The CRM did not allow this list.'
  return cleanDisplay(message, PROBLEM_MAX) || 'The people could not be read from the CRM.'
}

/** How soon the list is asked for again when the person comes back to the tab (Agent 14's N4): not within this many milliseconds of the last ask. Opening the Human tab, and a change of person, always ask. */
export const READ_AGAIN_MS = 30_000

/** Whether the list is due when the tab is shown again: never asked yet (0), or asked at least READ_AGAIN_MS ago. A clock that went back counts as due. */
export const readDue = (lastAskedAt: number, now: number): boolean => lastAskedAt === 0 || now < lastAskedAt || now - lastAskedAt >= READ_AGAIN_MS
