import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CRM_CLOUD_OFF_MODE_DEFAULT, CRM_CLOUD_REASONS, CRM_CLOUD_SCRATCH_NAME, type CrmCloudOffMode, type CrmCloudSettings } from '../../../shared/crm-cloud.ts'
import { writeAtomic } from '../../config.ts'
import { defaultSyncRoot, SYNC_SETTINGS_FILE } from '../local-sync.ts'

// F-420 phase 1: the cloud folder's SETTING and the names it goes by. Plain files and pure functions: nothing here loads a Windows library or reads the registry, so the module costs
// nothing while the setting is off (control.ts reads only this until the person turns it on).
//
// The setting is the file crm-cloud-folder.json in the agent's state folder: {"on": true, "folder": "C:\\..."}; no file (the default) = OFF. Turning it on or off is the owner's alone
// (routes.ts: POST cloud/settings, the users/settings guard). The same file remembers the app's hard stops while the folder was served (`crashes`, see control.ts).

export const CLOUD_SETTINGS_FILE = 'crm-cloud-folder.json'
/** The module's own folder in the agent's state folder: the registration record, the placed record, the running marker. */
export const CLOUD_STATE_DIR = 'crm-cloud'
/** Written while the folder is served, removed FIRST on a clean stop: found at the next start = the app ended hard while it was served (control.ts). */
export const CLOUD_MARKER_FILE = 'running.json'
/** What this agent registered with Windows (so a registration left behind can always be found and removed). */
export const CLOUD_RECORD_FILE = 'registered.json'
/** The folder's place on disk unless the person chose another (the Lead's choice, 5 Dec 2026). Never the synced folder's (%USERPROFILE%\CRM Files). */
export const CLOUD_DEFAULT_FOLDER_NAME = 'CRM Cloud Files'
/** The provider name of the real app in Windows' registry key (it stays when the left pane's name changes, so the key is always found again). */
export const CLOUD_PROVIDER = 'CRM Files'

/**
 * The folder's name in File Explorer's left pane. "CRM Files" for the real app for now (F-421's label function will be wired here later); ALWAYS "agent drive" inside a test run
 * (node's test runner sets NODE_TEST_CONTEXT), Shubham's rule for every scratch drive or folder.
 */
export function cloudFolderDisplayName(env: NodeJS.ProcessEnv = process.env): string {
  return env.NODE_TEST_CONTEXT ? CRM_CLOUD_SCRATCH_NAME : 'CRM Files'
}

export function defaultCloudFolder(home = os.homedir()): string {
  return path.win32.join(home, CLOUD_DEFAULT_FOLDER_NAME)
}

export interface StoredCloudSettings extends CrmCloudSettings {
  /** When the app was found stopped hard while the folder was served (ISO times; phase 2: the last day's matter, the newest CRASH_KEEP kept, as the In-app drive's B2 rule). */
  crashes: string[]
  /** The person must press the button again (twice within an hour, or three times within a day). */
  held: boolean
  /** F-420 phase 2: what turning it off does (F-420 fixes: 'keep-files' unless the person chose 'remove-copies'). */
  offMode: CrmCloudOffMode
  /** F-420 fixes (G9): the folder this app used before it was turned off (or moved): what was left in it never stops it being used again. Only in this file, not in the status. */
  lastFolder: string | null
}

export function readCloudSettings(dir: string): StoredCloudSettings {
  try {
    const j = JSON.parse(readFileSync(path.join(dir, CLOUD_SETTINGS_FILE), 'utf8')) as Record<string, unknown>
    const crashes = Array.isArray(j.crashes) ? j.crashes.filter((x): x is string => typeof x === 'string' && !Number.isNaN(Date.parse(x))).slice(-10) : []
    return { on: j.on === true, folder: typeof j.folder === 'string' && j.folder.trim() ? j.folder.trim() : null, crashes, held: j.held === true, offMode: j.offMode === 'remove-copies' ? 'remove-copies' : CRM_CLOUD_OFF_MODE_DEFAULT, lastFolder: typeof j.lastFolder === 'string' && j.lastFolder ? j.lastFolder : null }
  } catch {
    return { on: false, folder: null, crashes: [], held: false, offMode: CRM_CLOUD_OFF_MODE_DEFAULT, lastFolder: null }
  }
}

