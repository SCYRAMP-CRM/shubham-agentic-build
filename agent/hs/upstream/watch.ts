import {
  TAG_MAX,
  UPSTREAM_BLOCK_MAX_MS,
  UPSTREAM_CALLS_PER_RUN,
  UPSTREAM_CALLS_PER_WINDOW,
  UPSTREAM_MANUAL_GAP_MS,
  UPSTREAM_REPOS,
  UPSTREAM_RUN_EVERY_MS,
  UPSTREAM_STOP_BELOW,
  UPSTREAM_WINDOW_MS,
  UPSTREAM_WORDS,
  backoffMs,
  budgetFreesAt,
  callsLeft,
  countCommit,
  emptyRepoState,
  emptyUnreleased,
  isoOk,
  mergeFound,
  nextDueAt,
  parseReleaseBody,
  plainText,
  pruneCalls,
  safeLink,
  settleStamps,
  type CheckNowWire,
  type FoundRelease,
  type RepoResult,
  type RepoState,
  type RunSummary,
  type UpstreamFile,
  type UpstreamRepo,
  type UpstreamRepoId,
  type UpstreamWatchStatus,
} from '../../../shared/hs-upstream.ts'
import type { Logger } from '../../log.ts'
import { UpstreamError, type UpstreamStore } from './store.ts'

// F-463: the WATCH. It reads the public GitHub API (no sign-in, no token, no Authorization header, ever) for the releases of the two codebases we follow and, for Hindsight, a count of the commits since its last release, and hands what it finds
// to the store as rows. What it never does: execute, install, fetch or open anything that upstream text names; put a word of upstream text in a log line, a path or a command; call GitHub more than UPSTREAM_CALLS_PER_WINDOW times in any
// 6 hours (the calls are written down BEFORE they are made, so a restart cannot spend the budget twice; a 304 counts, because GitHub counts it); call again before a 403/429's own "try again at" time or before a run of failures has backed off.
// The fetch is INJECTED (a test passes a fake; the app passes defaultFetch), and every wait is async: nothing here blocks the hub's thread, it runs on a timer (never on a request), one call at a time, one run at a time, and nothing it does
// throws into the hub: a bad answer is a result, a failure is a log line with a count.

export const GITHUB_API = 'https://api.github.com'
/** GitHub refuses a request with no User-Agent. Generic on purpose: no person, project or machine in it. */
export const WATCH_USER_AGENT = 'upstream-watch/0.1'
export const RELEASES_PER_PAGE = 12
export const COMMITS_PER_PAGE = 100
export const BODY_MAX_BYTES = 1_500_000
export const CALL_TIMEOUT_MS = 15_000
export const FIRST_RUN_DELAY_MS = 5 * 60_000
export const TICK_MS = 60_000

/** The parts of a fetch Response the watch uses (the real one fits). */
export interface FetchedResponse {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}
export type UpstreamFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<FetchedResponse>

/** The app's fetch: the global one, with redirects NOT followed on its own (a renamed repository is a counted, checked hop) and the body read up to BODY_MAX_BYTES (more is an error). */
export const defaultFetch: UpstreamFetch = async (url, init) => {
  const res = await fetch(url, { headers: init.headers, signal: init.signal, redirect: 'manual' })
  return {
    status: res.status,
    headers: res.headers,
    async text() {
      if (!res.body) return ''
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > BODY_MAX_BYTES) {
          void reader.cancel().catch(() => {})
          throw new Error('too big')
        }
        chunks.push(value)
      }
      return Buffer.concat(chunks).toString('utf8')
    },
  }
}

interface Rate {
  remaining: number | null
  /** ms since the epoch. */
  resetAt: number | null
}
type Got =
  | { t: 'ok'; body: string; etag: string | null; lastModified: string | null; rate: Rate }
  | { t: 'not-modified'; rate: Rate }
  | { t: 'moved'; location: string | null; rate: Rate }
  | { t: 'blocked'; until: number; rate: Rate }
  | { t: 'bad'; rate: Rate }
  | { t: 'network' }
  | { t: 'hold'; why: 'blocked' | 'budget' | 'unreadable' }

