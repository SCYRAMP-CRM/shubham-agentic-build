import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import os, { uptime } from 'node:os'
import path from 'node:path'
import { CRM_CLOUD_OFF_MODES, CRM_CLOUD_REASONS, type CrmCloudReasonCode, type CrmCloudSettingsChange, type CrmCloudState, type CrmCloudStatus } from '../../../shared/crm-cloud.ts'
import { writeAtomic } from '../../config.ts'
import { REMOVED_DIR } from '../local-sync-plan.ts'
import type { PinsHost } from '../pins-host.ts'
import type { CrmFilesService } from '../service.ts'
import {
  CLOUD_MARKER_FILE,
  CLOUD_PROVIDER,
  CLOUD_RECORD_FILE,
  CLOUD_STATE_DIR,
  checkFolder,
  cloudFolderDisplayName,
  countStop,
  CRASH_WINDOW_MS,
  defaultCloudFolder,
  inAppDriveLetter,
  instanceTag,
  localSyncFolder,
  pathKey,
  pendingRecordId,
  readCloudSettings,
  systemFolders,
  writeCloudSettings,
  type StoredCloudSettings,
} from './settings.ts'
import { CloudStartError, type CloudHost, type CloudHostModule, type CloudRecord } from './types.ts'

// F-420 phase 1: the cloud folder's CONTROL, on the agent's main thread. It is what the routes and the agent's start and stop talk to: the setting (OFF by default), the status in plain
// words, the decisions (start, stop, a registration left behind, the app's hard stops). It never loads anything native itself: the worker thread with Windows' cloud-files calls lives in
// host.ts, which is imported ONLY when the folder is turned on (or a registration left behind is removed). Off, this module reads one small file at most: no timer, no registry read.
//
// The hard-stop rule (the Lead, 5 Dec 2026, from the In-app drive's lesson: its breaker took a kill, an Update restart, a power cut or a logoff for a native crash and switched itself off
// for 18 days): a marker file is written while the folder is served and removed FIRST on every clean stop (turned off, the agent closing: an Update, SIGINT, SIGTERM).
//   - A marker older than this PC's last start (a shutdown, a power cut) changes nothing: it is removed.
//   - A marker newer than that = the app ended hard while serving: a plain notice and ONE automatic start again (the normal start).
//   - The marker found a second time within an hour = a real repeat: the folder waits (state 'held') until the person presses the one button (turning it on again).
//     Phase 2 (aligned with the In-app drive's B2 + D2 rule, settings.ts countStop): also three times within a day; stops are counted when found; the newest six are kept.
//   - It never switches to another way by itself (the In-app drive and "This PC's folder" are separate settings and are never touched from here).

export const REPEAT_WINDOW_MS = CRASH_WINDOW_MS
/** F-420 fixes (F7): what the one button says about a record that is not this app copy's. */
export const NOT_OURS = 'That registration is not this app copy\'s (another copy of the app, or a damaged record); it was left alone.'
/** A marker this much older than the PC's last start is from before it (clock and uptime are only roughly right). */
export const BOOT_SLACK_MS = 5000

export interface CloudControlOptions {
  /** The agent's state folder. */
  dir: string
  /** The folder the agent runs from (the app's own: the cloud folder may never be inside it). */
  root: string
  service: () => CrmFilesService | null
  pins: () => PinsHost | null
  signedIn: () => boolean
  log?: { info(m: string): void; warn(m: string): void }
  /** Start by itself at the agent's start when on. Default: yes, except in a test run (NODE_TEST_CONTEXT): a test never registers a folder with Windows by itself. */
  autoStart?: boolean
  /** Tests: */
  platform?: NodeJS.Platform
  home?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  bootTimeMs?: () => number
  /** The registry key's tag (default: made from the state folder). Tests use "scratch-...". */
  tag?: string
  /** The provider part of the registry key (default "CRM Files"; tests: "agent drive"). */
  provider?: string
  /** Loads host.ts (the worker and the native calls). Called only when the folder is to run, or a registration left behind is removed. */
  loadHost?: () => Promise<CloudHostModule>
}

