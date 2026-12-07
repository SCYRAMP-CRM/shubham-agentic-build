import { AGENT_API_PREFIX } from '../../../shared/agent-api.ts'
import { AGENTIC_PREFIX } from '../../../shared/agentic.ts'
import {
  HS_FEATURES,
  HS_MODULES,
  NOTE_MAX,
  UPSTREAM_KINDS,
  UPSTREAM_REPOS,
  UPSTREAM_REPO_IDS,
  UPSTREAM_ROUTE_PATTERNS,
  UPSTREAM_STATUSES,
  UPSTREAM_WORDS,
  isHsModule,
  type HumanPatch,
  type UpstreamRow,
  type UpstreamWire,
} from '../../../shared/hs-upstream.ts'
import type { MountRequest } from '../../api.ts'
import { apiError } from '../../api.ts'
import type { Caller } from '../../auth/types.ts'
import { UpstreamError, type UpstreamStore } from './store.ts'
import type { UpstreamWatch } from './watch.ts'

// F-463: the routes of the upstream list (under the agentic mount: /agent-api/agentic/hs/upstream...). Three of them, and only these:
//   GET  /hs/upstream           the rows (filtered by ?status= &repo= &kind= &module= (a module id or `unmapped`) &limit=), the two repositories' state, the watch's state
//   POST /hs/upstream/check     "Check now": starts a check in the background and answers at once
//   POST /hs/upstream/<id>      a person's change to one row: { status?, note?, module?, feature? } (and nothing else)
// The first owner's own page only, human-only, in this order and every step BEFORE the file is read or written: a chat's key and every non-person (humanOnly), then anyone who is not the first owner (firstOwnerOnly), then the shape
// of the request, then the file. Agents have NO route here and no tool: the list is read and set by a person, and what an agent does with a row is a later slice (a person hands it over). A damaged file is never written over (503).
// Nothing here reaches GitHub: the "check" route only asks the watch to start, which runs on its own turn.

export interface UpstreamRoutesDeps {
  store: UpstreamStore
  watch: UpstreamWatch
  /** The agentic mount's own gates (the same functions the prompts routes use). */
  humanOnly: (r: MountRequest) => unknown
  firstOwnerOnly: (c: Caller, where: string, words?: string) => void
  callerOf: (r: MountRequest) => Caller
  /** A person's display name (access.ownerOf(caller).name). */
  nameOf: (c: Caller) => string
}

export type UpstreamRouteRow = [method: string, pattern: RegExp, run: (m: string[], r: MountRequest) => unknown]

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const bad = (): never => {
  throw Object.assign(apiError(400, UPSTREAM_WORDS.request), { code: 'upstream-request' })
}
const LIMIT_DEFAULT = 300
const LIMIT_MAX = 1_000

/** Control characters out (all but the newline), by code; the person's own words otherwise. */
function cleanNote(raw: string): string {
  let out = ''
  for (const ch of raw.replace(/\r\n?/g, '\n')) {
    const c = ch.codePointAt(0)!
    if (c === 10) out += ch
    else if (c < 32 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) continue
    else out += ch
  }
  return out.trim()
}

/** The body of a row change: ONLY status, note, module, feature; each of the right kind; at least one. Anything else is refused. */
export function parsePatch(body: unknown): HumanPatch {
  if (!isObject(body)) return bad()
  const keys = Object.keys(body)
  if (keys.length === 0 || keys.some(k => k !== 'status' && k !== 'note' && k !== 'module' && k !== 'feature')) return bad()
  const patch: HumanPatch = {}
  if ('status' in body) {
    if (typeof body.status !== 'string' || !(UPSTREAM_STATUSES as readonly string[]).includes(body.status)) return bad()
    patch.status = body.status as HumanPatch['status']
  }
  if ('note' in body) {
    if (typeof body.note !== 'string') return bad()
    const note = cleanNote(body.note)
    if ([...note].length > NOTE_MAX) throw Object.assign(apiError(400, UPSTREAM_WORDS.noteLong), { code: 'upstream-note-long' })
    patch.note = note
  }
  if ('module' in body) {
    if (body.module !== null && !isHsModule(body.module)) return bad()
    patch.module = body.module
  }
  if ('feature' in body) {
    if (body.feature !== null && (typeof body.feature !== 'string' || !HS_FEATURES.some(f => f.id === body.feature))) return bad()
    patch.feature = body.feature
  }
  return patch
}

