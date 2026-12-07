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
/**
 * F-451 step 5 (C): parts of ONE download asked of the CRM files service at once. The parts went one after the other (each one a ranged request of its own for a Drive file over 100 MB: a round trip and 4 MiB of
 * transfer each, nothing overlapping); now the next part is already on its way while this one is waited for. At most this many parts of one download are asked for (so at most this many times 4 MiB are held, the
 * part being sent included: a download holds up to 8 MiB). The FIRST part is asked alone (the CRM's yes comes with it, kept for the parts after; a file of one part, or a refusal, never asks for a second).
 */
export const PARTS_AHEAD = 2
/** Downloads at once; more wait their turn. */
export const PARALLEL = 4
/**
 * F-451 step 2: of those, the downloads of files being KEPT (the host brings them: Windows' "Always keep on this device", the page's Keep on this PC) may take at most this many places, so one is always
 * free for a person's open: an open of a file that is not being kept starts at once, however many kept files wait (V4, 7 Dec: 2,988 kept files of the Users folder shared the 4 places first come first served,
 * and a 2 KB open waited behind them).
 */
export const KEEP_PARALLEL = PARALLEL - 1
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
  /** Tests: parts of one download asked at once (default PARTS_AHEAD; 1 = one after the other, as before step 5). */
  partsAhead?: number
  /**
   * F-451 step 2: whether this file's download is a KEPT file being brought by the host (true) or a program's own open (false, the default). A kept file's download waits behind every open, and takes at most
   * KEEP_PARALLEL places. Left out = every ask is an open (first come first served, as before).
   */
  bulk?: (id: string) => boolean
  /** F-451 step 0: where one line per download is told (how long it waited in the queue, how long it was served, how it ended); no name, no id. Left out = nothing is told. */
  speed?: { note(line: string): void }
  /** Tests: the clock. */
  now?: () => number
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
  const partsAhead = Math.max(1, o.partsAhead ?? PARTS_AHEAD)
  /** A program's opens (first), and the downloads of kept files (after them, KEEP_PARALLEL at most at once). */
  const waiting: FetchAsk[] = []
  const keepWaiting: FetchAsk[] = []
  /** The transfers of kept files that are queued or served now. */
  const keepLane = new Set<string>()
  let keepRunning = 0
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

  const clock = o.now ?? Date.now
  /** When each ask came and which transfers were answered with a failure (to tell how a download ended). */
  const queuedAt = new Map<string, number>()
  const lost = new Set<string>()
  const fail = (a: FetchAsk, status: number) => (lost.add(a.transfer), o.send({ type: 'fail', conn: a.conn, transfer: a.transfer, offset: a.offset, length: a.length, status }))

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
      // F-451 step 1: the size and time of the CRM's record from the list of any age (fileMeta: no folder list, no upload check), so an open waits for no CRM call of that kind; a service without it is asked node().
      const now = await within(svc.fileMeta ? svc.fileMeta(a.id) : svc.node(a.id))
      if (typeof now.size === 'number' && now.size !== a.size) return false
      return !(place.crmAt && now.modifiedAt && now.modifiedAt !== place.crmAt)
    }
    try {
      await track(svc.syncLog, { direction: 'down', via: 'folder', name: place.name, folder: place.folder, size: a.size }, async t => {
        // F-451 step 5 (C): the parts asked for and not yet sent, in order (at most `depth`); a part is asked as it was (its version checked, then fileBytes), only earlier. Its failure is taken when its turn comes (a part
        // that fails while an earlier one is awaited is not an unhandled rejection) and dropped, with its bytes, when the download ends first (a cancel, a close, a failure before it).
        const ahead: { n: number; p: Promise<Buffer> }[] = []
        let askAt = start
        const askPart = (at: number, n: number): Promise<Buffer> => {
          const p = (async () => {
            if (!(await sameVersion())) throw Object.assign(new Error(CHANGED_IN_CRM), { status: 409, changedInCrm: true })
            const bytes = await within(svc.fileBytes(a.id, at, n))
            if (bytes.length !== n) throw Object.assign(new Error('The CRM\'s file is not the size it said; the folder takes the new size at its next pass. Open it again then.'), { status: 409 })
            return bytes
          })()
          p.catch(() => undefined)
          return p
        }
        const askMore = (depth: number) => {
          while (ahead.length < depth && askAt < end) {
            const n = Math.min(part, end - askAt)
            ahead.push({ n, p: askPart(askAt, n) })
            askAt += n
          }
        }
        if (pos < end && !closed && !cancelled.has(a.transfer)) askMore(1) // the first part alone
        while (pos < end) {
          if (closed || cancelled.has(a.transfer)) {
            t?.cancel()
            return
          }
          const next = ahead.shift() as { n: number; p: Promise<Buffer> }
          const bytes = await next.p
          // the part was asked for before its turn: the CRM's version is looked at once more before its bytes go to Windows (a file changed meanwhile is never served as a mixed file)
          if (!(await sameVersion())) throw Object.assign(new Error(CHANGED_IN_CRM), { status: 409, changedInCrm: true })
          o.send({ type: 'transfer', conn: a.conn, transfer: a.transfer, offset: pos, data: new Uint8Array(bytes), total: a.size, done: pos + next.n })
          pos += next.n
          t?.progress(pos - start)
          if (!closed && !cancelled.has(a.transfer)) askMore(partsAhead)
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
    while (!closed && running < PARALLEL) {
      // A person's open first; a kept file's download only while fewer than KEEP_PARALLEL of them are served.
      const a = waiting.shift() ?? (keepRunning < KEEP_PARALLEL ? keepWaiting.shift() : undefined)
      if (!a) break
      const keep = keepLane.has(a.transfer)
      running++
      if (keep) keepRunning++
      active.add(a.transfer)
      const waited = clock() - (queuedAt.get(a.transfer) ?? clock())
      queuedAt.delete(a.transfer)
      const t0 = clock()
      const inLine = waiting.length + keepWaiting.length
      const alongside = running - 1
      void serve(a).finally(() => {
        const how = cancelled.has(a.transfer) ? 'cancelled' : lost.delete(a.transfer) ? 'failed' : 'ok'
        o.speed?.note(`cloud open: queued ${waited} ms (${inLine} more in line, ${alongside} served alongside${keep ? ', a kept file' : ''}), served ${Math.max(0, clock() - t0)} ms, ${Math.ceil(a.length / 1024)} KB asked, ${how}`)
        running--
        if (keep) keepRunning--
        keepLane.delete(a.transfer)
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
      for (const a of asks) {
        queuedAt.set(a.transfer, clock())
        if (o.bulk?.(a.id) === true) {
          keepLane.add(a.transfer)
          keepWaiting.push(a)
        } else waiting.push(a)
      }
      pump()
    },
    cancel(transfers) {
      for (const t of transfers) {
        if (active.has(t)) cancelled.add(t)
        queuedAt.delete(t)
        for (let k = waiting.length - 1; k >= 0; k--) if (waiting[k].transfer === t) waiting.splice(k, 1)
        for (let k = keepWaiting.length - 1; k >= 0; k--) {
          if (keepWaiting[k].transfer === t) {
            keepWaiting.splice(k, 1)
            keepLane.delete(t)
          }
        }
      }
    },
    close() {
      closed = true
      for (const a of [...waiting.splice(0), ...keepWaiting.splice(0)]) fail(a, NTSTATUS.UNSUCCESSFUL)
    },
    busy: () => running + waiting.length + keepWaiting.length,
    lastFailure: id => failures.get(id) ?? null,
  }
}
