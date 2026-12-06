import { lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, watch as fsWatch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { hex, loadNative, ok, type CfNative } from './cfapi.ts'
import { ATTR, CB, isSystemName, PIN } from './codes.ts'
import type { NewItem, RemovableCopy } from './plan.ts'
import type { FetchAsk, MainMessage, PinChange, PlaceholderInfo, ScanEntry, StartResult, WorkerEvent, WorkerStart } from './protocol.ts'
import { entryOf, isOurs, registerFolder, syncRootOf, unregisterFolder, type Registered } from './registration.ts'
import { cloudIdentity, pendingRecordId, type CloudIdentity } from './settings.ts'

// F-420 phase 1: the provider, inside the cloud folder's worker thread (worker.ts). Windows (cldapi.dll) calls it on its own threads; koffi hands each call to THIS thread's event loop and
// keeps Windows' thread waiting until it returns. So every callback here is TINY and NEVER BLOCKS: it copies what it needs out of Windows' memory, puts it on a queue and returns. The work is
// done afterwards (the queue goes to the main thread, which reads the bytes from the CRM files service; its answer comes back as a 'transfer' or a 'fail' that this thread executes with
// CfExecute, as Microsoft's Cloud Mirror sample completes a fetch later).
//
// Only two callbacks are registered: FETCH_DATA (a program opened a file that is only in the CRM) and CANCEL_FETCH_DATA. The open/close notifications that flooded the proof (10,000 in a burst)
// are not asked for: phase 1 does not need them.
//
// Windows calls that can wait for a callback (CfDisconnectSyncRoot) are made through koffi's .async form: a synchronous call on this thread would wait for a callback that needs this thread.

/** CF_CONNECT_FLAG_BLOCK_SELF_IMPLICIT_HYDRATION: a file of the folder read by the agent's own process fails at once instead of waiting for the agent itself (a hang). */
const CONNECT_BLOCK_SELF = 0x8
/** CF_OPERATION_TYPE_TRANSFER_DATA */
const OP_TRANSFER_DATA = 0
const OPERATION_INFO_SIZE = 48
/** CF_OPERATION_PARAMETERS for TRANSFER_DATA: ParamSize, then the union at 8 (Flags, CompletionStatus, Buffer, Offset, Length). */
const TRANSFER_PARAM_SIZE = 40

/** CF_PLACEHOLDER_CREATE_FLAG_DISABLE_ON_DEMAND_POPULATION | _MARK_IN_SYNC */
const CREATE_DISABLE_ON_DEMAND = 0x1
const CREATE_MARK_IN_SYNC = 0x2
/** CF_UPDATE_FLAG_VERIFY_IN_SYNC (a file changed on this PC is never overwritten) | _MARK_IN_SYNC | _DEHYDRATE (the old bytes go: the new ones come when it is opened) */
const UPDATE_FLAGS = 0x1 | 0x2 | 0x4
/** CF_OPEN_FILE_FLAG_EXCLUSIVE | _WRITE_ACCESS, and _WRITE_ACCESS alone */
const OPEN_EXCLUSIVE_WRITE = 0x1 | 0x2
const OPEN_WRITE = 0x2
/** CF_SET_PIN_FLAG_RECURSE */
const PIN_RECURSE = 0x1
/** Windows' pin changes are gathered this long before they go to the main thread (a folder's flips its files' too). */
const PIN_DEBOUNCE_MS = 250
/**
 * SHChangeNotify: SHCNE_UPDATEITEM / SHCNE_UPDATEDIR with SHCNF_PATHW | SHCNF_FLUSHNOWAIT (F-420 fixes F6: SHCNF_FLUSH, as proven on 4 Dec, waits until every window of the shell took the
 * signal, so a hung Explorer kept the call out for ever; FLUSHNOWAIT starts the delivery and returns).
 */
const SHCNE_UPDATEITEM = 0x2000
const SHCNE_UPDATEDIR = 0x1000
export const SHCNF_PATHW_FLUSHNOWAIT = 0x3005
/** Past this many files freed at once, one signal for their folder instead of one each. */
const REDRAW_EACH_MAX = 200
/** HRESULT_FROM_WIN32(ERROR_CLOUD_FILE_NOT_IN_SYNC = 377): what an update of a file changed on this PC answers (host.ts tells the person). */
const NOT_IN_SYNC = 0x80070179 | 0
/** HRESULT_FROM_WIN32(ERROR_FILE_EXISTS / ERROR_ALREADY_EXISTS): a placeholder that is there already */
const EXISTS = new Set([0x80070050 | 0, 0x800700b7 | 0])
/** A scan stops past this many entries (twice the most the agent places). */
const SCAN_MAX = 200_000
// F-420 phase 2 (the write side):
/** CF_IN_SYNC_STATE */
const NOT_IN_SYNC_STATE = 0
const IN_SYNC_STATE = 1
/** CF_CONVERT_FLAG_MARK_IN_SYNC; CF_UPDATE_FLAG_MARK_IN_SYNC (no _DEHYDRATE: the bytes this PC sent up stay here) */
const CONVERT_MARK_IN_SYNC = 0x1
/**
 * F-430 part B: CF_PIN_STATE_EXCLUDED (Windows shows such an item with both FILE_ATTRIBUTE_PINNED and FILE_ATTRIBUTE_UNPINNED, its shell state "excluded", never "sync pending" and never a
 * green tick; proved on 5 Dec: C:/saw/cloud-folder-20261205/ignored/evidence-before-3.json), CF_PIN_STATE_UNSPECIFIED, and CF_SET_PIN_FLAG_RECURSE (a folder's files, and those made in it
 * later, take it too).
 */
const PIN_EXCLUDED = 3
const PIN_UNSPECIFIED = 0
const UPDATE_MARK_IN_SYNC = 0x2
/** Any change in the folder reaches the main thread this long after the last one (the host then looks at the folder: a burst of changes is one look). */
const CHANGED_DEBOUNCE_MS = 500
/** At most this many files asked about in one call (Windows' word on each: one open each). */
const INFO_MAX = 5_000
// F-420 fixes (F4): CreateFileW for a removal decided on one handle: GENERIC_READ | DELETE, share none, OPEN_EXISTING; FileDispositionInfo; INVALID_HANDLE_VALUE
const READ_AND_DELETE = 0x80010000
const OPEN_EXISTING = 3
const FILE_DISPOSITION_INFO = 4
const isInvalidHandle = (a: bigint): boolean => a === -1n || a === 0xffffffffffffffffn
/** FILETIME of 1970-01-01. */
const EPOCH_FT = 116_444_736_000_000_000n
/** Windows' write time (FILETIME) as ms since 1970, kept to 0.1 µs: the scan and the check before marking a file in sync read the same number. */
export const msOfFiletime = (ft: bigint): number => Number(ft - EPOCH_FT) / 10_000

/** A link (a junction or a symbolic link) is never followed or touched. */
const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return true
  }
}

