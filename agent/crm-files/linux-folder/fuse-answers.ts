import { FsStatusError, NT, READ_PART, type FsEntry, type FsOps } from '../winfsp-ops.ts'
import type { StatFields } from './fuse-stat.ts'

// F-436 (Linux CRM Files folder), slice 1: the PURE half of the FUSE adapter, part 2: what libfuse3's getattr / readdir / open / read must answer for the CRM's tree, as plain functions over
// plain values (no koffi, no Linux), so a test on any OS can check every answer. fuse-native.ts is the thin koffi half that hands real FUSE calls to these; the questions about the CRM go through
// the SAME blocking `FsOps` the Windows drive uses (winfsp-ops.ts / winfsp-bridge.ts / winfsp-crm.ts), so no CRM logic is copied.
//
// Paths: FUSE gives "/" and "/projects/Alpha/a.txt" (the kernel already resolved "." and ".."); the CRM handler wants WinFsp's "\\" and "\\projects\\Alpha\\a.txt". A Linux file name may hold a backslash, which
// would be read as a separator, so such a path is refused (ENOENT) and such a name is never listed: it could not be asked for again. Names with "/" or NUL cannot occur in a path.
//
// SLICE 1 IS READ-ONLY: every folder is 0555 and every file 0444, any open for writing is EROFS, and no write-type callback is served at all (the koffi half leaves those slots empty, so the kernel
// says ENOSYS/EROFS by itself). Nothing is ever deleted.

/** errno values (Linux, positive; FUSE wants them negated). */
export const ERRNO = {
  EPERM: 1,
  ENOENT: 2,
  EIO: 5,
  EBADF: 9,
  EBUSY: 16,
  EEXIST: 17,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENOSPC: 28,
  EROFS: 30,
  ENOTEMPTY: 39,
  EACCES: 13,
} as const

/** The errno for a WinFsp status the CRM handler throws (anything unknown is a plain I/O error, never a fake success and never "not found"). */
export function errnoOfStatus(nt: number): number {
  switch (nt | 0) {
    case NT.OBJECT_NAME_NOT_FOUND:
      return ERRNO.ENOENT
    case NT.ACCESS_DENIED:
      return ERRNO.EACCES
    case NT.MEDIA_WRITE_PROTECTED:
      return ERRNO.EROFS
    case NT.FILE_IS_A_DIRECTORY:
      return ERRNO.EISDIR
    case NT.NOT_A_DIRECTORY:
      return ERRNO.ENOTDIR
    case NT.DISK_FULL:
      return ERRNO.ENOSPC
    case NT.DIRECTORY_NOT_EMPTY:
      return ERRNO.ENOTEMPTY
    case NT.OBJECT_NAME_COLLISION:
      return ERRNO.EEXIST
    case NT.CANNOT_DELETE:
      return ERRNO.EPERM
    case NT.SHARING_VIOLATION:
      return ERRNO.EBUSY
    case NT.INVALID_HANDLE:
      return ERRNO.EBADF
    case NT.OBJECT_NAME_INVALID:
      return ERRNO.EINVAL
    default:
      return ERRNO.EIO
  }
}

/** FUSE's path to the CRM handler's: "/" to "\\", "/a/b" to "\\a\\b"; null for a path that cannot be asked for (a backslash in a name, an empty or dot segment). */
export function toFsPath(fusePath: string): string | null {
  if (typeof fusePath !== 'string' || !fusePath.startsWith('/') || fusePath.includes('\0')) return null
  if (fusePath === '/') return '\\'
  const parts = fusePath.slice(1).split('/')
  if (parts.some(p => p === '' || p === '.' || p === '..' || p.includes('\\'))) return null
  return `\\${parts.join('\\')}`
}

/** A name that can be listed and asked for again. */
export const listable = (name: string): boolean => name.length > 0 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name)

/** Most entries one folder listing may collect (a runaway paging loop stops here). */
export const LIST_CAP = 1_000_000

export interface FuseWho {
  uid: number
  gid: number
}

export interface FuseAttr {
  errno: number
  fields?: StatFields
}

export interface FuseDirEntry {
  name: string
  dir: boolean
}

export type FuseRead = { errno: 0; data: Uint8Array } | { errno: number }

