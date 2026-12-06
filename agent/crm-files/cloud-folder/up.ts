import { isSideName } from '../dav-crm.ts'
import { buildRulesByFolder, createMatcher, type DriveignoreFile } from '../driveignore.ts'
import { baseOf, dirOf, keyOf, plan as syncPlan, REMOVED_DIR, type LocalScan, type Placed, type SyncAction, type SyncNote, type SyncState } from '../local-sync-plan.ts'
import { ATTR } from './codes.ts'
import { USERS_ID } from '../users-space.ts'
import { relKey, timeOf, UNKNOWN_VERSION, winRel, type PlacedItem, type PlaceState } from './plan.ts'
import type { PlaceholderInfo, ScanEntry } from './protocol.ts'
import { personOfId, USERS_WORDS } from './users-part.ts'

// F-420 phase 2: the WRITE side's PURE half (nothing here touches the disk, Windows or the CRM). Files made or changed in the cloud folder go up to the CRM by the SAME decisions as "This PC's
// folder" (local-sync-plan.ts `plan`, reused as it is, not rebuilt): a new file into its folder, a changed one as a new version, a folder made in a project, a file renamed or moved with the same
// bytes, only once it has been still for 10 s and no editor holds it, editor and system files and .driveignore rules never, a category / Uncategorised / a read-only project keeps it on this
// PC with the reason, changed on both sides = both kept (this PC's beside the CRM's as "<name> (conflict, <PC>, <date>)").
//
// What is the cloud folder's own here (the rest is plan()'s):
//   - WHAT CHANGED HERE. Most files in this folder have no bytes on this PC (placeholders), so the bytes cannot be compared. The cheap first look is the size and write time against the record
//     of the file when it was last in step (like local-sync); a file that differs is then asked of WINDOWS: a placeholder that holds only the CRM's bytes (in sync, nothing written:
//     ModifiedDataSize 0) and still carries its own CRM id was not changed (its record takes the new size and time: a CRM update, the first look after phase 1); anything else is changed here
//     (bytes written into it, or a program's save that replaced it with a plain file).
//   - IDENTITY. A placeholder carries its CRM id. A renamed or moved file is checked by it (plan() pairs a missing file with a new one of the same size; the id makes it sure), and a renamed or
//     moved FOLDER is found by it alone (plan() has no folder renames: "This PC's folder" sees a new folder and moved files).
//   - STATES. What Explorer shows on a file of the write side: 'syncing' (it goes up: Windows' own sync arrows), 'waiting' (it goes up later by itself: an orange clock), 'failed' (it does not go
//     up by itself: a red x; the plain reason is on the /drive page, never in the icon).

export type UpState = 'syncing' | 'waiting' | 'failed'

/** How long a failed send waits before the next try: 1 min, doubling, at most 2 h ("This PC's folder"'s rule, local-sync.ts `failed`). */
export function retryAfterMs(failures: number): number {
  return Math.min(2 * 3600_000, 60_000 * 2 ** (Math.max(1, failures) - 1))
}

export const slashRel = (rel: string) => rel.split('\\').join('/')
export const backRel = (rel: string) => rel.split('/').join('\\')
const isDirAttr = (a: number) => (a & ATTR.DIRECTORY) !== 0
const isPlaceholderAttr = (a: number) => (a & ATTR.REPARSE_POINT) !== 0
const cloudOnlyAttr = (a: number) => (a & (ATTR.OFFLINE | ATTR.RECALL_ON_DATA_ACCESS)) !== 0
/** F-420 fixes (F3): the top folder "Removed in CRM" (as "This PC's folder" has it) and everything in it: files the CRM no longer lists, kept here; never sent up, never looked at by plan(). */
export const underRemoved = (rel: string): boolean => rel.split(/[\\/]/)[0].toLowerCase() === REMOVED_DIR.toLowerCase()
/** At most this many files are asked of Windows per look (one open each); the rest at the next look. */
export const INFO_PER_LOOK = 5_000

/** The placed items by path (lower case): what is at a path, by the agent's own record. */
function byPath(state: PlaceState): Map<string, { id: string; it: PlaceState['items'][string] }> {
  const m = new Map<string, { id: string; it: PlaceState['items'][string] }>()
  for (const [id, it] of Object.entries(state.items)) m.set(relKey(it.rel), { id, it })
  return m
}

