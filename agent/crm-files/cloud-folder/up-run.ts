import { createHash } from 'node:crypto'
import { createReadStream, lstatSync } from 'node:fs'
import path from 'node:path'
import { driveType } from '../../drive/mime.ts'
import { baseOf, conflictName, dirOf, keyOf, type Placed } from '../local-sync-plan.ts'
import type { CrmFilesService } from '../service.ts'
import { isPermanent } from '../spool.ts'
import { syncReason, track } from '../sync-log.ts'
import type { DriveignoreFile } from '../driveignore.ts'
import { relKey, type PlaceState } from './plan.ts'
import type { ScanEntry } from './protocol.ts'
import { backRel, folderMoveRefusal, moveRefusal, planUp, retryAfterMs, slashRel, stateOfNote, type LocalLook, type UpAction, type UpState } from './up.ts'

// F-420 phase 2: the WRITE side's executor, on the agent's main thread (host.ts runs it inside each pass, this PC's own work first). The decisions are up.ts's (plan() of "This PC's folder");
// this does them, through the CRM files service the drive uses (its rights, its names, Google Drive for big files), and every send goes through the service's upload / version, which record it
// in the F-415 sync log (track()). A send that fails is tried again 1 min later, doubling to 2 h ("This PC's folder"'s rule); a refusal of the CRM is said in its own plain words. A refusal the CRM gives
// FOR GOOD (a file type it does not take, a right it does not give: isPermanent) cannot pass by waiting, so it is NOT sent again until the FILE changes (its size or write time), the person presses "Try again",
// or REFUSED_WAIT_MS has passed, and it is kept across a restart of the app (an Update): found on Alter, 5 Dec 2026, where 195 refused .js files were sent again every minute and filled the sync log.
//
// THE GUARANTEE (as phase 1's for turning off): nothing here ever overwrites, frees or deletes a file of this PC. A file is only READ (to send it), RENAMED by the agent with Windows' rename that
// never replaces (a changed copy kept beside the CRM's, a move the CRM refused put back), or told to Windows as in step (marked in sync / made a placeholder) AFTER it was sent and only while it
// is still exactly what was sent. Nothing is ever deleted in the CRM from here: the service has no delete, and nothing here asks for one.

/** F-420 fixes 2 (S1): why a copy of a CRM file without a record does not go up. */
export const ORPHAN_REASON = 'It is a copy of a CRM file the app has no record of (the CRM may have moved or deleted that file), so it is not sent up as a new file. Move it out of this folder to keep it.'
/** Files sent at once. */
const SENDS_AT_ONCE = 2
/** How long a refusal the CRM gives for good is left alone when nothing changes (the file, or the person pressing "Try again"): hours, not minutes. */
export const REFUSED_WAIT_MS = 6 * 3600_000
/** The most refusals kept on disk (the oldest to be retried go first). */
export const REFUSED_KEEP = 2_000

/** One refusal for good, as kept on disk: which path (its key), the CRM's own words, the file as it was (size:write time) and when it may be tried again. */
export interface RefusedRow {
  key: string
  why: string
  sig: string
  until: number
}

/** Where the refusals for good are kept across a restart (host.ts: a small file in the state folder). */
export interface RefusedStore {
  load(): RefusedRow[]
  save(rows: RefusedRow[]): void
}
/** A file at a CRM file's place that the agent never placed is compared with the CRM's by its bytes only up to this size (a download); a bigger one is kept beside without comparing. */
const COMPARE_MAX = 100 * 1024 * 1024

export interface UpFile {
  rel: string
  state: UpState
  /** Plain words: why it waits or did not go up. */
  reason: string | null
}

export interface UpPassInput {
  call<T>(op: string, args: unknown): Promise<T>
  svc: CrmFilesService
  /** The folder (absolute). */
  root: string
  state: PlaceState
  entries: readonly ScanEntry[]
  look: LocalLook
  placed: Map<string, Placed>
  ignores: DriveignoreFile[]
  groupsListed: ReadonlySet<string>
}