/** Read-only permission bits, said once. */
export const FOLDER_PERM = 0o555
export const FILE_PERM = 0o444

const O_ACCMODE = 0o3
const O_RDONLY = 0

export function createFuseAnswers(ops: FsOps, who: FuseWho, opt: { listCap?: number } = {}) {
  const listCap = opt.listCap ?? LIST_CAP
  const fieldsOf = (e: FsEntry): StatFields => ({ dir: e.dir, size: e.size, mtimeMs: e.mtime, ctimeMs: e.ctime, uid: who.uid, gid: who.gid, perm: e.dir ? FOLDER_PERM : FILE_PERM })
  const failed = (e: unknown): number => (e instanceof FsStatusError ? errnoOfStatus(e.nt) : ERRNO.EIO)

  function look(fusePath: string): { errno: number; entry?: FsEntry } {
    const p = toFsPath(fusePath)
    if (p === null) return { errno: ERRNO.ENOENT }
    try {
      const e = ops.stat(p)
      return e ? { errno: 0, entry: e } : { errno: ERRNO.ENOENT }
    } catch (e) {
      return { errno: failed(e) }
    }
  }

  return {
    /** getattr: the entry's fields (the koffi half writes them with writeStat), or the errno. */
    getattr(fusePath: string): FuseAttr {
      const r = look(fusePath)
      return r.entry ? { errno: 0, fields: fieldsOf(r.entry) } : { errno: r.errno }
    },

    /** readdir: "." and "..", then every listable child, collected over the handler's pages (each asked with the last name as the marker). */
    readdir(fusePath: string): { errno: number; entries?: FuseDirEntry[] } {
      const p = toFsPath(fusePath)
      if (p === null) return { errno: ERRNO.ENOENT }
      try {
        const here = ops.stat(p)
        if (!here) return { errno: ERRNO.ENOENT }
        if (!here.dir) return { errno: ERRNO.ENOTDIR }
        const out: FuseDirEntry[] = [
          { name: '.', dir: true },
          { name: '..', dir: true },
        ]
        let marker: string | null = null
        for (;;) {
          const page: { entries: FsEntry[]; more: boolean } = ops.list(p, marker)
          for (const e of page.entries) if (listable(e.name)) out.push({ name: e.name, dir: e.dir })
          if (!page.more || page.entries.length === 0) break
          marker = page.entries[page.entries.length - 1].name
          if (out.length > listCap) break
        }
        return { errno: 0, entries: out }
      } catch (e) {
        return { errno: failed(e) }
      }
    },

    /** open: a file opened for reading is fine; anything that writes is EROFS; a folder is EISDIR (opendir is not served here). */
    open(fusePath: string, flags: number): { errno: number } {
      const r = look(fusePath)
      if (!r.entry) return { errno: r.errno }
      if (r.entry.dir) return { errno: ERRNO.EISDIR }
      if ((flags & O_ACCMODE) !== O_RDONLY) return { errno: ERRNO.EROFS }
      return { errno: 0 }
    },

    /** read: up to `size` bytes at `offset`, never past the end (0 bytes at or after it), asked of the CRM handler in parts of at most READ_PART. */
    read(fusePath: string, offset: number, size: number, known?: FsEntry): FuseRead {
      const p = toFsPath(fusePath)
      if (p === null) return { errno: ERRNO.ENOENT }
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 0) return { errno: ERRNO.EINVAL }
      try {
        const e = known ?? ops.stat(p)
        if (!e) return { errno: ERRNO.ENOENT }
        if (e.dir) return { errno: ERRNO.EISDIR }
        if (offset >= e.size || size === 0) return { errno: 0, data: new Uint8Array(0) }
        const want = Math.min(size, e.size - offset)
        const buf = new Uint8Array(want)
        let got = 0
        while (got < want) {
          const part = buf.subarray(got, got + Math.min(READ_PART, want - got))
          const n = ops.read(p, offset + got, part)
          if (n <= 0) break
          got += n
        }
        // a short read after some bytes is returned as it is (the kernel asks again); no bytes at all although the file is longer is an I/O error, never an empty file
        if (got === 0) return { errno: ERRNO.EIO }
        return { errno: 0, data: got === want ? buf : buf.subarray(0, got) }
      } catch (e) {
        return { errno: failed(e) }
      }
    },
  }
}
