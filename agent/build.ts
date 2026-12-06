import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { Role } from '../shared/agent-api.ts'
import { buildHistoryOf, buildStatusOf, parseBuildNote, RESTART_EXIT_CODE, RESTART_UPDATE_WORDS, RESTART_WORDS, UPDATE_EXIT_CODE, UPDATE_WHY_WORDS, type RestartCode, type BuildHistory, type BuildHistoryOwnerRow, type BuildInfo, type BuildVersion, type PublishRecord, type PublishRequest, type UpdateWhyNot } from '../shared/build.ts'
import { apiError, type ApiMount, type MountRequest } from './api.ts'
import { appendAccessLog, appendAccessLogOrThrow } from './auth/access-log.ts'
import { createRefusalAudit } from './build-update-refusals.ts'
import { authError, type UpdateRights } from './auth/types.ts'
import type { UpdatePolicyStore } from './build-update-policy.ts'
import type { Logger } from './log.ts'
import { cleanPublishActor, maySkipTests, PUBLISH_READY, publishActor, publishDecision, publishRequest, samePublishAudit, type PublishDecision } from './publish-policy.ts'
import { beginPublishRecord, finishPublishRecord, NoSuchPublishedBuild, publishedHistory, publishHistory, setPublishNote } from './publish-history.ts'

// F-020: what this PC runs, and getting a newer one (shared/build.ts).
//   which     a build (RELEASE.json in the folder it runs from) or Dev (no RELEASE.json)
//   updates   a build that is a clone of the build repo looks on GitHub (git fetch) at start, every
//             15 minutes and on Check now; Update exits with UPDATE_EXIT_CODE, and Start.cmd, which
//             it must have been started by (SAD_SUPERVISED=1), pulls the new build and starts it
//   publish   on the hub, when Dev is there: runs Dev's own agent/scripts/publish.ts, which checks,
//             builds, tries and pushes a build, and keeps its lines for the page. Only one at a time.
// Mounted on the local API at /build (api.ts ApiMount), with the app token like the rest.

const CHECK_EVERY_MS = 15 * 60 * 1000
const FIRST_CHECK_MS = 30 * 1000
const LOG_LINES = 400
/** A line of a publish's output that stays however long the log gets: a step's heading ("== Checking: types", the checks' summary), the outcome. */
const KEY_LINE = /^(==|Done\b|Publish stopped)/
const GIT_TIMEOUT_MS = 60 * 1000
const PUBLISHED_MARK = 'PUBLISHED '
/** obcbd: what any caller but the owner's own page hears when it asks to skip the checks. */
const SKIP_REFUSED = 'Skip tests and publish is the owner’s own choice, made by hand on the Build page. This channel can only Test and publish.'
const DEV_EVERY_MS = 20_000
/** 5 Dec 2026: how long an Update that is going to restart the app waits for a look at GitHub that is in flight, before it stops that look. */
const FETCH_SETTLE_MS = 5_000

/** `signal` (optional, 5 Dec 2026): stops the git process (a look at GitHub that must not outlive the app: see createBuild's stopLooking). A fake with two parameters is still a Git. */
export type Git = (args: string[], cwd: string, signal?: AbortSignal) => Promise<{ code: number; stdout: string; stderr: string }>

