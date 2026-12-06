import { tabAfterKey, tabFromParam } from './accounts-tabs.ts'
import { isFirstOwner } from './auth.ts'
import { CRM_CLOUD_REASONS } from './crm-cloud.ts'

// F-415 (slice 1): the tabs of the /drive page: Files (what the page was: unchanged, the default), Sync (what is syncing on this PC) and Drive ignore (the rules for what stays on this PC: slice 2 job 3 made it real). The open tab is in the address (?tab=sync) so a reload, a link and Back keep it. The pure rules are here; the strip is src/crm-files/DriveTabs.tsx.

export const DRIVE_TABS = [
  { id: 'files', label: 'Files', blurb: 'The CRM files, as the CRM shows them, and the settings of this PC\'s drive.' },
  { id: 'sync', label: 'Sync', blurb: 'What this PC is syncing with the CRM now, what waits, and what has been synced.' },
  { id: 'ignore', label: 'Drive ignore', blurb: 'What stays on this PC and is never sent to the CRM.' },
] as const

export type DriveTabId = (typeof DRIVE_TABS)[number]['id']
export const DRIVE_TAB_IDS: readonly DriveTabId[] = DRIVE_TABS.map(t => t.id)
/** The tab that opens when the address names none (or names one that does not exist). */
export const DRIVE_TAB_DEFAULT: DriveTabId = 'files'

/**
 * Who is who on /drive (F-415 slice 2, his rule: "everyone should be able to see the sync tab for a device or at least their own device"). Three kinds of signed-in person, by the app's own rules:
 *  - 'owner': the FIRST owner (Shubham, by his id; an administrator who sees all). This PC's drive, waiting list, synced folder and settings are his.
 *  - 'second-owner': an administrator who is not the first owner (owners.json). On the PC's own things he is a person like any other: the agent refuses him them (403 admin-only).
 *  - 'member': any other signed-in person.
 * A client seat cannot sign in to the app at all, and nobody signed in is refused by the agent, so neither has a role (null).
 */
export type DriveRole = 'owner' | 'second-owner' | 'member'

export function driveRole(person: { id?: string; canSeeAll?: boolean } | null | undefined): DriveRole | null {
  if (!person) return null
  if (person.canSeeAll === true) return isFirstOwner(person) ? 'owner' : 'second-owner'
  return 'member'
}

/** Whether the strip Files | Sync | Drive ignore is offered: to every signed-in person (the first owner's tabs and everyone's own). */
export const canSeeSyncTabs = (person: { id?: string; canSeeAll?: boolean } | null | undefined): boolean => driveRole(person) !== null

/** What a tab draws, by name: the table the tests pin (role x tab x section). */
export type DriveSection = 'files-browse' | 'sync-now' | 'sync-history' | 'sync-waiting' | 'sync-problems' | 'sync-own-line' | 'sync-settings' | 'sync-settings-line' | 'ignore-rules' | 'ignore-kept' | 'ignore-kept-line' | 'ignore-how'

/**
 * Who sees which section of which tab. Everyone sees the files they may see (the CRM decides) and the Sync tab for their own device; the PC's own settings (the drive, the synced folder, the uploads, the copies kept
 * here, Users files: 'sync-settings', on the Sync tab since slice 2) and the waiting and problems lists of the PC are the FIRST owner's alone, because the agent answers only him for them. A person's Sync tab says in
 * one line what it shows and in another whose the settings are.
 */
export function driveSections(role: DriveRole | null, tab: DriveTabId): readonly DriveSection[] {
  if (role === null) return []
  const owner = role === 'owner'
  switch (tab) {
    case 'files':
      return ['files-browse']
    case 'sync':
      return owner ? ['sync-now', 'sync-history', 'sync-waiting', 'sync-problems', 'sync-settings'] : ['sync-own-line', 'sync-now', 'sync-history', 'sync-settings-line']
    case 'ignore':
      // Everyone sees the rules in force for them. The list of files kept on THIS PC because of a rule is the first owner's (the agent answers only him for the waiting list it comes from): everyone else has one line
      // that says what a kept-here file is. How the ignore works (the built-in list's switch, the rules editor with its Save) is the first owner's alone.
      return owner ? ['ignore-rules', 'ignore-kept', 'ignore-how'] : ['ignore-rules', 'ignore-kept-line']
  }
}

// F-429 (Shubham, 5 Dec: "Within Sync there are two tabs that should be File Explorer, CRM files, and then Drive. All the settings for Drive should be in Drive and all settings for File Explorer should be in File
// Explorer."): INSIDE the Sync tab a small side menu, "Sync" (what is going on now) and "Sync settings" (the owner's), and under each of them two tabs: CRM Files (the folder in File Explorer, Windows only) FIRST and
// Drive second. The pure rules are here (which card lives in which of the four places, who sees what, what opens first); the page is src/crm-files/SyncArea.tsx.

export const SYNC_VIEWS = [
  { id: 'sync', label: 'Sync', blurb: 'What this PC is syncing with the CRM now, what waits, and what has been synced.' },
  { id: 'settings', label: 'Sync settings', blurb: 'How this PC syncs with the CRM. Only an owner sees these.' },
] as const
export type SyncViewId = (typeof SYNC_VIEWS)[number]['id']
export const SYNC_VIEW_IDS: readonly SyncViewId[] = SYNC_VIEWS.map(v => v.id)
export const SYNC_VIEW_DEFAULT: SyncViewId = 'sync'

/** CRM Files first, Drive second (his order). */
export const SYNC_PARTS = [
  { id: 'crm-files', label: 'CRM Files', blurb: 'The CRM Files folder in File Explorer (Windows only).' },
  { id: 'drive', label: 'Drive', blurb: 'The CRM drive.' },
] as const
export type SyncPartId = (typeof SYNC_PARTS)[number]['id']
export const SYNC_PART_IDS: readonly SyncPartId[] = SYNC_PARTS.map(p => p.id)

