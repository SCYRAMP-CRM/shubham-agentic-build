import type { Placed } from '../local-sync-plan.ts'
import type { SyncNode, UsersCloudTree } from '../service.ts'
import { USERS_ID } from '../users-space.ts'
import { relKey, winRel, type PlaceState } from './plan.ts'

// F-426 (Shubham, 5 Dec 2026: "Why don't I see the users folder in the CRM files, not in the Y but in the CRM files that you made in the left sidebar? ... Add users in the CRM files too please."):
// the Users folder in the cloud folder. Its tree is the service's usersTree (users-space.ts), apart from syncTree ("This PC's folder" reads that one and never gets Users, his F-408 decision), and
// shown under the same switch and feature detection as the drive's. This file is the PURE half (nothing here touches the disk, Windows or the CRM):
//   - HOLD. What could not be listed now (the CRM busy, one person's space not read, the first fill of a big organisation spread over passes) keeps what was placed of it as it is: never taken as
//     removed. Only "off" (switched off, or the CRM says this account has no personal space) lets it go, as anything the CRM stops listing (two passes, the usual checks).
//   - DELETE IS DISABLE (the drive's rule). A file or folder of the caller's OWN space deleted in this folder is hidden in the CRM (PATCH .../disable: kept there, an administrator restores it), never
//     removed; only when the agent saw it in its place during this run and then saw it go, only once its delete is still (stableMs), only the top of what was deleted, never while a
//     placeholder carrying its id (or the id of anything in it) is anywhere in the folder (a move or a rename), never when the folder's look missed a placeholder. Anything else of the CRM
//     deleted here comes back, as before: another person's space is read only.

/** A Users id's person: usr:<U>, ugrp:<U>:<G>, ufile:<U>:<F> (null for the "Users" folder itself and anything else). */
export function personOfId(id: string): string | null {
  if (id === USERS_ID) return null
  const m = /^(?:usr|ugrp|ufile|udis|udgrp):([^:]+)/.exec(id)
  return m ? m[1] : null
}

const isUsersId = (id: string) => id === USERS_ID || personOfId(id) !== null

/** The cloud folder's own reading of one Users tree. */
export interface UsersCut {
  state: UsersCloudTree['state']
  nodes: SyncNode[]
  /** The records of Users that are HELD this pass (see HOLD above). */
  hold(id: string): boolean
  /** The ids the CRM lets this PC hide by a delete (rights.remove: the caller's own personal files and folders). */
  removable: Set<string>
  /** Person folders whose folders are all listed (a folder made on this PC may go up there). */
  listed: string[]
  more: boolean
}

/** A Users tree as the pass uses it; null (the service has none, or the look failed) = 'unknown': everything of Users held. */
export function usersCut(t: UsersCloudTree | null): UsersCut {
  const state = t?.state ?? 'unknown'
  const held = new Set(t?.held ?? [])
  const all = state === 'unknown' || held.has('*')
  return {
    state,
    nodes: state === 'on' && t ? t.nodes : [],
    hold: id => {
      if (state === 'off' || !isUsersId(id)) return false
      if (all) return true
      const u = personOfId(id)
      return u !== null && held.has(u)
    },
    removable: new Set(state === 'on' && t ? t.nodes.filter(n => n.rights?.remove === true).map(n => n.id) : []),
    listed: state === 'on' && t ? t.listed : [],
    more: state === 'on' && !!t?.more,
  }
}

const parentOf = (rel: string) => (rel.includes('\\') ? rel.slice(0, rel.lastIndexOf('\\')) : '')

