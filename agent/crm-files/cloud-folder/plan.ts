import type { CrmCloudNodeState } from '../../../shared/crm-cloud.ts'
import type { Placed } from '../local-sync-plan.ts'
import { ATTR } from './codes.ts'

// F-420 phase 1: the PURE half of a pass (nothing here touches the disk, Windows or the CRM). Given the CRM's tree as the synced folder lays it out (local-sync-plan.ts `layout`: the same
// legal, unique Windows names), what this folder holds now, and what the agent placed before, it says what to do: make the missing placeholders (folders before what is in them), move the
// ones the CRM moved or renamed, update the ones the CRM changed, and remove the ones the CRM no longer lists. The rules:
//   - A file whose size the CRM has not said yet is not placed (a placeholder's size is fixed when it is made; Windows would give a program the wrong bytes). It is counted, and comes once
//     the size is known (the CRM files service learns sizes in the background).
//   - A placeholder the person deleted comes back at the next pass (as the synced folder does). A file the person made where a CRM file would go is left alone and noted (phase 1 sends
//     nothing up).
//   - A removal waits for two passes, and never happens when the listing looks broken (no file at all, or more than half of the placed files gone at once). The worker removes only what holds
//     nothing of this PC's own (a placeholder whose bytes are not here, an empty folder); anything else stays and is noted.

/** At most this many folders and files are placed (a bound on memory and on the folder; past it the status says so). */
export const MAX_PLACED = 100_000

/** What the agent placed: by CRM id. */
export interface PlacedItem {
  rel: string
  dir: boolean
  /** Files: the CRM's version token when placed (a change of it = the file changed in the CRM). '' = this PC sent it up and the CRM's token for it is not known yet (the next listing's is taken). */
  version: string | null
  size: number
  /** F-420 phase 2: the file's last-write time here (ms from Windows' own FILETIME) when it was last in step with the CRM. Left out: not known yet (taken at the next look, when Windows says the file holds only the CRM's bytes). */
  mtime?: number
  /** F-420 phase 2: the SHA-256 of the bytes this PC sent up (a file that only came from the CRM has none). */
  sha256?: string
  /** F-420 phase 2: in step with the CRM, but Windows is not told yet (the file marked in sync, or made a placeholder): tried at every pass until it is done. */
  settle?: boolean
  /** F-420 fixes (F3): the CRM no longer lists it and its bytes were on this PC: it was moved into "Removed in CRM" (`rel` is its place there) and is never sent up, made again or removed by the agent. Dropped once the person takes it out of there. */
  removed?: true
  /** F-420 fixes (F5): files: the CRM's own time of the version its placeholder holds (a download is served only while the CRM still has that version). */
  crmAt?: string | null
}

export interface PlaceState {
  v: 1
  items: Record<string, PlacedItem>
  /** An id the CRM stopped listing: in how many passes so far. */
  missing: Record<string, number>
}

export const emptyPlaceState = (): PlaceState => ({ v: 1, items: {}, missing: {} })

/** One placeholder to make. `rel` uses Windows' backslash; `ctime` and `mtime` are ms since 1970. */
export interface NewItem {
  id: string
  rel: string
  name: string
  dir: boolean
  size: number
  ctime: number
  mtime: number
}

export interface PassPlan {
  /** In order: every folder before what is in it. */
  create: NewItem[]
  move: { id: string; from: string; to: string }[]
  update: NewItem[]
  remove: { id: string; rel: string; dir: boolean }[]
  /** Files not placed because the CRM has not said their size. */
  waitingForSize: number
  /** Names the person's own files hold, where a CRM file would go (left alone). */
  blocked: string[]
  /** More in the CRM than MAX_PLACED: how many were left out. */
  overLimit: number
  /** Removals were held back this pass because the listing looked broken. */
  heldRemovals: boolean
  /** F-420 phase 2: placeholders the agent placed before that are not in the folder any more (deleted here) and are made again: the CRM's files are never deleted from the folder. */
  cameBack: string[]
}

export const winRel = (rel: string) => rel.split('/').join('\\')
export const relKey = (rel: string) => rel.toLowerCase()
const parentOf = (rel: string) => (rel.includes('\\') ? rel.slice(0, rel.lastIndexOf('\\')) : '')
const baseOf = (rel: string) => rel.slice(rel.lastIndexOf('\\') + 1)
const depth = (rel: string) => rel.split('\\').length

/** F-420 fixes: a record taken back from a placeholder whose CRM version is not known (it is then updated once from the CRM's list, never trusted as in step). Never a real token. */
export const UNKNOWN_VERSION = '?'

export const timeOf = (iso: string | null | undefined, fallback: number) => {
  const t = iso ? Date.parse(iso) : Number.NaN
  return Number.isFinite(t) ? t : fallback
}

