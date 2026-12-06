import { crc32, deflateRawSync } from 'node:zlib'

// TEST HELPER (no test of its own): builds a small zip in memory, so that the zip reader and the Linux setup can be tested on any OS without zip, tar or unzip. Not used by the agent.

export interface FixtureEntry {
  name: string
  data: Buffer | string
  /** 0 = stored, 8 = deflate (default). */
  method?: 0 | 8
  /** Flag bits (bit 0 = encrypted). */
  flags?: number
  /** Written wrong on purpose. */
  crc?: number
  /** Written wrong on purpose (the size the directory claims). */
  size?: number
  /** A data descriptor after the data and zero sizes in the local header, like many real zips. */
  descriptor?: boolean
}

const u16 = (n: number) => {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n)
  return b
}
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n >>> 0)
  return b
}

export function makeZip(entries: FixtureEntry[], opt: { zip64?: boolean; disks?: boolean } = {}): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data)
    const method = e.method ?? 8
    const body = method === 8 ? deflateRawSync(data) : data
    const crc = e.crc ?? crc32(data) >>> 0
    const size = e.size ?? data.length
    const name = Buffer.from(e.name)
    const flags = (e.flags ?? 0) | (e.descriptor ? 0x8 : 0)
    const local = Buffer.concat([u32(0x04034b50), u16(20), u16(flags), u16(method), u16(0), u16(0), u32(e.descriptor ? 0 : crc), u32(e.descriptor ? 0 : body.length), u32(e.descriptor ? 0 : size), u16(name.length), u16(0), name])
    const descriptor = e.descriptor ? Buffer.concat([u32(0x08074b50), u32(crc), u32(body.length), u32(size)]) : Buffer.alloc(0)
    parts.push(local, body, descriptor)
    central.push(Buffer.concat([u32(0x02014b50), u16(0x031e), u16(20), u16(flags), u16(method), u16(0), u16(0), u32(crc), u32(body.length), u32(opt.zip64 ? 0xffffffff : size), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0o100755 << 16), u32(offset), name]))
    offset += local.length + body.length + descriptor.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.concat([u32(0x06054b50), u16(opt.disks ? 1 : 0), u16(0), u16(entries.length), u16(entries.length), u32(cd.length), u32(offset), u16(0)])
  return Buffer.concat([...parts, cd, eocd])
}
