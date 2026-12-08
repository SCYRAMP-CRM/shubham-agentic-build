import { Readable } from 'node:stream'
import {
  blockedKind,
  CRM_FILES_MAX_UPLOAD,
  CRM_FILES_REASONS,
  CRM_METHOD_NAMES,
  type CrmUploadKind,
  type CrmChildren,
  type CrmFilesErrorCode,
  type CrmFilesStatus,
  type CrmDriverChoice,
  type CrmMountStatus,
  type CrmReveal,
  type CrmNode,
  type CrmRights,
  type CrmSearch,
  type CrmSpoolEntry,
  type CrmVersion,
} from '../../shared/crm-files.ts'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createReadStream } from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { crmCooldown } from '../claude/crm-cooldown.ts'
import { createIgnoreRules, type IgnoreRules } from './ignore-rules.ts'
import { createRemovedIndex, type RemovedProject } from './removed.ts'
import { createSpool, type Spool } from './spool.ts'
import { track, type SyncLog } from './sync-log.ts'
import { versionToken, type PinItem } from './offline-pins.ts'
import { findFiles, type FindAsk, type FindResult } from './find.ts'
import type { PinsHost } from './pins-host.ts'
import type { ByteCache } from './byte-cache.ts'
import { driveType } from '../drive/mime.ts'
import { writeAtomic } from '../config.ts'
import type { CrmPinMark, CrmUsersFiles } from '../../shared/crm-files.ts'
import type { CrmSyncVia } from '../../shared/crm-sync.ts'
import { createUsersSpace, USERS_REFUSALS, type UsersTree, type UsersTreeOptions } from './users-space.ts'
import { createBoundedLog, createCallTally, readWithStages, stage, type CallTally } from './speed-log.ts'
import { createMetaStore } from './meta-copy.ts'

// F-126: the CRM's files as a tree, for the page, for the Linux mount (in process) and for the Windows host's bridge. The CRM's own RECORDS decide what is a file and where it is
// (files, file_groups, file_versions), not the Google Drive folders. The tree is the one the old agentic-claude-manager drive built:
//   root -> one folder per `folder` tag of the CRM -> under "projects": one folder per project the person may open (and "Uncategorised") -> its file groups, nested -> files.
//   oe692: and "Marketing Projects" beside them, always: the projects whose CRM type is "marketing" sit there instead of under "projects".
// Every change goes through the CRM's own routes (new file, new version, rename, move, new folder); the bytes of a new file go to Google Drive the way the CRM's own pages send them
// (the short-lived token the CRM hands out, then a resumable upload), never with keys of ours. There is NO delete.

export class CrmFilesError extends Error {
  status: number
  code: CrmFilesErrorCode
  /** od0b1: what Google Drive answered when it refused (its status, and its reason word when it gave one), so the uploads can tell a busy Google from a refusal. */
  upstream?: { status: number; reason?: string }
  /**
   * F-423: a KNOWN reason a read of Google's bytes failed, so the drive can answer a status the program can act on instead of a vague network error: 'google-page' (Google's web page in place of the file),
   * 'scan-page' (its virus-scan notice), 'harmful' (Google marked the file). Only these; anything else is not named.
   */
  kind?: 'google-page' | 'scan-page' | 'harmful'
  /** F-423, for the drive's failure log (never shown to a person): which way the bytes were being read when this failed ('crm-check', 'drive-api', 'crm-raw'), the first one that stamped it. */
  route?: string
  /** F-423, for the log: what Google's Drive API last answered for this file ("403 fileNotDownloadable"), when it was asked and said no (the read then went to the CRM's download). */
  api?: string
  /** F-423, for the log: the HTTP status of the CRM's route when this is a refusal of it. */
  crm?: number
  /** F-423: the WinFsp status (an NTSTATUS) the in-app drive answers a read with, when the reason is known; the bridge sends it to the worker as it is (the same `nt` the drive's own FsStatusError has). */
  nt?: number
  constructor(status: number, code: CrmFilesErrorCode, message: string, upstream?: { status: number; reason?: string }, kind?: 'google-page' | 'scan-page' | 'harmful') {
    super(message)
    this.name = 'CrmFilesError'
    this.status = status
    this.code = code
    if (upstream) this.upstream = upstream
    if (kind) this.kind = kind
  }
}

