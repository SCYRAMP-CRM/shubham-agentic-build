import { CRM_CLOUD_REASONS } from '../../../shared/crm-cloud.ts'
import type { CrmFilesService } from '../service.ts'
import { track } from '../sync-log.ts'
import { NTSTATUS } from './codes.ts'
import type { FetchAsk, MainMessage } from './protocol.ts'

// F-420 phase 1: a file of the cloud folder that is only in the CRM, opened by any program: Windows asks the provider for its bytes (FETCH_DATA, provider.ts), and this answers on the
// agent's main thread, through the CRM files service's fileBytes (the same path the In-app drive reads: the bytes cache, Google's Drive API for big files, a copy kept on this PC when the CRM
// cannot be asked). The bytes go back to the worker in 4 MiB parts (Windows wants parts on 4 KiB boundaries; the last may be short), each one moving Explorer's progress bar.
// A download that cannot happen fails AT ONCE with Windows' own status (the program gets a plain error, never a hang): the CRM signed out, the CRM not answering (a part that takes longer than
// PART_MS), this PC's disk nearly full, a file the CRM does not show any more. Each download is recorded in the F-415 sync log ("down"), so the Sync tab shows it while it runs and after.

/** One part of a download. */
export const PART_BYTES = 4 * 1024 * 1024
/** A part that takes longer than this fails the download (Windows itself gives up after 60 s without news). */
export const PART_MS = 45_000
/** Downloads at once; more wait their turn. */
export const PARALLEL = 4
/** F-420 fixes (F5): what a program that opens a file changed in the CRM since it was placed is told (in the status). */
export const CHANGED_IN_CRM = 'It was changed in the CRM since it was put in this folder, so its old size cannot hold the new bytes: the new version is put here within a minute. Open it again then.'
/** Free space this PC keeps: a download that would go below it fails (plainly) instead of filling the disk. */
export const RESERVE_BYTES = 1024 * 1024 * 1024
const BLOCK = 4096
/** F-420 keep fix: download failures remembered (the newest). */
const FAILURES_KEPT = 500

export interface DownloadsOptions {
  service: () => CrmFilesService | null
  signedIn: () => boolean
  send(m: Extract<MainMessage, { type: 'transfer' | 'fail' }>): void
  /** The file's name and folder in the cloud folder (for the sync log and the status); null when it is not one the agent placed. F-420 fixes (F5): `crmAt`, the CRM's time of the version its placeholder was made from (when known). */
  placeOf(id: string): { name: string; folder: string; crmAt?: string | null } | null
  /** F-420 fixes (F5): the file changed in the CRM since it was placed: a pass soon puts its new version in place. */
  changed?(): void
  /** Free bytes on the folder's disk. */
  freeBytes(): Promise<number>
  /** A failure for the status (plain words). */
  error(name: string, why: string): void
  /** Tests: a smaller part. */
  partBytes?: number
  partMs?: number
}

export interface Downloads {
  ask(asks: FetchAsk[]): void
  cancel(transfers: string[]): void
  /** Stops taking parts (the folder is stopping); what is still asked fails. */
  close(): void
  /** Running and waiting now. */
  busy(): number
  /** F-420 keep fix: why the last download of this CRM file failed (plain words), or null (none, or it came since). */
  lastFailure(id: string): string | null
}

const words = (e: unknown) => (e instanceof Error ? e.message : String(e)).split(String.fromCharCode(10))[0].slice(0, 300)

/** Windows' status for a failure of the CRM files service (its codes: shared/crm-files.ts CrmFilesErrorCode). */
export function statusOf(e: unknown): number {
  const code = (e as { code?: unknown })?.code
  if (code === 'crm-signin') return NTSTATUS.AUTHENTICATION_FAILED
  if (code === 'crm-down' || code === 'timeout') return NTSTATUS.NETWORK_UNAVAILABLE
  return NTSTATUS.UNSUCCESSFUL
}