/** ms since 1970 -> a Windows FILETIME (100 ns since 1601). */
export const filetime = (ms: number): bigint => BigInt(Math.max(0, Math.round(ms))) * 10_000n + 116_444_736_000_000_000n

type AsyncFn = { async(...a: unknown[]): void }
export const callAsync = (fn: unknown, ...args: unknown[]): Promise<number> =>
  new Promise((resolve, reject) => (fn as AsyncFn).async(...args, (e: unknown, r: number) => (e ? reject(e) : resolve(r))))

/** What the callbacks hand on: a pure sink (tests give a counting one). */
export interface CallbackSink {
  fetch(a: FetchAsk): void
  cancel(transfer: string): void
}

/**
 * The two callbacks, as plain functions over Windows' pointers. Each copies the few fields it needs and hands them to `sink`; it never waits, never throws into Windows (an error is counted),
 * and never calls Windows back.
 */
export function makeCallbacks(n: CfNative, sink: CallbackSink) {
  const k = n.koffi
  const counts = { fetch: 0, cancel: 0, errors: 0 }
  const fetch = (infoPtr: unknown, paramsPtr: unknown): void => {
    counts.fetch++
    try {
      const info = k.decode(infoPtr as never, n.callbackInfo as never) as { ConnectionKey: number | bigint; TransferKey: number | bigint; FileSize: number | bigint; FileIdentity: unknown; FileIdentityLength: number }
      const p = Buffer.from(k.view(paramsPtr as never, 32) as ArrayBuffer)
      const id = info.FileIdentity && info.FileIdentityLength > 0 ? Buffer.from(k.view(info.FileIdentity as never, info.FileIdentityLength) as ArrayBuffer).toString('utf8') : ''
      sink.fetch({ conn: String(info.ConnectionKey), transfer: String(info.TransferKey), id, size: Number(info.FileSize), offset: Number(p.readBigInt64LE(16)), length: Number(p.readBigInt64LE(24)) })
    } catch {
      counts.errors++
    }
  }
  const cancel = (infoPtr: unknown): void => {
    counts.cancel++
    try {
      const info = k.decode(infoPtr as never, n.callbackInfo as never) as { TransferKey: number | bigint }
      sink.cancel(String(info.TransferKey))
    } catch {
      counts.errors++
    }
  }
  return { fetch, cancel, counts }
}

export interface Provider {
  /** Main thread's calls (op + args), answered with a value or an error. */
  call(op: string, args: unknown): Promise<unknown>
  /** A download's bytes or its failure, from the main thread. */
  answer(m: Extract<MainMessage, { type: 'transfer' | 'fail' }>): void
}

