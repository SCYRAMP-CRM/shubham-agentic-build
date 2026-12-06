import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import path from 'node:path'
import { CRM_METHOD_NAMES, type CrmMountStatus } from '../../../shared/crm-files.ts'
import { BOOT_SLACK_MS, CRASH_DAY_LIMIT, CRASH_DAY_WINDOW_MS, CRASH_LIMIT, CRASH_WINDOW_MS, countStop } from '../mount-win.ts'
import type { CrmFilesService, MountDriver } from '../service.ts'
import { driveLabel } from '../drive-label.ts'
import { clientScriptPath } from './fuse-client-script.ts'
import { controlDirFor } from './fuse-control-server.ts'
import { createLinuxFolder, type LinuxFolderStatus } from './linux-folder.ts'
import { BUSY_REASON } from './fuse-native.ts'
import type { NativeStart } from './mount-fuse-native.ts'

// F-436 (Linux CRM Files folder), WIRING: the FUSE folder as a MountDriver (the same interface the old gvfs drive has, so the existing mount routes and the page's card work unchanged), the crash breaker, and the
// choice between the two drives. Nothing here starts by itself and koffi is never loaded here (only inside the folder's own thread, when it starts).
//
// THE RULES (the Lead's and Agent 14's, 6 Dec 2026):
//   - OFF unless the person chose it: config.json "crmLinuxFolder": "fuse" (hand-edited, like crmDriveMethod). Anything else, or a wrong value, is the old gvfs drive.
//   - A CRASH FALLS BACK to the old gvfs drive, never touching the CRM: the folder's marker ({startedAt,pid,mountpoint}) is written when it starts and removed at a clean end (mount-fuse-native.ts). Found at the
//     next start it is ONE counted stop with the SAME rule as the Windows in-app drive (mount-win.ts countStop, CRASH_LIMIT in an hour or CRASH_DAY_LIMIT in a day, imported, not copied): the first is a calm
//     notice and the folder starts again; a pattern turns the FUSE folder OFF and the gvfs drive runs instead (the card says why). A marker OLDER THAN THIS PC'S LAST START (a shutdown, a power cut) is ignored
//     (BOOT_SLACK_MS, no process-id test: ids are reused). A trip is HELD for a day (T1) and remembered for a week (T1b: one new stop in that week trips again at once); changing "crmLinuxFolder" or "crmLinuxFolderPath" in config.json clears the stops and the trip (T3: only when the setting's key changed, and the key is stored only once the FUSE driver has been built, so a gvfs-to-fuse flip alone does not clear a trip), and so does deleting fuse-stops.json.
//   - close() (the agent ending, an Update) drops the marker SYNCHRONOUSLY first, then ends the folder with force; resume() (the agent starting) brings the folder back if it was on.
//   - while the app is off the mount point is an empty folder with one note in it; at an Update a copy out of the folder stops half-way. The status says so.

export const FUSE_MARKER = 'crm-folder-fuse-running.json'
export const FUSE_STATE = 'crm-folder-linux.json'
export const FUSE_STOPS = 'fuse-stops.json'

export const UPDATE_NOTE = 'During an Update the CRM Files folder is empty until the app is back; a copy out of it stops half-way. After a hard stop the folder is cleaned up at the next start.'
export const CRASH_NOTICE = 'The app was stopped while the CRM Files folder was up last time; the folder was started again.'
/** T1b: how long an old trip is remembered (ms): one new stop within it trips the breaker again at once. */
export const TRIP_MEMORY_MS = 7 * 24 * 60 * 60 * 1000

export const TRIPPED_REASON = 'The app was stopped several times while the FUSE folder was up, so the older gvfs drive is used instead. The FUSE folder is tried again after a day, or when you change crmLinuxFolder or crmLinuxFolderPath in config.json, or delete fuse-stops.json in the app\'s state folder.'

export interface FolderLike {
  start(): Promise<NativeStart>
  end(opt?: { force?: boolean }): Promise<{ ended: boolean; busy?: boolean; lazy?: boolean; reason?: string }>
  alive(): boolean
  status(): LinuxFolderStatus
}