/**
 * Which entries Windows must be asked about (its word on the placeholder and the CRM id it carries): a placed file whose size or write time is not its record's (or whose record has none
 * yet), a placeholder (file or folder) at a path the agent did not place (moved or renamed here?), and every placed file whose record waits to be settled. Links are never asked about.
 */
export function infoCandidates(entries: readonly ScanEntry[], state: PlaceState): string[] {
  const at = byPath(state)
  const out: string[] = []
  for (const [rel, attrs, size, mtime] of entries) {
    // F-430 part B: what the ignore rules keep out (marked excluded) is never asked of Windows: it is nobody's in the CRM
    if (attrs === ATTR.INVALID || out.length >= INFO_PER_LOOK || underRemoved(rel) || isExcludedAttr(attrs)) continue
    const mine = at.get(relKey(rel))
    if (isDirAttr(attrs)) {
      if (!mine && isPlaceholderAttr(attrs)) out.push(rel)
      continue
    }
    if (mine && !mine.it.dir) {
      if (mine.it.mtime === undefined || mine.it.size !== size || mine.it.mtime !== mtime) out.push(rel)
    } else if (!mine && isPlaceholderAttr(attrs)) out.push(rel)
  }
  return out
}

/** The folder as this PC holds it now, against what was in step. */
export interface LocalLook {
  /** Records that take the size and write time on disk (Windows says the file holds only the CRM's bytes). */
  baseline: { id: string; size: number; mtime: number }[]
  /** Placed files (by CRM id) changed here: bytes written, or replaced by a program's save. */
  changed: Set<string>
  /** Placeholders found at a path the agent did not place, whose CRM id's own place is EMPTY: moved or renamed here (folders and files). */
  moves: { id: string; from: string; to: string; dir: boolean }[]
  /** The look for plan(): files and folders by keyOf('windows', rel with "/"). A placed file not changed here is given its record's size and time (plan() then sees no change). */
  scan: LocalScan
  /** The .driveignore files (their folder, "/" form), for `ignores` to read. */
  ignoreFiles: string[]
  /** What each folder holds (names), for an editor's lock file. */
  names: Map<string, Set<string>>
  /** Files that are only in the CRM (no bytes here), by path key: never sent up as a copy (the agent cannot read them; a move of one is checked by its id). */
  cloudOnly: Set<string>
  /** F-420 fixes 2 (S1): files carrying a CRM id the agent has no record of, away from that id's place (a record lost, then the CRM moved or deleted it): never sent up as NEW files. */
  orphans: Set<string>
}

