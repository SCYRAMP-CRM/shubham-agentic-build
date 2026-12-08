import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { CRM_USERS_FILES, CRM_USERS_FOLDER, type CrmChildren, type CrmFilesErrorCode, type CrmNode, type CrmRights, type CrmUsersFiles } from '../../shared/crm-files.ts'
import { writeAtomic } from '../config.ts'

// F-408 (the Users folder; his words: "Users Folder is what we require in the crm files ... with all crm users", "any folder level nesting", "on deleting nothing deleting only disabled"): the drive's side.
//
// The CRM keeps a PERSONAL SPACE for every person (CRM-STATE.md section 5): the space of person U is "the files and folders with ownerUserId = U". Who sees what is the CRM's own rule (the person, and any organisation
// admin; for anybody else the space does not exist: 404): this module only shows what the CRM lists. The drive shows it as a top folder "Users" (a view, like Marketing Projects) holding one folder per person the caller
// may see, and inside each person's folder their folders and files to ANY depth, built from the CRM's flat lists (file-groups?space=U, files?space=U&all=true).
//   ids: usr:root (the top) . usr:<U> (a person) . ugrp:<U>:<G> (a personal folder) . ufile:<U>:<F> (a personal file) . udis:<U> (the read-only "Disabled" view) . udgrp:<U>:<G> (a folder inside it)
// DELETE IS DISABLE. Nothing is removed, ever: a delete of a file or folder here is PATCH .../disable (the CRM hides a folder AND everything inside it and keeps it all where it is). The "Disabled" folder shows the hidden
// items (their roots first, what is inside a disabled folder under it); only an administrator restores (a move OUT of Disabled into the person's folder: PATCH .../restore, which puts the item back where it was).
// FEATURE DETECTION. Before the CRM migration has run every call that names a space answers 400 "Personal spaces are not switched on yet": then the Users folder simply is not shown (no error, nothing logged),
// asked again after USERS_RECHECK_MS and at each mount (re)start. Old CRMs and today's live CRM = no Users folder. The folder has its own off switch (the file crm-users-folder.off in the agent's state folder).
// A person never sees another person's space: the CRM answers 404 and this shows nothing, not an error. Names of people and files are never logged.

export const USERS_ID = 'usr:root'
export const DISABLED_NAME = 'Disabled'
/** This file in the agent's state folder turns the Users folder off (the old way: nothing of it is shown or asked). */
export const USERS_OFF_FILE = 'crm-users-folder.off'
/** The "Users files: Open | Locked" setting, next to the other drive settings in the agent's state folder. */
export const USERS_FILES_FILE = 'crm-users-files.json'
/** How long a "not switched on" (or any unclear) answer is believed before the CRM is asked again. */
export const USERS_RECHECK_MS = 10 * 60_000
const UNCLEAR_MS = 60_000
/** How long the caller's role (admin or not) is believed before the CRM is asked again (V5: one cheap call, org/me). */
export const ME_RECHECK_MS = 60_000
/** The CRM's own words for a call to a space it does not have yet. */
export const NOT_ON_WORDS = 'Personal spaces are not switched on yet'

/** The plain words this module refuses with. */
export const USERS_REFUSALS = {
  addWhere: "New things go into a person's folder or one of its folders.",
  sameSpace: "A personal file or folder can only be moved inside its own person's folder.",
  restoreWhere: "Restoring puts an item back where it was. Move it to the person's own folder (the top of it) to restore it.",
  intoDisabled: 'Disabled is a read-only view: delete an item to hide it, and an administrator restores it from there.',
  alreadyDisabled: 'This item is already disabled: only an administrator restores it. Nothing is removed.',
  ownLevel: "This is the CRM's own and is not renamed or removed here.",
  fromProject: "A project's file stays in its project: it is not moved into the Users folder here.",
} as const

/** The Users folder switch as the agent reads it: on unless USERS_OFF_FILE is in `dir` (looked at on every listing, so it takes effect at once). */
export function usersFolderFile(dir: string): () => boolean {
  const file = path.join(dir, USERS_OFF_FILE)
  return () => !existsSync(file)
}

/** The setting from an untrusted value: one of the two exact words, else Open (a bad or missing value must never mean Locked, nor anything else). */
export function usersFilesOf(v: unknown): CrmUsersFiles {
  return typeof v === 'string' && (CRM_USERS_FILES as readonly string[]).includes(v) ? (v as CrmUsersFiles) : 'open'
}

/** The "Users files" setting in `dir`: read on every use (a change applies to the next upload at once), written whole. */
export function usersFilesSetting(dir: string): { get(): CrmUsersFiles; set(v: CrmUsersFiles): void } {
  const file = path.join(dir, USERS_FILES_FILE)
  return {
    get() {
      try {
        return usersFilesOf((JSON.parse(readFileSync(file, 'utf8')) as { files?: unknown }).files)
      } catch {
        return 'open'
      }
    },
    set(v) {
      writeAtomic(file, `${JSON.stringify({ files: usersFilesOf(v) })}\n`)
    },
  }
}

// ---- what the CRM sends ------------------------------------------------------------------------------------------------