export function createDownloads(o: DownloadsOptions): Downloads {
  const part = o.partBytes ?? PART_BYTES
  const partMs = o.partMs ?? PART_MS
  const waiting: FetchAsk[] = []
  /** The transfers being served now, and those of them Windows cancelled. */
  const active = new Set<string>()
  const cancelled = new Set<string>()
  let running = 0
  let closed = false
  /** F-420 keep fix: the last failure of each CRM file's download (plain words), forgotten once it comes; at most FAILURES_KEPT kept. */
  const failures = new Map<string, string>()
  const failed = (id: string, name: string, why: string) => {
    o.error(name, why)
    failures.delete(id)
    failures.set(id, why)
    if (failures.size > FAILURES_KEPT) failures.delete(failures.keys().next().value as string)
  }

  const fail = (a: FetchAsk, status: number) => o.send({ type: 'fail', conn: a.conn, transfer: a.transfer, offset: a.offset, length: a.length, status })

  const within = <T>(p: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(Object.assign(new Error('The CRM did not answer in time.'), { code: 'timeout' })), partMs)
      t.unref?.()
      p.then(
        v => (clearTimeout(t), resolve(v)),
        e => (clearTimeout(t), reject(e)),
      )
    })

  async function serve(a: FetchAsk): Promise<void> {
    const place = o.placeOf(a.id)
    const name = place?.name ?? a.id
    const svc = o.service()
    // F-426: a personal file of the Users folder (ufile:) is read the drive's way too: through Google's Drive API (a Locked one has no public link for the CRM's own download)
    if (!svc || !place || !/^u?file:/.test(a.id)) {
      failed(a.id, name, 'It is not a CRM file the app knows (it may have been removed); it cannot be opened.')
      return fail(a, NTSTATUS.UNSUCCESSFUL)
    }
    if (!o.signedIn()) {
      failed(a.id, name, CRM_CLOUD_REASONS.signedOut)
      return fail(a, NTSTATUS.AUTHENTICATION_FAILED)
    }
    const start = Math.floor(a.offset / BLOCK) * BLOCK
    const end = Math.min(a.size, Math.ceil((a.offset + a.length) / BLOCK) * BLOCK)
    if ((await o.freeBytes().catch(() => Number.POSITIVE_INFINITY)) - (end - start) < RESERVE_BYTES) {
      failed(a.id, name, 'This PC\'s disk is nearly full, so the file was not brought here. Free some space and open it again.')
      return fail(a, NTSTATUS.INSUFFICIENT_RESOURCES)
    }
    let pos = start
    // F-420 fixes (F5): the bytes served are the CRM's CURRENT ones, so they must be of the version the placeholder was made from (its size is fixed): the CRM's current size and time are
    // compared with the placeholder's before each part; a file changed in the CRM since fails plainly at once (never a cut or mixed file) and a pass soon puts the new version in place
    const sameVersion = async (): Promise<boolean> => {
      const now = await within(svc.node(a.id))
      if (typeof now.size === 'number' && now.size !== a.size) return false
      return !(place.crmAt && now.modifiedAt && now.modifiedAt !== place.crmAt)
    }
    try {
      await track(svc.syncLog, { direction: 'down', via: 'folder', name: place.name, folder: place.folder, size: a.size }, async t => {
        while (pos < end) {
          if (closed || cancelled.has(a.transfer)) {
            t?.cancel()
            return
          }
          if (!(await sameVersion())) throw Object.assign(new Error(CHANGED_IN_CRM), { status: 409, changedInCrm: true })
          const n = Math.min(part, end - pos)
          const bytes = await within(svc.fileBytes(a.id, pos, n))
          if (bytes.length !== n) throw Object.assign(new Error('The CRM\'s file is not the size it said; the folder takes the new size at its next pass. Open it again then.'), { status: 409 })
          o.send({ type: 'transfer', conn: a.conn, transfer: a.transfer, offset: pos, data: new Uint8Array(bytes), total: a.size, done: pos + n })
          pos += n
          t?.progress(pos - start)
        }
        if (pos >= end) failures.delete(a.id)
      })
    } catch (e) {
      if ((e as { changedInCrm?: unknown })?.changedInCrm) o.changed?.()
      failed(a.id, name, (e as { status?: unknown })?.status !== undefined || (e as { code?: unknown })?.code !== undefined ? words(e) : 'It could not be brought from the CRM. Try again.')
      fail({ ...a, offset: pos, length: Math.max(0, end - pos) }, statusOf(e))
    }
  }

  function pump() {
    while (!closed && running < PARALLEL && waiting.length) {
      const a = waiting.shift()!
      running++
      active.add(a.transfer)
      void serve(a).finally(() => {
        running--
        active.delete(a.transfer)
        cancelled.delete(a.transfer)
        pump()
      })
    }
  }

  return {
    ask(asks) {
      if (closed) {
        for (const a of asks) fail(a, NTSTATUS.UNSUCCESSFUL)
        return
      }
      waiting.push(...asks)
      pump()
    },
    cancel(transfers) {
      for (const t of transfers) {
        if (active.has(t)) cancelled.add(t)
        for (let k = waiting.length - 1; k >= 0; k--) if (waiting[k].transfer === t) waiting.splice(k, 1)
      }
    },
    close() {
      closed = true
      for (const a of waiting.splice(0)) fail(a, NTSTATUS.UNSUCCESSFUL)
    },
    busy: () => running + waiting.length,
    lastFailure: id => failures.get(id) ?? null,
  }
}