export function readLocal(i: { entries: readonly ScanEntry[]; state: PlaceState; infos: ReadonlyMap<string, PlaceholderInfo | null> }): LocalLook {
  const at = byPath(i.state)
  const files: LocalScan['files'] = new Map()
  const dirs: LocalScan['dirs'] = new Map()
  const names = new Map<string, Set<string>>()
  const out: LocalLook = { baseline: [], changed: new Set(), moves: [], scan: { files, dirs }, ignoreFiles: [], names, cloudOnly: new Set(), orphans: new Set() }
  const onDisk = new Set(i.entries.filter(e => e[1] !== ATTR.INVALID).map(e => relKey(e[0])))
  const idsAt = new Map<string, string>()
  for (const [rel, attrs] of i.entries) {
    const ph = i.infos.get(relKey(rel))
    if (ph?.identity && attrs !== ATTR.INVALID) idsAt.set(ph.identity, rel)
  }
  for (const [rel, attrs, size, mtime] of i.entries) {
    if (attrs === ATTR.INVALID || underRemoved(rel)) continue
    const s = slashRel(rel)
    const k = keyOf('windows', s)
    const dir = dirOf(s)
    let set = names.get(keyOf('windows', dir))
    if (!set) names.set(keyOf('windows', dir), (set = new Set()))
    set.add(baseOf(s))
    const mine = at.get(relKey(rel))
    const ph = i.infos.get(relKey(rel))
    if (isDirAttr(attrs)) {
      dirs.set(k, { rel: s, bornMs: 0 })
      if (!mine && ph?.identity && i.state.items[ph.identity]?.dir && !onDisk.has(relKey(i.state.items[ph.identity].rel))) out.moves.push({ id: ph.identity, from: i.state.items[ph.identity].rel, to: rel, dir: true })
      continue
    }
    if (baseOf(s) === '.driveignore') {
      out.ignoreFiles.push(s)
      continue
    }
    if (cloudOnlyAttr(attrs)) out.cloudOnly.add(k)
    if (mine && !mine.it.dir) {
      const same = mine.it.size === size && mine.it.mtime === mtime
      if (!same) {
        if (ph === undefined) {
          // not asked this look (over the limit, or in use): as on record, until it is
          files.set(k, { rel: s, size: mine.it.size, mtimeMs: mine.it.mtime ?? mtime })
          continue
        }
        if (ph && ph.inSync && ph.modified === 0 && ph.identity === mine.id) {
          out.baseline.push({ id: mine.id, size, mtime })
          files.set(k, { rel: s, size, mtimeMs: mtime })
          continue
        }
        out.changed.add(mine.id)
        files.set(k, { rel: s, size, mtimeMs: mtime })
        continue
      }
      files.set(k, { rel: s, size, mtimeMs: mtime })
      continue
    }
    // F-420 fixes (F1): a placeholder at a place the agent has no record of, not asked of Windows this look (over the limit): nothing is decided on a guess. It may be one the agent made
    // whose record was lost (a stop between making it and saving the record); it is taken back by its CRM id once it is asked (adoptOwn), never kept beside or sent as a copy meanwhile.
    if (ph === undefined && isPlaceholderAttr(attrs)) continue
    // not placed here: made here, a copy, or a placed one moved or renamed here (its id says, and its own place must be empty)
    if (ph?.identity && i.state.items[ph.identity] && !i.state.items[ph.identity].dir && !onDisk.has(relKey(i.state.items[ph.identity].rel))) out.moves.push({ id: ph.identity, from: i.state.items[ph.identity].rel, to: rel, dir: false })
    // F-420 fixes 2 (S1): a CRM id without a record (adoptOwn takes back only the one at its own CRM place): it is the CRM's file, not one made here
    if (ph?.identity && !i.state.items[ph.identity]) out.orphans.add(k)
    files.set(k, { rel: s, size, mtimeMs: mtime })
  }
  return out
}

/**
 * F-420 fixes (F1): placeholders the AGENT made whose record was not saved (the app stopped, or a pass failed, between making them and saving placed.json; or the file was lost). Each is
 * taken back by the CRM id it carries, ONLY at the very place the CRM's list puts that id, only when no record of that id exists elsewhere (a copy or a move is readLocal's), and only
 * when one entry carries it. In step and unwritten, and as it was made (the CRM's size and time): the CRM's current token; in step but not as made: an unknown token (one update from
 * the CRM follows); written here: an unknown token and no write time (fixes 2, S2), so its change and the CRM's never replace each other: both are kept. Never a guess about the person's own files: a plain file has no id.
 */
export function adoptOwn(i: { entries: readonly ScanEntry[]; infos: ReadonlyMap<string, PlaceholderInfo | null>; state: PlaceState; placed: ReadonlyMap<string, Placed> }): { id: string; item: PlacedItem }[] {
  const recordedAt = new Set(Object.values(i.state.items).map(it => relKey(it.rel)))
  const seen = new Map<string, number>()
  const found: { id: string; size: number; mtime: number; rel: string; ph: PlaceholderInfo }[] = []
  for (const [rel, attrs, size, mtime] of i.entries) {
    if (attrs === ATTR.INVALID || isDirAttr(attrs) || underRemoved(rel) || recordedAt.has(relKey(rel))) continue
    const ph = i.infos.get(relKey(rel))
    if (!ph?.identity) continue
    seen.set(ph.identity, (seen.get(ph.identity) ?? 0) + 1)
    const p = i.placed.get(ph.identity)
    if (!p || p.isFolder || i.state.items[ph.identity] || relKey(winRel(p.rel)) !== relKey(rel)) continue
    found.push({ id: ph.identity, size, mtime, rel, ph })
  }
  const out: { id: string; item: PlacedItem }[] = []
  for (const f of found) {
    if (seen.get(f.id) !== 1) continue
    const p = i.placed.get(f.id)!
    const clean = f.ph.inSync && f.ph.modified === 0
    if (!clean) {
      // F-420 fixes 2 (S2): written here, its base version is NOT known: an unknown token (a newer version in the CRM then makes a conflict, both kept, never a silent overwrite)
      out.push({ id: f.id, item: { rel: f.rel, dir: false, version: UNKNOWN_VERSION, size: p.size ?? f.size } })
      continue
    }
    const asMade = p.size === f.size && f.mtime === timeOf(p.modifiedAt, Number.NaN)
    out.push({ id: f.id, item: { rel: f.rel, dir: false, version: asMade ? (p.version ?? null) : UNKNOWN_VERSION, size: f.size, mtime: f.mtime, ...(asMade ? { crmAt: p.modifiedAt ?? null } : {}) } })
  }
  return out
}

