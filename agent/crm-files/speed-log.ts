import { AsyncLocalStorage } from 'node:async_hooks'
import { pathKeyOf } from '../claude/crm-cooldown.ts'

// F-451 (Shubham, 7 Dec 2026: "effiecient drive is what we requrie"), Phase 2 step 0: the agent said NOTHING about what its CRM Files drive spends: how long a pass took and where, how many CRM calls it made and to
// which routes, why a first open took a second and a half, or that the CRM was being asked 586 times a minute. These are the small tools that say it, and nothing else:
//  - a CALL TALLY: every CRM call of the CRM files service, counted by route ("GET org/file-groups": the method and the path with its ids and query taken out) with the time it took to answer. Read by the cloud folder's pass log
//    (the calls one pass made) and by a once-a-minute line when a minute held a lot of calls (a storm shows itself in the log, with its routes).
//  - a BOUNDED LOG: at most `perMinute` lines a minute, and one line at the next minute saying how many were left out. No lifetime cap (this is not a debugging switch: it stays on).
//  - OPEN STAGES: the time of each step of a first read (the CRM's list, the CRM's yes, the Google token, Google's first answer, the body), kept for one read through AsyncLocalStorage so concurrent reads never mix.
// NEVER in a line: a file's name, an id, a link, a token, a header. Routes have their ids replaced; stages have names of steps only.

/** What a counted route has: calls, answers that were not ok (a status of 400 or more), calls that got no answer at all, and the milliseconds spent waiting for the answers' headers. */
export interface RouteStat {
  n: number
  bad: number
  failed: number
  ms: number
}

export interface CallTally {
  /** The client of the service with every call counted (and timed). The session is the client's own. */
  wrap<C extends { request: unknown }>(client: C): C
  /** How many calls so far, by route ("GET org/file-groups" -> 585). */
  counts(): Record<string, number>
  /** The calls made since `before` (a counts() taken earlier), only routes that have some. */
  since(before: Record<string, number>): Record<string, number>
  routes(): Record<string, RouteStat>
  total(): number
}

/** The route a call is counted under: "GET org/file-groups" (no query, no ids). */
export function routeOf(method: string, sub: string): string {
  return `${method.toUpperCase()} ${pathKeyOf(sub).replace(/^\//, '')}`
}

/** "GET org/file-groups 585, GET org/projects 1": the biggest routes first, at most `max`, then "and 3 more routes". */
export function routesWords(routes: Record<string, number>, max = 6): string {
  const all = Object.entries(routes).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  const shown = all.slice(0, max).map(([r, n]) => `${r} ${n}`)
  return all.length > max ? `${shown.join(', ')}, and ${all.length - max} more route(s)` : shown.join(', ')
}

export function createCallTally(o: { now?: () => number; log?: BoundedLog | null; stormAt?: number } = {}): CallTally {
  const now = o.now ?? Date.now
  const stormAt = o.stormAt ?? 120
  const stats = new Map<string, RouteStat>()
  let all = 0
  // The minute that is being counted: when a call arrives after it ended, one line says what it held if that was a lot. No timer (nothing to leak or to stop).
  let windowStart = now()
  let window = new Map<string, number>()
  let windowTotal = 0
  const roll = () => {
    const t = now()
    if (t - windowStart < 60_000) return
    if (windowTotal >= stormAt) o.log?.note(`crm calls: ${windowTotal} in one minute (${routesWords(Object.fromEntries(window))})`)
    windowStart = t
    window = new Map()
    windowTotal = 0
  }
  const stat = (route: string): RouteStat => {
    let s = stats.get(route)
    if (!s) stats.set(route, (s = { n: 0, bad: 0, failed: 0, ms: 0 }))
    return s
  }
  const counts = (): Record<string, number> => Object.fromEntries([...stats].map(([r, s]) => [r, s.n]))
  return {
    wrap(client) {
      const inner = client as unknown as { request(method: string, sub: string, init?: unknown): Promise<Response> }
      const request = async (method: string, sub: string, init?: unknown): Promise<Response> => {
        roll()
        const route = routeOf(method, sub)
        const s = stat(route)
        s.n++
        all++
        windowTotal++
        window.set(route, (window.get(route) ?? 0) + 1)
        const t0 = now()
        try {
          const r = await inner.request(method, sub, init)
          s.ms += now() - t0
          if (!r.ok) s.bad++
          return r
        } catch (e) {
          s.ms += now() - t0
          s.failed++
          throw e
        }
      }
      return new Proxy(client as object, { get: (target, key) => (key === 'request' ? request : Reflect.get(target, key)) }) as unknown as typeof client
    },
    counts,
    since(before) {
      const out: Record<string, number> = {}
      for (const [r, n] of Object.entries(counts())) if (n - (before[r] ?? 0) > 0) out[r] = n - (before[r] ?? 0)
      return out
    },
    routes: () => Object.fromEntries([...stats].map(([r, s]) => [r, { ...s }])),
    total: () => all,
  }
}

