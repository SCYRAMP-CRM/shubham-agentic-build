import { existsSync, readFileSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { CRM_CLOUD_REASONS } from '../../../shared/crm-cloud.ts'
import { writeAtomic } from '../../config.ts'
import { dirOf, layout, REMOVED_DIR } from '../local-sync-plan.ts'
import { createDownloads } from './downloads.ts'
import { createPinSync, notBroughtWords } from './pins.ts'
import { batchesOf, emptyPlaceState, MAX_PLACED, nodeState, planPass, relKey, removableCopies, type PlaceState } from './plan.ts'
import type { MainMessage, PlaceholderInfo, ScanEntry, StartResult, WorkerEvent, WorkerStart } from './protocol.ts'
import { CLOUD_STATE_DIR } from './settings.ts'
import { createStatusIcons, type IconState, type StatusIcons } from './states.ts'
import { ATTR } from './codes.ts'
import { CloudStartError, type CloudHost, type CloudHostOptions, type CloudHostStatus, type CloudIgnored, type CloudKeeping, type CloudPending, type CloudRecord, type WorkerLike } from './types.ts'
import { adoptOwn, backRel, ignoreRule, INFO_PER_LOOK, infoCandidates, isExcludedAttr, readLocal, slashRel, underRemoved, type LocalLook } from './up.ts'
import { createUpRunner, type RefusedRow, type UpFile } from './up-run.ts'
import { planDisables, usersCut, USERS_WORDS, type UsersCut } from './users-part.ts'
import type { CrmFilesService } from '../service.ts'
import { isPermanent } from '../spool.ts'
import { syncReason } from '../sync-log.ts'
import { createBoundedLog, createPhases, routesWords, type Phases } from '../speed-log.ts'

// F-420 phase 1: the cloud folder's HOST on the agent's main thread, loaded only when the folder is turned on (control.ts imports it lazily). It runs the worker thread (worker.ts: Windows'
// calls), answers Windows' questions with the CRM files service, and keeps what the status shows. The worker is the crash boundary of the JavaScript side: a worker that ends by itself is
// reported in plain words (control.ts: state 'error', one button), never restarted in a loop and never replaced by another way. A native fault ends the whole agent; the marker of control.ts
// catches that at the next start.

/** How long one call into the worker may take (a batch of placeholders, a registration) before it counts as failed. */
const CALL_MS = 60_000
/** How long a stop may take before the worker is ended anyway. */
const STOP_MS = 20_000

/** F-451 step 0: a pass is "quiet" (not told one by one) when it did nothing, took less than this and asked the CRM for no more than PASS_QUIET_CALLS things; QUIET_SAY quiet passes are told as one line. */
const PASS_SLOW_MS = 1_000
const PASS_QUIET_CALLS = 6
const QUIET_SAY = 30
/** A pass every minute while the folder is served (the CRM's new, changed, moved and removed files). */
const PASS_EVERY_MS = 60_000
/** The page's Keep on this PC pins are looked at this often while the folder is served. */
const PAGE_EVERY_MS = 3_000
/** What the agent placed (plan.ts PlaceState), kept across restarts. */
export const PLACED_FILE = 'placed.json'
/** HRESULT_FROM_WIN32(ERROR_CLOUD_FILE_NOT_IN_SYNC = 377, "The file is not in sync with the cloud."): the file was changed on this PC. */
const NOT_IN_SYNC = 0x80070179
// F-420 phase 2:
/** A change in the folder brings a pass this long after the last one ("This PC's folder" waits 3 s too). */
const CHANGED_PASS_MS = 3_000
/** A pass that left work for the next (a change seen while it ran, a folder list it needs) is followed this soon. */
const AGAIN_MS = 3_000
/** A file that waits to be still is looked at again this long after the still time (as local-sync: stableMs + 1 s). */
const STILL_EXTRA_MS = 1_000
/** Files listed with their state in the status (the counts have all). */
const PENDING_MAX = 50
/** F-420 keep fix: kept files brought per pass (the rest at the next), and how long one that did not come waits before it is tried again (doubling, at most KEEP_RETRY_MAX_MS). */
const KEEP_PER_PASS = 20
const KEEP_RETRY_MS = 60_000
const KEEP_RETRY_MAX_MS = 30 * 60_000
/** F-420 keep fix 2 (K1): how long one download of a kept file or folder (the worker's hydrate) may take as a call; past it it is slow, not failed (see `bringing`). */
const KEEP_CALL_MS = 10 * 60_000
/** What the status says of a kept file whose download is slow. */
export const KEEP_SLOW = 'It is taking long to come (a big file, a slow line, or many files at once); it is still being brought.'
/** F-430 part B: items the ignore rules keep out marked (or unmarked) per pass, and how long one a program holds waits before it is tried again (doubling, at most 30 min). */
const EXCLUDE_PER_PASS = 100
const EXCLUDE_RETRY_MS = 60_000
/** Custom icons set or cleared per pass (one Windows call each); the rest at the next pass. */
const ICONS_PER_PASS = 200
/** After a file with a custom icon left its place (the person renamed or moved it, the icon going with it), files new in the folder are cleared of an icon they should not have, this long. */
const ORPHAN_MS = 10 * 60_000
/** Which files carry a custom icon (so a restart clears what is no longer wanted). */
export const ICONS_FILE = 'icons.json'
/** F-430 (Agent 1, Alter): the refusals the CRM gave for good, kept across a restart so a refused file is not sent again by every start (up-run.ts). */
export const REFUSED_FILE = 'refused.json'
/** F-420 fixes (F1): while a pass makes many placeholders, the record of what is made is saved at least this often (and always at the end of the pass, whatever happened). */
const SAVE_EVERY_MS = 2_000
/** F-420 fixes (F3): names tried in "Removed in CRM" for one file (its own, then "2 - <name>" ...) before it waits for the next pass. */
const RETIRE_TRIES = 10

function readShown(file: string): Map<string, { rel: string; state: IconState }> {
  const m = new Map<string, { rel: string; state: IconState }>()
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { shown?: { rel?: unknown; state?: unknown }[] }
    for (const x of j.shown ?? []) if (typeof x.rel === 'string' && (x.state === 'waiting' || x.state === 'failed' || x.state === 'ignored')) m.set(relKey(x.rel), { rel: x.rel, state: x.state })
  } catch {
    // none yet
  }
  return m
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split(String.fromCharCode(10))[0].slice(0, 300)
const hexOf = (n: number) => `0x${(n >>> 0).toString(16).padStart(8, '0')}`

function readPlaced(file: string): PlaceState {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as PlaceState
    if (j && j.v === 1 && j.items && typeof j.items === 'object') return { v: 1, items: j.items, missing: j.missing ?? {} }
  } catch {
    // none yet
  }
  return emptyPlaceState()
}

/** The refusals kept on disk: only well-formed rows are taken (a damaged file is a file with none). */
function readRefused(file: string): RefusedRow[] {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { v?: number; rows?: unknown }
    if (j && j.v === 1 && Array.isArray(j.rows)) {
      return j.rows
        .filter((r): r is RefusedRow => !!r && typeof r.key === 'string' && typeof r.why === 'string' && typeof r.sig === 'string' && typeof r.until === 'number' && Number.isFinite(r.until))
        .map(r => ({ key: r.key, why: r.why.slice(0, 300), sig: r.sig, until: r.until }))
        .slice(0, 2_000)
    }
  } catch {
    // none yet
  }
  return []
}

const makeWorker = (data: WorkerStart): WorkerLike => new Worker(new URL('./worker.ts', import.meta.url), { workerData: data }) as unknown as WorkerLike

/** The answer of a call that came after its time was up. */
type LateAnswer = { ok: boolean; value?: unknown; error?: string }

