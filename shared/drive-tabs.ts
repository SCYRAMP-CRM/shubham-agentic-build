import { tabAfterKey, tabFromParam } from './accounts-tabs.ts'
import { isFirstOwner } from './auth.ts'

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

/** The tab an address asks for (?tab=sync): that one if it exists, else Files. */
export const driveTabFromParam = (raw: string | null): DriveTabId => tabFromParam(DRIVE_TAB_IDS, raw) as DriveTabId

/** The address's query with the tab set: Files keeps the address plain (no ?tab); everything else in it (the folder that is open) stays. */
export function withDriveTab(search: URLSearchParams, id: DriveTabId): URLSearchParams {
  const q = new URLSearchParams(search)
  if (id === DRIVE_TAB_DEFAULT) q.delete('tab')
  else q.set('tab', id)
  return q
}

/** What a key does on the focused tab: see accounts-tabs.ts (arrows, Home, End). */
export const driveTabAfterKey = (current: DriveTabId, key: string): DriveTabId | null => tabAfterKey(DRIVE_TAB_IDS, current, key) as DriveTabId | null