export interface UpPassResult {
  /** Something changed in the CRM (sent up, moved, renamed, a folder made): the CRM's list is read again before the placeholders' pass. */
  crmChanged: boolean
  /** The agent renamed something in the folder (kept beside, put back): the folder is looked at again. */
  pathsChanged: boolean
  /** Paths the agent moved a changed copy away from (the CRM's file comes back there: not a "deleted here"). */
  movedAside: Set<string>
  needGroups: string[]
  notes: string[]
  counts: { sent: number; moved: number; keptBeside: number; putBack: number; failed: number }
  /** The agent's own renames in the folder (a custom icon goes with its file: the host's record of icons follows). */
  renamed: { from: string; to: string }[]
  /** Work is left for a pass soon (a move done in the CRM: the rest is planned on the folder and the CRM as they are now). */
  again: boolean
  /**
   * The old places of files and folders moved or renamed HERE whose move is not done yet (still being made, waiting for its folder or for the CRM): the placeholders' pass must not make
   * them again meanwhile (found with the real 10 s rule: the renamed file's old name came back, and the renamed one then looked like a copy).
   */
  hold: string[]
}

export interface UpRunner {
  pass(i: UpPassInput): Promise<UpPassResult>
  /** The write side's state of every file it knows (by path key): what Explorer shows and the status lists. */
  files(): Map<string, UpFile>
  /** The person's "Try again": the waiting and failed files are tried at the next pass (one, by its path, or all). How many. */
  retry(rel?: string): number
  /** Looks of the folder: how long each file and folder has been as it is now (the 10 s still rule), by the agent's own looks. */
  seen(entries: readonly ScanEntry[], at: number): void
  /** The files first seen at the last look (new in the folder: made, copied, renamed or moved here). */
  fresh(): string[]
}

const words = (e: unknown) => syncReason(e)