/** The cards of the Sync tab, by name (one name for each card or list the page draws; a card is in exactly ONE of the four places). */
export type SyncCardId = 'log' | 'folder-log' | 'cloud-status' | 'cloud-switch' | 'offline-store' | 'drive' | 'folder-sync' | 'access-removed' | 'uploads' | 'users-files'

/**
 * The four places and what each holds, in the order drawn. The Explorer folder's own status and its own history of what it sent and brought ('folder-log': the sync log's lines whose source is the folder) are Sync > CRM Files; the drive's transfer log (the lines whose source is the drive, and any line recorded before sources were kept), the saves waiting and the failed ones are Sync > Drive; the folder's
 * switch, the folder, what turning it off does, the old registration AND the offline copies (the limit) are Sync settings > CRM Files; the drive's own settings, the older synced folder, Access removed, the uploads
 * and the Users folder are Sync settings > Drive.
 */
export const SYNC_PLACES: Readonly<Record<SyncViewId, Readonly<Record<SyncPartId, readonly SyncCardId[]>>>> = {
  sync: { 'crm-files': ['cloud-status', 'folder-log'], drive: ['log'] },
  settings: { 'crm-files': ['cloud-switch', 'offline-store'], drive: ['drive', 'folder-sync', 'access-removed', 'uploads', 'users-files'] },
}

/** A single calm line that stands in for (or sits above) cards that are not there for this person or this PC. */
export type SyncLine = 'windows-only' | 'owner-folder' | 'owner-settings'

export const SYNC_LINES: Readonly<Record<SyncLine, string>> = {
  'windows-only': CRM_CLOUD_REASONS.unsupported,
  'owner-folder': "The CRM Files folder in File Explorer belongs to this PC's owner. What you send through this page is under Drive.",
  'owner-settings': 'The settings are kept by an owner.',
}

/**
 * What a place draws for this person on this PC. The first owner sees all four places on a Windows PC. On a PC that is not Windows the CRM Files folder does not exist: Sync > CRM Files is the one calm line, and
 * Sync settings > CRM Files has that line and the offline copies (the page's own store: it works on any PC, so it stays within reach). Everyone else sees Sync for their own device (the log of what they sent through the
 * page, under Drive) and one line where the owner's things would be.
 */
export function syncPlace(role: DriveRole | null, view: SyncViewId, part: SyncPartId, windows: boolean): { cards: readonly SyncCardId[]; line: SyncLine | null } {
  if (role === null) return { cards: [], line: null }
  if (role !== 'owner') {
    if (view === 'settings') return { cards: [], line: 'owner-settings' }
    return part === 'drive' ? { cards: SYNC_PLACES.sync.drive.filter(c => c === 'log'), line: null } : { cards: [], line: 'owner-folder' }
  }
  const cards = SYNC_PLACES[view][part]
  if (part === 'crm-files' && !windows) return { cards: cards.filter(c => c === 'offline-store'), line: 'windows-only' }
  return { cards, line: null }
}

/** The tab that opens first when the address names none: CRM Files on a Windows PC for its owner, Drive everywhere else (the folder is Windows only, and it is the owner's). */
export const syncPartDefault = (role: DriveRole | null, windows: boolean): SyncPartId => (role === 'owner' && windows ? 'crm-files' : 'drive')

export const syncViewFromParam = (raw: string | null): SyncViewId => tabFromParam(SYNC_VIEW_IDS, raw) as SyncViewId
/** The part the address names, or null when it names none (then {@link syncPartDefault} decides). */
export const syncPartFromParam = (raw: string | null): SyncPartId | null => (raw !== null && (SYNC_PART_IDS as readonly string[]).includes(raw) ? (raw as SyncPartId) : null)

/** The address with the place set: Sync (the first view) keeps the address plain; the part is written when it is chosen. Everything else in the address stays. */
export function withSyncPlace(search: URLSearchParams, place: { view?: SyncViewId; part?: SyncPartId }): URLSearchParams {
  const q = new URLSearchParams(search)
  if (place.view !== undefined) {
    if (place.view === SYNC_VIEW_DEFAULT) q.delete('view')
    else q.set('view', place.view)
  }
  if (place.part !== undefined) q.set('part', place.part)
  return q
}

/** The address of a place on /drive (a link from another tab: e.g. a row's "Raise the limit"). */
export const syncPlaceHref = (view: SyncViewId, part: SyncPartId): string => `/drive?${withSyncPlace(new URLSearchParams({ tab: 'sync' }), { view, part }).toString()}`

/** The tab an address asks for (?tab=sync): that one if it exists, else Files. */
export const driveTabFromParam = (raw: string | null): DriveTabId => tabFromParam(DRIVE_TAB_IDS, raw) as DriveTabId

/** The address's query with the tab set: Files keeps the address plain (no ?tab); everything else in it (the folder that is open) stays. */
export function withDriveTab(search: URLSearchParams, id: DriveTabId): URLSearchParams {
  const q = new URLSearchParams(search)
  if (id === DRIVE_TAB_DEFAULT) q.delete('tab')
  else q.set('tab', id)
  // F-429: the place inside Sync (?view, ?part) belongs to the Sync tab alone: leaving it clears them.
  if (id !== 'sync') {
    q.delete('view')
    q.delete('part')
  }
  return q
}

/** What a key does on the focused tab: see accounts-tabs.ts (arrows, Home, End). */
export const driveTabAfterKey = (current: DriveTabId, key: string): DriveTabId | null => tabAfterKey(DRIVE_TAB_IDS, current, key) as DriveTabId | null