const NO_RATE: Rate = { remaining: null, resetAt: null }
/** Only a plain header value is kept (an etag is printable ASCII, short): never stored or sent back as anything else. */
const headerValue = (v: string | null | undefined, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max && /^[\x20-\x7e]+$/.test(v) ? v : null)
const numHeader = (v: string | null | undefined): number | null => {
  if (typeof v !== 'string' || !/^\d{1,12}$/.test(v.trim())) return null
  return Number(v.trim())
}
/** A repository that moved answers with a redirect to its id-based address. That, and nothing else, is followed (and only once, and only on api.github.com). */
const MOVED_RE = /^https:\/\/api\.github\.com\/repositories\/\d{1,20}\/(releases|commits)(\?[A-Za-z0-9_=&.%:+-]{0,200})?$/
/** Is this the id address of a repository's releases (or commits)? The ONE test of an address the watch did not build itself: a redirect's Location, and an address read back from the file. */
export const isMovedUrl = (u: unknown, what: 'releases' | 'commits'): u is string => typeof u === 'string' && MOVED_RE.exec(u)?.[1] === what

function rateOf(h: FetchedResponse['headers']): Rate {
  const remaining = numHeader(h.get('x-ratelimit-remaining'))
  const reset = numHeader(h.get('x-ratelimit-reset'))
  return { remaining, resetAt: reset === null ? null : reset * 1000 }
}

export interface UpstreamWatch {
  /** Starts the timer (once; a second call does nothing). The timer never keeps the process alive. */
  start(): void
  stop(): void
  /** What the timer does each minute: one run if one is due. Never throws. A test calls it directly. */
  tick(): Promise<void>
  /** A person's "Check now": answers at once whether a check was STARTED (it runs in the background). Never throws. */
  checkNow(): CheckNowWire
  /** What the page shows about the watch. Never throws. */
  status(): UpstreamWatchStatus
  /** True while a run is in flight (a test waits on it). */
  readonly running: boolean
}