/** The SyncState plan() reads, made from the agent's records: what each placed file was when last in step. */
export function syncStateOf(state: PlaceState, look: LocalLook): SyncState {
  const files: SyncState['files'] = {}
  for (const [id, it] of Object.entries(state.items)) {
    if (it.dir || it.removed) continue
    const here = look.scan.files.get(keyOf('windows', slashRel(it.rel)))
    // A record without a write time yet (phase 1's) is as on disk unless Windows said otherwise.
    const mtime = it.mtime ?? (here && !look.changed.has(id) ? here.mtimeMs : Number.NaN)
    files[id] = { id, rel: slashRel(it.rel), version: it.version ?? '', size: it.size, mtimeMs: mtime, sha256: it.sha256 ?? '' }
  }
  return { v: 1, files, missing: {} }
}

export interface UpPlanInput {
  placed: Map<string, Placed>
  state: PlaceState
  look: LocalLook
  ignores: DriveignoreFile[]
  now: number
  stableMs: number
  quiet(f: { rel: string }): number
  quietDir(d: { rel: string }): number
  groupsListed: ReadonlySet<string>
}

/** The actions of plan() the write side takes (the CRM -> folder direction is the placeholders' pass, plan.ts). */
export type UpAction = Extract<SyncAction, { kind: 'adopt' | 'upload-new' | 'upload-version' | 'conflict' | 'check-local' | 'maybe-moved' | 'mkdir-remote' }>
const UP_KINDS = new Set<SyncAction['kind']>(['adopt', 'upload-new', 'upload-version', 'conflict', 'check-local', 'maybe-moved', 'mkdir-remote'])

export interface UpPlan {
  actions: UpAction[]
  /** What stays on this PC for now, and why (plan()'s own words). */
  waiting: SyncNote[]
  needGroups: string[]
  ignored: (rel: string, isDir: boolean) => boolean
}

/** What the ignore rules keep out (the built-in list, .driveignore files, an editor's side files): `rel` with "/" between names. One rule for the write side and (F-430 part B) Explorer's "Ignored". */
export function ignoreRule(ignores: DriveignoreFile[]): (rel: string, isDir: boolean) => boolean {
  const matcher = createMatcher(buildRulesByFolder(ignores, { defaults: true }))
  return (rel, isDir) => (!isDir && isSideName(baseOf(rel))) || matcher.isIgnored(rel, isDir) // F-423: a folder is never a side name
}

/** F-430 part B: Windows' "excluded" (both pin marks): something the ignore rules keep out, which the agent marked so; never a CRM file. */
export const isExcludedAttr = (a: number): boolean => a !== ATTR.INVALID && (a & ATTR.PINNED) !== 0 && (a & ATTR.UNPINNED) !== 0

