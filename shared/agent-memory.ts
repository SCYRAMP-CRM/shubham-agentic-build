// F-337 (Akash's request, relayed by the Lead on 24 Nov 2026, his words: "use Crew AI as a reference to build this for Agents task and memory building"; the Lead's list: "agent memory (working, lessons,
// people)", "Memory from WhatsApp chats must respect assigned-chats-only access. Owners can view, edit and delete memory. Store no secrets."; Shubham's: a page of his own, "Shubham Memory", set apart by a
// separator): the rules of AGENT MEMORY, pure so a test pins every one. CrewAI is a reference only: its ideas (one memory with a scope per agent, recall ranked by how well it matches, how recent it is and how
// important it is, and a new memory that is nearly an old one UPDATES it instead of piling up) are written here in TypeScript; CrewAI is not used, no model and no embeddings run, and no Python.
//
//   working   what an agent holds for the job it is on now. Private to that agent. Expires after a week.
//   lessons   what worked and what did not, kept for every agent. A rejected task leaves one.
//   people    what is known about a person the agents deal with (a customer, a colleague). Kept for every agent.
//
// Rules the Lead gave, each pinned: NO SECRETS (a text that looks like a password or a key is refused, never stored, never echoed); OWNERS view, edit and delete (agents add and recall only); memory that came
// from a WhatsApp chat is visible only to an owner or to a person that chat is ASSIGNED to (the assignment does not exist yet, so it fails closed: owners only, until it does).

import { whichSecret } from './codebase-accounts.ts'
import { REF_ID_RE, TASK_ID_RE, sameRef, type AgentRef } from './agent-tasks.ts'

export const MEMORY_KINDS = ['working', 'lessons', 'people'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]
export const KIND_WORDS: Record<MemoryKind, string> = { working: 'Working', lessons: 'Lessons', people: 'People' }
export const KIND_BLURBS: Record<MemoryKind, string> = {
  working: 'What an agent is holding for the job it is on now. Private to that agent; it expires after a week.',
  lessons: 'What worked and what did not, for every agent. A task that is sent back leaves one.',
  people: 'What is known about a person the agents deal with, for every agent.',
}

export const TEXT_MAX = 1000
export const ABOUT_MAX = 80
export const TAGS_MAX = 5
export const TAG_MAX = 24
export const MEMORIES_MAX = 2000
export const WORKING_TTL_MS = 7 * 86_400_000
export const RECALL_DEFAULT = 8
export const RECALL_MAX = 25
/** A new memory this much like an old one (same kind, same agent for working, same person for people) UPDATES it. */
export const MERGE_AT = 0.8
export const MAX_FILE_BYTES = 3_000_000
export const FILE_VERSION = 1

export type SourceKind = 'agent' | 'owner' | 'task' | 'whatsapp'
export interface MemorySource {
  kind: SourceKind
  /** Who or what made it, in words: "Lead on Final", "Shubham Bhole", "the check". */
  by: string
  /** A task id for `task`, a WhatsApp chat id for `whatsapp`; null otherwise. */
  ref: string | null
}

export interface Memory {
  id: string
  kind: MemoryKind
  text: string
  /** 1 (minor) to 5 (always remember). */
  importance: number
  /** For `people`: who it is about, in words (at most 80). Null for the rest. */
  about: string | null
  tags: string[]
  /** `working` only: the agent that holds it. */
  agent: AgentRef | null
  source: MemorySource
  createdAt: string
  updatedAt: string
  /** `working` only: when it is forgotten. */
  expiresAt: string | null
}

export type MemoryWhy = 'body' | 'kind' | 'text' | 'importance' | 'about' | 'tags' | 'secret' | 'id' | 'empty' | 'full' | 'source'

/** Fixed sentences: what the person or the agent is told, whatever was sent. The secret sentence never says what it found. */
export const MEMORY_WHY_WORDS: Record<MemoryWhy, string> = {
  body: 'That is not a memory I can read.',
  kind: 'A memory is working, lessons or people.',
  text: `Say what to remember, in up to ${TEXT_MAX} characters.`,
  importance: 'Importance is a whole number from 1 to 5.',
  about: `Who it is about, in up to ${ABOUT_MAX} characters (people only).`,
  tags: `Up to ${TAGS_MAX} tags, each up to ${TAG_MAX} letters, digits or dashes.`,
  secret: 'That looks like a password or a key. Nothing was saved: memory keeps what was learned, never a secret.',
  id: 'That memory id is not valid.',
  empty: 'Nothing to change.',
  full: `There are ${MEMORIES_MAX} memories already: delete some first.`,
  source: 'That memory has no valid source.',
}

