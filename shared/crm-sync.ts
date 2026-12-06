// F-415 (slice 1): what this PC says about syncing with the CRM, as the agent's one read-only route (GET sync/log) answers it, and the words the Sync tab of /drive uses.
// Pure (no node, no React), so the agent's recorder (agent/crm-files/sync-log.ts), the page and the tests use the SAME readers and the SAME words.
//
// Two lists: the transfers in flight right now ("active"), and a bounded history of finished ones. Names and counts only: never file content, never a secret.

/** The history keeps at most this many finished transfers... */
export const CRM_SYNC_KEEP = 200
/** ...and none older than this many days (the oldest are dropped first). */
export const CRM_SYNC_DAYS = 7

/** Up = from this PC to the CRM; down = from the CRM to this PC. */
export type CrmSyncDirection = 'up' | 'down'
/**
 * F-429: which way a transfer was made. 'drive' = the CRM drive (the drive, the saves kept for it, "This PC's folder", and what a person sends through the page); 'folder' = the CRM Files folder in File Explorer.
 * OPTIONAL and additive: a line recorded before this build has none (nothing in an old line tells the two apart safely: it holds a name, a folder, a size, a time and no source), and the page shows it with the drive's.
 */
export type CrmSyncVia = 'drive' | 'folder'
export const CRM_SYNC_VIA: readonly CrmSyncVia[] = ['drive', 'folder']
export type CrmSyncResult = 'done' | 'failed'

/** A transfer going on now. */
export interface CrmSyncActive {
  id: string
  direction: CrmSyncDirection
  /** F-429: where it came from; absent on a line recorded before it existed. */
  via?: CrmSyncVia
  name: string
  /** The folder it is in (the CRM folder going up, the synced folder going down); '' when not known. */
  folder: string
  /** Bytes in all; null when not known. */
  size: number | null
  /** Bytes so far; null when not known (an upload goes in one piece and does not say). */
  bytes: number | null
  /** When it started (ISO time). */
  since: string
}

/** A finished transfer. */
export interface CrmSyncDone {
  id: string
  direction: CrmSyncDirection
  /** F-429: where it came from; absent on a line recorded before it existed. */
  via?: CrmSyncVia
  name: string
  folder: string
  size: number | null
  result: CrmSyncResult
  /** Plain words for why it failed; null when it went through. */
  reason: string | null
  /** When it finished (ISO time). */
  at: string
}

export interface CrmSyncView {
  active: CrmSyncActive[]
  /** Newest first. */
  history: CrmSyncDone[]
  /** The bounds the agent keeps (so the page says the same numbers the agent uses). */
  keep: number
  days: number
}

export const emptySyncView = (): CrmSyncView => ({ active: [], history: [], keep: CRM_SYNC_KEEP, days: CRM_SYNC_DAYS })

/** The longest a name, folder or reason is kept. */
export const SYNC_NAME_MAX = 255
export const SYNC_REASON_MAX = 200

/**
 * Characters that show nothing and only change how their neighbours are drawn: the direction marks (LRM, RLM, the Arabic letter mark), the direction embeddings and isolates, the zero width space, the word
 * joiner and the invisible operators, the byte order mark and the Mongolian vowel separator. A file name from the CRM can carry them to reorder the text next to it, so they are dropped, with NO blank in
 * their place. The zero width joiner and non-joiner (U+200D, U+200C) stay: Marathi, Hindi and Persian words and emoji need them.
 */
export const isInvisibleSyncChar = (c: number): boolean =>
  c === 0x200b || c === 0x200e || c === 0x200f || c === 0x061c || (c >= 0x2060 && c <= 0x2064) || c === 0xfeff || c === 0x180e || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)

/** A text for the list: control and invisible characters dropped, runs of blanks made one, cut at `max` characters (by code points). Anything that is not a text is ''. */
export function cleanSyncText(v: unknown, max: number): string {
  if (typeof v !== 'string') return ''
  let out = ''
  let blank = false
  for (const ch of v) {
    const c = ch.codePointAt(0) ?? 0
    if (isInvisibleSyncChar(c)) continue
    const control = c < 32 || (c >= 127 && c < 160) || c === 0x2028 || c === 0x2029
    if (control || c === 32) {
      blank = out !== ''
      continue
    }
    if (blank) out += ' '
    blank = false
    out += ch
  }
  const cut = [...out]
  return cut.length > max ? cut.slice(0, max).join('') : out
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const count = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.floor(x) : null)
const isoOf = (x: unknown): string | null => (typeof x === 'string' && Number.isFinite(Date.parse(x)) ? x : null)
const directionOf = (x: unknown): CrmSyncDirection | null => (x === 'up' || x === 'down' ? x : null)
const idOf = (x: unknown): string | null => (typeof x === 'string' && x.length > 0 && x.length <= 64 ? x : null)
/** The source of a line, or null for anything that is not one of the two (a line from an older agent, or something made up: it is left out, not guessed). */
export const syncViaOf = (x: unknown): CrmSyncVia | null => (x === 'drive' || x === 'folder' ? x : null)