export interface BoundedLog {
  note(line: string): void
}

/** Lines to `log.info`, at most `perMinute` a minute; the lines left out are counted and said as one line when the next minute starts (so the log shows that it left something out, and how much). */
export function createBoundedLog(log: { info(m: string): void } | null | undefined, o: { now?: () => number; perMinute?: number } = {}): BoundedLog {
  const now = o.now ?? Date.now
  const perMinute = o.perMinute ?? 120
  let windowStart = now()
  let said = 0
  let left = 0
  return {
    note(line) {
      if (!log) return
      const t = now()
      if (t - windowStart >= 60_000) {
        windowStart = t
        said = 0
        if (left > 0) {
          log.info(`crm speed log: ${left} line(s) were left out in the last minute (the limit is ${perMinute} a minute)`)
          left = 0
        }
      }
      if (said >= perMinute) {
        left++
        return
      }
      said++
      log.info(line)
    },
  }
}

/** The steps of one first read, in the order they come: what each took in milliseconds. */
export interface OpenStages {
  /** Runs `fn` and adds its time to the step `name` (the time of a call that threw is kept too). */
  time<T>(name: string, fn: () => Promise<T>): Promise<T>
  ms(name: string): number
  /** Whether the step was run at all (a step that took 0 ms was run; one that was not needed, because its answer was kept, was not). */
  has(name: string): boolean
  /** "list 4 ms, yes 210 ms, token 0 ms, google 640 ms" in the order the steps were first run. */
  words(): string
}

export function createOpenStages(now: () => number = Date.now): OpenStages {
  const took = new Map<string, number>()
  return {
    async time(name, fn) {
      const t0 = now()
      try {
        return await fn()
      } finally {
        took.set(name, (took.get(name) ?? 0) + Math.max(0, now() - t0))
      }
    },
    ms: name => took.get(name) ?? 0,
    has: name => took.has(name),
    words: () => [...took].map(([n, ms]) => `${n} ${Math.round(ms)} ms`).join(', '),
  }
}

const stages = new AsyncLocalStorage<OpenStages>()

/** The steps of the read this code runs in (none when it is not inside `readWithStages`). */
export const currentStages = (): OpenStages | undefined => stages.getStore()

/** Runs one read with its own stages; `done` hears them, with how the read ended, once it has (also when it failed). */
export async function readWithStages<T>(now: () => number, fn: (s: OpenStages) => Promise<T>, done: (s: OpenStages, totalMs: number, ok: boolean) => void): Promise<T> {
  const s = createOpenStages(now)
  const t0 = now()
  let ok = false
  try {
    const r = await stages.run(s, () => fn(s))
    ok = true
    return r
  } finally {
    done(s, Math.max(0, now() - t0), ok)
  }
}

/** Times `fn` as the step `name` of the read this runs in; just runs it when there is none. */
export function stage<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const s = stages.getStore()
  return s ? s.time(name, fn) : fn()
}

/** One pass of the cloud folder split into parts: `mark(name)` adds the time since the last mark (or the start) to `name`. */
export interface Phases {
  mark(name: string): void
  /** The milliseconds of each part, in the order first marked. */
  out: Record<string, number>
  /** The milliseconds since the start. */
  total(): number
}

export function createPhases(now: () => number = Date.now): Phases {
  const start = now()
  let at = start
  const out: Record<string, number> = {}
  return {
    mark(name) {
      const t = now()
      out[name] = (out[name] ?? 0) + Math.max(0, t - at)
      at = t
    },
    out,
    total: () => Math.max(0, now() - start),
  }
}