/** A personal file as the service reads it (the same fields as a project's file, so the one reading path serves both). */
export interface UserRawFile {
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

interface UGroup {
  id: string
  name: string
  parentId: string | null
  createdAt: string | null
}

interface Lists {
  at: number
  groups: UGroup[]
  files: UserRawFile[]
}

interface Me {
  id: string
  admin: boolean
}

interface Person {
  id: string
  /** The name the folder shows. */
  name: string
}

/** What this module needs of the service: the CRM's calls, the clock and the service's own words and rules. */
export interface UsersCtx {
  now(): number
  ttlMs: number
  /** The CRM's call: throws the service's error for a refusal (`what` is "this folder"). */
  call(method: string, sub: string, what: string, init?: { json?: unknown }): Promise<Response>
  /** A call whose status the caller reads itself (the feature detection): throws only when the CRM cannot be reached or nobody is signed in. */
  ask(method: string, sub: string): Promise<{ status: number; json: unknown }>
  /** Who is signed in: changes with the account (the detection is made again). */
  who(): string
  session(): { name: string | null; username: string | null }
  mayUpload(): Promise<boolean>
  enabled(): boolean
  coolingDown(): boolean
  /**
   * F-464 (the CRM-load note): the CRM's list of files failed and is being waited on (the listing's own ladder, service.ts LISTING_RETRY_MS). The service counts it in `coolingDown` (the first look of the feature detection and the role's
   * refresh are not made), and `tree` asks for nothing either (state 'unknown': what is placed of Users is held, as for any look that failed). Left out (tests, older callers): never.
   */
  listingDown?(): boolean
  /** What the service knows of the tree changed (its generation moves, so a drive drops its kept listings). */
  changed(): void
  error(status: number, code: CrmFilesErrorCode, message: string): Error
  badName(name: string): string | null
  sameName(a: string, b: string): boolean
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const iso = (v: unknown): string | null => {
  const s = text(v)
  return s && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null
}
const NO: CrmRights = { open: true, upload: false, mkdir: false, rename: false, move: false, version: false }
const isDriveLink = (url: string): boolean => /^https:\/\/(drive|docs)\.google\.com\//i.test(url)
const byName = (a: CrmNode, b: CrmNode) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.id.localeCompare(b.id)

/** A person's name as a folder name: no path parts, no control characters, not empty, at most 100 characters. */
export function folderNameOf(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let n = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\\/]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100).trim()
  if (n === '' ) n = 'Person'
  if (n === '.' || n === '..') n = `_${n}`
  return n
}

/** The LAST n characters of an id (letters and digits only). The CRM's user ids are time-ordered (UUID v7): their START is a clock (the first 6 characters repeat for hours, the first 8 for a minute), their END is random. */
const tailOf = (id: string, n: number) => {
  const t = id.replace(/[^A-Za-z0-9]/g, '')
  return t.slice(Math.max(0, t.length - n)) || 'x'
}

/**
 * One folder name per person: the name, and when two people have the same name (any case) each gets " (<the last 6 characters of the id>)", more characters until no two names are equal (and none equals a
 * person's own plain name): the same names whatever the order of the CRM's list (the same-named people are given theirs in id order). V1 (Agent 14's read): the START of an id is a timestamp, so it can repeat.
 */
export function personNames(people: { id: string; fullName: string; username: string }[]): Person[] {
  const clean = people.map(p => ({ id: p.id, name: folderNameOf(p.fullName || p.username || p.id.slice(0, 8)) }))
  const low = (s: string) => s.toLowerCase()
  const count = new Map<string, number>()
  for (const p of clean) count.set(low(p.name), (count.get(low(p.name)) ?? 0) + 1)
  // a name that is alone is kept as it is, and no suffixed name may equal it
  const taken = new Set(clean.filter(p => count.get(low(p.name)) === 1).map(p => low(p.name)))
  const made = new Map<string, string>()
  const same = clean.filter(p => (count.get(low(p.name)) ?? 0) > 1).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const p of same) {
    const most = Math.max(p.id.replace(/[^A-Za-z0-9]/g, '').length, 6)
    let n = 6
    let name = `${p.name} (${tailOf(p.id, n)})`
    while (taken.has(low(name)) && n < most) name = `${p.name} (${tailOf(p.id, ++n)})`
    // even the whole id was not enough (two ids that differ only in characters left out): a count after it
    for (let k = 2; taken.has(low(name)); k++) name = `${p.name} (${tailOf(p.id, most)}-${k})`
    taken.add(low(name))
    made.set(p.id, name)
  }
  return clean.map(p => (made.has(p.id) ? { id: p.id, name: made.get(p.id) as string } : p))
}

type Parsed =
  | { kind: 'root' }
  | { kind: 'person'; u: string }
  | { kind: 'folder'; u: string; g: string }
  | { kind: 'dis'; u: string }
  | { kind: 'dfolder'; u: string; g: string }
  | { kind: 'file'; u: string; f: string }

function parse(id: string): Parsed | null {
  if (id === USERS_ID) return { kind: 'root' }
  const [k, a, b, ...rest] = id.split(':')
  if (rest.length > 0 || !a) return null
  if (k === 'usr') return { kind: 'person', u: a }
  if (k === 'udis') return b === undefined ? { kind: 'dis', u: a } : null
  if (!b) return null
  if (k === 'ugrp') return { kind: 'folder', u: a, g: b }
  if (k === 'udgrp') return { kind: 'dfolder', u: a, g: b }
  if (k === 'ufile') return { kind: 'file', u: a, f: b }
  return null
}

export interface UsersSpace {
  /** Is this id one of the Users tree's? (A cheap look at the id: nothing is asked of the CRM.) */
  owns(id: string): boolean
  /** The "Users" folder as the root's child, or null: switched off, or the CRM does not have the personal spaces (yet). */
  rootEntry(): Promise<CrmNode | null>
  children(id: string): Promise<{ node: CrmNode; children: CrmNode[]; path: { id: string; name: string }[] }>
  /** A personal file for reading and for a new version: its record and its node. */
  file(id: string): Promise<{ f: UserRawFile; node: CrmNode }>
  /** The place a NEW thing may go: a person's folder or a personal folder ({ u, g }); anything else is refused in plain words. */
  target(parent: string): { u: string; g: string | null }
  folder(parent: string, name: string): Promise<CrmNode>
  rename(id: string, name: string): Promise<CrmNode>
  move(id: string, to: string): Promise<CrmNode>
  /** A delete: PATCH .../disable. Nothing is removed. */
  remove(id: string): Promise<void>
  recordNew(parent: string, name: string, type: string, size: number, sent: { key: string; url: string }): Promise<CrmNode>
  recordVersion(id: string, type: string, size: number, sent: { key: string; url: string }): Promise<CrmNode>
  /** The CRM is asked again whether it has the personal spaces (a mount's start, a sign-in). */
  recheck(): void
  /** What is known of the CRM's personal spaces now: true (it has them), false (not yet), null (not asked / unclear). */
  supported(): boolean | null
  /** F-426: the whole Users folder at once, for the cloud folder (CRM Files in Explorer's left pane). See UsersTree. */
  tree(o?: UsersTreeOptions): Promise<UsersTree>
}