export function readSyncActive(x: unknown): CrmSyncActive | null {
  if (!isObject(x)) return null
  const id = idOf(x.id)
  const direction = directionOf(x.direction)
  const since = isoOf(x.since)
  const name = cleanSyncText(x.name, SYNC_NAME_MAX)
  if (!id || !direction || !since || !name) return null
  const via = syncViaOf(x.via)
  return { id, direction, ...(via ? { via } : {}), name, folder: cleanSyncText(x.folder, SYNC_NAME_MAX), size: count(x.size), bytes: count(x.bytes), since }
}

export function readSyncDone(x: unknown): CrmSyncDone | null {
  if (!isObject(x)) return null
  const id = idOf(x.id)
  const direction = directionOf(x.direction)
  const at = isoOf(x.at)
  const name = cleanSyncText(x.name, SYNC_NAME_MAX)
  const result = x.result === 'done' || x.result === 'failed' ? x.result : null
  if (!id || !direction || !at || !name || !result) return null
  const reason = result === 'failed' ? cleanSyncText(x.reason, SYNC_REASON_MAX) || 'It did not go through.' : null
  const via = syncViaOf(x.via)
  return { id, direction, ...(via ? { via } : {}), name, folder: cleanSyncText(x.folder, SYNC_NAME_MAX), size: count(x.size), result, reason, at }
}

/** What the route answered (or what the agent's file holds), tolerantly: a line that is not understood is left out; something that is not an object is null. */
export function readSyncView(x: unknown): CrmSyncView | null {
  if (!isObject(x)) return null
  const list = <T>(v: unknown, read: (e: unknown) => T | null): T[] => (Array.isArray(v) ? v.map(read).filter((e): e is T => e !== null) : [])
  return {
    active: list(x.active, readSyncActive),
    history: list(x.history, readSyncDone),
    keep: count(x.keep) ?? CRM_SYNC_KEEP,
    days: count(x.days) ?? CRM_SYNC_DAYS,
  }
}

// ---- the page's words ------------------------------------------------------------------------------------------------------------------

/** F-429: a line's source as the page reads it: the one it has, or the drive's for a line recorded before there was one (nothing in it says otherwise). */
export const syncViaWhere = (e: { via?: CrmSyncVia }): CrmSyncVia => e.via ?? 'drive'

/** F-429: the log as ONE of the two places sees it: only the transfers of that source (a line with none is the drive's). Everything else in the view (the bounds) is as it was. */
export function syncViewVia(view: CrmSyncView, via: CrmSyncVia): CrmSyncView {
  return { ...view, active: view.active.filter(a => syncViaWhere(a) === via), history: view.history.filter(h => syncViaWhere(h) === via) }
}

export type CrmSyncFilter = 'all' | 'up' | 'down' | 'failed'
export const CRM_SYNC_FILTERS: readonly { id: CrmSyncFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'up', label: 'Up' },
  { id: 'down', label: 'Down' },
  { id: 'failed', label: 'Failed' },
]
export const syncFilterOf = (v: unknown): CrmSyncFilter => CRM_SYNC_FILTERS.find(f => f.id === v)?.id ?? 'all'

export function filterSyncHistory(history: readonly CrmSyncDone[], filter: CrmSyncFilter): CrmSyncDone[] {
  switch (filter) {
    case 'up':
      return history.filter(h => h.direction === 'up')
    case 'down':
      return history.filter(h => h.direction === 'down')
    case 'failed':
      return history.filter(h => h.result === 'failed')
    default:
      return [...history]
  }
}