export type Parsed<T> = { ok: true; v: T } | { ok: false; why: MemoryWhy }
const fail = (why: MemoryWhy): { ok: false; why: MemoryWhy } => ({ ok: false, why })
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isoOk = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v))
export const MEMORY_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
/** A WhatsApp chat's id as the app names it: letters, digits and a few marks. */
export const CHAT_REF_RE = /^[A-Za-z0-9@._:+-]{1,120}$/

/** Whether any part of the text looks like a password or a key (the shapes of shared/codebase-accounts.ts; the bare words "password" or "token" in a sentence are fine). */
export const holdsSecret = (...parts: (string | null | undefined)[]): boolean => parts.some(p => typeof p === 'string' && p !== '' && whichSecret(p) !== null)

function words(v: unknown, max: number, why: MemoryWhy, required: boolean): Parsed<string | null> {
  if (v === undefined || v === null) return required ? fail(why) : { ok: true, v: null }
  if (typeof v !== 'string') return fail(why)
  const t = v.replace(/\r\n?/g, '\n').trim()
  if (!t) return required ? fail(why) : { ok: true, v: null }
  if (t.length > max) return fail(why)
  return { ok: true, v: t }
}

function tagsOf(v: unknown): Parsed<string[]> {
  if (v === undefined) return { ok: true, v: [] }
  if (!Array.isArray(v) || v.length > TAGS_MAX) return fail('tags')
  const out: string[] = []
  for (const x of v) {
    if (typeof x !== 'string') return fail('tags')
    const t = x.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(t) || t.length > TAG_MAX) return fail('tags')
    if (!out.includes(t)) out.push(t)
  }
  return { ok: true, v: out }
}

export interface NewMemory {
  kind: MemoryKind
  text: string
  importance: number
  about: string | null
  tags: string[]
}

/** The body of a new memory: exactly { kind, text, importance?, about?, tags? }. `about` only for people. A secret anywhere is refused. */
export function parseNew(body: unknown): Parsed<NewMemory> {
  if (!isObject(body)) return fail('body')
  for (const k of Object.keys(body)) if (k !== 'kind' && k !== 'text' && k !== 'importance' && k !== 'about' && k !== 'tags') return fail('body')
  if (typeof body.kind !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(body.kind)) return fail('kind')
  const kind = body.kind as MemoryKind
  const text = words(body.text, TEXT_MAX, 'text', true)
  if (!text.ok) return text as Parsed<never>
  let importance = 3
  if (body.importance !== undefined) {
    if (typeof body.importance !== 'number' || !Number.isInteger(body.importance) || body.importance < 1 || body.importance > 5) return fail('importance')
    importance = body.importance
  }
  const about = words(body.about, ABOUT_MAX, 'about', false)
  if (!about.ok) return about as Parsed<never>
  if (about.v !== null && kind !== 'people') return fail('about')
  const tags = tagsOf(body.tags)
  if (!tags.ok) return tags
  if (holdsSecret(text.v, about.v, ...tags.v)) return fail('secret')
  return { ok: true, v: { kind, text: text.v as string, importance, about: about.v, tags: tags.v } }
}

export interface MemoryPatch {
  kind?: MemoryKind
  text?: string
  importance?: number
  about?: string | null
  tags?: string[]
}

