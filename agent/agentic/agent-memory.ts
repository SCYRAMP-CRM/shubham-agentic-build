import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  MAX_FILE_BYTES,
  MEMORIES_MAX,
  MEMORY_ID_RE,
  MEMORY_KINDS,
  MEMORY_WHY_WORDS,
  NO_CHAT_ACCESS,
  applyPatch,
  canSee,
  findSimilar,
  makeMemory,
  merge,
  parseMemory,
  parseNew,
  parsePatch,
  pruneExpired,
  rank,
  serializeMemory,
  sourceOk,
  type ChatAccess,
  type Memory,
  type MemoryKind,
  type MemorySource,
  type MemoryWhy,
  type Ranked,
  type Viewer,
} from '../../shared/agent-memory.ts'
import type { AgentRef } from '../../shared/agent-tasks.ts'
import { apiError } from '../api.ts'
import { writeAtomic } from '../config.ts'
import type { Logger } from '../log.ts'

// F-337 (Akash's request, relayed by the Lead on 24 Nov 2026: agent memory, with CrewAI as a reference; Shubham's: a page of his own, "Shubham Memory"): the agents' memory, kept in the app's own small file
// next to its other state (agent-memory.json), written whole to a temp name and renamed. The rules (the three kinds, no secrets, who sees what, recall, the repeat that updates) are
// shared/agent-memory.ts. Nothing here calls a model or the network.
//   - NO SECRETS: every text is checked on the way in (parseNew, parsePatch) and again on the way out of the file (parseMemory); a refusal is a fixed sentence that never says what it found.
//   - WHO SEES WHAT is decided here, on every read, with the viewer: a WhatsApp chat's memory goes only to an owner or a person the chat is assigned to (`chatAccess`; there is no assignment yet, so the
//     default says no: fail closed).
//   - Owners edit and delete (the routes); an agent can only add and recall (the tools).

export const AGENT_MEMORY_FILE = 'agent-memory.json'
/** The page may list this many at once; a tool's recall is cut shorter (shared RECALL_MAX). */
export const PAGE_MAX = 200

export interface Listed {
  items: Ranked[]
  /** How many the viewer may see of each kind (before any search). */
  counts: Record<MemoryKind, number>
}

export interface AgentMemoryStore {
  /** What `viewer` may see: ranked by the query when there is one, else newest first. */
  list(viewer: Viewer, o?: { kind?: unknown; q?: unknown; limit?: unknown }, cap?: number): Listed
  /** Adds a memory, or UPDATES the one it nearly repeats (`merged`). `agent` holds a working memory. */
  add(body: unknown, source: MemorySource, agent: AgentRef | null): { memory: Memory; merged: boolean }
  /** An owner's edit; 404 for an id that is not there. */
  patch(id: string, body: unknown): Memory
  /** An owner's delete; 404 for an id that is not there. */
  remove(id: string): void
}

const refuse = (status: number, why: MemoryWhy) => Object.assign(apiError(status, MEMORY_WHY_WORDS[why]), { code: `agent-memory-${why}` })
const none = () => Object.assign(apiError(404, 'No such memory.'), { code: 'agent-memory-none' })

export function createAgentMemory(o: { dir: string; log?: Pick<Logger, 'info' | 'warn'>; now?: () => number; chatAccess?: ChatAccess }): AgentMemoryStore {
  const file = path.join(o.dir, AGENT_MEMORY_FILE)
  const now = o.now ?? Date.now
  const access = o.chatAccess ?? NO_CHAT_ACCESS

  function read(): Memory[] {
    try {
      if (statSync(file).size > MAX_FILE_BYTES) return []
      return pruneExpired(parseMemory(readFileSync(file, 'utf8')).items, now())
    } catch {
      return []
    }
  }

  function write(items: Memory[]) {
    try {
      writeAtomic(file, serializeMemory({ version: 1, items: pruneExpired(items, now()) }))
    } catch {
      o.log?.warn('agent memory not saved (write failed)')
      throw Object.assign(apiError(503, 'The memory could not be saved.'), { code: 'agent-memory-write' })
    }
  }

  const kindOf = (v: unknown): MemoryKind | undefined => (typeof v === 'string' && (MEMORY_KINDS as readonly string[]).includes(v) ? (v as MemoryKind) : undefined)

  return {
    list(viewer, opt = {}, cap = PAGE_MAX) {
      const seen = read().filter(m => canSee(m, viewer, access))
      const counts: Record<MemoryKind, number> = { working: 0, lessons: 0, people: 0 }
      for (const m of seen) counts[m.kind]++
      const q = typeof opt.q === 'string' ? opt.q.slice(0, 200) : ''
      const limit = typeof opt.limit === 'number' && Number.isFinite(opt.limit) ? opt.limit : undefined
      const kind = kindOf(opt.kind)
      if (q.trim()) return { items: rank(seen, q, now(), { kind, limit, cap }), counts }
      // No query: newest first (what the page shows), each as a ranked row with no reasons.
      const items = seen
        .filter(m => !kind || m.kind === kind)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.importance - a.importance)
        .slice(0, Math.max(1, Math.min(Math.floor(limit ?? cap), cap)))
        .map(memory => ({ memory, score: 0, reasons: [] as string[] }))
      return { items, counts }
    },

    add(body, source, agent) {
      if (!sourceOk(source)) throw refuse(400, 'source')
      const parsed = parseNew(body)
      if (!parsed.ok) throw refuse(400, parsed.why)
      // A working memory is an agent's own: it is made from that agent's chat, never by a page.
      if (parsed.v.kind === 'working' && agent === null) throw refuse(400, 'kind')
      const all = read()
      const t = now()
      // The repeat: looked for among what the writer can see, so an agent never updates (or learns of) another agent's working memory.
      const mine = all.filter(m => canSee(m, { owner: true, personId: null, agent }, access))
      const same = findSimilar(mine, parsed.v, agent)
      if (same) {
        const next = merge(same, parsed.v, t)
        write(all.map(m => (m.id === next.id ? next : m)))
        o.log?.info(`agent memory updated: ${next.id}, ${next.kind}`)
        return { memory: next, merged: true }
      }
      if (all.length >= MEMORIES_MAX) throw refuse(409, 'full')
      const made = makeMemory(parsed.v, randomUUID(), source, agent, t)
      write([...all, made])
      o.log?.info(`agent memory added: ${made.id}, ${made.kind}, from ${source.kind}`)
      return { memory: made, merged: false }
    },

    patch(id, body) {
      const all = read()
      const m = MEMORY_ID_RE.test(id) ? all.find(x => x.id === id) : undefined
      if (!m) throw none()
      const p = parsePatch(body)
      if (!p.ok) throw refuse(400, p.why)
      const next = applyPatch(m, p.v, now())
      if (!next.ok) throw refuse(409, next.why)
      write(all.map(x => (x.id === id ? next.v : x)))
      return next.v
    },

    remove(id) {
      const all = read()
      if (!MEMORY_ID_RE.test(id) || !all.some(x => x.id === id)) throw none()
      write(all.filter(x => x.id !== id))
      o.log?.info(`agent memory deleted: ${id}`)
    },
  }
}