/** A worker with calls that are answered (or time out) and its events. */
function connectWorker(w: WorkerLike, events: { onEvent(e: WorkerEvent): void; onExit(code: number): void; onError(e: Error): void }, callMs = CALL_MS) {
  let seq = 0
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>()
  /** F-420 fixes (F6): calls that timed out but whose answer is still awaited (the worker is ended only once it has answered: a call into Windows may still be out). Keep fix 2: given the answer. */
  const late = new Map<number, (answer: LateAnswer) => void>()
  let gone = false
  w.on('message', ((m: WorkerEvent & { record?: CloudRecord }) => {
    if (m.type === 'result') {
      const x = waiting.get(m.seq)
      if (!x) {
        const after = late.get(m.seq)
        late.delete(m.seq)
        after?.(m.ok ? { ok: true, value: m.value } : { ok: false, error: m.error })
        return
      }
      waiting.delete(m.seq)
      clearTimeout(x.timer)
      if (m.ok) x.resolve(m.value)
      else x.reject(Object.assign(new Error(m.error), m.record ? { record: m.record } : {}, { answered: true }))
      return
    }
    events.onEvent(m)
  }) as never)
  w.on('error', ((e: Error) => events.onError(e)) as never)
  w.on('exit', ((code: number) => {
    gone = true
    for (const x of waiting.values()) {
      clearTimeout(x.timer)
      x.reject(new Error('the folder\'s worker stopped'))
    }
    waiting.clear()
    late.clear()
    events.onExit(code)
  }) as never)
  return {
    /** `onLate`: run when a call that timed out is answered after all, with its answer (F-420 fixes F6: the host ends the worker only then). A timeout rejects with `timedOut`. */
    call<T>(op: string, args: unknown = null, ms = callMs, onLate?: (answer: LateAnswer) => void): Promise<T> {
      if (gone) return Promise.reject(new Error('the folder\'s worker is not running'))
      const s = ++seq
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(s)
          if (onLate) late.set(s, onLate)
          reject(Object.assign(new Error(`the folder's worker did not answer in time (${op})`), { timedOut: true }))
        }, ms)
        timer.unref?.()
        waiting.set(s, { resolve: resolve as (v: unknown) => void, reject, timer })
        w.postMessage({ type: 'call', seq: s, op, args } satisfies MainMessage)
      })
    },
    send(m: MainMessage) {
      if (!gone) w.postMessage(m)
    },
    gone: () => gone,
  }
}