export interface FuseDriverOptions {
  folder: FolderLike
  /** The folder in the file manager (shown as "where"). */
  mountpoint: string
  /** The drive's name ("Shubham Agentic Dev"). */
  driveName: string
  /** The crash marker's file (the one the folder's host writes). */
  markerFile: string
  /** The agent's state folder for crm-folder-linux.json and fuse-stops.json. */
  stateDir: string
  /**
   * T3 (Agent 14's wiring read): what the person chose in config.json ("crmLinuxFolder" and "crmLinuxFolderPath" as one text). A DIFFERENT one than at the last start clears the counted stops and the trip (the person
   * changed the setting); any other rewrite of config.json by the app (a role, a port) clears nothing.
   */
  settingKey?: string
  /** When this PC started (ms since 1970); default: now minus the uptime. */
  bootTimeMs?: () => number
  now?: () => number
  log?: { info(m: string): void; warn(m: string): void }
}

interface StopsFile {
  stops: string[]
  settingKey: string | null
  /** When the breaker tripped (ms since 1970): held for a day from then (T1). */
  trippedAt?: number | null
}

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}
const writeJson = (file: string, value: unknown): void => {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value))
  } catch {
    // a state file that cannot be written only means the next start does not know (the safe side for "on": it stays off)
  }
}

/** Is the pattern reached by these stops at this time (pure; the same two rules as countStop, asked without adding a stop)? */
export function stopsTrip(stops: readonly string[], now: number): boolean {
  const ms = stops.map(t => Date.parse(t)).filter(t => !Number.isNaN(t) && t <= now && now - t < CRASH_DAY_WINDOW_MS)
  return ms.filter(t => now - t < CRASH_WINDOW_MS).length >= CRASH_LIMIT || ms.length >= CRASH_DAY_LIMIT
}

/** What the marker (if any) means at this start (pure apart from reading the marker text given): counted as a stop of the app, or ignored. */
export function judgeMarker(markerText: string | null, bootMs: number): 'none' | 'ignored' | 'stop' {
  if (markerText === null) return 'none'
  let startedAt = Number.NaN
  try {
    startedAt = Date.parse((JSON.parse(markerText) as { startedAt?: string }).startedAt ?? '')
  } catch {
    // an unreadable marker is not evidence of a stop
  }
  return !Number.isNaN(startedAt) && startedAt >= bootMs - BOOT_SLACK_MS ? 'stop' : 'ignored'
}

export type FuseDriver = MountDriver & { resume(): Promise<void>; close(): Promise<void>; dropMarker(): void; tripped(): { reason: string } | null }