export const runGit: Git = (args, cwd, signal) =>
  new Promise(resolve => {
    execFile('git', args, { cwd, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })

/**
 * The page's copy of a publish's output, held to `max` lines. A test run prints a line of dots for every
 * few tests, which used to push the step headings out of a 400-line window (build 2325 looked as if its
 * checks had been skipped), so what goes first is the oldest plain line, never a key line (KEY_LINE);
 * only when key lines alone are over the cap do the oldest of those go too.
 */
export function trimLog(log: string[], max = LOG_LINES): string[] {
  let extra = log.length - max
  if (extra <= 0) return log
  const kept = log.filter(line => {
    if (extra > 0 && !KEY_LINE.test(line)) {
      extra--
      return false
    }
    return true
  })
  return kept.length > max ? kept.slice(kept.length - max) : kept
}

/** "748 tests" from the test runner's spec summary ("ℹ pass 748"; it colours even a file), or null when there is none. */
export function testCountOf(summary: string): string | null {
  // oxlint-disable-next-line no-control-regex
  const plain = summary.replace(/\u001b\[[0-9;]*m/g, '')
  const pass = /^\S+ pass (\d+)\s*$/m.exec(plain)?.[1]
  return pass ? `${pass} tests` : null
}

/** F-075: what the update needs to know of the chat host that runs now. */
export interface ChatHostGate {
  protocol: number
  version: number
  /** Chats that are in the middle of something (running or asking). */
  busy(): number
  /** Lets go of the host's chats for good: they are written to the open-chats list, then ended, and come back resumed after the update. */
  retire(): Promise<void>
}

/**
 * Order o7e6d S1 (Lead's GO for the Update guard): what holds an Update on this PC now, read only. Each string is one reason, in words; an empty
 * list: nothing holds it. It only answers: it never clears, changes, bypasses or retries anything, and it starts nothing.
 */
export interface UpdateGuard {
  blockers(): string[]
}

export interface BuildOptions {
  /** The folder this agent runs from (the repo or build root). */
  root: string
  /** Dev's folder on this PC, when it has one; Publish is offered only there, and only on the hub. */
  devDir: string | null
  role: () => Role
  log?: Logger
  /** Exit with this code (the entry's shutdown). */
  restart: (code: number) => void
  /** Started by Start.cmd, which updates and restarts it (SAD_SUPERVISED=1). */
  supervised: boolean
  /** F-348 (Agent 14): does the guard answer NOW? SAD_SUPERVISED is read once at the start; a plain restart is refused when the guard has died since (the app would stay down). Left out (tests): not asked. */
  guardAnswers?: () => Promise<boolean>
  /** Tests: a fake git, and the command publish runs. */
  git?: Git
  publishCommand?: (devDir: string, req: PublishRequest) => { file: string; args: string[] }
  /** Durable receipts; main supplies the state folder, never the source checkout. */
  publishHistoryDir?: string
  /** F-075: set once the agent runs its chats in the chat host. */
  chatHostGate?: { current: ChatHostGate | null }
  /**
   * Order o7e6d S1: asked when an Update is pressed (or the automatic one commits), before anything else it does, and again at each later step
   * before anything more is cut: at each look of its wait for busy chats, after the automatic update's quiet wait, right before the chat host
   * is retired, right after, and right before the restart. Supplied (main.ts supplies it from the start), a holder whose `current` is still null
   * holds every Update ('the update guard is not ready'); left out (a caller that does not integrate it), nothing is asked, as before.
   */
  updateGuard?: { current: UpdateGuard | null }
  /** Tests: how long an update waits for idle chats before it asks (10 min), and how often it looks (5 s). */
  hostWaitMs?: number
  hostPollMs?: number
  /** Tests: how long the restart waits for a look at GitHub in flight (5 s) before it stops it. */
  fetchSettleMs?: number
  /**
   * F-173a: who may press Update (POST /update) and cancel it (POST /update-cancel) from a route. Shubham's order ob12b (22 Nov 2026): it answers WHAT the caller is (auth/types.ts updateRights, wired by main.ts):
   * the OWNER (the first owner by id, or the PC's own program: as before, with force and cancel) or a PERSON (any other signed-in person while the owner's switch is on: the guards below apply, no force, no cancel),
   * or it THROWS (not signed in; the switch is off), the error carrying a `why` code for the Build page. Returning nothing means the owner, so a caller that supplies `() => {}` keeps what it had.
   * Required and without a default, so a build made without it does not compile. The AUTOMATIC update never goes through this route:
   * it spends a permit (commitUpdate) that only the coordinator in this process can make.
   */
  authorizeUpdate: (r: MountRequest) => UpdateRights | void
  /**
   * F-318: what the caller of GET /build/history is: the OWNER (the first owner by id, or the PC's own program) reads the History's owner view (commit titles and short hashes); any other signed-in PERSON (a second owner too) reads the person's four fields;
   * not signed in throws. It is the same rule as authorizeUpdate WITHOUT the owner's Update switch (switching Update off for everyone else must not hide the History). Left out (tests), authorizeUpdate decides.
   */
  authorizeHistory?: (r: MountRequest) => UpdateRights | void
  /**
   * Shubham's order ob12b: the first owner's switch ("people may press Update") and the time of the last person's press, in a small file that survives the restart an Update causes. Left out (tests; a caller that does not
   * integrate it): no switch routes, and the cooldown is kept in memory only.
   */
  policy?: UpdatePolicyStore
  /** Shubham's order ob12b: the folder of access-log.jsonl (the agent folder); every press by a person, and every flip of the switch, is one line there (who, when, from which build to which, the outcome; never an address or a token). */
  auditDir?: string
  /** Tests: the clock. */
  now?: () => number
  /** F-173a: the automatic update hears the Cancel button, and holds the build it was about to apply. */
  onUpdateCancel?: () => void
}

/** F-173a: the right to start ONE update. Made by `issuePermit`, spent by `commitUpdate`; it names the build it is for and lasts 15 s. */
export interface UpdatePermit {
  readonly id: string
  /** The build version it was issued for ('' when none is known: only an administrator's press may be for that). */
  readonly to: string
  readonly via: 'admin' | 'auto'
}

/**
 * F-173a: how an AUTOMATIC update stays honest between the last look and the restart. `quiet()` is read synchronously and returns why the
 * app is not quiet any more (null = still quiet): a send that is pending, a chat that became busy, a draft, an open order. The restart
 * waits for it to clear for at most `waitMs` instead of cutting; if it does not, nothing is restarted and `onAbort` hears why.
 */
export interface UpdateHold {
  quiet(): string | null
  onAbort(reason: string): void
  /** Default 15 s. */
  waitMs?: number
  /** Default 250 ms. */
  pollMs?: number
}

export interface Build {
  mount: ApiMount
  info(): BuildInfo
  check(): Promise<BuildInfo>
  close(): void
  /** F154: typed target-local update; no force/body accepted. */
  requestUpdate(): BuildInfo & { restarting: boolean }
  busy(): number
  /** F-173a: a permit to start one update (for the build that is available now when `to` is given). */
  issuePermit(via: UpdatePermit['via'], to: string): UpdatePermit
  /**
   * F-173a: starts the update a permit stands for, once. An automatic one never forces: it is refused (409) while any chat of this
   * PC is busy; with a `hold` it looks once more right before it cuts anything and waits (bounded) for the app to be quiet instead of
   * cutting, and when the chat host has to be retired it only restarts if that worked.
   */
  commitUpdate(permit: UpdatePermit, hold?: UpdateHold): BuildInfo & { restarting: boolean }
}

const PERMIT_MS = 15_000

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** F-318: the owner's /build/info keeps the attempts list light: a record's commit titles (up to 60 x 160 characters, 30 records) are read from GET /build/history, not carried in every info. */
const withoutChanges = (r: PublishRecord): PublishRecord => {
  const copy = { ...r }
  delete copy.changes
  return copy
}

/**
 * F-020 / F-421: the release a folder runs as (its RELEASE.json, checked), or null (Dev: none there). The ONE rule for "a build or Dev": createBuild uses it, and so does the name of the CRM drive
 * (agent/crm-files/drive-label.ts: "Shubham Agentic Build" or "Shubham Agentic Dev").
 */
export function readRelease(root: string): BuildVersion | null {
  const file = path.join(root, 'RELEASE.json')
  return existsSync(file) ? parseVersion(readFileSync(file, 'utf8')) : null
}

/** What a folder runs as: 'build' (a release is there) or 'dev'. */
export function kindOfRoot(root: string): 'build' | 'dev' {
  return readRelease(root) ? 'build' : 'dev'
}

/** A RELEASE.json's contents, checked; null when it isn't one. */
export function parseVersion(text: string): BuildVersion | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(v) || typeof v.version !== 'string' || typeof v.builtAt !== 'string') return null
  let publishAudit: BuildVersion['publishAudit']
  if (isObject(v.publishAudit) && (v.publishAudit.checks === 'full' || v.publishAudit.checks === 'skip') && typeof v.publishAudit.at === 'string' && Number.isFinite(Date.parse(v.publishAudit.at))) {
    try { publishAudit = { checks: v.publishAudit.checks, at: v.publishAudit.at, by: cleanPublishActor(v.publishAudit.by) } } catch { /* Malformed audit is not proof of checks. */ }
  }
  return {
    version: v.version,
    commit: typeof v.commit === 'string' ? v.commit : null,
    dirty: v.dirty === true,
    builtAt: v.builtAt,
    devHash: typeof v.devHash === 'string' ? v.devHash : null,
    ...(publishAudit ? { publishAudit } : {}),
    // F-075: only when the build says so (builds from before it have no such field).
    ...(isObject(v.chatHost) && typeof v.chatHost.protocol === 'number' && typeof v.chatHost.version === 'number' ? { chatHost: { protocol: v.chatHost.protocol, version: v.chatHost.version } } : {}),
  }
}

/**
 * F-026: Dev's files as a fingerprint: its commit, every change to tracked files and every new
 * file not ignored. Publish records it in the build; the same fingerprint now means nothing new.
 */
export async function devFingerprint(dir: string, git: Git = runGit, also: string[] = []): Promise<string | null> {
  const h = createHash('sha256')
  if (!(await addRepo(h, dir, git))) return null
  // F-054: the page is built from other folders too (the CRM's source); a change there is something
  // new as well. One that isn't a git folder (or isn't there) adds nothing.
  for (const other of also) {
    const part = createHash('sha256')
    if (await addRepo(part, other, git)) h.update(`\0also ${path.basename(other)}\0`).update(part.digest())
  }
  return h.digest('hex').slice(0, 20)
}

/** A git folder's commit, changes to tracked files and new files, added to a hash; false when git can't say. */
async function addRepo(h: ReturnType<typeof createHash>, dir: string, git: Git): Promise<boolean> {
  const [head, diff, others] = await Promise.all([git(['rev-parse', 'HEAD'], dir), git(['diff', 'HEAD', '--binary'], dir), git(['ls-files', '--others', '--exclude-standard', '-z'], dir)])
  if (head.code !== 0 || diff.code !== 0 || others.code !== 0) return false
  h.update(head.stdout.trim()).update('\0').update(diff.stdout)
  for (const f of others.stdout.split('\0').filter(Boolean).sort()) {
    h.update(`\0${f}\0`)
    try {
      h.update(readFileSync(path.join(dir, f)))
    } catch {
      // Gone since it was listed.
    }
  }
  return true
}

/**
 * F-054: the CRM's source, which the page is compiled with (crm-host/vite-plugin.ts): the sam-crm-fe
 * checkout beside Dev's folder, read in place and never copied or changed, or where SAD_CRM_SRC says.
 * Empty when it isn't there. The build repo never has it: it gets only what was compiled.
 */
export function crmSourceDirs(devDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dir = path.resolve(env.SAD_CRM_SRC || path.join(devDir, '..', '..', 'sam-crm-fe', 'src'))
  return existsSync(path.join(dir, 'app')) ? [dir] : []
}

/** Dev beside a build: the sibling shubham-agentic-dev folder, or the folder itself when it is Dev. */
export function findDevDir(root: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const given = env.SAD_DEV_DIR
  if (given) return existsSync(path.join(given, 'agent', 'scripts', 'publish.ts')) ? path.resolve(given) : null
  for (const dir of [root, path.join(path.dirname(root), 'shubham-agentic-dev')]) {
    if (existsSync(path.join(dir, 'agent', 'scripts', 'publish.ts'))) return path.resolve(dir)
  }
  return null
}

export function createBuild(o: BuildOptions): Build {
  const git = o.git ?? runGit
  const log = o.log
  const historyDir = o.publishHistoryDir ?? path.join(o.root, '.publish-history')
  const current = readRelease(o.root)
  const kind: BuildInfo['kind'] = current ? 'build' : 'dev' // = kindOfRoot(o.root), without reading the file twice
  const isClone = existsSync(path.join(o.root, '.git'))
  const cannot =
    kind !== 'build'
      ? 'This is Dev, run from its source: it is updated with git, not here.'
      : !isClone
        ? 'This build is not a clone of the build repo, so it has nowhere to pull from.'
        : !o.supervised
          ? 'This build was not started by its Start.cmd, so it cannot start itself again: run Update.cmd, then Start.cmd.'
          : null
  /** The same three reasons as a CODE, for what a person's Build page is told (shared/build.ts UPDATE_WHY_WORDS has the words). */
  const cannotWhy: UpdateWhyNot | null = kind !== 'build' ? 'dev' : !isClone ? 'not-a-clone' : !o.supervised ? 'not-supervised' : null

  /** F-348: a plain restart was asked for and is on its way: a second press is refused. */
  let restartAt: number | null = null
  const update: BuildInfo['update'] = { state: 'unknown', available: null, checkedAt: null, error: null, can: cannot === null, cannot, hostWait: null }
  const publish: NonNullable<BuildInfo['publish']> | null = o.devDir
    ? { devDir: o.devDir, devCommit: null, devChanges: 0, pending: null, newest: null, state: 'idle', startedAt: null, endedAt: null, log: [], published: null, error: null }
    : null
  let running: ChildProcess | null = null
  /** F-075: Update is waiting for the chats to be idle because the chat host changes with it. */
  let hostWait: { since: number; ask: boolean } | null = null
  let hostTimer: NodeJS.Timeout | null = null
  let checking: Promise<BuildInfo> | null = null
  /** 5 Dec 2026: the fetch of the look in flight (to stop it), and whether looks have been given up for good because the app is about to restart for an Update. */
  let fetchAbort: AbortController | null = null
  let lookingStopped = false

  const info = (): BuildInfo => ({
    kind,
    root: o.root,
    current,
    update: { ...update, hostWait: hostWait ? { since: new Date(hostWait.since).toISOString(), busy: o.chatHostGate?.current?.busy() ?? 0, ask: hostWait.ask } : null },
    publish: publish && o.role() === 'hub' ? { ...publish, ...pendingNow(), log: [...publish.log], history: publishHistory(historyDir).map(withoutChanges) } : null,
  })

  /** Dev against the newest build: published since (the last publish, or one on GitHub), or this one. */
  let devHash: string | null = null
  function pendingNow(): { pending: boolean | null; newest: string | null } {
    const newest = publish?.published ?? update.available ?? current
    if (!newest) return { pending: null, newest: null }
    return { pending: newest.devHash && devHash ? newest.devHash !== devHash : null, newest: newest.version }
  }

  async function devStatus() {
    if (!publish) return
    const [head, status] = await Promise.all([git(['rev-parse', '--short', 'HEAD'], publish.devDir), git(['status', '--porcelain'], publish.devDir)])
    publish.devCommit = head.code === 0 ? head.stdout.trim() : null
    publish.devChanges = status.code === 0 ? status.stdout.split('\n').filter(l => l.trim()).length : 0
    devHash = await devFingerprint(publish.devDir, git, crmSourceDirs(publish.devDir))
  }

  async function checkNow(): Promise<BuildInfo> {
    void devStatus().catch(() => {})
    if (kind !== 'build' || !isClone) return info()
    const stateBefore = update.state
    update.state = 'checking'
    const stop = (fetchAbort = new AbortController())
    const fetched = await git(['fetch', '--quiet', 'origin', 'main'], o.root, stop.signal)
    if (fetchAbort === stop) fetchAbort = null
    // The app is restarting for an Update and stopped this look: nobody asked for its answer and it says nothing (no "couldn't reach" for a look that was ended on purpose).
    if (stop.signal.aborted) {
      update.state = stateBefore
      return info()
    }
    update.checkedAt = new Date().toISOString()
    if (fetched.code !== 0) {
      update.state = 'failed'
      update.error = `Couldn't reach the build repo: ${fetched.stderr.trim().split('\n').at(-1) || `git fetch exited ${fetched.code}`}`
      return info()
    }
    const [head, remote, shown] = await Promise.all([git(['rev-parse', 'HEAD'], o.root), git(['rev-parse', 'origin/main'], o.root), git(['show', 'origin/main:RELEASE.json'], o.root)])
    const headCommit = head.code === 0 ? head.stdout.trim() : ''
    const remoteCommit = remote.code === 0 ? remote.stdout.trim() : ''
    if (!headCommit || !remoteCommit) {
      // Order oeb87: never "up to date" on a guess (two failed reads used to compare equal).
      update.state = 'failed'
      update.error = `Couldn't read this build's git folder: ${(head.code !== 0 ? head : remote).stderr.trim().split('\n').at(-1) || 'git rev-parse gave nothing'}`
      return info()
    }
    update.error = null
    const newest = shown.code === 0 ? parseVersion(shown.stdout) : null
    // Order oeb87: the folder can already hold the newest build while this app still runs an older one: on Ravi_Scyramp it was pulled
    // by hand (17:29, 14 Nov) and never restarted, so this said "up to date" for a PC on 2127 with 1707 published. That is an update
    // too: Update restarts the app (Update.cmd's pull is then a no-op) and it runs the build its folder holds.
    const behind = newest !== null && current !== null && newest.version !== current.version
    if (headCommit === remoteCommit && !behind) {
      update.state = 'up-to-date'
      update.available = null
      return info()
    }
    update.available = newest
    update.state = 'available'
    log?.info(
      headCommit === remoteCommit
        ? `the newest build, ${newest?.version}, is already in this folder but this app still runs ${current?.version}: Update restarts it onto it`
        : `a newer build is published: ${newest?.version ?? remoteCommit.slice(0, 7)}`,
    )
    return info()
  }

  function check(): Promise<BuildInfo> {
    // 5 Dec 2026: from the moment an Update is going to restart the app, no look at GitHub starts (the start, the 15 minutes and Check now all come here): it would be running
    // in a git process that outlives this one, while Update.cmd's pull runs. What they report is what is known.
    if (lookingStopped) return Promise.resolve(info())
    checking ??= checkNow().finally(() => {
      checking = null
    })
    return checking
  }

  function startPublish(req: PublishRequest, actor: NonNullable<ReturnType<typeof publishActor>>) {
    if (!publish || o.role() !== 'hub') throw apiError(404, 'Publishing is done on the hub, from Dev')
    if (publish.state === 'running') throw apiError(409, 'A publish is already running')
    // obcbd: skipping every check is human-only (the owner's own page, by hand); the machine channel only tests and publishes.
    if (req.checks === 'skip' && !maySkipTests(actor)) throw authError(403, SKIP_REFUSED, 'admin-only')
    // Fail closed BEFORE spawning if the decision cannot be recorded. F-318: the note (already cleaned by publishRequest) is stored with the receipt, so the publish's own finish keeps it.
    const note = req.note ? parseBuildNote(req.note) : null
    const attempt = beginPublishRecord(historyDir, req.checks ?? 'full', actor, note && 'lines' in note ? note.lines : undefined)
    let decision: PublishDecision
    try {
      decision = publishDecision(req, actor, historyDir, attempt.id)
    } catch (e) {
      finishPublishRecord(historyDir, attempt.id, 'failed', null, e instanceof Error ? e.message : String(e))
      throw e
    }
    // No option on its command line says how to publish: the decision goes over the process's own control channel (below).
    const cmd = o.publishCommand?.(publish.devDir, req) ?? { file: process.execPath, args: ['agent/scripts/publish.ts'] }
    Object.assign(publish, { state: 'running', startedAt: new Date().toISOString(), endedAt: null, log: [], error: null })
    log?.info(`publishing a build from ${publish.devDir}`)
    let child: ChildProcess
    try {
      child = running = spawn(cmd.file, cmd.args, { cwd: publish.devDir, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0' }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
    } catch (e) {
      finishPublishRecord(historyDir, attempt.id, 'failed', null, e instanceof Error ? e.message : String(e))
      publish.state = 'failed'
      publish.error = 'The publish process could not start.'
      throw e
    }
    // It says it is listening first (a message sent before that would be lost), then gets this attempt's decision, once.
    let handed = false
    child.on('message', m => {
      if (handed || !isObject(m) || m.t !== PUBLISH_READY) return
      handed = true
      child.send(decision, e => {
        if (e) log?.warn(`the publish decision could not be handed to its process: ${e.message}`)
      })
    })
    let published: BuildVersion | null = null
    const line = (raw: string) => {
      // Plain text for the page: tools colour their output even when asked not to.
      // oxlint-disable-next-line no-control-regex
      const text = raw.replace(/\u001b\[[0-9;]*m/g, '')
      if (!text.trim()) return
      if (text.startsWith(PUBLISHED_MARK)) {
        published = parseVersion(text.slice(PUBLISHED_MARK.length))
        return
      }
      publish.log.push(text)
      if (publish.log.length > LOG_LINES) publish.log.splice(0, publish.log.length, ...trimLog(publish.log))
    }
    const streams = [new StringDecoder('utf8'), new StringDecoder('utf8')]
    const pending = ['', '']
    const take = (which: number, chunk: Buffer) => {
      pending[which] += streams[which].write(chunk)
      const parts = pending[which].split(/\r?\n/)
      pending[which] = parts.pop() ?? ''
      for (const part of parts) line(part)
    }
    child.stdout?.on('data', chunk => take(0, chunk as Buffer))
    child.stderr?.on('data', chunk => take(1, chunk as Buffer))
    child.on('error', e => {
      publish.log.push(e.message)
    })
    child.on('close', code => {
      for (let i = 0; i < streams.length; i++) line(pending[i] + streams[i].end())
      if (published && req.checks === 'skip' && !samePublishAudit(published.publishAudit, attempt.audit)) {
        code = 1
        publish.log.push('The published marker does not carry this attempt’s skipped-checks audit. Inspect the artifact before claiming success.')
      }
      running = null
      publish.endedAt = new Date().toISOString()
      if (code === 0) {
        publish.state = 'done'
        if (published) publish.published = published
        log?.info(`published ${published?.version ?? 'a build'}`)
        // This PC sees it too: Update brings the server onto it.
        void check()
      } else {
        publish.state = 'failed'
        publish.error = publish.log.at(-1) ?? `The publish exited ${code}`
        log?.warn(`publish failed: ${publish.error}`)
      }
      try { finishPublishRecord(historyDir, attempt.id, code === 0 ? (published ? 'published' : 'unchanged') : 'failed', published?.version ?? null, publish.error) }
      catch (e) {
        publish.state = 'failed'
        publish.error = 'The publish finished, but its audit receipt could not be updated: ' + (e instanceof Error ? e.message : String(e))
        log?.warn(publish.error)
      }
    })
    return info()
  }

  /** Does the host that runs differ from the one the newer build ships? (A build without one is a change too: it could not take the chats over.) */
  const hostChanges = (g: ChatHostGate) => {
    // Nothing known of a newer build (Update pressed without one): nothing to compare, nothing changes.
    if (!update.available) return false
    const next = update.available.chatHost
    return !next || next.protocol !== g.protocol || next.version !== g.version
  }

  /** F-173a: waits (bounded) until the app is quiet again; null as soon as `hold.quiet()` says so, else why it never was. Nothing is cut meanwhile. */
  async function holdUntilQuiet(hold: UpdateHold): Promise<string | null> {
    const until = Date.now() + (hold.waitMs ?? 15_000)
    for (;;) {
      let why: string | null
      try {
        why = hold.quiet()
      } catch (e) {
        why = `the last look failed: ${e instanceof Error ? e.message : String(e)}`
      }
      if (why === null) return null
      if (Date.now() >= until) return why
      await new Promise<void>(resolve => setTimeout(resolve, hold.pollMs ?? 250).unref())
    }
  }

  /**
   * Order o7e6d S1: why an Update can't go now (empty: nothing holds it). Fail closed: a supplied holder with no guard in it yet, a guard that
   * throws, and an answer that is not a list of words all hold it. No holder supplied at all: nothing is asked (as before).
   */
  function heldBy(): string[] {
    const holder = o.updateGuard
    if (!holder) return []
    const guard = holder.current
    if (!guard) return ['the update guard is not ready']
    let answer: unknown
    try {
      answer = guard.blockers()
    } catch {
      return ['the update guard could not answer']
    }
    if (!Array.isArray(answer) || !answer.every(x => typeof x === 'string' && x.trim() !== '')) return ['the update guard gave an answer it does not understand']
    return answer as string[]
  }

  /** Order o7e6d S1: the wait for busy chats ends because the Update is held now: no timer is left, and nothing goes later by itself. */
  function stopWaiting(why: string[]) {
    if (hostTimer) clearInterval(hostTimer)
    hostTimer = null
    hostWait = null
    log?.warn(`updating: held while it waited for the chats, so the update stops here and nothing was cut; press Update again once nothing holds it: ${why.join('; ')}`)
  }

  /**
   * 5 Dec 2026 (Update on Shubham_Alter failed now and then with "fatal: Cannot fast-forward to multiple branches"): the app is about to exit for an Update, and Update.cmd's
   * pull starts a second after. A look at GitHub still running at that moment is a git process that OUTLIVES this app (nothing ends it when the app exits) and writes the
   * folder's FETCH_HEAD at the same time as the pull's own fetch: two fetches, two "for merge" lines, and the pull refuses. So: no look starts from here (the start-up look, the
   * 15 minutes and Check now all go through check()), one in flight is let finish for up to FETCH_SETTLE_MS, and a slower one is ended. One look at a time per process was
   * already so (`checking`); this is the one between the app and its Update.
   */
  async function stopLooking(): Promise<void> {
    lookingStopped = true
    const inflight = checking
    if (!inflight) return
    const over = inflight.then(() => true, () => true)
    const wait = o.fetchSettleMs ?? FETCH_SETTLE_MS
    let timer: NodeJS.Timeout | undefined
    const done = await Promise.race([over, new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), wait); timer.unref() })])
    clearTimeout(timer)
    if (done) return
    log?.warn(`updating: a look at GitHub was still running after ${wait / 1000} s: it is ended before the restart`)
    fetchAbort?.abort()
    // Its git process is told to end; a moment for it to go (bounded: never a hang).
    await Promise.race([over, new Promise<void>(resolve => { setTimeout(resolve, 1000).unref() })])
  }
  /** The update did not restart the app after all (held, or the restart failed): the looks at GitHub go on as before. */
  function resumeLooking() {
    lookingStopped = false
  }

  function go(retire: ChatHostGate | null, strict = false, hold?: UpdateHold) {
    if (hostTimer) clearInterval(hostTimer)
    hostTimer = null
    hostWait = null
    /**
     * Order o7e6d S1: is the update held at this step? Then it stops here for good: nothing after this step is done, and it is never resumed by
     * itself (a new press, or the automatic update's next look, starts again from the beginning); the automatic update hears why (onAbort). Not
     * atomic: a hold found after the chat host was retired can't undo that (its chats were saved and ended, and come back resumed at the next
     * start of the app); only what is still to come (the restart) is not done.
     */
    const heldAt = (step: string): boolean => {
      const why = heldBy()
      if (!why.length) return false
      log?.warn(`updating: held ${step}, so the update stops here: ${why.join('; ')}`)
      hold?.onAbort(`the update is held (${why.join('; ')})`)
      return true
    }
    // Answer first; then go, and Start.cmd (or the guard) takes it from here.
    void (async () => {
      if (hold) {
        // The coordinator's last look was a moment ago; a send, a draft or a busy chat since then makes the restart wait, never cut.
        const why = await holdUntilQuiet(hold)
        if (why !== null) {
          log?.warn(`updating: the automatic update stops here, the app was not quiet: ${why}`)
          return hold.onAbort(why)
        }
        if (heldAt('after its last look')) return
      }
      if (retire) {
        if (heldAt('before the chat host was retired (nothing was cut)')) return
        try {
          log?.info('updating: the chat host changes with this build; its chats are saved and ended, and come back resumed')
          await retire.retire()
        } catch (e) {
          log?.warn(`updating: could not retire the chat host: ${e instanceof Error ? e.message : String(e)}`)
          // F-173a: an automatic update does not restart over a host it could not retire; the person's own press always did.
          if (strict) {
            log?.warn('updating: the automatic update stops here; nothing was restarted')
            return hold?.onAbort('the chat host could not be retired')
          }
        }
        if (heldAt('after the chat host\'s retire (its chats may already be saved and ended; they come back resumed at the next start; the app is not restarted)')) return
      }
      // An automatic update has no answer to send first: it restarts at once, so the window after the last look stays as short as it can.
      if (hold) {
        await stopLooking()
        if (heldAt('right before the restart')) return resumeLooking()
        try {
          return o.restart(UPDATE_EXIT_CODE)
        } catch (e) {
          resumeLooking()
          throw e
        }
      }
      setTimeout(() => {
        void (async () => {
          try {
            await stopLooking()
            if (heldAt('right before the restart')) return resumeLooking()
            o.restart(UPDATE_EXIT_CODE)
          } catch (e) {
            resumeLooking()
            log?.warn(`updating: the restart failed: ${e instanceof Error ? e.message : String(e)}`)
          }
        })()
      }, 300).unref()
    })().catch((e: unknown) => log?.warn(`updating: stopped by an error, nothing more was done: ${e instanceof Error ? e.message : String(e)}`))
  }

  function startUpdate(body?: unknown, via: UpdatePermit['via'] = 'admin', hold?: UpdateHold) {
    // F-348 (Agent 14): a restart is on its way: a second stop would end the process at once and cut the first one off, so an Update (any kind) waits for the app to be back
    if (restartAt !== null) throw Object.assign(apiError(409, RESTART_UPDATE_WORDS), { code: 'restart-already' })
    if (!update.can) throw apiError(409, update.cannot ?? "This PC can't update itself")
    // Order o7e6d S1: before force, the wait for busy chats, the chat host or the restart: nothing has been started or cut yet. Force never passes it.
    const holding = heldBy()
    if (holding.length) {
      log?.warn(`updating: held, nothing was started: ${holding.join('; ')}`)
      throw Object.assign(apiError(409, `The update is held: ${holding.join('; ')}.`), { code: 'update-held' })
    }
    const g = o.chatHostGate?.current ?? null
    const force = via === 'admin' && isObject(body) && body.force === true
    if (via === 'auto') {
      // Never a wait, never a force: the coordinator checked every chat a moment ago; a busy one now means "not now".
      if (!g) throw apiError(409, 'The chat host is not reporting, so whether chats are busy is unknown.')
      if (g.busy() > 0) throw apiError(409, `${g.busy()} chat(s) are busy; the automatic update does not wait for them.`)
      if (hostWait) throw apiError(409, 'An update is already waiting for the chats.')
      go(hostChanges(g) ? g : null, true, hold)
      return { ...info(), restarting: true }
    }
    if (g && hostChanges(g)) {
      if (!force && g.busy() > 0) {
        // F-075: not while a chat is mid-answer: wait for them to be idle, then ask.
        if (!hostWait) {
          hostWait = { since: Date.now(), ask: false }
          log?.info(`updating: the chat host changes with this build and ${g.busy()} chat(s) are busy; waiting for them to be idle`)
          hostTimer = setInterval(() => {
            try {
              if (!hostWait) return
              // Order o7e6d S1: held while it waits: the wait ends here for good (never resumed by itself); the person presses Update again.
              const late = heldBy()
              if (late.length) return stopWaiting(late)
              const gate = o.chatHostGate?.current
              if (!gate) return
              if (gate.busy() === 0) return go(gate)
              if (!hostWait.ask && Date.now() - hostWait.since >= (o.hostWaitMs ?? 10 * 60_000)) {
                hostWait.ask = true
                log?.info('updating: the chats are still busy after the wait; asking on the Build page')
              }
            } catch (e) {
              // Never a throw out of a timer (it would end the app): the wait stops, nothing is cut.
              stopWaiting([`its look failed: ${e instanceof Error ? e.message : String(e)}`])
            }
          }, o.hostPollMs ?? 5000)
          hostTimer.unref()
        }
        return { ...info(), restarting: false }
      }
      go(g)
      return { ...info(), restarting: true }
    }
    log?.info('updating: restarting so Start.cmd pulls the new build')
    go(null)
    return { ...info(), restarting: true }
  }

  function cancelUpdate() {
    if (hostTimer) clearInterval(hostTimer)
    hostTimer = null
    hostWait = null
    o.onUpdateCancel?.()
    return info()
  }

  // F-173a: one permit, one update. A permit for build X is refused once X is no longer the one available (a newer one was published
  // since), after 15 s, and the second time.
  const permits = new Map<string, { to: string; via: UpdatePermit['via']; at: number }>()
  function issuePermit(via: UpdatePermit['via'], to: string): UpdatePermit {
    const now = Date.now()
    for (const [id, p] of permits) if (now - p.at > PERMIT_MS) permits.delete(id)
    const id = randomBytes(12).toString('hex')
    permits.set(id, { to, via, at: now })
    return Object.freeze({ id, to, via })
  }
  function commitUpdate(permit: UpdatePermit, hold?: UpdateHold) {
    const held = permits.get(permit.id)
    permits.delete(permit.id)
    if (!held || held.via !== permit.via || held.to !== permit.to || Date.now() - held.at > PERMIT_MS) throw apiError(409, 'That update permit is not valid (used, expired or not issued here).')
    if (held.via === 'auto' && (held.to === '' || update.available?.version !== held.to)) throw apiError(409, 'The build this update was for is no longer the newest one.')
    return startUpdate(undefined, held.via, held.via === 'auto' ? hold : undefined)
  }

  const first = setTimeout(() => void check(), FIRST_CHECK_MS)
  first.unref()
  const every = setInterval(() => void check(), CHECK_EVERY_MS)
  every.unref()
  void devStatus().catch(() => {})
  // F-026: Dev looked at again every 20 s, so Publish shows once something changes there.
  const devEvery = publish ? setInterval(() => void devStatus().catch(() => {}), DEV_EVERY_MS) : null
  devEvery?.unref()

  // ---- Shubham's order ob12b (22 Nov 2026): people may press Update, under guards. The first owner keeps force, the wait and cancel; a person never cuts a busy chat.
  /** A person's accepted presses are at least this far apart, and none comes this soon after the app (re)started: an Update restarts the app, so the second rule stops a loop of presses on a fresh start. */
  const PERSON_COOLDOWN_MS = 30 * 60_000
  const PERSON_QUIET_AFTER_START_MS = 10 * 60_000
  const clock = o.now ?? Date.now
  const startedAt = clock()
  /** The time of the last accepted press by a person, in memory too (the file, when there is one, is what survives the restart). */
  let lastPersonPress: number | null = null

  /** What this caller is for Update; a throw (not signed in, the switch off) is answered as it is, with its `why`. */
  const rightsOf = (r: MountRequest): UpdateRights => o.authorizeUpdate(r) ?? { kind: 'owner' }
  const whyOfThrow = (e: unknown): UpdateWhyNot => {
    const w = (e as { why?: unknown }).why
    return typeof w === 'string' && (Object.keys(UPDATE_WHY_WORDS) as string[]).includes(w) ? (w as UpdateWhyNot) : 'first-owner-only'
  }
  /** The owner, or a refusal: cancel, the switch. By id (authorizeUpdate), so a second owner is a person here and is refused. */
  function needOwner(r: MountRequest) {
    const rights = rightsOf(r)
    if (rights.kind !== 'owner') throw authError(403, 'This is for the first owner of this app only.', 'admin-only')
    return rights
  }
  const policyAnswer = () => {
    if (!o.policy) throw apiError(404, 'No such path: /build/update-policy')
    return { peopleMayUpdate: o.policy.read().peopleMayUpdate }
  }

  /** Why this caller cannot press Update now, as a code (UPDATE_WHY_WORDS has the words); null: they may. The status and the press ask this ONE function, so the page never offers what the press refuses. */
  function whyNot(rights: UpdateRights): UpdateWhyNot | null {
    if (rights.kind === 'person' && o.role() !== 'hub') return 'member'
    if (!update.can) return cannotWhy ?? 'dev'
    // B-5a (Agent 14): the owner's status says "no newer build" too (it used to say allowed with nothing to update to). His own press, POST /update, is not asked this: force and the wait are his.
    if (update.state !== 'available' || !update.available) return 'no-newer'
    if (rights.kind === 'owner') return null
    if (publish?.state === 'running') return 'publishing'
    if (heldBy().length > 0) return 'held'
    const now = clock()
    // B-4 (Agent 14): a press time in the FUTURE (a file edited by hand or written under a wrong clock) counts as none: otherwise `now - last` is negative and holds everyone until that time.
    const past = (t: number | null) => (t !== null && t <= now ? t : null)
    const filed = past(o.policy?.read().lastPersonPressAt ?? null)
    const kept = past(lastPersonPress)
    const last = filed === null ? kept : kept === null ? filed : Math.max(filed, kept)
    if (last !== null && now - last < PERSON_COOLDOWN_MS) return 'cooldown'
    if (now - startedAt < PERSON_QUIET_AFTER_START_MS) return 'just-started'
    return null
  }
  const statusFor = (why: UpdateWhyNot | null) => {
    const gate = o.chatHostGate?.current ?? null
    return buildStatusOf(info(), { allowed: why === null, why, restartsChats: gate && update.available ? hostChanges(gate) : null })
  }

  /** One line in access-log.jsonl (the one appender: the Access page's history skips lines that are not a choice): who, when, and what. Never an address, a header or a token. */
  function audit(by: { id: string; name: string }, what: Record<string, unknown>) {
    if (!o.auditDir) return
    appendAccessLog(o.auditDir, { at: new Date(clock()).toISOString(), by: { id: by.id, name: by.name }, ...what }, m => log?.warn(m))
  }

  /** B-1 (Agent 14): a person's REFUSED presses go to their OWN small file (build-update-refusals.jsonl, size-capped, one line per person per reason per 10 minutes), never into access-log.jsonl: that file also holds the Access history and the
   * owners file's changes and rotates at 4 MB, so a loop of refused presses could push the owner's real history out of it. Accepted presses and the switch stay in the Access log. */
  const refusals = o.auditDir ? createRefusalAudit({ dir: o.auditDir, now: clock, warn: m => log?.warn(m) }) : null
  /**
   * B-3 (Agent 14): "no record, no press". An ACCEPTED press is written to the Access log FIRST, by the variant that reports failure; a press whose line cannot be written (no folder, a full disk, a locked file) is refused with fixed words
   * and starts nothing, so the wall this change removes is never open without a trace. (appendAccessLog alone never throws: the change it records already stands; here the line must stand before the change.)
   */
  function recordAccepted(by: { id: string; name: string }, what: Record<string, unknown>): void {
    if (!o.auditDir) throw new Error('there is no folder for the audit')
    appendAccessLogOrThrow(o.auditDir, { at: new Date(clock()).toISOString(), by: { id: by.id, name: by.name }, ...what })
  }

  /** A refused press changes nothing and says why in fixed words (never the guard's own words: they can name a chat). */
  function refusePress(by: { id: string; name: string }, why: UpdateWhyNot | 'look-again' | 'force'): never {
    refusals?.note({ by, update: { from: current?.version ?? null, to: update.available?.version ?? null, outcome: 'refused', why } })
    log?.warn(`updating: a person's press was refused (${why}): nothing was started`)
    if (why === 'force') throw authError(403, 'Restart anyway is for the first owner of this app only.', 'admin-only')
    if (why === 'look-again') throw Object.assign(apiError(409, 'A newer build came out, or there is none now: look again before you press Update.'), { code: 'look-again' })
    throw Object.assign(apiError(409, UPDATE_WHY_WORDS[why]), { code: 'update-refused', why })
  }

  function personUpdate(rights: Extract<UpdateRights, { kind: 'person' }>, body: unknown) {
    const by = rights.by
    if (isObject(body) && body.force === true) refusePress(by, 'force')
    const why = whyNot(rights)
    if (why !== null) refusePress(by, why)
    // The press names the build the person SAW: a stale page or a stray request cannot restart everything for a build nobody looked at.
    if (!isObject(body) || typeof body.to !== 'string' || body.to !== update.available?.version) refusePress(by, 'look-again')
    const from = current?.version ?? null
    const to = update.available?.version ?? null
    // R-1 (Agent 14): a press that finds a wait for busy chats ALREADY running changes nothing (startUpdate answers "waiting" without a second wait), so it writes NO line and starts NO cooldown: otherwise a signed-in person looping
    // POST {to} while the owner's wait runs (hours, with busy chats) would fill the Access log with 'accepted' lines. Decided by the very test startUpdate makes, in the same tick: if the chats went idle since, the press DOES start the restart
    // and is recorded like any other.
    const gate = o.chatHostGate?.current ?? null
    const joinsWait = hostWait !== null && gate !== null && hostChanges(gate) && gate.busy() > 0
    // The line first (B-3): outcome 'accepted' = the wall let this press through; what the app then does (restart now, wait for chats) is in the app's own log.
    const acceptOrRefuse = () => {
      try {
        recordAccepted(by, { update: { from, to, outcome: 'accepted' } })
      } catch (e) {
        log?.warn(`updating: a person's press could not be recorded (${e instanceof Error ? e.message : String(e)}), so it was refused: nothing was started`)
        refusePress(by, 'no-record')
      }
    }
    if (!joinsWait) acceptOrRefuse()
    let result: ReturnType<typeof startUpdate>
    try {
      result = startUpdate({}, 'admin')
    } catch (e) {
      // Held at the very last look (the guard): fixed words, never the guard's own.
      if ((e as { code?: unknown }).code === 'update-held') refusePress(by, 'held')
      refusals?.note({ by, update: { from, to, outcome: 'refused', why: 'error' } })
      throw e
    }
    if (!joinsWait) {
      const at = clock()
      lastPersonPress = at
      try {
        o.policy?.stampPress(at)
      } catch (e) {
        log?.warn(`updating: could not record the press for the cooldown: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    log?.info(`updating: a person pressed Update (${from ?? '?'} to ${to ?? '?'}): ${result.restarting ? 'restarting' : 'waiting for the chats'}`)
    return { restarting: result.restarting === true, status: statusFor(whyNot(rights)) }
  }

  const routes: Record<string, (r: MountRequest) => unknown> = {
    // F-119: whether this browser may press Publish rides with the info, for the page that shows the button.
    'GET /info': r => ({ ...info(), mayPublish: publishActor(r.headers, r.caller) !== null }),
    // Shubham's order ob12b: what a signed-in PERSON's Build page reads (shared/build.ts buildStatusOf: an ALLOW-LIST, never /info). Open to whoever the API gate lets reach it (the Access row 'build'); the owner's /info, /check and /publish are not.
    'GET /status': r => {
      // Whether THIS caller may press Update now, by the very rights and guards POST /update applies (so the page never offers what the press refuses).
      let why: UpdateWhyNot | null
      try {
        why = whyNot(rightsOf(r))
      } catch (e) {
        why = whyOfThrow(e)
      }
      return statusFor(why)
    },
    'POST /check': () => check(),
    // F-173a + Shubham's order ob12b: the OWNER (the first owner by id, or the PC's own program) presses as it always was (force and the wait are his); a PERSON (any other signed-in person, a second owner included) presses
    // under the guards while the owner's switch is on, and the answer is the allow-list, never /info; anyone else is refused as authorizeUpdate says.
    'POST /update': r => {
      const rights = rightsOf(r)
      if (rights.kind === 'person') return personUpdate(rights, r.body)
      // The owner's own press: its body (force, after the wait) is his, as it always was.
      return startUpdate(r.body, 'admin')
    },
    // F-348 (Shubham: "make a restart button also asap in the next publish"): a PLAIN restart, nothing pulled. Only the owner's own signed-in page; see restartApp.
    'POST /restart': r => restartApp(r),
    // Cancelling an update (and a restart anyway, above) stays the first owner's: a person never cuts into a wait the owner or another person started.
    'POST /update-cancel': r => {
      needOwner(r)
      return cancelUpdate()
    },
    // The first owner's switch: may people press Update. By id (a second owner is a person for this and cannot flip it).
    'GET /update-policy': r => {
      needOwner(r)
      return policyAnswer()
    },
    'PUT /update-policy': r => {
      const rights = needOwner(r)
      const policy = o.policy
      if (!policy) throw apiError(404, 'No such path: /build/update-policy')
      if (!isObject(r.body) || typeof r.body.peopleMayUpdate !== 'boolean') throw apiError(400, 'Expected {peopleMayUpdate: true or false}')
      const on = r.body.peopleMayUpdate
      policy.setPeopleMayUpdate(on)
      log?.info(`updating: the first owner switched Update for everyone else ${on ? 'ON' : 'OFF'}`)
      audit({ id: rights.by?.id ?? 'local-machine', name: rights.by?.name ?? 'the PC\'s own program' }, { policy: { peopleMayUpdate: on } })
      return policyAnswer()
    },
    // F-318 (Shubham's orders oa668 and oa79a): the Build page's History tab. A PERSON reads four fields per PUBLISHED build (shared buildHistoryOf, an allow-list, never /info); the OWNER also reads Dev's short commit and the commit titles.
    // Open to whoever the API gate lets reach the Build page (the Access row 'build'); who is the owner is authorizeHistory's say (the first owner by id, or the PC's own program: a second owner reads the person's view).
    'GET /history': r => {
      const rights = (o.authorizeHistory ?? o.authorizeUpdate)(r) ?? { kind: 'owner' as const }
      const answer: BuildHistory = buildHistoryOf(publishedHistory(historyDir), rights.kind === 'owner' ? 'owner' : 'person')
      return answer
    },
    'POST /publish': r => {
      // F-119: from a page, only a browser signed in as sbskrrt; a local tool with the machine token and no page headers is as before.
      const actor = publishActor(r.headers, r.caller)
      if (!actor) throw authError(403, 'Only the owner, signed in, or Lead on the local machine channel may publish.', 'admin-only')
      // obcbd: told plainly, before any confirmation is asked for: this caller can never skip the checks.
      if (isObject(r.body) && r.body.checks === 'skip' && !maySkipTests(actor)) throw authError(403, SKIP_REFUSED, 'admin-only')
      let req: PublishRequest
      try { req = publishRequest(r.body) } catch (e) { throw apiError(400, e instanceof Error ? e.message : String(e)) }
      return startPublish(req, actor)
    },
  }

  /**
   * F-318: PUT /build/history/:id/note {note}: replaces a PUBLISHED build's note (empty clears it). The first owner (signed in, by id) or the PC's own program, the same wall as /build/publish: a person, a second owner and anyone else is refused
   * (403 admin-only) before the body is looked at. Over 12 lines of 200 characters is a 400 in words that never repeat the text; an id that is not a published record is a 404. The record is rewritten whole and renamed into place,
   * and ONE line in access-log.jsonl says who, when and which build, never the text. The answer is the edited row in the owner's shape.
   */
  function putHistoryNote(r: MountRequest, id: string): BuildHistoryOwnerRow {
    const actor = publishActor(r.headers, r.caller)
    if (!actor) throw authError(403, 'Only the owner, signed in, or Lead on the local machine channel may edit what a build gave.', 'admin-only')
    if (o.role() !== 'hub') throw apiError(404, 'The notes of builds are kept on the hub')
    if (!isObject(r.body) || Object.keys(r.body).some(k => k !== 'note')) throw apiError(400, 'Expected {note: text}')
    const parsed = parseBuildNote(r.body.note)
    if ('error' in parsed) throw apiError(400, parsed.error)
    let record: PublishRecord
    try {
      record = setPublishNote(historyDir, id, parsed.lines)
    } catch (e) {
      if (e instanceof NoSuchPublishedBuild) throw apiError(404, e.message)
      throw e
    }
    audit({ id: actor.id, name: actor.name }, { history: { note: parsed.lines.length ? 'edited' : 'cleared', version: record.version } })
    log?.info(`history: the note of build ${record.version ?? '?'} was ${parsed.lines.length ? 'edited' : 'cleared'}`)
    return buildHistoryOf([record], 'owner').rows[0] as BuildHistoryOwnerRow
  }

  /**
   * F-348: restarts the app WITHOUT pulling a build (the guard starts it again on any exit but 75). The first owner's signed-in page only: not a chat key, not the machine channel, not a person. Refused in fixed words, nothing
   * restarted: while a publish runs or an Update waits for the chats, when nothing would bring the app back (not under Start.cmd), and when one is already on its way. One log line and one line in the Access log.
   */
  async function restartApp(r: MountRequest) {
    const actor = publishActor(r.headers, r.caller)
    if (!actor || actor.kind !== 'owner' || r.headers['x-sad-chat-key'] !== undefined) throw authError(403, 'Only the owner, signed in on this page, restarts the app.', 'admin-only')
    if (r.body !== undefined && !(isObject(r.body) && Object.keys(r.body).length === 0)) throw apiError(400, 'Nothing to send: {}')
    const refuse = (code: RestartCode) => Object.assign(apiError(409, RESTART_WORDS[code]), { code })
    if (restartAt !== null) throw refuse('restart-already')
    if (!o.supervised) throw refuse('restart-unsupervised')
    // SAD_SUPERVISED is only read at the start: if the guard has died since, an exit would leave the app DOWN until Start is pressed. The guard must answer now.
    if (o.guardAnswers && !(await o.guardAnswers())) throw refuse('restart-unsupervised')
    if (publish?.state === 'running' || hostWait !== null) throw refuse('restart-busy')
    if (restartAt !== null) throw refuse('restart-already') // a second press that came in while the first looked for the guard
    restartAt = clock()
    audit({ id: actor.id, name: actor.name }, { restart: 'plain' })
    log?.info('restarting: asked on the Build page by the owner')
    try {
      o.restart(RESTART_EXIT_CODE)
    } catch (e) {
      restartAt = null
      log?.warn(`restarting: it failed: ${e instanceof Error ? e.message : String(e)}`)
      throw apiError(502, 'The app could not restart. Nothing was changed.')
    }
    return { restarting: true }
  }

  return {
    requestUpdate: () => startUpdate(),
    issuePermit,
    commitUpdate,
    busy: () => o.chatHostGate?.current?.busy() ?? 0,
    mount: {
      prefix: '/build',
      async http(r) {
        // F-318: the one route with a parameter in its path.
        const noteOf = r.method === 'PUT' ? /^\/history\/([a-f0-9]{32})\/note$/.exec(r.rest) : null
        if (noteOf) return putHistoryNote(r, noteOf[1]!)
        const run = routes[`${r.method} ${r.rest}`]
        if (!run) throw apiError(404, `No such path: /build${r.rest}`)
        return await run(r)
      },
    },
    info,
    check,
    close() {
      clearTimeout(first)
      clearInterval(every)
      if (hostTimer) clearInterval(hostTimer)
      if (devEvery) clearInterval(devEvery)
      running?.kill()
    },
  }
}