/** The body of PATCH /agent-memory/:id (the owners): any of { kind, text, importance, about, tags }; at least one. */
export function parsePatch(body: unknown): Parsed<MemoryPatch> {
  if (!isObject(body)) return fail('body')
  const keys = Object.keys(body)
  if (!keys.length) return fail('empty')
  const out: MemoryPatch = {}
  for (const k of keys) {
    if (k === 'kind') {
      if (typeof body.kind !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(body.kind)) return fail('kind')
      out.kind = body.kind as MemoryKind
    } else if (k === 'text') {
      const t = words(body.text, TEXT_MAX, 'text', true)
      if (!t.ok) return t as Parsed<never>
      out.text = t.v as string
    } else if (k === 'importance') {
      if (typeof body.importance !== 'number' || !Number.isInteger(body.importance) || body.importance < 1 || body.importance > 5) return fail('importance')
      out.importance = body.importance
    } else if (k === 'about') {
      const a = words(body.about, ABOUT_MAX, 'about', false)
      if (!a.ok) return a as Parsed<never>
      out.about = a.v
    } else if (k === 'tags') {
      const t = tagsOf(body.tags)
      if (!t.ok) return t
      out.tags = t.v
    } else return fail('body')
  }
  if (holdsSecret(out.text, out.about ?? null, ...(out.tags ?? []))) return fail('secret')
  return { ok: true, v: out }
}

export function sourceOk(s: unknown): s is MemorySource {
  if (!isObject(s) || (s.kind !== 'agent' && s.kind !== 'owner' && s.kind !== 'task' && s.kind !== 'whatsapp') || typeof s.by !== 'string' || s.by.length > 80) return false
  if (s.kind === 'task') return typeof s.ref === 'string' && TASK_ID_RE.test(s.ref)
  if (s.kind === 'whatsapp') return typeof s.ref === 'string' && CHAT_REF_RE.test(s.ref)
  return s.ref === null
}

export function makeMemory(v: NewMemory, id: string, source: MemorySource, agent: AgentRef | null, now: number): Memory {
  const at = new Date(now).toISOString()
  return { id, kind: v.kind, text: v.text, importance: v.importance, about: v.kind === 'people' ? v.about : null, tags: v.tags, agent: v.kind === 'working' ? agent : null, source, createdAt: at, updatedAt: at, expiresAt: v.kind === 'working' ? new Date(now + WORKING_TTL_MS).toISOString() : null }
}

/** An owner's change. Moving a memory to working needs an agent to hold it (kept if it has one, else refused); out of working it is shared and does not expire; `about` only stays on people. */
export function applyPatch(m: Memory, p: MemoryPatch, now: number): Parsed<Memory> {
  const kind = p.kind ?? m.kind
  if (kind === 'working' && m.agent === null) return fail('kind')
  const about = kind === 'people' ? (p.about !== undefined ? p.about : m.about) : null
  const at = new Date(now).toISOString()
  return {
    ok: true,
    v: {
      ...m,
      kind,
      text: p.text ?? m.text,
      importance: p.importance ?? m.importance,
      about,
      tags: p.tags ?? m.tags,
      agent: kind === 'working' ? m.agent : null,
      updatedAt: at,
      expiresAt: kind === 'working' ? (m.kind === 'working' ? m.expiresAt : new Date(now + WORKING_TTL_MS).toISOString()) : null,
    },
  }
}

/** Working memory that has expired is forgotten. */
export const pruneExpired = (list: readonly Memory[], now: number): Memory[] => list.filter(m => m.expiresAt === null || Date.parse(m.expiresAt) > now)

// --- who may see a memory ------------------------------------------------------------------------------------------------------------------------------------------

/** Who is looking: an owner (the page, `agent` null: everything), an agent of an owner's chat (`agent` set: its own working memory and everything shared), or a person (not an owner). */
export interface Viewer {
  owner: boolean
  personId: string | null
  agent: AgentRef | null
}
/** Whether a person may see a WhatsApp chat. THERE IS NO ASSIGNMENT YET (Phase 1 of the WhatsApp plan is parked), so the default says no to everyone: fail closed. */
export type ChatAccess = (personId: string, chatRef: string) => boolean
export const NO_CHAT_ACCESS: ChatAccess = () => false

/**
 * The rules, in this order: a memory from a WhatsApp chat is seen only by an owner or by a person that chat is assigned to (so for now only an owner); any other memory is for the owners (the page) and for
 * the agents of their chats; an agent sees its OWN working memory and nobody else's.
 */
export function canSee(m: Memory, v: Viewer, access: ChatAccess = NO_CHAT_ACCESS): boolean {
  if (m.source.kind === 'whatsapp') {
    if (!v.owner && !(v.personId !== null && m.source.ref !== null && access(v.personId, m.source.ref))) return false
  } else if (!v.owner) return false
  if (m.kind === 'working' && v.agent !== null) return sameRef(m.agent, v.agent)
  return true
}