/** F-426: how much one look at the whole Users folder may ask of the CRM (each person's space is two calls: its folders and its files). */
export interface UsersTreeOptions {
  /** Another person's space (an administrator sees everybody's, read only) is asked again only when its lists are older than this; the caller's own at every look. */
  othersMaxAgeMs?: number
  /** People whose space is asked of the CRM in one look (the caller's own always); the others wait for the next look (`more`). */
  perLook?: number
}
/** F-426: another person's space is listed again at most every 5 minutes (as "This PC's folder" keeps a project's folders: SYNC_GROUPS_MAX_AGE_MS). */
export const USERS_OTHERS_MAX_AGE_MS = 5 * 60_000
/** F-426: people's spaces asked in one look (16 calls at most), 4 at once. */
export const USERS_PER_LOOK = 8
const USERS_AT_ONCE = 4

/**
 * F-426: the Users folder as ONE list, for the cloud folder: the "Users" folder, a folder per person the caller may see, and inside each everything of that person's space to ANY depth (not the
 * read-only "Disabled" view: a hidden item is not placed). The caller's OWN space carries the drive's rights (a new file, a new version, a new folder, a rename, a move inside it, a delete =
 * DISABLE); ANOTHER person's (an administrator sees everybody's) is READ ONLY here: no right but opening.
 */
export interface UsersTree {
  /** 'on': listed; 'off': no Users folder (switched off, or the CRM has no personal space for this account): what was placed of it goes, as anything the CRM stops listing; 'unknown': the CRM could not be asked now. */
  state: 'on' | 'off' | 'unknown'
  /** The nodes (each names its parent); a file with its record (its size and version token are the service's to say). */
  items: { node: CrmNode; raw?: UserRawFile }[]
  /** The person folders (usr:<id>) whose folders are ALL in `items` (a folder made on this PC may go up there). */
  listed: string[]
  /** People (their ids) whose space could not be read in this look, '*' when not even who the people are: what was placed of them is HELD as it is (never taken as removed). */
  held: string[]
  /** People left for the next look (the first fill of a big organisation is spread over several). */
  more: boolean
}

