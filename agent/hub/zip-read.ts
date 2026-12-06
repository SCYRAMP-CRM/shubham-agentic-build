import { crc32, inflateRawSync } from 'node:zlib'

// A small ZIP reader for the one job the Linux relay setup has: take two named files out of the sha256-pinned rustdesk-server release zip WITHOUT any tool (the Windows setup uses tar.exe; a Linux PC
// may not have unzip or bsdtar). It reads the central directory, checks every size and CRC-32 it reads, and refuses what a release zip does not need: zip64, encryption, more than one disk, a name that
// is absolute, holds "..", a backslash or a NUL, a name that appears twice, a method other than stored / deflate, or an entry bigger than the cap. The zip itself is already pinned by size and sha256
// before this runs; these checks are a second wall, not the first.

export class ZipError extends Error {}

export interface ZipEntry {
  name: string
  method: number
  flags: number
  crc: number
  compressedSize: number
  size: number
  /** Where this entry's local header starts. */
  offset: number
}

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

/** An entry larger than this is refused before anything is inflated (the real hbbs is 9.7 MB). */
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024

/** A zip entry name we are willing to look at: relative, forward slashes, no "..", no NUL, no empty parts but the trailing slash of a folder. */
export function safeEntryName(name: string): boolean {
  if (name === '' || name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false
  return name
    .replace(/\/$/, '')
    .split('/')
    .every(part => part !== '' && part !== '.' && part !== '..')
}

/** All entries of the zip, from its central directory. */
export function listZip(buf: Buffer): ZipEntry[] {
  // The end-of-central-directory record is within the last 22 + 65535 bytes.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new ZipError('not a zip file (no end-of-central-directory record)')
  const disk = buf.readUInt16LE(eocd + 4)
  const cdDisk = buf.readUInt16LE(eocd + 6)
  const onThisDisk = buf.readUInt16LE(eocd + 8)
  const total = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (disk !== 0 || cdDisk !== 0 || onThisDisk !== total) throw new ZipError('a zip in several parts is not supported')
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError('a zip64 file is not supported')
  if (cdOffset + cdSize > eocd) throw new ZipError('the central directory is outside the file')

  const entries: ZipEntry[] = []
  const seen = new Set<string>()
  let p = cdOffset
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new ZipError('the central directory is damaged')
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const crc = buf.readUInt32LE(p + 16)
    const compressedSize = buf.readUInt32LE(p + 20)
    const size = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const offset = buf.readUInt32LE(p + 42)
    if (p + 46 + nameLen > buf.length) throw new ZipError('the central directory is damaged')
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    if (compressedSize === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw new ZipError(`${name}: a zip64 entry is not supported`)
    if (!safeEntryName(name)) throw new ZipError(`refusing an entry with an unsafe name: ${JSON.stringify(name)}`)
    if (seen.has(name)) throw new ZipError(`the same name is in the zip twice: ${name}`)
    seen.add(name)
    entries.push({ name, method, flags, crc, compressedSize, size, offset })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/** The bytes of one entry, inflated and checked (size and CRC-32). */
export function readZipEntry(buf: Buffer, entry: ZipEntry): Buffer {
  if (entry.flags & 0x1) throw new ZipError(`${entry.name}: an encrypted entry is not supported`)
  if (entry.method !== 0 && entry.method !== 8) throw new ZipError(`${entry.name}: compression method ${entry.method} is not supported`)
  if (entry.size > MAX_ENTRY_BYTES) throw new ZipError(`${entry.name}: ${entry.size} bytes is more than the ${MAX_ENTRY_BYTES} allowed`)
  const p = entry.offset
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== LOCAL) throw new ZipError(`${entry.name}: its local header is damaged`)
  const nameLen = buf.readUInt16LE(p + 26)
  const extraLen = buf.readUInt16LE(p + 28)
  const start = p + 30 + nameLen + extraLen
  // The sizes come from the central directory (the local ones may sit after the data, in a data descriptor).
  const end = start + entry.compressedSize
  if (end > buf.length) throw new ZipError(`${entry.name}: the file ends inside it`)
  const stored = buf.subarray(start, end)
  let data: Buffer
  try {
    data = entry.method === 0 ? Buffer.from(stored) : inflateRawSync(stored, { maxOutputLength: entry.size + 1 })
  } catch (e) {
    throw new ZipError(`${entry.name}: it could not be unpacked (${e instanceof Error ? e.message : String(e)})`)
  }
  if (data.length !== entry.size) throw new ZipError(`${entry.name}: ${data.length} bytes after unpacking, the zip says ${entry.size}`)
  if ((crc32(data) >>> 0) !== entry.crc) throw new ZipError(`${entry.name}: its CRC-32 does not match`)
  return data
}