export function createProvider(o: WorkerStart & { post(m: WorkerEvent): void; log(line: string): void }): Provider {
  let n: CfNative | null = null
  const native = () => (n ??= loadNative())
  let reg: Registered | null = null
  let conn: string | null = null
  let registered: unknown[] = []
  let table: Buffer | null = null

  // ---- the queue between the callbacks and the main thread ----
  const asks: FetchAsk[] = []
  const cancels: string[] = []
  let scheduled = false
  const drain = () => {
    scheduled = false
    if (asks.length) o.post({ type: 'fetch', asks: asks.splice(0) })
    if (cancels.length) o.post({ type: 'cancel', transfers: cancels.splice(0) })
  }
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    setImmediate(drain)
  }
  const sink: CallbackSink = {
    fetch: a => {
      asks.push(a)
      schedule()
    },
    cancel: t => {
      cancels.push(t)
      schedule()
    },
  }

  /** koffi's .async calls still out: the worker must never end while one is (its completion would reach a thread being torn down and crash the process: found live, 5 Dec 2026). */
  const inflight = new Set<Promise<number>>()
  const run = (fn: unknown, ...args: unknown[]): Promise<number> => {
    const p = callAsync(fn, ...args)
    inflight.add(p)
    const done = () => inflight.delete(p)
    p.then(done, done)
    return p
  }
  const settled = () => Promise.allSettled([...inflight])

  // ---- Windows' own "Always keep on this device" / "Free up space": the shell flips a file's PINNED / UNPINNED attribute and does nothing else; the agent sees it here (a folder watch, as
  // the proof did) and the main thread turns it into the app's "Keep on this PC" and brings or frees the bytes itself ----
  let watcher: FSWatcher | null = null
  const lastPin = new Map<string, PinChange['pin']>()
  const pinQueue = new Map<string, PinChange['pin']>()
  let pinTimer: ReturnType<typeof setTimeout> | null = null
  // F-430 part B: both marks = Windows' "excluded" (what the ignore rules keep out): neither kept nor freed
  const pinOf = (a: number): PinChange['pin'] => (a & ATTR.PINNED && a & ATTR.UNPINNED ? 'none' : a & ATTR.PINNED ? 'pinned' : a & ATTR.UNPINNED ? 'unpinned' : 'none')
  /** F-430 part B: the folders kept out by the ignore rules (the host's word at each scan, lower case): nothing in them is looked at, and their changes bring no pass. */
  let skipped = new Set<string>()
  const inSkipped = (key: string): boolean => {
    for (const s of skipped) if (key.startsWith(`${s}\\`)) return true
    return false
  }
  // F-420 phase 2: ANY change in the folder (a file made, written, renamed, deleted) tells the main thread, once per burst, so files made or changed here go up within seconds, not at the minute.
  let changed = 0
  let changedTimer: ReturnType<typeof setTimeout> | null = null
  const noteChange = () => {
    changed++
    changedTimer ??= setTimeout(() => {
      changedTimer = null
      o.post({ type: 'changed', count: changed })
      changed = 0
    }, CHANGED_DEBOUNCE_MS)
  }
  function watch(): void {
    if (watcher) return
    watcher = fsWatch(root, { recursive: true }, (_e, name) => {
      // F-430 part B: inside a folder the ignore rules keep out (node_modules being filled, a build folder): nothing is looked at and no pass is asked for
      if (name && skipped.size && inSkipped(String(name).toLowerCase())) return
      noteChange()
      if (!name) return
      const rel = String(name)
      const a = native().f.GetFileAttributesW(`${root}\\${rel}`)
      if (a === ATTR.INVALID) return
      const pin = pinOf(a)
      const key = rel.toLowerCase()
      const was = lastPin.get(key)
      lastPin.set(key, pin)
      // a change only (the first sight of a file counts only when it says pinned or unpinned)
      if (was === pin || (was === undefined && pin === 'none')) return
      pinQueue.set(rel, pin)
      pinTimer ??= setTimeout(() => {
        pinTimer = null
        o.post({ type: 'pins', changes: [...pinQueue].map(([r, p]) => ({ rel: r, pin: p })) })
        pinQueue.clear()
      }, PIN_DEBOUNCE_MS)
    })
    watcher.on('error', e => o.log(`cloud folder: the folder watch failed (${e.message})`))
  }

  /** The files under `rel` (itself, if it is a file), as Windows' attributes say. */
  function filesUnder(rel: string): { rel: string; attrs: number }[] {
    const a = native().f.GetFileAttributesW(full(rel))
    if (a === ATTR.INVALID) return []
    if (!(a & ATTR.DIRECTORY)) return [{ rel, attrs: a }]
    const out: { rel: string; attrs: number }[] = []
    const walk = (r: string, level: number) => {
      let list: string[] = []
      try {
        list = readdirSync(full(r))
      } catch {
        return
      }
      for (const name of list) {
        const c = `${r}\\${name}`
        const x = native().f.GetFileAttributesW(full(c))
        if (x === ATTR.INVALID) continue
        if (x & ATTR.DIRECTORY) {
          if (level < 64 && !isLink(full(c))) walk(c, level + 1)
        } else out.push({ rel: c, attrs: x })
      }
    }
    walk(rel, 0)
    return out
  }
  const cloudOnly = (a: number) => (a & (ATTR.OFFLINE | ATTR.RECALL_ON_DATA_ACCESS)) !== 0

  /** The folder is stopping: no new file is begun (what runs is waited for, see `stop`). */
  let ending = false
  const jobs = new Set<Promise<unknown>>()
  const job = <T>(p: Promise<T>): Promise<T> => {
    jobs.add(p)
    const done = () => jobs.delete(p)
    p.then(done, done)
    return p
  }

  /** Brings (or frees) the bytes of every file under `rel`, one at a time, through koffi's .async form (the bytes come through this very thread's FETCH_DATA callback). */
  async function eachFile(rel: string, want: 'hydrate' | 'dehydrate'): Promise<{ done: number; failed: { rel: string; hr: string }[] }> {
    const x = native()
    const out = { done: 0, failed: [] as { rel: string; hr: string }[] }
    const freed: string[] = []
    for (const f of filesUnder(rel)) {
      if (ending) break
      if (want === 'hydrate' ? !cloudOnly(f.attrs) : cloudOnly(f.attrs)) continue
      const h: unknown[] = [null]
      // F-420 fixes (F4): freeing opens the file EXCLUSIVELY (no other program can write it meanwhile) and decides on THAT handle: a file written on this PC is never freed (its changes
      // would go), it stays and is said
      let hr = x.f.CfOpenFileWithOplock(full(f.rel), want === 'hydrate' ? 0 : OPEN_EXCLUSIVE_WRITE, h)
      if (ok(hr)) {
        try {
          const win32 = x.f.CfGetWin32HandleFromProtectedHandle(h[0])
          if (want === 'dehydrate' && !onlyTheCrmsOn(win32)) hr = NOT_IN_SYNC
          else hr = await run(want === 'hydrate' ? x.f.CfHydratePlaceholder : x.f.CfDehydratePlaceholder, win32, 0n, -1n, 0, null)
        } finally {
          x.f.CfCloseHandle(h[0])
        }
      }
      if (ok(hr)) {
        out.done++
        if (want === 'dehydrate') freed.push(f.rel)
      } else out.failed.push({ rel: f.rel, hr: hex(hr) })
    }
    // Freed bytes do not redraw by themselves (the tick stayed 5+ s in the proof): the shell is told, file by file, or once for the folder when many went at once. A download redraws by itself.
    if (freed.length > REDRAW_EACH_MAX) await redraw(rel, true)
    else for (const r of freed) await redraw(r)
    return out
  }

  /**
   * Explorer draws a file's new status at once only when told (SHCNE_UPDATEITEM, proven 4 Dec: the tick changed to a cloud within a moment). Through koffi's .async form (the shell may take
   * its time) and counted with the other .async calls (the worker never ends while one is out). A folder whose files changed all at once gets one SHCNE_UPDATEDIR.
   */
  function redraw(rel: string, dir = false): Promise<void> {
    return run(native().f.SHChangeNotify, dir ? SHCNE_UPDATEDIR : SHCNE_UPDATEITEM, SHCNF_PATHW_FLUSHNOWAIT, full(rel), null).then(
      () => undefined,
      () => undefined,
    )
  }

  function connect(): void {
    const x = native()
    const cbs = makeCallbacks(x, sink)
    const entries: [number, (...a: unknown[]) => void][] = [
      [CB.FETCH_DATA, cbs.fetch as (...a: unknown[]) => void],
      [CB.CANCEL_FETCH_DATA, cbs.cancel as (...a: unknown[]) => void],
    ]
    const t = Buffer.alloc(16 * (entries.length + 1))
    registered = entries.map(([type, fn], i) => {
      const cb = x.koffi.register(fn as never, x.callbackType as never)
      t.writeUInt32LE(type, i * 16)
      t.writeBigUInt64LE(BigInt(x.koffi.address(cb) as unknown as bigint), i * 16 + 8)
      return cb
    })
    t.writeUInt32LE(CB.NONE, entries.length * 16)
    const key: unknown[] = [0]
    const hr = x.f.CfConnectSyncRoot(o.folder, t, null, CONNECT_BLOCK_SELF, key)
    if (!ok(hr)) {
      for (const cb of registered) x.koffi.unregister(cb as never)
      registered = []
      throw new Error(`Windows did not connect the agent to the folder (${hex(hr)}).`)
    }
    table = t
    conn = String(key[0])
    disconnecting = null
  }

  /**
   * F-420 fixes 3 (N2): ONE disconnect, shared by every stop that asks for it (a late start's stop and the control's own stop can both come): a second one used to unregister the koffi
   * callbacks while the first one's CfDisconnectSyncRoot was still out (a Windows callback in that moment could reach a callback no longer there). A new connect makes a new one possible.
   */
  let disconnecting: Promise<void> | null = null
  /** How many times the disconnect itself ran (`stats`: proved once per connection). */
  let disconnects = 0
  function disconnect(): Promise<void> {
    disconnecting ??= disconnectOnce()
    return disconnecting
  }
  async function disconnectOnce(): Promise<void> {
    disconnects++
    const x = native()
    if (conn !== null) {
      const key = BigInt(conn)
      conn = null
      const hr = await run(x.f.CfDisconnectSyncRoot, key)
      if (!ok(hr)) o.log(`cloud folder: Windows did not disconnect cleanly (${hex(hr)})`)
    }
    for (const cb of registered) x.koffi.unregister(cb as never)
    registered = []
    table = null
    watcher?.close()
    watcher = null
    if (pinTimer) clearTimeout(pinTimer)
    pinTimer = null
    if (changedTimer) clearTimeout(changedTimer)
    changedTimer = null
  }

  function execute(c: string, transfer: string, offset: number, data: Uint8Array | null, length: number, status: number): number {
    const x = native()
    const params = Buffer.alloc(TRANSFER_PARAM_SIZE)
    params.writeUInt32LE(TRANSFER_PARAM_SIZE, 0)
    params.writeInt32LE(status, 12)
    let mem: unknown = null
    if (data && data.length > 0) {
      mem = x.koffi.alloc('uint8_t', data.length)
      Buffer.from(x.koffi.view(mem as never, data.length) as ArrayBuffer).set(data)
      params.writeBigUInt64LE(BigInt(x.koffi.address(mem as never) as unknown as bigint), 16)
    }
    params.writeBigInt64LE(BigInt(offset), 24)
    params.writeBigInt64LE(BigInt(length), 32)
    try {
      return x.f.CfExecute({ StructSize: OPERATION_INFO_SIZE, Type: OP_TRANSFER_DATA, ConnectionKey: BigInt(c), TransferKey: BigInt(transfer), CorrelationVector: null, SyncStatus: null, RequestKey: 0 }, params)
    } finally {
      if (mem) x.koffi.free(mem as never)
    }
  }

  /** A path inside the folder (a `rel` that would leave it is refused: nothing outside the folder is ever touched). */
  const root = path.win32.resolve(o.folder)
  const full = (rel: string): string => {
    const p = path.win32.resolve(root, rel)
    if (p.toLowerCase() !== root.toLowerCase() && !p.toLowerCase().startsWith(`${root.toLowerCase()}\\`)) throw new Error('a path outside the cloud folder')
    return p
  }

  /** Runs `fn` with a Win32 handle on the file, opened the way Windows' cloud files want it (an oplock: another program opening it makes our call fail, never wait). */
  function withHandle<T>(rel: string, flags: number, fn: (h: unknown) => T): T | { open: string } {
    const x = native()
    const h: unknown[] = [null]
    const hr = x.f.CfOpenFileWithOplock(full(rel), flags, h)
    if (!ok(hr)) return { open: hex(hr) }
    try {
      return fn(x.f.CfGetWin32HandleFromProtectedHandle(h[0]))
    } finally {
      x.f.CfCloseHandle(h[0])
    }
  }

  /** Windows' word on one placeholder: in sync (it holds only what the CRM has), and its pin. Null for a file that is not a placeholder (the person's own). */
  function placeholderInfo(rel: string): PlaceholderInfo | null {
    const r = withHandle(rel, 0, phInfoOf)
    return r && 'inSync' in r ? r : null
  }
  /** CF_PLACEHOLDER_INFO_STANDARD on an open handle: OnDiskDataSize at 0, ModifiedDataSize at 16, PinState at 32, InSyncState at 36 (as the proof read them), FileIdentityLength at 56 and the
   *  identity (the CRM id the agent gave it) from 60. Null: not a placeholder. */
  function phInfoOf(h: unknown): PlaceholderInfo | null {
    const buf = Buffer.alloc(4096)
    const hr = native().f.CfGetPlaceholderInfo(h, 1, buf, buf.length, [0])
    if (!ok(hr)) return null
    const idLen = Math.min(buf.readUInt32LE(56), buf.length - 60)
    return { inSync: buf.readUInt32LE(36) === 1, pin: buf.readUInt32LE(32), modified: Number(buf.readBigInt64LE(16)), onDisk: Number(buf.readBigInt64LE(0)), identity: buf.toString('utf8', 60, 60 + idLen) }
  }

  /** A placeholder that holds nothing of this PC's own: in sync AND no data written here (Windows keeps a written file "in sync": only ModifiedDataSize tells). */
  const clean = (i: PlaceholderInfo | null): i is PlaceholderInfo => i !== null && i.inSync && i.modified === 0
  /** F-420 fixes (F4): the same, read on a handle the caller holds (the decision and the action on ONE handle). */
  const onlyTheCrmsOn = (h: unknown): boolean => clean(phInfoOf(h))

  /**
   * F-420 fixes (F4): removes the file at `rel` only when `keep` does not object, everything read through ONE handle opened with sharing for NOBODY (no program can open the file to write
   * it while this runs) and the removal made on that very handle (FileDispositionInfo). A file in use, or one Windows will not open, is kept.
   */
  function removeIf(rel: string, mayGo: (i: PlaceholderInfo, size: number, mtime: number) => boolean): boolean {
    const x = native()
    const h = x.f.CreateFileW(full(rel), READ_AND_DELETE, 0, null, OPEN_EXISTING, 0, null)
    if (h === null || isInvalidHandle(BigInt(x.koffi.address(h as never) as unknown as bigint))) return false
    try {
      const i = phInfoOf(h)
      if (!clean(i)) return false
      const size: bigint[] = [0n]
      const written: bigint[] = [0n]
      if (!x.f.GetFileSizeEx(h, size) || !x.f.GetFileTime(h, null, null, written)) return false
      if (!mayGo(i, Number(size[0]), msOfFiletime(BigInt(written[0])))) return false
      return x.f.SetFileInformationByHandle(h, FILE_DISPOSITION_INFO, Buffer.from([1]), 1)
    } finally {
      x.f.CloseHandle(h)
    }
  }

  /**
   * Turning the folder off (or the one button for a registration left behind): every placeholder that holds nothing of this PC's own goes (a file only in the CRM, or a copy of the CRM's file
   * that was not changed here: the CRM has it, and the app's Keep on this PC keeps its own copies), then every empty folder, then the folder itself if it is empty. A file made or changed here,
   * and any link, stays where it is: nothing of the person's is ever deleted. The worker is not connected while this runs.
   * F-420 phase 2: `keepFiles` (the person's setting "keep every downloaded file, the way OneDrive does"): a copy of the CRM's file whose bytes are on this PC stays too, as a plain file; only
   * what has no bytes here (a file only in the CRM) goes. In both ways, every file that stays is made a plain file again (CfRevertPlaceholder, only when all its bytes are here), so nothing left
   * behind depends on the folder's registration.
   * F-420 fixes (F2): KEEPING is the default (`keepFiles` left out = true). Removing copies (the other choice) removes a file whose bytes are here ONLY when the host's record names it
   * (`removable`: it came from the CRM, never sent from here, the CRM still lists it) AND the file is still exactly as recorded (its size and write time) AND Windows says it holds only
   * the CRM's bytes. A file made here (even once sent and made a placeholder), changed here, or not on that list stays.
   */
  function clear(keepFiles = true, removable: readonly RemovableCopy[] = [], ownDirs: readonly string[] | null = null): { removed: number; left: string[] } {
    const out = { removed: 0, left: [] as string[] }
    // F-420 restart fix: the folders the cloud folder made, by the host's own record (null: the one button for a registration left behind, which has none: every empty folder goes, as before)
    const own = ownDirs ? new Set(ownDirs.map(r => r.toLowerCase())) : null
    const copies = new Map(removable.map(c => [c.rel.toLowerCase(), c]))
    const asRecorded = (p: string, c: RemovableCopy | undefined): boolean => {
      if (!c) return false
      const data = Buffer.alloc(36)
      if (!native().f.GetFileAttributesExW(p, 0, data)) return false
      return data.readUInt32LE(28) * 2 ** 32 + data.readUInt32LE(32) === c.size && msOfFiletime(data.readBigUInt64LE(20)) === c.mtime
    }
    const plain = (rel: string, a: number) => {
      // only a file whose bytes are all here (a revert never fetches)
      if (a & (ATTR.OFFLINE | ATTR.RECALL_ON_DATA_ACCESS)) return
      const i = placeholderInfo(rel)
      if (!i) return
      withHandle(rel, OPEN_WRITE, h => native().f.CfRevertPlaceholder(h, 0, null))
    }
    const walk = (rel: string, level: number) => {
      let list: string[] = []
      try {
        list = readdirSync(full(rel))
      } catch {
        return
      }
      for (const name of list) {
        const c = rel ? `${rel}\\${name}` : name
        const p = full(c)
        const a = native().f.GetFileAttributesW(p)
        if (a === ATTR.INVALID) continue
        if (isLink(p)) {
          out.left.push(c)
          continue
        }
        if (a & ATTR.DIRECTORY) {
          if (level < 64) walk(c, level + 1)
          // F-420 restart fix: a folder the cloud folder made (in the host's record) goes once nothing but Windows' own hidden files is left in it (bottom up: what was inside went
          // first); a folder of the person's (not in the record) is never removed here, nor one holding any file or link. (Windows' attributes cannot tell: on real Windows the
          // worker did not see the reparse-point attribute on placeholder folders at turn-off.)
          if (own === null) {
            try {
              rmdirSync(p)
            } catch {
              // not empty: something of the person's is in it
            }
          } else if (own.has(c.toLowerCase())) {
            // Windows' own hidden files it held went with it: they are not counted as kept
            const gone = new Set(pruneOwn(p).map(n => `${c}\\${n}`.toLowerCase()))
            if (gone.size) out.left = out.left.filter(x => !gone.has(x.toLowerCase()))
          }
          continue
        }
        const hasBytes = (a & (ATTR.OFFLINE | ATTR.RECALL_ON_DATA_ACCESS)) === 0
        const copy = keepFiles ? undefined : copies.get(c.toLowerCase())
        // no bytes here: it goes in both ways; bytes here: only a recorded, unchanged, still listed copy, and only when the person chose to remove copies. F-420 fixes (F4): decided
        // and done on ONE handle nobody else can write through (in sync, nothing written here, and for a copy its size and write time as recorded)
        const goes =
          (!hasBytes || (copy !== undefined && asRecorded(p, copy))) &&
          removeIf(c, (i, size, mtime) => (!hasBytes && i.onDisk === 0) || (copy !== undefined && size === copy.size && mtime === copy.mtime))
        if (goes) out.removed++
        else {
          plain(c, a)
          out.left.push(c)
        }
      }
    }
    walk('', 0)
    // F-420 fixes (G2): the folder itself is removed (if empty) only AFTER Windows forgot it (dropRoot): removed first, Windows was never asked to forget it
    return out
  }
  /** F-420 restart fix: a folder of ours (see `clear`) holding nothing but Windows' own hidden files: they go, then the folder. Anything else in it (a file, a link, a folder): it stays. */
  function pruneOwn(p: string): string[] {
    let list: string[]
    try {
      list = readdirSync(p)
    } catch {
      return []
    }
    for (const name of list) {
      try {
        const st = lstatSync(path.join(p, name))
        if (st.isSymbolicLink() || !st.isFile() || !isSystemName(name)) return []
      } catch {
        return []
      }
    }
    const gone: string[] = []
    try {
      for (const name of list) {
        rmSync(path.join(p, name))
        gone.push(name)
      }
      rmdirSync(p)
    } catch {
      // something appeared meanwhile, or it is in use: it stays
    }
    return gone
  }

  /** The folder itself, once Windows forgot it, when nothing of the person's is left in it. */
  function dropRoot(): void {
    try {
      rmdirSync(root)
    } catch {
      // something of the person's is left in it: the folder stays
    }
  }

  /** F-420 fixes (F7): throws unless the folder is unregistered or registered by THIS copy (provider name and identity); then nothing in it is touched. */
  function mustBeOurs(x: CfNative, identity: CloudIdentity): void {
    const now = syncRootOf(x, o.folder)
    if (now.registered && !isOurs(now, identity)) throw new Error(`The folder is the cloud folder of ${now.provider === identity.provider ? 'another copy of this app' : now.provider || 'another program'}: nothing in it was touched.`)
  }

  const ops: Record<string, (args: never) => unknown> = {
    /**
     * Every file and folder in the folder (its path and Windows' attributes, and since phase 2 its size and write time: one Windows call each, GetFileAttributesExW), for the pass, the
     * write side and the counts. A directory listing never brings a file's bytes.
     */
    scan: (args?: { skip?: string[] } | null): ScanEntry[] => {
      const x = native()
      const out: ScanEntry[] = []
      // F-430 part B: the folders the ignore rules keep out are listed themselves, never looked into (bounded: a node_modules of 50,000 files costs one entry)
      if (args?.skip) skipped = new Set(args.skip.map(s => s.toLowerCase()))
      const data = Buffer.alloc(36)
      const walk = (dir: string, rel: string, level: number) => {
        let list: string[] = []
        try {
          list = readdirSync(dir)
        } catch {
          return
        }
        for (const name of list) {
          if (out.length >= SCAN_MAX) return
          const r = rel ? `${rel}\\${name}` : name
          const p = `${dir}\\${name}`
          // WIN32_FILE_ATTRIBUTE_DATA: attributes at 0, the write time at 20, the size (high, low) at 28 and 32
          const got = x.f.GetFileAttributesExW(p, 0, data)
          const a = got ? data.readUInt32LE(0) : ATTR.INVALID
          out.push(got ? [r, a, data.readUInt32LE(28) * 2 ** 32 + data.readUInt32LE(32), msOfFiletime(data.readBigUInt64LE(20))] : [r, a, 0, 0])
          // A placeholder folder is a reparse point (node's Dirent does not call it a directory): Windows' own attribute says. A link of the person's (a junction) is never followed.
          if (a !== ATTR.INVALID && (a & ATTR.DIRECTORY) !== 0 && level < 64 && !isLink(p) && !skipped.has(r.toLowerCase())) walk(p, r, level + 1)
        }
      }
      walk(root, '', 0)
      return out
    },
    /** New placeholders in one folder (Windows makes a batch in one call): per item 0 or Windows' HRESULT. One that is there already counts as made. */
    create: (a: { parent: string; items: NewItem[] }): number[] => {
      const x = native()
      const base = a.parent ? full(a.parent) : root
      const ids = a.items.map(it => Buffer.from(it.id, 'utf8'))
      const arr = a.items.map((it, k) => ({
        RelativeFileName: it.name,
        CreationTime: filetime(it.ctime),
        LastAccessTime: filetime(it.mtime),
        LastWriteTime: filetime(it.mtime),
        ChangeTime: filetime(it.mtime),
        FileAttributes: it.dir ? ATTR.DIRECTORY : 0x80,
        FileSize: BigInt(it.size),
        FileIdentity: ids[k],
        FileIdentityLength: ids[k].length,
        Flags: CREATE_MARK_IN_SYNC | (it.dir ? CREATE_DISABLE_ON_DEMAND : 0),
        Result: 0,
        CreateUsn: 0n,
      }))
      const processed = [0]
      const hr = x.f.CfCreatePlaceholders(base, arr, arr.length, 0, processed)
      // Windows writes each item's own HRESULT back; an item it never reached (past `processed`) has the call's failure.
      return arr.map((r, k) => (EXISTS.has(r.Result) ? 0 : r.Result !== 0 ? r.Result : ok(hr) || k < processed[0] ? 0 : hr))
    },
    /**
     * The CRM changed a file: its placeholder takes the new size and times and drops its old bytes. A file changed on this PC is NEVER overwritten (it is refused here, before Windows is
     * asked: Windows keeps a written file "in sync"). A kept file is unkept for the update, kept again, and its new bytes brought here.
     */
    update: async (a: NewItem): Promise<number | { open: string }> => {
      const info = placeholderInfo(a.rel)
      // (only a placeholder is updated at all; whether it holds anything of this PC's is decided below, on the exclusive handle)
      if (!info) return NOT_IN_SYNC
      const kept = info.pin === PIN.PINNED
      if (kept) withHandle(a.rel, 0, h => native().f.CfSetPinState(h, PIN.UNSPECIFIED, 0, null))
      const r = withHandle(a.rel, OPEN_EXCLUSIVE_WRITE, h => {
        // F-420 fixes (F4): decided on THIS handle, which no other program can write through: in sync and nothing written here, else never replaced (Windows' VERIFY_IN_SYNC does not
        // see a written file, which it keeps "in sync")
        if (!onlyTheCrmsOn(h)) return NOT_IN_SYNC
        const meta = Buffer.alloc(48)
        meta.writeBigInt64LE(filetime(a.ctime), 0)
        meta.writeBigInt64LE(filetime(a.mtime), 8)
        meta.writeBigInt64LE(filetime(a.mtime), 16)
        meta.writeBigInt64LE(filetime(a.mtime), 24)
        meta.writeBigInt64LE(BigInt(a.size), 40)
        const id = Buffer.from(a.id, 'utf8')
        return native().f.CfUpdatePlaceholder(h, meta, id, id.length, null, 0, UPDATE_FLAGS, null, null)
      })
      if (kept) {
        withHandle(a.rel, 0, h => native().f.CfSetPinState(h, PIN.PINNED, 0, null))
        // F-420 fixes (F1): its new bytes come in the BACKGROUND (a job the stop waits for): the update is answered at once. Waited for here, a big kept file took longer than the host's
        // call time, the pass failed, the update was asked again, and its bytes were freed and fetched again for ever.
        if (r === 0) {
          job(eachFile(a.rel, 'hydrate')).then(
            x => x.failed.length && o.log(`cloud folder: a kept file's new version could not all be brought here (${x.failed.length}); it comes when it is opened`),
            e => o.log(`cloud folder: a kept file's new version could not be brought here (${e instanceof Error ? e.message : String(e)})`),
          )
        }
      }
      return r
    },
    /**
     * The CRM moved or renamed it: the placeholder moves (with its bytes when they are here). Phase 2: Windows' MoveFileExW WITHOUT "replace", so a file that appeared at the new place
     * since the folder was looked at (the person's) is never replaced (node's rename would replace it): the move fails instead and is tried again at the next pass.
     */
    move: (a: { from: string; to: string }) => {
      mkdirSync(path.win32.dirname(full(a.to)), { recursive: true })
      if (!native().f.MoveFileExW(full(a.from), full(a.to), 0)) throw new Error('the new place is taken, or the file is open')
      return true
    },
    // ---- F-420 phase 2: the write side (host.ts and up.ts decide; these only do, each on one path, never outside the folder) ----
    /** Windows' word on each of these files (null: not a placeholder: made here, or replaced by a program's save), with the CRM id it carries. */
    infos: (a: { rels: string[] }): { rel: string; ph: PlaceholderInfo | null }[] => a.rels.slice(0, INFO_MAX).map(rel => ({ rel, ph: placeholderInfo(rel) })),
    /** The text of these .driveignore files (a file that cannot be read, or whose bytes are only in the CRM, is ''). */
    ignores: (a: { rels: string[] }): { rel: string; text: string }[] =>
      a.rels.slice(0, 200).map(rel => {
        try {
          return { rel, text: readFileSync(full(rel), 'utf8').slice(0, 64 * 1024) }
        } catch {
          return { rel, text: '' }
        }
      }),
    /**
     * Changed here, not sent up yet: Windows is told the placeholder is NOT in sync (Explorer then shows its sync arrows; and Windows itself refuses to free it). A file that is not a
     * placeholder (made here, or replaced by a program's save) shows the arrows by itself. Per file: 0, Windows' HRESULT, or { open } (in use: tried at the next pass).
     */
    pending: async (a: { rels: string[] }): Promise<(number | { open: string } | 'plain')[]> => {
      const out = a.rels.slice(0, INFO_MAX).map(rel =>
        withHandle(rel, OPEN_WRITE, h => {
          const i = phInfoOf(h)
          if (!i) return 'plain' as const
          return i.inSync ? native().f.CfSetInSyncState(h, NOT_IN_SYNC_STATE, 0, null) : 0
        }),
      )
      for (const [k, r] of out.entries()) if (r === 0) await redraw(a.rels[k])
      return out
    },
    /**
     * In step with the CRM now (sent up, or moved or renamed there): Windows is told. The file is opened EXCLUSIVELY (another program holding it makes this fail, never wait), and only when
     * it is still exactly what was sent (its size and write time, read through that very handle) it is marked in sync and given its CRM id (a placeholder), or made a placeholder (a file
     * made here, or replaced by a program's save). So a change made after the send is never taken as sent. A folder: no size check. Answers 0, 'changed', { open } or Windows' HRESULT.
     */
    settle: async (a: { rel: string; id: string; dir: boolean; size?: number; mtime?: number }): Promise<number | 'changed' | { open: string }> => {
      const x = native()
      const id = Buffer.from(a.id, 'utf8')
      const r = withHandle(a.rel, OPEN_EXCLUSIVE_WRITE, h => {
        if (!a.dir) {
          const size: bigint[] = [0n]
          const written: bigint[] = [0n]
          if (!x.f.GetFileSizeEx(h, size) || !x.f.GetFileTime(h, null, null, written)) return 'changed' as const
          if (Number(size[0]) !== a.size) return 'changed' as const
          // F-420 fixes (G4): no write time on record: only a placeholder Windows says has nothing written here is taken as in step (never the file's present time)
          if (a.mtime === undefined) {
            const j = phInfoOf(h)
            if (!j || j.modified !== 0) return 'changed' as const
          } else if (msOfFiletime(BigInt(written[0])) !== a.mtime) return 'changed' as const
        }
        const i = phInfoOf(h)
        if (!i) return x.f.CfConvertToPlaceholder(h, id, id.length, CONVERT_MARK_IN_SYNC, [0], null)
        if (i.identity !== a.id) {
          const hr = x.f.CfUpdatePlaceholder(h, null, id, id.length, null, 0, UPDATE_MARK_IN_SYNC, null, null)
          if (!ok(hr)) return hr
        }
        // marking it in sync also clears what Windows counted as written here (ModifiedDataSize: seen live, 5 Dec 2026)
        return x.f.CfSetInSyncState(h, IN_SYNC_STATE, 0, null)
      })
      if (r === 0) await redraw(a.rel)
      return r
    },
    /**
     * A rename inside the folder by the agent itself (a changed copy kept beside the CRM's, a file put back where the CRM has it). NEVER replaces what is at the new place (MoveFileExW without
     * "replace"); the folder above the new place is made if missing. `plain`: the file is made a plain file after (a copy kept beside carries no CRM id). True when done.
     */
    rename: (a: { from: string; to: string; plain?: boolean }): boolean => {
      const to = full(a.to)
      mkdirSync(path.win32.dirname(to), { recursive: true })
      if (!native().f.MoveFileExW(full(a.from), to, 0)) return false
      if (a.plain) {
        const attrs = native().f.GetFileAttributesW(to)
        if (attrs !== ATTR.INVALID && !(attrs & (ATTR.OFFLINE | ATTR.RECALL_ON_DATA_ACCESS))) withHandle(a.to, OPEN_WRITE, h => (phInfoOf(h) ? native().f.CfRevertPlaceholder(h, 0, null) : 0))
      }
      return true
    },
    /** Explorer redraws these files at once (after a custom status icon changed: the shell's "item changed" signal, as proven). */
    redraw: async (a: { rels: string[] }) => {
      for (const rel of a.rels.slice(0, REDRAW_EACH_MAX)) await redraw(rel)
      return true
    },
    /** The CRM no longer lists it: removed only if it holds nothing of this PC's own (a file whose bytes are only in the CRM, not kept; an empty folder). */
    remove: (a: { rel: string; dir: boolean }): 'removed' | 'kept' | 'gone' | 'busy' => {
      const p = full(a.rel)
      const attrs = native().f.GetFileAttributesW(p)
      if (attrs === ATTR.INVALID) return 'gone'
      try {
        if (a.dir) rmdirSync(p)
        else if ((attrs & (ATTR.OFFLINE | ATTR.RECALL_ON_DATA_ACCESS)) !== 0) {
          // only in the CRM: removed (F-420 fixes F4: decided and done on one handle). F-420 fixes 2 (S3): kept (pinned: its bytes may be on their way), in use or not in step right
          // now: 'busy', tried again at the next pass (never moved into "Removed in CRM" as a file that cannot open)
          if (attrs & ATTR.PINNED) return 'busy'
          return removeIf(a.rel, i => i.onDisk === 0 && i.pin !== PIN.PINNED) ? 'removed' : 'busy'
        } else return 'kept'
        return 'removed'
      } catch {
        return 'kept'
      }
    },
    /** Registers the folder (Windows, then the registry) and connects; the record is answered for control.ts to keep. */
    start: (): StartResult => {
      const x = native()
      reg = registerFolder(x, { folder: o.folder, provider: o.provider, name: o.name, tag: o.tag })
      const record = { id: reg.identity.id, clsid: reg.identity.clsid, provider: o.provider, name: o.name, folder: o.folder, at: new Date().toISOString() }
      try {
        connect()
      } catch (e) {
        throw Object.assign(e as Error, { record })
      }
      watch()
      return { record, entry: entryOf(x, reg.identity).entry }
    },
    /** The pin state Windows shows (and Explorer's solid tick): PINNED = always kept, UNSPECIFIED = neither, UNPINNED = only in the CRM. A folder's goes to everything in it. */
    setPin: async (a: { rel: string; state: number; recurse: boolean }): Promise<number | { open: string }> => {
      const r = withHandle(a.rel, 0, h => native().f.CfSetPinState(h, a.state, a.recurse ? PIN_RECURSE : 0, null))
      // the solid tick (or its going) is drawn at once
      if (r === 0) await redraw(a.rel, a.recurse)
      return r
    },
    /**
     * F-430 part B: what the ignore rules keep out (`on`), or no longer keep out. Windows' "excluded" pin state: Explorer then never shows it as waiting to sync (a plain file in the folder
     * shows "sync pending" for ever: proved 5 Dec) nor with a green tick (that would say it is safe in the CRM). A plain file or folder is first made a placeholder of nobody's (no CRM id, not in
     * sync; its bytes stay exactly as they are); a folder's files, and the ones made in it later, take the state with it (one call for the whole folder). Back (`on` false): the state is cleared
     * (in a folder too), so the write side sees it as a new file again. Each on the .async path (a big folder must not hold the downloads up); per item 0, Windows' HRESULT, or { open } (a
     * program holds it: tried again later).
     */
    exclude: async (a: { rels: string[]; on: boolean }): Promise<(number | { open: string })[]> => {
      const x = native()
      const out: (number | { open: string })[] = []
      for (const rel of a.rels) {
        if (ending) break
        const attrs = x.f.GetFileAttributesW(full(rel))
        if (attrs === ATTR.INVALID) {
          out.push({ open: 'gone' })
          continue
        }
        const dir = (attrs & ATTR.DIRECTORY) !== 0
        const h: unknown[] = [null]
        const hr = x.f.CfOpenFileWithOplock(full(rel), 0, h)
        if (!ok(hr)) {
          out.push({ open: hex(hr) })
          continue
        }
        try {
          const win32 = x.f.CfGetWin32HandleFromProtectedHandle(h[0])
          let r = 0
          if (a.on && !phInfoOf(win32)) r = x.f.CfConvertToPlaceholder(win32, null, 0, 0, [0], null)
          if (ok(r)) r = await run(x.f.CfSetPinState, win32, a.on ? PIN_EXCLUDED : PIN_UNSPECIFIED, dir ? PIN_RECURSE : 0, null)
          out.push(r)
        } finally {
          x.f.CfCloseHandle(h[0])
        }
        await redraw(rel, dir)
      }
      return out
    },
    /** Brings here the bytes of the file, or of every file in the folder, that are only in the CRM (Windows does not do it for "Always keep": the agent does). */
    hydrate: (a: { rel: string }) => job(eachFile(a.rel, 'hydrate')),
    /** Frees the bytes of the file, or of every file in the folder (Windows' "Free up space" only marks them: the agent frees them). A file changed here is never freed (Windows refuses). */
    dehydrate: (a: { rel: string }) => job(eachFile(a.rel, 'dehydrate')),
    /** Stops serving; with `unregister` Windows forgets the folder and the registry entries go. */
    stop: async (a: { unregister: boolean; keepFiles?: boolean; removable?: RemovableCopy[]; ownDirs?: string[] }) => {
      ending = true
      try {
        await disconnect()
        // a download or a freeing that was going on ends with its current file (the connection is gone, so Windows answers at once)
        await Promise.allSettled([...jobs])
        if (!a.unregister) return { unregistered: false, left: [] }
        const x = native()
        const identity = reg?.identity ?? cloudIdentity({ provider: o.provider, name: o.name, sid: x.sid, tag: o.tag })
        // F-420 fixes (F7): nothing in a folder that is not THIS copy's cloud folder is touched (another copy's, or another provider's)
        mustBeOurs(x, identity)
        const c = clear(a.keepFiles !== false, a.removable ?? [], a.ownDirs ?? null)
        const u = await unregisterFolder(x, identity, o.folder)
        if (u.failed.length) throw new Error(`The folder could not be removed from Windows completely: ${u.failed.join('; ')}`)
        dropRoot()
        return { unregistered: true, removed: c.removed, left: c.left, windows: u.windows }
      } finally {
        // the answer goes only when no koffi call is out any more (the host ends the thread right after it)
        await settled()
      }
    },
    /** A registration left behind (nothing is served): its placeholders that hold nothing of this PC's own, Windows' unregister and the registry, for the record's id. */
    removeRegistration: async (a: { id: string; keepFiles?: boolean }) => {
      const x = native()
      // F-420 fixes (F7): the identity is THIS copy's (the provider and the tag the control gives: its own, never the record's), so a record of another copy's key is refused here
      const identity = cloudIdentity({ provider: o.provider, name: o.name, sid: x.sid, tag: o.tag })
      // F-420 fixes (G3): a record written BEFORE the registration (its SID not known yet on the main thread) names this copy's provider and tag with a "*" for the SID
      if (identity.id !== a.id && a.id !== pendingRecordId(o.provider, o.tag)) throw new Error('That registration is not this app copy\'s; it is left alone.')
      mustBeOurs(x, identity)
      // F-420 fixes (F2): without the CRM's list and the host's record nothing proves a copy is only a copy: every file whose bytes are here stays (whatever the setting)
      const c = clear(true)
      const u = await unregisterFolder(x, identity, o.folder)
      if (u.failed.length) throw new Error(`The old registration could not be removed completely: ${u.failed.join('; ')}`)
      try {
        dropRoot()
        return { removed: u.removed, files: c.removed, left: c.left, windows: u.windows }
      } finally {
        await settled()
      }
    },
    entry: () => (reg ? entryOf(native(), reg.identity).entry : false),
    /** Windows' word on one placeholder (null: not one), and its attributes. */
    info: (a: { rel: string }) => ({ attrs: native().f.GetFileAttributesW(full(a.rel)), placeholder: placeholderInfo(a.rel) }),
    stats: () => ({ connected: conn !== null, table: table !== null, config: native().koffi.config(), disconnects }),
  }

  return {
    async call(op, args) {
      const fn = Object.hasOwn(ops, op) ? ops[op] : null
      if (!fn) throw new Error(`no such cloud folder call: ${op}`)
      return await fn(args as never)
    },
    answer(m) {
      if (conn === null || m.conn !== conn) return
      if (m.type === 'fail') {
        const hr = execute(m.conn, m.transfer, m.offset, null, m.length, m.status)
        if (!ok(hr)) o.log(`cloud folder: a failed download could not be reported to Windows (${hex(hr)})`)
        return
      }
      const hr = execute(m.conn, m.transfer, m.offset, m.data, m.data.length, 0)
      if (!ok(hr)) {
        o.log(`cloud folder: Windows did not take a part of a download (${hex(hr)})`)
        return
      }
      native().f.CfReportProviderProgress(BigInt(m.conn), BigInt(m.transfer), BigInt(m.total), BigInt(m.done))
    },
  }
}
