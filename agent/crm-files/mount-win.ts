import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access } from 'node:fs/promises'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, uptime } from 'node:os'
import path from 'node:path'
import { CRM_AGENT_DRIVE_LABEL, CRM_FILES_REASONS, CRM_METHOD_NAMES, type CrmDriveMethodSetting, type CrmDriveProblem, type CrmDriverChoice, type CrmMountStatus, type CrmReveal, type CrmVia } from '../../shared/crm-files.ts'
import { startBridge, type Bridge, type BridgeOptions } from './bridge.ts'
import { createWinDav } from './mount-win-dav.ts'
import { createWinNative } from './mount-winfsp-native.ts'
import { CrmFilesError, MARKETING_FOLDER_OFF_FILE, type CrmFilesService, type MountDriver } from './service.ts'

// F-126: the CRM files as a Windows drive (default Y:). The host is crm-fs.exe, our own build of the CRM Files drive (crm-fs/ in the repo; WinFsp underneath). This starts it with a
// bridge address and a one-run secret in its environment, stops it by its own process id (never by name, never a tree, and never the old build's crm-fs.exe or its X:), and says in plain
// words why it can not run. Whether it should be running is remembered across restarts.
// o6e65 (the old app's way): the drive mounts BY ITSELF while the CRM is signed in (setting "auto", ON unless switched off; the old way, Start by hand, is OFF), and goes down when the CRM
// signs out. A drive stopped on purpose stays stopped. It only ever touches the host program it started itself, never a letter that something else holds. The status also says how many saves
// wait in the host's pending folder and where the pending and recovered folders are; reveal() opens File Explorer on the drive or on one of those two (three fixed places, no path from outside).

export const DEFAULT_LETTER = 'Y:'
/** S9a2: written while the in-app drive is up (mount-winfsp-native.ts); found at the agent's start = the agent was stopped while it was up. */
export const INAPP_MARKER = 'inapp-drive-running.json'
/** S9a3: a marker older than the PC's last start by more than this is from before it (clock and uptime are only roughly right): ignored. */
export const BOOT_SLACK_MS = 5000
/** F-418 (B2): a marker found at the agent's start is ONE unexplained stop (a hard kill, a crash): the drive is started again by itself. This many within CRASH_WINDOW_MS and the in-app drive stays off until the person turns it on again. */
export const CRASH_LIMIT = 2
export const CRASH_WINDOW_MS = 60 * 60 * 1000
/** F-418 (D2): a fault that stops the agent less often than hourly would show the notice for ever, so a second rule: this many within CRASH_DAY_WINDOW_MS is a pattern too. */
export const CRASH_DAY_LIMIT = 3
export const CRASH_DAY_WINDOW_MS = 24 * 60 * 60 * 1000
/** F-418 (D2): the list of counted stops in crm-drive.json is bounded (the newest ones). */
export const CRASH_KEEP = 6

/**
 * F-418 (B2 + D2): the breaker's rule, pure. `prior` is the counted stops saved so far (ISO times, any order, anything unreadable ignored), `now` the time of this one. A saved stop counts only while it is
 * less than a DAY old and not in the future (a clock that went back: dropped, the count starts again); the new list is the ones that count plus this one, the newest CRASH_KEEP of them. It is a pattern (off = true)
 * when this stop is the CRASH_LIMIT-th within an hour or the CRASH_DAY_LIMIT-th within a day.
 */
export function countStop(prior: readonly string[], now: number): { stops: string[]; off: boolean } {
  const kept = prior
    .map(t => Date.parse(t))
    .filter(ms => !Number.isNaN(ms) && ms <= now && now - ms < CRASH_DAY_WINDOW_MS)
    .sort((a, b) => a - b)
  const times = [...kept, now]
  const inHour = times.filter(ms => now - ms < CRASH_WINDOW_MS).length
  return { stops: times.slice(-CRASH_KEEP).map(ms => new Date(ms).toISOString()), off: inHour >= CRASH_LIMIT || times.length >= CRASH_DAY_LIMIT }
}