export function createCloudHost(o: CloudHostOptions): CloudHost {
  const data: WorkerStart = { folder: o.folder, provider: o.provider, name: o.name, tag: o.tag }
  let w: WorkerLike | null = null
  let link: ReturnType<typeof connectWorker> | null = null
  /** F-420 fixes 2 (R2): the current worker's end, and (while one was left to finish a stop or a start) that same promise. */
  let exited: Promise<void> = Promise.resolve()
  let held: Promise<void> | null = null
  let running = false
  let stopping = false
  let entry = false
  let record: CloudRecord | null = null
  const errors: CloudHostStatus['errors'] = []
  /** The last pass's notes, and the last few about keeping and freeing (newest first). */
  const notes = new Set<string>()
  const pinNotes: string[] = []
  const statePath = path.join(o.dir, CLOUD_STATE_DIR, PLACED_FILE)
  let state = readPlaced(statePath)
  let counts: CloudHostStatus['counts'] = { folders: 0, files: 0, cloudOnly: 0, onThisPc: 0, kept: 0, waitingForSize: 0 }
  let lastPass: CloudHostStatus['lastPass'] = null
  // F-451 step 0: the pass counts (and the passes that did nothing, said in one line now and then, never one line each)
  const passCounts = { started: 0, finished: 0, failed: 0, quiet: 0 }
  const quietRun = { n: 0, ms: 0, max: 0, calls: 0 }
  let passing: Promise<void> | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let pageTimer: ReturnType<typeof setInterval> | null = null
  // ---- F-420 phase 2: the write side ----
  const refusedPath = path.join(o.dir, CLOUD_STATE_DIR, REFUSED_FILE)
  const up = createUpRunner({
    pc: o.pc ?? os.hostname(),
    stableMs: o.stableMs,
    log: o.log,
    refused: {
      load: () => readRefused(refusedPath),
      save: rows => {
        try {
          writeAtomic(refusedPath, JSON.stringify({ v: 1, rows }))
        } catch (e) {
          o.log?.warn(`cloud folder: what the CRM refused could not be kept (${errText(e)})`)
        }
      },
    },
  })
  /** Explorer's custom icons (null in a test that gives none; the real helper otherwise, made at each start, its process started only when an icon is to be set). */
  let icons: StatusIcons | null = null
  const makeIcons = (): StatusIcons | null => (o.icons === undefined ? createStatusIcons({ log: o.log }) : o.icons)
  const shownPath = path.join(o.dir, CLOUD_STATE_DIR, ICONS_FILE)
  const shown = readShown(shownPath)
  let orphansUntil = 0
  /** The projects whose folders the CRM's list must have (a folder made here, local-sync's needGroups). */
  let askGroups = new Set<string>()
  let again = false
  let soon: ReturnType<typeof setTimeout> | null = null
  let waitingForSize = 0
  let pending: CloudPending[] = []
  let countsAt: string | null = null
  // ---- F-430 part B: what the ignore rules keep out ----
  /** Folders kept out and marked so at the last look: the scan does not look into them (their files take Windows' mark by themselves). */
  let skipDirs: string[] = []
  /** Items whose marking failed (a program holds them): not tried again before `next`. */
  const excludeFails = new Map<string, { n: number; next: number }>()
  let ignoredList: CloudIgnored[] = []
  let ignoredCount = 0
  let ignoredTop: { rel: string; dir: boolean }[] = []
  const scanNow = (l: NonNullable<typeof link>) => l.call<ScanEntry[]>('scan', { skip: skipDirs })
  /** What the write side did that the person should see (a move the CRM refused, put back), newest first. */
  const upNotes: string[] = []
  // ---- F-426: the Users folder ----
  /** Since when each of the caller's own personal items has been missing here (a delete that is hidden in the CRM once it is still). */
  let goneSince = new Map<string, number>()
  /** Personal items the CRM refused to hide: they come back, and are not asked again while missing. */
  const refused = new Set<string>()
  /** Records whose item was seen in its place during this run (a delete counts only after that: users-part.ts `seen`). Emptied at each start. */
  const seenHere = new Set<string>()
  const noteSeen = (entries: readonly ScanEntry[]) => {
    const disk = new Set(entries.filter(e => e[1] !== ATTR.INVALID).map(([r]) => relKey(r)))
    for (const [id, it] of Object.entries(state.items)) if (!it.removed && disk.has(relKey(it.rel))) seenHere.add(id)
    for (const id of [...seenHere]) if (!state.items[id]) seenHere.delete(id)
  }
  /** Folders kept by Windows alone at the last look (a new placeholder in one of Users is kept too: pins.ts WINDOWS_KEPT). */
  let pinnedDirs = new Set<string>()
  const notePinned = (entries: readonly ScanEntry[]) => {
    pinnedDirs = new Set(entries.filter(([, a]) => a !== ATTR.INVALID && a & ATTR.DIRECTORY && a & ATTR.PINNED).map(([r]) => relKey(r)))
  }
  /** F-426: the Users folder now (the service's usersTree, apart from syncTree). A service without one has no Users; a failed look is 'unknown' (everything of Users held). */
  async function usersNow(svc: CrmFilesService): Promise<UsersCut> {
    if (!svc.usersTree) return usersCut({ state: 'off', nodes: [], listed: [], held: [], more: false })
    try {
      return usersCut(await svc.usersTree())
    } catch {
      return usersCut(null)
    }
  }
  /** The CRM's whole tree for the folder: syncTree ("This PC's folder"'s, untouched) and the Users folder beside it. */
  async function crmTree(svc: CrmFilesService) {
    // F-451 step 3: the pass the minute timer started shares the CRM's list with the keep-tree look; a pass a change in the folder brought (a file changed or made here, a folder list it needs) looks at the CRM as before.
    const periodic = periodicPass
    periodicPass = false
    const [tree, users] = await Promise.all([svc.syncTree(askGroups, periodic ? { periodic: true } : undefined), usersNow(svc)])
    return { placed: layout([...tree, ...users.nodes], 'windows'), users }
  }

  const error = (name: string, why: string) => {
    errors.unshift({ name, error: why, at: new Date().toISOString() })
    errors.length = Math.min(errors.length, 20)
  }
  // A file only in the CRM, opened by a program: its bytes from the CRM files service (downloads.ts).
  const downloads = createDownloads({
    speed: createBoundedLog(o.log),
    service: o.service,
    signedIn: o.signedIn,
    send: m => link?.send(m),
    placeOf: id => {
      const it = state.items[id]
      return it && !it.dir && !it.removed ? { name: path.win32.basename(it.rel), folder: path.win32.dirname(it.rel) === '.' ? '' : path.win32.dirname(it.rel), crmAt: it.crmAt ?? null } : null
    },
    // F-420 fixes (F5): a file changed in the CRM since it was placed was opened: its new version is put in place by a pass soon
    changed: () => schedule(AGAIN_MS),
    // F-451 step 2: a file (or a folder above it) that the host is bringing as a KEPT file is a kept file's download: it waits behind a person's opens and leaves a place free for them
    bulk: id => {
      const it = state.items[id]
      return !!it && !it.removed && bringingOf(it.rel) !== null
    },
    freeBytes: async () => {
      const s = await statfs(o.folder)
      return Number(s.bavail) * Number(s.bsize)
    },
    error,
    partBytes: o.partBytes,
  })

  /** The placed files and folders by path (lower case): what Windows' events about a path are in the CRM. */
  let byRel = new Map<string, { id: string; dir: boolean }>()
  const index = () => (byRel = new Map(Object.entries(state.items).filter(([, it]) => !it.removed).map(([id, it]) => [relKey(it.rel), { id, dir: it.dir }])))
  index()
  const call = <T>(op: string, args: unknown): Promise<T> => (link && running ? link.call<T>(op, args) : Promise.reject(new Error('the folder is not served')))
  // ONE pin state: Windows' "Always keep" / "Free up space" and the app's "Keep on this PC" (pins.ts).
  const pinSync = createPinSync({
    pins: o.pins,
    lookup: rel => {
      const at = byRel.get(relKey(rel))
      if (!at) return null
      const ancestors: string[] = []
      for (let p = path.win32.dirname(rel); p && p !== '.'; p = path.win32.dirname(p)) {
        const up = byRel.get(relKey(p))
        if (up) ancestors.push(up.id)
      }
      return { ...at, ancestors }
    },
    relOf: id => {
      const it = state.items[id]
      return it && !it.removed ? { rel: it.rel, dir: it.dir } : null
    },
    call,
    note: text => {
      if (!pinNotes.includes(text)) pinNotes.unshift(text)
      pinNotes.length = Math.min(pinNotes.length, 5)
    },
    error,
    // F-426: a new placeholder in a folder of Users that Windows keeps
    keptByWindows: rel => {
      for (let p = path.win32.dirname(rel); p && p !== '.'; p = path.win32.dirname(p)) if (pinnedDirs.has(relKey(p))) return true
      return false
    },
    // F-420 keep fix: a kept file whose bytes did not come: said in the status with the download's own words, tried again later (keepUp)
    notBrought: (rel, hr) => {
      const id = byRel.get(relKey(rel))?.id
      failKeep(rel, (id ? downloads.lastFailure(id) : null) ?? `Windows did not get its bytes (${hr}).`)
    },
    // F-420 keep fix 2 (K1, K2): the bytes outside the chain of pin changes, once per path, a slow one still "bringing"
    bring: rel => bring(rel),
    bringingAt: rel => {
      const k = relKey(rel)
      return [...bringing].filter(([key]) => k === key || k.startsWith(`${key}\\`) || key.startsWith(`${k}\\`)).map(([, b]) => b.finished)
    },
  })
  /** F-420 keep fix: kept files (Windows' "Always keep on this device", or the page's) whose bytes are not here: being brought, or not brought and why; for the status. */
  const keepFails = new Map<string, { rel: string; n: number; next: number; why: string }>()
  /** How long a kept file that did not come (or, K1, whose download is slow) waits before it is asked again: 1 min, doubling, at most 30 min. */
  const keepWait = (n: number) => Math.min(KEEP_RETRY_MAX_MS, (o.keepRetryMs ?? KEEP_RETRY_MS) * 2 ** (n - 1))
  const failKeep = (rel: string, why: string) => {
    const key = relKey(rel)
    const n = (keepFails.get(key)?.n ?? 0) + 1
    keepFails.set(key, { rel, n, next: Date.now() + keepWait(n), why })
  }
  /**
   * F-420 keep fix 2 (K1): the downloads ("bring its bytes here": the worker's hydrate) going on, by path (a file, or a folder for everything in it). One is asked at most once at a time: a
   * path at or under one going on is not asked again (never a second download of the same bytes). Its call may take KEEP_CALL_MS; past that it is SLOW, not failed: the worker goes on, it stays
   * here (the status says "bringing", slow), and its answer is still taken when it comes. The timeout counts as a failure for the wait (the same 1 min doubling to 30 min, per path): only once
   * that wait is over is a slow one let go and asked again (keepUp). The worker's end lets them all go.
   */
  const bringing = new Map<string, { rel: string; slow: boolean; retryAt: number; finished: Promise<void>; end(): void }>()
  /** How many times in a row a path's download was slow (its wait doubles); forgotten once it answers. */
  const slowTimes = new Map<string, number>()
  /** The worker ended (a stop, or by itself): no download of it is going on any more. */
  const letGoAll = () => {
    for (const b of [...bringing.values()]) b.end()
    slowTimes.clear()
  }
  const bringingOf = (rel: string) => {
    const k = relKey(rel)
    for (const [key, b] of bringing) if (k === key || k.startsWith(`${key}\\`)) return b
    return null
  }
  function bring(rel: string): void {
    const l = link
    if (bringingOf(rel) || !l || !running) return
    const key = relKey(rel)
    let done!: () => void
    const b = {
      rel,
      slow: false,
      retryAt: Number.POSITIVE_INFINITY,
      finished: new Promise<void>(res => (done = res)),
      end: () => {
        if (bringing.get(key) === b) bringing.delete(key)
        done()
      },
    }
    bringing.set(key, b)
    const answered = (r: unknown) => {
      b.end()
      slowTimes.delete(key)
      for (const f of (r as { failed?: { rel: string; hr: string }[] } | null)?.failed ?? []) {
        error(f.rel, notBroughtWords(f.hr))
        const id = byRel.get(relKey(f.rel))?.id
        failKeep(f.rel, (id ? downloads.lastFailure(id) : null) ?? `Windows did not get its bytes (${f.hr}).`)
      }
    }
    /** The worker could not do it at all (an error, not a list of files): said, and it waits as a failure does. */
    const couldNot = (why: string) => {
      b.end()
      slowTimes.delete(key)
      error(rel, notBroughtWords(why))
      failKeep(rel, `Windows did not get its bytes (${why}).`)
    }
    // the late answer of a slow one (its call timed out): taken now
    const late = (m: LateAnswer) => {
      if (m.ok) answered(m.value)
      else couldNot(m.error ?? 'no answer')
    }
    l.call<unknown>('hydrate', { rel }, o.keepCallMs ?? KEEP_CALL_MS, late).then(answered, (e: unknown) => {
      if ((e as { timedOut?: boolean })?.timedOut) {
        // slow, not failed: it stays "bringing"; the timeout counts as a failure for the wait before it is asked again
        const n = (slowTimes.get(key) ?? 0) + 1
        slowTimes.set(key, n)
        b.slow = true
        b.retryAt = Date.now() + keepWait(n)
        return
      }
      // the worker gone (a stop) is not this file's failure
      if (running) couldNot(errText(e))
      else b.end()
    })
  }
  let keeping: CloudKeeping[] = []
  /**
   * F-420 keep fix: at every pass, every file Windows has as kept ("Always keep on this device", PINNED) whose bytes are not here is brought (through the same path as Windows' own change:
   * the page's mark and the bytes), so a change the folder watch missed (G14) or a download that failed is not left "syncing" for ever. One that failed waits (1 min, doubling to 30 min) and
   * the status says why; at most KEEP_PER_PASS a pass, never twice at once. K4: the list is made at each pass (a download that ends changes the folder, which brings a pass within seconds).
   */
  function keepUp(entries: readonly ScanEntry[]): void {
    const t = Date.now()
    const want: string[] = []
    const list: CloudKeeping[] = []
    const kept = new Set<string>()
    for (const [rel, a] of entries) {
      if (a === 0xffffffff || !(a & ATTR.PINNED) || a & ATTR.DIRECTORY || !(a & (ATTR.OFFLINE | ATTR.RECALL_ON_DATA_ACCESS))) continue
      const key = relKey(rel)
      if (!byRel.has(key)) continue
      kept.add(key)
      const f = keepFails.get(key)
      const name = path.win32.basename(rel)
      const folder = path.win32.dirname(rel) === '.' ? '' : path.win32.dirname(rel)
      const b = bringingOf(rel)
      if (b) {
        // F-420 keep fix 2 (K1): its download is going on: "bringing" (slow ones say so), never asked twice; a slow one whose wait is over is let go and asked again below
        if (!(b.slow && b.retryAt <= t)) {
          if (list.length < PENDING_MAX) list.push({ name, folder, state: 'bringing', reason: b.slow ? KEEP_SLOW : null })
          continue
        }
        b.end()
      } else if (f && f.next > t) {
        if (list.length < PENDING_MAX) list.push({ name, folder, state: 'failed', reason: `${f.why} It is tried again by itself.` })
        continue
      }
      if (list.length < PENDING_MAX) list.push({ name, folder, state: 'bringing', reason: f ? f.why : null })
      if (want.length < KEEP_PER_PASS) want.push(rel)
    }
    // here now, or no longer kept: forgotten
    for (const key of [...keepFails.keys()]) if (!kept.has(key)) keepFails.delete(key)
    keeping = list
    // K2: through the chain of pin changes only for the page's mark (quick): the bytes are asked outside it (bring)
    if (want.length) void pinSync.windows(want.map(rel => ({ rel, pin: 'pinned' as const }))).catch(pinFail)
  }
  const pinFail = (e: unknown) => {
    if (running) error('(keep on this PC)', `Keeping or freeing did not finish (${errText(e)}). It is tried again.`)
  }

  function onEvent(e: WorkerEvent) {
    if (e.type === 'log') o.log?.info(e.line)
    else if (e.type === 'fetch') downloads.ask(e.asks)
    else if (e.type === 'cancel') downloads.cancel(e.transfers)
    else if (e.type === 'pins') pinSync.windows(e.changes).catch(pinFail)
    else if (e.type === 'changed') schedule(o.changedPassMs ?? CHANGED_PASS_MS)
  }

  /**
   * F-451 quiet passes: the text of placed.json as it was last written. A pass that placed nothing new wrote the same file again (476 KB at 3,000 files, about 2 MB at V4's 12,778 entries; every minute, and every
   * 3 s while a folder is busy): it is not written again while the text is the same and the file is there (a file taken away from under the agent is written back, as it always was). A write that failed is
   * not remembered, so the next pass tries it again.
   */
  let placedText: string | null = null
  function remember(next: PlaceState) {
    state = next
    index()
    try {
      const text = JSON.stringify(next)
      if (text === placedText && existsSync(statePath)) return
      writeAtomic(statePath, text)
      placedText = text
    } catch (e) {
      o.log?.warn(`cloud folder: what it placed could not be kept (${errText(e)})`)
    }
  }

  /** F-420 phase 2: the folder looked at, and what was changed HERE (works signed out too: a changed file shows its sync arrows at once). */
  async function lookAt(l: NonNullable<typeof link>, entries: ScanEntry[]): Promise<LocalLook & { infos: Map<string, PlaceholderInfo | null>; complete: boolean }> {
    const rels = infoCandidates(entries, state)
    const infos = new Map<string, PlaceholderInfo | null>()
    if (rels.length) for (const r of await l.call<{ rel: string; ph: PlaceholderInfo | null }[]>('infos', { rels })) infos.set(relKey(r.rel), r.ph)
    // F-426: every placeholder at an unknown place was asked about (none left for the next look)
    const look = Object.assign(readLocal({ entries, state, infos }), { infos, complete: rels.length < INFO_PER_LOOK })
    // Windows says these hold only the CRM's bytes: their records take the size and time on disk (a CRM update, or the first look after phase 1)
    for (const b of look.baseline) {
      const it = state.items[b.id]
      if (it) Object.assign(it, { size: b.size, mtime: b.mtime })
    }
    // Changed here but still "in sync" for Windows (it keeps a written file so): told it is NOT, so Explorer shows the sync arrows and Windows itself refuses to free it.
    const mark = [...look.changed].map(id => state.items[id]?.rel).filter((rel): rel is string => !!rel && infos.get(relKey(rel))?.inSync === true)
    if (mark.length) await l.call('pending', { rels: mark })
    return look
  }

  /**
   * F-451 step 0: a pass, counted and timed: how long each part took, the CRM calls it made by route, and ONE log line when the pass was not a quiet one (it changed something, failed, stopped early, took a second
   * or more, or asked the CRM for more than a few things); quiet passes are counted and said in one line every QUIET_SAY passes and before the next line of a pass that was not. No file name or id in any line.
   */
  async function doPass(): Promise<void> {
    const svc = o.service()
    if (!link || !running || !svc) return
    const tally = svc.callTally?.()
    const before = tally?.counts() ?? {}
    const ph = createPhases()
    const was = lastPass
    const no = ++passCounts.started
    let failed = false
    try {
      await doPassWork(ph)
    } catch (e) {
      failed = true
      throw e
    } finally {
      ph.mark('rest')
      const calls = tally ? tally.since(before) : {}
      const callN = Object.values(calls).reduce((a, b) => a + b, 0)
      const ms = ph.total()
      const finished = lastPass !== was && lastPass !== null
      if (finished && lastPass) lastPass = { ...lastPass, phases: ph.out, crmCalls: calls }
      if (failed) passCounts.failed++
      else passCounts.finished++
      const did = finished && lastPass ? lastPass.created + lastPass.updated + lastPass.moved + lastPass.removed + lastPass.failed + (lastPass.sent ?? 0) + (lastPass.movedHere ?? 0) + (lastPass.keptBeside ?? 0) + (lastPass.putBack ?? 0) + (lastPass.sendFailed ?? 0) : 0
      const quiet = finished && !failed && did === 0 && ms < PASS_SLOW_MS && callN <= PASS_QUIET_CALLS
      if (quiet) {
        passCounts.quiet++
        quietRun.n++
        quietRun.ms += ms
        quietRun.max = Math.max(quietRun.max, ms)
        quietRun.calls += callN
      }
      if (quietRun.n > 0 && (!quiet || quietRun.n >= QUIET_SAY)) {
        o.log?.info(`cloud folder: ${quietRun.n} quiet pass(es): ${Math.round(quietRun.ms / quietRun.n)} ms on average, ${quietRun.max} ms at most, ${quietRun.calls} CRM call(s) in all`)
        quietRun.n = quietRun.ms = quietRun.max = quietRun.calls = 0
      }
      if (!quiet) {
        const l = finished && lastPass ? lastPass : null
        const what = failed ? 'FAILED' : l ? `created ${l.created}, updated ${l.updated}, moved ${l.moved}, removed ${l.removed}, failed ${l.failed}, sent ${l.sent ?? 0}` : 'stopped early (signed out, or the CRM list could not be read)'
        o.log?.info(`cloud folder: pass ${no} ${ms} ms (${Object.entries(ph.out).map(([k, v]) => `${k} ${v}`).join(', ')}); CRM calls ${callN}${callN ? ` (${routesWords(calls)})` : ''}; ${what}`)
      }
    }
  }

  async function doPassWork(ph: Phases): Promise<void> {
    const l = link
    const svc = o.service()
    if (!l || !running || !svc) return
    const t0 = Date.now()
    let entries = await scanNow(l)
    up.seen(entries, Date.now())
    noteSeen(entries)
    let look = await lookAt(l, entries)
    ph.mark('scan')
    if (!o.signedIn()) {
      notes.add(CRM_CLOUD_REASONS.signedOut)
      // what changed here waits for the sign-in (nothing is lost: it stays on this PC)
      const waiting = new Map(up.files())
      for (const id of look.changed) {
        const it = state.items[id]
        if (it) waiting.set(relKey(it.rel), { rel: it.rel, state: 'waiting', reason: CRM_CLOUD_REASONS.signedOutWaits })
      }
      remember(state)
      await showIcons(l, entries, waiting)
      recount(entries, waiting)
      return
    }
    notes.delete(CRM_CLOUD_REASONS.signedOut)
    // the CRM's tree: syncTree and (F-426) the Users folder beside it
    let placed: ReturnType<typeof layout>
    let users: UsersCut
    try {
      ;({ placed, users } = await crmTree(svc))
    } catch (e) {
      error('(the CRM\'s list)', `The CRM's list of files could not be read (${errText(e)}). The folder shows what it had.`)
      remember(state)
      recount(entries, up.files())
      return
    }
    ph.mark('tree')
    notePinned(entries)
    // F-420 fixes (F1): placeholders the agent made whose record was lost (a stop between making them and saving it) are taken back by the CRM id each carries, before anything decides
    // about them (otherwise they would look like the person's files at the CRM's places).
    const own = adoptOwn({ entries, infos: look.infos, state, placed })
    if (own.length) {
      for (const a of own) state.items[a.id] = a.item
      remember(state)
      o.log?.info(`cloud folder: ${own.length} placeholder(s) made before, without a record, were taken back by their CRM id`)
      look = await lookAt(l, entries)
    }
    // 1. This PC's own work first (the write side): sends, moves and renames, changed copies kept beside.
    const ignores = look.ignoreFiles.length ? (await l.call<{ rel: string; text: string }[]>('ignores', { rels: look.ignoreFiles.map(backRel) })).map(x => ({ folder: dirOf(slashRel(x.rel)), text: x.text })) : []
    // F-426: a person folder of Users has all its folders listed (a folder made here may go up there)
    const u = await up.pass({ call: (op, args) => l.call(op, args), svc, root: o.folder, state, entries, look, placed, ignores, groupsListed: new Set([...askGroups, ...users.listed]) })
    ph.mark('up')
    const wanted = new Set(u.needGroups)
    if (u.needGroups.some(g => !askGroups.has(g)) || u.again) again = true
    askGroups = wanted
    for (const r of u.renamed) moveShown(r.from, r.to)
    for (const n of u.notes) upNotes.unshift(n)
    upNotes.length = Math.min(upNotes.length, 10)
    /** The CRM's tree read again after a change made from here; false: it could not be (the placeholders' pass waits for the next list). */
    const reread = async (): Promise<boolean> => {
      try {
        ;({ placed, users } = await crmTree(svc))
        return true
      } catch (e) {
        // what was sent is sent; the placeholders' pass waits for the next list
        error('(the CRM\'s list)', `The CRM's list of files could not be read (${errText(e)}). The folder shows what it had.`)
        remember(state)
        recount(entries, up.files())
        return false
      }
    }
    if (u.crmChanged && !(await reread())) return
    if (u.pathsChanged) entries = await scanNow(l)
    // 1b. F-426: the caller's own personal items deleted here are hidden in the CRM (DISABLED: kept there, never removed); anything else of the CRM deleted here comes back (2. below)
    const deletes = await hideDeleted(svc, entries, look, placed, users, u.movedAside)
    if (deletes.hidden && !(await reread())) return
    // 2. The CRM's tree made into placeholders (phase 1).
    // A file or folder moved or renamed here whose move is not done yet holds its old place: it is not made again meanwhile (nor what was in a held folder); F-426: nor a personal item deleted
    // here whose delete is not decided yet.
    const onDisk = new Set(entries.map(([r]) => relKey(r)))
    for (const from of [...u.hold, ...deletes.hold]) {
      const f = relKey(from)
      onDisk.add(f)
      for (const it of Object.values(state.items)) if (relKey(it.rel).startsWith(`${f}\\`)) onDisk.add(relKey(it.rel))
    }
    if (deletes.hold.length) stillTimer(STILL_EXTRA_MS + (o.stableMs ?? 10_000))
    if (users.more) again = true
    const { plan, next } = planPass({ placed, state, onDisk, now: Date.now(), hold: users.hold })
    ph.mark('plan')
    const done = { created: 0, updated: 0, moved: 0, removed: 0, failed: 0 }
    const made: string[] = []
    // F-420 fixes (F1): what this pass has DONE so far, so the record saved is always what is on disk: after each batch of new placeholders (at most every SAVE_EVERY_MS), and in a
    // `finally` whatever happens to the rest of the pass (a call that fails or does not answer in time). A step not done keeps what was on record, and the next pass tries it again.
    const did = { move: new Set<string>(), create: new Set<string>(), update: new Set<string>(), remove: new Set<string>() }
    const asDone = (): PlaceState => {
      const s: PlaceState = { v: 1, items: { ...next.items }, missing: { ...next.missing } }
      for (const m of plan.move) if (!did.move.has(m.id) && state.items[m.id]) s.items[m.id] = state.items[m.id]
      for (const c of plan.create) {
        if (did.create.has(c.id)) continue
        if (state.items[c.id]) s.items[c.id] = state.items[c.id]
        else delete s.items[c.id]
      }
      for (const u of plan.update) if (!did.update.has(u.id) && s.items[u.id]) s.items[u.id] = { ...(state.items[u.id] ?? s.items[u.id]), rel: s.items[u.id].rel }
      for (const x of plan.remove) {
        if (did.remove.has(x.id) || !state.items[x.id]) continue
        s.items[x.id] = state.items[x.id]
        s.missing[x.id] = state.missing[x.id] ?? 1
      }
      return s
    }
    const left: string[] = []
    let savedAt = Date.now()
    try {
      for (const m of plan.move) {
        try {
          await l.call('move', { from: m.from, to: m.to })
          did.move.add(m.id)
          done.moved++
          moveShown(m.from, m.to)
        } catch (e) {
          done.failed++
          error(m.to, `It could not be moved to its new place (${errText(e)}).`)
        }
      }
      for (const b of batchesOf(plan.create)) {
        const results = await l.call<number[]>('create', b)
        b.items.forEach((it, k) => {
          if (results[k] === 0) {
            did.create.add(it.id)
            done.created++
            made.push(it.id)
          }
          else {
            done.failed++
            error(it.rel, `Windows did not make it (${hexOf(results[k])}); it is tried again.`)
          }
        })
        if (Date.now() - savedAt >= SAVE_EVERY_MS) {
          remember(asDone())
          savedAt = Date.now()
        }
      }
      for (const x of plan.update) {
        // one at a time, each on its own: a failure (or no answer in time) is that file's alone, the rest of the pass goes on
        let r: number | { open: string } | null
        try {
          r = await l.call<number | { open: string }>('update', x)
        } catch (e) {
          r = null
          error(x.rel, `The CRM's new version could not be put in its place (${errText(e)}); it is tried again.`)
        }
        if (r === 0) {
          did.update.add(x.id)
          done.updated++
          // at once, before the next message of the worker: a kept file's new bytes are being brought now, and a download is served only for the version on record (F5)
          if (next.items[x.id]) state.items[x.id] = next.items[x.id]
        } else {
          // Not now (in use, or changed on this PC): what was on record stays (its place as the CRM has it now), so the next pass tries again.
          done.failed++
          if (r !== null) error(x.rel, typeof r === 'number' && (r | 0) === (NOT_IN_SYNC | 0) ? 'It was changed on this PC, so the CRM\'s new version did not replace it.' : 'It is open in a program; the CRM\'s new version comes when it is closed.')
        }
      }
      for (const x of plan.remove) {
        let r: 'removed' | 'kept' | 'gone' | 'busy'
        try {
          r = await l.call<'removed' | 'kept' | 'gone' | 'busy'>('remove', { rel: x.rel, dir: x.dir })
        } catch (e) {
          error(x.rel, `It could not be looked at (${errText(e)}); it is tried again.`)
          continue
        }
        // F-420 fixes 2 (S3): only in the CRM but kept, in use or not in step right now: its record stays and it is tried again at the next pass
        if (r === 'busy') continue
        if (r === 'kept') {
          // F-420 fixes (F3): it holds something of this PC's (its bytes, a change, the person's own files in a folder): it moves into "Removed in CRM" (as "This PC's folder" does),
          // keeps a record marked so, and is never sent up or made again in the CRM from here. A move that cannot be made now is tried at the next pass (the record stays as it was).
          const to = await retire(l, x)
          if (!to) continue
          const { settle: _settle, ...was } = state.items[x.id] ?? { rel: x.rel, dir: x.dir, version: null, size: 0 }
          next.items[x.id] = { ...was, rel: to, removed: true }
          moveShown(x.rel, to)
          if (!x.dir) left.push(x.rel)
        }
        did.remove.add(x.id)
        if (r === 'removed') done.removed++
      }
    } finally {
      remember(asDone())
    }
    ph.mark('make')
    // 3. Windows told about what is in step now and was not yet (sent before, open in a program then).
    if (Object.values(state.items).some(it => it.settle)) {
      const at = new Map(entries.map(e => [relKey(e[0]), e]))
      for (const [id, it] of Object.entries(state.items)) {
        if (!it.settle) continue
        const e = at.get(relKey(it.rel))
        if (!e) continue
        const r = await l.call<number | 'changed' | { open: string }>('settle', { rel: it.rel, id, dir: it.dir, size: it.dir ? undefined : it.size, mtime: it.dir ? undefined : it.mtime }).catch(() => -1)
        if (r === 0) delete it.settle
      }
      remember(state)
    }
    // new placeholders inside a kept folder are kept too; and the page's pins are followed (the first pass applies them all)
    await pinSync.placed(made).catch(pinFail)
    await pinSync.page().catch(pinFail)
    ph.mark('pins')
    // 4. The icons and the counts, from the folder as it is now.
    let now = await scanNow(l)
    // F-430 part B: what the ignore rules keep out is marked so (Windows' "excluded"; Explorer: Ignored), never shown as syncing or waiting; a rescan follows what was marked
    const marked = await markIgnored(l, now, ignores)
    if (marked.changed) now = await scanNow(l)
    if (marked.more) again = true
    noteSeen(now)
    waitingForSize = plan.waitingForSize
    await showIcons(l, now, up.files())
    recount(now, up.files())
    counts = ignoredCount > 0 ? { ...counts, ignored: ignoredCount } : counts // absent = none: with nothing kept out the status is exactly what it was before F-430 part B
    // F-420 keep fix: what Windows has as kept is brought here (or said why not)
    keepUp(now)
    // Something waits to be still (being written or edited, a move being made): looked at again just after it may be, not only at the minute's pass (as local-sync does). Found by the
    // real Explorer look: a saved file otherwise waited up to a minute.
    if ([...up.files().values()].some(f => f.state === 'syncing')) stillTimer(STILL_EXTRA_MS + (o.stableMs ?? 10_000))
    notes.clear()
    // F-426: a part of Users that could not be listed is held as it is: said
    if (Object.keys(state.items).some(id => users.hold(id))) notes.add(USERS_WORDS.heldNote)
    const back = plan.cameBack.filter(r => !u.movedAside.has(relKey(r)))
    if (back.length) notes.add(`${back.length} CRM file(s) or folder(s) deleted in this folder came back (for example "${back[0]}"): nothing is ever deleted in the CRM from here. Delete it in the CRM.`)
    if (plan.blocked.length) notes.add(`${plan.blocked.length} CRM file(s) are not in the folder because a file of this PC has the same name there (for example "${plan.blocked[0]}"). It is settled at the next pass: the same bytes are taken as the CRM's, other bytes are kept beside it.`)
    if (left.length) notes.add(`${left.length} file(s) the CRM no longer lists were on this PC, so they were moved into "${REMOVED_DIR}" at the folder's top (for example "${left[0]}"); they are never sent up again from there.`)
    if (plan.overLimit) notes.add(`The CRM has more than ${MAX_PLACED.toLocaleString('en')} folders and files: ${plan.overLimit} are not in the folder.`)
    if (plan.heldRemovals) notes.add('The CRM\'s list looked incomplete, so nothing was removed from the folder this time.')
    ph.mark('finish')
    lastPass = { at: new Date().toISOString(), ms: Date.now() - t0, ...done, sent: u.counts.sent, movedHere: u.counts.moved, keptBeside: u.counts.keptBeside, putBack: u.counts.putBack, sendFailed: u.counts.failed }
  }

  /** The counts, now (phase 2: with the write side's syncing / waiting / failed). */
  function recount(entries: readonly ScanEntry[], files: ReadonlyMap<string, UpFile>) {
    const on = new Map(entries.map(([r, a]) => [relKey(r), a]))
    const c = { folders: 0, files: 0, cloudOnly: 0, onThisPc: 0, kept: 0, waitingForSize, syncing: 0, waiting: 0, failed: 0 }
    for (const it of Object.values(state.items)) {
      const a = on.get(relKey(it.rel))
      if (a === undefined || it.removed) continue
      if (it.dir) {
        c.folders++
        continue
      }
      c.files++
      const st = nodeState(a)
      if (st === 'kept') c.kept++
      else if (st === 'cloud') c.cloudOnly++
      else c.onThisPc++
    }
    const list: CloudPending[] = []
    for (const f of files.values()) {
      if (!on.has(relKey(f.rel))) continue
      c[f.state]++
      if (list.length < PENDING_MAX) list.push({ name: path.win32.basename(f.rel), folder: path.win32.dirname(f.rel) === '.' ? '' : path.win32.dirname(f.rel), state: f.state, reason: f.reason })
    }
    counts = c
    pending = list
    countsAt = new Date().toISOString()
  }

  /**
   * F-430 part B (Shubham, 5 Dec 2026: "currently ingored fiels shows sycning even if it is not sycnign whihc can give wrong message to the external fodler sync status"; "if file is ingoreed
   * sycn status also should show ignored"): a file the ignore rules keep out stayed a plain file in the folder, which Explorer shows as waiting to sync for ever (proved 5 Dec:
   * C:/saw/cloud-folder-20261205/ignored/). Each TOP-MOST kept-out item at the last look (a folder once, not what is in it; never a CRM item, never in "Removed in CRM") is given Windows'
   * "excluded" mark (its files, and those made in it later, take it with it) and the app's "Ignored" icon: never "syncing" or "waiting", and never a green tick (that would say it is safe in
   * the CRM). Bounded: EXCLUDE_PER_PASS a pass, no CRM call, a marked folder is not looked into again (the scan skips it, its changes ask for no pass), one a program holds waits (1 min,
   * doubling to 30 min). One no longer kept out (renamed to a normal name, a rule taken away) loses the mark, so the write side sees it as new at the next pass.
   */
  async function markIgnored(l: NonNullable<typeof link>, entries: readonly ScanEntry[], ignores: { folder: string; text: string }[]): Promise<{ changed: boolean; more: boolean }> {
    const rule = ignoreRule(ignores)
    const ignored = (rel: string, dir: boolean) => (!dir && path.win32.basename(rel).toLowerCase() === '.driveignore') || rule(slashRel(rel), dir)
    const t = Date.now()
    const top: { rel: string; dir: boolean; excluded: boolean }[] = []
    const include: string[] = []
    const out = new Set<string>()
    const inOut = (key: string) => {
      for (let p = path.win32.dirname(key); p && p !== '.'; p = path.win32.dirname(p)) if (out.has(p)) return true
      return false
    }
    for (const [rel, a] of entries) {
      if (a === ATTR.INVALID || underRemoved(rel)) continue
      const key = relKey(rel)
      // a CRM item is the CRM's, whatever its name; what is inside a folder kept out goes with it
      if (byRel.has(key) || inOut(key)) continue
      const dir = (a & ATTR.DIRECTORY) !== 0
      if (ignored(rel, dir)) {
        out.add(key)
        top.push({ rel, dir, excluded: isExcludedAttr(a) })
      } else if (isExcludedAttr(a)) include.push(rel)
    }
    for (const key of [...excludeFails.keys()]) if (!out.has(key)) excludeFails.delete(key)
    const due = top.filter(x => !x.excluded && (excludeFails.get(relKey(x.rel))?.next ?? 0) <= t)
    const mark = due.slice(0, EXCLUDE_PER_PASS)
    const unmark = include.slice(0, EXCLUDE_PER_PASS)
    const done = new Set<string>()
    if (mark.length) {
      const r = await l.call<(number | { open: string })[]>('exclude', { rels: mark.map(x => x.rel), on: true }).catch(() => [] as (number | { open: string })[])
      mark.forEach((x, k) => {
        const key = relKey(x.rel)
        if (r[k] === 0) {
          done.add(key)
          excludeFails.delete(key)
          return
        }
        // a program holds it (or Windows said no): tried again later, never in a loop
        const n = (excludeFails.get(key)?.n ?? 0) + 1
        excludeFails.set(key, { n, next: t + Math.min(30 * 60_000, EXCLUDE_RETRY_MS * 2 ** (n - 1)) })
      })
    }
    if (unmark.length) await l.call('exclude', { rels: unmark, on: false }).catch(() => undefined)
    if (mark.length || unmark.length) o.log?.info(`cloud folder: ${done.size} item(s) the ignore rules keep out marked as ignored, ${unmark.length} no longer kept out`)
    ignoredCount = top.length
    ignoredTop = top.slice(0, ICONS_PER_PASS)
    ignoredList = top.slice(0, PENDING_MAX).map(x => ({ name: path.win32.basename(x.rel), folder: path.win32.dirname(x.rel) === '.' ? '' : path.win32.dirname(x.rel), dir: x.dir }))
    // a folder marked (now or before) is not looked into again: its files carry Windows' mark by themselves
    skipDirs = top.filter(x => x.dir && (x.excluded || done.has(relKey(x.rel)))).map(x => x.rel)
    return { changed: done.size > 0 || unmark.length > 0, more: due.length > mark.length || include.length > unmark.length }
  }

  /** Explorer's custom icons (states.ts): an orange clock on a file that waits, a red x on one that failed; only what changed is sent to Windows, then the shell is told to redraw it. */
  async function showIcons(l: NonNullable<typeof link>, entries: readonly ScanEntry[], files: ReadonlyMap<string, UpFile>) {
    if (!icons) return
    const present = new Set(entries.map(e => relKey(e[0])))
    const want = new Map<string, { rel: string; state: IconState }>()
    for (const [, f] of files) if ((f.state === 'waiting' || f.state === 'failed') && present.has(relKey(f.rel))) want.set(relKey(f.rel), { rel: f.rel, state: f.state })
    // F-430 part B: "Ignored" on what the ignore rules keep out (a folder once: what is in it has Windows' mark with it)
    for (const x of ignoredTop) if (present.has(relKey(x.rel)) && !want.has(relKey(x.rel))) want.set(relKey(x.rel), { rel: x.rel, state: 'ignored' })
    const changes: { key: string; rel: string; state: IconState | null }[] = []
    for (const [key, w] of want) if (shown.get(key)?.state !== w.state) changes.push({ key, ...w })
    for (const [key, s] of shown) {
      if (want.has(key)) continue
      // gone from its place (renamed or moved by the person): its icon went with the file, so a file new in the folder may carry it; those are cleared for a while
      if (!present.has(key)) {
        shown.delete(key)
        orphansUntil = Date.now() + ORPHAN_MS
        continue
      }
      changes.push({ key, rel: s.rel, state: null })
    }
    if (orphansUntil > Date.now()) for (const rel of up.fresh()) if (!want.has(relKey(rel)) && !shown.has(relKey(rel)) && present.has(relKey(rel))) changes.push({ key: relKey(rel), rel, state: null })
    if (changes.length === 0) return
    const todo = changes.slice(0, ICONS_PER_PASS)
    const r = await icons.apply(todo.map(c => ({ path: path.win32.join(o.folder, c.rel), state: c.state })))
    const drawn: string[] = []
    r.forEach((x, n) => {
      const c = todo[n]
      if (!x.ok) return
      if (c.state) shown.set(c.key, { rel: c.rel, state: c.state })
      else shown.delete(c.key)
      drawn.push(c.rel)
    })
    if (drawn.length) await l.call('redraw', { rels: drawn }).catch(() => undefined)
    try {
      writeAtomic(shownPath, JSON.stringify({ v: 1, shown: [...shown.values()] }))
    } catch {
      // kept in memory; a restart only re-sends what it wants
    }
  }
  /**
   * F-420 fixes (F3): a file or folder the CRM no longer lists that holds something of this PC's goes into "Removed in CRM" at the folder's top, under its old path (or "<n> - <name>" when
   * that is taken), as "This PC's folder" does; a file is made a plain file (nothing ties it to the CRM any more). Never over anything (the agent's rename never replaces). Null: not now.
   */
  async function retire(l: NonNullable<typeof link>, x: { rel: string; dir: boolean }): Promise<string | null> {
    const dir = path.win32.dirname(x.rel) === '.' ? '' : path.win32.dirname(x.rel)
    for (let n = 1; n <= RETIRE_TRIES; n++) {
      const to = n === 1 ? `${REMOVED_DIR}\\${x.rel}` : `${REMOVED_DIR}\\${dir ? `${dir}\\` : ''}${n} - ${path.win32.basename(x.rel)}`
      if (await l.call<boolean>('rename', { from: x.rel, to, plain: !x.dir }).catch(() => false)) return to
    }
    return null
  }

  /** F-420 fixes 2 (S4): the CRM ids it lists right now (empty when it cannot be asked: then no copy is proved to be one). F-426: with the Users folder (what of it is not listed now is not proved). */
  async function listedNow(): Promise<Set<string>> {
    const svc = o.service()
    if (!svc || !o.signedIn()) return new Set()
    try {
      return new Set((await crmTree(svc)).placed.keys())
    } catch {
      return new Set()
    }
  }

  /**
   * F-426: the caller's own personal items deleted here (users-part.ts planDisables): hidden in the CRM (PATCH .../disable through the service's remove: kept there, never removed) once their
   * delete is still; their records go with it. The places of those not decided yet are held out of the placeholders' pass. One the CRM refuses comes back, with its words.
   */
  async function hideDeleted(svc: CrmFilesService, entries: readonly ScanEntry[], look: { infos: ReadonlyMap<string, PlaceholderInfo | null>; complete: boolean }, placed: ReturnType<typeof layout>, users: UsersCut, movedAside: ReadonlySet<string>): Promise<{ hidden: number; hold: string[] }> {
    const disk = new Set(entries.filter(e => e[1] !== ATTR.INVALID).map(([r]) => relKey(r)))
    // one the CRM refused to hide is asked again only once it is back here (and deleted again)
    for (const id of [...refused]) {
      const it = state.items[id]
      if (!it || disk.has(relKey(it.rel))) refused.delete(id)
    }
    const remove = svc.remove?.bind(svc)
    if (users.state !== 'on' || !remove) {
      goneSince = new Map()
      return { hidden: 0, hold: [] }
    }
    const idsOnDisk = new Set<string>()
    for (const ph of look.infos.values()) if (ph?.identity) idsOnDisk.add(ph.identity)
    const d = planDisables({ state, onDisk: disk, idsOnDisk, placed, removable: users.removable, since: goneSince, now: Date.now(), stableMs: o.stableMs ?? 10_000, complete: look.complete, movedAside, refused, seen: seenHere })
    goneSince = d.since
    const hold = new Set(d.hold)
    let hidden = 0
    for (const x of d.disable) {
      try {
        await remove(x.id)
      } catch (e) {
        if (isPermanent(e)) {
          // the CRM's own refusal: it comes back (the placeholders' pass makes it again), never asked again while it is missing
          refused.add(x.id)
          goneSince.delete(x.id)
          hold.delete(x.rel)
          error(x.rel, USERS_WORDS.notHidden(syncReason(e)))
        } else error(x.rel, USERS_WORDS.later(syncReason(e)))
        continue
      }
      hidden++
      goneSince.delete(x.id)
      hold.delete(x.rel)
      // hidden in the CRM with everything in it: their records go, and nothing of it is made again here
      const k = relKey(x.rel)
      for (const [id, it] of Object.entries(state.items)) if (relKey(it.rel) === k || relKey(it.rel).startsWith(`${k}\\`)) delete state.items[id]
      upNotes.unshift(USERS_WORDS.hidden(path.win32.basename(x.rel)))
      // never a name in the log (the Users folder's rule)
      o.log?.info(`cloud folder: a ${x.dir ? 'folder' : 'file'} of the Users folder deleted here is hidden in the CRM (kept there, never removed)`)
    }
    upNotes.length = Math.min(upNotes.length, 10)
    if (hidden) remember(state)
    return { hidden, hold: [...hold] }
  }

  /** The CRM moved a file that carries an icon: the record of it follows. */
  function moveShown(from: string, to: string) {
    const f = relKey(from)
    for (const [key, s] of [...shown]) {
      if (key === f || key.startsWith(`${f}\\`)) {
        shown.delete(key)
        const rel = to + s.rel.slice(from.length)
        shown.set(relKey(rel), { rel, state: s.state })
      }
    }
  }

  /** F-451 step 3: the pass now starting is the minute timer's (see crmTree). */
  let periodicPass = false
  const pass = (): Promise<void> => {
    passing ??= doPass()
      .catch(e => error('(a pass)', `The folder could not be brought up to date (${errText(e)}). It is tried again.`))
      .finally(() => {
        passing = null
        periodicPass = false
        // a change seen while it ran, a folder list it needs, the rest of a move: one more pass soon
        if (again && running) {
          again = false
          schedule(AGAIN_MS)
        }
      })
    return passing
  }
  /** A pass once a file that waits to be still may be (only when no sooner pass is due already). */
  function stillTimer(ms: number) {
    if (!soon) schedule(ms)
  }
  /** F-420 phase 2: a pass soon (a change in the folder: files made or changed here go up within seconds, not at the minute). Debounced: a burst of changes is one pass. */
  function schedule(ms: number) {
    if (!running || stopping) return
    if (soon) clearTimeout(soon)
    soon = setTimeout(() => {
      soon = null
      if (passing) again = true
      else void pass()
    }, ms)
    soon.unref?.()
  }

  return {
    async start() {
      if (running) return
      stopping = false
      // what was placed, as kept on disk now (a start after the app ended hard takes up its own record)
      state = readPlaced(statePath)
      index()
      // F-426: a delete counts only after the item was seen in its place in THIS run
      seenHere.clear()
      goneSince = new Map()
      refused.clear()
      icons = makeIcons()
      const worker = (w = (o.createWorker ?? makeWorker)(data))
      // F-420 fixes 2 (R2): when this worker has ended (a worker left to finish a stop or a start is waited for through this before anything new starts in the folder)
      exited = new Promise<void>(res => void worker.on('exit', (() => res()) as never))
      held = null
      const lnk = (link = connectWorker(worker, {
        onEvent,
        onError: e => o.log?.warn(`cloud folder: its worker failed (${errText(e)})`),
        onExit: code => {
          const was = running
          running = false
          w = null
          letGoAll()
          if (was && !stopping) o.onStopped(`The CRM Files folder stopped by itself (its worker ended, code ${code}). Turn it on again.`)
        },
      }, o.callMs))
      try {
        // F-420 fixes 2 (R3): a start answered late may have connected: the worker is asked to stop (disconnected, nothing unregistered) and ended only on that answer
        const r = await lnk.call<StartResult>('start', null, undefined, () => stopThenEnd(lnk, worker, o.stopMs ?? STOP_MS))
        record = r.record
        entry = r.entry
        o.onRecord(r.record)
        running = true
        o.log?.info('cloud folder: registered and served')
        // The first pass runs now (in the background: a big CRM list must not hold the start up), then every minute while it is served.
        void pass()
        timer = setInterval(() => {
          // (a timer that finds a pass running joins it: nothing of it is the timer's own)
          if (!passing) periodicPass = true
          void pass()
        }, o.passEveryMs ?? PASS_EVERY_MS)
        timer.unref?.()
        // a pin made or removed on the page reaches the folder within seconds
        pageTimer = setInterval(() => void pinSync.page().catch(pinFail), o.pageEveryMs ?? PAGE_EVERY_MS)
        pageTimer.unref?.()
      } catch (e) {
        // A registration that was made before the connection failed is still recorded, so turning it off (or the one button) removes it.
        const made = (e as { record?: CloudRecord }).record
        if (made) o.onRecord(made)
        stopping = true
        // F-420 fixes (F6): a worker that did not answer in time is ended only once it has answered (never while it may be inside a call into Windows); meanwhile it holds nothing open
        const late = (e as { timedOut?: boolean }).timedOut === true
        if (late) {
          holdOn(worker, o.log)
          held = exited
        } else await Promise.resolve(worker.terminate()).catch(() => undefined)
        throw Object.assign(new CloudStartError('failed', `The CRM Files folder could not start (${errText(e)}).`), { maybeRegistered: !(e as { answered?: boolean }).answered, ...(late ? { finishing: exited } : {}) })
      }
    },
    async stop({ unregister }) {
      stopping = true
      // what is still asked fails at once (Windows tells the program plainly); nothing new is taken
      downloads.close()
      const l = link
      const worker = w
      running = false
      if (timer) clearInterval(timer)
      if (pageTimer) clearInterval(pageTimer)
      if (soon) clearTimeout(soon)
      timer = pageTimer = soon = null
      await passing?.catch(() => undefined)
      // F-420 fixes (F6): the worker is ended only once it has answered (its stop waits for every call into Windows it made); one that does not answer in time is left to finish
      // (it holds no process open) and ended when it answers: ending it while a call into Windows is out ends the whole agent
      let endNow = true
      try {
        if (l && !l.gone()) {
          // phase 2: what turning it off does is the person's setting (keep every downloaded file as a plain file, or only what was made or changed here: the default, as phase 1)
          // F-420 fixes (F2): unless the person chose to remove copies, every file whose bytes are here stays (the default); and even then only the copies the record PROVES came from
          // the CRM, unchanged since (their size and write time, checked by the worker on the file itself) and still listed by the CRM may go
          const keepFiles = unregister && (o.keepFiles ? o.keepFiles() : true)
          // F-420 fixes 2 (S4): "still listed" by the CRM's list read NOW (one listing; signed out or failing: nothing is proved, nothing is removed)
          const removable = unregister && !keepFiles ? removableCopies(state, await listedNow()) : []
          let r: { left?: string[] } | null
          try {
            // F-420 restart fix: the folders it placed (its record): only they are pruned when they hold nothing
            const ownDirs = unregister ? Object.values(state.items).filter(it => it.dir && !it.removed).map(it => it.rel) : []
            r = await l.call<{ left?: string[] }>('stop', { unregister, keepFiles, removable, ownDirs }, o.stopMs ?? STOP_MS, () => void Promise.resolve(worker?.terminate()).catch(() => undefined))
          } catch (e) {
            if ((e as { timedOut?: boolean }).timedOut && worker) {
              endNow = false
              holdOn(worker, o.log)
              // F-420 fixes 2 (R2): the stop goes on in the background (it may still remove files and the registration): the caller waits for this before anything new starts here
              held = exited
              throw Object.assign(e as Error, { finishing: exited })
            }
            throw e
          }
          // turned off: what holds something of this PC's own stays in the folder (counted, never named in the log)
          if (r?.left?.length) o.log?.warn(`cloud folder: turned off; ${r.left.length} file(s) stay in the folder as plain files (${keepFiles ? 'every file whose bytes are here is kept' : 'all but the unchanged copies of CRM files'})`)
        }
        if (unregister) {
          record = null
          entry = false
          o.onRecord(null)
          remember(emptyPlaceState())
          shown.clear()
          try {
            writeAtomic(shownPath, JSON.stringify({ v: 1, shown: [] }))
          } catch {
            // nothing is shown any more anyway
          }
        }
      } finally {
        link = null
        w = null
        letGoAll()
        await icons?.close().catch(() => undefined)
        if (worker && endNow) await Promise.resolve(worker.terminate()).catch(() => undefined)
      }
    },
    status: () => ({
      registered: running,
      registry: { entry, key: record?.id ?? null },
      counts,
      countsAt,
      lastPass,
      passes: { ...passCounts },
      errors: errors.slice(0, 20),
      notes: [...upNotes.slice(0, 5), ...notes, ...pinNotes].slice(0, 20),
      pending,
      keeping,
      ...(ignoredList.length > 0 ? { ignored: ignoredList } : {}),
      icons: icons ? icons.status() : null,
    }),
    retry: (rel?: string) => {
      const n = up.retry(rel)
      schedule(0)
      return n
    },
    alive: () => running,
    pass,
    finishing: () => held,
  }
}

