// F-420 + F-416 phase 1 (Shubham, 4 Dec 2026: "I necessarily need it in the file explorer because in the app you can easily get it but you cannot get it in the file explorer. I want it in the file
// explorer compulsorily."; after the proof: "Yes" to a real CRM Files folder as the main place in Explorer, Y: kept as a setting; "Yes to both" to the one Windows registry entry it needs):
// the CRM's files as a REAL folder on this PC's disk that Windows knows as a cloud folder (a "sync root"), so File Explorer draws its own status icons on every file (a cloud = only in the
// CRM, a tick = on this PC, a solid tick = always kept) and offers its own right-click "Always keep on this device" / "Free up space". The agent serves it (agent/crm-files/cloud-folder/).
// OFF unless the owner turns it on; Windows only. The In-app drive (Y:) and "This PC's folder" (local-sync) are separate and unchanged.
// This file is what the page and the agent share: the status, the setting, the per-file state and the plain words.

/** Where the cloud folder stands now. */
export type CrmCloudState =
  | 'unsupported' // not Windows: there is no such folder here
  | 'off' //         the setting is off (the default): nothing is registered, nothing runs
  | 'held' //        the setting is on, but the app stopped twice within an hour while the folder was served: it waits for the person's one button
  | 'blocked' //     the setting is on but it cannot start (a plain reason says why: the folder is taken, it collides with "This PC's folder", ...)
  | 'starting'
  | 'running'
  | 'error' //       it was running and stopped by itself (the reason says why); the one button starts it again

/**
 * What one file or folder in the cloud folder is, as Windows shows it (one function in the agent decides it: cloud-folder/plan.ts nodeState). Phase 1 has the first three; 'syncing',
 * 'waiting' and 'failed' are the write side's (phase 2: uploads, the F-415 sync log, Windows' custom status icons).
 */
export type CrmCloudNodeState = 'cloud' | 'local' | 'kept' | 'syncing' | 'waiting' | 'failed'

/** F-420 fixes 2: 'turning-off' = a turn-off (or a start) that took longer than it may is still finishing in the background; nothing new starts in the folder until it has (R2). */
export type CrmCloudReasonCode = 'unsupported' | 'off' | 'held' | 'collides' | 'folder' | 'not-empty' | 'signed-out' | 'failed' | 'turning-off'

/**
 * F-420 phase 2: what turning the folder OFF does with the files in it (his open question; both are built):
 *   'keep-files':    THE DEFAULT (F-420 fixes, the Lead's decision after the review): every file whose bytes are on this PC stays, as a normal file, the way OneDrive does; only the files that
 *                    are only in the CRM (no bytes here) go.
 *   'remove-copies': the other choice: also the copies of CRM files that came FROM the CRM, were not changed here since (the agent's record proves it: its size and write time) and the
 *                    CRM still lists go (the CRM has them). Everything else stays: files made here, files changed here (also once they went up to the CRM), files the CRM no longer lists.
 * In both, every file that stays is made a plain file (nothing left behind depends on the folder's registration). A registration left behind (its one button) always keeps every file
 * whose bytes are here (without the CRM's list nothing can be proved).
 */
export type CrmCloudOffMode = 'remove-copies' | 'keep-files'
/** The choices, the default first. */
export const CRM_CLOUD_OFF_MODES: readonly CrmCloudOffMode[] = ['keep-files', 'remove-copies']
/** F-420 fixes: what turning it off does when the person chose nothing. */
export const CRM_CLOUD_OFF_MODE_DEFAULT: CrmCloudOffMode = 'keep-files'

/** The setting (the file crm-cloud-folder.json in the agent's state folder). */
export interface CrmCloudSettings {
  on: boolean
  /** The folder on this PC's disk (absolute). Left out: the default, %USERPROFILE%\CRM Cloud Files. */
  folder: string | null
  /** F-420 phase 2: what turning it off does (left out: 'keep-files', the default since the F-420 fixes). */
  offMode?: CrmCloudOffMode
}

/** What POST cloud/settings takes: any of them. */
export interface CrmCloudSettingsChange {
  on?: boolean
  /** An absolute folder; '' or null = back to the default. */
  folder?: string | null
  /** F-420 phase 2. */
  offMode?: CrmCloudOffMode
}

/** F-420 phase 2: one file of the write side (made or changed here), as the status lists it. */
export interface CrmCloudPending {
  name: string
  /** Its folder inside the cloud folder ('' = the top). */
  folder: string
  /** 'syncing' = it goes up (Windows' sync arrows), 'waiting' = it goes up later by itself (an orange clock), 'failed' = it does not go up by itself (a red x). */
  state: 'syncing' | 'waiting' | 'failed'
  /** Plain words: why it waits or did not go up. */
  reason: string | null
}