export interface DisableInput {
  state: PlaceState
  /** What is in the folder now (lower-case paths, Windows' form). */
  onDisk: ReadonlySet<string>
  /** The CRM ids carried by placeholders the look asked Windows about (a file or folder at a place the agent did not put it: moved or renamed here). */
  idsOnDisk: ReadonlySet<string>
  /** The CRM's tree now (layout). */
  placed: ReadonlyMap<string, Placed>
  removable: ReadonlySet<string>
  /** Since when each record has been missing here (kept by the host between passes; the result's is the next one). */
  since: ReadonlyMap<string, number>
  now: number
  stableMs: number
  /** The look asked Windows about every placeholder at an unknown place (none left for the next look): a missing one cannot be a move it did not see. */
  complete: boolean
  /** Paths this pass's write side moved a changed copy away from (the CRM's file comes back there: not a delete). Lower case. */
  movedAside: ReadonlySet<string>
  /** Ids the CRM refused to hide: they come back (never asked again while they are missing). */
  refused: ReadonlySet<string>
  /**
   * Records whose item the agent SAW in its place during this run: a delete counts only when it saw the item there and then saw it go. A record from before (a delete made while the app was off,
   * a record of a folder that is not this one any more) is not a delete: the item comes back, nothing is hidden.
   */
  seen: ReadonlySet<string>
}

export interface DisablePlan {
  /** To hide in the CRM now. */
  disable: { id: string; rel: string; dir: boolean }[]
  /** Missing here and not decided yet (or being hidden now): their places are held out of the placeholders' pass, so they are not made again meanwhile. */
  hold: string[]
  since: Map<string, number>
}

/** The caller's own personal items deleted in this folder that are hidden in the CRM now (see DELETE IS DISABLE above). */
export function planDisables(i: DisableInput): DisablePlan {
  const out: DisablePlan = { disable: [], hold: [], since: new Map() }
  const records = Object.entries(i.state.items).filter(([, it]) => !it.removed)
  for (const [id, it] of records) {
    if (!i.removable.has(id) || i.refused.has(id) || !i.seen.has(id)) continue
    const key = relKey(it.rel)
    if (i.onDisk.has(key) || i.movedAside.has(key)) continue
    // the CRM moved or renamed it meanwhile: it is placed anew there, not a delete here
    const p = i.placed.get(id)
    if (!p || relKey(winRel(p.rel)) !== key) continue
    // inside a folder that is gone too: that folder decides (hidden with it, or everything comes back with it)
    const parent = parentOf(it.rel)
    if (parent && !i.onDisk.has(relKey(parent))) continue
    // a placeholder carrying its id, or the id of anything that was in it, is somewhere in the folder: moved or renamed, not deleted (the write side follows it)
    const inside = it.dir ? records.filter(([, x]) => relKey(x.rel).startsWith(`${key}\\`)).map(([x]) => x) : []
    if (i.idsOnDisk.has(id) || inside.some(x => i.idsOnDisk.has(x))) continue
    const first = i.since.get(id) ?? i.now
    out.since.set(id, first)
    out.hold.push(it.rel)
    if (i.complete && i.now - first >= i.stableMs) out.disable.push({ id, rel: it.rel, dir: it.dir })
  }
  return out
}

/** USERS: the plain words for a new file or folder made here where it does not go up (planUp's notes, for a folder of Users). */
export const USERS_WORDS = {
  readOnly: "This is another person's folder in Users: it is read only here, so it stays on this PC and is never sent.",
  top: "New things go into your own folder in Users (or a folder of it): it stays on this PC.",
  moveOut: 'A personal file moves only inside its own person\'s folder: it was put back where the CRM has it.',
  /** A delete here hid it in the CRM. */
  hidden: (name: string) => `"${name}" was deleted in this folder: in the CRM it is hidden (disabled) and kept, never removed; an administrator can restore it.`,
  /** The CRM did not hide it: it comes back. */
  notHidden: (why: string) => `It was deleted here, but the CRM did not hide it (${why}), so it came back.`,
  /** Not hidden now: tried again. */
  later: (why: string) => `It was deleted here; hiding it in the CRM did not go through (${why}). It is tried again; meanwhile it is not made again here.`,
  heldNote: 'The personal folders (Users) could not all be listed just now: what is in Users stays as it is until they can.',
} as const
