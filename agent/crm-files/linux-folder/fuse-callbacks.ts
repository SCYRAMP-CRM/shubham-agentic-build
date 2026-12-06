import { createFuseAnswers, ERRNO } from './fuse-answers.ts'
import { writeStat, type StatLayout } from './fuse-stat.ts'

// F-436 (Linux CRM Files folder), slice 1: the GLUE between libfuse3's C calling convention and the pure answers (fuse-answers.ts): what each of the four callbacks returns (0 or a NEGATIVE errno, or a byte count
// for read), where it writes (the struct stat, the readdir buffer, the read buffer) and what it does when the answers themselves blow up (-EIO, logged by name, never thrown into C: a JS exception inside a
// callback leaves libfuse with a wrong value). Still pure: every touch of native memory goes through the small `FuseMemory` below, which the koffi half (fuse-native.ts) fills with koffi and a test fills with
// plain byte arrays, so every rule here is checked on any OS.
//
// Facts from the Z800 spike (6 Dec 2026, libfuse 3.18.2, koffi 2.16.3), all kept here:
//   - getattr's third argument `fi` arrives as null for a plain stat: it is never needed here, and never assumed present.
//   - the readdir `filler` arrives as an opaque object, not a function: the koffi half decodes it (FuseMemory.fill hides how).
//   - the filler is called with offset 0 ("the whole folder at once"): libfuse then collects every entry itself and no entry is lost to a full buffer; a non-zero answer still stops the loop.
//   - int64 arguments (offset) may arrive as numbers or as bigints; both are accepted.

/** Every touch of native memory the callbacks make. */
export interface FuseMemory {
  /** A writable view of `length` bytes at a native pointer (the struct stat, the read buffer). */
  view(ptr: unknown, length: number): Uint8Array
  /** The C int at a native pointer (fuse_file_info.flags is its first field); a null pointer reads as 0. */
  readInt(ptr: unknown): number
  /** Calls libfuse's filler for one name with offset 0 and flags 0; returns its answer (non-zero: stop). */
  fill(filler: unknown, buf: unknown, name: string): number
}

export interface FuseCallbacks {
  getattr(path: string, st: unknown, fi: unknown): number
  readdir(path: string, buf: unknown, filler: unknown, off: number | bigint, fi: unknown, flags: number): number
  open(path: string, fi: unknown): number
  read(path: string, buf: unknown, size: number | bigint, off: number | bigint, fi: unknown): number
}

export interface CallbackOptions {
  /** The clock for times a file does not have (tests pin it). */
  now?: () => number
  /** Where a failure of the answers is told (the callback's name and the reason); at most MAX_LOGGED lines in all. */
  log?: (line: string) => void
  /**
   * Told after a folder was listed to the kernel (a file manager showed it): the folder's FUSE path and the names in it (without . and ..), at most MAX_LISTED. This is how the status marks are set only for
   * what is on screen. It never changes the answer: a failure of the hook is swallowed (and logged once like any other).
   */
  listed?: (fusePath: string, names: string[]) => void
  /** The least time between two "listed" messages for one folder (default LISTED_EVERY_MS). The clock is `now`. */
  listedEveryMs?: number
}

/** The least time between two "listed" messages for the same folder (ms). */
export const LISTED_EVERY_MS = 1_000

/** The most names told to the listed hook for one folder (a folder of a million files must not become a message of a million names). */
export const MAX_LISTED = 2_000

/** A runaway failure must not fill the log. */
export const MAX_LOGGED = 20

const num = (v: number | bigint): number => (typeof v === 'bigint' ? Number(v) : v)

export function createFuseCallbacks(answers: ReturnType<typeof createFuseAnswers>, mem: FuseMemory, layout: StatLayout, opt: CallbackOptions = {}): FuseCallbacks {
  const now = opt.now ?? Date.now
  let logged = 0
  // L2 (Agent 14's second read): a program that lists a big folder in a loop must not send a message of up to 2,000 names every time: one folder is told about at most once per listedEveryMs
  const listedEvery = opt.listedEveryMs ?? LISTED_EVERY_MS
  const lastListed = new Map<string, number>()
  const listedDue = (folder: string): boolean => {
    const t = now()
    const last = lastListed.get(folder)
    if (last !== undefined && t - last < listedEvery) return false
    if (lastListed.size >= 256) lastListed.clear()
    lastListed.set(folder, t)
    return true
  }
  /** Runs one callback: its own return value, or -EIO and a log line when it throws. */
  const guarded =
    <A extends unknown[]>(name: string, fn: (...a: A) => number) =>
    (...a: A): number => {
      try {
        return fn(...a)
      } catch (e) {
        if (logged < MAX_LOGGED) {
          logged++
          opt.log?.(`${name} failed: ${e instanceof Error ? e.message : String(e)}`)
        }
        return -ERRNO.EIO
      }
    }

  return {
    getattr: guarded('getattr', (path: string, st: unknown, _fi: unknown) => {
      const r = answers.getattr(path)
      if (r.errno !== 0 || !r.fields) return -(r.errno || ERRNO.EIO)
      writeStat(mem.view(st, layout.bytes), layout, r.fields, now())
      return 0
    }),

    readdir: guarded('readdir', (path: string, buf: unknown, filler: unknown, _off: number | bigint, _fi: unknown, _flags: number) => {
      const r = answers.readdir(path)
      if (r.errno !== 0 || !r.entries) return -(r.errno || ERRNO.EIO)
      for (const e of r.entries) if (mem.fill(filler, buf, e.name) !== 0) break
      if (opt.listed && listedDue(path)) {
        try {
          // L1 (Agent 14's second read): stop at MAX_LISTED names; a folder of a million entries is not filtered and copied whole just to keep 2,000 of it
          const names: string[] = []
          for (const e of r.entries) {
            if (names.length >= MAX_LISTED) break
            if (e.name !== '.' && e.name !== '..') names.push(e.name)
          }
          opt.listed(path, names)
        } catch (e) {
          if (logged < MAX_LOGGED) {
            logged++
            opt.log?.(`readdir hook failed: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      return 0
    }),

    open: guarded('open', (path: string, fi: unknown) => {
      const r = answers.open(path, mem.readInt(fi))
      return r.errno === 0 ? 0 : -r.errno
    }),

    read: guarded('read', (path: string, buf: unknown, size: number | bigint, off: number | bigint, _fi: unknown) => {
      const r = answers.read(path, num(off), num(size))
      if (r.errno !== 0 || !('data' in r)) return -(r.errno || ERRNO.EIO)
      if (r.data.length > 0) mem.view(buf, r.data.length).set(r.data)
      return r.data.length
    }),
  }
}