export function createUpstreamWatch(o: {
  store: UpstreamStore
  fetch: UpstreamFetch
  /** True on the Server (and on a PC that is alone); false on a member PC, which never polls. */
  runsHere: () => boolean
  log?: Pick<Logger, 'info' | 'warn'>
  now?: () => number
  firstDelayMs?: number
  tickMs?: number
  callTimeoutMs?: number
  /** Tests: fake timers. */
  timers?: {
    set: (fn: () => void, ms: number) => { unref?: () => void }
    clear: (t: { unref?: () => void }) => void
  }
}): UpstreamWatch {
  const now = o.now ?? Date.now
  const firstDelayMs = o.firstDelayMs ?? FIRST_RUN_DELAY_MS
  const tickMs = o.tickMs ?? TICK_MS
  const callTimeoutMs = o.callTimeoutMs ?? CALL_TIMEOUT_MS
  const setT = o.timers?.set ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
  const clearT = o.timers?.clear ?? ((t: { unref?: () => void }) => clearInterval(t as NodeJS.Timeout))
  let timer: { unref?: () => void } | null = null
  let running = false
  let startedAt = now()
  /** When the next automatic run is due; null = work it out again from the file. */
  let due: number | null = null

  const iso = () => new Date(now()).toISOString()
  const warn = (m: string) => o.log?.warn(`upstream: ${m}`)

  /** One GitHub call, counted first. Never throws. */
  async function call(url: string, cond: { etag: string | null; lastModified: string | null }, used: { n: number }): Promise<Got> {
    let file: UpstreamFile
    try {
      file = o.store.read()
    } catch {
      return { t: 'hold', why: 'unreadable' }
    }
    const t = now()
    if (file.blockedUntil !== null && file.blockedUntil > t) return { t: 'hold', why: 'blocked' }
    if (used.n >= UPSTREAM_CALLS_PER_RUN || callsLeft(file, t) <= 0) return { t: 'hold', why: 'budget' }
    try {
      // written down BEFORE the call: a restart in the middle cannot spend the budget twice
      o.store.change(f => ({ ...f, calls: [...pruneCalls(f.calls, t), t] }), 'call counted')
    } catch {
      return { t: 'hold', why: 'unreadable' }
    }
    used.n++
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': WATCH_USER_AGENT, 'X-GitHub-Api-Version': '2022-11-28' }
    if (cond.etag) headers['If-None-Match'] = cond.etag
    if (cond.lastModified) headers['If-Modified-Since'] = cond.lastModified
    let res: FetchedResponse
    let text = ''
    let timeout: NodeJS.Timeout | undefined
    try {
      const signal = AbortSignal.timeout(callTimeoutMs)
      const work = (async () => {
        const r = await o.fetch(url, { headers, signal })
        const body = r.status === 200 ? await r.text() : ''
        return { r, body }
      })()
      work.catch(() => {})
      const stop = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('timeout')), callTimeoutMs)
        timeout.unref?.()
      })
      const got = await Promise.race([work, stop])
      res = got.r
      text = got.body
    } catch {
      return { t: 'network' }
    } finally {
      if (timeout) clearTimeout(timeout)
    }
    let rate = NO_RATE
    try {
      rate = rateOf(res.headers)
      const status = typeof res.status === 'number' ? res.status : 0
      if (status === 200) {
        if (text.length > BODY_MAX_BYTES) return { t: 'bad', rate }
        return { t: 'ok', body: text, etag: headerValue(res.headers.get('etag'), 300), lastModified: headerValue(res.headers.get('last-modified'), 100), rate }
      }
      if (status === 304) return { t: 'not-modified', rate }
      if (status === 301 || status === 302 || status === 307 || status === 308) {
        const loc = headerValue(res.headers.get('location'), 400)
        return { t: 'moved', location: loc !== null && MOVED_RE.test(loc) ? loc : null, rate }
      }
      if (status === 403 || status === 429) {
        const wait = numHeader(res.headers.get('retry-after'))
        let until: number
        if (wait !== null && wait > 0) until = t + wait * 1000
        else if (rate.resetAt !== null && (rate.remaining === 0 || status === 429)) until = rate.resetAt + 1000
        else until = t + backoffMs(file.failures + 1)
        return { t: 'blocked', until: Math.min(Math.max(until, t + 60_000), t + UPSTREAM_BLOCK_MAX_MS), rate }
      }
      return { t: 'bad', rate }
    } catch {
      return { t: 'bad', rate }
    }
  }

  /** The releases of a GitHub answer: only the fields that are used, each checked. null = not what it should be. */
  function releasesOf(repo: UpstreamRepo, body: string): FoundRelease[] | null {
    let v: unknown
    try {
      v = JSON.parse(body)
    } catch {
      return null
    }
    if (!Array.isArray(v)) return null
    const out: FoundRelease[] = []
    for (const item of v.slice(0, RELEASES_PER_PAGE)) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const it = item as Record<string, unknown>
      if (it.draft === true) continue
      const tag = plainText(it.tag_name, TAG_MAX)
      const date = isoOk(it.published_at) ? it.published_at : isoOk(it.created_at) ? it.created_at : null
      if (!tag || date === null) continue
      const nightly = /nightly/i.test(tag) || /nightly/i.test(typeof it.name === 'string' ? it.name.slice(0, 200) : '')
      out.push({
        repo: repo.id,
        tag,
        date,
        link: safeLink(it.html_url, `https://github.com/${repo.slug}`),
        prerelease: it.prerelease === true,
        changes: parseReleaseBody(it.body, { nightly }),
      })
    }
    return out
  }

  const latestReleaseDate = (f: UpstreamFile, repo: UpstreamRepoId): string | null => {
    const rows = f.rows.filter(r => r.repo === repo)
    const stable = rows.filter(r => !r.prerelease)
    const pool = stable.length > 0 ? stable : rows
    let best: string | null = null
    for (const r of pool) if (best === null || Date.parse(r.date) > Date.parse(best)) best = r.date
    return best
  }

  interface Tally {
    result: RepoResult
    added: number
    /** The run must stop (a block, a low limit, a budget hold). */
    stop: boolean
    ok: boolean
    failed: boolean
    until: number | null
  }

  /** Notes the rate headers: GitHub says few calls are left (others share this address): stop for the rest of the window. */
  function lowLimit(rate: Rate): number | null {
    if (rate.remaining === null || rate.remaining >= UPSTREAM_STOP_BELOW) return null
    const t = now()
    const resetAt = rate.resetAt !== null && rate.resetAt > t ? rate.resetAt : t + UPSTREAM_WINDOW_MS
    return Math.min(Math.max(resetAt + 1000, t + 60_000), t + UPSTREAM_BLOCK_MAX_MS)
  }

  async function checkRepo(repo: UpstreamRepo, used: { n: number }): Promise<Tally> {
    const tally: Tally = { result: 'ok', added: 0, stop: false, ok: false, failed: false, until: null }
    const hold = (g: Extract<Got, { t: 'hold' }>) => {
      tally.stop = true
      tally.result = g.why === 'blocked' ? 'blocked' : 'budget'
    }
    const saveState = (patch: Partial<RepoState>, found?: FoundRelease[]) => {
      try {
        o.store.change(f => {
          let file = f
          if (found) {
            const m = mergeFound(file, found, iso())
            tally.added += m.added
            file = m.file
          }
          const prev = file.repos[repo.id] ?? emptyRepoState()
          return { ...file, repos: { ...file.repos, [repo.id]: { ...prev, ...patch, lastCheckedAt: iso() } } }
        }, 'checked')
      } catch {
        warn('a result could not be saved')
        tally.failed = true
      }
    }
    const stateOf = (): RepoState => {
      try {
        return o.store.read().repos[repo.id] ?? emptyRepoState()
      } catch {
        return emptyRepoState()
      }
    }
    const afterRate = (rate: Rate) => {
      const until = lowLimit(rate)
      if (until !== null) {
        tally.stop = true
        tally.until = Math.max(tally.until ?? 0, until)
      }
    }

    // ---- releases ----
    const st = stateOf()
    const ownUrl = `${GITHUB_API}/repos/${repo.slug}/releases?per_page=${RELEASES_PER_PAGE}`
    let url = ownUrl
    let cond = { etag: st.releasesEtag, lastModified: st.releasesLastModified }
    if (st.releasesUrl !== null && st.releasesUrl !== ownUrl) {
      // the saved address is fetched, so it is checked like a redirect's: the address the watch itself builds, or the id address GitHub moved the repository to; anything else (a file edited by hand) is ignored, with its ETag
      if (isMovedUrl(st.releasesUrl, 'releases')) url = st.releasesUrl
      else {
        warn('a saved releases address is not one the watch writes; it was ignored')
        cond = { etag: null, lastModified: null }
      }
    }
    let moved: string | null = null
    let g = await call(url, cond, used)
    if (g.t === 'moved' && isMovedUrl(g.location, 'releases')) {
      moved = g.location
      url = g.location
      cond = { etag: null, lastModified: null }
      g = await call(url, cond, used)
    }
    if (g.t === 'hold') {
      hold(g)
      return tally
    }
    if (g.t === 'network') {
      tally.result = 'network'
      tally.failed = true
      return tally
    }
    if ('rate' in g) afterRate(g.rate)
    if (g.t === 'blocked') {
      tally.result = 'blocked'
      tally.stop = true
      tally.until = Math.max(tally.until ?? 0, g.until)
      saveState({})
      return tally
    }
    if (g.t === 'not-modified') {
      tally.ok = true
      tally.result = 'not-modified'
      saveState({ lastResult: 'not-modified' })
    } else if (g.t === 'ok') {
      const found = releasesOf(repo, g.body)
      if (found === null) {
        tally.result = 'bad-response'
        tally.failed = true
        saveState({ lastResult: 'bad-response' })
        return tally
      }
      tally.ok = true
      tally.result = moved ? 'moved' : 'ok'
      saveState({ releasesUrl: url, releasesEtag: g.etag, releasesLastModified: g.lastModified, lastResult: tally.result, movedTo: moved ?? st.movedTo }, found)
    } else {
      // moved with nothing usable to follow, or another status
      tally.result = g.t === 'moved' ? 'moved' : 'bad-response'
      tally.failed = true
      saveState({ lastResult: tally.result })
      return tally
    }
    if (tally.stop || !repo.commits) return tally

    // ---- the commits since the last release: counted by kind, never listed ----
    let file: UpstreamFile
    try {
      file = o.store.read()
    } catch {
      return tally
    }
    const since = latestReleaseDate(file, repo.id)
    if (since === null) return tally
    const curl = `${GITHUB_API}/repos/${repo.slug}/commits?per_page=${COMMITS_PER_PAGE}&since=${encodeURIComponent(since)}`
    const cs = file.repos[repo.id] ?? emptyRepoState()
    const same = cs.commitsUrl === curl
    let c = await call(curl, { etag: same ? cs.commitsEtag : null, lastModified: same ? cs.commitsLastModified : null }, used)
    if (c.t === 'moved' && isMovedUrl(c.location, 'commits')) c = await call(c.location, { etag: null, lastModified: null }, used)
    if (c.t === 'hold') {
      hold(c)
      return tally
    }
    if (c.t === 'network') {
      tally.failed = true
      return tally
    }
    if ('rate' in c) afterRate(c.rate)
    if (c.t === 'blocked') {
      tally.result = 'blocked'
      tally.stop = true
      tally.until = Math.max(tally.until ?? 0, c.until)
      return tally
    }
    if (c.t === 'not-modified') return tally
    if (c.t === 'ok') {
      let list: unknown
      try {
        list = JSON.parse(c.body)
      } catch {
        list = null
      }
      if (!Array.isArray(list)) {
        tally.failed = true
        return tally
      }
      const counts = emptyUnreleased()
      for (const item of list.slice(0, COMMITS_PER_PAGE)) {
        const commit = typeof item === 'object' && item !== null ? (item as { commit?: { message?: unknown } }).commit : undefined
        countCommit(commit?.message, counts)
      }
      saveState({ commitsUrl: curl, commitsEtag: c.etag, commitsLastModified: c.lastModified, unreleased: counts })
      return tally
    }
    tally.failed = true
    return tally
  }

  async function run(trigger: RunSummary['trigger']): Promise<void> {
    running = true
    try {
      const used = { n: 0 }
      const repos: RunSummary['repos'] = {}
      let added = 0
      let okAny = false
      let failedAny = false
      let blockUntil: number | null = null
      let stopped = false
      for (const repo of UPSTREAM_REPOS) {
        if (stopped) {
          repos[repo.id] = 'budget'
          continue
        }
        const tally = await checkRepo(repo, used)
        repos[repo.id] = tally.result
        added += tally.added
        okAny ||= tally.ok
        failedAny ||= tally.failed
        if (tally.until !== null) blockUntil = Math.max(blockUntil ?? 0, tally.until)
        if (tally.stop) stopped = true
      }
      try {
        const t = now()
        o.store.change(f => {
          let blockedUntil = f.blockedUntil !== null && f.blockedUntil > t ? f.blockedUntil : null
          let blockedWhy = blockedUntil === null ? null : f.blockedWhy
          let failures = f.failures
          if (blockUntil !== null) {
            blockedUntil = Math.max(blockedUntil ?? 0, blockUntil)
            blockedWhy = 'limit'
          }
          if (okAny) failures = 0
          else if (failedAny) {
            failures = f.failures + 1
            if (blockedUntil === null || blockedUntil < t + backoffMs(failures)) {
              blockedUntil = t + backoffMs(failures)
              blockedWhy = 'errors'
            }
          }
          const summary: RunSummary = { at: new Date(t).toISOString(), trigger, calls: used.n, added, repos }
          return { ...f, blockedUntil, blockedWhy, failures, lastRunAt: okAny ? summary.at : f.lastRunAt, lastRun: summary }
        }, 'run finished')
      } catch {
        warn('the result of a check could not be saved')
      }
      o.log?.info(`upstream: check done (${trigger}): ${used.n} calls, ${added} new rows`)
    } catch {
      warn('a check failed unexpectedly; nothing was changed by it beyond what is saved')
    } finally {
      running = false
      due = null
    }
  }

  /** Time stamps in the file that are in the future (the clock was stepped back) become now, once; the next due time is then worked out again from them. Never throws. */
  function settle(): void {
    try {
      const t = now()
      const f = o.store.read()
      if (settleStamps(f, t) === f) return
      o.store.change(x => settleStamps(x, t), 'clock settled')
      due = null
    } catch {
      // the stamps are still read as 'now' by the budget and the gap below
    }
  }

  async function tick(): Promise<void> {
    try {
      if (running || !o.runsHere()) return
      if (!o.store.readable()) return
      settle()
      if (due === null) due = nextDueAt(o.store.read(), now(), startedAt, firstDelayMs)
      if (now() < due) return
      await run('timer')
    } catch {
      warn('the timer could not run a check')
    }
  }

  function holdWords(f: UpstreamFile, t: number): { words: string | null; until: number | null; reason: 'blocked' | 'budget' | null } {
    if (f.blockedUntil !== null && f.blockedUntil > t) return { words: f.blockedWhy === 'errors' ? UPSTREAM_WORDS.errors : UPSTREAM_WORDS.limit, until: f.blockedUntil, reason: 'blocked' }
    if (callsLeft(f, t) <= 0) return { words: UPSTREAM_WORDS.budget, until: budgetFreesAt(f, t), reason: 'budget' }
    return { words: null, until: null, reason: null }
  }

  return {
    get running() {
      return running
    },
    start() {
      if (timer) return
      startedAt = now()
      due = null
      timer = setT(function upstreamWatchTick() {
        void tick()
      }, tickMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearT(timer)
      timer = null
    },
    tick,
    checkNow() {
      const no = (reason: NonNullable<CheckNowWire['reason']>, words: string): CheckNowWire => ({ started: false, reason, words })
      try {
        if (!o.runsHere()) return no('not-hub', UPSTREAM_WORDS.notHub)
        if (running) return no('busy', UPSTREAM_WORDS.busy)
        let f: UpstreamFile
        try {
          f = o.store.read()
        } catch {
          return no('unreadable', UPSTREAM_WORDS.unreadable)
        }
        const t = now()
        // a last check stamped in the future (the clock was stepped back) is a check made now: the gap holds (settled to now, so it ends 10 minutes from here, not when the old clock is reached)
        try {
          f = o.store.change(x => settleStamps(x, t), 'clock settled')
        } catch {
          // still read as 'now' below
        }
        if (f.lastManualAt !== null && t - f.lastManualAt < UPSTREAM_MANUAL_GAP_MS) return no('too-soon', UPSTREAM_WORDS.tooSoon)
        const held = holdWords(f, t)
        if (held.reason !== null) return no(held.reason, held.words ?? UPSTREAM_WORDS.budget)
        try {
          o.store.change(x => ({ ...x, lastManualAt: t }), 'check asked for')
        } catch (e) {
          return no(e instanceof UpstreamError && e.kind === 'unreadable' ? 'unreadable' : 'busy', e instanceof UpstreamError && e.kind === 'unreadable' ? UPSTREAM_WORDS.unreadable : UPSTREAM_WORDS.write)
        }
        running = true
        // the run starts on its own turn: this answer goes back first, and the run's network waits never hold a request
        setTimeout(() => {
          running = false
          void run('person')
        }, 0).unref?.()
        return { started: true, reason: null, words: null }
      } catch {
        return no('busy', UPSTREAM_WORDS.busy)
      }
    },
    status() {
      const t = now()
      let f: UpstreamFile | null = null
      try {
        f = o.store.read()
      } catch {
        f = null
      }
      const held = f ? holdWords(f, t) : { words: UPSTREAM_WORDS.unreadable, until: null, reason: null }
      let next: number | null = null
      if (f && o.runsHere()) {
        try {
          next = nextDueAt(f, t, startedAt, firstDelayMs)
        } catch {
          next = null
        }
      }
      return {
        runs: o.runsHere(),
        running,
        intervalHours: UPSTREAM_RUN_EVERY_MS / 3_600_000,
        nextCheckAt: next === null || !Number.isFinite(next) ? null : new Date(next).toISOString(),
        lastRunAt: f?.lastRunAt ?? null,
        lastRun: f?.lastRun ?? null,
        callsUsed: f ? pruneCalls(f.calls, t).length : 0,
        callsMax: UPSTREAM_CALLS_PER_WINDOW,
        windowHours: UPSTREAM_WINDOW_MS / 3_600_000,
        holdWords: held.words,
        holdUntil: held.until === null ? null : new Date(held.until).toISOString(),
      }
    },
  }
}