export function createUpRunner(o: { pc: string; now?: () => number; stableMs?: number; refused?: RefusedStore; log?: { info(m: string): void; warn(m: string): void } }): UpRunner {
  const now = o.now ?? Date.now
  const stableMs = o.stableMs ?? 10_000
  const failures = new Map<string, { n: number; next: number; why: string; permanent: boolean; sig?: string }>()
  // the refusals for good kept from before a restart: the same file, unchanged, is not sent again
  for (const r of o.refused?.load() ?? []) failures.set(r.key, { n: 1, next: r.until, why: r.why, permanent: true, sig: r.sig })
  let refusedDirty = false
  const flushRefused = () => {
    if (!refusedDirty || !o.refused) return
    refusedDirty = false
    const rows: RefusedRow[] = []
    for (const [key, f] of failures) if (f.permanent && f.sig !== undefined) rows.push({ key, why: f.why, sig: f.sig, until: f.next })
    rows.sort((a, b) => b.until - a.until)
    o.refused.save(rows.slice(0, REFUSED_KEEP))
  }
  const seenFiles = new Map<string, { size: number; mtime: number; since: number; rel: string; fresh: boolean }>()
  const seenDirs = new Map<string, number>()
  let files = new Map<string, UpFile>()
  let lastLook = 0

  const k = (rel: string) => keyOf('windows', slashRel(rel))
  const quiet = (f: { rel: string }) => now() - (seenFiles.get(k(f.rel))?.since ?? now())
  const quietDir = (d: { rel: string }) => now() - (seenDirs.get(k(d.rel)) ?? now())

  async function hashFile(file: string): Promise<string> {
    const h = createHash('sha256')
    for await (const c of createReadStream(file)) h.update(c as Buffer)
    return h.digest('hex')
  }

  const runner: UpRunner = {
    seen(entries, at) {
      lastLook = at
      const fk = new Set<string>()
      const dk = new Set<string>()
      for (const [rel, attrs, size, mtime] of entries) {
        if (attrs === 0xffffffff) continue
        const key = k(rel)
        if (attrs & 0x10) {
          dk.add(key)
          if (!seenDirs.has(key)) seenDirs.set(key, at)
          continue
        }
        fk.add(key)
        const was = seenFiles.get(key)
        if (!was || was.size !== size || was.mtime !== mtime) seenFiles.set(key, { size, mtime, since: at, rel, fresh: !was })
      }
      for (const key of [...seenFiles.keys()]) if (!fk.has(key)) seenFiles.delete(key)
      for (const key of [...seenDirs.keys()]) if (!dk.has(key)) seenDirs.delete(key)
    },

    files: () => files,

    fresh: () => [...seenFiles.values()].filter(f => f.fresh && f.since === lastLook).map(f => f.rel),

    retry(rel) {
      let n = 0
      for (const [key, f] of failures) {
        if (rel && key !== k(rel)) continue
        f.next = 0
        n++
      }
      return n
    },

    async pass(i) {
      const out: UpPassResult = { crmChanged: false, pathsChanged: false, movedAside: new Set(), needGroups: [], notes: [], counts: { sent: 0, moved: 0, keptBeside: 0, putBack: 0, failed: 0 }, renamed: [], again: false, hold: [] }
      const next = new Map<string, UpFile>()
      const mark = (rel: string, state: UpState, reason: string | null) => next.set(k(rel), { rel: backRel(rel), state, reason })
      const abs = (rel: string) => path.win32.join(i.root, backRel(rel))
      const entryOf = new Map(i.entries.map(e => [relKey(e[0]), e]))
      const placedAt = new Map<string, Placed>()
      for (const p of i.placed.values()) placedAt.set(keyOf('windows', p.rel), p)
      const names = (rel: string) => i.look.names.get(keyOf('windows', dirOf(slashRel(rel)))) ?? new Set<string>()
      // F-420 fixes (G15): what waits for a retry is forgotten once its file is not in the folder any more (the list never grows with files long gone)
      const present = new Set(i.entries.filter(e => e[1] !== 0xffffffff).map(e => k(e[0])))
      for (const [key, f] of [...failures]) {
        if (present.has(key)) continue
        failures.delete(key)
        if (f.permanent) refusedDirty = true
      }
      /** The file as it is now (size:write time): a refusal for good is tried again when this is not what was refused. */
      const sigOf = (rel: string) => {
        const e = entryOf.get(relKey(backRel(rel)))
        return e ? `${e[2]}:${e[3]}` : ''
      }

      /** One step on one path: skipped while it waits for its retry (its state says why), its failure counted and said. */
      const step = async (rel: string, fn: () => Promise<void>) => {
        const f = failures.get(k(rel))
        // a refusal for good waits for the FILE to change, for "Try again" (next = 0) or for the long wait; anything else waits for its 1 min, doubling
        const changed = f !== undefined && f.permanent && f.sig !== undefined && f.sig !== sigOf(rel)
        if (f && f.next > now() && !changed) {
          mark(rel, f.permanent ? 'failed' : 'waiting', f.why)
          return
        }
        try {
          await fn()
          if (failures.delete(k(rel)) && f?.permanent) refusedDirty = true
        } catch (e) {
          const n = (f?.n ?? 0) + 1
          const permanent = isPermanent(e)
          const why = words(e)
          failures.set(k(rel), { n, next: now() + (permanent ? REFUSED_WAIT_MS : retryAfterMs(n)), why, permanent, sig: permanent ? sigOf(rel) : undefined })
          if (permanent || f?.permanent) refusedDirty = true
          out.counts.failed++
          mark(rel, permanent ? 'failed' : 'waiting', why)
          o.log?.warn(`cloud folder: a send did not go through (${permanent ? 'refused' : 'tried again later'})`)
        }
      }

      /** Windows is told the file is in step with the CRM (see provider.ts settle): done at once when it can be, else at the next pass (the record's `settle`). */
      const settle = async (id: string) => {
        const it = i.state.items[id]
        if (!it) return
        // F-420 fixes (G4): never with a write time that is not ON RECORD (the file's present time would make any change of the same size look as sent); without one the worker
        // asks Windows that nothing was written here instead
        const r = await i.call<number | 'changed' | { open: string }>('settle', { rel: it.rel, id, dir: it.dir, size: it.dir ? undefined : it.size, mtime: it.dir ? undefined : it.mtime }).catch(() => -1)
        if (r === 0) delete it.settle
        else it.settle = true
      }

      /** The agent's own rename inside the folder (never replacing anything). */
      const rename = async (from: string, to: string, plain = false) => {
        const done = await i.call<boolean>('rename', { from: backRel(from), to: backRel(to), plain }).catch(() => false)
        if (done) out.renamed.push({ from: backRel(from), to: backRel(to) })
        return done
      }

      /** A changed copy of this PC kept beside the CRM's: "<name> (conflict, <PC>, <date>)" (local-sync-plan's conflictName), made a plain file (it then goes up as a new file). */
      const keepBeside = async (rel: string): Promise<string | null> => {
        const here = names(rel)
        const has = (n: string) => [...here].some(x => x.toLowerCase() === n.toLowerCase())
        let name = conflictName(baseOf(slashRel(rel)), o.pc, new Date(now()))
        for (let n = 2; has(name) && n < 50; n++) name = conflictName(baseOf(slashRel(rel)), `${o.pc} ${n}`, new Date(now()))
        const dir = dirOf(slashRel(rel))
        const to = dir ? `${dir}/${name}` : name
        if (!(await rename(rel, to, true))) throw Object.assign(new Error(`It was changed here and in the CRM, and "${name}" is taken, so this PC's copy could not be kept beside the CRM's. It is tried again.`), { status: 409 })
        here.add(name)
        out.movedAside.add(relKey(backRel(rel)))
        out.pathsChanged = true
        out.counts.keptBeside++
        o.log?.info('cloud folder: changed here and in the CRM: this PC\'s copy is kept beside the CRM\'s')
        return to
      }

      // 1. Folders and files renamed or moved HERE (found by the CRM id their placeholder carries): the CRM follows when its rules allow, else they are put back where the CRM has them.
      // what moved WITH its folder is carried by the folder's move (not a move of its own)
      const dirMoves = i.look.moves.filter(m => m.dir)
      const carried = (m: LocalLook['moves'][number]) => dirMoves.some(d => d !== m && relKey(m.from).startsWith(`${relKey(d.from)}\\`) && relKey(m.to).startsWith(`${relKey(d.to)}\\`))
      const moves = i.look.moves.filter(m => !carried(m)).sort((a, b) => Number(b.dir) - Number(a.dir) || a.to.split('\\').length - b.to.split('\\').length)
      /** Moves done (followed by the CRM, or put back): the others hold their old place and keep their new path out of plan() until they are. */
      const finished = new Set<string>()
      for (const m of moves) {
        const pl = i.placed.get(m.id)
        if (!pl) continue
        const settled = m.dir ? quietDir({ rel: m.to }) >= stableMs : quiet({ rel: m.to }) >= stableMs
        if (!settled) {
          mark(m.to, 'syncing', 'Being moved or renamed: the CRM follows once it is still.')
          continue
        }
        const toParent = placedAt.get(keyOf('windows', dirOf(slashRel(m.to)))) ?? null
        if (!m.dir && !toParent) {
          mark(m.to, 'waiting', 'Moved into a folder made on this PC: the CRM follows once that folder is made there.')
          continue
        }
        await step(m.to, async () => {
          const putBack = async (why: string) => {
            if (await rename(m.to, m.from)) {
              finished.add(m.id)
              out.pathsChanged = true
              out.counts.putBack++
              out.notes.push(`"${baseOf(slashRel(m.to))}": ${why}`)
              await settle(m.id)
            } else {
              mark(m.to, 'failed', `${why.replace(/ It was put back.*$| it was put back.*$/, '')} Its place in the folder is taken, so it stays where it is.`)
            }
          }
          const refusal = m.dir ? folderMoveRefusal(m, pl) : moveRefusal(m, pl, toParent)
          if (refusal) return putBack(refusal)
          try {
            const newName = baseOf(slashRel(m.to))
            if (m.dir) await i.svc.rename(m.id, newName)
            else {
              if (keyOf('windows', dirOf(slashRel(m.from))) !== keyOf('windows', dirOf(slashRel(m.to)))) await i.svc.move(m.id, toParent!.id)
              if (newName !== baseOf(pl.rel)) await i.svc.rename(m.id, newName)
            }
          } catch (e) {
            // the CRM's own refusal, in its own words: put back; a CRM that cannot be reached: tried again later (the file waits where it is)
            if (isPermanent(e)) return putBack(`${words(e)} It was put back where the CRM has it.`)
            throw e
          }
          // the CRM has it there now: the records follow (a folder takes what is in it along)
          const from = relKey(m.from)
          for (const it of Object.values(i.state.items)) {
            const r = relKey(it.rel)
            if (r === from || (m.dir && r.startsWith(`${from}\\`))) {
              it.rel = m.to + it.rel.slice(m.from.length)
              it.settle = true
            }
          }
          finished.add(m.id)
          out.crmChanged = true
          out.counts.moved++
          o.log?.info(`cloud folder: a ${m.dir ? 'folder' : 'file'} moved or renamed here; the CRM follows it`)
          await settle(m.id)
        })
      }
      const waitingMoves = moves.filter(m => i.placed.has(m.id) && !finished.has(m.id))
      out.hold = waitingMoves.map(m => m.from)
      if (moves.length && (out.crmChanged || out.pathsChanged)) {
        // the rest is planned on what the folder and the CRM are now: at a pass soon
        out.again = true
        const keep = new Map([...files].filter(([, f]) => f.state !== 'syncing'))
        for (const [key, f] of next) keep.set(key, f)
        files = keep
        return out
      }

      // 2. The decisions of "This PC's folder" (local-sync-plan's plan), on this folder. A move not done yet is not a new file (or folder) for it.
      const heldTo = waitingMoves.map(m => keyOf('windows', slashRel(m.to)))
      const held = (key: string) => heldTo.some(t => key === t || key.startsWith(`${t}/`))
      const look: LocalLook = heldTo.length
        ? { ...i.look, scan: { files: new Map([...i.look.scan.files].filter(([key]) => !held(key))), dirs: new Map([...i.look.scan.dirs].filter(([key]) => !held(key))) } }
        : i.look
      const p = planUp({ placed: i.placed, state: i.state, look, ignores: i.ignores, now: now(), stableMs, quiet, quietDir, groupsListed: i.groupsListed })
      out.needGroups = p.needGroups
      for (const w of p.waiting) mark(w.rel, stateOfNote(w.why), w.why)
      const of = <K extends UpAction['kind']>(kind: K) => p.actions.filter((a): a is Extract<UpAction, { kind: K }> => a.kind === kind)
      const cloudOnly = (rel: string) => i.look.cloudOnly.has(keyOf('windows', slashRel(rel)))
      const isLink = (rel: string) => {
        try {
          return lstatSync(abs(rel)).isSymbolicLink()
        } catch {
          return true
        }
      }
      const sendable = (rel: string): string | null =>
        isLink(rel)
          ? 'A link is never followed or sent up.'
          : cloudOnly(rel)
            ? 'Its bytes are only in the CRM.'
            : // F-420 fixes 2 (S1): it carries a CRM file's id the app has no record of (the CRM may have moved or deleted that file): never sent up as a new file
              i.look.orphans?.has(keyOf('windows', slashRel(rel)))
              ? ORPHAN_REASON
              : null

      for (const a of of('adopt')) if (i.state.items[a.id]) i.state.items[a.id].version = a.version

      // changed on both sides: this PC's copy goes beside the CRM's (the CRM's comes back to its place at the placeholders' pass)
      for (const a of of('conflict')) {
        mark(a.rel, 'syncing', null)
        await step(a.rel, async () => {
          await keepBeside(a.rel)
          next.delete(k(a.rel))
        })
      }
      // a file of this PC at a CRM file's place the agent never placed: the same bytes are taken as the CRM's, other bytes are kept beside (as "This PC's folder" does)
      for (const a of of('check-local')) {
        await step(a.rel, async () => {
          const e = entryOf.get(relKey(backRel(a.rel)))
          if (!e) return
          const pl = i.placed.get(a.id)
          let same = false
          if (pl && a.size !== null && e[2] === a.size && a.size <= COMPARE_MAX && !sendable(a.rel)) {
            const mine = await hashFile(abs(a.rel))
            const theirs = await track(i.svc.syncLog, { direction: 'down', via: 'folder', name: baseOf(a.rel), folder: dirOf(a.rel), size: a.size }, async () => {
              const r = await i.svc.file(a.id)
              const h = createHash('sha256')
              for await (const c of r.stream) h.update(c as Buffer)
              return h.digest('hex')
            })
            same = mine === theirs
            if (same) {
              i.state.items[a.id] = { rel: backRel(a.rel), dir: false, version: pl.version ?? null, size: e[2], mtime: e[3], sha256: mine, settle: true }
              await settle(a.id)
            }
          }
          // F-420 fixes (F1): a file whose bytes are only in the CRM holds nothing of this PC's to keep beside: it is a placeholder of the CRM's (the agent's own, its record lost, or one
          // carrying another CRM id). It is never renamed to a "(conflict ...)" copy (which would then go up as a duplicate once opened): it is left where it is.
          if (!same && cloudOnly(a.rel)) return
          // F-420 fixes 3 (N9): nor one carrying ANOTHER CRM file's id the app has no record of (a record lost): it is the CRM's, not the person's: never made plain and sent up as a
          // "(conflict ...)" copy; it is left where it is
          if (!same && i.look.orphans?.has(keyOf('windows', slashRel(a.rel)))) return
          if (!same) await keepBeside(a.rel)
        })
      }
      // moves plan() paired by size that the CRM id did not confirm (found above when it did): a copy, sent up where it may be; the CRM's comes back to its own place
      for (const a of of('maybe-moved')) {
        const parent = a.toParentId ? i.placed.get(a.toParentId) : null
        if (!parent?.canUpload) {
          mark(a.to, 'failed', 'Not inside a project you may add to: it stays on this PC.')
          continue
        }
        const no = sendable(a.to)
        if (no) {
          mark(a.to, 'failed', no)
          continue
        }
        mark(a.to, 'syncing', null)
        await step(a.to, () => sendNew(a.to, parent.id))
      }

      async function sendNew(rel: string, parentId: string) {
        const e = entryOf.get(relKey(backRel(rel)))
        if (!e) return
        const sha = await hashFile(abs(rel))
        const name = baseOf(slashRel(rel))
        const node = await i.svc.upload(parentId, name, driveType(name).type, createReadStream(abs(rel)), e[2], 'folder')
        i.state.items[node.id] = { rel: backRel(rel), dir: false, version: '', size: e[2], mtime: e[3], sha256: sha, settle: true }
        out.crmChanged = true
        out.counts.sent++
        next.delete(k(rel))
        await settle(node.id)
      }

      async function sendVersion(id: string, rel: string) {
        const e = entryOf.get(relKey(backRel(rel)))
        const it = i.state.items[id]
        if (!e || !it) return
        const sha = await hashFile(abs(rel))
        if (it.sha256 && sha === it.sha256) {
          // only its time changed: nothing to send
          Object.assign(it, { size: e[2], mtime: e[3], settle: true })
          await settle(id)
          next.delete(k(rel))
          return
        }
        await i.svc.version(id, '', driveType(baseOf(slashRel(rel))).type, createReadStream(abs(rel)), e[2], 'folder')
        Object.assign(it, { version: '', size: e[2], mtime: e[3], sha256: sha, settle: true })
        out.crmChanged = true
        out.counts.sent++
        next.delete(k(rel))
        await settle(id)
      }

      const pool = async <T>(items: T[], f: (t: T) => Promise<void>) => {
        let n = 0
        await Promise.all(Array.from({ length: Math.min(SENDS_AT_ONCE, items.length) }, async () => {
          while (n < items.length) await f(items[n++])
        }))
      }
      const versions = of('upload-version').filter(a => {
        const no = sendable(a.rel)
        if (no) mark(a.rel, 'failed', no)
        else mark(a.rel, 'syncing', null)
        return !no
      })
      await pool(versions, a => step(a.rel, () => sendVersion(a.id, a.rel)))
      const news = of('upload-new').filter(a => {
        const no = sendable(a.rel)
        if (no) mark(a.rel, 'failed', no)
        else mark(a.rel, 'syncing', null)
        return !no
      })
      await pool(news, a => step(a.rel, () => sendNew(a.rel, a.parentId)))
      for (const a of of('mkdir-remote')) {
        mark(a.rel, 'syncing', null)
        await step(a.rel, async () => {
          const node = await i.svc.folder(a.parentId, a.name)
          i.state.items[node.id] = { rel: backRel(a.rel), dir: true, version: null, size: 0, settle: true }
          out.crmChanged = true
          next.delete(k(a.rel))
          // a project's folders are listed again with it (F-426: a personal folder's are always listed whole)
          if (node.id.startsWith('grp:')) out.needGroups.push(`proj:${node.id.split(':')[1] ?? ''}`)
          o.log?.info('cloud folder: a folder made here is now a folder in the CRM')
          await settle(node.id)
        })
      }
      // a placed file changed here that nothing above names (it waits for a decision at the next pass)
      for (const id of i.look.changed) {
        const it = i.state.items[id]
        if (it && !next.has(k(it.rel))) mark(it.rel, 'syncing', null)
      }
      files = next
      return out
    },
  }
  // what a pass learned about refusals for good is written once, at its end (whichever way it ends)
  const pass = runner.pass
  runner.pass = async i => {
    try {
      return await pass(i)
    } finally {
      flushRefused()
    }
  }
  return runner
}