/** What the service needs of the CRM: one call with the session attached (agentic/crmproxy.ts `request`), and who is signed in. */
export interface CrmClient {
  request(method: string, sub: string, init?: { json?: unknown; body?: string | Buffer; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response>
  session(): { signedIn: boolean; name: string | null; username: string | null }
}

/** The mount side of a PC (Windows: the WinFsp host; Linux: the WebDAV + gvfs part). */
export interface MountDriver {
  status(): Promise<CrmMountStatus>
  start(): Promise<CrmMountStatus>
  stop(): Promise<CrmMountStatus>
  /** o6e65 (Windows): mount by itself while the CRM is signed in, or not. */
  setAuto?(on: boolean): Promise<CrmMountStatus>
  /** o6e65 (Windows): how the drive is made (WinFsp, Windows' built-in WebDAV, or automatic). */
  setDriver?(via: CrmDriverChoice): Promise<CrmMountStatus>
  /** S9b (Windows): "Save into the drive": the in-app drive takes saves (a save goes into the CRM), or not (the default). */
  setSaves?(on: boolean): Promise<CrmMountStatus>
  /** S2 (Windows): the drive letter: choose another free one (Y: by default). */
  setLetter?(letter: string): Promise<CrmMountStatus>
  /** S2 (Windows): the letter in use and the free ones. */
  letters?(): Promise<{ current: string; free: string[] }>
  /** o6e65 (Windows): open File Explorer on the drive, or on the waiting or recovered saves folder. Takes no path. */
  reveal?(what: CrmReveal): Promise<void>
}

/**
 * F-418: the status of a PC that has no drive of ours (the OS picks the method, and for this OS it is none): a Mac says so in plain words (no CRM drive for Mac yet; the files can still be browsed on the page);
 * any other system without a driver says it is not supported. Left alone: no button (nothing on a page can fix it), problem carries the reason with no fix.
 */
export function noDriveStatus(platform: NodeJS.Platform = process.platform): CrmMountStatus {
  const reason = platform === 'darwin' ? CRM_FILES_REASONS.noMacDrive : CRM_FILES_REASONS.unsupported
  return { supported: false, driver: 'unsupported', driverName: '', running: false, mounted: false, where: '', reason, reasonCode: 'unsupported', installable: false, writable: true, waiting: 0, method: 'none', methodName: CRM_METHOD_NAMES.none, problem: { reason, fix: null }, notice: null }
}

export interface CrmFilesOptions {
  client: CrmClient
  mountDriver?: MountDriver
  /** Tests: the clock, and the fetch used for Google Drive (the CRM's own calls go through `client`). */
  now?: () => number
  fetch?: typeof fetch
  /** Tests: Google's addresses. */
  driveApi?: string
  driveUpload?: string
  /** How long a listing of the CRM is reused (ms). */
  ttlMs?: number
  /**
   * o6e65 (S5): where saves made through a drive are kept (spooled) until the CRM has them. Left out = no spool: a save through a drive goes to the CRM directly, as before. Tests give a made-up folder.
   */
  spoolDir?: string
  /** F-415: the sync log (sync-log.ts): every upload this service makes is recorded in it. Left out = nothing is recorded. */
  syncLog?: SyncLog | null
  /** S5: the spool's own timings and cap (tests). */
  spool?: { retryMs?: number[]; maxBytes?: number; autoStart?: boolean; reconsiderMs?: number }
  /** S5: opens a folder in the PC's file manager (the "Open the folder" button). Left out = the button says it is not supported here. */
  openFolder?: (dir: string) => void
  log?: { info(m: string): void; warn(m: string): void }
  /** oa2f8: the most one file may be now (the uploads' settings: the CRM's own limit, or the person's number). Left out: CRM_FILES_MAX_UPLOAD. The one-request upload and the drive's saves follow it. */
  maxUpload?: () => number
  /**
   * o813f / o048b: how the bytes of a file are read.
   * - 'drive' (left out = this; o048b, Shubham 15 Nov 2026: "Read ALL Drive files through the direct Google Drive API (streaming, Range), with the CRM route as fallback and
   *   the CRM's per-file permission kept"): EVERY file the CRM keeps in Google Drive is read through Google's Drive API (files.get alt=media with the CRM's own Drive token,
   *   streamed, by Range requests), once the CRM has said yes for that very file. The CRM's own download (GET /org/files/:id/raw) stays the way for a file whose link is not
   *   Drive's own, and the fallback when the API is not open (no Drive token for this account, a file the token does not see, a Google Docs file, Google still failing).
   * - 'drive-big': the way of o813f, kept as a setting: only a file over 100 MB (DRIVE_API_OVER) through the API, every other file through the CRM's own download.
   * - 'crm': every file through the CRM's own download, the way before o813f, kept as a setting.
   * (index.ts: `downloadViaFile`, the files DOWNLOAD_VIA_CRM_FILE and DOWNLOAD_API_BIG_ONLY_FILE in the agent's state folder.)
   */
  downloadVia?: () => DownloadVia
  /** ocbbf: "Keep on this PC" (pins-host.ts). A getter: the host is made after the service. Left out: nothing is kept, and no node has a mark. */
  pins?: () => PinsHost | null
  /**
   * oe692: whether the drive has its "Marketing Projects" folder (left out = yes). At the top, beside "projects", it holds the CRM projects whose type is "marketing" (the CRM's
   * own project_type), and those are then not under "projects" as well. False = the way before oe692: every project under "projects" (index.ts: `marketingFolderFile`, the file
   * MARKETING_FOLDER_OFF_FILE in the agent's state folder).
   */
  marketingFolder?: () => boolean
  /**
   * F-408: whether the drive has its "Users" folder (a personal space for every CRM person; users-space.ts). Left out = no (so every caller that does not ask for it works exactly as before); the agent passes
   * `usersFolderFile` (on unless the file crm-users-folder.off is in its state folder). Even when on, the folder is shown only where the CRM has the personal spaces (feature detection).
   */
  usersFolder?: () => boolean
  /** F-408: how a NEW personal file is kept in Google Drive: 'open' (left out = this: the CRM's own sharing policy, as for every other file) or 'locked' (link sharing off; read through the Drive API). */
  usersFiles?: () => CrmUsersFiles
  /**
   * o4fb7: the files' bytes kept on this PC's disk (byte-cache.ts): a file opened again comes from there, and a file the in-app drive reads in many ranges is downloaded once,
   * not once per range. Left out (tests, older callers): every read goes to the CRM or Google, as before.
   */
  bytes?: ByteCache | null
  /**
   * o4fb7: where the file sizes learned from Google Drive (for the CRM's records that have none) are kept, so a restart does not ask for them again; with it, the sizes still
   * unknown are also learned in the background after each listing of the CRM. Left out (tests): kept in memory only, learned only for the folder being listed, as before.
   */
  sizesFile?: string
  /**
   * F-451 step 1: where the copy of the CRM's list (the files and projects, the folder lists, what is known of the person's rights) is kept between runs (meta-copy.ts), so a start and an open have
   * something to go on while the fresh list is fetched behind. Left out (tests, older callers): nothing is kept, everything behaves exactly as before.
   */
  metaFile?: string
  /** Tests: how long after a list the copy is written (ms; 2000 left out). */
  metaDelayMs?: number
  /** Tests: the random number (0 to 1) the listing's wait is spread by (LISTING_JITTER); Math.random left out. */
  random?: () => number
  /**
   * F-464 (the CRM's whole list of files, org/files?all=true, grew past the CRM's 6 MB reply limit and answers 502): how the list is read. 'auto' (left out): the whole list in one call; when it fails (a 5xx, or no answer) or comes back
   * with more than PAGED_ABOVE_FILES (20,000) files it is read by PAGES (org/files?page=N&limit=200, merged) for PAGED_FOR_MS, then the one call is tried again; 'paged': always by pages; 'all': always the one call, as before.
   * (index.ts: `listModeFile`, the files LIST_PAGED_FILE and LIST_ALL_FILE in the agent's state folder.)
   */
  listMode?: () => ListMode
}

/** o4fb7: a file bigger than this is not kept in the bytes cache (bytes). */
export const BYTES_CACHE_MAX_FILE = 1024 * 1024 * 1024
/** o4fb7: how old a listing of the CRM may be and still be answered at once while a fresh one is fetched (ms). */
export const STALE_MS = 5 * 60_000
/**
 * F-451 step 3: the folder's own pass and the keep-tree look, when they run on their own timer (a minute apart each), asked for the whole list of the CRM (3 calls, ~7,900 rows) one after the other: each found the
 * one the other had fetched a few seconds before older than the 10 s of `ttl`, used it, and fetched ANOTHER behind it (2 fetches a minute for the 2 of them, 3 calls each). A timer-driven pass now fetches behind only
 * when the list this run has is this old or older, so the two share one fetch a minute. The list is still this run's own from the CRM (never the copy on the disk), never older than STALE_MS, and a pass that finds
 * none (a start, a change made here) waits for the CRM's, as before. What a person looks at, an open, a search and every read tied to the CRM's yes do not use this: they keep their 10 s.
 */
export const PASS_SHARE_MS = 45_000
/**
 * F-372 (26 Nov 2026, the retry-storm audit): after a listing of the CRM FAILED (a 500, a 502, a timeout, one route's 503 that starts no wait) the CRM is not asked for another listing for this long, the first time; each further
 * failure in a row waits the next step, and the last repeats. Before this nothing remembered a failure, so every reader (the conversation copies every 5 s for each chat with something to send, the pins and the local sync every minute,
 * the spool, the pages) asked again at once, 2 or 3 calls each time: hundreds a minute in an outage. Exported for the tests.
 */
export const LISTING_RETRY_MS = [5_000, 15_000, 45_000, 60_000, 120_000, 300_000]
/**
 * F-464 (8 Dec 2026, the CRM-load note: the CRM answered 500/502/503/429 for days and every hub kept asking, 47-74 failed listings an hour of 3 calls each, the heaviest of them files?all=true): the ladder goes on to 2 and then
 * 5 minutes (it was 60 s for ever), and each wait is spread by +/- LISTING_JITTER so the PCs do not knock in step. A person's own change, a sign-in and "Try again" still end the wait at once (invalidate); only the background readers wait.
 */
export const LISTING_JITTER = 0.2
/** The longest a listing wait can be at all (the last step at its longest spread). The clock guard in load() is tighter: it uses the step JUST chosen, listingWaitMs(listFailures - 1, 1). */
export const LISTING_MAX_WAIT_MS = Math.round(LISTING_RETRY_MS[LISTING_RETRY_MS.length - 1] * (1 + LISTING_JITTER))
/** A clock stepped back by this much or less inside a wait (a time sync, a slew) is not the clock being set back: the wait stands (the guard allows the step just chosen at its longest spread, plus this). */
export const LISTING_CLOCK_SLACK_MS = 5_000
/** The wait after the `failures`-th failure in a row (0 for the first), spread by `r` (0 to 1: 0 is the shortest, 1 the longest, 0.5 exactly the step). */
export function listingWaitMs(failures: number, r: number): number {
  const step = LISTING_RETRY_MS[Math.min(Math.max(0, failures), LISTING_RETRY_MS.length - 1)]
  const spread = Math.min(1, Math.max(0, Number.isFinite(r) ? r : 0.5))
  return Math.round(step * (1 + (spread * 2 - 1) * LISTING_JITTER))
}

/**
 * oe692 (Shubham, 14 Nov 2026: "one more folder in the mounted drive called Marketing Projects"): the drive's top folder for the CRM's marketing projects. It is always there
 * (empty when the CRM has none) and only shows what the CRM has: nothing is made, changed or removed in the CRM for it. New projects are made in the CRM; inside a project,
 * folders and files work as in any other project.
 */
export const MARKETING_FOLDER = 'Marketing Projects'
export const MARKETING_ID = `cat:${MARKETING_FOLDER}`

/** oe692: this file in the agent's state folder turns the Marketing Projects folder off (every project back under "projects", the way before). */
export const MARKETING_FOLDER_OFF_FILE = 'crm-marketing-folder.off'

/** oe692: the Marketing Projects setting as the agent reads it: off while MARKETING_FOLDER_OFF_FILE is in `dir` (looked at on every listing, so it takes effect at once). */
export function marketingFolderFile(dir: string): () => boolean {
  const file = path.join(dir, MARKETING_FOLDER_OFF_FILE)
  return () => !existsSync(file)
}

/** F-464: how the CRM's list of files is read (see CrmFilesOptions.listMode). */
export type ListMode = 'auto' | 'paged' | 'all'
/** F-464: this file in the agent's state folder makes the list be read by pages always. */
export const LIST_PAGED_FILE = 'crm-list-paged.on'
/** F-464: this file in the agent's state folder keeps the OLD way (the whole list in one call, never by pages): it wins over LIST_PAGED_FILE. */
export const LIST_ALL_FILE = 'crm-list-all.on'
/** F-464: the setting as the agent reads it (looked at on every listing, so it takes effect at once): 'all' while LIST_ALL_FILE is in `dir`, else 'paged' while LIST_PAGED_FILE is, else 'auto'. */
export function listModeFile(dir: string): () => ListMode {
  const all = path.join(dir, LIST_ALL_FILE)
  const paged = path.join(dir, LIST_PAGED_FILE)
  return () => (existsSync(all) ? 'all' : existsSync(paged) ? 'paged' : 'auto')
}
/** F-464: a page of the CRM's list: 200 files (the CRM's own most; it clamps anything more), and the pages after the first come this many at once. */
export const FILES_PAGE_LIMIT = 200
export const FILES_PAGES_AT_ONCE = 4
/** F-464: more pages than this is not a list of files (a broken or hostile answer); 1,000 pages = 200,000 files. */
export const FILES_MAX_PAGES = 1000
/**
 * F-464: a whole list that ANSWERED with more files than this is too big for one call even when the CRM gzips it (20,000 files = ~14 MB of JSON): the next ones are read by pages. It was 5,000 (the CRM's 6 MB reply limit
 * before it gzipped on 8 Dec 16:21, when 8,263 files = 1 call of 922 ms): 'auto' now pages only on a FAILURE (a 5xx, no answer, an inconsistent list) or on a list this big; 'paged' (crm-list-paged.on) is the lever for always.
 */
export const PAGED_ABOVE_FILES = 20_000
/** F-464: how long 'auto' reads by pages once it has seen the one call fail or grow too big, before it tries the one call again. */
export const PAGED_FOR_MS = 30 * 60_000
/** F-464: a list read by pages costs a call for every 200 files (42 for 8,263): while reading by pages a list is believed for at least this long (a person who looks sooner is served it). */
export const PAGED_FRESH_MS = 60_000

/** o813f / o048b: the ways a file's bytes are read (see CrmFilesOptions.downloadVia). */
export type DownloadVia = 'drive' | 'drive-big' | 'crm'

/** o813f: this file in the agent's state folder sends every download through the CRM's own (the way before o813f; a file over 100 MB fails there). It wins over the one below. */
export const DOWNLOAD_VIA_CRM_FILE = 'crm-download-via-crm.on'

/** o048b: this file in the agent's state folder reads only a file over 100 MB through Google's Drive API, every other file through the CRM's own download (the way of o813f). */
export const DOWNLOAD_API_BIG_ONLY_FILE = 'crm-download-api-big-only.on'

/**
 * o813f (Lead, 12 Nov 2026): under the 'drive-big' setting (o048b), ONLY a record over this size (its fileSize in the CRM) is read through Google's Drive API; every other file goes
 * through the CRM's own download. 100 MB in Google's own counting (100 × 1000 × 1000), so Google's virus-scan cut-off is covered.
 */
export const DRIVE_API_OVER = 100 * 1000 * 1000

/**
 * o048b: a ranged read (the in-app drive's 4 MiB blocks) of a file read through Google's Drive API that is no bigger than this (or of unknown size) downloads the file whole into the
 * bytes cache, once: its other ranges, and every later read, come from that one download and then from this PC's disk. A bigger file is read range by range (o813f), unless a whole
 * read (the page's download, the WebDAV drive) is already bringing it into the cache.
 */
export const WHOLE_DOWNLOAD_UPTO = 100 * 1000 * 1000

/**
 * o048b: while a file comes into the bytes cache, a range that starts further than this past what has come gets its own ranged request to the API at once: a reader that jumps
 * (to the end of a PDF for its table, to a video's index) does not wait for the whole download to get there.
 */
export const AHEAD_BYTES = 8 * 1024 * 1024

/** o813f: the CRM's Drive token goes only to Google's API, over https (the pretend Google of the tests listens on 127.0.0.1). */
export function tokenMayGoTo(url: string): boolean {
  return /^https:\/\/www\.googleapis\.com\//.test(url) || /^http:\/\/127\.0\.0\.1:\d{1,5}\//.test(url)
}

/**
 * o813f / o048b: the download setting as the agent reads it: 'crm' while DOWNLOAD_VIA_CRM_FILE is in `dir`, else 'drive-big' while DOWNLOAD_API_BIG_ONLY_FILE is, else 'drive'
 * (looked at on every read, so it takes effect at once).
 */
export function downloadViaFile(dir: string): () => DownloadVia {
  const crm = path.join(dir, DOWNLOAD_VIA_CRM_FILE)
  const bigOnly = path.join(dir, DOWNLOAD_API_BIG_ONLY_FILE)
  return () => (existsSync(crm) ? 'crm' : existsSync(bigOnly) ? 'drive-big' : 'drive')
}

/**
 * o813f: the Google Drive id in a link the CRM keeps for a file (sam-crm-be fileController driveDirectUrl reads drive.google.com/file/d/<id>, drive.google.com/open|uc|thumbnail?id=<id>,
 * lh<n>.googleusercontent.com/d/<id>; an id of 20 characters at least). Null for anything else, which is read through the CRM as before.
 * F-423 (Shubham, 5 Dec 2026: "Word, Excel and PowerPoint do not work on the drive"): Google gives an uploaded Word, Excel or PowerPoint file (real .docx/.xlsx/.pptx bytes) a link on
 * docs.google.com, not on drive.google.com: https://docs.google.com/spreadsheets/d/<id>/edit?usp=drivesdk&ouid=..&rtpof=true&sd=true (document / presentation / drawings the same way). The CRM keeps
 * that link as the record's fileUrl, and the CRM's own download leaves it unchanged, so it fetched Google's WEB PAGE for every Office file. The id in it is the Drive file's own id: the
 * Drive API reads the bytes by it like any other file (a Google-native Doc has no bytes there: 403 fileNotDownloadable, and the read falls back as before). A published-to-the-web link
 * (/d/e/2PACX-...) has no Drive id in it and stays null. The optional /u/<n>/ is the account number Google puts in a link some people copy.
 */
export function driveIdOf(url: string): string | null {
  const m =
    /^https?:\/\/drive\.google\.com\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/i.exec(url) ??
    /^https?:\/\/drive\.google\.com\/(?:open|uc|thumbnail)\?(?:[^#]*&)?id=([A-Za-z0-9_-]{20,})/i.exec(url) ??
    /^https?:\/\/lh\d\.googleusercontent\.com\/d\/([A-Za-z0-9_-]{20,})/i.exec(url) ??
    /^https?:\/\/docs\.google\.com\/(?:spreadsheets|document|presentation|drawings)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/i.exec(url) ??
    /^https?:\/\/docs\.google\.com\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/i.exec(url)
  return m ? m[1] : null
}

/** o813f: what a download says when Google keeps a file back, or sends its notice instead of it, or stops. */
export const DOWNLOAD_WORDS = {
  harmful: 'Google Drive has marked this file as harmful (malware or spam), so it is not downloaded. That is Google’s decision; only the file’s owner can look at it, in Google Drive itself.',
  scanPage:
    'Google Drive sent its virus-scan notice instead of this file (it does so for a file over 100 MB, and for some kinds of file such as scripts), so it does not come through the CRM’s own download, and the direct Google Drive way was not open for it here (for example, this account has no upload permission in the CRM).',
  broke: 'Google Drive stopped sending this file and did not go on from where it stopped. Try again.',
  /** o4fb7: any other page of Google's in place of a file (a preview, a sign-in, a "too many downloads" page): refused, never passed on as the file. */
  googlePage: 'Google Drive sent a web page instead of this file (a preview, a sign-in or a limit page), so it is not opened as the file. Try again later, or open it from the CRM.',
  notShown: 'The CRM does not show this file to this account (it may have been removed), so it is not read.',
} as const

/**
 * F-451 (Lead, 7 Dec 2026): the errors that say GOOGLE stopped giving the bytes (the body broke again and again: DOWNLOAD_WORDS.broke). It is no answer of the CRM, so after the CRM's yes for the file a copy kept on this PC
 * may answer (fileBytes). Each is tagged as it is made, so nothing else (a refusal, Google's "harmful", its scan or web page, the CRM's own errors) can pass for one.
 */
const GOOGLE_BROKE = new WeakSet<object>()
const googleBroke = (): CrmFilesError => {
  const e = new CrmFilesError(502, 'failed', DOWNLOAD_WORDS.broke)
  GOOGLE_BROKE.add(e)
  return e
}

/** o813f: Google's "can't scan this file for viruses" page, as the public link sends it in place of a file over 100 MB. */
const SCAN_NOTICE = /<title>[^<]*virus scan warning[^<]*<\/title>|can(?:'|&#39;|’)t scan this file for viruses/i

/**
 * od0b1: what the uploads in parts (uploads.ts) need of the CRM and of Google Drive: the same checks, the same key and folders, and the same record the one-request upload makes.
 * The session address `open` gives is a credential for that one upload: it is kept in the agent's own state folder, never logged and never shown to a page.
 */
export interface CrmUploadBackend {
  /** Checks a planned upload against the CRM now (throws CrmFilesError): rights, name, kind of file, a name already used. Gives the name and type the upload carries. */
  check(p: { kind: CrmUploadKind; target: string; name: string; type: string }): Promise<{ name: string; type: string }>
  /** Opens a resumable session in Google Drive for `size` bytes, in the CRM's folder for today, with the CRM's own key. */
  open(name: string, type: string, size: number): Promise<{ session: string; key: string; mime: string }>
  /**
   * All the bytes are in Google Drive (`driveId`, `url`): the CRM's sharing policy, then the CRM record (a new file into `target`, or a new version of the file `target`).
   * `lookFirst`: an earlier try may have landed without its answer reaching us, so the CRM is read first and a record with this key is taken as done (never a second one).
   * A new file whose name was taken meanwhile is recorded as "name (2).ext" and `savedAs` says so.
   * `share: false` (F-211's conversation copies): the CRM's "anyone with the link" policy is not applied to this file; left out, it is, as before.
   */
  finish(p: { kind: CrmUploadKind; target: string; name: string; type: string; size: number; key: string; driveId: string; url: string; lookFirst: boolean; share?: boolean }): Promise<{ node: CrmNode; savedAs?: string }>
  /** The fetch used for Google (the session's parts and questions go through it). */
  fetch: typeof fetch
  /**
   * oa2f8: the limit for one file that the CRM's own upload token answer said (`maxFileSize`), should the CRM ever add it there; null while it does not. NO request is made for it: it
   * is noted when the token is fetched anyway (an upload, a rights check). The agent puts no question of its own to the CRM (Lead, 11 Nov 2026: he approved real writes only).
   */
  crmLimit?(): number | null
}

/**
 * oa2f8: the CRM organisation of the account signed in on this PC (the first part of the CRM's file key, server-sided-s3/<org>/...), or null when the CRM does not say. GET org/me answers
 * { organization: { id } } (sam-crm-be orgController.getMyOrg; the CRM's own pages read it there); an older answer of v1/auth/me with { organization: { organizationId | id } } is read too.
 * The CRM's v1/auth/me of today answers { user } only: reading only that broke every upload against the real CRM (found by the first real upload, 11 Nov 2026).
 * Throws what the client throws (not signed in, no answer).
 */
export async function readOrgId(client: Pick<CrmClient, 'request'>): Promise<string | null> {
  const idOf = (j: unknown): string | null => {
    const o = typeof j === 'object' && j !== null ? (j as { organization?: unknown }).organization : null
    if (typeof o !== 'object' || o === null) return null
    const { id, organizationId } = o as { id?: unknown; organizationId?: unknown }
    const v = typeof organizationId === 'string' && organizationId ? organizationId : typeof id === 'string' && id ? id : null
    // It becomes a folder name and a part of the key: nothing but a plain id.
    return v && /^[A-Za-z0-9_-]{1,80}$/.test(v) ? v : null
  }
  for (const sub of ['org/me', 'v1/auth/me']) {
    const r = await client.request('GET', sub)
    if (!r.ok) {
      await r.body?.cancel().catch(() => undefined)
      continue
    }
    const id = idOf(await r.json().catch(() => null))
    if (id) return id
  }
  return null
}

/** oa2f8: the CRM's limit in its own words ("file_size must not exceed 524288000 bytes (500 MB)"), or null. */
export function crmLimitFrom(text: string): number | null {
  const m = /must not exceed (\d{1,16}) bytes/i.exec(text)
  const n = m ? Number(m[1]) : Number.NaN
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

export interface CrmFilesService {
  status(): Promise<CrmFilesStatus>
  children(id: string): Promise<CrmChildren>
  node(id: string): Promise<CrmNode>
  /**
   * The bytes of a file, streamed; the caller pipes `stream` and must destroy it if the reader goes away. o813f: a file over 100 MB in Google Drive comes through Google's Drive API once
   * the CRM has said yes for it (a break in the line goes on from where it stopped); anything else, or what the API does not give, through the CRM's own download (/org/files/:id/raw).
   */
  file(id: string): Promise<{ stream: Readable; size: number | null; type: string; name: string }>
  /**
   * S9a: bytes [start, start + length) of a file by ONE ranged request (fewer only at the end of the file, none past it). For the in-app WinFsp drive. o813f: a file over 100 MB in Google
   * Drive is asked of Google's Drive API once the CRM has said yes for it; anything else of the CRM (a CRM that ignores the range is read and cut).
   */
  fileBytes(id: string, start: number, length: number): Promise<Buffer>
  /** F-451 step 1: a file's size and time as the CRM's list has them (no folder list, no upload check): what the cloud folder's download compares with the placeholder before each part. Optional: a service without it is asked node(). */
  fileMeta?(id: string): Promise<{ size?: number; modifiedAt?: string }>
  /** F-451 step 0: the count of this service's CRM calls by route (the cloud folder's pass log says the calls one pass made). Left out by a service made without it. */
  callTally?(): CallTally
  versions(id: string): Promise<CrmVersion[]>
  /** P1: files and projects whose name holds `q` (2 characters at least), at most `limit` (200). */
  search(q: string, limit: number): Promise<CrmSearch>
  /** o528e: the chat's crm_files tool (find.ts): files by the words of their name, project and folder, and by their kind. Read only. */
  find(ask: FindAsk): Promise<FindResult>
  /**
   * S5: a save made through a drive: the bytes are kept on this PC (the spool) and this returns at once; they go up in the background. It checks the rights first (a save the CRM would refuse is
   * refused now, not accepted and then parked). `target` = a CRM file to save over as a NEW VERSION; without it, a new file in the folder `parent`. Null when this agent keeps no spool.
   */
  save: ((a: { parent: string; name: string; type: string; target?: string | null; body?: Readable; /** S9b: a finished file moved into the spool instead of a stream. */ from?: string; size: number }) => Promise<{ how: 'new' | 'version'; entry: CrmSpoolEntry }>) | null
  /** S5: the saves kept on this PC until the CRM has them (null when there is no spool). */
  spool: Spool | null
  /** F-415: what is syncing now and what has synced (null when this agent keeps no log). */
  syncLog?: SyncLog | null
  /** S6: the projects whose access was removed (null when there is no spool). */
  lostAccess: { list(): RemovedProject[]; dismiss(id: string): boolean } | null
  /** ocbbf: "Keep on this PC" (null when this agent keeps none). */
  readonly keep: PinsHost | null
  /**
   * ocbbf: the whole accessible tree for the copies: every folder (projects, groups, Uncategorised) and every file, with its version and size.
   * F-451 step 1b: `pinned` (the ids of what is kept: "proj:<id>", "grp:<id>:<id>", "file:<id>", ...) says which projects' folder lists are needed: only a project with a kept folder in it is asked
   * (at most 8 at once, a list of the last 10 minutes is used at once and renewed behind); every project is still listed as a folder and every file with its project, which is all the copies need of the others.
   * Without `pinned` every project's folders are asked (as before, but 8 at once).
   */
  pinTree(opt?: { pinned?: readonly string[]; /** F-451 step 3: the look on its own timer (see PASS_SHARE_MS); a look a person asked for (a pin) does not say so. */ periodic?: boolean }): Promise<PinItem[]>
  /** F-451 LOW-3: writes the last debounced copy of the CRM's list now (the module's close calls it, so a stop within 2 s of a list does not lose it). */
  close?(): void
  /**
   * oe86a: the whole drive as this PC's synced folder lays it out (local-sync.ts): the top folders (the categories, "Marketing Projects", "projects", Uncategorised), every project, and every
   * file with its version token, with the rights the drive gives each. A project's groups are asked of the CRM only when one of its files sits in a group, or `needGroups` names it (a folder made
   * on the PC to match): not one request per project. No sizes are probed (a file's size, when the CRM has none, is learned by its download).
   */
  syncTree(needGroups?: ReadonlySet<string>, opt?: { /** F-451 step 3: the folder's pass on its own timer shares the list with the keep-tree look (PASS_SHARE_MS); a pass a change in the folder brought does not say so. */ periodic?: boolean }): Promise<SyncNode[]>
  /**
   * F-426: the Users folder for the cloud folder (CRM Files in Explorer's left pane) ONLY, apart from syncTree (which "This PC's folder" reads and which carries no Users: his F-408 decision):
   * every person folder the caller may see and all of each person's space, each file with its size (the CRM's, or one learned from Google Drive) and its version token. The caller's own space
   * carries the drive's rights; another person's is read only. Never throws: what could not be asked is said (`state`, `held`: users-space.ts UsersTree). Optional so a test's service is still one.
   */
  usersTree?(o?: UsersTreeOptions): Promise<UsersCloudTree>
  /**
   * o4fb7: a number that changes whenever what the service knows of the tree changes (a new listing of the CRM, or a change made through it). A drive may keep its own
   * lookups (a folder's names) while it is the same, so asking about every file of a folder does not list the folders of its path again each time.
   */
  generation(): number
  /** S7: the .driveignore rules (null when there is no spool). `defaults`: the built-in list (DEFAULT_PATTERNS in driveignore.ts: editor, temp and system files, version control, the tool folders of the common stacks, .env files) is on (the default). */
  ignore: { defaults(): boolean; setDefaults(on: boolean): void; rules: IgnoreRules } | null
  /** `via` (F-429): where the transfer comes from, for the sync log; left out it is the drive's (the drive, the saves kept for it, a person's upload through the page). The CRM Files folder says 'folder'. */
  upload(parent: string, name: string, type: string, stream: Readable, size: number, via?: CrmSyncVia): Promise<CrmNode>
  version(id: string, name: string, type: string, stream: Readable, size: number, via?: CrmSyncVia): Promise<CrmNode>
  folder(parent: string, name: string): Promise<CrmNode>
  rename(id: string, name: string): Promise<CrmNode>
  move(id: string, to: string): Promise<CrmNode>
  /**
   * F-408: a "delete" of a node that allows it (rights.remove: only in a personal space): the item is DISABLED (hidden and kept; nothing is removed). Any other node: refused as ever (403 'nodelete').
   * Optional so that a service made without it (a test's) is still a CrmFilesService.
   */
  remove?(id: string): Promise<void>
  /** F-408: whether the CRM has the personal spaces (true), does not yet (false), or is not known yet (null). */
  users?: { supported(): boolean | null }
  mount: MountDriver
  /** od0b1: for the uploads in parts (uploads.ts); not a route. */
  uploadBackend: CrmUploadBackend
}

/** oe86a: a node of the drive for the synced folder: as the drive shows it, and for a file the token that changes when the file changes in the CRM. */
export type SyncNode = CrmNode & { version?: string }
/** F-426: the Users folder for the cloud folder (users-space.ts UsersTree, its files with their sizes and version tokens). */
export type UsersCloudTree = Omit<UsersTree, 'items'> & { nodes: SyncNode[] }
/** oe86a: how old a project's folder list may be for the synced folder's listing (the drive's own listings keep their 60 s). */
const SYNC_GROUPS_MAX_AGE_MS = 5 * 60_000

/**
 * F-451 step 1b: `fn` over `items`, at most `limit` at once, the results in the order of `items`. When one fails nothing new is started, the ones running are waited for (nothing is left running behind the
 * caller's back) and the first failure is thrown.
 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failure: { e: unknown } | null = null
  const worker = async () => {
    while (!failure && next < items.length) {
      const i = next++
      try {
        out[i] = await fn(items[i], i)
      } catch (e) {
        failure ??= { e }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker))
  if (failure) throw (failure as { e: unknown }).e
  return out
}

// ---- what the CRM sends -------------------------------------------------------------------------------------------------

interface RawFile {
  id: string
  fileName: string
  fileKey: string
  fileUrl: string
  fileType: string | null
  fileSize: number | null
  folder: string
  groupId: string | null
  source: string
  createdAt: string | null
  updatedAt: string | null
  versions: number | null
}

interface RawProject {
  id: string
  name: string
  /** oe692: the CRM's project_type is "marketing" (its Projects page labels it so). */
  marketing: boolean
  writable: boolean
  createdAt: string | null
}

interface RawGroup {
  id: string
  name: string
  parentId: string | null
  createdAt: string | null
}

/**
 * F-451 step 1: what a reader may have when the CRM's own list is not at hand. 'any': a list of ANY age (an open or a read: this run's, or the copy from the disk). 'start': only the copy from the disk, and only
 * while this run has fetched no list at all (what a person looks at: a start is never dead; a list this run fetched keeps its old rules: served up to 5 minutes old, then the CRM's word or its failure).
 */
type CopyOk = 'any' | 'start'

interface Snapshot {
  at: number
  files: RawFile[]
  projects: Map<string, RawProject>
  org: string | null
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const iso = (v: unknown): string | null => {
  const s = text(v)
  return s && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null
}

/** F-451 step 1: the copy read from the disk, checked piece by piece: a damaged or hand-edited file is not trusted (what does not look right is left out; a body that is not this shape is no copy). */
function copyFromDisk(file: { at: number; body: unknown }, nowMs: number): { user: string; org: string | null; snapshot: Snapshot; groups: Map<string, RawGroup[]> } | null {
  const b = file.body
  if (!isObject(b) || !text(b.user) || !Array.isArray(b.projects) || !Array.isArray(b.files)) return null
  const projects = new Map<string, RawProject>()
  for (const e of b.projects) {
    if (!isObject(e)) continue
    const id = text(e.id)
    const name = text(e.name)
    // (What a copy says of writing is never used: a listing served from it says no write, F-451 LOW-1, service.ts isLean.)
    if (id && name) projects.set(id, { id, name, marketing: e.marketing === true, writable: e.writable === true, createdAt: iso(e.createdAt) })
  }
  const files: RawFile[] = []
  for (const f of b.files) {
    if (!isObject(f)) continue
    const id = text(f.id)
    if (!id) continue
    files.push({
      id,
      fileName: text(f.fileName) || id,
      fileKey: text(f.fileKey),
      fileUrl: text(f.fileUrl),
      fileType: text(f.fileType) || null,
      fileSize: num(f.fileSize),
      folder: text(f.folder).trim() || 'Files',
      groupId: text(f.groupId) || null,
      source: text(f.source),
      createdAt: iso(f.createdAt),
      updatedAt: iso(f.updatedAt),
      versions: num(f.versions),
    })
  }
  const groups = new Map<string, RawGroup[]>()
  if (isObject(b.groups)) {
    for (const [pid, arr] of Object.entries(b.groups)) {
      if (!Array.isArray(arr)) continue
      const list: RawGroup[] = []
      for (const e of arr) {
        if (!isObject(e)) continue
        const id = text(e.id)
        const name = text(e.name)
        if (id && name) list.push({ id, name, parentId: text(e.parentId) || null, createdAt: iso(e.createdAt) })
      }
      groups.set(pid, list)
    }
  }
  const org = text(b.org) || null
  // A time of the list in the future (a hand-edited or wrongly dated file) would keep the copy young for ever, and a young list skips the CRM's yes for bytes kept on this PC: it is taken as now (F-451 LOW-2).
  return { user: text(b.user), org, snapshot: { at: Math.min(file.at, nowMs), files, projects, org }, groups }
}

const NO: CrmRights = { open: true, upload: false, mkdir: false, rename: false, move: false, version: false }
const UNCATEGORISED = 'proj:none'

/** A name a person gives: no path parts, no control characters, not empty, not too long. */
export function badName(name: string): string | null {
  const n = name.trim()
  if (!n) return 'A name can not be empty.'
  if (n.length > 255) return 'A name is at most 255 characters.'
  if (n === '.' || n === '..') return 'That is not a name.'
  // eslint-disable-next-line no-control-regex
  if (/[\\/\u0000-\u001f\u007f]/.test(n)) return 'A name can not hold / or \\ or control characters.'
  return null
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** Drive's file id in a link the CRM stored, or null (a link to some other website, a .url file). */
function isDriveLink(url: string): boolean {
  return /^https:\/\/(drive|docs)\.google\.com\//i.test(url)
}

export function createCrmFiles(o: CrmFilesOptions): CrmFilesService {
  const now = o.now ?? Date.now
  const ttl = o.ttlMs ?? 10_000
  const gfetch = o.fetch ?? fetch
  // S6: the projects whose access was removed, kept next to the spool.
  const removedIndex = o.spoolDir ? createRemovedIndex({ file: path.join(path.dirname(o.spoolDir), 'crm-removed-projects.json'), now, log: o.log }) : null
  const driveApi = o.driveApi ?? 'https://www.googleapis.com/drive/v3'
  const driveUpload = o.driveUpload ?? 'https://www.googleapis.com/upload/drive/v3'
  // F-451 step 0: every CRM call of this service is counted by route (and a minute that held a lot of them says so in the log); the stage lines of reads and of the CRM's list go through the same bounded log.
  const speedLog = createBoundedLog(o.log, { now })
  const tally = createCallTally({ now, log: speedLog })
  const client = tally.wrap(o.client)

  const noMount: MountDriver = {
    status: async () => noDriveStatus(),
    start: async () => noMount.status(),
    stop: async () => noMount.status(),
  }
  const baseMount = o.mountDriver ?? noMount
  let spool: Spool | null = null

  // ---- talking to the CRM ----------------------------------------------------------------------------------------------

  /** A CRM answer that is not good, as the error the caller sees. The CRM's own words are kept short and carry no credential. */
  async function refusal(r: Response, what: string): Promise<CrmFilesError> {
    const e = await refusalOf(r, what)
    e.crm = r.status
    return e
  }
  async function refusalOf(r: Response, what: string): Promise<CrmFilesError> {
    let why = ''
    try {
      const b: unknown = await r.json()
      if (isObject(b)) why = text(b.error) || text(b.message)
    } catch {
      // no body
    }
    why = why.replace(/\s+/g, ' ').slice(0, 160)
    if (r.status === 401) return new CrmFilesError(409, 'crm-signin', CRM_FILES_REASONS.signedOut)
    if (r.status === 403) return new CrmFilesError(403, 'forbidden', `The CRM does not allow ${what}${why ? `: ${why}` : '.'}`)
    if (r.status === 404) return new CrmFilesError(404, 'notfound', `The CRM has no such ${what}.`)
    if (r.status === 409 || r.status === 422) return new CrmFilesError(409, 'conflict', `The CRM did not accept ${what}${why ? `: ${why}` : '.'}`)
    // F-371: 429 and 503 are the CRM asking to be asked less (the app waits: agent/claude/crm-cooldown.ts): said calmly, not as a refusal of this one thing.
    if (r.status === 429 || r.status === 503) return new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmBusy)
    if (r.status >= 500) return new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
    return new CrmFilesError(400, 'failed', `The CRM refused ${what} (${r.status})${why ? `: ${why}` : ''}.`)
  }

  async function call(method: string, sub: string, what: string, init?: { json?: unknown; signal?: AbortSignal }): Promise<Response> {
    let r: Response
    try {
      r = await client.request(method, sub, init)
    } catch (e) {
      if ((e as Error)?.name === 'CrmNotSignedIn') throw new CrmFilesError(409, 'crm-signin', CRM_FILES_REASONS.signedOut)
      throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
    }
    if (!r.ok) throw await refusal(r, what)
    return r
  }

  const getJson = async (sub: string, what: string): Promise<unknown> => (await call('GET', sub, what)).json().catch(() => null) as Promise<unknown>

  // ---- the listing, reused for a few seconds ---------------------------------------------------------------------------

  let snap: Snapshot | null = null
  /** o4fb7: changes whenever what this knows of the tree changes (a new listing of the CRM, or a change made here): see generation(). */
  let gen = 0
  let loading: Promise<Snapshot> | null = null
  /** F-372: the listings that failed in a row, when the next one may be asked for, and the failure to say again until then. */
  let listFailures = 0
  /** F-464: how many CRM calls the listing being tried (or the last one) made: 3, or 1 for a probe that failed (said in the log line of the failure). */
  let listingCalls = 3
  let listRetryAt = 0
  let listFailure: CrmFilesError | null = null
  /** Who was signed in when that listing failed ('out' when nobody): a sign-out or a sign-in ends the remembered failure. */
  let listFailureFor = ''
  const whoIsIn = () => {
    const s = client.session()
    return s.signedIn ? `in:${s.username ?? s.name ?? ''}` : 'out'
  }
  /** F-464: the last listing failed (for the account that is signed in now) and no listing has answered since: what asks the CRM about the Users folder waits too. */
  const listingDown = () => listFailures > 0 && listFailureFor === whoIsIn()
  let lastWrite: boolean | null = null
  let upload: { ok: boolean | null; at: number } = { ok: null, at: 0 }
  const groupCache = new Map<string, { at: number; groups: RawGroup[] }>()

  // ---- F-451 step 1: the copy of the CRM's list kept on disk (meta-copy.ts) ----------------------------------------------------------------------------------
  // `snap` stays what it always was: an answer of the CRM, fetched by this run. The copy is a SEPARATE thing, read from the disk at the start, and only the read and display paths use it (an open, a listing the
  // person looks at) when no list of the CRM is at hand yet; never the cloud folder's passes, the keep tree, the uploads, nor anything after a change made here (they need the CRM's own word: a pass that
  // removed placeholders because an older list lacks them would be wrong). A copy of another account, or of nobody, is never used.
  const meta = o.metaFile ? createMetaStore({ file: o.metaFile, now, log: o.log, delayMs: o.metaDelayMs, note: m => speedLog.note(m) }) : null
  let diskCopy: { user: string; org: string | null; snapshot: Snapshot; groups: Map<string, RawGroup[]> } | null = null
  const diskLoaded: Promise<void> | null = meta
    ? meta
        .read()
        .then(file => {
          diskCopy = file ? copyFromDisk(file, now()) : null
          if (diskCopy) speedLog.note(`crm copy: read from the disk (${diskCopy.snapshot.files.length} files in ${diskCopy.snapshot.projects.size} projects, listed ${Math.round((now() - diskCopy.snapshot.at) / 60_000)} min ago)`)
        })
        // F-451 LOW-3: a copy that cannot be read or used is no copy (a start is never held up or failed by it); the readers wait on this promise, so it must never reject.
        .catch((e: unknown) => {
          diskCopy = null
          o.log?.warn(`crm files: the copy of the CRM's list could not be used (${e instanceof Error ? e.message : String(e)})`)
        })
    : null
  /** The copy for the account that is signed in now, or null. */
  const copyNow = (): { snapshot: Snapshot; groups: Map<string, RawGroup[]> } | null => {
    if (!diskCopy) return null
    const who = whoIsIn()
    return who !== 'out' && diskCopy.user === who ? diskCopy : null
  }
  /** What is kept of the last list, when the next one is fetched or a folder list comes: written soon, once, if it changed (meta-copy.ts). */
  function saveCopy() {
    meta?.save(() => {
      const who = whoIsIn()
      if (!snap || who === 'out') return null
      const groups: Record<string, RawGroup[]> = {}
      // Sorted by id: the CRM may give its rows in another order next time, and that is not a change (meta-copy.ts writes only what changed).
      const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      for (const pid of [...groupCache.keys()].sort()) groups[pid] = [...groupCache.get(pid)!.groups].sort(byId)
      return {
        at: snap.at,
        body: { user: who, org: snap.org, projects: [...snap.projects.values()].sort(byId), files: [...snap.files].sort(byId), groups },
      }
    })
  }

  /** F-372: no failed listing is remembered: the next reader may ask the CRM for one. */
  function forgetListingFailure() {
    listFailures = 0
    listRetryAt = 0
    listFailure = null
  }

  /** F-451 step 1: after a change made here the copy of an older list is never served again (the next reader waits for the CRM's own list, as before). */
  function dropCopy() {
    diskCopy = null
  }

  function invalidate(project?: string) {
    snap = null
    dropCopy()
    gen++
    // F-372: a change made here means the CRM just answered: a listing may be asked for again at once.
    forgetListingFailure()
    if (project) groupCache.delete(project)
    else groupCache.clear()
  }

  /**
   * The CRM's list, as one reader may have it. `copyOk` (F-451 step 1: an open, a listing the person looks at) lets the reader have a list of ANY age when the CRM's is not at hand: the one this run fetched, or the
   * copy kept on the disk from the run before (for this account); then the CRM's own list is fetched behind. Nobody else (the folder's passes, the keep tree, the uploads) passes `copyOk`: they get the CRM's list or a
   * failure, exactly as before.
   */
  async function load(opts: { copyOk?: CopyOk; periodic?: boolean } = {}): Promise<Snapshot> {
    // F-464: a list read by pages costs a call for every 200 files: while it is read by pages a list is believed for PAGED_FRESH_MS at least (a person who changed something HERE has invalidate(): that one is read at once)
    if (snap && now() - snap.at < freshMs()) return snap
    const copyOk = opts.copyOk
    /** A list for a reader that may have one of any age when the CRM's is not at hand: this run's ('any' only), else the copy from the disk. */
    const anyList = async (): Promise<Snapshot | null> => {
      if (!copyOk) return null
      if (snap) return copyOk === 'any' ? snap : null
      await diskLoaded
      return copyNow()?.snapshot ?? null
    }
    // F-371: while the app is waiting out a 429 the listing is NOT asked for again, by anyone (this is what asked two or three calls for every reader, hundreds a minute): the last one is served, of any age, or
    if (crmCooldown.active()) {
      if (snap) return snap
      const any = await anyList()
      if (any) return any
      throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmBusy)
    }
    // F-372: after a listing that failed the CRM is not asked again for a while, by anyone. What readers get is what they got before, minus the calls: a listing not older than STALE_MS is served (as the refres
    // would have served it), anything older says the same failure again at once (F-451 step 1: but not to an open or a listing the person looks at, who have a list of any age).
    // The clock was set back (Agent 14): no wait is longer than the step just chosen (at its longest spread: listFailures was counted after it, so that is step listFailures - 1), so one further off than that is the clock's doing and has ended:
    // a clock set back minutes does not keep a 5 s step alive for ~305 s. A sign-out or a sign-in ends it too.
    if (listRetryAt - now() > listingWaitMs(listFailures - 1, 1) + LISTING_CLOCK_SLACK_MS || (listRetryAt > 0 && listFailureFor !== whoIsIn())) forgetListingFailure()
    if (listRetryAt > now()) {
      if (snap && ttl > 0 && now() - snap.at < STALE_MS) return snap
      const any = await anyList()
      if (any) return any
      throw listFailure ?? new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
    }
    // o4fb7: a listing a little older than `ttl` is answered at once and a fresh one is fetched behind it, so opening a folder never waits for the CRM's lists (0.3-0.7 s
    // each time the 10 s ran out); never one older than STALE_MS. A change made here (invalidate) still waits for the fresh one; ttl 0 (tests) always waits.
    if (snap && ttl > 0 && now() - snap.at < STALE_MS) {
      // F-451 step 3: a timer-driven pass (`periodic`) shares the fetch the other one made in the last PASS_SHARE_MS (see there); it is served this list, as it always was in this branch, and fetches behind only after that.
      if (!(opts.periodic === true && now() - snap.at < PASS_SHARE_MS)) void fetchSnapshot().catch(() => undefined)
      return snap
    }
    // F-451 step 1: an open or a listing the person looks at does not wait for the whole list when it has one of any age (an older one of this run, or the copy from the disk at a start): the CRM's own is fetched behind.
    if (copyOk && ttl > 0) {
      const any = await anyList()
      if (any) {
        void fetchSnapshot().catch(() => undefined)
        return any
      }
    }
    return fetchSnapshot()
  }

  // ---- F-464: the whole list of files, in one call or by pages -------------------------------------------------------------------------------------------------
  /** Until when (and for whom) 'auto' reads the list by pages. */
  let pagedUntil = 0
  let pagedFor = ''
  /** The calls the files part of the last listing made (1 for the one call). */
  let filesCalls = 1
  const listMode = (): ListMode => o.listMode?.() ?? 'auto'
  /** Reading by pages is on (a clock set back further than the wait itself is the clock's doing: it has ended). */
  const pagedNow = () => pagedUntil - now() > 0 && pagedUntil - now() <= PAGED_FOR_MS && pagedFor === whoIsIn()
  /** How long a list is believed before a reader fetches a fresh one behind it: `ttl`, and at least PAGED_FRESH_MS while the list is read by pages (ttl 0, the tests' way of always asking, stays 0). */
  const freshMs = () => (ttl > 0 && (listMode() === 'paged' || (listMode() === 'auto' && pagedNow())) ? Math.max(ttl, PAGED_FRESH_MS) : ttl)
  const pagedFor30 = () => {
    pagedUntil = now() + PAGED_FOR_MS
    pagedFor = whoIsIn()
  }
  /** The whole list failed in the way a list too big for the CRM's reply does: a 5xx (not 503: that is the CRM asking to be asked less, which the app waits out) or no answer at all. Not a sign-out, a refusal or a busy answer. */
  const wholeListFailed = (e: unknown) => e instanceof CrmFilesError && e.code === 'crm-down' && e.message === CRM_FILES_REASONS.crmDown

  /**
   * The CRM's list by pages, merged. Page 1 says how many files there are (`total`) and how many pages (`totalPages`); the rest come FILES_PAGES_AT_ONCE at a time. The CRM orders by createdAt only, so files made in one second can swap or
   * repeat across a page edge, and a file added during the walk moves every later page: so the merge is by id, and it counts as COMPLETE only when every page told the same total and the merged files are at least that many. Else the walk
   * is made once more into the same merge (what a walk missed, the other mostly has); still short, the listing FAILS: a list that lacks files is never used (the folder would take them for removed). Any page that fails fails the listing.
   */
  async function pagedFiles(): Promise<{ files: unknown[] }> {
    const rows = new Map<string, unknown>()
    for (let walk = 1; walk <= 2; walk++) {
      let total = -1
      let same = true
      let failed = false
      const take = (r: unknown): number => {
        const fl = isObject(r) && Array.isArray(r.files) ? r.files : null
        const pg = isObject(r) && isObject(r.pagination) ? r.pagination : null
        const t = pg ? num(pg.total) : null
        const tp = pg ? num(pg.totalPages) : null
        if (!fl || t === null || tp === null || t < 0 || tp < 0 || tp > FILES_MAX_PAGES) throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
        if (total < 0) total = t
        else if (total !== t) same = false
        for (const f of fl) if (isObject(f) && text(f.id)) rows.set(text(f.id), f)
        return tp
      }
      const ask = async (n: number) => {
        filesCalls++
        return getJson(`org/files?page=${n}&limit=${FILES_PAGE_LIMIT}`, 'the files')
      }
      const pages = take(await ask(1))
      let next = 2
      await Promise.all(
        Array.from({ length: Math.max(0, Math.min(FILES_PAGES_AT_ONCE, pages - 1)) }, async () => {
          while (!failed && next <= pages) {
            const n = next++
            try {
              take(await ask(n))
            } catch (e) {
              failed = true
              throw e
            }
          }
        }),
      )
      if (same && rows.size >= total) return { files: [...rows.values()] }
      speedLog.note(`crm list: by pages, walk ${walk} has ${rows.size} of ${total} files${same ? '' : ' (the total moved during the walk)'}${walk === 1 ? '; walking once more' : '; not used'}`)
    }
    throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
  }

  /** The files part of a listing: what org/files?all=true answers ({ files }), got in one call or by pages (see CrmFilesOptions.listMode). */
  async function listFiles(): Promise<unknown> {
    const mode = listMode()
    filesCalls = 0
    if (mode === 'paged') return pagedFiles()
    if (mode === 'auto' && pagedNow()) return pagedFiles()
    filesCalls = 1
    let whole: unknown
    try {
      whole = await getJson('org/files?all=true', 'the files')
    } catch (e) {
      if (mode !== 'auto' || !wholeListFailed(e)) throw e
      // too big for the CRM's reply (or the CRM is down: then the first page fails too and nothing is remembered): read it by pages in this same try, and go on doing so for a while
      const r = await pagedFiles()
      pagedFor30()
      speedLog.note(`crm list: the whole list failed (${(e as CrmFilesError).crm ?? 'no answer'}), so it is read by pages for ${PAGED_FOR_MS / 60_000} min`)
      return r
    }
    if (mode === 'auto') {
      const n = isObject(whole) && Array.isArray(whole.files) ? whole.files.length : 0
      if (n > PAGED_ABOVE_FILES) {
        pagedFor30()
        speedLog.note(`crm list: ${n} files in one call is near the CRM's reply limit, so the next lists are read by pages for ${PAGED_FOR_MS / 60_000} min`)
      }
    }
    return whole
  }

  function fetchSnapshot(): Promise<Snapshot> {
    loading ??= (async () => {
      const listStart = now()
      // F-451 step 1: the three calls go out TOGETHER (none needs another's answer: the grant only decides `writable`, applied once all have answered), so the wait is the slowest of them, not their sum (a CRM that
      // hangs cost 3 x 20 s before). What each answer means is as before, in the same order: a failed grant keeps the last answer (a sign-out stops the list), then the projects, then the files.
      const settle = <T>(p: Promise<T>) => p.then((v): { ok: true; v: T } => ({ ok: true, v }), (e: unknown): { ok: false; e: unknown } => ({ ok: false, e }))
      // F-464 (the CRM-load note): the try after a FAILED listing is a PROBE: ONE cheap call (the projects) goes first, and only when it answers does the rest go out (the access and the files, together, the way it always was). A CRM that is
      // down is asked 1 call a try instead of 3, and never for the heavy files?all=true; the first listing (nothing failed before) and every one after a good answer go out as before, all three at once. A probe that answers adds one round trip.
      const probing = listFailures > 0
      listingCalls = probing ? 1 : 3
      const probe = probing ? await settle(getJson('org/projects', 'the projects')) : null
      if (probe && !probe.ok) throw probe.e
      listingCalls = 3
      const [grant, projectsAnswer, filesAnswer] = await Promise.all([settle(getJson('org/hierarchy-access/me', 'your access')), probe ?? settle(getJson('org/projects', 'the projects')), settle(listFiles())])
      // Who may write at all (the CRM's hierarchy grant); a failed call keeps the last answer rather than turning everything read-only for one slow reply.
      let writeCapable = lastWrite ?? false
      if (grant.ok) {
        const a = grant.v
        if (isObject(a)) {
          writeCapable = a.isFullAccess === true || (a.canCreate === true && a.canUpdate === true)
          lastWrite = writeCapable
        }
      } else if (grant.e instanceof CrmFilesError && grant.e.code === 'crm-signin') throw grant.e
      if (!projectsAnswer.ok) throw projectsAnswer.e
      const pj = projectsAnswer.v
      const arr = Array.isArray(pj) ? pj : isObject(pj) && Array.isArray(pj.projects) ? pj.projects : null
      if (!arr) throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
      const projects = new Map<string, RawProject>()
      for (const e of arr) {
        if (!isObject(e) || e.canOpen === false) continue
        const id = text(e.id)
        const name = text(e.name)
        if (!id || !name) continue
        const at = text(e.accessType)
        const marketing = text(e.projectType ?? e.project_type).trim().toLowerCase() === 'marketing'
        projects.set(id, { id, name, marketing, writable: writeCapable && (at === 'manager' || at === 'hierarchy'), createdAt: iso(e.createdAt) })
      }
      if (!filesAnswer.ok) throw filesAnswer.e
      const fl = filesAnswer.v
      const list = isObject(fl) && Array.isArray(fl.files) ? fl.files : null
      if (!list) throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
      const files: RawFile[] = []
      for (const f of list) {
        if (!isObject(f) || f.isDisabled === true) continue
        const id = text(f.id)
        if (!id) continue
        const source = text(f.source)
        const pid = source.startsWith('project:') ? source.slice('project:'.length) : ''
        // A file tied to a project the person can not open is not shown, whatever its category.
        if (pid && !projects.has(pid)) continue
        files.push({
          id,
          fileName: text(f.fileName) || text(f.fileKey).split('/').pop() || id,
          fileKey: text(f.fileKey),
          fileUrl: text(f.fileUrl),
          fileType: text(f.fileType) || null,
          fileSize: num(f.fileSize),
          folder: text(f.folder).trim() || 'Files',
          groupId: text(f.groupId) || null,
          source,
          createdAt: iso(f.createdAt),
          updatedAt: iso(f.updatedAt) ?? iso(f.modifiedAt),
          versions: num(f.versionCount) ?? num(f.currentVersion),
        })
      }
      const s: Snapshot = { at: now(), files, projects, org: snap?.org ?? null }
      // S6: a project the CRM used to list and no longer does (twice, 30 s apart) has its access removed; one that is listed again is back, and its refused saves say so.
      for (const pid of removedIndex?.observe([...projects.values()].map(p => ({ id: p.id, name: p.name }))).returned ?? []) spool?.noteProject(pid, 'Access to this project came back. It is kept here and was not sent by itself: press Try again to send it.')
      snap = s
      // F-451 step 1: the copy of the list is now this one (the folder lists of the copy stay), and is kept on the disk soon.
      const who = whoIsIn()
      if (who !== 'out') diskCopy = { user: who, org: s.org, snapshot: s, groups: diskCopy?.user === who ? diskCopy.groups : new Map() }
      saveCopy()
      gen++
      speedLog.note(`crm list: ${files.length} files in ${projects.size} projects, ${2 + filesCalls} calls${filesCalls > 1 ? ' (files by pages)' : ''}, ${Math.max(0, now() - listStart)} ms`)
      warmSizes(s)
      return s
    })()
      .then(
        s => {
          if (listFailures > 0) speedLog.note(`crm list: came back after ${listFailures} failed try(s)`)
          forgetListingFailure()
          return s
        },
        (e: unknown) => {
          // Not being signed in is not waited on (signing in again must work at once); anything else the CRM or the line answered is.
          if (e instanceof CrmFilesError && e.code === 'crm-signin') {
            forgetListingFailure()
          } else {
            listFailure = e instanceof CrmFilesError ? e : new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
            listFailureFor = whoIsIn()
            listRetryAt = now() + listingWaitMs(listFailures, (o.random ?? Math.random)())
            listFailures += 1
            speedLog.note(`crm list: failed (${listFailure.status} ${listFailure.code}), try ${listFailures}; not asked again for ${Math.round((listRetryAt - now()) / 1000)} s (what was listed before is served until then${snap ? '' : ': there is none, so reads fail'})${listingCalls === 1 ? ' [1 call]' : ''}`)
          }
          throw e
        },
      )
      .finally(() => (loading = null))
    return loading
  }

  /** F-451 step 1: the folder lists being fetched now (one fetch per project, however many ask). */
  const groupFetching = new Map<string, Promise<RawGroup[]>>()
  /**
   * The folder list of a project. `copyOk` (an open's or a display's reader): one of any age is served at once (this run's, or the one in the copy from the disk) and a fresh one is fetched behind;
   * nobody else gets a stale one (the folder's passes and the keep tree need the CRM's own word, as before).
   */
  async function groupsOf(pid: string, copyOk?: CopyOk): Promise<RawGroup[]> {
    const hit = groupCache.get(pid)
    if (hit && now() - hit.at < 60_000) return hit.groups
    if (copyOk && ttl > 0) {
      if (!hit) await diskLoaded
      const stale = hit ? (copyOk === 'any' ? hit.groups : undefined) : copyNow()?.groups.get(pid)
      if (stale) {
        void fetchGroups(pid).catch(() => undefined)
        return stale
      }
    }
    return fetchGroups(pid)
  }
  function fetchGroups(pid: string): Promise<RawGroup[]> {
    let running = groupFetching.get(pid)
    if (!running) {
      running = fetchGroupsNow(pid).finally(() => groupFetching.delete(pid))
      groupFetching.set(pid, running)
    }
    return running
  }
  async function fetchGroupsNow(pid: string): Promise<RawGroup[]> {
    const g = await getJson(`org/file-groups?projectId=${encodeURIComponent(pid)}`, 'the folders of this project')
    const arr = Array.isArray(g) ? g : isObject(g) && Array.isArray(g.groups) ? g.groups : null
    if (!arr) throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
    const groups: RawGroup[] = []
    for (const e of arr) {
      if (!isObject(e) || e.isDisabled === true) continue
      const id = text(e.id)
      const name = text(e.name)
      if (id && name) groups.push({ id, name, parentId: text(e.parentId) || null, createdAt: iso(e.createdAt) })
    }
    groupCache.set(pid, { at: now(), groups })
    saveCopy()
    return groups
  }

  // F-451 step 1b: the keep tree (pinTree) looked at every project's folders once a minute, 586 calls a minute for 585 projects (proof-calls.mjs). Now only the projects that have something kept in
  // them are asked, 8 at once, and the answer of the last 5 minutes is used without asking; one of the last 10 minutes is used at once and renewed behind; an older one is waited for.
  const KEEP_AT_ONCE = 8
  const KEEP_GROUPS_FRESH_MS = 5 * 60_000
  const KEEP_GROUPS_MAX_AGE_MS = 10 * 60_000
  async function groupsForKeep(pid: string): Promise<RawGroup[]> {
    if (ttl <= 0) return groupsOf(pid) // no caching asked for (tests): as before
    const hit = groupCache.get(pid)
    if (hit) {
      const age = now() - hit.at
      if (age < KEEP_GROUPS_FRESH_MS) return hit.groups
      if (age < KEEP_GROUPS_MAX_AGE_MS) {
        void fetchGroups(pid).catch(() => undefined)
        return hit.groups
      }
    }
    return fetchGroups(pid)
  }

  /** Whether this person may upload at all: the CRM answers 403 to the token request of someone who may not. A failed call keeps the last answer. */
  async function mayUpload(): Promise<boolean> {
    if (upload.ok !== null && now() - upload.at < 60_000) return upload.ok
    // F-371: not asked while the app waits out a 429 (every listing asked it): the last answer stands.
    if (crmCooldown.active()) return upload.ok === true
    try {
      await driveToken()
      upload = { ok: true, at: now() }
    } catch (e) {
      if (e instanceof CrmFilesError && e.code === 'forbidden') upload = { ok: false, at: now() }
      else if (upload.ok === null) upload = { ok: false, at: now() - 50_000 }
    }
    return upload.ok === true
  }

  // ---- F-408: the Users folder (users-space.ts) ---------------------------------------------------------------------------
  async function askCrm(method: string, sub: string): Promise<{ status: number; json: unknown }> {
    let r: Response
    try {
      r = await client.request(method, sub)
    } catch (e) {
      if ((e as Error)?.name === 'CrmNotSignedIn') throw new CrmFilesError(409, 'crm-signin', CRM_FILES_REASONS.signedOut)
      throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
    }
    const json: unknown = await r.json().catch(() => null)
    return { status: r.status, json }
  }
  const users = createUsersSpace({
    now,
    ttlMs: ttl,
    call,
    ask: askCrm,
    who: () => whoIsIn(),
    session: () => client.session(),
    mayUpload,
    enabled: () => o.usersFolder?.() ?? false,
    // F-464: a listing that failed and is being waited on holds the Users folder's looks too (see UsersCtx.listingDown)
    coolingDown: () => crmCooldown.active() || listingDown(),
    listingDown,
    changed: () => {
      gen++
    },
    error: (status, code, message) => new CrmFilesError(status, code, message),
    badName,
    sameName,
  })
  /** F-408: a NEW personal file is shared the way the CRM's own pages share every file (open, the default), or not at all (locked). */
  const usersShare = () => (o.usersFiles?.() ?? 'open') !== 'locked'

  // ---- the tree --------------------------------------------------------------------------------------------------------

  const catId = (tag: string) => `cat:${tag}`
  const projId = (pid: string) => `proj:${pid}`
  const grpId = (pid: string, gid: string) => `grp:${pid}:${gid}`
  const fileId = (id: string) => `file:${id}`

  const ROOT: CrmNode = { id: 'root', kind: 'root', name: 'CRM files', parentId: null, isFolder: true, rights: NO }

  // ocbbf (Web, 12 Nov, v2): about half the CRM's files have no size on record (an old bulk import: fileSize null). Their size is read as Google Drive's METADATA
  // (files.get fields=size, with the CRM's own Drive token, as the >100 MB download already does), never as bytes: the CRM's /raw ignores a Range and fetches the
  // whole file first (sam-crm-be fileController serveFileRaw). Lazy: only for the folder being listed, at most 3 asks at once, cached per file id and fileKey,
  // a failed ask is not repeated for 10 minutes. No Drive link, no token, or no answer: the size stays unknown (no size is shown, never 0 bytes from us).
  const driveSizes = new Map<string, { key: string; size: number }>()
  const driveSizeMiss = new Map<string, { key: string; at: number }>()
  const SIZE_AT_ONCE = 8
  const SIZE_MISS_MS = 10 * 60 * 1000
  let sizeSlots = 0
  const sizeWaiting: (() => void)[] = []
  const sizing = new Map<string, Promise<void>>()
  const sizeOf = (f: RawFile): number | null => {
    if (f.fileSize !== null) return f.fileSize
    const hit = driveSizes.get(f.id)
    return hit && hit.key === f.fileKey ? hit.size : null
  }
  /** Google's metadata for one Drive file: its size, or null. Only fields=size is asked (never alt=media: no bytes are read). */
  async function driveSizeOf(driveId: string): Promise<number | null> {
    if (!tokenMayGoTo(`${driveApi}/`)) return null
    const t = await driveToken()
    const res = await gfetch(`${driveApi}/files/${encodeURIComponent(driveId)}?fields=size&supportsAllDrives=true`, { headers: { authorization: `Bearer ${t.accessToken}` } })
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return null
    }
    const j = (await res.json().catch(() => null)) as { size?: unknown } | null
    const size = Number(j?.size)
    return j !== null && j.size !== undefined && Number.isSafeInteger(size) && size >= 0 ? size : null
  }
  function sizeAsk(f: RawFile): Promise<void> {
    const running = sizing.get(f.id)
    if (running) return running
    const miss = driveSizeMiss.get(f.id)
    if (miss && miss.key === f.fileKey && now() - miss.at < SIZE_MISS_MS) return Promise.resolve()
    const driveId = driveIdOf(f.fileUrl)
    if (!driveId) return Promise.resolve()
    const run = (async () => {
      while (sizeSlots >= SIZE_AT_ONCE) await new Promise<void>(r => sizeWaiting.push(r))
      sizeSlots++
      try {
        const size = await driveSizeOf(driveId)
        if (size === null) driveSizeMiss.set(f.id, { key: f.fileKey, at: now() })
        else {
          driveSizes.set(f.id, { key: f.fileKey, size })
          saveSizes()
        }
      } catch {
        driveSizeMiss.set(f.id, { key: f.fileKey, at: now() })
      } finally {
        sizeSlots--
        sizeWaiting.shift()?.()
      }
    })().finally(() => sizing.delete(f.id))
    sizing.set(f.id, run)
    return run
  }
  // o4fb7: the sizes learned are kept on disk (o.sizesFile), so a restart does not ask Google for them all again; and each time the CRM's list comes in, the sizes still unknown
  // are learned in the background, one at a time, so a folder seldom waits for them when it is opened. Neither without a sizes file (tests).
  if (o.sizesFile) {
    try {
      const j = JSON.parse(readFileSync(o.sizesFile, 'utf8')) as Record<string, { key?: unknown; size?: unknown }>
      for (const [id, v] of Object.entries(j)) if (v && typeof v.key === 'string' && typeof v.size === 'number' && Number.isSafeInteger(v.size) && v.size >= 0) driveSizes.set(id, { key: v.key, size: v.size })
    } catch {
      // none yet
    }
  }
  let sizesSaving: ReturnType<typeof setTimeout> | null = null
  function saveSizes() {
    if (!o.sizesFile || sizesSaving) return
    sizesSaving = setTimeout(() => {
      sizesSaving = null
      try {
        writeAtomic(o.sizesFile!, JSON.stringify(Object.fromEntries(driveSizes)), 0o600)
      } catch (e) {
        o.log?.warn(`crm files: the learned sizes could not be kept (${e instanceof Error ? e.message : String(e)})`)
      }
    }, 2_000)
    sizesSaving.unref?.()
  }
  let warming = false
  function warmSizes(s: Snapshot) {
    if (!o.sizesFile || warming) return
    const todo = s.files.filter(f => sizeOf(f) === null && driveIdOf(f.fileUrl) !== null)
    if (todo.length === 0) return
    warming = true
    void (async () => {
      try {
        // F-451 step 1b: SIZE_AT_ONCE asks at a time (they were one after the other, though the limit above is 8).
        await mapLimit(todo, SIZE_AT_ONCE, f => sizeAsk(f))
      } finally {
        warming = false
      }
    })()
  }

  /** Asks for the sizes of the files of one folder that have none on record: waits for them at most `budgetMs`; the rest go on in the background (the next listing has them). */
  async function learnSizes(files: RawFile[], budgetMs = 1500): Promise<void> {
    const todo = files.filter(f => sizeOf(f) === null)
    if (todo.length === 0) return
    const all = Promise.all(todo.map(f => sizeAsk(f)))
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([all, new Promise<void>(r => { timer = setTimeout(r, budgetMs) })])
    clearTimeout(timer)
  }

  function fileNode(f: RawFile, parentId: string, writable: boolean, mayUp: boolean): CrmNode {
    const size = sizeOf(f)
    return {
      id: fileId(f.id),
      kind: 'file',
      name: f.fileName,
      parentId,
      isFolder: false,
      ...(size !== null ? { size } : {}),
      ...(f.fileType ? { type: f.fileType } : {}),
      ...(f.createdAt ? { createdAt: f.createdAt } : {}),
      ...((f.updatedAt ?? f.createdAt) ? { modifiedAt: (f.updatedAt ?? f.createdAt) as string } : {}),
      ...(f.versions !== null ? { versions: f.versions } : {}),
      rights: { open: true, upload: false, mkdir: false, rename: writable, move: writable, version: writable && mayUp && isDriveLink(f.fileUrl) },
    }
  }

  // ---- oe692: the Marketing Projects folder ---------------------------------------------------------------------------------
  /**
   * Whether the folder is on. o4fb7 (15 Nov 2026): looked at ONCE per stretch of code, not once per file. A listing asks it for every CRM file: the top folder asked twice per file,
   * 6000 checks of the setting file on disk for 3000 files. The Server's top listing took 0.32-0.38 s when warm, against 4 ms for a small category; 6000 such checks took 75 ms
   * in a quiet process alone. The value is read again after any wait (the next microtask), so a changed setting still applies to the next listing at once.
   */
  let marketingNow: boolean | null = null
  const marketingOn = (): boolean => {
    if (marketingNow === null) {
      marketingNow = o.marketingFolder?.() ?? true
      queueMicrotask(() => {
        marketingNow = null
      })
    }
    return marketingNow
  }
  /** The top folder a project sits in on the drive: "Marketing Projects" for a marketing project (while that folder is on), else "projects". */
  const homeOf = (p: RawProject): { id: string; name: string } => (p.marketing && marketingOn() ? { id: MARKETING_ID, name: MARKETING_FOLDER } : { id: catId('projects'), name: 'projects' })
  /** A CRM category (a file's `folder` tag) with the folder's own name, in any case, is shown inside it rather than as a second top folder of the same name. */
  const isMarketingTag = (tag: string): boolean => marketingOn() && tag.toLowerCase() === MARKETING_FOLDER.toLowerCase()
  /** The node a category's files sit in. */
  const catOf = (tag: string): string => (isMarketingTag(tag) ? MARKETING_ID : catId(tag))

  function projectNode(p: RawProject, count: number, mayUp: boolean): CrmNode {
    return {
      id: projId(p.id),
      kind: 'project',
      name: p.name,
      parentId: homeOf(p).id,
      isFolder: true,
      ...(p.createdAt ? { createdAt: p.createdAt } : {}),
      childCount: count,
      rights: { ...NO, upload: p.writable && mayUp, mkdir: p.writable },
    }
  }

  function groupNode(p: RawProject, g: RawGroup, parent: string, count: number, mayUp: boolean): CrmNode {
    return {
      id: grpId(p.id, g.id),
      kind: 'group',
      name: g.name,
      parentId: parent,
      isFolder: true,
      ...(g.createdAt ? { createdAt: g.createdAt } : {}),
      childCount: count,
      rights: { ...NO, upload: p.writable && mayUp, mkdir: p.writable, rename: p.writable },
    }
  }

  const byName = (a: CrmNode, b: CrmNode) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.id.localeCompare(b.id)

  const pidOf = (f: RawFile) => (f.source.startsWith('project:') ? f.source.slice('project:'.length) : '')

  /** Where a file sits inside the projects category: its group (when that group is one of the project's), else the project, else Uncategorised. */
  function placeOf(f: RawFile, groups: Map<string, RawGroup[]>): { parent: string; pid: string | null } {
    const pid = pidOf(f)
    if (f.folder !== 'projects') return { parent: catOf(f.folder), pid: null }
    if (!pid) return { parent: UNCATEGORISED, pid: null }
    const g = f.groupId ? groups.get(pid)?.find(x => x.id === f.groupId) : undefined
    return { parent: g ? grpId(pid, g.id) : projId(pid), pid }
  }

  // ---- S6: the "Access removed" folder: one folder per project the CRM stopped listing, holding what is still on this PC for it (saves that never reached the CRM) and a README. Read only.
  const GONE_ROOT = 'gone:root'
  const GONE_NAME = 'Access removed'
  const readmeText = (name: string) =>
    `Access to the project "${name}" was removed in the CRM (the CRM no longer lists it for your account).\r\n\r\nThis folder holds what is still on this PC for it: saves made through the drive that never reached the CRM. Nothing here is deleted.\r\n\r\nOn the CRM files page, Dismiss forgets this folder (the saves stay kept on this PC). If access comes back, the project returns to its place and these saves are offered again: you press Try again to send them.\r\n`
  const keptFor = (pid: string): CrmSpoolEntry[] => spool?.forProject(pid) ?? []
  const goneRootNode = (n: number): CrmNode => ({ id: GONE_ROOT, kind: 'category', name: GONE_NAME, parentId: 'root', isFolder: true, childCount: n, rights: NO })
  const goneIso = (ms: number) => new Date(ms).toISOString()
  const readmeNode = (p: RemovedProject): CrmNode => ({ id: `gone:readme:${p.id}`, kind: 'file', name: 'README.txt', parentId: `gone:${p.id}`, isFolder: false, size: Buffer.byteLength(readmeText(p.name)), type: 'text/plain', createdAt: goneIso(p.since), modifiedAt: goneIso(p.since), versions: 1, rights: NO })
  const keptNode = (e: CrmSpoolEntry, pid: string): CrmNode => ({ id: `kept:${e.id}`, kind: 'file', name: e.name, parentId: `gone:${pid}`, isFolder: false, size: e.size, type: 'application/octet-stream', createdAt: e.since, modifiedAt: e.since, versions: 1, rights: NO })

  // ocbbf: the copies kept on this PC for a project whose access was removed (pins-host.ts), listed beside its saves; read in place from the copy.
  const keptPinsFor = (pid: string): { id: string; name: string; cachePath: string; size: number }[] => o.pins?.()?.keptFor(pid) ?? []
  const keptPinNode = (k: { id: string; name: string; size: number }, pid: string, since: number): CrmNode => ({ id: `kept:pin:${k.id}`, kind: 'file', name: k.name, parentId: `gone:${pid}`, isFolder: false, size: k.size, type: 'application/octet-stream', createdAt: goneIso(since), modifiedAt: goneIso(since), versions: 1, rights: NO })

  async function goneChildren(id: string): Promise<{ node: CrmNode; children: CrmNode[]; path: { id: string; name: string }[] }> {
    const gone = removedIndex?.list() ?? []
    const crumbs = [{ id: 'root', name: ROOT.name }, { id: GONE_ROOT, name: GONE_NAME }]
    if (id === GONE_ROOT) {
      if (gone.length === 0) throw new CrmFilesError(404, 'notfound', 'There is no such folder.')
      const kids = gone.map((p): CrmNode => ({ id: `gone:${p.id}`, kind: 'project', name: p.name, parentId: GONE_ROOT, isFolder: true, childCount: 1 + keptFor(p.id).length + keptPinsFor(p.id).length, createdAt: goneIso(p.since), rights: NO }))
      return { node: goneRootNode(kids.length), children: kids.sort(byName), path: crumbs.slice(0, 2) }
    }
    if (id.startsWith('gone:readme:') || id.startsWith('kept:')) throw new CrmFilesError(400, 'failed', 'That is a file, not a folder.')
    const pid = id.slice('gone:'.length)
    const p = gone.find(x => x.id === pid)
    if (!p) throw new CrmFilesError(404, 'notfound', 'That project is not in the Access removed folder.')
    const kids = [readmeNode(p), ...keptFor(pid).map(e => keptNode(e, pid)), ...keptPinsFor(pid).map(k => keptPinNode(k, pid, p.since))]
    const node: CrmNode = { id, kind: 'project', name: p.name, parentId: GONE_ROOT, isFolder: true, childCount: kids.length, createdAt: goneIso(p.since), rights: NO }
    return { node, children: kids.sort(byName), path: [...crumbs, { id, name: p.name }] }
  }

  /** A file of the Access removed folder: its node and where its bytes are. */
  function goneFile(id: string): { node: CrmNode; bytes?: Buffer; path?: string } | null {
    if (id.startsWith('gone:readme:')) {
      const p = (removedIndex?.list() ?? []).find(x => x.id === id.slice('gone:readme:'.length))
      return p ? { node: readmeNode(p), bytes: Buffer.from(readmeText(p.name), 'utf8') } : null
    }
    if (id.startsWith('kept:pin:')) {
      for (const p of removedIndex?.list() ?? []) {
        const k = keptPinsFor(p.id).find(x => `kept:pin:${x.id}` === id)
        if (k) return { node: keptPinNode(k, p.id, p.since), path: k.cachePath }
      }
      return null
    }
    if (id.startsWith('kept:')) {
      for (const p of removedIndex?.list() ?? []) {
        const e = keptFor(p.id).find(x => `kept:${x.id}` === id)
        const f = e ? spool?.fileOf(e.id) : null
        if (e && f) return { node: keptNode(e, p.id), path: f.path }
      }
    }
    return null
  }

  // ocbbf: the folders a node sits in, from its parent up (a group, then its groups, then the project); what "Keep on this PC" inherits from.
  async function chainOf(parentId: string | null): Promise<string[]> {
    const out: string[] = []
    let cur: string | null = parentId
    while (cur && cur.startsWith('grp:')) {
      const [, pid, gid] = cur.split(':')
      out.push(cur)
      const g = (await groupsOf(pid)).find(x => x.id === gid)
      cur = g ? (g.parentId ? grpId(pid, g.parentId) : projId(pid)) : null
    }
    if (cur && cur.startsWith('proj:')) out.push(cur)
    return out
  }

  /** ocbbf: the "Keep on this PC" mark of each project, group and file in a listing (none for categories, the Access removed folder and the drive's own rows). */
  async function withPins(r: { node: CrmNode; children: CrmNode[]; path: { id: string; name: string }[] }) {
    const keep = o.pins?.() ?? null
    if (!keep) return r
    const chains = new Map<string, string[]>()
    for (const n of [r.node, ...r.children]) {
      if (!n.parentId || !/^(file|proj|grp):/.test(n.id)) continue
      if (!chains.has(n.parentId)) chains.set(n.parentId, await chainOf(n.parentId))
      const mark: CrmPinMark | null = keep.markOf(n.id, chains.get(n.parentId)!)
      if (mark) n.pin = mark
    }
    return r
  }

  /** ocbbf: the whole accessible tree for the copies (every project, group and Uncategorised as a folder; every file with its version and size). */
  async function pinTree(opt?: { pinned?: readonly string[]; periodic?: boolean }): Promise<PinItem[]> {
    const s = await load({ periodic: opt?.periodic === true })
    const items: PinItem[] = [{ id: UNCATEGORISED, kind: 'folder', parentId: null, name: 'Uncategorised' }]
    // The projects whose folders matter: where a project or a group is kept. A kept file or a kept category needs no folder list (the file sits in its project; the project is its own ancestor of record).
    let need: Set<string> | null = null
    if (opt?.pinned) {
      need = new Set<string>()
      for (const id of opt.pinned) {
        if (id.startsWith('proj:')) need.add(id.slice('proj:'.length))
        else if (id.startsWith('grp:')) need.add(id.split(':')[1] ?? '')
      }
    }
    const asked = [...s.projects.values()].filter(p => need === null || need.has(p.id))
    const lists = await mapLimit(asked, KEEP_AT_ONCE, p => groupsForKeep(p.id))
    const gmap = new Map<string, RawGroup[]>()
    asked.forEach((p, i) => gmap.set(p.id, lists[i]))
    for (const p of s.projects.values()) {
      items.push({ id: projId(p.id), kind: 'folder', parentId: null, name: p.name })
      for (const g of gmap.get(p.id) ?? []) items.push({ id: grpId(p.id, g.id), kind: 'folder', parentId: g.parentId ? grpId(p.id, g.parentId) : projId(p.id), name: g.name })
    }
    for (const f of s.files) {
      const size = sizeOf(f)
      const modifiedAt = f.updatedAt ?? f.createdAt
      items.push({ id: fileId(f.id), kind: 'file', parentId: placeOf(f, gmap).parent, name: f.fileName, size, version: versionToken({ fileKey: f.fileKey, modifiedAt, size, versions: f.versions }) })
    }
    return items
  }

  /** oe86a: the drive laid out for the synced folder (see the interface). */
  async function syncTree(needGroups: ReadonlySet<string> = new Set(), opt?: { periodic?: boolean }): Promise<SyncNode[]> {
    const s = await load({ periodic: opt?.periodic === true })
    const mayUp = [...s.projects.values()].some(p => p.writable) ? await mayUpload() : false
    const out: SyncNode[] = []
    const tags = new Set<string>(['projects'])
    for (const f of s.files) if (!isMarketingTag(f.folder)) tags.add(f.folder)
    for (const t of tags) out.push({ id: catId(t), kind: 'category', name: t, parentId: 'root', isFolder: true, rights: NO })
    if (marketingOn()) out.push({ id: MARKETING_ID, kind: 'category', name: MARKETING_FOLDER, parentId: 'root', isFolder: true, rights: NO })
    if (s.files.some(f => f.folder === 'projects' && !pidOf(f))) out.push({ id: UNCATEGORISED, kind: 'project', name: 'Uncategorised', parentId: catId('projects'), isFolder: true, rights: NO })
    // A project's groups: only where a file sits in one, or the PC asks (a folder made there).
    const want = new Set<string>()
    for (const pid of needGroups) want.add(pid.startsWith('proj:') ? pid.slice(5) : pid)
    for (const f of s.files) if (f.folder === 'projects' && f.groupId) want.add(pidOf(f))
    const gmap = new Map<string, RawGroup[]>()
    for (const p of s.projects.values()) {
      out.push(projectNode(p, 0, mayUp))
      if (!want.has(p.id)) continue
      // The synced folder looks every minute: a project's folders as known in the last few minutes will do (a folder made here clears its project's at once).
      const hit = groupCache.get(p.id)
      const groups = hit && now() - hit.at < SYNC_GROUPS_MAX_AGE_MS ? hit.groups : await groupsOf(p.id)
      gmap.set(p.id, groups)
      // As the drive lists them: a group whose parent is not among the project's sits at the project's top.
      for (const g of groups) out.push(groupNode(p, g, g.parentId && groups.some(x => x.id === g.parentId) ? grpId(p.id, g.parentId) : projId(p.id), 0, mayUp))
    }
    for (const f of s.files) {
      const { parent, pid } = placeOf(f, gmap)
      const p = pid ? s.projects.get(pid) : undefined
      if (pid && !p) continue // a project this person may not open: not on the drive
      const size = sizeOf(f)
      out.push({ ...fileNode(f, parent, p?.writable ?? false, mayUp), version: versionToken({ fileKey: f.fileKey, modifiedAt: f.updatedAt ?? f.createdAt, size, versions: f.versions }) })
    }
    return out
  }

  /** F-426: the Users folder for the cloud folder (see the interface). syncTree above is not touched: "This PC's folder" never gets Users. */
  async function usersTree(opt?: UsersTreeOptions): Promise<UsersCloudTree> {
    let t: UsersTree
    try {
      t = await users.tree(opt)
    } catch {
      return { state: 'unknown', nodes: [], listed: [], held: [], more: false }
    }
    const nodes: SyncNode[] = []
    const unsized: RawFile[] = []
    for (const { node, raw } of t.items) {
      if (!raw) {
        nodes.push(node)
        continue
      }
      const size = sizeOf(raw)
      if (size === null && driveIdOf(raw.fileUrl) !== null) unsized.push(raw)
      nodes.push({ ...node, ...(size !== null ? { size } : {}), version: versionToken({ fileKey: raw.fileKey, modifiedAt: raw.updatedAt ?? raw.createdAt, size, versions: raw.versions }) })
    }
    // a size the CRM has not said is learned from Google Drive in the background (as the main listing's): such a file is placed once it is known
    if (unsized.length) void learnSizes(unsized, 0).catch(() => undefined)
    return { state: t.state, nodes, listed: t.listed, held: t.held, more: t.more }
  }

  /**
   * F-451 LOW-1: a listing served from the copy on the disk, or from a list older than STALE_MS (a reader that passed `copyOk`), says NO WRITE: no project writable and no upload, so a create or an upload
   * (winfsp-crm.ts, the page) is never started on a list the CRM has not vouched for lately. The writes themselves load the CRM's own list (no `copyOk`), as before.
   */
  const isLean = (s: Snapshot, copyOk: CopyOk | undefined): boolean => !!copyOk && (s !== snap || now() - s.at >= STALE_MS) // (the age: load() serves a list of this run only up to STALE_MS; kept in case a reader ever gets an older one)
  const withoutWrite = (s: Snapshot): Snapshot => (![...s.projects.values()].some(p => p.writable) ? s : { ...s, projects: new Map([...s.projects].map(([id, p]) => [id, p.writable ? { ...p, writable: false } : p])) })

  async function childrenOf(id: string, copyOk?: CopyOk): Promise<{ node: CrmNode; children: CrmNode[]; path: { id: string; name: string }[] }> {
    if (id.startsWith('gone:') || id.startsWith('kept:')) return goneChildren(id)
    // F-408: the Users folder and everything in it (users-space.ts); asked of the CRM only where the CRM has the personal spaces.
    if (users.owns(id)) return users.children(id)
    const fresh = await load({ copyOk })
    const lean = isLean(fresh, copyOk)
    const s = lean ? withoutWrite(fresh) : fresh
    const mayUp = s.projects.size > 0 && [...s.projects.values()].some(p => p.writable) ? await mayUpload() : false
    const crumbs: { id: string; name: string }[] = [{ id: 'root', name: ROOT.name }]

    // oe692: the projects of each top folder ("projects", "Marketing Projects"), and the files of a category shown inside Marketing Projects.
    const homed = (home: string) => [...s.projects.values()].filter(p => homeOf(p).id === home)
    const marketingFiles = () => s.files.filter(f => isMarketingTag(f.folder))

    if (id === 'root') {
      const tags = new Set<string>(['projects'])
      for (const f of s.files) if (!isMarketingTag(f.folder)) tags.add(f.folder)
      const kids = [...tags].map((t): CrmNode => ({
        id: catId(t),
        kind: 'category',
        name: t,
        parentId: 'root',
        isFolder: true,
        childCount: t === 'projects' ? homed(catId('projects')).length + (s.files.some(f => f.folder === 'projects' && !pidOf(f)) ? 1 : 0) : s.files.filter(f => f.folder === t).length,
        rights: NO,
      }))
      // oe692: always there while it is on, even with nothing in it yet.
      if (marketingOn()) kids.push({ id: MARKETING_ID, kind: 'category', name: MARKETING_FOLDER, parentId: 'root', isFolder: true, childCount: homed(MARKETING_ID).length + marketingFiles().length, rights: NO })
      // F-408: "Users", beside the others, only while it is on and the CRM has the personal spaces.
      const usersEntry = await users.rootEntry()
      if (usersEntry) kids.push(usersEntry)
      const gone = removedIndex?.list() ?? []
      if (gone.length > 0) kids.push(goneRootNode(gone.length))
      return { node: { ...ROOT, childCount: kids.length }, children: kids.sort(byName), path: crumbs }
    }

    const [kind, ...rest] = id.split(':')
    if (kind === 'cat') {
      const tag = rest.join(':')
      const counts = () => {
        const n = new Map<string, number>()
        for (const f of s.files) {
          const pid = f.folder === 'projects' ? pidOf(f) : ''
          if (pid) n.set(pid, (n.get(pid) ?? 0) + 1)
        }
        return n
      }
      if (tag === 'projects') {
        const n = counts()
        const loose = s.files.filter(f => f.folder === 'projects' && !pidOf(f)).length
        const kids = homed(catId('projects')).map(p => projectNode(p, n.get(p.id) ?? 0, mayUp))
        if (loose > 0) kids.push({ id: UNCATEGORISED, kind: 'project', name: 'Uncategorised', parentId: catId('projects'), isFolder: true, childCount: loose, rights: NO })
        const node: CrmNode = { id, kind: 'category', name: 'projects', parentId: 'root', isFolder: true, childCount: kids.length, rights: NO }
        return { node, children: kids.sort(byName), path: [...crumbs, { id, name: 'projects' }] }
      }
      if (isMarketingTag(tag)) {
        // oe692: the CRM's marketing projects, and the files of a CRM category of the same name. Read only at this level (no upload, no new folder, no rename, no move):
        // new projects are made in the CRM; inside a project everything works as in any other project.
        const n = counts()
        const loose = marketingFiles()
        await learnSizes(loose)
        const kids = [...homed(MARKETING_ID).map(p => projectNode(p, n.get(p.id) ?? 0, mayUp)), ...loose.map(f => fileNode(f, MARKETING_ID, false, false))]
        const node: CrmNode = { id: MARKETING_ID, kind: 'category', name: MARKETING_FOLDER, parentId: 'root', isFolder: true, childCount: kids.length, rights: NO }
        return { node, children: kids.sort(byName), path: [...crumbs, { id: MARKETING_ID, name: MARKETING_FOLDER }] }
      }
      const mine = s.files.filter(f => f.folder === tag)
      if (mine.length === 0 && !s.files.some(f => f.folder === tag)) throw new CrmFilesError(404, 'notfound', 'There is no such folder.')
      const node: CrmNode = { id, kind: 'category', name: tag, parentId: 'root', isFolder: true, childCount: mine.length, rights: NO }
      await learnSizes(mine)
      return { node, children: mine.map(f => fileNode(f, id, false, false)).sort(byName), path: [...crumbs, { id, name: tag }] }
    }

    if (kind === 'proj' && rest.join(':') === 'none') {
      const mine = s.files.filter(f => f.folder === 'projects' && !pidOf(f))
      const node: CrmNode = { id: UNCATEGORISED, kind: 'project', name: 'Uncategorised', parentId: catId('projects'), isFolder: true, childCount: mine.length, rights: NO }
      await learnSizes(mine)
      return { node, children: mine.map(f => fileNode(f, UNCATEGORISED, false, false)).sort(byName), path: [...crumbs, { id: catId('projects'), name: 'projects' }, { id, name: 'Uncategorised' }] }
    }

    if (kind === 'proj' || kind === 'grp') {
      const pid = rest[0]
      const gid = kind === 'grp' ? rest[1] : null
      const p = s.projects.get(pid)
      if (!p) throw new CrmFilesError(404, 'notfound', 'That project is not there, or you may not open it.')
      const groups = await groupsOf(pid, copyOk)
      const gmap = new Map([[pid, groups]])
      const here = gid ? groups.find(g => g.id === gid) : undefined
      if (gid && !here) throw new CrmFilesError(404, 'notfound', 'That folder is not there.')
      const kidsGroups = groups.filter(g => (gid ? g.parentId === gid : !g.parentId || !groups.some(x => x.id === g.parentId)))
      const filesHere = s.files.filter(f => f.folder === 'projects' && pidOf(f) === pid && placeOf(f, gmap).parent === id)
      const countIn = (g: RawGroup) => s.files.filter(f => pidOf(f) === pid && f.groupId === g.id).length + groups.filter(x => x.parentId === g.id).length
      await learnSizes(filesHere)
      const kids = [
        ...kidsGroups.map(g => groupNode(p, g, id, countIn(g), mayUp)),
        ...filesHere.map(f => fileNode(f, id, p.writable, mayUp)),
      ].sort(byName)
      const path: { id: string; name: string }[] = [...crumbs, homeOf(p), { id: projId(pid), name: p.name }]
      const chain: RawGroup[] = []
      for (let g = here; g; g = g.parentId ? groups.find(x => x.id === g!.parentId) : undefined) chain.unshift(g)
      for (const g of chain) path.push({ id: grpId(pid, g.id), name: g.name })
      const node = here
        ? groupNode(p, here, here.parentId ? grpId(pid, here.parentId) : projId(pid), kids.length, mayUp)
        : projectNode(p, kids.length, mayUp)
      return { node, children: kids, path }
    }

    if (kind === 'file') throw new CrmFilesError(400, 'failed', 'That is a file, not a folder.')
    throw new CrmFilesError(404, 'notfound', 'There is no such node.')
  }

  async function findFile(id: string, copyOk?: CopyOk): Promise<{ f: RawFile; node: CrmNode; project: RawProject | null }> {
    // F-408: a personal file is found in its person's space (the same fields, so every reading path serves it).
    if (id.startsWith('ufile:')) {
      const { f, node } = await users.file(id)
      return { f, node, project: null }
    }
    if (!id.startsWith('file:')) throw new CrmFilesError(404, 'notfound', 'That is not a file.')
    const fid = id.slice(5)
    const fresh = await load({ copyOk })
    const lean = isLean(fresh, copyOk)
    const s = lean ? withoutWrite(fresh) : fresh
    const f = s.files.find(x => x.id === fid)
    if (!f) throw new CrmFilesError(404, 'notfound', 'That file is not there (it may have been removed in the CRM).')
    const pid = pidOf(f)
    const p = f.folder === 'projects' && pid ? (s.projects.get(pid) ?? null) : null
    const groups = p ? await groupsOf(pid, copyOk) : []
    const place = placeOf(f, new Map([[pid, groups]]))
    const mayUp = p?.writable ? await mayUpload() : false
    return { f, node: fileNode(f, place.parent, p?.writable === true, mayUp), project: p }
  }

  /**
   * F-451 step 1: the record of a file for a READ (the bytes, its version): the list of any age (this run's, or the copy from the disk) and nothing else: no folder list, no upload check, so an open waits for
   * no CRM call but the one for that file (the CRM's yes). `old` says the list is older than STALE_MS (an older list can still hold a file the CRM took away since: the yes is then asked before anything kept
   * on this PC is served).
   */
  async function findRaw(id: string): Promise<{ f: RawFile; project: RawProject | null; old: boolean }> {
    if (id.startsWith('ufile:')) {
      const { f } = await users.file(id)
      return { f, project: null, old: false }
    }
    if (!id.startsWith('file:')) throw new CrmFilesError(404, 'notfound', 'That is not a file.')
    const fid = id.slice(5)
    const s = await load({ copyOk: 'any' })
    const f = s.files.find(x => x.id === fid)
    if (!f) throw new CrmFilesError(404, 'notfound', 'That file is not there (it may have been removed in the CRM).')
    const pid = pidOf(f)
    return { f, project: f.folder === 'projects' && pid ? (s.projects.get(pid) ?? null) : null, old: now() - s.at >= STALE_MS }
  }

  async function nodeOf(id: string, copyOk?: CopyOk): Promise<CrmNode> {
    if (id.startsWith('gone:readme:') || id.startsWith('kept:')) {
      const g = goneFile(id)
      if (!g) throw new CrmFilesError(404, 'notfound', 'That file is not there any more.')
      return g.node
    }
    if (id.startsWith('file:') || id.startsWith('ufile:')) return (await findFile(id, copyOk)).node
    return (await childrenOf(id, copyOk)).node
  }

  // ---- the bytes of a new file or version, to Google Drive the way the CRM's own pages do -------------------------------

  interface DriveToken {
    accessToken: string
    folderId: string | null
    makePublic: boolean
    expiresAt: number
  }
  let token: DriveToken | null = null
  const driveFolders = new Map<string, string>()

  /** F-451 step 2: the token being asked for now (one ask, however many need it at the same moment: four downloads and a pass at a start asked five times). */
  let tokenFetching: Promise<DriveToken> | null = null
  async function fetchToken(): Promise<DriveToken> {
    const r = await call('GET', 'org/upload/gdrive-token', 'uploads')
    const j: unknown = await r.json().catch(() => null)
    if (!isObject(j) || !text(j.accessToken)) throw new CrmFilesError(502, 'crm-down', 'The CRM gave no Google Drive upload token.')
    token = { accessToken: text(j.accessToken), folderId: text(j.folderId) || null, makePublic: j.makePublic === true, expiresAt: num(j.expiresAt) ?? now() + 10 * 60_000 }
    // oa2f8: should the CRM ever say its limit here, it is kept (the uploads follow it).
    const said = num(j.maxFileSize) ?? num(j.max_file_size) ?? num(j.maxUploadBytes)
    if (said !== null && Number.isSafeInteger(said) && said > 0) tokenLimit = said
    return token
  }
  const tokenHeld = () => token !== null && token.expiresAt > now() + 60_000
  /** The token asked of the CRM (the callers have checked that none is held); one ask however many want it at the same moment. No stage is timed here (see driveToken). */
  function tokenOnce(): Promise<DriveToken> {
    tokenFetching ??= fetchToken().finally(() => (tokenFetching = null))
    return tokenFetching
  }
  /** The token for a read about to ask Google. The speed log's 'token' step is the time this read WAITED for it (none when the ask made ahead, beside the yes, has already come). */
  async function driveToken(): Promise<DriveToken> {
    if (token && tokenHeld()) return token
    const running = tokenOnce()
    return stage('token', () => running)
  }
  /**
   * F-451 step 2: the Drive token is fetched WHILE the CRM's yes for the file is asked, not after it (the two were one after the other: two CRM round trips before Google was asked at all). Only the token goes
   * early: nothing is asked of Google, and no byte is read, before the yes (crmLetsOpen is still awaited first, in each place that reads). Not asked when a token is held, when the CRM refused this account one a
   * moment ago (driveMedia's own rule), or when the token may not go to this Drive address; a failure here is not said (the read asks again and says it).
   */
  function tokenAhead(): void {
    if (tokenHeld()) return
    if (upload.ok === false && now() - upload.at < 60_000) return
    if (!tokenMayGoTo(`${driveApi}/`)) return
    tokenOnce().catch((e: unknown) => {
      if (e instanceof CrmFilesError && e.code === 'forbidden') upload = { ok: false, at: now() }
    })
  }

  /** oa2f8: the limit the CRM's upload token answer said, when it says one. */
  let tokenLimit: number | null = null

  async function orgId(): Promise<string> {
    if (snap?.org) return snap.org
    // oa2f8: GET org/me says it (organization.id), as the CRM's own pages read it; the CRM's v1/auth/me answers { user } only (found by the first real upload, 11 Nov 2026).
    const id = await readOrgId(client).catch((e: unknown) => {
      if ((e as Error)?.name === 'CrmNotSignedIn') throw new CrmFilesError(409, 'crm-signin', CRM_FILES_REASONS.signedOut)
      throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
    })
    if (!id) throw new CrmFilesError(502, 'failed', 'The CRM did not say which organisation this account is in.')
    if (snap) snap.org = id
    return id
  }

  const EXT_MIME: Record<string, string> = {}
  const extOf = (name: string) => {
    const i = name.lastIndexOf('.')
    return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase().replace(/[^a-z0-9]/g, '') : ''
  }

  /** The key the CRM files a new upload under: server-sided-s3/<org>/<yyyy>/<MM>/<dd>/<stem><ms>.<ext>, like its own pages. */
  function crmKey(org: string, name: string): string {
    const d = new Date(now())
    const p2 = (n: number) => String(n).padStart(2, '0')
    const ext = extOf(name)
    const stem = (ext ? name.slice(0, name.lastIndexOf('.')) : name).replace(/[\\/]/g, '_')
    return `server-sided-s3/${org}/${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())}/${stem}${d.getTime()}${ext ? `.${ext}` : ''}`
  }

  /** Google's reason word for a refusal ("rateLimitExceeded", "storageQuotaExceeded", ...), when its answer has one. Only that word is kept. */
  async function googleReason(res: Response): Promise<string | undefined> {
    const j: unknown = await res.json().catch(() => null)
    const err = isObject(j) && isObject(j.error) ? j.error : null
    const first = err && Array.isArray(err.errors) && isObject(err.errors[0]) ? text(err.errors[0].reason) : ''
    const word = first || (err ? text(err.status) : '')
    return /^[A-Za-z_]{1,64}$/.test(word) ? word : undefined
  }

  async function gjson(res: Response, what: string): Promise<Record<string, unknown>> {
    if (!res.ok) throw new CrmFilesError(502, 'failed', `Google Drive refused ${what} (${res.status}).`, { status: res.status, reason: await googleReason(res) })
    const j: unknown = await res.json().catch(() => null)
    return isObject(j) ? j : {}
  }

  async function driveFolder(t: DriveToken, parent: string | null, name: string): Promise<string> {
    const ck = `${parent ?? 'root'}/${name}`
    const hit = driveFolders.get(ck)
    if (hit) return hit
    const auth = { authorization: `Bearer ${t.accessToken}` }
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    const q = `mimeType='application/vnd.google-apps.folder' and name='${esc(name)}' and trashed=false${parent ? ` and '${parent}' in parents` : ''}`
    const found = await gjson(await gfetch(`${driveApi}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`, { headers: auth }), 'a folder lookup')
    const first = Array.isArray(found.files) && isObject(found.files[0]) ? text(found.files[0].id) : ''
    let id = first
    if (!id) {
      const made = await gjson(
        await gfetch(`${driveApi}/files?fields=id`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', ...(parent ? { parents: [parent] } : {}) }) }),
        'a new folder',
      )
      id = text(made.id)
    }
    if (!id) throw new CrmFilesError(502, 'failed', 'Google Drive made no folder.')
    driveFolders.set(ck, id)
    return id
  }

  /**
   * Opens a resumable upload session in Drive for `size` bytes, as the CRM's own pages do: the CRM's token, its folder for today, its key in appProperties.path. The session address
   * that comes back is a credential for this one upload (od0b1 keeps it in the agent's state folder, never in a log or a page). The answer at the end carries md5Checksum and size so the
   * upload can be checked.
   */
  async function openDriveSession(name: string, type: string, size: number): Promise<{ key: string; mime: string; session: string }> {
    const t = await driveToken()
    const key = crmKey(await orgId(), name)
    const segs = key.split('/')
    let parent = t.folderId
    for (const seg of segs.slice(0, -1)) parent = await driveFolder(t, parent, seg)
    const mime = type || EXT_MIME[extOf(name)] || 'application/octet-stream'
    const auth = { authorization: `Bearer ${t.accessToken}` }
    const start = await gfetch(`${driveUpload}/files?uploadType=resumable&fields=id,webViewLink,webContentLink,md5Checksum,size`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': mime, 'x-upload-content-length': String(size) },
      body: JSON.stringify({ name, mimeType: mime, appProperties: { path: key }, ...(parent ? { parents: [parent] } : {}) }),
    })
    if (!start.ok) {
      token = null
      throw new CrmFilesError(502, 'failed', `Google Drive refused the upload (${start.status}).`, { status: start.status, reason: await googleReason(start) })
    }
    const session = start.headers.get('location')
    if (!session) throw new CrmFilesError(502, 'failed', 'Google Drive gave no upload session.')
    return { key, mime, session }
  }

  /** The bytes are all in Drive (`done` is Drive's answer to the last of them): its link, and the CRM's own sharing policy applied, as its pages do. */
  async function driveDone(done: Record<string, unknown>, share = true): Promise<{ driveId: string; url: string }> {
    const driveId = text(done.id)
    if (!driveId) throw new CrmFilesError(502, 'failed', 'Google Drive returned no file id.')
    const url = text(done.webViewLink) || text(done.webContentLink) || `https://drive.google.com/uc?id=${driveId}`
    if (share) await sharePolicy(driveId)
    return { driveId, url }
  }

  async function sharePolicy(driveId: string) {
    const t = await driveToken().catch(() => null)
    if (t?.makePublic) {
      // Best effort, as the CRM's own pages do it: the file is already up. (This is the CRM's own policy for ITS files; the Common Drive backup never shares anything.)
      const auth = { authorization: `Bearer ${t.accessToken}` }
      await gfetch(`${driveApi}/files/${driveId}/permissions`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone' }) }).catch(() => undefined)
    }
  }

  // ---- o813f: the bytes of a file over 100 MB, through Google's Drive API (Shubham, relayed 12 Nov; Lead's conditions) -------------------------------------------
  // The public download link (what the CRM's own download, /org/files/:id/raw, fetches) answers Google's "can't scan this file for viruses" page in place of a file over 100 MB. For such
  // a file ONLY (the record's fileSize over DRIVE_API_OVER), Google's Drive API is used, Google's own way for a program to download: files.get alt=media with the CRM's own Drive token,
  // by Range requests; download only. Nothing is clicked through: what Google refuses there (a file it marked as harmful: 403 cannotDownloadAbusiveFile) stays refused, acknowledgeAbuse
  // is never sent, and the CRM's download is not tried instead. The CRM still decides what may be read: the file must be in the CRM's own list for this account (findFile, which also
  // hides projects it may not open), the Drive id is the one in the link the CRM keeps for THAT record (driveIdOf), and the CRM must say yes for that very file just before (crmLetsOpen).
  // The token: from the CRM (org/upload/gdrive-token), in this process's memory only, sent only to Google's API over https (tokenMayGoTo); never logged, stored, answered or shown.
  // o048b (Shubham, 15 Nov 2026): the same way, under the same conditions, for EVERY file the CRM keeps in Google Drive, not only one over 100 MB: Google streams it at once and
  // answers a range (the CRM's own download fetches the whole file from Google before its first byte, ignores a range, and sent Google's page in place of some small files).

  /**
   * The Drive id to read this record by, through the API; null = the CRM's own download. o048b: every record whose link is Drive's own; under the 'drive-big' setting only one
   * over DRIVE_API_OVER (o813f); under 'crm' none.
   */
  const apiDriveId = (f: RawFile): string | null => {
    // F-408: a personal file is read through the Drive API first, whatever the download setting says (a Locked file has no public link for the CRM's own download to fetch); the CRM's download is still the fallback.
    if (f.source.startsWith('user:')) return driveIdOf(f.fileUrl)
    const via = o.downloadVia?.() ?? 'drive'
    if (via === 'crm' || (via === 'drive-big' && !(f.fileSize !== null && f.fileSize > DRIVE_API_OVER))) return null
    return driveIdOf(f.fileUrl)
  }

  // ---- F-423: what the drive's failure log says about a failed read (never shown to a person, never a name, an id or a token) -------------------------------
  /** What Google's Drive API last answered for a Drive id it was asked about and said no to ("403 fileNotDownloadable", "no Drive token"): the latest 64. The read then went to the CRM's download. */
  const apiAnswers = new Map<string, string>()
  const noteApi = (driveId: string, answer: string | null) => {
    apiAnswers.delete(driveId)
    if (answer === null) return
    apiAnswers.set(driveId, answer)
    if (apiAnswers.size > 64) apiAnswers.delete(apiAnswers.keys().next().value as string)
  }
  /** Says on a failed read which way it was going ('crm-check', 'drive-api', 'crm-raw') and what Google's API said for the file: the first way that stamps an error keeps it. */
  function stamp(e: unknown, route: string, f?: RawFile): void {
    if (!(e instanceof CrmFilesError)) return
    if (!e.route) e.route = route
    const id = f ? apiDriveId(f) : null
    const said = id ? apiAnswers.get(id) : undefined
    if (said && !e.api) e.api = said
  }
  const stamped = <E>(e: E, route: string, f?: RawFile): E => {
    stamp(e, route, f)
    return e
  }

  // ---- o4fb7: the bytes cache ---------------------------------------------------------------------------------------------
  /** A file's place in the bytes cache: its id and its CRM version (a new version is a new place; the CRM's own size, not a learned one, so the key stays put). */
  const cacheKey = (f: RawFile) => `${f.id}|${versionToken({ fileKey: f.fileKey, modifiedAt: f.updatedAt ?? f.createdAt, size: f.fileSize, versions: f.versions })}`
  /** Kept in the cache: a file the cache may hold (its size unknown or under the bound). */
  const cacheable = (f: RawFile) => !!o.bytes && (f.fileSize === null || f.fileSize <= BYTES_CACHE_MAX_FILE)
  const tooBigToKeep = (e: unknown) => (e as { tooBig?: unknown })?.tooBig === true
  /**
   * o048b: the cache places whose download came through the CRM's own because the API was not open for that file (the latest 256): a range far ahead of such a download waits
   * for it, as a ranged read through the CRM's download would fetch the whole file again.
   */
  const throughCrm = new Set<string>()
  const markThroughCrm = (key: string) => {
    throughCrm.delete(key)
    throughCrm.add(key)
    if (throughCrm.size > 256) throughCrm.delete(throughCrm.values().next().value as string)
  }
  /**
   * The whole of a file, as one download for the cache: through Google's Drive API where it is read that way (o048b: every Drive file; once the CRM said yes for it), else, or when
   * the API is not open for it, the CRM's own download with its checks (Google's notice or page in place of a file is refused in words).
   */
  const sourceOf = (f: RawFile) => async (): Promise<{ chunks: AsyncIterable<Buffer>; size: number | null }> => {
    const driveId = apiDriveId(f)
    if (driveId) {
      tokenAhead()
      await crmLetsOpen(f).catch(e => { throw stamped(e, 'crm-check', f) })
      const viaApi = await driveWhole(driveId, f).catch(e => { throw stamped(e, 'drive-api', f) })
      if (viaApi) return { chunks: viaApi.stream as AsyncIterable<Buffer>, size: viaApi.size }
      markThroughCrm(cacheKey(f))
    }
    let r: Response
    try {
      r = await client.request('GET', `org/files/${encodeURIComponent(f.id)}/raw`)
    } catch (e) {
      if ((e as Error)?.name === 'CrmNotSignedIn') throw stamped(new CrmFilesError(409, 'crm-signin', CRM_FILES_REASONS.signedOut), 'crm-raw', f)
      throw stamped(new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown), 'crm-raw', f)
    }
    if (!r.ok || !r.body) throw stamped(await refusal(r, 'this file'), 'crm-raw', f)
    const len = Number(r.headers.get('content-length'))
    return { chunks: crmChunks(r.body, f), size: r.headers.has('content-length') && Number.isSafeInteger(len) && len >= 0 ? len : f.fileSize }
  }
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

  /**
   * Before the bytes of a file are read from Drive, the CRM is asked about THAT file (Lead, 12 Nov): GET org/files/:id/versions must answer 200 (the CRM has no GET org/files/:id; its
   * own download and versions check a file the same way). Anything else stops the read, nothing is read from Drive, and the page gets the CRM's plain reason: 404 (the CRM does not
   * show it to this account), 403 (with the CRM's own words), signed out, or the CRM not answering. A yes is kept a minute per file (the in-app drive reads 4 MiB blocks).
   */
  const crmSaidYes = new Map<string, number>()
  async function crmLetsOpen(f: RawFile): Promise<void> {
    const at = crmSaidYes.get(f.id)
    if (at !== undefined && now() - at < 60_000) return
    let r: Response
    try {
      r = await stage('yes', () => client.request('GET', `org/files/${encodeURIComponent(f.id)}/versions`))
    } catch (e) {
      if ((e as Error)?.name === 'CrmNotSignedIn') throw new CrmFilesError(409, 'crm-signin', CRM_FILES_REASONS.signedOut)
      throw new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown)
    }
    if (r.status === 404) {
      await r.body?.cancel().catch(() => undefined)
      throw new CrmFilesError(404, 'notfound', DOWNLOAD_WORDS.notShown)
    }
    if (!r.ok) throw await refusal(r, 'opening this file')
    await r.body?.cancel().catch(() => undefined)
    crmSaidYes.set(f.id, now())
  }
  const typeOf = (f: RawFile, r: Response) => (f.fileType && f.fileType !== 'application/octet-stream' ? f.fileType : (r.headers.get('content-type') ?? 'application/octet-stream'))

  /** The first byte of a 206 answer (Content-Range: bytes a-b/size), or null. */
  const rangeStart = (r: Response): number | null => {
    const m = /^bytes (\d+)-\d+\/(?:\d+|\*)$/.exec(r.headers.get('content-range') ?? '')
    return m ? Number(m[1]) : null
  }

  /** The chunks of an answer's body, as Buffers; reading stops (the body is cancelled) when the reader stops. */
  async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Buffer> {
    const reader = body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        yield Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  }

  /**
   * The chunks of an answer of the CRM's own download. Google's virus-scan notice (an HTML page of a few KB that the public link sends in place of a file over 100 MB, and that the CRM's
   * download hands on as if it were the file) is refused in words, never passed on as the file. Only an answer that starts like an HTML page, for a file that is not one, is looked at.
   */
  async function* crmChunks(body: ReadableStream<Uint8Array>, f: RawFile): AsyncGenerator<Buffer> {
    const chunks = chunksOf(body)
    const head: Buffer[] = []
    let headLen = 0
    let ended = false
    const more = async (upTo: number) => {
      while (!ended && headLen < upTo) {
        const n = await chunks.next()
        if (n.done) ended = true
        else {
          head.push(Buffer.from(n.value))
          headLen += n.value.length
        }
      }
    }
    try {
      await more(2048)
      if (!/html/i.test(f.fileType ?? '') && /^\s*(?:<!doctype html|<html)/i.test(Buffer.concat(head).subarray(0, 512).toString('latin1'))) {
        await more(256 * 1024)
        const page = Buffer.concat(head).toString('utf8')
        if (SCAN_NOTICE.test(page)) throw new CrmFilesError(502, 'failed', DOWNLOAD_WORDS.scanPage, undefined, 'scan-page')
        // o4fb7: any other page of Google's (a preview, a sign-in, a limit) for a file that is not a web page itself: refused, never handed on as the file
        // (a 5.9 MB .pptx came as 1.1 MB of Google's HTML on 14 Nov). A file whose own name says it is a web page is passed on as it is.
        if (!/\.(?:html?|xhtml|svg|xml)$/i.test(f.fileName) && /google/i.test(page)) throw new CrmFilesError(502, 'failed', DOWNLOAD_WORDS.googlePage, undefined, 'google-page')
      }
      if (headLen) yield Buffer.concat(head)
      if (!ended) yield* chunks
    } catch (e) {
      throw stamped(e, 'crm-raw', f)
    } finally {
      await chunks.return(undefined)
    }
  }

  /** Bytes [start, start + length) of a whole-file answer: what is before `start` is read and dropped, and reading stops once `length` bytes are kept. */
  async function sliceOf(chunks: AsyncGenerator<Buffer>, start: number, length: number): Promise<Buffer> {
    const out: Buffer[] = []
    let seen = 0
    let kept = 0
    for await (const chunk of chunks) {
      const from = Math.max(0, start - seen)
      seen += chunk.length
      if (from < chunk.length) {
        const part = chunk.subarray(from, from + (length - kept))
        out.push(part)
        kept += part.length
      }
      if (kept >= length) break
    }
    return Buffer.concat(out)
  }

  /**
   * One request to Google's Drive API for the bytes of `driveId`: `range` from..to (inclusive), from.. to the end, or null for the whole file. 'crm' = read it through the CRM's download
   * instead: this account has no Drive token (no upload permission: the CRM refuses it), the token does not see the file (404), a Google Docs file has no bytes (403 fileNotDownloadable),
   * or Google still fails after the tries. A token that ended early (401) is fetched again once; a busy Google (5xx, 429, a rate limit) or a broken line is asked again.
   */
  async function driveMedia(driveId: string, range: { from: number; to?: number } | null, signal?: AbortSignal): Promise<Response | 'crm'> {
    // The token goes nowhere but Google's API, over https.
    if (!tokenMayGoTo(`${driveApi}/`)) return 'crm'
    let renewed = false
    for (let attempt = 0; attempt < 3; attempt++) {
      // The CRM refused this account a Drive token a moment ago: not asked again for a minute (mayUpload keeps the same answer).
      if (upload.ok === false && now() - upload.at < 60_000) return 'crm'
      let t: DriveToken
      try {
        t = await driveToken()
      } catch (e) {
        if (e instanceof CrmFilesError && e.code === 'crm-signin') throw e
        if (e instanceof CrmFilesError && e.code === 'forbidden') upload = { ok: false, at: now() }
        noteApi(driveId, 'no Drive token')
        return 'crm'
      }
      let res: Response
      try {
        res = await stage('google', () =>
          gfetch(`${driveApi}/files/${encodeURIComponent(driveId)}?alt=media&supportsAllDrives=true`, {
            // Accept-Encoding identity: the ranges and the length are those of the file itself, never of a compressed form of it (fetch adds it to a Range request by itself).
            headers: { authorization: `Bearer ${t.accessToken}`, ...(range ? { range: `bytes=${range.from}-${range.to ?? ''}` } : { 'accept-encoding': 'identity' }) },
            signal,
          }),
        )
      } catch (e) {
        if (signal?.aborted) throw e
        await pause(300 * (attempt + 1))
        continue
      }
      if (res.ok || res.status === 416) {
        noteApi(driveId, null)
        return res
      }
      const reason = await googleReason(res)
      if (res.status === 403 && reason === 'cannotDownloadAbusiveFile') throw new CrmFilesError(403, 'forbidden', DOWNLOAD_WORDS.harmful, { status: 403, reason }, 'harmful')
      if (res.status === 401 && !renewed) {
        renewed = true
        token = null
        continue
      }
      if (res.status >= 500 || res.status === 429 || (res.status === 403 && /rate|limit/i.test(reason ?? ''))) {
        await pause(300 * (attempt + 1))
        continue
      }
      noteApi(driveId, `${res.status}${reason ? ` ${reason}` : ''}`)
      return 'crm'
    }
    return 'crm'
  }

  /** The whole file through the API, by Range requests: bytes=0- and, when the line breaks, bytes=N- from where it stopped (3 tries in a row at most). Null = read it through the CRM. */
  async function driveWhole(driveId: string, f: RawFile): Promise<{ stream: Readable; size: number | null; type: string; name: string } | null> {
    const ctl = new AbortController()
    const first = await driveMedia(driveId, { from: 0 }, ctl.signal)
    if (first === 'crm') return null
    if (!first.body || !(first.status === 206 ? rangeStart(first) === 0 : first.status === 200)) {
      await first.body?.cancel().catch(() => undefined)
      return null
    }
    const len = Number(first.headers.get('content-length'))
    const total = first.headers.has('content-length') && Number.isSafeInteger(len) && len >= 0 ? len : null
    const firstBody = first.body
    async function* bytes(): AsyncGenerator<Buffer> {
      let body = firstBody
      let got = 0
      let fails = 0
      for (;;) {
        try {
          for await (const chunk of chunksOf(body)) {
            got += chunk.length
            fails = 0
            yield chunk
          }
          if (total === null || got >= total) return
          throw new Error('the answer ended early')
        } catch (e) {
          if (ctl.signal.aborted) return
          if (e instanceof CrmFilesError) throw e
          if (++fails > 3) throw googleBroke()
        }
        // Go on from byte `got`.
        const next = await driveMedia(driveId, { from: got }, ctl.signal)
        if (next === 'crm' || !next.body || !(next.status === 206 ? rangeStart(next) === got : next.status === 200 && got === 0)) {
          if (next !== 'crm') await next.body?.cancel().catch(() => undefined)
          throw googleBroke()
        }
        body = next.body
      }
    }
    const stream = Readable.from(bytes(), { objectMode: false })
    stream.once('close', () => ctl.abort())
    return { stream, size: total ?? f.fileSize, type: typeOf(f, first), name: f.fileName }
  }

  /** Bytes [start, start + length) by one ranged request to the API (a second try if the line breaks); fewer only at the end of the file, none past it. Null = read them through the CRM. */
  async function drivePart(driveId: string, start: number, length: number): Promise<Buffer | null> {
    for (let attempt = 0; ; attempt++) {
      const res = await driveMedia(driveId, { from: start, to: start + length - 1 })
      if (res === 'crm') return null
      try {
        if (res.status === 416 || !res.body) {
          await res.body?.cancel().catch(() => undefined)
          return Buffer.alloc(0)
        }
        if (res.status === 206) {
          if (rangeStart(res) !== start) {
            await res.body.cancel().catch(() => undefined)
            throw googleBroke()
          }
          const b = Buffer.from(await stage('body', () => res.arrayBuffer()))
          return b.length > length ? b.subarray(0, length) : b
        }
        // 200: the whole file came (the range was not taken): only the slice is kept.
        return await sliceOf(chunksOf(res.body), start, length)
      } catch (e) {
        if (attempt >= 1) throw e instanceof CrmFilesError ? e : googleBroke()
      }
    }
  }

  /** Sends `stream` (exactly `size` bytes) to Drive in ONE request; returns the key and the link the CRM record will keep. (The first way, kept: the page's single-request upload and the drive's saves.) */
  async function pushToDrive(name: string, type: string, stream: Readable, size: number, share = true): Promise<{ key: string; url: string }> {
    let opened: { key: string; mime: string; session: string }
    try {
      opened = await openDriveSession(name, type, size)
    } catch (e) {
      stream.destroy()
      throw e
    }
    const put = await gfetch(opened.session, {
      method: 'PUT',
      headers: { 'content-type': opened.mime, 'content-length': String(size) },
      body: Readable.toWeb(stream) as unknown as ReadableStream,
      duplex: 'half',
    } as RequestInit)
    const done = await gjson(put, 'the upload')
    const { url } = await driveDone(done, share)
    return { key: opened.key, url }
  }

  /** A refused upload's body: a small one is read and dropped so the answer reaches the sender; a big one is cut off. */
  function discard(stream: Readable, size: number) {
    if (size >= 0 && size <= 1024 * 1024) stream.resume()
    else stream.destroy()
  }

  function checkSize(size: number) {
    if (!Number.isFinite(size) || size < 0) throw new CrmFilesError(400, 'failed', 'The upload needs its size.')
    const max = o.maxUpload?.() ?? CRM_FILES_MAX_UPLOAD
    if (size > max) throw new CrmFilesError(413, 'toolarge', `A file is at most ${Math.round(max / 1024 / 1024)} MB here.`)
  }

  function needName(name: string) {
    const bad = badName(name)
    if (bad) throw new CrmFilesError(400, 'badname', bad)
  }

  async function needRight(n: CrmNode, right: keyof CrmRights, what: string) {
    if (!n.rights[right]) throw new CrmFilesError(403, 'forbidden', `You may not ${what} here.`)
  }

  const asFolderParts = (id: string): { pid: string; gid: string | null } => {
    const [kind, a, b] = id.split(':')
    if (kind === 'proj' && a && a !== 'none') return { pid: a, gid: null }
    if (kind === 'grp' && a && b) return { pid: a, gid: b }
    throw new CrmFilesError(403, 'forbidden', 'New things go into a project or one of its folders.')
  }

  async function needFree(parent: string, name: string, exceptFile?: string) {
    const { children } = await childrenOf(parent)
    if (children.some(c => sameName(c.name, name) && c.id !== exceptFile)) throw new CrmFilesError(409, 'conflict', `"${name}" is already there.`)
  }

  async function refreshed(id: string): Promise<CrmNode> {
    snap = null
    dropCopy()
    gen++
    return nodeOf(id)
  }

  // ---- the CRM record of a file whose bytes are in Drive (the one-request upload and the uploads in parts) ---------------

  async function recordNew(parent: string, name: string, type: string, size: number, sent: { key: string; url: string }): Promise<CrmNode> {
    if (users.owns(parent)) return users.recordNew(parent, name, type, size, sent)
    const { pid, gid } = asFolderParts(parent)
    const body: Record<string, unknown> = { file_name: name, file_key: sent.key, file_url: sent.url, file_type: type || 'application/octet-stream', folder: 'projects', source: `project:${pid}`, group_id: gid }
    // The CRM refuses a size of 0; an empty file goes up without one (as the old drive did).
    if (size > 0) body.file_size = size
    const r = await call('POST', 'org/files', 'this file', { json: body })
    const rec: unknown = await r.json().catch(() => null)
    invalidate(pid)
    const newId = isObject(rec) ? text(rec.id) || (isObject(rec.file) ? text(rec.file.id) : '') : ''
    if (!newId) return (await childrenOf(parent)).children.find(c => sameName(c.name, name)) ?? (await nodeOf(parent))
    return await refreshed(fileId(newId))
  }

  async function recordVersion(id: string, type: string, size: number, sent: { key: string; url: string }): Promise<CrmNode> {
    if (users.owns(id)) return users.recordVersion(id, type, size, sent)
    const { f, project } = await findFile(id)
    const body: Record<string, unknown> = { file_name: f.fileName, file_key: sent.key, file_url: sent.url, file_type: type || f.fileType || 'application/octet-stream' }
    if (size > 0) body.file_size = size
    await call('POST', `org/files/${encodeURIComponent(f.id)}/version`, 'a new version of this file', { json: body })
    invalidate(project?.id)
    return await refreshed(id)
  }

  /** "name (2).ext", "name (3).ext", ...: the first that is free in `parent`. */
  async function freeName(parent: string, name: string): Promise<string> {
    const { children } = await childrenOf(parent)
    const taken = (n: string) => children.some(c => sameName(c.name, n))
    if (!taken(name)) return name
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    for (let i = 2; i < 1000; i++) {
      const n = `${stem} (${i})${ext}`
      if (n.length <= 255 && !taken(n)) return n
    }
    throw new CrmFilesError(409, 'conflict', `"${name}" is already there.`)
  }

  // ---- od0b1: what the uploads in parts use (uploads.ts) ----------------------------------------------------------------

  const uploadBackend: CrmUploadBackend = {
    fetch: gfetch,

    // What the token answer said, when it was fetched for the agent's own work; nothing is asked for it.
    crmLimit: () => tokenLimit,

    async check(p) {
      if (p.kind === 'new') {
        needName(p.name)
        const blocked = blockedKind(p.name, p.type)
        if (blocked) throw new CrmFilesError(400, 'blocked', blocked)
        if (users.owns(p.target)) users.target(p.target)
        else asFolderParts(p.target)
        await needRight(await nodeOf(p.target), 'upload', 'add files')
        await needFree(p.target, p.name)
        return { name: p.name.trim(), type: p.type }
      }
      if (p.name) needName(p.name)
      const { f, node } = await findFile(p.target)
      await needRight(node, 'version', 'save a new version of this file')
      const name = p.name.trim() || f.fileName
      const blocked = blockedKind(f.fileName, p.type || f.fileType || '')
      if (blocked) throw new CrmFilesError(400, 'blocked', blocked)
      return { name, type: p.type || f.fileType || '' }
    },

    open: (name, type, size) => openDriveSession(name, type, size),

    async finish(p) {
      // F-408: a Locked personal file is not shared (the setting is asked now, at the moment the upload is recorded)
      if (p.share !== false && !(users.owns(p.target) && !usersShare())) await sharePolicy(p.driveId)
      const sent = { key: p.key, url: p.url }
      if (p.kind === 'version') {
        if (p.lookFirst) {
          // An earlier try may have landed: the CRM's file then already holds this key (a new version replaces the file's key).
          invalidate()
          const { f } = await findFile(p.target)
          if (f.fileKey === p.key) return { node: await refreshed(p.target) }
        }
        return { node: await recordVersion(p.target, p.type, p.size, sent) }
      }
      if (p.lookFirst) {
        invalidate()
        const s = await load()
        const landed = s.files.find(f => f.fileKey === p.key)
        if (landed) return { node: await nodeOf(fileId(landed.id)) }
      }
      // Still allowed to add files here (the CRM is asked again: hours may have passed)?
      await needRight(await nodeOf(p.target), 'upload', 'add files')
      const name = await freeName(p.target, p.name)
      const node = await recordNew(p.target, name, p.type, p.size, sent)
      return name === p.name ? { node } : { node, savedAs: name }
    },
  }

  // ---- S5: the spool and what it adds to the mount's words ---------------------------------------------------------------

  /** The mount's status with the waiting saves counted in and the spool's folder named; reveal also knows the spool's folder. */
  const mount: MountDriver = spool_decorate()
  function spool_decorate(): MountDriver {
    const withSpool = async (m: Promise<CrmMountStatus>): Promise<CrmMountStatus> => {
      const st = await m
      return spool ? { ...st, waiting: (st.waiting ?? 0) + spool.count(), spoolDir: spool.dir } : st
    }
    return {
      status: () => withSpool(baseMount.status()),
      start: () => {
        users.recheck()
        return withSpool(baseMount.start())
      },
      stop: () => withSpool(baseMount.stop()),
      setAuto: baseMount.setAuto ? on => withSpool(baseMount.setAuto!(on)) : undefined,
      setDriver: baseMount.setDriver ? via => withSpool(baseMount.setDriver!(via)) : undefined,
      setSaves: baseMount.setSaves ? on => withSpool(baseMount.setSaves!(on)) : undefined,
      setLetter: baseMount.setLetter ? l => withSpool(baseMount.setLetter!(l)) : undefined,
      letters: baseMount.letters ? () => baseMount.letters!() : undefined,
      reveal: async what => {
        if (what === 'spool') {
          if (!spool || !o.openFolder) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
          return o.openFolder(spool.dir)
        }
        if (!baseMount.reveal) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
        return baseMount.reveal(what)
      },
    }
  }

  // S7: the .driveignore rules; the built-in defaults are a setting (on unless switched off), kept next to the spool.
  const ignoreFile = o.spoolDir ? path.join(o.spoolDir, 'ignore-settings.json') : null
  let ignoreDefaults = true
  try {
    if (ignoreFile && existsSync(ignoreFile)) ignoreDefaults = (JSON.parse(readFileSync(ignoreFile, 'utf8')) as { defaults?: unknown }).defaults !== false
  } catch {
    // unreadable: the default (on)
  }
  const rules = createIgnoreRules({ source: () => service, defaults: () => ignoreDefaults, log: o.log })

  if (o.spoolDir) {
    spool = createSpool({
      dir: o.spoolDir,
      retryMs: o.spool?.retryMs,
      maxBytes: o.spool?.maxBytes,
      reconsiderMs: o.spool?.reconsiderMs ?? 60_000,
      log: o.log,
      onChange: () => {
        invalidate()
        // A file reached the CRM: it may be a .driveignore. Read the rules again, and ask them again about what waits.
        rules.invalidate()
        void spool?.reconsider().catch(() => undefined)
      },
      send: {
        ignored: job => rules.reason(job.parent, job.name, false),
        upload: (parent, name, type, stream, size) => service.upload(parent, name, type, stream, size),
        version: (id, name, type, stream, size) => service.version(id, name, type, stream, size),
        find: async (parent, name) => (await childrenOf(parent)).children.find(c => sameName(c.name, name)) ?? null,
      },
    })
    // F-372: "Try again" is a person's own request and is made at once: it does not wait for the pause that follows a failed listing (the spool's own timed retries do).
    const retryKept = spool.retry.bind(spool)
    spool.retry = id => {
      forgetListingFailure()
      return retryKept(id)
    }
    if (o.spool?.autoStart !== false) spool.start()
  }

  // ---- the service -----------------------------------------------------------------------------------------------------

  const service: CrmFilesService = {
    mount,
    spool,
    syncLog: o.syncLog ?? null,
    lostAccess: removedIndex ? { list: () => removedIndex.list(), dismiss: id => removedIndex.dismiss(id) } : null,
    get keep() {
      return o.pins?.() ?? null
    },
    pinTree,
    close: () => meta?.flush(),
    syncTree,
    usersTree,
    generation: () => gen,
    ignore: spool
      ? {
          rules,
          defaults: () => ignoreDefaults,
          setDefaults(on) {
            ignoreDefaults = on
            try {
              if (ignoreFile) writeFileSync(ignoreFile, JSON.stringify({ defaults: on }))
            } catch (e) {
              o.log?.warn(`crm drive: could not save the ignore setting (${e instanceof Error ? e.message : String(e)})`)
            }
            rules.invalidate()
            void spool?.reconsider().catch(() => undefined)
          },
        }
      : null,
    save: spool
      ? async a => {
          checkSize(a.size)
          needName(a.name)
          if (a.target) {
            const { node, project } = await findFile(a.target)
            await needRight(node, 'version', 'save a new version of this file')
            // S7: a file a .driveignore rule matches is kept on this PC only (a file already in the CRM stays there; its new saves stay here).
            const why = await rules.reason(node.parentId ?? a.parent, node.name, false)
            const entry = await spool!.add({ kind: 'version', parent: node.parentId ?? a.parent, target: a.target, name: a.name, type: a.type, project: project?.name ?? null, body: a.body, from: a.from, size: a.size, ignored: why ?? undefined })
            return { how: 'version' as const, entry }
          }
          if (users.owns(a.parent)) users.target(a.parent)
          else asFolderParts(a.parent)
          const pn = await nodeOf(a.parent)
          await needRight(pn, 'upload', 'add files')
          const why = await rules.reason(a.parent, a.name, false)
          const entry = await spool!.add({ kind: 'new', parent: a.parent, name: a.name, type: a.type, project: pn.name, body: a.body, from: a.from, size: a.size, ignored: why ?? undefined })
          return { how: 'new' as const, entry }
        }
      : null,
    uploadBackend,

    async status() {
      const sess = client.session()
      const m = await mount.status().catch(() => noMount.status())
      return {
        signedIn: sess.signedIn,
        account: sess.signedIn ? { name: sess.name ?? sess.username ?? 'Signed in', username: sess.username } : null,
        reason: sess.signedIn ? null : CRM_FILES_REASONS.signedOut,
        mount: sess.signedIn || !m.reason ? m : { ...m, reason: m.reason ?? CRM_FILES_REASONS.signedOut },
      }
    },

    // F-451 step 1: what a person looks at (a listing, one node) may be served from a list of any age while the CRM's own is fetched behind (load); every write path above uses the strict nodeOf/childrenOf.
    async children(id) {
      return withPins(await childrenOf(id, 'start'))
    },

    node: id => nodeOf(id, 'start'),

    // F-451 step 1: the size and time of a file's CRM record, nothing more (the cloud folder's download checks them before each part): from the list of any age, with no folder list and no upload check.
    async fileMeta(id) {
      if (id.startsWith('ufile:')) {
        const n = (await findFile(id)).node
        return { size: n.size, modifiedAt: n.modifiedAt }
      }
      const { f } = await findRaw(id)
      const size = sizeOf(f)
      const at = f.updatedAt ?? f.createdAt
      return { ...(size !== null ? { size } : {}), ...(at ? { modifiedAt: at } : {}) }
    },

    async file(id) {
      const g = id.startsWith('gone:readme:') || id.startsWith('kept:') ? goneFile(id) : null
      if (g) return { stream: g.path ? createReadStream(g.path) : Readable.from([g.bytes ?? Buffer.alloc(0)]), size: g.node.size ?? 0, type: g.node.type ?? 'application/octet-stream', name: g.node.name }
      // The CRM's own list for this account says which file this is (findFile); o813f / o048b: one it keeps in Google Drive comes through Google's Drive API, once the CRM has said
      // yes for this very file.
      // F-451 step 1: the record comes from the list of any age (findRaw: no folder list, no upload check); from a list older than STALE_MS the CRM is asked about THAT file before anything kept on this PC is served
      // (a file taken away since is then refused, as it is for a fresh list).
      const { f, old } = await findRaw(id)
      if (old) await crmLetsOpen(f).catch(e => { throw stamped(e, 'crm-check', f) })
      // o4fb7: a file opened before (this very version) comes from this PC's disk; one opened now is kept while it streams (one download, however many read it at once).
      if (cacheable(f)) {
        const key = cacheKey(f)
        const type = f.fileType && f.fileType !== 'application/octet-stream' ? f.fileType : driveType(f.fileName).type
        const kept = o.bytes!.get(key)
        if (kept) return { stream: createReadStream(kept.path), size: kept.size, type, name: f.fileName }
        const filling = o.bytes!.fill(key, sourceOf(f))
        try {
          await filling.started
          const stream = o.bytes!.stream(key)
          if (stream) return { stream, size: filling.size() ?? f.fileSize, type, name: f.fileName }
        } catch (e) {
          if (!tooBigToKeep(e)) throw e
        }
      }
      const driveId = apiDriveId(f)
      if (driveId) {
        tokenAhead()
        await crmLetsOpen(f).catch(e => { throw stamped(e, 'crm-check', f) })
        const viaApi = await driveWhole(driveId, f).catch(e => { throw stamped(e, 'drive-api', f) })
        if (viaApi) return viaApi
      }
      let r: Response
      try {
        r = await client.request('GET', `org/files/${encodeURIComponent(f.id)}/raw`)
      } catch (e) {
        if ((e as Error)?.name === 'CrmNotSignedIn') throw stamped(new CrmFilesError(409, 'crm-signin', CRM_FILES_REASONS.signedOut), 'crm-raw', f)
        throw stamped(new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown), 'crm-raw', f)
      }
      if (!r.ok || !r.body) throw stamped(await refusal(r, 'this file'), 'crm-raw', f)
      const len = Number(r.headers.get('content-length'))
      // o813f: looked at BEFORE anything is answered, so Google's virus-scan notice in place of the file is an error, never a download.
      const chunks = crmChunks(r.body, f)
      const head = await chunks.next()
      return {
        stream: Readable.from(
          (async function* () {
            if (!head.done) yield head.value
            yield* chunks
          })(),
          { objectMode: false },
        ),
        size: Number.isFinite(len) && len >= 0 && r.headers.has('content-length') ? len : f.fileSize,
        type: typeOf(f, r),
        name: f.fileName,
      }
    },

    async fileBytes(id, start, length) {
      const g = id.startsWith('gone:readme:') || id.startsWith('kept:') ? goneFile(id) : null
      if (g) {
        if (g.bytes) return g.bytes.subarray(start, start + length)
        const fh = await openFile(g.path as string, 'r')
        try {
          const out = Buffer.alloc(length)
          const { bytesRead } = await fh.read(out, 0, length, start)
          return out.subarray(0, bytesRead)
        } finally {
          await fh.close()
        }
      }
      // ocbbf: when the CRM cannot be asked, a copy kept on this PC (finished, whatever its version) is read instead; a refusal of the CRM is still a refusal.
      const fromKeptCopy = async (): Promise<Buffer | null> => (await o.pins?.()?.readOffline(id, start, length)) ?? null
      // F-451 LOW-2: the copy answers only when the CRM gave NO answer (crm-down: the network, a time-out, a 5xx, its 429/503 back-off; or a failure that is no CRM answer at all) and for a 404 (the CRM no longer shows
      // the file: the copy is the person's own download, "Access removed"). A refusal (401, 403, 409..., or the app signed out) stays a refusal and serves nothing, wherever in this read it came.
      const keptMayAnswer = (e: unknown): boolean => (e instanceof CrmFilesError ? e.code === 'crm-down' || e.code === 'notfound' : (e as Error)?.name !== 'CrmNotSignedIn')
      // ...and (F-451, Lead 7 Dec) when GOOGLE gave no answer for the bytes (it broke), but ONLY where `yesFor` says the CRM's yes was received for this file: it is asked for again here (kept a minute per file, so no new
      // call in a read that has just had it), and a refusal then stays a refusal. Where the yes failed, was refused or was not asked, no site passes `yesFor`.
      const keptAnswer = async (e: unknown, yesFor?: RawFile): Promise<Buffer | null> => {
        if (keptMayAnswer(e)) return await fromKeptCopy()
        if (!yesFor || !GOOGLE_BROKE.has(e as object)) return null
        try {
          await crmLetsOpen(yesFor)
        } catch (y) {
          const kept = await keptAnswer(y)
          if (kept) return kept
          throw stamped(y, 'crm-check', yesFor)
        }
        return await fromKeptCopy()
      }
      let f: RawFile
      let old = false
      try {
        // F-451 step 1: from the list of any age, with no folder list and no upload check (findRaw).
        ;({ f, old } = await stage('list', () => findRaw(id)))
      } catch (e) {
        const kept = await keptAnswer(e)
        if (kept) return kept
        throw e
      }
      // F-451 step 1 (the CRM's yes before bytes, kept): from a list older than STALE_MS the CRM is asked about THAT file before anything kept on this PC (the bytes cache) is served, so a file taken away since is
      // refused as it is for a fresh list. The offline copies the person asked for (Keep on this PC) still answer when the CRM cannot be asked.
      if (old) {
        try {
          await crmLetsOpen(f)
        } catch (e) {
          const kept = await keptAnswer(e)
          if (kept) return kept
          throw stamped(e, 'crm-check', f)
        }
      }
      // o813f / o048b: a file the CRM keeps in Google Drive is read through Google's Drive API (ranged requests, or one whole download below), once the CRM has said yes for this
      // very file.
      const driveId = length > 0 ? apiDriveId(f) : null
      // o4fb7: the bytes cache. A file kept from before (this very version) is read from the disk at once. Otherwise the whole file is fetched ONCE into the cache and every range
      // is read from it as soon as its bytes are there (the in-app drive reads in 4 MiB ranges): always for a file through the CRM's own download, which ignores a range and sent
      // the whole file for each (a 40 MB file was fetched ten times); o048b: for a file through the API up to WHOLE_DOWNLOAD_UPTO (or of unknown size). A bigger one is read
      // range by range (o813f) unless a whole read is already bringing it in, and a range far past what a download has brought gets its own ranged request at once.
      let waitForDownload: (() => Promise<Buffer | null>) | null = null
      if (length > 0 && cacheable(f)) {
        const bytes = o.bytes!
        const key = cacheKey(f)
        let fromCache = bytes.get(key) !== null
        if (!fromCache) {
          let filling = bytes.going(key)
          if (!filling && (!driveId || f.fileSize === null || f.fileSize <= WHOLE_DOWNLOAD_UPTO)) filling = bytes.fill(key, sourceOf(f))
          if (filling) {
            try {
              await stage('fill', () => filling.started)
              fromCache = !driveId || throughCrm.has(key) || start <= filling.written() + AHEAD_BYTES
              // A range far ahead is asked of the API below; should the API not give it, it waits for this download after all.
              if (!fromCache) waitForDownload = () => bytes.read(key, start, length)
            } catch (e) {
              if (!tooBigToKeep(e)) {
                const kept = await keptAnswer(e, f)
                if (kept) return kept
                throw e
              }
            }
          }
        }
        if (fromCache) {
          const b = await bytes.read(key, start, length)
          if (b) return b
        }
      }
      if (driveId) {
        tokenAhead()
        await crmLetsOpen(f).catch(e => { throw stamped(e, 'crm-check', f) })
        const viaApi = await drivePart(driveId, start, length).catch(async (e: unknown) => {
          const kept = await keptAnswer(e, f)
          if (kept) return kept
          throw stamped(e, 'drive-api', f)
        })
        if (viaApi) return viaApi
        const fromDownload = await waitForDownload?.()
        if (fromDownload) return fromDownload
      }
      let r: Response
      try {
        r = await client.request('GET', `org/files/${encodeURIComponent(f.id)}/raw`, { headers: { range: `bytes=${start}-${start + length - 1}` } })
      } catch (e) {
        const kept = await keptAnswer(e)
        if (kept) return kept
        if ((e as Error)?.name === 'CrmNotSignedIn') throw stamped(new CrmFilesError(409, 'crm-signin', CRM_FILES_REASONS.signedOut), 'crm-raw', f)
        throw stamped(new CrmFilesError(502, 'crm-down', CRM_FILES_REASONS.crmDown), 'crm-raw', f)
      }
      if (r.status === 206) {
        const b = Buffer.from(await r.arrayBuffer())
        return b.length > length ? b.subarray(0, length) : b
      }
      if (!r.ok || !r.body) throw stamped(await refusal(r, 'this file'), 'crm-raw', f)
      // The CRM answered the whole file (it ignored the range): read and drop what is before `start`, keep `length`, and stop reading. o813f: Google's virus-scan notice is refused.
      return await sliceOf(crmChunks(r.body, f), start, length)
    },

    async search(q, limit) {
      const needle = q.trim().toLowerCase()
      if (needle.length < 2) return { results: [], more: false }
      const cap = Math.max(1, Math.min(Math.floor(limit) || 50, 200))
      const s = await load()
      const mayUp = [...s.projects.values()].some(p => p.writable) ? await mayUpload() : false
      const has = (name: string) => name.toLowerCase().includes(needle)
      const results: { node: CrmNode; path: string }[] = []
      for (const p of s.projects.values()) if (has(p.name)) results.push({ node: projectNode(p, 0, false), path: homeOf(p).name })
      const groupsSeen = new Map<string, RawGroup[]>()
      for (const f of s.files) {
        if (results.length > cap * 2) break
        if (!has(f.fileName)) continue
        const pid = pidOf(f)
        if (f.folder !== 'projects' || !pid) {
          results.push({ node: fileNode(f, f.folder === 'projects' ? UNCATEGORISED : catOf(f.folder), false, false), path: f.folder === 'projects' ? 'projects / Uncategorised' : isMarketingTag(f.folder) ? MARKETING_FOLDER : f.folder })
          continue
        }
        const p = s.projects.get(pid)
        if (!p) continue
        let groups = groupsSeen.get(pid)
        if (!groups) {
          groups = await groupsOf(pid).catch(() => [])
          groupsSeen.set(pid, groups)
        }
        const place = placeOf(f, new Map([[pid, groups]]))
        const chain: string[] = []
        for (let g = place.parent.startsWith('grp:') ? groups.find(x => x.id === place.parent.split(':')[2]) : undefined; g; g = g.parentId ? groups.find(x => x.id === g!.parentId) : undefined) chain.unshift(g.name)
        results.push({ node: fileNode(f, place.parent, p.writable, mayUp), path: [homeOf(p).name, p.name, ...chain].join(' / ') })
      }
      results.sort((a, b) => a.node.name.localeCompare(b.node.name, undefined, { sensitivity: 'base', numeric: true }) || a.node.id.localeCompare(b.node.id))
      return { results: results.slice(0, cap), more: results.length > cap }
    },

    async find(ask) {
      const s = await load()
      const raw = new Map(s.files.map(f => [fileId(f.id), f]))
      const r = await findFiles(
        {
          files: s.files.map(f => ({ id: fileId(f.id), name: f.fileName, type: f.fileType, size: sizeOf(f), modifiedAt: f.updatedAt ?? f.createdAt, category: f.folder, projectId: f.folder === 'projects' ? pidOf(f) || null : null, groupId: f.groupId })),
          // oe692: each project with the top folder it sits in ("projects" or "Marketing Projects"), for the answer's "where".
          projects: new Map([...s.projects].map(([k, p]) => [k, { id: p.id, name: p.name, home: homeOf(p).name }])),
          groupsOf,
        },
        ask,
      )
      // The sizes the CRM has no record of, for the files answered: Google's metadata (never their bytes), as a folder listing does.
      const unsized = r.files.filter(x => x.size === null).map(x => raw.get(x.id)).filter((f): f is RawFile => !!f)
      if (unsized.length > 0) {
        await learnSizes(unsized)
        for (const x of r.files) if (x.size === null) x.size = sizeOf(raw.get(x.id)!)
      }
      return r
    },

    async versions(id) {
      if (id.startsWith('gone:readme:') || id.startsWith('kept:')) return []
      const { f } = await findFile(id)
      const j = await getJson(`org/files/${encodeURIComponent(f.id)}/versions`, 'the versions')
      const arr = Array.isArray(j) ? j : isObject(j) && Array.isArray(j.versions) ? j.versions : []
      const out: CrmVersion[] = []
      for (const v of arr) {
        if (!isObject(v)) continue
        out.push({ number: num(v.versionNumber) ?? out.length + 1, name: text(v.fileName) || f.fileName, size: num(v.fileSize), createdAt: iso(v.createdAt) ?? new Date(0).toISOString(), ...(text(v.createdByName) ? { by: text(v.createdByName) } : {}) })
      }
      return out.sort((a, b) => b.number - a.number)
    },

    async upload(parent, name, type, stream, size, via) {
      try {
        checkSize(size)
        needName(name)
        // F-408: into a person's space (the bytes go to Drive the CRM's usual way; open or locked as the setting says)
        const personal = users.owns(parent)
        if (personal) users.target(parent)
        else asFolderParts(parent)
        const pn = await nodeOf(parent)
        await needRight(pn, 'upload', 'add files')
        await needFree(parent, name)
        return await track(o.syncLog, { direction: 'up', via: via ?? 'drive', name, folder: pn.name, size }, async () => recordNew(parent, name, type, size, await pushToDrive(name, type, stream, size, personal ? usersShare() : true)))
      } catch (e) {
        discard(stream, size)
        throw e
      }
    },

    async version(id, name, type, stream, size, via) {
      try {
        checkSize(size)
        if (name) needName(name)
        const { f, node } = await findFile(id)
        await needRight(node, 'version', 'save a new version of this file')
        return await track(o.syncLog, { direction: 'up', via: via ?? 'drive', name: name || f.fileName, folder: '', size }, async () => recordVersion(id, type, size, await pushToDrive(name || f.fileName, type || f.fileType || '', stream, size, id.startsWith('ufile:') ? usersShare() : true)))
      } catch (e) {
        discard(stream, size)
        throw e
      }
    },

    async folder(parent, name) {
      if (users.owns(parent)) return users.folder(parent, name)
      needName(name)
      const { pid, gid } = asFolderParts(parent)
      const pn = await nodeOf(parent)
      await needRight(pn, 'mkdir', 'make a folder')
      await needFree(parent, name)
      const r = await call('POST', 'org/file-groups', 'this folder', { json: { project_id: pid, name: name.trim(), ...(gid ? { parent_id: gid } : {}) } })
      const rec: unknown = await r.json().catch(() => null)
      invalidate(pid)
      const g = isObject(rec) ? (isObject(rec.group) ? rec.group : rec) : {}
      const newId = text(g.id)
      if (newId) return await refreshed(grpId(pid, newId))
      const kids = (await childrenOf(parent)).children
      const hit = kids.find(c => sameName(c.name, name))
      if (!hit) throw new CrmFilesError(502, 'failed', 'The CRM made the folder but did not show it.')
      return hit
    },

    async rename(id, name) {
      if (users.owns(id)) return users.rename(id, name)
      needName(name)
      const n = await nodeOf(id)
      await needRight(n, 'rename', 'rename this')
      if (n.parentId) await needFree(n.parentId, name, id)
      if (n.kind === 'file') {
        await call('PATCH', `org/files/${encodeURIComponent(id.slice(5))}/rename`, 'the new name', { json: { file_name: name.trim() } })
        invalidate()
      } else if (n.kind === 'group') {
        const [, pid, gid] = id.split(':')
        await call('PATCH', `org/file-groups/${encodeURIComponent(gid)}`, 'the new name', { json: { name: name.trim() } })
        invalidate(pid)
      } else throw new CrmFilesError(403, 'forbidden', 'This is the CRM’s own and is not renamed here.')
      return refreshed(id)
    },

    async move(id, to) {
      if (users.owns(id)) return users.move(id, to)
      if (users.owns(to)) throw new CrmFilesError(403, 'forbidden', USERS_REFUSALS.fromProject)
      const { f, node, project } = await findFile(id)
      await needRight(node, 'move', 'move this')
      if (!project) throw new CrmFilesError(403, 'forbidden', 'Only files in a project can be moved.')
      const dest = asFolderParts(to)
      if (dest.pid !== project.id) throw new CrmFilesError(403, 'forbidden', 'A file is moved inside its own project.')
      if (node.parentId === to) return node
      await needFree(to, f.fileName, id)
      await call('PATCH', `org/files/${encodeURIComponent(f.id)}/group`, 'the move', { json: { group_id: dest.gid } })
      invalidate(project.id)
      return refreshed(id)
    },

    users: { supported: () => users.supported() },
  }
  // F-408: a delete is a DISABLE, in a personal space only; anywhere else it is refused as ever. The method is there only when the Users folder is asked for (the option `usersFolder`), so a
  // service made without it has no delete-like method at all, as before ("has no delete at all").
  if (o.usersFolder) {
    service.remove = async id => {
      if (users.owns(id)) return users.remove(id)
      throw new CrmFilesError(403, 'nodelete', CRM_FILES_REASONS.noDelete)
    }
  }
  service.callTally = () => tally
  // F-451 step 0: a read that went over the network says where its time went (the CRM's list, the CRM's yes, the Google token, Google's first answer, the body): one line, no name, no id. Reads served from the
  // bytes cache or a kept copy are not told (they are fast and many); a read that is slow or failed always is.
  const readNow = new Map<string, number>()
  const rawFileBytes = service.fileBytes.bind(service)
  service.fileBytes = (id, start, length) =>
    readWithStages(
      now,
      () => rawFileBytes(id, start, length),
      (stages, totalMs, ok) => {
        const net = ['yes', 'token', 'google', 'body', 'fill'].some(n => stages.has(n)) || stages.ms('list') >= 250
        if (!net && ok) return
        const t = now()
        const first = !(t - (readNow.get(id) ?? -Infinity) < 60_000)
        readNow.set(id, t)
        if (readNow.size > 300) readNow.delete(readNow.keys().next().value as string)
        if (ok && !first && totalMs < 700) return
        speedLog.note(`crm read: ${ok ? 'ok' : 'FAILED'}, ${first ? 'first of this file lately' : 'again'}, total ${Math.round(totalMs)} ms (${stages.words()})`)
      },
    )
  return service
}