export function planUp(i: UpPlanInput): UpPlan {
  const ignored = ignoreRule(i.ignores)
  // F-420 fixes (G17): a CRM file whose name looks like an editor's lock file is the CRM's file, not a lock: it never makes the file beside it look "being edited" for ever
  const crmFiles = new Set([...i.placed.values()].filter(p => !p.isFolder).map(p => keyOf('windows', p.rel)))
  const busy = (rel: string) => {
    const n = baseOf(rel)
    const dir = dirOf(rel)
    const here = i.look.names.get(keyOf('windows', dir))
    if (!here) return false
    // as local-sync: Office's ~$ lock file (its name loses 0, 1 or 2 first letters), LibreOffice's .~lock.<name>#
    const has = (x: string) => [...here].some(h => h.toLowerCase() === x.toLowerCase()) && !crmFiles.has(keyOf('windows', dir ? `${dir}/${x}` : x))
    return has(`~$${n}`) || has(`~$${n.slice(1)}`) || has(`~$${n.slice(2)}`) || has(`.~lock.${n}#`)
  }
  const p = syncPlan({
    os: 'windows',
    placed: i.placed,
    local: i.look.scan,
    state: syncStateOf(i.state, i.look),
    now: i.now,
    // the CRM -> folder direction is the placeholders' (nothing is downloaded by this plan): no cap, no quota, no removal here
    capBytes: Number.POSITIVE_INFINITY,
    quotaBytes: Number.POSITIVE_INFINITY,
    kept: () => true,
    ignored,
    busy,
    stableMs: i.stableMs,
    quiet: i.quiet,
    quietDir: i.quietDir,
    removeAfterMs: Number.POSITIVE_INFINITY,
    groupsListed: i.groupsListed,
  })
  const folders = new Map<string, Placed>()
  for (const x of i.placed.values()) if (x.isFolder) folders.set(keyOf('windows', x.rel), x)
  return { actions: p.actions.filter((a): a is UpAction => UP_KINDS.has(a.kind)), waiting: p.waiting.map(w => usersWhy(w, folders)), needGroups: p.needGroups, ignored }
}

/**
 * F-426: plan()'s words for what stays here, said for the Users folder: its top takes nothing (a new thing goes into your own folder), another person's folder is read only (nothing of it is
 * ever sent). plan() itself is "This PC's folder"'s and is not changed; anything outside Users keeps its words.
 */
function usersWhy(w: SyncNote, folders: ReadonlyMap<string, Placed>): SyncNote {
  if (stateOfNote(w.why) !== 'failed') return w
  // the nearest folder of the CRM above it (a folder made here inside one is not the CRM's)
  for (let r = dirOf(w.rel.replace(/\/$/, '')); r; r = dirOf(r)) {
    const p = folders.get(keyOf('windows', r))
    if (!p) continue
    if (p.id === USERS_ID) return { ...w, why: USERS_WORDS.top }
    return personOfId(p.id) !== null && !p.canMkdir ? { ...w, why: USERS_WORDS.readOnly } : w
  }
  return w
}

/** plan()'s words for what stays here, as a state: being written or edited = it goes up (syncing); its folder not made yet = later by itself (waiting); anything else does not go up (failed). */
export function stateOfNote(why: string): UpState {
  if (why.startsWith('Being ')) return 'syncing'
  if (why.startsWith('Goes up once')) return 'waiting'
  return 'failed'
}

/** The rule of a move or rename made here, as "This PC's folder" has it (local-sync.ts maybeMoved): null = the CRM may follow it; else why not. */
export function moveRefusal(m: { from: string; to: string }, pl: Placed, toParent: Placed | null): string | null {
  const from = slashRel(m.from)
  const to = slashRel(m.to)
  const sameFolder = keyOf('windows', dirOf(from)) === keyOf('windows', dirOf(to))
  const inProject = !!toParent && (toParent.kind === 'project' || toParent.kind === 'group') && toParent.id !== 'proj:none'
  const toProject = toParent ? (toParent.kind === 'project' ? toParent.id : toParent.project) : null
  if (!sameFolder && (!inProject || !pl.canMove || toProject !== pl.project)) return pl.project?.startsWith('usr:') ? USERS_WORDS.moveOut : 'A CRM file moves only inside its own project, to a folder of it: it was put back where the CRM has it.'
  if (baseOf(to) !== baseOf(pl.rel) && !pl.canRename) return 'This CRM file may not be renamed by you: it was put back with its CRM name.'
  return null
}

/** A folder renamed or moved here: the CRM renames a folder of a project (a group) when you may; nothing else of the CRM's folders (categories, projects, Uncategorised) moves from here. */
export function folderMoveRefusal(m: { from: string; to: string }, pl: Placed): string | null {
  const sameParent = keyOf('windows', dirOf(slashRel(m.from))) === keyOf('windows', dirOf(slashRel(m.to)))
  if (pl.kind !== 'group') return 'This folder is the CRM\'s own (a top folder or a project): it is renamed or moved only in the CRM. It was put back.'
  if (!sameParent) return 'A folder moves only in the CRM (here it can be renamed): it was put back.'
  if (!pl.canRename) return 'This folder may not be renamed by you: it was put back with its CRM name.'
  return null
}