export interface WinMountOptions {
  /** crm-fs.exe (the built host). Missing: "not part of this build". */
  exe: string
  /** Its SHA-256 as the build recorded it (RELEASE.json); when set, a different file is not started. */
  exeSha256?: string
  /** The agent's state folder for this (crm-drive.json). */
  dir: string
  letter?: string
  /** Where WinFsp's driver is. Tests point it at a made-up folder. */
  winfspDll?: string
  signedIn: () => boolean
  bridge: Pick<BridgeOptions, 'forward' | 'client'>
  log?: { info(m: string): void; warn(m: string): void }
  /** Tests. */
  platform?: NodeJS.Platform
  spawn?: typeof nodeSpawn
  driveExists?: (letter: string) => boolean
  waitMs?: number
  /** o6e65: the drive host's own state folder (%LOCALAPPDATA%\ChristopherOS\crm-fs), where it keeps the waiting and recovered saves. Tests point it at a made-up folder. */
  hostState?: string
  /** o6e65: opens File Explorer on a folder. Tests pass a fake: nothing real is opened. */
  openFolder?: (folder: string) => void
  /** o6e65: how often the agent checks whether the drive should be up or down (default 15 s). */
  watchMs?: number
  /** S9a3: when this PC started (ms since 1970); default: now minus the uptime. Tests give a fixed one. */
  bootTimeMs?: () => number
  /**
   * o6e65 (S4): the CRM files service: the in-app drive and Windows' own WebDAV mapping are made from it. Left out: only the Program exists (a test stand-in). F-418: the way is picked by the OS (the in-app drive)
   * and never changes by itself; the Program and the WebDAV mapping are used only when config.json says so (`method`).
   */
  service?: () => CrmFilesService | null
  /**
   * F-418: the explicit, config.json-only way to ask for another method than the in-app drive (shared/crm-files.ts CRM_DRIVE_METHOD_SETTINGS). Left out or 'in-app': the in-app drive, and nothing else is ever
   * tried by itself. 'program' / 'windows-webdav': that way only (also never with a fallback to another). No page, route or fallback sets it.
   */
  method?: CrmDriveMethodSetting
  /**
   * F-421: the name the in-app drive carries in the file manager (its volume label): "Shubham Agentic Build" / "Shubham Agentic Dev" (agent/crm-files/drive-label.ts), given by crm-files/index.ts. Left out:
   * "agent drive": a mount nobody named is a test, rig or scratch mount and never takes the real name. Only the in-app way carries it (the program has its own label; Windows names a WebDAV mapping by its address).
   */
  driveName?: string
  /** F-418 (D3): a plain line about config.json (a "crmDriveMethod" that was not understood and is ignored); shown on the in-app drive's status as a notice, beside the breaker's. */
  configNote?: string
  /** Tests: makes the in-app drive for a letter and a name (setLetter makes it again), the way createWinNative would. */
  nativeFor?: (o: { letter: string; label: string; writable: () => boolean }) => ReturnType<typeof createWinNative>
  /** Tests: the built-in WebDAV side, or its commands (net, sc). */
  dav?: ReturnType<typeof createWinDav>
  /** S9a: the in-process WinFsp drive (the default way): a fake in tests. Made from `service` when left out. */
  native?: ReturnType<typeof createWinNative> | null
  davRun?: Parameters<typeof createWinDav>[0]['run']
  /** A line per request the built-in WebDAV answers (the secret address is left out): to find out why a Windows client refuses something. */
  davTrace?: (line: string) => void
}

const defaultOpen = (folder: string) => {
  const c = nodeSpawn('explorer.exe', [folder], { detached: true, stdio: 'ignore' })
  c.on('error', () => undefined)
  c.unref()
}

/** A drive letter the person may choose: D: to Z: (A:, B: and C: are the system's). */
const LETTER = /^[D-Z]:$/i

const WINFSP_DLL = 'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll'

