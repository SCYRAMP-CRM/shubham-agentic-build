// F-436 (Linux CRM Files folder), slice 1: the PURE half of the FUSE adapter, part 1: the bytes of a `struct stat` that libfuse3's getattr must fill, for the two CPUs we serve.
// No koffi and no Linux here, so a test on any OS can check every offset. The koffi half (fuse-native.ts) writes these bytes into the pointer FUSE gives it.
//
// The layouts are the kernel's, which glibc uses unchanged on these two CPUs (asm/stat.h on x86_64, asm-generic/stat.h on aarch64):
//   x86_64 (144 bytes): st_dev@0(8) st_ino@8(8) st_nlink@16(8) st_mode@24(4) st_uid@28(4) st_gid@32(4) pad@36(4) st_rdev@40(8) st_size@48(8) st_blksize@56(8) st_blocks@64(8)
//                       st_atim@72(16) st_mtim@88(16) st_ctim@104(16) unused@120(24)
//   aarch64 (128 bytes): st_dev@0(8) st_ino@8(8) st_mode@16(4) st_nlink@20(4) st_uid@24(4) st_gid@28(4) st_rdev@32(8) pad@40(8) st_size@48(8) st_blksize@56(4) pad@60(4) st_blocks@64(8)
//                       st_atim@72(16) st_mtim@88(16) st_ctim@104(16) unused@120(8)
// Each time is { tv_sec: int64, tv_nsec: int64 }. Any other CPU is refused (statLayoutFor returns null): the folder says so instead of guessing.

export type StatArch = 'x64' | 'arm64'

export interface StatLayout {
  bytes: number
  nlink: { at: number; size: 4 | 8 }
  mode: number
  uid: number
  gid: number
  size: number
  blksize: { at: number; size: 4 | 8 }
  blocks: number
  atim: number
  mtim: number
  ctim: number
}

export const STAT_LAYOUTS: Record<StatArch, StatLayout> = {
  x64: { bytes: 144, nlink: { at: 16, size: 8 }, mode: 24, uid: 28, gid: 32, size: 48, blksize: { at: 56, size: 8 }, blocks: 64, atim: 72, mtim: 88, ctim: 104 },
  arm64: { bytes: 128, nlink: { at: 20, size: 4 }, mode: 16, uid: 24, gid: 28, size: 48, blksize: { at: 56, size: 4 }, blocks: 64, atim: 72, mtim: 88, ctim: 104 },
}

/** The layout for node's process.arch, or null for a CPU we do not serve. */
export function statLayoutFor(arch: string): { arch: StatArch; layout: StatLayout } | null {
  if (arch === 'x64') return { arch: 'x64', layout: STAT_LAYOUTS.x64 }
  if (arch === 'arm64') return { arch: 'arm64', layout: STAT_LAYOUTS.arm64 }
  return null
}

/** mode bits: S_IFDIR and S_IFREG. */
export const S_IFDIR = 0o040000
export const S_IFREG = 0o100000

export interface StatFields {
  dir: boolean
  /** Bytes (a folder says 4096). */
  size: number
  /** Milliseconds since 1970; 0 = unknown (then `fallbackMs`). */
  mtimeMs: number
  ctimeMs: number
  uid: number
  gid: number
  /** The permission bits (a folder 0o555 and a file 0o444 while the folder is read-only). */
  perm: number
}

const FOLDER_BYTES = 4096

/** Writes the stat for `f` into `into` (at least layout.bytes long; everything else is zeroed). */
export function writeStat(into: Uint8Array, layout: StatLayout, f: StatFields, fallbackMs = Date.now()): void {
  if (into.length < layout.bytes) throw new Error(`a struct stat needs ${layout.bytes} bytes, got ${into.length}`)
  into.fill(0, 0, layout.bytes)
  const dv = new DataView(into.buffer, into.byteOffset, layout.bytes)
  const put = (at: number, size: 4 | 8, v: number) => (size === 8 ? dv.setBigUint64(at, BigInt(v), true) : dv.setUint32(at, v, true))
  const size = f.dir ? FOLDER_BYTES : Math.max(0, Math.floor(f.size))
  put(layout.nlink.at, layout.nlink.size, f.dir ? 2 : 1)
  dv.setUint32(layout.mode, (f.dir ? S_IFDIR : S_IFREG) | (f.perm & 0o7777), true)
  dv.setUint32(layout.uid, f.uid >>> 0, true)
  dv.setUint32(layout.gid, f.gid >>> 0, true)
  dv.setBigInt64(layout.size, BigInt(size), true)
  put(layout.blksize.at, layout.blksize.size, 4096)
  dv.setBigInt64(layout.blocks, BigInt(Math.ceil(size / 512)), true)
  const time = (at: number, ms: number) => {
    const t = ms > 0 ? Math.floor(ms) : fallbackMs
    dv.setBigInt64(at, BigInt(Math.floor(t / 1000)), true)
    dv.setBigInt64(at + 8, BigInt((t % 1000) * 1_000_000), true)
  }
  const written = f.mtimeMs || f.ctimeMs
  time(layout.atim, written)
  time(layout.mtim, written)
  time(layout.ctim, f.ctimeMs || f.mtimeMs)
}