// --- recall: CrewAI's three signals ----------------------------------------------------------------------------------------------------------------------------

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'it', 'at', 'by', 'be', 'as', 'with', 'that', 'this', 'was', 'are', 'from', 'not', 'but', 'has', 'had', 'have', 'you', 'we', 'they', 'he', 'she', 'his', 'her', 'its', 'our', 'their'])
export const tokens = (s: string): string[] => [...new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 2 && !STOP.has(t)))]

const HALF_LIFE_DAYS: Record<MemoryKind, number> = { working: 2, lessons: 30, people: 90 }

/** How well the query's words are found in the memory: each whole word 1, a word of 4+ letters that a memory word starts with 0.5; the share of the query, 0 to 1. */
export function similarity(query: readonly string[], m: Pick<Memory, 'text' | 'about' | 'tags'>): { sim: number; hits: string[] } {
  if (!query.length) return { sim: 0, hits: [] }
  const doc = new Set(tokens(`${m.text} ${m.about ?? ''} ${m.tags.join(' ')}`))
  let score = 0
  const hits: string[] = []
  for (const q of query) {
    if (doc.has(q)) {
      score += 1
      hits.push(q)
    } else if (q.length >= 4 && [...doc].some(d => d.startsWith(q) || (d.length >= 4 && q.startsWith(d)))) {
      score += 0.5
      hits.push(q)
    }
  }
  return { sim: score / query.length, hits }
}

export const recency = (m: Pick<Memory, 'kind' | 'updatedAt'>, now: number): number => 0.5 ** (Math.max(0, now - Date.parse(m.updatedAt)) / 86_400_000 / HALF_LIFE_DAYS[m.kind])

export interface Ranked {
  memory: Memory
  score: number
  reasons: string[]
}

/** The memories that match, best first: 0.5 how well it matches + 0.2 how recent + 0.3 how important (with no query: 0.4 recent + 0.6 important). With a query a memory that matches nothing is left out. */
export function rank(list: readonly Memory[], query: string, now: number, o: { kind?: MemoryKind; limit?: number; cap?: number } = {}): Ranked[] {
  const q = tokens(query)
  const out: Ranked[] = []
  for (const m of list) {
    if (o.kind && m.kind !== o.kind) continue
    const { sim, hits } = similarity(q, m)
    if (q.length && sim === 0) continue
    const rec = recency(m, now)
    const imp = m.importance / 5
    const score = q.length ? 0.5 * sim + 0.2 * rec + 0.3 * imp : 0.4 * rec + 0.6 * imp
    const reasons: string[] = []
    if (hits.length) reasons.push(`matches: ${hits.slice(0, 3).join(', ')}`)
    if (rec > 0.6) reasons.push('recent')
    if (m.importance >= 4) reasons.push('important')
    out.push({ memory: m, score: Math.round(score * 1000) / 1000, reasons })
  }
  out.sort((a, b) => b.score - a.score || Date.parse(b.memory.updatedAt) - Date.parse(a.memory.updatedAt))
  const limit = Math.max(1, Math.min(Math.floor(o.limit ?? RECALL_DEFAULT), o.cap ?? RECALL_MAX))
  return out.slice(0, limit)
}

/** How alike two texts are, 0 to 1: the words they share over the words either has. */
export function likeness(a: string, b: string): number {
  const x = new Set(tokens(a))
  const y = new Set(tokens(b))
  if (!x.size || !y.size) return 0
  let both = 0
  for (const t of x) if (y.has(t)) both++
  return both / (x.size + y.size - both)
}

/** CrewAI's consolidation: the memory a new one nearly repeats (same kind; for working the same agent; for people the same person), or null. */
export function findSimilar(list: readonly Memory[], v: NewMemory, agent: AgentRef | null): Memory | null {
  let best: Memory | null = null
  let top = MERGE_AT
  for (const m of list) {
    if (m.kind !== v.kind) continue
    if (v.kind === 'working' && !sameRef(m.agent, agent)) continue
    if (v.kind === 'people' && (m.about ?? '').toLowerCase() !== (v.about ?? '').toLowerCase()) continue
    const l = likeness(m.text, v.text)
    if (l >= top) {
      best = m
      top = l
    }
  }
  return best
}