export function writeCloudSettings(dir: string, s: StoredCloudSettings): void {
  writeAtomic(path.join(dir, CLOUD_SETTINGS_FILE), JSON.stringify({ on: s.on, folder: s.folder, crashes: s.crashes, held: s.held, offMode: s.offMode, ...(s.lastFolder ? { lastFolder: s.lastFolder } : {}) }))
}

// ---- F-420 phase 2: the hard-stop rule, ALIGNED with the In-app drive's (Agent 10's F-418 B2 + D2 in mount-win.ts on wt/drive-os, countStop): the same numbers and the same pure rule, written
// here as the cloud folder's own copy (a shared helper is Agent 10's to make later; his files are not touched from here).
/** A hard stop found at the start is ONE stop: started again by itself. This many within CRASH_WINDOW_MS, or CRASH_DAY_LIMIT within CRASH_DAY_WINDOW_MS, and it waits for the person's button. */
export const CRASH_LIMIT = 2
export const CRASH_WINDOW_MS = 60 * 60 * 1000
export const CRASH_DAY_LIMIT = 3
export const CRASH_DAY_WINDOW_MS = 24 * 60 * 60 * 1000
/** The counted stops kept (the newest). */
export const CRASH_KEEP = 6

/**
 * The rule, pure (as countStop of the In-app drive): `prior` = the counted stops so far (ISO times, any order; anything unreadable, in the future or a day old or older is dropped), `now` = this
 * stop. The new list is the ones that count plus this one (the newest CRASH_KEEP); `off` when this is the CRASH_LIMIT-th within an hour or the CRASH_DAY_LIMIT-th within a day.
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

/** "This PC's folder" (local-sync.ts): its folder as ITS setting says (crm-sync.json "root"), or its default, %USERPROFILE%\CRM Files. Read only; local-sync is never changed from here. */
export function localSyncFolder(dir: string, home = os.homedir()): string {
  try {
    const j = JSON.parse(readFileSync(path.join(dir, SYNC_SETTINGS_FILE), 'utf8')) as { root?: unknown }
    if (typeof j.root === 'string' && j.root.trim()) return j.root.trim()
  } catch {
    // no setting: its default
  }
  return defaultSyncRoot('windows', home)
}

/** A Windows path as compared: full, no trailing backslash, lower case (Windows does not tell A from a). */
export function pathKey(p: string): string {
  return path.win32.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
}

/** One folder is the other, or inside it (either way round). */
export function overlaps(a: string, b: string): boolean {
  const x = pathKey(a)
  const y = pathKey(b)
  return x === y || x.startsWith(`${y}\\`) || y.startsWith(`${x}\\`)
}

export interface FolderCheck {
  /** "This PC's folder" (never shared with it). */
  localSync: string
  /** The user's home folder (never the folder itself). */
  home: string
  /** Folders the cloud folder may never be in or be: the app's own folder (an update replaces it), the agent's state folder, Windows' own. */
  notInside: string[]
  /** The In-app drive's letter (Y: unless chosen): never a place for this folder. */
  driveLetter: string
}