/** A registration left behind (a crash, a bad uninstall, a folder changed while the app was off): shown with ONE button that removes it (POST cloud/remove-stale). */
export interface CrmCloudStale {
  folder: string
  /** The Windows registry key name it used (SyncRootManager\<id>). */
  id: string
  since: string
}

export interface CrmCloudStatus {
  /** This PC can have the folder at all (Windows). */
  supported: boolean
  /** The setting. */
  on: boolean
  state: CrmCloudState
  /** In plain words, whenever it is not simply running (or off by choice). */
  reason: string | null
  reasonCode: CrmCloudReasonCode | null
  /** The folder on this PC's disk. */
  folder: string
  /** Its name in File Explorer's left pane. */
  name: string
  /** Windows has the folder as a cloud folder now (as the agent registered it). */
  registered: boolean
  /** The ONE registry entry Windows needs for the icons (HKLM ...\Explorer\SyncRootManager\<key>) is there, as last checked; its key name. */
  registry: { entry: boolean; key: string | null }
  /**
   * The folders and files the agent placed from the CRM, and (phase 2) the files of the write side: syncing (going up), waiting (up later by itself), failed (not up by itself). Phase 2 counts
   * them again after every pass, and a pass follows every change in the folder within seconds (`countsAt` says when).
   */
  counts: {
    folders: number
    files: number
    cloudOnly: number
    onThisPc: number
    kept: number
    waitingForSize: number
    syncing?: number
    waiting?: number
    failed?: number
    /** F-430 part B (optional): files and folders the ignore rules keep out of the CRM (built-in list and .driveignore), found at the last look; a kept-out folder counts ONCE (not what is in it). Never counted as syncing or waiting. */
    ignored?: number
  }
  /** F-420 phase 2: when the counts were made. */
  countsAt?: string | null
  /** A registration left behind that the one button removes; null when there is none. */
  stale: CrmCloudStale | null
  /** The app stopped while the folder was served (a hard stop or a fault): when, and whether it was started again by itself (once) or waits for the button. */
  crash: { at: string; retried: boolean } | null
  /** The last pass that made the folder match the CRM (phase 2 adds what went up: sent, moved or renamed here and followed by the CRM, kept beside, put back, sends that failed). */
  lastPass: { at: string; ms: number; created: number; updated: number; moved: number; removed: number; failed: number; sent?: number; movedHere?: number; keptBeside?: number; putBack?: number; sendFailed?: number; /** F-451 step 0: where the pass's milliseconds went (scan, tree, up, plan, make, pins, finish, rest) and the CRM calls it made by route ("GET org/projects": 1). */ phases?: Record<string, number>; crmCalls?: Record<string, number> } | null
  /** F-451 step 0: how many passes were started, ended and failed since the app started, and how many of them did nothing (quiet). Optional: a host without it says none. */
  passes?: { started: number; finished: number; failed: number; quiet: number }
  /** The last failures (downloads, keep / free up), newest first, at most 20. */
  errors: { name: string; error: string; at: string }[]
  /** Notes the person should see (a file kept because its folder is kept, files changed here that stay on this PC for now). At most 20. */
  notes: string[]
  /** Files made or changed in the folder go up to the CRM (phase 2: true while it runs; phase 1 said false). */
  uploads: boolean
  // ---- F-420 phase 2 (all optional: a page made for phase 1's status works as before) ----
  /** What turning it off does (see CrmCloudOffMode), and the plain words for it. */
  offMode?: CrmCloudOffMode
  offModeText?: string
  /** The write side's files that are not simply in step: at most 50 (the counts have all), going up first. */
  pending?: CrmCloudPending[]
  /** Explorer's custom icons (the orange clock, the red x): Windows' helper for them, and why it cannot run when it cannot. Null: none in this agent. */
  icons?: { available: boolean; running: boolean; pid: number | null; restarts: number; reason: string | null } | null
  /**
   * F-420 fixes 2 (R2, optional): true while a turn-off (or a start) that took longer than it may is still finishing in the background. Meanwhile the folder does not start (state 'blocked'
   * or 'off' with reasonCode 'turning-off' and the reason CRM_CLOUD_REASONS.turningOff) and the one button answers 409; once it has finished, a folder turned on meanwhile starts by itself.
   */
  turningOff?: boolean
  /** F-420 fixes 3 (N4, optional, only while turningOff): what is still finishing: a turn-off ('turn-off', words CRM_CLOUD_REASONS.turningOff) or a start that did not answer in time ('start', words CRM_CLOUD_REASONS.startFinishing). */
  finishingAfter?: 'turn-off' | 'start'
  /** F-420 keep fix (optional): kept files whose bytes are not here yet: on their way, or not brought and why (at most 50). Empty: every kept file is here. */
  keeping?: CrmCloudKeeping[]
  /** F-430 part B (optional): what the ignore rules keep out, as Explorer shows it ("Ignored: not sent to the CRM"): at most 50 (counts.ignored has how many). */
  ignored?: CrmCloudIgnored[]
}

