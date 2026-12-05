import path from 'node:path'
import { CrmFilesError } from './service.ts'
import { NT } from './winfsp-ops.ts'

// F-423 (Shubham, 5 Dec 2026: Word, Excel and PowerPoint did not work on the drive): until now a read that failed left NOTHING in the agent's log: the worker answered a vague "unexpected network
// error" and the reason (Google's page instead of the file) was gone. This is the one line the drive writes when a question it was asked fails: what it answered, what kind of failure, which way the
// bytes were being read, and the kind and size of the file. Said once a minute per file and question, in a bounded table (256 entries). It never holds a token, a Drive id, a session address, a
// link, or a file's name beyond its extension; free text of an error (which may hold a path) is not copied: only its class and its fixed code words.

export type FailedOp = 'stat' | 'list' | 'read'

/** What is known where a question failed (filled in as the question gets further). */
export interface FailContext {
  /** The name of the file asked about: only its extension is ever written. */
  name: string
  /** Its size as the CRM says (null = not known yet). */
  size: number | null
  /** Where the bytes came from when it failed, when the service did not say: 'lookup' (finding the file), 'staging' (a file being written), 'spool' (a save waiting to go up), 'service'. */
  where: string
}

const NT_NAMES = new Map<number, string>(Object.entries(NT).map(([k, v]) => [v as number, k]))

/** "0xC00000C4 UNEXPECTED_NETWORK_ERROR". */
export const ntWords = (n: number): string => `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, '0')} ${NT_NAMES.get(n) ?? 'UNKNOWN'}`

/** The extension of a name for the log: ".xlsx", or "(none)"; never more than that. */
export function extOf(name: string): string {
  const e = path.extname(name).toLowerCase()
  return /^\.[a-z0-9]{1,8}$/.test(e) ? e : '(none)'
}

/** The status a read is answered with for a reason we KNOW, or null (then it is what it always was: a network error). */
export function readStatusOf(e: unknown): number | null {
  if (!(e instanceof CrmFilesError)) return null
  if (e.kind === 'google-page' || e.kind === 'scan-page') return NT.FILE_IS_OFFLINE
  if (e.kind === 'harmful' || e.code === 'forbidden') return NT.ACCESS_DENIED
  if (e.code === 'notfound') return NT.OBJECT_NAME_NOT_FOUND
  return null
}

const word = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : null)

/** The kind of a failure in fixed words: "CrmFilesError code=failed status=502 kind=google-page crm=200 google=403/fileNotDownloadable api=403 fileNotDownloadable". */
export function failureWords(e: unknown): string {
  if (e instanceof CrmFilesError) {
    const bits = [`CrmFilesError code=${word(e.code) ?? '?'} status=${e.status}`]
    if (e.kind) bits.push(`kind=${e.kind}`)
    if (typeof e.crm === 'number') bits.push(`crm-http=${e.crm}`)
    if (e.upstream) bits.push(`google=${e.upstream.status}${word(e.upstream.reason) ? `/${word(e.upstream.reason)}` : ''}`)
    if (e.api && /^[0-9]{3}( [A-Za-z_]{1,64})?$|^no Drive token$/.test(e.api)) bits.push(`api="${e.api}"`)
    return bits.join(' ')
  }
  const name = e instanceof Error ? (word(e.name) ?? 'Error') : typeof e
  const code = (e as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && /^E[A-Z]{2,12}$/.test(code) ? `${name} ${code}` : name
}

export interface FailureLog {
  /** Writes the one line for a failed question (unless it wrote one for this file and question less than a minute ago). Returns true when it wrote. */
  note(op: FailedOp, key: string, nt: number, e: unknown, ctx: FailContext): boolean
}

export function createFailureLog(log: { warn(m: string): void } | undefined, o: { now?: () => number; everyMs?: number; maxKeys?: number } = {}): FailureLog {
  const now = o.now ?? Date.now
  const every = o.everyMs ?? 60_000
  const most = o.maxKeys ?? 256
  const said = new Map<string, number>() // insertion order = age
  return {
    note(op, key, nt, e, ctx) {
      if (!log) return false
      const k = `${op}|${key.toLowerCase()}`
      const t = now()
      const before = said.get(k)
      if (before !== undefined && t - before < every) return false
      said.delete(k)
      said.set(k, t)
      while (said.size > most) said.delete(said.keys().next().value as string)
      const way = e instanceof CrmFilesError && e.route ? e.route : ctx.where
      const size = ctx.size === null || !Number.isFinite(ctx.size) ? 'unknown' : String(ctx.size)
      log.warn(`crm drive: ${op} failed, answered ${ntWords(nt)}: ${failureWords(e)}; way ${way}; file ${extOf(ctx.name)} size ${size}`)
      return true
    },
  }
}