export function syncFilterCounts(history: readonly CrmSyncDone[]): Record<CrmSyncFilter, number> {
  return {
    all: history.length,
    up: history.filter(h => h.direction === 'up').length,
    down: history.filter(h => h.direction === 'down').length,
    failed: history.filter(h => h.result === 'failed').length,
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * The big calm line at the top of the Sync tab. `active` = transfers going on now; `waiting` = saves kept on this PC that wait for the CRM; `problems` = saves the CRM refused.
 * `known` is false when the agent could not say what is syncing (an older agent, or it did not answer): then "Nothing is syncing" is never said (it would be a guess); the cards below say the rest.
 * `calm` is true only when there is nothing going on and nothing that needs a look.
 */
export function syncHeadline(n: { active: number; waiting: number; problems: number; known?: boolean; own?: boolean; failed?: number; folder?: boolean }): { line: string; calm: boolean } {
  if (n.active > 0) return { line: `${plural(n.active, 'file', 'files')} syncing now`, calm: false }
  if (n.known === false) return { line: 'What is syncing is not known right now.', calm: false }
  if (n.problems > 0) return { line: `Nothing is syncing. ${plural(n.problems, 'file needs', 'files need')} a look.`, calm: false }
  if (n.waiting > 0) return { line: `Nothing is syncing right now. ${plural(n.waiting, 'save waits', 'saves wait')} for the CRM.`, calm: false }
  // `own`: a person's own Sync tab (what they sent through the page): it cannot speak for the PC's drive. It has no waiting list, so a file of theirs that did not go up is only in their History: the line never says
  // "up to date" over it (N4, Agent 14, 5 Dec) and says how many, so they look.
  if (n.own === true && (n.failed ?? 0) > 0) return { line: `Nothing is syncing. ${plural(n.failed ?? 0, 'file you sent did not go up', 'files you sent did not go up')}: see History.`, calm: false }
  if (n.own === true) return { line: 'Nothing is syncing. Everything you sent through this page is up to date.', calm: true }
  // F-429: Sync > CRM Files has its own list (the lines the folder recorded): it speaks for the folder, not for the PC.
  if (n.folder === true) return { line: 'Nothing is syncing in the CRM Files folder right now.', calm: true }
  return { line: 'Nothing is syncing. Everything on this PC is up to date.', calm: true }
}

/** How far a transfer has got, 0 to 100, or null when it does not say. */
export function syncPercent(a: Pick<CrmSyncActive, 'size' | 'bytes'>): number | null {
  if (a.size === null || a.bytes === null || a.size <= 0) return null
  return Math.max(0, Math.min(100, Math.floor((a.bytes / a.size) * 100)))
}

/** The one plain line a person's own Sync tab says first, so nobody thinks the drive is idle (the Lead's wording). */
export const SYNC_OWN_LINE = "This shows what you send through this page. This PC's own drive and waiting list are kept by an owner."

export const syncDirectionWords = (d: CrmSyncDirection): string => (d === 'up' ? 'Up to the CRM' : 'Down from the CRM')

/**
 * The saves the waiting list (the spool) says are going up NOW that the sync log has not shown yet. A save is 'sending' in the spool from the moment the sender takes it, but the log begins only
 * inside the upload, after the checks that ask the CRM (a listing, the rights): seconds on a cold or slow CRM. In that gap the log alone would say nothing is syncing. A save the log already shows
 * (an upload with the same name, case aside; one for one, so two saves of one name need two lines) is not counted twice. With no log at all (an older agent) every 'sending' save is returned.
 */
export function syncSendingOnly<T extends { name: string; state: string }>(view: CrmSyncView | null, spool: readonly T[]): T[] {
  const shown = new Map<string, number>()
  for (const a of view?.active ?? []) if (a.direction === 'up') shown.set(a.name.toLowerCase(), (shown.get(a.name.toLowerCase()) ?? 0) + 1)
  const out: T[] = []
  for (const e of spool) {
    if (e.state !== 'sending') continue
    const key = cleanSyncText(e.name, SYNC_NAME_MAX).toLowerCase()
    const n = shown.get(key) ?? 0
    if (n > 0) shown.set(key, n - 1)
    else out.push(e)
  }
  return out
}

/**
 * The numbers the Sync tab says, from the agent's sync log and the waiting list (the spool). `active` is what the log says is going on now PLUS the saves the spool says are going up that the
 * log has not shown yet (syncSendingOnly); an agent that has no log (older) is asked through the spool alone, where a save that is going up now has the state 'sending'. `waiting` = saves that wait for the CRM; `problems` = saves the CRM refused; `keptHere` = saves a
 * .driveignore rule keeps on this PC (not a problem, not waiting); `failed` = failed lines in the history.
 */
export function syncCounts(view: CrmSyncView | null, spool: readonly { name: string; state: string }[]): { active: number; waiting: number; problems: number; keptHere: number; failed: number } {
  return {
    active: (view ? view.active.length : 0) + syncSendingOnly(view, spool).length,
    waiting: spool.filter(e => e.state === 'waiting' || e.state === 'unreachable').length,
    problems: spool.filter(e => e.state === 'refused').length,
    keptHere: spool.filter(e => e.state === 'ignored').length,
    failed: view ? view.history.filter(h => h.result === 'failed').length : 0,
  }
}