export interface CloudControl {
  status(): CrmCloudStatus
  /** The owner's change (on, off, the folder); answers the status after it. */
  setSettings(change: CrmCloudSettingsChange): Promise<CrmCloudStatus>
  /** The one button for a registration left behind. */
  removeStale(): Promise<CrmCloudStatus>
  /** F-420 phase 2: the person's "Try again" for files of the folder that wait or did not go up (one, by its path inside the folder, or all). */
  retry(rel?: string): Promise<CrmCloudStatus & { retried: number }>
  /** At the agent's start: brings the folder up when it is on (and not held). */
  resume(): Promise<void>
  /** The agent closing: a clean stop (the marker goes first; the registration stays, so the icons stay and kept files open). */
  close(): Promise<void>
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split(String.fromCharCode(10))[0].slice(0, 300)

/** F-420 fixes 3 (N6): the files Windows or Explorer put into a folder by themselves (hidden: the person cannot see them to move them). Nothing else is ever overlooked. */
export const SYSTEM_NAMES: readonly string[] = ['desktop.ini', 'thumbs.db', '.ds_store']

/** A folder (not a link) holding only folders, all the way down (a link, a file, or a tree too deep to look through counts as something). */
function onlyFolders(dir: string, level = 0): boolean {
  if (level > 64) return false
  let list: string[]
  try {
    list = readdirSync(dir)
  } catch {
    return false
  }
  for (const name of list) {
    const p = path.join(dir, name)
    try {
      const st = lstatSync(p)
      if (!st.isDirectory() || st.isSymbolicLink() || !onlyFolders(p, level + 1)) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * What stops a folder from being used as the cloud folder (the names at its top, for the person's words); none = it may be used.
 *   - The folder this app used last (fixes 2 R1, fixes 3 N5/N6): ONLY "Removed in CRM" (a real folder, never sent up) and the hidden files Windows puts there by itself may be in it. Anything
 *     else (a kept file, or a folder, even an empty one: an empty folder the CRM no longer has would be made again in the CRM) waits for the person.
 *   - Any other folder: only empty folders may be in it (the person's new folder, made ready).
 */
export function blockingNames(folder: string, last: boolean, top: readonly string[] = readdirSync(folder)): string[] {
  return top.filter(name => {
    const p = path.join(folder, name)
    let st
    try {
      st = lstatSync(p)
    } catch {
      return true
    }
    if (st.isSymbolicLink()) return true
    if (last) {
      if (st.isDirectory()) return name.toLowerCase() !== REMOVED_DIR.toLowerCase()
      return !SYSTEM_NAMES.includes(name.toLowerCase())
    }
    return !(st.isDirectory() && onlyFolders(p))
  })
}

/** F-420 fixes 3 (N6): what was found, for the person's words: the first few names, each cut short, no control characters. */
export function foundText(names: readonly string[]): string {
  const clean = (n: string) => {
    const s = [...n].filter(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('')
    return s.length > 60 ? `${s.slice(0, 57)}...` : s
  }
  const shown = names.slice(0, 3).map(n => `"${clean(n)}"`).join(', ')
  return names.length > 3 ? ` Found in it: ${shown} and ${names.length - 3} more.` : ` Found in it: ${shown}.`
}

export function createCloudControl(o: CloudControlOptions): CloudControl {
  const platform = o.platform ?? process.platform
  const supported = platform === 'win32'
  const home = o.home ?? os.homedir()
  const env = o.env ?? process.env
  const now = o.now ?? Date.now
  const stateDir = path.join(o.dir, CLOUD_STATE_DIR)
  const markerPath = path.join(stateDir, CLOUD_MARKER_FILE)
  const recordPath = path.join(stateDir, CLOUD_RECORD_FILE)
  const name = cloudFolderDisplayName(env)
  const provider = o.provider ?? CLOUD_PROVIDER
  const tag = o.tag ?? instanceTag(o.dir)

  let host: CloudHost | null = null
  let state: CrmCloudState = 'off'
  let reason: { text: string; code: CrmCloudReasonCode } | null = null
  let crash: CrmCloudStatus['crash'] = null
  let busy: Promise<unknown> = Promise.resolve()
  /** F-420 fixes 2 (R2): a worker of this folder still finishing in the background (resolved when it has ended), or null. */
  let finishing: Promise<void> | null = null
  /** F-420 fixes 3 (N4): what it is finishing (a turn-off, or a start that did not answer in time). */
  let finishingAfter: 'turn-off' | 'start' | null = null
  /** F-420 fixes 3 (N1): a start was asked for while it finished (and is made once it has ended). */
  let startWaits = false
  /** F-420 phase 2: what a stop being made now does with the files (the person's choice in the very request that turns it off wins over the stored one). */
  let stopKeepFiles: boolean | null = null
  const keepFiles = () => stopKeepFiles ?? settings().offMode === 'keep-files'
  /** One change at a time (a start, a stop, a removal), in the order asked. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = busy.then(fn, fn)
    busy = run.catch(() => undefined)
    return run
  }

  const settings = (): StoredCloudSettings => readCloudSettings(o.dir)
  const folderOf = (s: StoredCloudSettings) => s.folder ?? defaultCloudFolder(home)
  const readRecord = (): CloudRecord | null => {
    try {
      const j = JSON.parse(readFileSync(recordPath, 'utf8')) as Partial<CloudRecord>
      if (typeof j.id === 'string' && typeof j.folder === 'string' && typeof j.clsid === 'string') return { id: j.id, clsid: j.clsid, folder: j.folder, provider: String(j.provider ?? ''), name: String(j.name ?? ''), at: String(j.at ?? ''), ...(j.pending === true ? { pending: true } : {}) }
    } catch {
      // none
    }
    return null
  }
  /** F-420 fixes (F7): a record of THIS app copy: its provider and the tag of ITS state folder (Build and Dev differ), never acted on otherwise. */
  const ownRecord = (r: CloudRecord): boolean => {
    const [p, , t] = r.id.split('!')
    return r.provider === provider && p === provider && t === tag
  }
  const writeRecord = (r: CloudRecord | null) => {
    try {
      if (r) writeAtomic(recordPath, JSON.stringify(r))
      else rmSync(recordPath, { force: true })
    } catch (e) {
      o.log?.warn(`cloud folder: its record could not be kept (${errText(e)})`)
    }
  }

  // ---- the hard-stop rule, at the agent's start (a file is read only if it is there) ----
  if (supported && existsSync(markerPath)) {
    let at = Number.NaN
    try {
      at = Date.parse(String((JSON.parse(readFileSync(markerPath, 'utf8')) as { startedAt?: unknown }).startedAt))
    } catch {
      // an unreadable marker is still a marker
    }
    if (Number.isNaN(at)) {
      try {
        at = statSync(markerPath).mtimeMs
      } catch {
        at = now()
      }
    }
    try {
      rmSync(markerPath, { force: true })
    } catch {
      // it would only be found again: the counter below still holds
    }
    const boot = (o.bootTimeMs ?? (() => now() - uptime() * 1000))()
    if (at < boot - BOOT_SLACK_MS) o.log?.info('cloud folder: a marker from before this PC started was removed; nothing changes')
    else {
      const s = settings()
      // phase 2: the In-app drive's rule (countStop): counted when found, twice within an hour OR three times within a day = held
      const counted = countStop(s.crashes, now())
      const held = counted.off
      try {
        writeCloudSettings(o.dir, { ...s, crashes: counted.stops, held: s.held || held })
      } catch (e) {
        o.log?.warn(`cloud folder: the hard stop could not be remembered (${errText(e)})`)
      }
      crash = { at: new Date(at).toISOString(), retried: !(s.held || held) }
      o.log?.warn(held ? 'cloud folder: the app stopped too often while the folder was served (twice within an hour, or three times within a day); it waits for the owner to turn it on again' : 'cloud folder: the app stopped while the folder was served; it is started again once')
    }
  }

  const writeMarker = () => writeAtomic(markerPath, JSON.stringify({ startedAt: new Date(now()).toISOString(), pid: process.pid }))
  const removeMarker = () => {
    try {
      rmSync(markerPath, { force: true })
    } catch {
      // a marker that cannot be removed is counted once at the next start: the safe side
    }
  }

  /** Can the folder be where the setting says? The plain reason, or null. Pure reads of small files and the folder's listing. */
  function blockedBy(folder: string, record: CloudRecord | null, s: StoredCloudSettings = settings()): { text: string; code: CrmCloudReasonCode } | null {
    const bad = checkFolder(folder, { localSync: localSyncFolder(o.dir, home), home, notInside: [o.root, o.dir, ...systemFolders(env)], driveLetter: inAppDriveLetter(o.dir) })
    if (bad) return { text: bad.reason, code: bad.code }
    // empty, missing, or the very folder this agent registered before (its placeholders are ours)
    const ours = record !== null && pathKey(record.folder) === pathKey(folder)
    if (!ours) {
      let names: string[] = []
      try {
        names = readdirSync(folder)
      } catch {
        // not there yet: it is made
      }
      // F-420 fixes 2 (R1): the folder used before (G9) is NOT "ours" when files were kept in it at turn-off: with the record gone, each would look like a file of this PC at a CRM file's
      // place and be sent up again (conflict copies, files the CRM deleted coming back). Fixes 3 (N5, N6): only "Removed in CRM" and Windows' own hidden files may stay in it; another
      // folder may hold empty folders. Anything else waits for the person, who is told what was found.
      const last = s.lastFolder !== null && pathKey(s.lastFolder) === pathKey(folder)
      const found = names.length > 0 ? blockingNames(folder, last, names) : []
      if (found.length > 0) return { text: `${last ? CRM_CLOUD_REASONS.keptFilesLeft : CRM_CLOUD_REASONS.notEmpty}${foundText(found)}`, code: 'not-empty' }
    }
    return null
  }

  function stale(): CrmCloudStatus['stale'] {
    const r = readRecord()
    if (!r || host?.alive()) return null
    const s = settings()
    if (s.on && pathKey(r.folder) === pathKey(folderOf(s))) return null
    return { folder: r.folder, id: r.id, since: r.at }
  }

  /** host.ts (the worker thread and Windows' calls), imported the first time it is needed and never while the folder is off. */
  const loadHost = (): Promise<CloudHostModule> => (o.loadHost ? o.loadHost() : import('./host.ts'))

  async function startNow(): Promise<void> {
    const s = settings()
    if (!supported || !s.on || s.held || host?.alive()) return
    // F-420 fixes 2 (R2): a worker of this folder is still finishing a turn-off (or a start) in the background: a new one would have its placeholders and its registry keys removed
    // under it. It waits; once that worker has ended, it starts by itself (holdUntil)
    if (finishing) {
      // F-420 fixes 3 (N1): ONLY a start refused for this reason is made once that worker has ended (never a failed or timed-out start again: that looped)
      startWaits = true
      state = 'blocked'
      reason = { text: finishingText(), code: 'turning-off' }
      return
    }
    const folder = folderOf(s)
    const record = readRecord()
    // A registration of ANOTHER folder (the setting changed while the app was off) is left for the one button: never two at once.
    if (record && pathKey(record.folder) !== pathKey(folder)) {
      state = 'blocked'
      reason = { text: `The folder was moved from ${record.folder}: remove the old registration first (one button), then it starts in the new place.`, code: 'folder' }
      return
    }
    const why = blockedBy(folder, record)
    if (why) {
      state = 'blocked'
      reason = why
      return
    }
    state = 'starting'
    reason = null
    try {
      const mod = await loadHost()
      const h = mod.createCloudHost({
        dir: o.dir,
        folder,
        provider,
        name,
        tag,
        service: o.service,
        pins: o.pins,
        signedIn: o.signedIn,
        log: o.log,
        keepFiles,
        onRecord: writeRecord,
        onStopped: why => {
          removeMarker()
          if (host !== h) return
          host = null
          state = 'error'
          reason = { text: why || CRM_CLOUD_REASONS.stopped, code: 'failed' }
        },
      })
      host = h
      writeMarker()
      // F-420 fixes (G3): a record BEFORE Windows is asked (the worker answers the real one once it is made): the app stopping in between still leaves a registration the status shows
      // and its one button removes
      if (!record) writeRecord({ id: pendingRecordId(provider, tag), clsid: '', provider, name, folder, at: new Date(now()).toISOString(), pending: true })
      await h.start()
      state = 'running'
    } catch (e) {
      removeMarker()
      // nothing was registered for sure (the worker itself answered, without a record): the pending record goes; else it stays for the one button
      if (!record && readRecord()?.pending && (e as { maybeRegistered?: boolean }).maybeRegistered !== true) writeRecord(null)
      // F-420 fixes 2 (R2): a start that did not answer in time goes on in the background: nothing new starts in the folder until its worker has ended
      holdUntil(e, 'start')
      const h = host
      host = null
      await h?.stop({ unregister: false }).catch(x => holdUntil(x, 'start'))
      state = 'error'
      reason = e instanceof CloudStartError ? { text: e.message, code: e.code } : { text: `${CRM_CLOUD_REASONS.failed.slice(0, -1)} (${errText(e)}).`, code: 'failed' }
      o.log?.warn(`cloud folder: could not start (${reason.text})`)
    }
  }

  /**
   * Stops what runs; with `unregister`, Windows forgets the folder and the registry entries go. A removal that fails is said in the log and the record stays, so the status shows it as a
   * registration left behind, with its one button (the person's "off" is still written: nothing is served).
   */
  async function stopNow(unregister: boolean): Promise<void> {
    // A clean stop: the marker goes FIRST (the agent may exit while the worker is still asked to stop).
    removeMarker()
    const h = host
    host = null
    try {
      if (h) await h.stop({ unregister })
      else if (unregister) {
        // Not running, but registered (a start that failed, or the app restarted with the setting off): the registration still goes.
        const r = readRecord()
        if (r && !ownRecord(r)) throw new Error(NOT_OURS)
        // F-420 fixes 3 (N3): while a worker of this folder still finishes, no second one is started for it: the record stays, and the one button removes it afterwards
        if (r && finishing) o.log?.info('cloud folder: turned off; a worker of the folder is still finishing, so the registration is left for the one button')
        else if (r) {
          const mod = await loadHost()
          // as the one button (5a73e18): every file whose bytes are here stays (nothing can be proved without the CRM's list)
          await mod.removeRegistration(r, { log: o.log, keepFiles: true, provider, tag })
          writeRecord(null)
        }
      }
    } catch (e) {
      // F-420 fixes 2 (R2): a stop that did not answer in time goes on in the background (it may still remove files and the registration): nothing new starts until it has ended
      holdUntil(e)
      o.log?.warn(`cloud folder: it was stopped, but Windows could not forget it completely (${errText(e)}); the status offers the one button`)
    }
    state = 'off'
    reason = null
  }

  /**
   * F-420 fixes 2 (R2): remembers a worker of this folder left to finish in the background (a stop, a removal or a start that did not answer in time: its error carries `finishing`, resolved
   * when that worker has ended). Until then nothing new starts in the folder and the one button waits; afterwards a folder turned on meanwhile starts by itself.
   */
  function holdUntil(e: unknown, after: 'turn-off' | 'start' = 'turn-off'): void {
    const p = (e as { finishing?: Promise<void> } | null)?.finishing
    if (!p) return
    finishing = p
    finishingAfter = after
    void p.then(() => {
      if (finishing !== p) return
      finishing = null
      finishingAfter = null
      o.log?.info('cloud folder: the worker that was still finishing has ended')
      // F-420 fixes 3 (N1): a start is made now only if one was asked for and refused while it finished (never the failed or timed-out start again by itself)
      if (!startWaits) return
      startWaits = false
      void serial(async () => {
        if (settings().on && !host?.alive()) await startNow()
      })
    })
  }
  /** F-420 fixes 3 (N4): the person's words while a worker of this folder still finishes, after a turn-off or after a start that did not answer in time. */
  const finishingText = () => (finishingAfter === 'start' ? CRM_CLOUD_REASONS.startFinishing : CRM_CLOUD_REASONS.turningOff)

  function status(): CrmCloudStatus {
    const s = settings()
    const folder = folderOf(s)
    const h = host?.status()
    // On but not started yet (the agent starts it at once at its start): 'starting'.
    const st: CrmCloudState = !supported ? 'unsupported' : !s.on ? 'off' : s.held ? 'held' : state === 'off' ? 'starting' : state
    const why: { text: string; code: CrmCloudReasonCode } | null = !supported
      ? { text: CRM_CLOUD_REASONS.unsupported, code: 'unsupported' }
      : !s.on
        ? null
        : s.held
          ? { text: CRM_CLOUD_REASONS.held, code: 'held' }
          : st === 'running' && !o.signedIn()
            ? { text: CRM_CLOUD_REASONS.signedOut, code: 'signed-out' }
            : reason
    // F-420 fixes 2 (R2): while a worker of this folder is still finishing in the background, that is what the person is told (nothing new starts meanwhile)
    const turning = supported && finishing !== null
    const said = turning && st !== 'running' && st !== 'held' ? { text: finishingText(), code: 'turning-off' as const } : why
    const record = readRecord()
    return {
      supported,
      on: s.on,
      state: st,
      reason: said?.text ?? null,
      reasonCode: said?.code ?? null,
      folder,
      name,
      registered: h?.registered ?? (record !== null && s.on && pathKey(record.folder) === pathKey(folder)),
      registry: h?.registry ?? { entry: record !== null, key: record?.id ?? null },
      counts: h?.counts ?? { folders: 0, files: 0, cloudOnly: 0, onThisPc: 0, kept: 0, waitingForSize: 0 },
      stale: supported ? stale() : null,
      crash,
      lastPass: h?.lastPass ?? null,
      errors: h?.errors ?? [],
      notes: h?.notes ?? [],
      // phase 2: files made or changed in the folder go up while it runs
      uploads: st === 'running',
      offMode: s.offMode,
      offModeText: s.offMode === 'keep-files' ? CRM_CLOUD_REASONS.offKeepFiles : CRM_CLOUD_REASONS.offRemoveCopies,
      countsAt: h?.countsAt ?? null,
      pending: h?.pending ?? [],
      keeping: h?.keeping ?? [],
      icons: h?.icons ?? null,
      turningOff: turning,
      ...(turning && finishingAfter ? { finishingAfter } : {}),
    }
  }

  return {
    status,
    setSettings: change =>
      serial(async () => {
        if (!supported) return status()
        const s = settings()
        const next: StoredCloudSettings = { ...s }
        if (change.folder !== undefined) {
          // F-420 fixes (G8): kept as Windows writes it ("C:/x/" is "C:\x"), so the registration takes exactly what was checked
          const given = typeof change.folder === 'string' ? change.folder.trim() : ''
          const f = given ? path.win32.normalize(given).replace(/(?<=.)[\\/]+$/, '') : ''
          if (f) {
            const bad = checkFolder(f, { localSync: localSyncFolder(o.dir, home), home, notInside: [o.root, o.dir, ...systemFolders(env)], driveLetter: inAppDriveLetter(o.dir) })
            if (bad) throw Object.assign(new Error(bad.reason), { status: 400 })
          }
          next.folder = f || null
        }
        if (change.on !== undefined) next.on = change.on
        if (change.offMode !== undefined) {
          if (!CRM_CLOUD_OFF_MODES.includes(change.offMode)) throw Object.assign(new Error('offMode must be remove-copies or keep-files.'), { status: 400 })
          next.offMode = change.offMode
        }
        // Turning it on is the person's button: a hold after a repeat, and the count of hard stops, are cleared by it.
        if (change.on === true) {
          next.held = false
          next.crashes = []
          crash = null
        }
        const moved = pathKey(folderOf(next)) !== pathKey(folderOf(s))
        // F-420 fixes (G8): while the folder is served, a new place that cannot be used (someone else's files in it) is refused BEFORE the folder in use is touched: nothing changes.
        // (Not served: the setting is kept and the status says 'blocked' with the reason, as before.)
        if (moved && next.on && host) {
          const why = blockedBy(folderOf(next), readRecord(), next)
          if (why) throw Object.assign(new Error(why.text), { status: 400 })
        }
        // Off, or a new place: what runs stops, and Windows forgets the folder (the setting is written after, so a failure here leaves it as it was). What happens to the files is the
        // choice in this very request when it has one (phase 2).
        if ((s.on && !next.on) || (moved && host)) {
          // F-420 fixes (G9): the folder this app used is remembered: what was left in it (files kept on turning off) never stops it being used again
          next.lastFolder = folderOf(s)
          stopKeepFiles = next.offMode === 'keep-files'
          try {
            await stopNow(true)
          } finally {
            stopKeepFiles = null
          }
        }
        writeCloudSettings(o.dir, next)
        if (next.on) await startNow()
        return status()
      }),
    removeStale: () =>
      serial(async () => {
        const st = stale()
        const r = readRecord()
        if (!st || !r) return status()
        if (!ownRecord(r)) throw Object.assign(new Error(NOT_OURS), { status: 409 })
        // F-420 fixes 2 (R2): not while a worker of this folder is still finishing in the background
        if (finishing) throw Object.assign(new Error(finishingText()), { status: 409 })
        const mod = await loadHost()
        // The one button for a registration left behind ALWAYS keeps every file whose bytes are on this PC, whatever the turn-off setting says (shared/crm-cloud.ts says so and the card's words say so): without the CRM's list of what it still has nothing can be proved to be only a copy, so nothing is deleted here.
        try {
          await mod.removeRegistration(r, { log: o.log, keepFiles: true, provider, tag })
        } catch (e) {
          holdUntil(e)
          throw e
        }
        writeRecord(null)
        o.log?.info('cloud folder: a registration left behind was removed')
        if (settings().on && !host) await startNow()
        return status()
      }),
    retry: async rel => {
      const n = host?.retry?.(rel) ?? 0
      return { ...status(), retried: n }
    },
    resume: () =>
      serial(async () => {
        if (o.autoStart === false || (o.autoStart === undefined && env.NODE_TEST_CONTEXT)) return
        await startNow()
      }),
    close: () => {
      // FIRST and synchronously: the agent may exit before the worker has stopped (an Update restart does), and a marker left behind would count as a hard stop.
      removeMarker()
      return serial(async () => {
        removeMarker()
        const h = host
        host = null
        await h?.stop({ unregister: false }).catch(() => undefined)
      })
    },
  }
}