export interface RowFilter {
  status?: string
  repo?: string
  kind?: string
  /** A module id, or `unmapped`. */
  module?: string
  limit: number
}
/** The query of the list, checked: a value that is not one of the fixed words is refused (400), never ignored. */
export function parseFilter(q: URLSearchParams): RowFilter {
  const out: RowFilter = { limit: LIMIT_DEFAULT }
  const one = (name: string): string | undefined => {
    const all = q.getAll(name)
    if (all.length === 0) return undefined
    if (all.length > 1) return bad()
    return all[0]
  }
  const status = one('status')
  if (status !== undefined) out.status = (UPSTREAM_STATUSES as readonly string[]).includes(status) ? status : bad()
  const repo = one('repo')
  if (repo !== undefined) out.repo = (UPSTREAM_REPO_IDS as readonly string[]).includes(repo) ? repo : bad()
  const kind = one('kind')
  if (kind !== undefined) out.kind = (UPSTREAM_KINDS as readonly string[]).includes(kind) ? kind : bad()
  const module = one('module')
  if (module !== undefined) out.module = module === 'unmapped' || (HS_MODULES as readonly string[]).includes(module) ? module : bad()
  const limit = one('limit')
  if (limit !== undefined) {
    if (!/^\d{1,4}$/.test(limit) || Number(limit) < 1 || Number(limit) > LIMIT_MAX) return bad()
    out.limit = Number(limit)
  }
  return out
}
export const rowMatches = (r: UpstreamRow, f: RowFilter): boolean =>
  (f.status === undefined || r.status === f.status) && (f.repo === undefined || r.repo === f.repo) && (f.kind === undefined || r.kind === f.kind) && (f.module === undefined || (f.module === 'unmapped' ? r.module === null : r.module === f.module))

/** The three routes, for index.ts to push into its table (and access.ts holds the same three patterns, from shared/hs-upstream.ts). */
export function upstreamRoutes(d: UpstreamRoutesDeps): UpstreamRouteRow[] {
  /** Every step before the file: not a chat or a non-person, then the first owner only. */
  function gate(r: MountRequest): void {
    d.humanOnly(r)
    d.firstOwnerOnly(d.callerOf(r), `${r.method} ${AGENT_API_PREFIX}${AGENTIC_PREFIX}${r.rest}`)
  }
  function noBody(r: MountRequest): void {
    if (r.body !== undefined && r.body !== null && !(isObject(r.body) && Object.keys(r.body).length === 0)) bad()
  }
  function failed(e: unknown): never {
    if (e instanceof UpstreamError) {
      if (e.kind === 'missing') throw Object.assign(apiError(404, UPSTREAM_WORDS.missing), { code: 'upstream-missing' })
      if (e.kind === 'bad') bad()
      if (e.kind === 'unreadable') throw Object.assign(apiError(503, UPSTREAM_WORDS.unreadable), { code: 'upstream-read' })
    }
    if (isObject(e) && typeof e.status === 'number') throw e
    throw Object.assign(apiError(503, UPSTREAM_WORDS.write), { code: 'upstream-write' })
  }

  const [list, check, setRow] = UPSTREAM_ROUTE_PATTERNS
  return [
    [
      list![0],
      list![1],
      (_m, r) => {
        gate(r)
        const filter = parseFilter(r.query)
        try {
          const file = d.store.read()
          const hit = file.rows.filter(row => rowMatches(row, filter))
          const wire: UpstreamWire = {
            rows: hit.slice(0, filter.limit),
            total: hit.length,
            newCount: file.rows.filter(row => row.status === 'new').length,
            unmappedCount: file.rows.filter(row => row.module === null).length,
            repos: UPSTREAM_REPOS.map(repo => {
              const s = file.repos[repo.id]
              return { id: repo.id, title: repo.title, slug: repo.slug, lastCheckedAt: s?.lastCheckedAt ?? null, lastResult: s?.lastResult ?? null, movedTo: s?.movedTo ?? null, unreleased: s?.unreleased ?? null }
            }),
            watch: d.watch.status(),
            modules: HS_MODULES,
            features: HS_FEATURES,
          }
          return wire
        } catch (e) {
          return failed(e)
        }
      },
    ],
    [
      check![0],
      check![1],
      (_m, r) => {
        gate(r)
        noBody(r)
        return d.watch.checkNow()
      },
    ],
    [
      setRow![0],
      setRow![1],
      ([id], r) => {
        gate(r)
        const patch = parsePatch(r.body)
        try {
          return { row: d.store.set(id!, patch, d.nameOf(d.callerOf(r))) }
        } catch (e) {
          return failed(e)
        }
      },
    ],
  ]
}