export function createWinMount(o: WinMountOptions): MountDriver & { resume(): Promise<void>; close(): Promise<void>; setAuto(on: boolean): Promise<CrmMountStatus>; setDriver(via: CrmDriverChoice): Promise<CrmMountStatus>; setSaves(on: boolean): Promise<CrmMountStatus>; setLetter(letter: string): Promise<CrmMountStatus>; letters(): Promise<{ current: string; free: string[] }>; reveal(what: CrmReveal): Promise<void> } {
  // S2: the drive letter: Y: unless the person chose another (remembered in crm-drive.json, applied when the drive starts); a letter given to this function (tests) wins.
  let letter = (o.letter ?? DEFAULT_LETTER).toUpperCase()
  const platform = o.platform ?? process.platform
  const spawn = o.spawn ?? nodeSpawn
  const driveExists = o.driveExists ?? ((l: string) => existsSync(`${l}\\`))
  const dll = o.winfspDll ?? WINFSP_DLL
  const stateFile = path.join(o.dir, 'crm-drive.json')
  if (!o.letter) {
    try {
      const j = JSON.parse(readFileSync(stateFile, 'utf8')) as { letter?: unknown }
      if (typeof j.letter === 'string' && LETTER.test(j.letter)) letter = j.letter.toUpperCase()
    } catch {
      // none remembered: Y:
    }
  }
  const driveName = o.driveName ?? CRM_AGENT_DRIVE_LABEL
  const waitMs = o.waitMs ?? 15_000
  const watchMs = o.watchMs ?? 15_000
  let tag = letter.replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'Y'
  const hostState = o.hostState ?? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'ChristopherOS', 'crm-fs')
  let pendingDir = path.join(hostState, `pending-${tag}`)
  let recoveredDir = path.join(hostState, `recovered-${tag}`)
  const openFolder = o.openFolder ?? defaultOpen
  /** Does anything hold this letter? Asked the way that cannot hang (async, 800 ms: no answer counts as held). */
  const letterTaken = async (l: string): Promise<boolean> => {
    if (o.driveExists) return o.driveExists(l)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        access(`${l}\\`).then(() => true, () => false),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(true), 800)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  let timer: ReturnType<typeof setInterval> | null = null
  let autoTries = 0
  let child: ChildProcess | null = null
  let bridge: Bridge | null = null
  let starting: Promise<CrmMountStatus> | null = null
  // F-421: ONE drive per instance, whichever way. start() is already one at a time (`starting`). The settings that take the drive down and bring it up again (the letter, "Save into the drive", the way) are
  // serialized with each other and first wait for a start that is still going, so a drive that is still starting can never be left behind on the old letter while a new one is made for the new letter.
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const r = chain.then(fn, fn)
    chain = r.catch(() => undefined)
    return r
  }
  const settled = async () => {
    await starting?.catch(() => undefined)
  }
  let lastFailure: { reason: string; code: CrmMountStatus['reasonCode'] } | null = null
  // F-418: no flag here switches the way by itself any more (there used to be one for "the host program is blocked" and one for "the in-app drive is broken", each sending the next start to another way).
  let davFailure: { reason: string; code: CrmMountStatus['reasonCode'] } | null = null
  let nativeFailure: { reason: string; code: CrmMountStatus['reasonCode'] } | null = null
  // The two ways that live in this process are made for the current letter; choosing another letter makes them again (only the ones made here, not a stand-in given by a test).
  const makeNative = () => (o.nativeFor && platform === 'win32' ? o.nativeFor({ letter, label: driveName, writable: () => readState().saves === true }) : o.service && platform === 'win32' ? createWinNative({ letter, label: driveName, service: o.service, log: o.log, writable: () => readState().saves === true, trace: () => readState().trace === true, markerFile: path.join(o.dir, INAPP_MARKER), exists: o.driveExists ? async l => o.driveExists!(l) : undefined }) : null)
  const makeDav = () => (o.service && platform === 'win32' ? createWinDav({ letter, service: o.service, log: o.log, run: o.davRun, driveExists: o.driveExists, exists: o.driveExists ? async l => o.driveExists!(l) : undefined, trace: o.davTrace }) : null)
  const madeNative = o.native === undefined
  const madeDav = o.dav === undefined
  let native = (o.native !== undefined ? o.native : null) ?? (madeNative ? makeNative() : null)
  let dav = o.dav ?? (madeDav ? makeDav() : null)

  // What the person chose, kept across restarts: on (true: started by hand and left on; false: stopped on purpose; nothing: never touched) and auto (mount by itself; ON unless false).
  const readState = (): { on?: boolean; auto?: boolean; crashed?: string; stops?: string[]; saves?: boolean; letter?: string; trace?: boolean } => {
    try {
      const j = JSON.parse(readFileSync(stateFile, 'utf8')) as { on?: unknown; auto?: unknown; crashed?: unknown; stops?: unknown; saves?: unknown; letter?: unknown; trace?: unknown }
      return { stops: Array.isArray(j.stops) ? j.stops.filter((t): t is string => typeof t === 'string') : undefined, letter: typeof j.letter === 'string' ? j.letter : undefined, saves: typeof j.saves === 'boolean' ? j.saves : undefined, trace: j.trace === true ? true : undefined, crashed: typeof j.crashed === 'string' ? j.crashed : undefined, on: typeof j.on === 'boolean' ? j.on : undefined, auto: typeof j.auto === 'boolean' ? j.auto : undefined }
    } catch {
      return {}
    }
  }
  const remember = (patch: { on?: boolean; auto?: boolean; crashed?: string | undefined; stops?: string[] | undefined; saves?: boolean; letter?: string }) => {
    try {
      mkdirSync(o.dir, { recursive: true })
      const tmp = `${stateFile}.tmp`
      writeFileSync(tmp, JSON.stringify({ ...readState(), ...patch }))
      renameSync(tmp, stateFile)
    } catch (e) {
      o.log?.warn(`crm drive: could not save its choices (${(e as Error).message})`)
    }
  }
  // S9a2, the crash breaker: the in-app drive runs inside this process, so a native fault would end the agent. Its marker file (written when it starts, removed when it ends cleanly) still being
  // here at the agent's start means the agent was stopped while the drive was up.
  // F-418 (B2): that alone cannot tell a hard stop (the agent killed by hand, a task ended, a crash of something else) from a fault of the drive, so the first one is only COUNTED: a plain notice, and
  // the drive is started again by itself (the same way: nothing else is ever tried). The second one within an hour (CRASH_LIMIT, CRASH_WINDOW_MS) is a pattern: the in-app drive is then OFF
  // (`crashed`, remembered) and stays off until the person presses "use the in-app drive again" (setDriver 'native' or 'auto', which also forgets the count). The count is the list `stops` in crm-drive.json.
  // S9a3: a marker OLDER THAN THIS PC'S LAST START (an OS shutdown, a power cut, a hard kill of the whole PC) is not a fault of the drive: it is removed silently and changes nothing, counts nothing. A real native
  // fault ends the agent without a reboot, so its marker is newer than the boot and is still caught (and if the drive faults again, the new marker catches that). A marker with no readable time
  // is dated by the file's own time.
  const markerPath = path.join(o.dir, INAPP_MARKER)
  /** A calm line for the page when the last stop was not clean but the drive is being started again (null otherwise). */
  let notice: string | null = null
  const stoppedNotice = (when: string | null) =>
    `The app was stopped while the in-app drive was up${when ? ` (${when})` : ''}, so the drive is being started again. If that happens again soon (twice within an hour, or three times within a day), the drive stays off until you turn it on again.`
  // F-418 (D1): the OLD breaker (before this one) kept ONE timestamp, `crashed`, and switched the in-app way off at the first find. A file that still has it and no list of counted stops is that: it was ONE stop,
  // not a pattern. Once, here: the flag is cleared, the stop is counted (dated at the flag's own time when that is within the hour, else not counted: it is old, or from a clock that was wrong), the plain notice is
  // shown and the drive is started again by the normal start (where WinFsp is missing the status then says so with its one fix; nothing else is tried). A file this breaker wrote itself always has its list.
  if (native) {
    const legacy = readState()
    if (legacy.crashed !== undefined && (legacy.stops?.length ?? 0) === 0) {
      const at = Date.parse(legacy.crashed)
      const now = Date.now()
      const counts = !Number.isNaN(at) && at <= now && now - at < CRASH_WINDOW_MS
      remember({ crashed: undefined, stops: counts ? [new Date(at).toISOString()] : undefined })
      notice = stoppedNotice(Number.isNaN(at) ? null : legacy.crashed)
      o.log?.warn(`crm drive: an old "the in-app drive is off" flag (${legacy.crashed}) was found without a count: it counts as one stop; the drive is started again`)
    }
  }
  if (native && existsSync(markerPath)) {
    let when: string | null = null
    try {
      const j = JSON.parse(readFileSync(markerPath, 'utf8')) as { startedAt?: unknown }
      if (typeof j.startedAt === 'string' && !Number.isNaN(Date.parse(j.startedAt))) when = j.startedAt
    } catch {
      // an unreadable marker is still a marker
    }
    let at = when ? Date.parse(when) : Number.NaN
    if (Number.isNaN(at)) {
      try {
        at = statSync(markerPath).mtimeMs
      } catch {
        at = Date.now()
      }
      when = new Date(at).toISOString()
    }
    const boot = (o.bootTimeMs ?? (() => Date.now() - uptime() * 1000))()
    const beforeBoot = at < boot - BOOT_SLACK_MS
    let off = false
    if (!beforeBoot) {
      const counted = countStop(readState().stops ?? [], Date.now())
      off = counted.off
      remember({ stops: counted.stops, ...(off ? { crashed: when ?? new Date(at).toISOString() } : {}) })
      if (!off) notice = stoppedNotice(when)
    }
    try {
      rmSync(markerPath, { force: true })
    } catch {
      // the count is remembered (or not needed); the marker would only be counted again
    }
    if (beforeBoot) o.log?.info(`crm drive: an old in-app drive marker from before this PC started (${when}) was removed; nothing is off`)
    else if (off) o.log?.warn(`crm drive: the in-app drive was up when the agent stopped too often (last: ${when}); it is off until it is chosen again`)
    else o.log?.warn(`crm drive: the in-app drive was up when the agent stopped last time (${when}); counted once, starting it again`)
  }
  const autoOn = () => readState().auto !== false
  /** Should the drive be up now, by what the person chose? Started by hand and left on: yes. Stopped on purpose: no. Nothing chosen: yes while "mount by itself" is on. */
  const shouldRun = () => {
    const s = readState()
    return s.on === true || (s.on === undefined && s.auto !== false)
  }
  /** How many saves wait in the host's pending folder (each is a file with a .json note beside it: the notes are counted, as the old app did). */
  const waiting = (): number => {
    try {
      return readdirSync(pendingDir).filter(f => f.endsWith('.json')).length
    } catch {
      return 0
    }
  }

  const alive = () => child !== null && child.exitCode === null && !child.killed
  const davAlive = () => dav !== null && dav.alive()
  /** The drive is up by either way, and ours. */
  const nativeAlive = () => native !== null && native.alive()
  /** The way that lives inside this process (its letter must never be asked with a synchronous call). */
  const anyAlive = () => alive() || davAlive() || nativeAlive()
  /**
   * F-418: which way is (or would be) used now. THE OS PICKS: on Windows it is the in-app drive, always; the only other way is the one the owner wrote in config.json ("crmDriveMethod": 'program' or
   * 'windows-webdav', passed here as `method`). It never depends on what failed, what the person chose on a page (the old `via` in crm-drive.json is ignored) or whether a host program can run:
   * the in-app drive that cannot start says why and what fixes it (status().problem), and nothing else is tried until the person presses that fix.
   * Where there is no in-app drive made at all (only a test stand-in, or a build without a service) the Program is the only way left, as before.
   */
  const via = (): CrmVia => {
    if (nativeAlive()) return 'native'
    if (davAlive()) return 'webdav'
    if (alive()) return 'winfsp'
    if (o.method === 'program') return 'winfsp'
    if (o.method === 'windows-webdav' && dav) return 'webdav'
    return native ? 'native' : 'winfsp'
  }
  /** B2: the in-app drive was stopped without a clean end twice within an hour: it is off until the person turns it on again (setDriver 'native' / 'auto'). */
  const inAppOff = () => readState().crashed !== undefined

  /** F-418: the method fields of the status: the way in use, in the page's words (the OS picked it; the two others only by the owner's hand-edited config.json). */
  const describe = (m: 'in-app' | 'webdav' | 'program') => ({ method: m, methodName: CRM_METHOD_NAMES[m] })

  async function status(): Promise<CrmMountStatus> {
    const way = via()
    const base = {
      driverName: way === 'native' ? 'WinFsp (inside the app)' : way === 'webdav' ? 'Windows WebDAV (built in)' : 'WinFsp',
      where: letter,
      installable: way === 'winfsp' || way === 'native',
      // the in-app drive takes saves only when the person turned "Save into the drive" on (OFF by default) and the agent keeps a spool (S9b: a save is kept on this PC and goes up by itself); otherwise it is read-only, and the page says so
      writable: way !== 'native' || (readState().saves === true && !!o.service?.()?.save),
      saveInto: native ? readState().saves === true : undefined,
      driveLetter: platform === 'win32' && (native || dav) ? letter : undefined,
      waiting: platform === 'win32' && way === 'winfsp' ? waiting() : 0,
      autoMount: autoOn(),
      pendingDir: way === 'winfsp' ? pendingDir : undefined,
      recoveredDir: way === 'winfsp' ? recoveredDir : undefined,
      mountVia: dav || native ? way : undefined,
      inAppCrash: native ? readState().crashed : undefined,
      // F-418: the old page's picker: nobody chooses any more, the OS picked; it says so (the old values are kept only so an older page keeps drawing)
      driverChoice: dav || native ? way : undefined,
    }
    if (platform !== 'win32') return { ...base, waiting: 0, autoMount: undefined, pendingDir: undefined, recoveredDir: undefined, mountVia: undefined, driverChoice: undefined, supported: false, driver: 'unsupported', running: false, mounted: false, reason: CRM_FILES_REASONS.unsupported, reasonCode: 'unsupported', installable: false }
    if (way === 'native') {
      // The in-app WinFsp way: what can stop it is WinFsp missing, the CRM sign-in, a letter held by something else, the breaker (B2); never a synchronous file call on the letter.
      // F-418: whatever stops it comes with its ONE fix (problem), and nothing else is tried: the drive stays off until the person presses it.
      const mountedNative = nativeAlive()
      let reasonN: string | null = null
      let codeN: CrmMountStatus['reasonCode'] = null
      let fixN: CrmDriveProblem['fix'] = null
      if (!native!.available()) [reasonN, codeN, fixN] = [CRM_FILES_REASONS.winfspMissing, 'driver-missing', 'install-winfsp']
      else if (inAppOff() && !mountedNative) [reasonN, codeN, fixN] = [CRM_FILES_REASONS.inAppOff, 'failed', 'use-in-app-again']
      else if (!o.signedIn()) [reasonN, codeN] = [CRM_FILES_REASONS.signedOut, 'crm-signin']
      else if (!mountedNative && !nativeFailure && (await native!.answers())) [reasonN, codeN, fixN] = [CRM_FILES_REASONS.letterTaken.replace('Y:', letter), 'letter-taken', 'other-letter']
      else if (nativeFailure && !mountedNative) [reasonN, codeN, fixN] = [nativeFailure.reason, nativeFailure.code, nativeFailure.code === 'letter-taken' ? 'other-letter' : nativeFailure.code === 'driver-missing' ? 'install-winfsp' : 'use-in-app-again']
      const problemN: CrmDriveProblem | null = mountedNative || !reasonN || codeN === 'crm-signin' ? null : { reason: reasonN, fix: fixN }
      return { ...base, ...describe('in-app'), driveName, supported: true, driver: native!.available() ? 'installed' : 'missing', running: mountedNative, mounted: mountedNative, reason: mountedNative ? null : reasonN, reasonCode: mountedNative ? null : codeN, problem: problemN, notice: [o.configNote, problemN ? null : notice].filter(Boolean).join(' ') || null }
    }
    if (way === 'webdav') {
      // The built-in WebDAV way: nothing to install; what can stop it is the CRM sign-in, a letter held by something else, or Windows' WebClient service being stopped.
      // The mapped letter is never asked synchronously (see mount-win-dav.ts `exists`): it is ours and mapped, and that is what davAlive says.
      const mountedDav = davAlive()
      let reasonDav: string | null = null
      let codeDav: CrmMountStatus['reasonCode'] = null
      if (!o.signedIn()) [reasonDav, codeDav] = [CRM_FILES_REASONS.signedOut, 'crm-signin']
      else if (!davAlive() && !davFailure && (await dav!.answers())) [reasonDav, codeDav] = [CRM_FILES_REASONS.letterTaken.replace('Y:', letter), 'letter-taken']
      else if (davFailure && !davAlive()) [reasonDav, codeDav] = [davFailure.reason, davFailure.code]
      return { ...base, ...describe('webdav'), supported: true, driver: 'installed', running: davAlive(), mounted: mountedDav, reason: mountedDav ? null : reasonDav, reasonCode: mountedDav ? null : codeDav, problem: mountedDav || !reasonDav || codeDav === 'crm-signin' ? null : { reason: reasonDav, fix: null }, notice: null }
    }
    const hostThere = existsSync(o.exe)
    const driverThere = existsSync(dll)
    const mounted = alive() && driveExists(letter)
    let reason: string | null = null
    let code: CrmMountStatus['reasonCode'] = null
    if (!hostThere) [reason, code] = [CRM_FILES_REASONS.hostMissing, 'host-missing']
    else if (!driverThere) [reason, code] = [CRM_FILES_REASONS.winfspMissing, 'driver-missing']
    else if (!o.signedIn()) [reason, code] = [CRM_FILES_REASONS.signedOut, 'crm-signin']
    else if (!alive() && driveExists(letter)) [reason, code] = [CRM_FILES_REASONS.letterTaken.replace('Y:', letter), 'letter-taken']
    else if (lastFailure && !alive()) [reason, code] = [lastFailure.reason, lastFailure.code]
    return { ...base, ...describe('program'), supported: hostThere, driver: driverThere ? 'installed' : 'missing', running: alive(), mounted, reason: mounted ? null : reason, reasonCode: mounted ? null : code, problem: mounted || !reason || code === 'crm-signin' ? null : { reason, fix: null }, notice: null }
  }

  /** The built-in WebDAV way: serve and map. Remembered as on only when started by hand. */
  async function startDav(how: { auto?: boolean }): Promise<CrmMountStatus> {
    davFailure = null
    if (!o.signedIn()) return status()
    const r = await dav!.start()
    if (!r.ok) davFailure = { reason: r.reason, code: r.code }
    else if (!how.auto) remember({ on: true })
    return status()
  }

  /** The in-app WinFsp way. F-418: when it cannot start the status says why with its ONE fix (status().problem) and NOTHING ELSE is tried; while the breaker (B2) has it off it is not even attempted. */
  async function startNative(how: { auto?: boolean }): Promise<CrmMountStatus> {
    nativeFailure = null
    if (inAppOff() || !o.signedIn()) return status()
    const r = await native!.start()
    if (!r.ok) {
      o.log?.warn(`crm drive: the in-app drive could not start (${r.code}); nothing else is tried, the page shows the fix`)
      nativeFailure = { reason: r.reason, code: r.code }
    } else if (!how.auto) remember({ on: true })
    return status()
  }

  async function start(how: { auto?: boolean } = {}): Promise<CrmMountStatus> {
    if (anyAlive()) return status()
    starting ??= (async () => {
      lastFailure = null
      if (via() === 'native') return startNative(how)
      if (via() === 'webdav') return startDav(how)
      const st = await status()
      if (st.reasonCode && st.reasonCode !== 'failed') return st
      if (o.exeSha256) {
        const have = createHash('sha256').update(await readFile(o.exe)).digest('hex')
        if (have !== o.exeSha256.toLowerCase()) {
          lastFailure = { reason: 'The CRM drive program does not match this build, so it was not started.', code: 'failed' }
          o.log?.warn('crm drive: crm-fs.exe does not match the checksum of the build; not started')
          return status()
        }
      }
      try {
        bridge = await startBridge(o.bridge)
        const c = spawn(o.exe, ['-m', letter], {
          // o9d2a: the host makes the "Marketing Projects" folder as the app's own drive does, unless this setting file (the same one) is there.
          env: { ...process.env, CRM_MGR_BASE: bridge.base, CRM_MGR_TOKEN: bridge.token, CRM_FS_MARKETING_OFF_FILE: path.join(o.dir, MARKETING_FOLDER_OFF_FILE) },
          stdio: 'ignore',
          windowsHide: true,
        })
        child = c
        c.once('exit', code => {
          o.log?.info(`crm drive: the host stopped (${code ?? 'signal'})`)
          if (child === c) child = null
          void bridge?.close()
          bridge = null
        })
        c.once('error', e => {
          lastFailure = { reason: `The CRM drive program could not start (${(e as NodeJS.ErrnoException).code ?? 'error'}).`, code: 'failed' }
          // Windows may refuse to run it (code integrity / Smart App Control: UNKNOWN, or access denied): that is said as it is; F-418: no other way takes over.
          if (child === c) child = null
        })
        // Started by hand it is remembered as on; started by itself it is not (the person never asked).
        if (!how.auto) remember({ on: true })
        // The host loads the CRM before it mounts: wait for the letter, stop early if it died.
        const until = Date.now() + waitMs
        while (alive() && !driveExists(letter) && Date.now() < until) await new Promise(r => setTimeout(r, 100))
        if (!alive()) lastFailure ??= { reason: 'The CRM drive program stopped right after it started. Is WinFsp installed properly?', code: 'failed' }
      } catch (e) {
        lastFailure = { reason: `The CRM drive could not start (${(e as Error).message.slice(0, 80)}).`, code: 'failed' }
        // spawn itself refused (what Windows' code integrity answers for an unsigned program: "spawn UNKNOWN"): the host cannot run here, and that is what the status says.
        await bridge?.close().catch(() => undefined)
        bridge = null
      }
      return status()
    })().finally(() => (starting = null))
    return starting
  }

  /** Ends the host this agent started (by its own process id) and closes its bridge. Nothing is remembered. */
  async function end(): Promise<void> {
    await native?.end().catch(() => undefined)
    await dav?.end().catch(() => undefined)
    davFailure = null
    nativeFailure = null
    const c = child
    if (c && c.exitCode === null) {
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, waitMs)
        t.unref?.()
        c.once('exit', () => (clearTimeout(t), resolve()))
        // This process only, by its own id: WinFsp unmounts when its host exits.
        c.kill()
      })
    }
    child = null
    await bridge?.close().catch(() => undefined)
    bridge = null
    lastFailure = null
  }

  async function stop(): Promise<CrmMountStatus> {
    // Stopped on purpose: it stays stopped (also after a restart) until it is started by hand.
    remember({ on: false })
    await end()
    return status()
  }

  /**
   * The check that keeps the drive as the person's choices say: up while the CRM is signed in, down when it signs out. Never touches a letter it did not start (a drive that is there
   * and not ours is left alone), and gives up after three failed tries until the agent restarts or the person starts it.
   */
  async function tick(): Promise<void> {
    if (platform !== 'win32' || !shouldRun()) return
    const signed = o.signedIn()
    if (signed && !anyAlive() && !starting) {
      // The built-in way asks async and time-boxed (never a synchronous call on a letter that may be a dead mapping of ours); start() sorts out whose it is.
      if (autoTries >= 3 || (via() === 'winfsp' && driveExists(letter))) return
      autoTries++
      await start({ auto: true }).catch(() => undefined)
    } else if (!signed && anyAlive() && autoOn()) {
      await end()
      autoTries = 0
    }
    // Counted as a success only when the drive is really there (a host that is starting but has no letter yet is not).
    if (davAlive() || nativeAlive() || (alive() && driveExists(letter))) autoTries = 0
  }

  return {
    status,
    start,
    stop,
    /** o6e65: mount by itself, or not (the setting). Turning it on brings the drive up now if the CRM is signed in. */
    async setAuto(on: boolean) {
      remember({ auto: on })
      autoTries = 0
      if (on) await tick()
      return status()
    },
    /**
     * S9b: "Save into the drive": whether the in-app drive takes saves (a save goes into the CRM). OFF unless the person turns it on. It is applied when the drive starts, so changing it takes the
     * in-app drive down and, if it was up, brings it up again.
     */
    setSaves(on: boolean) {
      return serial(async () => {
        if (!native) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
        await settled()
        const was = nativeAlive()
        remember({ saves: on })
        if (was) {
          await end()
          await start({ auto: readState().on !== true }).catch(() => undefined)
        }
        return status()
      })
    },
    /**
     * S2: the drive letter. Y: unless the person chose another one that is FREE: a letter something else holds (a disk, a network drive, another mapping) is never used. Applied now: a drive that is up is
     * taken down and brought up on the new letter.
     */
    setLetter(next: string) {
      return serial(async () => {
        const l = next.trim().toUpperCase()
        if (!LETTER.test(l)) throw new CrmFilesError(400, 'failed', 'A drive letter is D: to Z:.')
        if (!(native || dav)) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
        await settled()
        if (l === letter) return status()
        if (await letterTaken(l)) throw new CrmFilesError(409, 'failed', CRM_FILES_REASONS.letterTaken.replace('Y:', l))
        const was = anyAlive()
        if (was) await end()
        remember({ letter: l })
        letter = l
        tag = letter.replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'Y'
        pendingDir = path.join(hostState, `pending-${tag}`)
        recoveredDir = path.join(hostState, `recovered-${tag}`)
        if (madeNative) native = makeNative()
        if (madeDav) dav = makeDav()
        autoTries = 0
        if (was || (shouldRun() && o.signedIn())) await start({ auto: readState().on !== true }).catch(() => undefined)
        return status()
      })
    },
    /** S2: the letter in use and the ones that are free right now (D: to Z:, none of them held by anything). */
    async letters() {
      const free: string[] = []
      await Promise.all(
        'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async c => {
          const l = `${c}:`
          if (l !== letter && !(await letterTaken(l))) free.push(l)
        }),
      )
      return { current: letter, free: free.sort() }
    },
    /**
     * F-418: "use the in-app drive again" (the fix of a stopped in-app drive). The OS picks the way, so there is nothing to choose: 'native' and 'auto' (kept for old callers) both mean the in-app drive:
     * the breaker's count and its OFF are forgotten, whatever was held in the way is taken down, and the drive is started (if it should be up). 'winfsp' and 'webdav' (the old picker's other ways) are
     * refused plainly (409, CRM_FILES_REASONS.methodByOs): nothing is changed. Without an in-app drive made here (no service) 'native' is unsupported, as before.
     */
    setDriver(next: CrmDriverChoice) {
      if (next === 'winfsp' || next === 'webdav') return Promise.reject(new CrmFilesError(409, 'failed', CRM_FILES_REASONS.methodByOs))
      return serial(async () => {
        if (!native) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
        const was = anyAlive() // a start still going is the one drive: start() below returns it, it is not made twice
        remember({ crashed: undefined, stops: undefined })
        notice = null
        autoTries = 0
        if (was) await end()
        if (was || (shouldRun() && o.signedIn())) await start({ auto: readState().on !== true }).catch(() => undefined)
        return status()
      })
    },
    /** o6e65: File Explorer on the drive, or on the waiting or recovered saves. Three fixed places; nothing from outside decides the path. */
    async reveal(what: CrmReveal) {
      if (platform !== 'win32') throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
      if (what === 'drive') {
        if (!(davAlive() || nativeAlive() || (alive() && driveExists(letter)))) throw new CrmFilesError(409, 'failed', CRM_FILES_REASONS.notMounted)
        return openFolder(`${letter}\\`)
      }
      const dir = what === 'pending' ? pendingDir : recoveredDir
      if (!existsSync(dir)) throw new CrmFilesError(404, 'notfound', CRM_FILES_REASONS.noFolder)
      openFolder(dir)
    },
    /** At the agent's start: bring the drive back (it was on, or it mounts by itself), and keep watching the CRM's sign-in. */
    async resume() {
      if (platform !== 'win32') return
      if (shouldRun() && o.signedIn() && (via() !== 'winfsp' || !driveExists(letter))) await start({ auto: readState().on !== true }).catch(() => undefined)
      if (!timer) {
        timer = setInterval(() => void tick(), watchMs)
        timer.unref?.()
      }
    },
    /** At the agent's end: the host goes with it; the choices are kept for the next start. */
    async close() {
      // S9a4: the agent is shutting down cleanly (an Update, a restart): the in-app drive's marker is removed FIRST and synchronously. The rest of this waits (the bridge, the drive's thread, up to
      // seconds) and the process may exit before it is done; the marker must not outlive a clean shutdown, or the next start takes it for a crash and switches the drive off.
      if (native) {
        try {
          rmSync(path.join(o.dir, INAPP_MARKER), { force: true })
        } catch {
          // a marker that cannot be removed is only counted as one more stop at the next start (never an OFF by itself): the safe side
        }
      }
      if (timer) clearInterval(timer)
      timer = null
      const c = child
      child = null
      if (c && c.exitCode === null) c.kill()
      await bridge?.close().catch(() => undefined)
      bridge = null
      // The built-in WebDAV way: the letter this agent mapped is unmapped with it (nothing else is touched).
      await native?.end().catch(() => undefined)
      await dav?.end().catch(() => undefined)
    },
  }
}