/** F-430 part B: a file or folder the ignore rules keep out of the CRM (never sent; Explorer shows it as Ignored, never as syncing or as a green tick). */
export interface CrmCloudIgnored {
  name: string
  /** Its folder inside the cloud folder ('' = the top). */
  folder: string
  /** A folder (what is in it is kept out with it, and not listed). */
  dir: boolean
}

/**
 * F-420 keep fix: one file kept on this PC (Windows' "Always keep on this device", or the page's "Keep on this PC") whose bytes are not here yet. 'bringing' = on its way (Explorer shows
 * its sync arrows); 'failed' = it did not come (the reason says why, in plain words, and it is tried again by itself). At most 50 in the status.
 */
export interface CrmCloudKeeping {
  name: string
  /** Its folder inside the cloud folder ('' = the top). */
  folder: string
  state: 'bringing' | 'failed'
  reason: string | null
}

/** The name the folder has in Explorer's left pane in a test or a scratch use (Shubham's rule F-421: every scratch drive or folder is named this). */
export const CRM_CLOUD_SCRATCH_NAME = 'agent drive'

export const CRM_CLOUD_REASONS = {
  unsupported: 'The CRM Files folder in File Explorer is for Windows only.',
  off: 'The CRM Files folder in File Explorer is off. Turn it on to see the CRM files in File Explorer with their status icons.',
  held: 'The app stopped too often while the CRM Files folder was being served (twice within an hour, or three times within a day), so it is off until you turn it on again.',
  retried: 'The app stopped while the CRM Files folder was being served; it was started again by itself. If that happens again soon (twice within an hour, or three times within a day), it stays off until you turn it on again.',
  collides: 'This folder is, or is inside, "This PC\'s folder" (the synced copy). The two must be separate folders: choose another one.',
  notEmpty: 'This folder already has files in it. Choose an empty folder (or a new name): the app puts the CRM\'s files there itself.',
  /** F-420 fixes 2 (R2): reasonCode 'turning-off' (status.turningOff true). */
  turningOff: 'The CRM Files folder is still being turned off: Windows is finishing with the folder. If it was turned on again meanwhile, it starts by itself once that is done. If this lasts more than a few minutes, restart the app.',
  /** F-420 fixes 3 (N4): reasonCode 'turning-off' after a START that did not answer in time (status.finishingAfter 'start'). */
  startFinishing: 'The CRM Files folder did not start in time, and Windows is still finishing with the folder. If it was turned on again meanwhile, it starts by itself once that is done. If this lasts more than a few minutes, restart the app.',
  /** F-420 fixes 2 (R1): the folder used before still holds the files kept when it was turned off (reasonCode 'not-empty'). */
  keptFilesLeft: 'This folder still holds the files kept when the CRM Files folder was turned off: move them out of it (or choose another folder), then turn it on again.',
  notAbsolute: 'The folder must be a full path on this PC, for example C:\\Users\\you\\CRM Cloud Files.',
  network: 'The folder must be on this PC\'s own disk, not on a network share or a drive letter of the app.',
  system: 'The folder must not be a drive\'s top, your home folder itself, Windows\' folders or the app\'s own folder.',
  signedOut: 'The CRM is signed out: the files that are only in the CRM cannot open until it is signed in again. Files kept on this PC still open.',
  failed: 'The CRM Files folder could not start.',
  stopped: 'The CRM Files folder stopped by itself. Turn it on again.',
  signedOutWaits: 'The CRM is signed out: this file goes up once it is signed in again. It stays on this PC meanwhile.',
  offRemoveCopies: 'Turning it off also removes the copies of CRM files that came from the CRM and were not changed on this PC (the CRM has them). Files made here, files changed here (even once they went up to the CRM) and files the CRM no longer lists always stay, as normal files.',
  offKeepFiles: 'Turning it off keeps every file that is on this PC, as a normal file (the way OneDrive does). Only the files that are only in the CRM go.',
} as const