export function createUsersSpace(ctx: UsersCtx): UsersSpace {
  let on: boolean | null = null
  let checkedAt = 0
  let retryAt = 0
  let knownFor = ''
  let me: Me | null = null
  let peopleHit: { at: number; list: { id: string; fullName: string; username: string }[] } | null = null
  const lists = new Map<string, Lists>()
  const loading = new Map<string, Promise<Lists>>()
  let detecting: Promise<Me | null> | null = null
  let refreshing: Promise<Me | null> | null = null
  /** When the caller's role was last asked of the CRM (V5: a role is believed for ME_RECHECK_MS, not for ever). */
  let meAt = 0
  /** Moves at every forget(): a look that was started before it must not write what it learned (an account switched while it was in flight). */
  let epoch = 0

  const forget = () => {
    epoch++
    on = null
    me = null
    meAt = 0
    peopleHit = null
    retryAt = 0
    lists.clear()
    loading.clear()
    detecting = null
    refreshing = null
  }

  /** The caller, when the Users folder is on and the CRM has it; null otherwise (nothing is asked again for a while). */
  async function ready(): Promise<Me | null> {
    if (!ctx.enabled()) return null
    const who = ctx.who()
    if (who !== knownFor) {
      knownFor = who
      forget()
    }
    if (on === true && me) {
      // V5: the role is asked of the CRM again after a minute (one cheap call: org/me), so a demoted administrator stops being offered everybody's names
      if (ctx.now() - meAt < ME_RECHECK_MS || ctx.coolingDown()) return me
      const look = (refreshing ??= refreshMe().finally(() => {
        if (refreshing === look) refreshing = null
      }))
      return look
    }
    if (on === false && ctx.now() - checkedAt < USERS_RECHECK_MS) return null
    if (on === null && retryAt > ctx.now()) return null
    if (ctx.coolingDown()) return on === true ? me : null
    // several readers at once (a drive asks about every file of a folder) share ONE look
    const first = (detecting ??= detect().finally(() => {
      if (detecting === first) detecting = null
    }))
    return first
  }

  /** The caller's role again (the folder is on). Same person and still a member: the role is updated, and what was shown by the old role is dropped when it changed; no longer a member or a client: the folder is gone. */
  async function refreshMe(): Promise<Me | null> {
    const ep = epoch
    const prev = me
    try {
      const m = await ctx.ask('GET', 'org/me')
      if (ep !== epoch) return null
      const j = isObject(m.json) ? m.json : {}
      const id = text(j.userId)
      const role = text(j.role).toLowerCase()
      if (m.status === 200 && id && prev && id === prev.id && (role === 'admin' || role === 'owner' || role === 'staff')) {
        const next: Me = { id, admin: role === 'admin' || role === 'owner' }
        meAt = ctx.now()
        me = next
        if (next.admin !== prev.admin) {
          peopleHit = null
          lists.clear()
          loading.clear()
          ctx.changed()
        }
        return next
      }
      if (m.status === 200 && id) {
        // another account, or a client seat now: ask everything again from the start
        forget()
        knownFor = ctx.who()
        return null
      }
      if (m.status === 404 || m.status === 403) {
        on = false
        checkedAt = ctx.now()
        me = null
        lists.clear()
        loading.clear()
        ctx.changed()
        return null
      }
    } catch {
      // unclear (the CRM busy): what is known stays, asked again in a minute
    }
    if (ep === epoch) meAt = ctx.now()
    return prev
  }

  async function detect(): Promise<Me | null> {
    const ep = epoch
    const unclear = () => {
      if (ep === epoch) retryAt = ctx.now() + UNCLEAR_MS
      return null
    }
    const off = () => {
      if (ep === epoch) {
        on = false
        checkedAt = ctx.now()
      }
      return null
    }
    try {
      const m = await ctx.ask('GET', 'org/me')
      const j = isObject(m.json) ? m.json : {}
      const id = text(j.userId)
      const role = text(j.role).toLowerCase()
      if (m.status !== 200 || !id) {
        // no organisation for this account: no personal space; anything else is unclear (asked again soon, nothing said)
        if (m.status !== 404 && m.status !== 403) return unclear()
        return off()
      }
      // a client seat has no personal space
      if (role !== 'admin' && role !== 'owner' && role !== 'staff') return off()
      const probe = await ctx.ask('GET', `org/file-groups?space=${encodeURIComponent(id)}`)
      // 400 "not switched on yet" (the CRM has the code, not the migration) and any other 400 or a 404 (an OLD CRM: the live one today answers "projectId is required" to a call that names no project) both mean: no Users folder, asked again in 10 minutes.
      if (probe.status === 400 || probe.status === 404) return off()
      if (probe.status !== 200) return unclear()
      // V5: a look that was started for another account (a sign-in changed while it was in flight) learns nothing for this one
      if (ep !== epoch) return null
      on = true
      me = { id, admin: role === 'admin' || role === 'owner' }
      meAt = ctx.now()
      return me
    } catch {
      return unclear()
    }
  }

  async function peopleOf(m: Me): Promise<Person[]> {
    return (await peopleLook(m)).people
  }

  /** The people the caller may see; `complete` false when an administrator's list of everybody could not be read now (only the caller's own folder is known then). */
  async function peopleLook(m: Me): Promise<{ people: Person[]; complete: boolean }> {
    const own = ctx.session()
    let list = peopleHit && ctx.now() - peopleHit.at < 60_000 ? peopleHit.list : null
    if (!list) {
      try {
        const r = await ctx.ask('GET', 'org/members')
        const arr = isObject(r.json) && Array.isArray(r.json.members) ? r.json.members : null
        if (r.status === 200 && arr) {
          list = []
          for (const e of arr) {
            if (!isObject(e)) continue
            const id = text(e.userId)
            if (!id || text(e.role).toLowerCase() === 'client') continue
            list.push({ id, fullName: text(e.fullName), username: text(e.username) })
          }
          peopleHit = { at: ctx.now(), list }
        }
      } catch {
        // the people are not known now: the caller's own folder is still there
      }
    }
    const all = personNames(list ?? [{ id: m.id, fullName: own.name ?? '', username: own.username ?? '' }])
    if (!all.some(p => p.id === m.id)) all.push({ id: m.id, name: folderNameOf(own.name ?? own.username ?? 'Me') })
    // a member sees only their own folder; an administrator every person of the organisation
    const people = (m.admin ? all : all.filter(p => p.id === m.id)).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.id.localeCompare(b.id))
    return { people, complete: !m.admin || list !== null }
  }

  const may = (m: Me, u: string) => m.admin || u === m.id

  // ---- the lists of one space ----------------------------------------------------------------------------------------------

  async function fetchGroups(u: string, disabled: boolean): Promise<UGroup[]> {
    const r = await ctx.ask('GET', `org/file-groups?space=${encodeURIComponent(u)}${disabled ? '&disabled=true' : ''}`)
    if (r.status === 400 && isObject(r.json) && text(r.json.error).startsWith(NOT_ON_WORDS)) {
      on = false
      checkedAt = ctx.now()
      me = null
      throw ctx.error(404, 'notfound', 'There is no such folder.')
    }
    if (r.status === 404 || r.status === 403) throw ctx.error(404, 'notfound', 'There is no such folder.')
    const arr = isObject(r.json) && Array.isArray(r.json.groups) ? r.json.groups : null
    if (r.status !== 200 || !arr) throw ctx.error(502, 'crm-down', 'The CRM did not answer. Try again in a moment.')
    const out: UGroup[] = []
    for (const e of arr) {
      if (!isObject(e)) continue
      const id = text(e.id)
      const name = text(e.name)
      if (id && name) out.push({ id, name, parentId: text(e.parentId) || null, createdAt: iso(e.createdAt) })
    }
    return out
  }

  function rawFile(e: Record<string, unknown>, u: string): UserRawFile | null {
    const id = text(e.id)
    if (!id) return null
    return {
      id,
      fileName: text(e.fileName) || text(e.fileKey).split('/').pop() || id,
      fileKey: text(e.fileKey),
      fileUrl: text(e.fileUrl),
      fileType: text(e.fileType) || null,
      fileSize: num(e.fileSize),
      folder: text(e.folder).trim() || 'users',
      groupId: text(e.groupId) || null,
      source: text(e.source) || `user:${u}`,
      createdAt: iso(e.createdAt),
      updatedAt: iso(e.updatedAt) ?? iso(e.modifiedAt),
      versions: num(e.versionCount) ?? num(e.currentVersion),
    }
  }

  async function fetchFiles(u: string, disabled: boolean): Promise<UserRawFile[]> {
    const base = `org/files?space=${encodeURIComponent(u)}${disabled ? '&disabled=true' : ''}`
    const out: UserRawFile[] = []
    const take = (j: unknown): { total: number; pages: number; limit: number } | null => {
      const arr = isObject(j) && Array.isArray(j.files) ? j.files : null
      if (!arr) return null
      for (const e of arr) {
        const f = isObject(e) ? rawFile(e, u) : null
        if (f) out.push(f)
      }
      const p = isObject(j) && isObject(j.pagination) ? j.pagination : null
      return { total: num(p?.total) ?? arr.length, pages: num(p?.totalPages) ?? 1, limit: num(p?.limit) ?? arr.length }
    }
    const first = await ctx.ask('GET', `${base}&all=true`)
    if (first.status === 404 || first.status === 403) throw ctx.error(404, 'notfound', 'There is no such folder.')
    const info = first.status === 200 ? take(first.json) : null
    if (!info) throw ctx.error(502, 'crm-down', 'The CRM did not answer. Try again in a moment.')
    // all=true answers the whole list; should the CRM page it anyway, the rest is read page by page.
    for (let page = 2; page <= Math.min(info.pages, 200) && out.length < info.total; page++) {
      const r = await ctx.ask('GET', `${base}&page=${page}&limit=${info.limit}`)
      if (r.status !== 200 || !take(r.json)) break
    }
    return out
  }

  async function listsOf(u: string, disabled: boolean): Promise<Lists> {
    const key = `${disabled ? 'd' : 'e'}:${u}`
    const hit = lists.get(key)
    if (hit && ctx.now() - hit.at < ctx.ttlMs) return hit
    const running = loading.get(key)
    if (running) return running
    const run = (async () => {
      const [groups, files] = await Promise.all([fetchGroups(u, disabled), fetchFiles(u, disabled)])
      const l: Lists = { at: ctx.now(), groups, files }
      lists.set(key, l)
      return l
    })().finally(() => loading.delete(key))
    loading.set(key, run)
    return run
  }

  /** A change in this person's space: their lists are asked of the CRM again, at once. */
  function changed(u: string) {
    lists.delete(`e:${u}`)
    lists.delete(`d:${u}`)
    ctx.changed()
  }

  // ---- the nodes -------------------------------------------------------------------------------------------------------

  const personId = (u: string) => `usr:${u}`
  const folderId = (u: string, g: string) => `ugrp:${u}:${g}`
  const disId = (u: string) => `udis:${u}`
  const dfolderId = (u: string, g: string) => `udgrp:${u}:${g}`
  const fileId = (u: string, f: string) => `ufile:${u}:${f}`

  const usersNode = (n?: number): CrmNode => ({ id: USERS_ID, kind: 'category', name: CRM_USERS_FOLDER, parentId: 'root', isFolder: true, ...(n !== undefined ? { childCount: n } : {}), rights: NO })

  function personNode(p: Person, mayUp: boolean, count?: number): CrmNode {
    return { id: personId(p.id), kind: 'project', name: p.name, parentId: USERS_ID, isFolder: true, ...(count !== undefined ? { childCount: count } : {}), rights: { ...NO, upload: mayUp, mkdir: true } }
  }

  function groupNode(u: string, g: UGroup, parent: string, count: number, mayUp: boolean): CrmNode {
    return { id: folderId(u, g.id), kind: 'group', name: g.name, parentId: parent, isFolder: true, ...(g.createdAt ? { createdAt: g.createdAt } : {}), childCount: count, rights: { ...NO, upload: mayUp, mkdir: true, rename: true, move: true, remove: true } }
  }

  function fileNode(u: string, f: UserRawFile, parent: string, mayUp: boolean): CrmNode {
    const mod = f.updatedAt ?? f.createdAt
    return {
      id: fileId(u, f.id),
      kind: 'file',
      name: f.fileName,
      parentId: parent,
      isFolder: false,
      ...(f.fileSize !== null ? { size: f.fileSize } : {}),
      ...(f.fileType ? { type: f.fileType } : {}),
      ...(f.createdAt ? { createdAt: f.createdAt } : {}),
      ...(mod ? { modifiedAt: mod } : {}),
      ...(f.versions !== null ? { versions: f.versions } : {}),
      rights: { ...NO, rename: true, move: true, version: mayUp && isDriveLink(f.fileUrl), remove: true },
    }
  }

  /** A hidden item as the Disabled view shows it: read only; an administrator may move it out (that is the restore). */
  const disabledRights = (m: Me): CrmRights => ({ ...NO, move: m.admin })

  function disabledGroupNode(u: string, g: UGroup, parent: string, count: number, m: Me): CrmNode {
    return { id: dfolderId(u, g.id), kind: 'group', name: g.name, parentId: parent, isFolder: true, ...(g.createdAt ? { createdAt: g.createdAt } : {}), childCount: count, rights: disabledRights(m) }
  }

  function disabledFileNode(u: string, f: UserRawFile, parent: string, m: Me): CrmNode {
    const n = fileNode(u, f, parent, false)
    return { ...n, rights: disabledRights(m) }
  }

  const disNode = (u: string, count?: number): CrmNode => ({ id: disId(u), kind: 'group', name: DISABLED_NAME, parentId: personId(u), isFolder: true, ...(count !== undefined ? { childCount: count } : {}), rights: NO })

  const chainOf = (groups: UGroup[], g: UGroup | undefined): UGroup[] => {
    const chain: UGroup[] = []
    const seen = new Set<string>()
    for (let c = g; c && !seen.has(c.id); c = c.parentId ? groups.find(x => x.id === c!.parentId) : undefined) {
      seen.add(c.id)
      chain.unshift(c)
    }
    return chain
  }

  async function personOf(m: Me, u: string): Promise<Person> {
    if (!may(m, u)) throw ctx.error(404, 'notfound', 'There is no such folder.')
    const p = (await peopleOf(m)).find(x => x.id === u)
    if (!p) throw ctx.error(404, 'notfound', 'There is no such folder.')
    return p
  }

  async function children(id: string): Promise<{ node: CrmNode; children: CrmNode[]; path: { id: string; name: string }[] }> {
    const m = await ready()
    const p = parse(id)
    if (!m || !p) throw ctx.error(404, 'notfound', 'There is no such folder.')
    const crumbs = [{ id: 'root', name: 'CRM files' }, { id: USERS_ID, name: CRM_USERS_FOLDER }]
    if (p.kind === 'root') {
      const people = await peopleOf(m)
      const mayUp = await ctx.mayUpload()
      const kids = people.map(x => personNode(x, mayUp))
      return { node: usersNode(kids.length), children: kids.sort(byName), path: crumbs.slice(0, 2) }
    }
    if (p.kind === 'file') throw ctx.error(400, 'failed', 'That is a file, not a folder.')
    const person = await personOf(m, p.u)
    const here = [...crumbs, { id: personId(p.u), name: person.name }]
    const mayUp = await ctx.mayUpload()

    if (p.kind === 'dis' || p.kind === 'dfolder') {
      const l = await listsOf(p.u, true)
      const ids = new Set(l.groups.map(g => g.id))
      const parent = p.kind === 'dis' ? disId(p.u) : dfolderId(p.u, p.g)
      const gid = p.kind === 'dfolder' ? p.g : null
      if (gid && !ids.has(gid)) throw ctx.error(404, 'notfound', 'That folder is not there.')
      const under = (parentId: string | null) => (gid ? parentId === gid : !parentId || !ids.has(parentId))
      const kidsGroups = l.groups.filter(g => under(g.parentId))
      const countIn = (g: UGroup) => l.files.filter(f => f.groupId === g.id).length + l.groups.filter(x => x.parentId === g.id).length
      const kids = [...kidsGroups.map(g => disabledGroupNode(p.u, g, parent, countIn(g), m)), ...l.files.filter(f => under(f.groupId)).map(f => disabledFileNode(p.u, f, parent, m))].sort(byName)
      const path = [...here, { id: disId(p.u), name: DISABLED_NAME }]
      if (gid) for (const g of chainOf(l.groups, l.groups.find(x => x.id === gid))) path.push({ id: dfolderId(p.u, g.id), name: g.name })
      const g1 = gid ? l.groups.find(x => x.id === gid) : undefined
      const up = g1?.parentId && ids.has(g1.parentId) ? dfolderId(p.u, g1.parentId) : disId(p.u)
      const node = g1 ? disabledGroupNode(p.u, g1, up, kids.length, m) : disNode(p.u, kids.length)
      return { node, children: kids, path }
    }

    const l = await listsOf(p.u, false)
    const ids = new Set(l.groups.map(g => g.id))
    const gid = p.kind === 'folder' ? p.g : null
    const g0 = gid ? l.groups.find(g => g.id === gid) : undefined
    if (gid && !g0) throw ctx.error(404, 'notfound', 'That folder is not there.')
    const parent = gid ? folderId(p.u, gid) : personId(p.u)
    // a folder (or file) whose folder is not in the CRM's list sits at the top, as a project's does
    const under = (parentId: string | null) => (gid ? parentId === gid : !parentId || !ids.has(parentId))
    const countIn = (g: UGroup) => l.files.filter(f => f.groupId === g.id).length + l.groups.filter(x => x.parentId === g.id).length
    const kids = [...l.groups.filter(g => under(g.parentId)).map(g => groupNode(p.u, g, parent, countIn(g), mayUp)), ...l.files.filter(f => under(f.groupId)).map(f => fileNode(p.u, f, parent, mayUp))].sort(byName)
    const path = [...here]
    for (const g of chainOf(l.groups, g0)) path.push({ id: folderId(p.u, g.id), name: g.name })
    if (!gid) {
      // the person's own folder holds the read-only Disabled view as its last child
      kids.push(disNode(p.u))
      return { node: personNode(person, mayUp, kids.length), children: kids, path }
    }
    const node = groupNode(p.u, g0 as UGroup, g0?.parentId && ids.has(g0.parentId) ? folderId(p.u, g0.parentId) : personId(p.u), kids.length, mayUp)
    return { node, children: kids, path }
  }

  async function file(id: string): Promise<{ f: UserRawFile; node: CrmNode }> {
    const m = await ready()
    const p = parse(id)
    if (!m || !p || p.kind !== 'file') throw ctx.error(404, 'notfound', 'That is not a file.')
    if (!may(m, p.u)) throw ctx.error(404, 'notfound', 'That file is not there (it may have been removed in the CRM).')
    const mayUp = await ctx.mayUpload()
    for (let attempt = 0; attempt < 2; attempt++) {
      const e = await listsOf(p.u, false)
      const hit = e.files.find(x => x.id === p.f)
      if (hit) {
        const g = hit.groupId && e.groups.some(x => x.id === hit.groupId) ? folderId(p.u, hit.groupId) : personId(p.u)
        return { f: hit, node: fileNode(p.u, hit, g, mayUp) }
      }
      const d = await listsOf(p.u, true)
      const dh = d.files.find(x => x.id === p.f)
      if (dh) {
        const g = dh.groupId && d.groups.some(x => x.id === dh.groupId) ? dfolderId(p.u, dh.groupId) : disId(p.u)
        return { f: dh, node: disabledFileNode(p.u, dh, g, m) }
      }
      // not in either list: they may be a few seconds old (a file just made elsewhere): ask once more
      lists.delete(`e:${p.u}`)
      lists.delete(`d:${p.u}`)
    }
    throw ctx.error(404, 'notfound', 'That file is not there (it may have been removed in the CRM).')
  }

  function target(parent: string): { u: string; g: string | null } {
    const p = parse(parent)
    if (p?.kind === 'person') return { u: p.u, g: null }
    if (p?.kind === 'folder') return { u: p.u, g: p.g }
    throw ctx.error(403, 'forbidden', USERS_REFUSALS.addWhere)
  }

  async function needFree(parent: string, name: string, except?: string) {
    const kids = (await children(parent)).children
    if (kids.some(c => ctx.sameName(c.name, name) && c.id !== except)) throw ctx.error(409, 'conflict', `"${name}" is already there.`)
  }

  const idOf = (rec: unknown): string => (isObject(rec) ? text(rec.id) || (isObject(rec.file) ? text(rec.file.id) : '') || (isObject(rec.group) ? text(rec.group.id) : '') : '')

  async function folder(parent: string, name: string): Promise<CrmNode> {
    const bad = ctx.badName(name)
    if (bad) throw ctx.error(400, 'badname', bad)
    const t = target(parent)
    const pn = (await children(parent)).node
    if (!pn.rights.mkdir) throw ctx.error(403, 'forbidden', 'You may not make a folder here.')
    await needFree(parent, name)
    const r = await ctx.call('POST', 'org/file-groups', 'this folder', { json: { space_user_id: t.u, name: name.trim(), ...(t.g ? { parent_id: t.g } : {}) } })
    const rec: unknown = await r.json().catch(() => null)
    changed(t.u)
    const newId = idOf(rec)
    if (newId) return (await children(folderId(t.u, newId))).node
    const hit = (await children(parent)).children.find(c => ctx.sameName(c.name, name))
    if (!hit) throw ctx.error(502, 'failed', 'The CRM made the folder but did not show it.')
    return hit
  }

  async function rename(id: string, name: string): Promise<CrmNode> {
    const bad = ctx.badName(name)
    if (bad) throw ctx.error(400, 'badname', bad)
    const p = parse(id)
    if (p?.kind === 'file') {
      const { node } = await file(id)
      if (!node.rights.rename) throw ctx.error(403, 'forbidden', 'You may not rename this here.')
      if (node.parentId) await needFree(node.parentId, name, id)
      await ctx.call('PATCH', `org/files/${encodeURIComponent(p.f)}/rename`, 'the new name', { json: { file_name: name.trim() } })
      changed(p.u)
      return (await file(id)).node
    }
    if (p?.kind === 'folder') {
      const { node } = await children(id)
      if (node.parentId) await needFree(node.parentId, name, id)
      await ctx.call('PATCH', `org/file-groups/${encodeURIComponent(p.g)}`, 'the new name', { json: { name: name.trim() } })
      changed(p.u)
      return (await children(id)).node
    }
    throw ctx.error(403, 'forbidden', p?.kind === 'dfolder' ? USERS_REFUSALS.alreadyDisabled : USERS_REFUSALS.ownLevel)
  }

  async function move(id: string, to: string): Promise<CrmNode> {
    const p = parse(id)
    const dest = parse(to)
    if (!p || p.kind === 'root' || p.kind === 'person' || p.kind === 'dis') throw ctx.error(403, 'forbidden', USERS_REFUSALS.ownLevel)
    const u = p.u
    if (dest?.kind === 'dis' || dest?.kind === 'dfolder') throw ctx.error(403, 'forbidden', USERS_REFUSALS.intoDisabled)
    if (!dest || dest.kind === 'root' || ('u' in dest && dest.u !== u)) throw ctx.error(403, 'forbidden', USERS_REFUSALS.sameSpace)

    // V6: a hidden FOLDER is looked at by id only (a hidden file goes through file(), which checks): the caller's own right to this person's space is checked here first, so a stranger is refused at once
    // (the person's own non-administrator restore still reaches the CRM, which answers with its sentence)
    if (p.kind === 'dfolder') {
      const m = await ready()
      if (!m || !may(m, u)) throw ctx.error(404, 'notfound', 'There is no such folder.')
    }
    // a hidden item: a move OUT of Disabled into the person's own folder is the RESTORE (the CRM puts it back where it was); the CRM answers who may
    const hidden = p.kind === 'dfolder' ? true : p.kind === 'file' ? /^ud(is|grp):/.test((await file(id)).node.parentId ?? '') : false
    if (hidden) {
      if (dest.kind !== 'person') throw ctx.error(403, 'forbidden', USERS_REFUSALS.restoreWhere)
      if (p.kind === 'dfolder') await ctx.call('PATCH', `org/file-groups/${encodeURIComponent(p.g)}/restore`, 'restoring this folder')
      else await ctx.call('PATCH', `org/files/${encodeURIComponent((p as { f: string }).f)}/restore`, 'restoring this file')
      changed(u)
      return p.kind === 'dfolder' ? (await children(folderId(u, p.g))).node : (await file(id)).node
    }

    if (p.kind === 'file') {
      const { node } = await file(id)
      if (!node.rights.move) throw ctx.error(403, 'forbidden', 'You may not move this here.')
      if (node.parentId === to) return node
      const f = (await file(id)).f
      await needFree(to, f.fileName, id)
      await ctx.call('PATCH', `org/files/${encodeURIComponent(p.f)}/group`, 'the move', { json: { group_id: dest.kind === 'folder' ? dest.g : null } })
      changed(u)
      return (await file(id)).node
    }
    if (p.kind === 'folder') {
      const { node } = await children(id)
      if (!node.rights.move) throw ctx.error(403, 'forbidden', 'You may not move this here.')
      if (node.parentId === to) return node
      await needFree(to, node.name, id)
      await ctx.call('PATCH', `org/file-groups/${encodeURIComponent(p.g)}/move`, 'the move', { json: { parent_id: dest.kind === 'folder' ? dest.g : null } })
      changed(u)
      return (await children(id)).node
    }
    throw ctx.error(403, 'forbidden', USERS_REFUSALS.ownLevel)
  }

  async function remove(id: string): Promise<void> {
    const p = parse(id)
    if (p?.kind === 'file') {
      const { node } = await file(id)
      if (!node.rights.remove) throw ctx.error(403, 'nodelete', USERS_REFUSALS.alreadyDisabled)
      await ctx.call('PATCH', `org/files/${encodeURIComponent(p.f)}/disable`, 'hiding this file')
      changed(p.u)
      return
    }
    if (p?.kind === 'folder') {
      await children(id)
      await ctx.call('PATCH', `org/file-groups/${encodeURIComponent(p.g)}/disable`, 'hiding this folder')
      changed(p.u)
      return
    }
    throw ctx.error(403, 'nodelete', p?.kind === 'dfolder' || p?.kind === 'dis' ? USERS_REFUSALS.alreadyDisabled : USERS_REFUSALS.ownLevel)
  }

  async function recordNew(parent: string, name: string, type: string, size: number, sent: { key: string; url: string }): Promise<CrmNode> {
    const t = target(parent)
    const body: Record<string, unknown> = { space_user_id: t.u, file_name: name, file_key: sent.key, file_url: sent.url, file_type: type || 'application/octet-stream', ...(t.g ? { group_id: t.g } : {}) }
    // The CRM refuses a size of 0 (an empty file goes up without one).
    if (size > 0) body.file_size = size
    const r = await ctx.call('POST', 'org/files', 'this file', { json: body })
    const rec: unknown = await r.json().catch(() => null)
    changed(t.u)
    const newId = idOf(rec)
    if (!newId) {
      const hit = (await children(parent)).children.find(c => ctx.sameName(c.name, name))
      return hit ?? (await children(parent)).node
    }
    return (await file(fileId(t.u, newId))).node
  }

  async function recordVersion(id: string, type: string, size: number, sent: { key: string; url: string }): Promise<CrmNode> {
    const p = parse(id)
    if (p?.kind !== 'file') throw ctx.error(404, 'notfound', 'That is not a file.')
    const { f } = await file(id)
    const body: Record<string, unknown> = { file_name: f.fileName, file_key: sent.key, file_url: sent.url, file_type: type || f.fileType || 'application/octet-stream' }
    if (size > 0) body.file_size = size
    await ctx.call('POST', `org/files/${encodeURIComponent(p.f)}/version`, 'a new version of this file', { json: body })
    changed(p.u)
    return (await file(id)).node
  }

  /** F-426: the whole Users folder for the cloud folder (UsersTree). Bounded: the caller's own space at every look, another person's when older than `othersMaxAgeMs`, at most `perLook` a look. */
  async function tree(o: UsersTreeOptions = {}): Promise<UsersTree> {
    const none = (state: UsersTree['state']): UsersTree => ({ state, items: [], listed: [], held: [], more: false })
    const m = await ready()
    // switched off, or the CRM said this account has no personal space: "off"; anything else (not asked yet, the CRM busy or not reached): "unknown", and nothing placed of it is touched
    if (!m) return none(!ctx.enabled() || on === false ? 'off' : 'unknown')
    // F-464: the CRM's list of files is failing and waited on: nobody's space is asked for (the pass cannot use it: it stops on the list), and nothing placed of Users is touched ('unknown', never 'off')
    if (ctx.listingDown?.()) return none('unknown')
    const { people, complete } = await peopleLook(m)
    const mayUp = await ctx.mayUpload()
    const maxAge = o.othersMaxAgeMs ?? USERS_OTHERS_MAX_AGE_MS
    const budget = o.perLook ?? USERS_PER_LOOK
    const out: UsersTree = { state: 'on', items: [{ node: usersNode() }], listed: [], held: complete ? [] : ['*'], more: false }
    const ageOf = (u: string) => {
      const l = lists.get(`e:${u}`)
      return l ? ctx.now() - l.at : Number.POSITIVE_INFINITY
    }
    // the caller's own space first (asked at every look), then the others, the longest unasked first
    const order = [...people].sort((a, b) => Number(b.id === m.id) - Number(a.id === m.id) || ageOf(b.id) - ageOf(a.id))
    const got = new Map<string, Lists>()
    const ask: Person[] = []
    let others = 0
    for (const p of order) {
      const own = p.id === m.id
      const hit = lists.get(`e:${p.id}`)
      if (hit && ctx.now() - hit.at < (own ? ctx.ttlMs : maxAge)) got.set(p.id, hit)
      else if (own || others++ < budget) ask.push(p)
      // its turn comes at a later look: served as it was listed meanwhile
      else if (hit) got.set(p.id, hit)
      else {
        // never listed yet (the first fill): nothing of it is placed, it comes at the next look
        out.held.push(p.id)
        out.more = true
      }
    }
    const gone = new Set<string>()
    let n = 0
    await Promise.all(
      Array.from({ length: Math.min(USERS_AT_ONCE, ask.length) }, async () => {
        while (n < ask.length) {
          const p = ask[n++]
          try {
            got.set(p.id, await listsOf(p.id, false))
          } catch (e) {
            // the CRM does not show this space (any more): nothing of it is placed
            if ((e as { code?: unknown })?.code === 'notfound') {
              gone.add(p.id)
              continue
            }
            // not read now: what was listed before is served, and nothing placed of it is taken as removed
            const was = lists.get(`e:${p.id}`)
            if (was) got.set(p.id, was)
            out.held.push(p.id)
          }
        }
      }),
    )
    // a list answered "not switched on": the CRM has no personal spaces (yet)
    if (on !== true) return none(on === false ? 'off' : 'unknown')
    for (const p of people) {
      if (gone.has(p.id)) continue
      const own = p.id === m.id
      const ro = (node: CrmNode): CrmNode => (own ? node : { ...node, rights: NO })
      const pid = personId(p.id)
      out.items.push({ node: ro(personNode(p, mayUp)) })
      const l = got.get(p.id)
      if (!l) continue
      const ids = new Set(l.groups.map(g => g.id))
      // as the drive shows them: a folder (or file) whose folder is not in the CRM's list sits at the person's top
      for (const g of l.groups) out.items.push({ node: ro(groupNode(p.id, g, g.parentId && ids.has(g.parentId) ? folderId(p.id, g.parentId) : pid, 0, mayUp)) })
      for (const f of l.files) out.items.push({ node: ro(fileNode(p.id, f, f.groupId && ids.has(f.groupId) ? folderId(p.id, f.groupId) : pid, mayUp)), raw: f })
      if (!out.held.includes(p.id)) out.listed.push(pid)
    }
    return out
  }

  return {
    tree,
    owns: id => /^(usr|ugrp|ufile|udis|udgrp):/.test(id),
    async rootEntry() {
      const m = await ready()
      return m ? usersNode() : null
    },
    children,
    file,
    target,
    folder,
    rename,
    move,
    remove,
    recordNew,
    recordVersion,
    recheck: forget,
    supported: () => on,
  }
}

// kept for the service's typing of the listing it returns
export type UsersChildren = CrmChildren