/** Is `folder` a place the cloud folder may be? Null = yes; otherwise the plain reason and its code. The disk is not looked at here (control.ts checks that it is empty or ours). */
export function checkFolder(folder: string, c: FolderCheck): { reason: string; code: 'collides' | 'folder' } | null {
  if (!/^[A-Za-z]:[\\/]/.test(folder) || !path.win32.isAbsolute(folder)) return { reason: CRM_CLOUD_REASONS.notAbsolute, code: 'folder' }
  const key = pathKey(folder)
  if (/^[a-z]:$/.test(key)) return { reason: CRM_CLOUD_REASONS.system, code: 'folder' }
  if (key.slice(0, 2) === c.driveLetter.toLowerCase().slice(0, 2)) return { reason: CRM_CLOUD_REASONS.network, code: 'folder' }
  if (key === pathKey(c.home)) return { reason: CRM_CLOUD_REASONS.system, code: 'folder' }
  if (overlaps(folder, c.localSync)) return { reason: CRM_CLOUD_REASONS.collides, code: 'collides' }
  for (const no of c.notInside) if (no && overlaps(folder, no)) return { reason: CRM_CLOUD_REASONS.system, code: 'folder' }
  return null
}

/** The In-app drive's letter as its own setting says (crm-drive.json "letter"), else Y:. Read only. */
export function inAppDriveLetter(dir: string): string {
  try {
    const j = JSON.parse(readFileSync(path.join(dir, 'crm-drive.json'), 'utf8')) as { letter?: unknown }
    if (typeof j.letter === 'string' && /^[D-Z]:$/i.test(j.letter)) return j.letter.toUpperCase()
  } catch {
    // none chosen
  }
  return 'Y:'
}

/** Windows' own folders, from this process's environment (never asked of Windows). */
export function systemFolders(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.SystemRoot, env.windir, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData].filter((x): x is string => typeof x === 'string' && x.length > 3)
}

/**
 * The names the registration goes by. `id` is the registry key's name under ...\Explorer\SyncRootManager (provider!SID!tag, as OneDrive and Nextcloud name theirs); `clsid` the left-pane
 * entry's class id, MADE FROM the id (the same id gives the same class id, so a left-pane entry is always found again, even with the record file lost).
 */
export interface CloudIdentity {
  provider: string
  name: string
  id: string
  clsid: string
}

/**
 * F-420 fixes (G3): the id of a record written BEFORE the registration is asked of Windows (control.ts): this copy's provider and tag, the SID (known only to the worker) as "*". If the app
 * stops between the registration and its answer, the status still shows a registration left behind and its one button removes whatever was made (the worker builds the real key).
 */
export const pendingRecordId = (provider: string, tag: string): string => `${provider}!*!${tag}`

/** This app copy's tag: two copies of the app on one PC (Build and Dev) have different state folders, so their keys never collide. */
export function instanceTag(stateDir: string): string {
  return `app-${createHash('sha256').update(pathKey(stateDir)).digest('hex').slice(0, 8)}`
}

/** A name-based class id (UUID version 5 layout) from the key's name. */
export function clsidOf(id: string): string {
  const h = createHash('sha1').update(`shubham-agentic cloud folder ${id}`).digest()
  h[6] = (h[6] & 0x0f) | 0x50
  h[8] = (h[8] & 0x3f) | 0x80
  const x = h.subarray(0, 16).toString('hex').toUpperCase()
  return `{${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}}`
}

/** The key's three parts may not hold the separator "!" or a backslash (a registry path), and stay short. */
const PART = /^[^!\\/]{1,64}$/
const plainPart = (v: string) => PART.test(v) && ![...v].some(ch => ch.charCodeAt(0) < 32)

export function cloudIdentity(o: { provider: string; name: string; sid: string; tag: string }): CloudIdentity {
  for (const [what, v] of [['provider', o.provider], ['sid', o.sid], ['tag', o.tag]] as const) if (!plainPart(v)) throw new Error(`the cloud folder's ${what} is not a plain short name`)
  if (!/^S-1-[0-9-]+$/.test(o.sid)) throw new Error('not a Windows account id (SID)')
  const id = `${o.provider}!${o.sid}!${o.tag}`
  return { provider: o.provider, name: o.name, id, clsid: clsidOf(id) }
}
