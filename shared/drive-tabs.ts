import { tabAfterKey, tabFromParam } from './accounts-tabs.ts'
import { isFirstOwner } from './auth.ts'

// F-415 (slice 1): the tabs of the /drive page: Files (what the page was: unchanged, the default), Sync (what is syncing on this PC) and Drive ignore (the rules for what stays on this PC; slice 1 has a
// short note here, the settings come next). The open tab is in the address (?tab=sync) so a reload, a link and Back keep it. The pure rules are here; the strip is src/crm-files/DriveTabs.tsx.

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
 * Who is offered the tabs: the FIRST owner only, because the Sync tab's route (GET sync/log) answers only him (by his id, as the waiting list does: another person, a second owner included, is refused with
 * 403 admin-only). A second owner or any other person sees the CRM files page as before, with no strip, and the Sync route is never asked for them (it would be refused every 2 seconds).
 */
export const canSeeSyncTabs = (person: { id?: string; canSeeAll?: boolean } | null | undefined): boolean => person?.canSeeAll === true && isFirstOwner(person)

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