export function createFuseDriver(o: FuseDriverOptions): FuseDriver {
  const now = o.now ?? Date.now
  const boot = (o.bootTimeMs ?? (() => Date.now() - uptime() * 1000))()
  const stateFile = path.join(o.stateDir, FUSE_STATE)
  const stopsFile = path.join(o.stateDir, FUSE_STOPS)

  // ---- the breaker, read once at construction (before anything is chosen) ----
  let stops = readJson<StopsFile>(stopsFile) ?? { stops: [], settingKey: o.settingKey ?? null, trippedAt: null }
  let cleared = false
  if (o.settingKey !== undefined && stops.settingKey !== o.settingKey) {
    // the person changed the setting: a fresh start (written back below, so the next start sees it too)
    cleared = stops.stops.length > 0 || stops.settingKey !== null || (stops.trippedAt ?? null) !== null
    stops = { stops: [], settingKey: o.settingKey, trippedAt: null }
  }
  let notice: string | null = null
  let markerText: string | null = null
  try {
    markerText = existsSync(o.markerFile) ? readFileSync(o.markerFile, 'utf8') : null
  } catch {
    markerText = null
  }
  const verdict = judgeMarker(markerText, boot)
  if (verdict !== 'none') {
    try {
      rmSync(o.markerFile, { force: true })
    } catch {
      // a marker that cannot be removed is judged again next time
    }
  }
  if (verdict === 'stop') {
    const c = countStop(stops.stops, now())
    // T1b (Agent 14's third read): a fault that is still there would cost two app stops a day (the retry after the day is one stop, which alone does not trip): while an OLD trip is remembered (a week) one new stop trips at once
    const remembered = stops.trippedAt != null && stops.trippedAt <= now() && now() - stops.trippedAt < TRIP_MEMORY_MS
    c.off = c.off || remembered
    // T1 (Agent 14's wiring read): a trip is HELD for the day window. Without it the stops aged out of the hour rule and the folder was tried again by itself (about three more stops on the first day, then one a day).
    stops = { stops: c.stops, settingKey: stops.settingKey, trippedAt: c.off ? now() : (stops.trippedAt ?? null) }
    notice = CRASH_NOTICE
    o.log?.warn(`crm folder: the app was stopped while the FUSE folder was up (counted: ${c.stops.length})`)
  }
  if (verdict !== 'none' || cleared) writeJson(stopsFile, stops)
  const trippedNow = stopsTrip(stops.stops, now()) || (stops.trippedAt != null && stops.trippedAt <= now() && now() - stops.trippedAt < CRASH_DAY_WINDOW_MS)

  let lastReason: string | null = null
  let lastCode: CrmMountStatus['reasonCode'] = null
  const wasOn = (): boolean => readJson<{ on?: boolean }>(stateFile)?.on === true
  const setOn = (on: boolean): void => writeJson(stateFile, { on })

  async function status(): Promise<CrmMountStatus> {
    const alive = o.folder.alive()
    const f = o.folder.status()
    const reason = trippedNow ? TRIPPED_REASON : lastReason
    return {
      supported: true,
      driver: 'installed',
      driverName: 'FUSE folder (inside the app)',
      running: alive,
      mounted: alive,
      where: o.mountpoint,
      reason,
      reasonCode: reason ? (lastCode ?? 'failed') : null,
      installable: false,
      writable: false,
      waiting: 0,
      method: 'fuse',
      methodName: CRM_METHOD_NAMES.fuse,
      driveName: o.driveName,
      problem: reason ? { reason, fix: null } : null,
      notice: [notice, alive ? UPDATE_NOTE : null].filter(Boolean).join(' ') || null,
      adapters: f.adapters,
    }
  }

  async function start(): Promise<CrmMountStatus> {
    if (trippedNow || closing) return status()
    const r = await o.folder.start()
    if (r.ok) {
      lastReason = null
      lastCode = null
      setOn(true)
    } else {
      lastReason = r.reason
      lastCode = r.code
    }
    return status()
  }

  async function stop(): Promise<CrmMountStatus> {
    const r = await o.folder.end()
    if (r.ended) {
      lastReason = null
      lastCode = null
      setOn(false)
    } else {
      lastReason = r.busy ? BUSY_REASON : (r.reason ?? 'The folder did not stop.')
      lastCode = 'failed'
    }
    return status()
  }

  // T4b (Agent 14's third read): once the app is shutting down (the marker has been dropped), a start that is still on its way (the folder coming up after an Update's restart, a resume) must not begin: it would
  // write a NEW marker after the drop, and the next start would count it as a stop of the app
  let closing = false
  function dropMarker(): void {
    closing = true
    try {
      rmSync(o.markerFile, { force: true })
    } catch {
      // the marker stays: the next start counts one stop, which is the safe side
    }
  }

  return {
    status,
    start,
    stop,
    /** The agent starts: the folder comes back if it was on (an Update brings it back), unless the breaker has tripped. */
    async resume() {
      if (trippedNow) {
        o.log?.warn('crm folder: the FUSE folder is off because the app was stopped too often while it was up (the gvfs drive is used)')
        return
      }
      if (!wasOn()) return
      await start().catch(e => o.log?.warn(`crm folder: could not start (${e instanceof Error ? e.message : String(e)})`))
    },
    /** The agent ends (an Update, a stop): the marker goes FIRST and synchronously (the watchdog may kill a hung stop), then the folder is ended with force; "was on" is kept, so it comes back. */
    async close() {
      dropMarker()
      await o.folder.end({ force: true }).catch(() => undefined)
    },
    dropMarker,
    tripped: () => (trippedNow ? { reason: TRIPPED_REASON } : null),
  }
}

