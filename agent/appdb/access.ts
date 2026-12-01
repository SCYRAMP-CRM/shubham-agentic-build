import { isAgentId, isChatId, isHumanId, type AgentId, type ChatId, type HumanId } from './ids.ts'

// TRIAD step 1: THE ONE ACCESS FUNCTION. Every read of the app's database that returns what a person, an agent or a run said will go through `mayRead` / `readable` (steps 6 and 7 call it; since step 2 the agent record's list does, and its tests).
// The server, never the model, says who is asking: `asker` is made by the hub from the signed-in person, the chat's own key, or the run's own start; nothing a chat sends can name another asker.
//
// DEFAULT DENY, in two stages, both must say yes:
//   1. the MEMORY gate (rules.mayReadMemoryOf): may this asker read the memory that this row belongs to at all (an agent's, a template's, a human's)? The hub feeds it from its access settings.
//   2. the AUDIENCE gate: the row's own audience (the same shape as the database's `audience` type) names the asker: the owners (and the asker is an owner), the asker's id, the asker's chat, or "readers of the memory's owner"
//      (decision 10 b: whoever passed stage 1).
// A row with NO audience, an empty one, or one that is not valid is read by NOBODY, owners included: capture (step 6) writes `owners: true` on every row it makes, and that is how owners read everything.
// A restriction label (decision 15) will only ever NARROW this: it is not here yet (step 6), and nothing in this file can widen a row's audience.
// A run with nobody typing (a timer, an event) is the asker `system`, read as the OWNERS (decision 21, default c). The other two positions of that switch are made by the hub choosing a human or an agent
// asker for the run before it calls here; this file has one rule, not three.

export type Asker =
  | { kind: 'human'; id: HumanId }
  | { kind: 'agent'; id: AgentId; chat?: ChatId }
  | { kind: 'system'; why: 'timer' | 'event' | 'job' }

/** Who may read a row (the database's `audience`). Every key is optional; an empty object is nobody. */
export interface Audience {
  owners?: boolean
  humans?: HumanId[]
  agents?: AgentId[]
  chats?: ChatId[]
  readers_of_owner?: boolean
}

export interface Rules {
  /** Is this human an owner of the app (the first owner or a second owner)? The hub's own records answer. */
  isOwner(human: HumanId): boolean
  /** Stage 1: may this asker read the memory of `memoryOwner` (an agent, a template or a human id)? */
  mayReadMemoryOf(asker: Asker, memoryOwner: string): boolean
}

/** What a row has to say about who may read it: the memory it belongs to and its audience (as stored: any json; it is checked here). */
export interface Readable {
  ownerId: string
  audience: unknown
}

const KEYS = new Set(['owners', 'readers_of_owner', 'humans', 'agents', 'chats'])
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const idsOf = <T extends string>(v: unknown, ok: (x: unknown) => x is T): T[] | null => (Array.isArray(v) && v.every(ok) ? (v as T[]) : null)

/** The audience, or null when it is not one (an unknown key, a wrong type, an id of the wrong kind): the database's own `audience_ok`, in code. */
export function parseAudience(raw: unknown): Audience | null {
  if (!isObject(raw)) return null
  const out: Audience = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!KEYS.has(k)) return null
    if (k === 'owners' || k === 'readers_of_owner') {
      if (typeof v !== 'boolean') return null
      out[k] = v
    } else if (k === 'humans') {
      const ids = idsOf(v, isHumanId)
      if (!ids) return null
      out.humans = ids
    } else if (k === 'agents') {
      const ids = idsOf(v, isAgentId)
      if (!ids) return null
      out.agents = ids
    } else {
      const ids = idsOf(v, isChatId)
      if (!ids) return null
      out.chats = ids
    }
  }
  return out
}

/** Stage 2: does the audience name this asker? (Stage 1 has said yes already, for `readers_of_owner`.) */
function audienceAllows(asker: Asker, a: Audience, rules: Rules): boolean {
  if (a.readers_of_owner === true) return true
  switch (asker.kind) {
    case 'human':
      return a.humans?.includes(asker.id) === true || (a.owners === true && rules.isOwner(asker.id))
    case 'agent':
      return a.agents?.includes(asker.id) === true || (asker.chat !== undefined && a.chats?.includes(asker.chat) === true)
    case 'system':
      return a.owners === true
  }
}

/** May this asker read this row? Anything unexpected, including an exception in the rules, is "no". */
export function mayRead(asker: Asker, row: Readable, rules: Rules): boolean {
  try {
    if (!isObject(asker)) return false
    if (asker.kind === 'human' && !isHumanId(asker.id)) return false
    if (asker.kind === 'agent' && (!isAgentId(asker.id) || (asker.chat !== undefined && !isChatId(asker.chat)))) return false
    if (asker.kind !== 'human' && asker.kind !== 'agent' && asker.kind !== 'system') return false
    const audience = parseAudience(row.audience)
    if (!audience || Object.keys(audience).length === 0) return false
    if (rules.mayReadMemoryOf(asker, row.ownerId) !== true) return false
    return audienceAllows(asker, audience, rules)
  } catch {
    return false
  }
}

export interface ReadableRows<T> {
  rows: T[]
  /** How many were left out (for the read log: counts, never words). */
  denied: number
}

/** The rows this asker may read, and how many it may not. An asker that is not understood reads nothing. */
export function readable<T extends Readable>(asker: Asker, rows: readonly T[], rules: Rules): ReadableRows<T> {
  const out = rows.filter(r => mayRead(asker, r, rules))
  return { rows: out, denied: rows.length - out.length }
}