/** The memory after a repeat of it: the newer words, the higher importance, the tags of both, kept fresh. */
export function merge(m: Memory, v: NewMemory, now: number): Memory {
  return { ...m, text: v.text, importance: Math.max(m.importance, v.importance), tags: [...new Set([...m.tags, ...v.tags])].slice(0, TAGS_MAX), updatedAt: new Date(now).toISOString(), expiresAt: m.kind === 'working' ? new Date(now + WORKING_TTL_MS).toISOString() : null }
}

/** What a task that is sent back leaves as a lesson (null when the words look like a secret: nothing is kept then). */
export function lessonFromRejection(title: string, reason: string): NewMemory | null {
  const text = `When asked to "${title}", the result was sent back: ${reason}`.slice(0, TEXT_MAX)
  return holdsSecret(text) ? null : { kind: 'lessons', text, importance: 3, about: null, tags: ['sent-back'] }
}

// --- the file -----------------------------------------------------------------------------------------------------------------------------------------------------

export interface MemoryFile {
  version: typeof FILE_VERSION
  items: Memory[]
}
export const emptyMemory = (): MemoryFile => ({ version: FILE_VERSION, items: [] })

function readItem(raw: unknown): Memory | null {
  if (!isObject(raw) || typeof raw.id !== 'string' || !MEMORY_ID_RE.test(raw.id)) return null
  if (typeof raw.kind !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(raw.kind)) return null
  const kind = raw.kind as MemoryKind
  if (typeof raw.text !== 'string' || !raw.text.trim() || raw.text.length > TEXT_MAX) return null
  if (typeof raw.importance !== 'number' || !Number.isInteger(raw.importance) || raw.importance < 1 || raw.importance > 5) return null
  if (!isoOk(raw.createdAt) || !isoOk(raw.updatedAt) || (raw.expiresAt !== null && !isoOk(raw.expiresAt))) return null
  if (!sourceOk(raw.source)) return null
  const about = raw.about === null ? null : typeof raw.about === 'string' && raw.about.length <= ABOUT_MAX ? raw.about : undefined
  if (about === undefined) return null
  const tags = tagsOf(raw.tags)
  if (!tags.ok) return null
  let agent: AgentRef | null = null
  if (raw.agent !== null) {
    const a = raw.agent
    if (!isObject(a) || typeof a.floorId !== 'string' || !REF_ID_RE.test(a.floorId) || typeof a.agentId !== 'string' || !REF_ID_RE.test(a.agentId)) return null
    agent = { floorId: a.floorId, agentId: a.agentId }
  }
  if (kind === 'working' && (agent === null || raw.expiresAt === null)) return null
  // A file made by hand or by a newer build cannot slip a secret in: it is read with the same rule as a new memory.
  if (holdsSecret(raw.text, about, ...tags.v)) return null
  return { id: raw.id, kind, text: raw.text.trim(), importance: raw.importance, about: kind === 'people' ? about : null, tags: tags.v, agent: kind === 'working' ? agent : null, source: { kind: raw.source.kind, by: raw.source.by, ref: raw.source.ref }, createdAt: raw.createdAt, updatedAt: raw.updatedAt, expiresAt: kind === 'working' ? (raw.expiresAt as string) : null }
}

/** What a file says: tolerant and fail-closed (anything odd is "no memory" or a dropped item; no key beyond the ones above survives; a secret-looking text is dropped). */
export function parseMemory(raw: unknown): MemoryFile {
  const out = emptyMemory()
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_FILE_BYTES) return out
  let j: unknown
  try {
    j = JSON.parse(raw)
  } catch {
    return out
  }
  if (!isObject(j) || j.version !== FILE_VERSION || !Array.isArray(j.items)) return out
  const ids = new Set<string>()
  for (const r of j.items) {
    if (out.items.length >= MEMORIES_MAX) break
    const m = readItem(r)
    if (!m || ids.has(m.id)) continue
    ids.add(m.id)
    out.items.push(m)
  }
  return out
}
export const serializeMemory = (f: MemoryFile): string => `${JSON.stringify({ version: FILE_VERSION, items: f.items })}\n`