/** The status of a drive with a calm line added (the gvfs drive used instead of a tripped FUSE folder: the card still says why). */
export function withNotice<T extends MountDriver>(base: T, text: string): T {
  const add = (s: CrmMountStatus): CrmMountStatus => ({ ...s, notice: [s.notice, text].filter(Boolean).join(' ') })
  return { ...base, status: async () => add(await base.status()), start: async () => add(await base.start()), stop: async () => add(await base.stop()) }
}

/** The folder's default mount point: "~/CRM Files (<drive name>)": per app instance (Dev and Build get their own), never ~/CRM-Drive (that is the synced copy). */
export const defaultFolder = (home: string, driveName: string): string => path.posix.join(home, `CRM Files (${driveName})`)

/** The mount point as the kernel will see it: the real path of its parent (a link above it is resolved) plus its own name, without a trailing slash. */
export function canonicalFolder(p: string, real: (x: string) => string = realpathSync): string {
  const trimmed = p.length > 1 ? p.replace(/\/+$/, '') || '/' : p
  try {
    return real(trimmed)
  } catch {
    try {
      return path.posix.join(real(path.posix.dirname(trimmed)), path.posix.basename(trimmed))
    } catch {
      return trimmed
    }
  }
}

export interface LinuxDriveSetup {
  /** The setting from config.json (left out: gvfs). */
  setting: 'gvfs' | 'fuse' | undefined
  /** The old gvfs drive, already made. */
  gvfs: MountDriver & { resume(): Promise<void>; close(): Promise<void> }
  service: () => CrmFilesService | null
  /** The agent's state folder for the CRM files (…/agentic). */
  stateDir: string
  home: string
  /** The app's folder (for the drive's name: Build or Dev). */
  root: string
  /** config.json "crmLinuxFolderPath", or undefined. */
  path?: string
  /** What was chosen in config.json, as one text (see FuseDriverOptions.settingKey): `${setting}|${path}`. */
  settingKey?: string
  env?: NodeJS.ProcessEnv
  log?: { info(m: string): void; warn(m: string): void }
}

/**
 * The ONE place main.ts calls: which drive runs on this Linux PC. Anything but "fuse" is the gvfs drive untouched. "fuse" builds the folder (nothing starts), and when the breaker has tripped the gvfs drive is
 * used with the reason on its card. `fuse` is the FUSE driver when one was made (main.ts drops its marker at the very start of a shutdown).
 */
export function chooseLinuxDrive(o: LinuxDriveSetup): { driver: MountDriver & { resume(): Promise<void>; close(): Promise<void> }; fuse: FuseDriver | null } {
  if (o.setting !== 'fuse') return { driver: o.gvfs, fuse: null }
  const driveName = driveLabel({ root: o.root })
  const mountpoint = canonicalFolder(o.path ?? defaultFolder(o.home, driveName))
  const markerFile = path.join(o.stateDir, FUSE_MARKER)
  const env = o.env ?? process.env
  const folder = createLinuxFolder({
    mountpoint,
    service: o.service,
    controlDir: controlDirFor({ xdgRuntimeDir: env.XDG_RUNTIME_DIR, stateDir: path.join(o.stateDir, 'ctl'), mountpoint }),
    // the file system's name in /proc/mounts: the drive's name with its spaces made dashes (only plain characters are allowed there)
    fsname: driveName.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'crm-files',
    markerFile,
    // the client program of the right-click items, written at every start of the folder (inside the app's own state folder)
    clientFile: clientScriptPath(o.stateDir),
    log: o.log,
  })
  const fuse = createFuseDriver({ folder, mountpoint, driveName, markerFile, stateDir: o.stateDir, settingKey: o.settingKey, log: o.log })
  const tripped = fuse.tripped()
  return tripped ? { driver: withNotice(o.gvfs, tripped.reason), fuse } : { driver: fuse, fuse }
}