/** F-420 fixes 2 (R3): asks a worker to stop serving (disconnect; the registration stays) and ends it only on its answer (never while it may be inside a call into Windows). */
function stopThenEnd(l: ReturnType<typeof connectWorker>, worker: WorkerLike, ms: number): void {
  const end = () => void Promise.resolve(worker.terminate()).catch(() => undefined)
  l.call('stop', { unregister: false }, ms, end).then(end, (e: { timedOut?: boolean }) => {
    if (!e?.timedOut) end()
  })
}

/** The one button for a registration left behind: a worker for it alone (nothing is served), Windows' unregister and the registry, then the worker ends. */
export async function removeRegistration(r: CloudRecord, o: Pick<CloudHostOptions, 'log' | 'createWorker' | 'stopMs'> & { keepFiles?: boolean; provider?: string; tag?: string } = {}): Promise<void> {
  // F-420 fixes (F7): the worker computes the identity from THIS copy's provider and tag (the control's), never from the record's own words; a record of another key is then refused there
  const tag = o.tag ?? r.id.split('!')[2] ?? ''
  const worker = (o.createWorker ?? makeWorker)({ folder: r.folder, provider: o.provider ?? r.provider, name: r.name, tag })
  const exited = new Promise<void>(res => void worker.on('exit', (() => res()) as never))
  const link = connectWorker(worker, { onEvent: e => e.type === 'log' && o.log?.info(e.line), onExit: () => undefined, onError: e => o.log?.warn(`cloud folder: its worker failed (${errText(e)})`) })
  // F-420 fixes (F6): as the host's stop: the worker is ended only once it has answered
  let endNow = true
  try {
    await link.call('removeRegistration', { id: r.id, keepFiles: o.keepFiles === true }, o.stopMs ?? STOP_MS, () => void Promise.resolve(worker.terminate()).catch(() => undefined))
  } catch (e) {
    if ((e as { timedOut?: boolean }).timedOut) {
      endNow = false
      holdOn(worker, o.log)
      // F-420 fixes 2 (R2): it goes on in the background; the caller waits for its end before anything new starts in the folder
      throw Object.assign(e as Error, { finishing: exited })
    }
    throw e
  } finally {
    if (endNow) await Promise.resolve(worker.terminate()).catch(() => undefined)
  }
}

/** F-420 fixes (F6): a worker that did not answer in time is not ended (a call into Windows may be out: ending it then ends the whole agent); it no longer holds the agent's process open and is ended by its late answer (connectWorker `onLate`). */
function holdOn(worker: WorkerLike, log?: { warn(m: string): void }) {
  worker.unref?.()
  log?.warn('cloud folder: its worker did not finish in time; it is ended once it has (never while a call into Windows may be out)')
}