export function planPass(i: {
  placed: Map<string, Placed>
  state: PlaceState
  onDisk: ReadonlySet<string>
  now: number
  max?: number
  /** F-426: a record of a part of the CRM that could not be listed now (a person's space in Users): held as it is, never counted as gone (nor in the "broken list" check). */
  hold?: (id: string) => boolean
}): { plan: PassPlan; next: PlaceState } {
  const max = i.max ?? MAX_PLACED
  const plan: PassPlan = { create: [], move: [], update: [], remove: [], waitingForSize: 0, blocked: [], overLimit: 0, heldRemovals: false, cameBack: [] }
  const next: PlaceState = { v: 1, items: {}, missing: {} }
  // What the CRM has, by path order (so a cut at MAX_PLACED keeps whole folders first), files without a size set aside.
  const all = [...i.placed.values()].map(p => ({ p, rel: winRel(p.rel) })).sort((a, b) => depth(a.rel) - depth(b.rel) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const wanted: { p: Placed; rel: string }[] = []
  for (const x of all) {
    if (!x.p.isFolder && x.p.size === null) {
      plan.waitingForSize++
      // F-420 phase 2: one placed before (or sent up from this PC) keeps its record while the CRM does not say its size (it is not touched meanwhile)
      const was = i.state.items[x.p.id]
      if (was) next.items[x.p.id] = was
      continue
    }
    if (wanted.length >= max) {
      plan.overLimit++
      continue
    }
    wanted.push(x)
  }
  // A folder left out (over the limit) takes what is in it out too.
  const kept = new Set(wanted.filter(x => x.p.isFolder).map(x => relKey(x.rel)))
  const inside = (rel: string) => parentOf(rel) === '' || kept.has(relKey(parentOf(rel)))
  const ownedPaths = new Set(Object.values(i.state.items).map(x => relKey(x.rel)))
  // The folder as it will be after the moves planned so far (a folder that moves takes what is in it along: its files are then in their new place already, not moved again).
  const disk = new Set(i.onDisk)
  const folderMoves: { from: string; to: string }[] = []
  const movedRel = (r: string) => {
    let out = r
    for (const m of folderMoves) if (relKey(out).startsWith(`${relKey(m.from)}\\`)) out = m.to + out.slice(m.from.length)
    return out
  }
  const moveOnDisk = (from: string, to: string) => {
    const f = relKey(from)
    for (const k of [...disk]) {
      if (k === f || k.startsWith(`${f}\\`)) {
        disk.delete(k)
        disk.add(relKey(to) + k.slice(f.length))
      }
    }
  }
  for (const { p, rel } of wanted) {
    if (!inside(rel)) {
      plan.overLimit++
      continue
    }
    const item: NewItem = { id: p.id, rel, name: baseOf(rel), dir: p.isFolder, size: p.isFolder ? 0 : (p.size ?? 0), ctime: timeOf(p.modifiedAt, i.now), mtime: timeOf(p.modifiedAt, i.now) }
    // F-420 fixes (F3): listed again by the CRM: its old copy stays in "Removed in CRM" (the person's now) and the CRM's file is placed as a new one
    const rec = i.state.items[p.id] as PlacedItem | undefined
    const was = rec?.removed ? undefined : rec
    const now = was ? movedRel(was.rel) : null
    const here = disk.has(relKey(rel))
    // F-420 phase 2: a file this PC sent up ('' = its token not known yet) takes the CRM's token for it, as "This PC's folder" does (local-sync-plan's 'adopt'): no update, its bytes stay here.
    // A different size = someone else's change came in between: that is an update.
    const adopted = !p.isFolder && was?.version === '' && p.version != null && p.size === was.size
    const changedInCrm = (w: PlacedItem) => !p.isFolder && !adopted && w.version !== (p.version ?? null)
    let fresh = false
    if (was && now !== null && relKey(now) !== relKey(rel)) {
      // The CRM renamed or moved it: the placeholder moves (its bytes, if here, go with it); one that is not on disk any more is simply made again. A new place that is taken (the person's
      // file, or one of ours that moves away in this very pass) waits: the old record is kept and the next pass tries again.
      if (here) {
        if (!ownedPaths.has(relKey(rel))) plan.blocked.push(rel)
        next.items[p.id] = was
        continue
      }
      if (disk.has(relKey(now))) {
        plan.move.push({ id: p.id, from: now, to: rel })
        moveOnDisk(now, rel)
        if (p.isFolder) folderMoves.push({ from: now, to: rel })
        else if (changedInCrm(was)) {
          plan.update.push(item)
          fresh = true
        }
      } else {
        plan.create.push(item)
        plan.cameBack.push(rel)
        fresh = true
      }
    } else if (!was || !here) {
      if (here && !was) {
        // Something is on disk there that the agent never placed: the person's own file or folder. A folder of the person's is used as it is (the CRM's files go into it); a file is left alone
        // here (phase 2: the write side settles it: the same bytes are taken as the CRM's, other bytes are kept beside it, as "This PC's folder" does).
        if (!p.isFolder) {
          plan.blocked.push(rel)
          continue
        }
      } else {
        plan.create.push(item)
        if (was) plan.cameBack.push(rel)
        fresh = true
      }
    } else if (changedInCrm(was)) {
      plan.update.push(item)
      fresh = true
    }
    // What this PC knows of the file in step (phase 2) stays with it unless the CRM's bytes come anew (a new placeholder, an update: its write time is the CRM's then).
    const local = p.isFolder ? {} : fresh || !was ? { mtime: item.mtime } : { ...(was.mtime !== undefined ? { mtime: was.mtime } : {}), ...(was.sha256 ? { sha256: was.sha256 } : {}), ...(was.settle ? { settle: true } : {}) }
    next.items[p.id] = { rel, dir: p.isFolder, version: p.isFolder ? null : (p.version ?? null), size: item.size, ...local, ...(p.isFolder ? {} : { crmAt: p.modifiedAt ?? null }) }
  }
  // What the CRM no longer lists.
  // F-420 fixes (F3): what was moved into "Removed in CRM" keeps its record while it is there, and is never "gone" again
  for (const [id, x] of Object.entries(i.state.items)) if (x.removed && !i.placed.has(id) && i.onDisk.has(relKey(x.rel))) next.items[id] = x
  const placedFiles = Object.values(i.state.items).filter(x => !x.dir && !x.removed).length
  const unlisted = Object.entries(i.state.items).filter(([id, x]) => !i.placed.has(id) && !x.removed)
  // F-426: what could not be listed now keeps its record and its count as they were
  for (const [id, x] of unlisted) {
    if (!i.hold?.(id)) continue
    next.items[id] = x
    if (i.state.missing[id]) next.missing[id] = i.state.missing[id]
  }
  const gone = unlisted.filter(([id]) => !i.hold?.(id))
  const goneFiles = gone.filter(([, x]) => !x.dir).length
  const broken = i.placed.size === 0 || [...i.placed.values()].every(p => p.isFolder) || (placedFiles > 0 && goneFiles > placedFiles / 2)
  plan.heldRemovals = broken && gone.length > 0
  for (const [id, x] of gone) {
    const seen = (i.state.missing[id] ?? 0) + 1
    if (!broken && seen >= 2) plan.remove.push({ id, rel: x.rel, dir: x.dir })
    else {
      next.items[id] = x
      // a broken list does not count (what was counted before stays)
      if (!broken) next.missing[id] = seen
      else if (i.state.missing[id]) next.missing[id] = i.state.missing[id]
    }
  }
  // Files before folders, deepest folders first (a folder goes only once it is empty).
  plan.remove.sort((a, b) => Number(a.dir) - Number(b.dir) || depth(b.rel) - depth(a.rel))
  return { plan, next }
}

/** F-420 fixes (F2): a copy the record says came from the CRM and how it was when it came (the worker removes it at a turn-off only while the file is still exactly that). */
export interface RemovableCopy {
  rel: string
  size: number
  mtime: number
}

/**
 * F-420 fixes (F2): what a turn-off that "removes the copies" may remove (the person's other choice; the default keeps every file): only a file the record says came FROM the CRM (never sent
 * from this PC: no SHA-256 of a send; its token known), whose size and write time are on record (the worker compares them with the file), and that the CRM's last list still has. A file
 * made here, changed here (also once it went up), taken back without its token, or no longer listed by the CRM is never on it.
 */
export function removableCopies(state: PlaceState, listed: ReadonlySet<string>): RemovableCopy[] {
  const out: RemovableCopy[] = []
  for (const [id, it] of Object.entries(state.items)) {
    if (it.dir || it.removed || it.sha256 || it.mtime === undefined || !it.version || it.version === UNKNOWN_VERSION || !listed.has(id)) continue
    out.push({ rel: it.rel, size: it.size, mtime: it.mtime })
  }
  return out
}

/** Groups new placeholders by the folder they go in, in an order where every folder exists before its group (Windows makes a group in one call). */
export function batchesOf(items: NewItem[], size = 500): { parent: string; items: NewItem[] }[] {
  const byParent = new Map<string, NewItem[]>()
  for (const it of items) {
    const p = parentOf(it.rel)
    const list = byParent.get(p)
    if (list) list.push(it)
    else byParent.set(p, [it])
  }
  const out: { parent: string; items: NewItem[] }[] = []
  const parents = [...byParent.keys()].sort((a, b) => (a === '' ? 0 : depth(a)) - (b === '' ? 0 : depth(b)))
  for (const p of parents) {
    const list = byParent.get(p)!
    for (let s = 0; s < list.length; s += size) out.push({ parent: p, items: list.slice(s, s + size) })
  }
  return out
}

/** The one function that says what a file or folder of the cloud folder is, from Windows' attributes (phase 2 adds syncing, waiting and failed from the sync log). */
export function nodeState(attrs: number): CrmCloudNodeState {
  if (attrs & ATTR.PINNED) return 'kept'
  if (attrs & (ATTR.OFFLINE | ATTR.RECALL_ON_DATA_ACCESS)) return 'cloud'
  return 'local'
}
