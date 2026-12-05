import path from 'node:path'
import { isProgramTempName, isSideName } from './dav-crm.ts'
import { extOf, ntWords } from './read-failures.ts'

// F-423 (Shubham, 5 Dec 2026): when a program saves into the drive (Word, Excel and PowerPoint save by writing a temporary file, renaming the original away, renaming the temporary file to the
// original's name and deleting the old one), WHICH of those calls the drive refuses decides whether the save works, and nothing in the agent's log said what was asked. This is the switch that
// says it: OFF unless crm-drive.json has "trace": true (read when the drive starts), and then ONE line per change the program asks the drive to make: the call, what it is about in the drive's own
// classes, the status it was answered and how long it took. Bounded: at most 300 lines a minute and 3000 in all, then one line says it stopped. Never a file's name (only its extension and the class:
// "doc" = a CRM file, "side" = a name programs make beside a document, "8hex" = an extension-less temporary name), never a token, a Drive id or a link. (`names` is for tests and the scratch rig only.)

export type TraceName = 'doc' | 'side' | '8hex'

/** What a name is to the drive: a program's side file (kept on this PC only), an extension-less 8-hex temporary name (Excel's), or a document. */
export function classOf(name: string): TraceName {
  if (isProgramTempName(name)) return '8hex' // not a side name (a real file can be called that): told apart here because Excel's temporary names are worth seeing as such
  if (isSideName(name)) return 'side'
  return 'doc'
}

/** "doc .xlsx" for a path's last part; with `names` the name itself too (tests and the scratch rig). */
export function whatOf(p: string, names = false): string {
  const name = p.split(/[\\/]/).filter(Boolean).pop() ?? ''
  return `${classOf(name)} ${extOf(name)}${names ? ` "${path.basename(name)}"` : ''}`
}

export interface DriveTrace {
  /** One line for a change the drive was asked to make. */
  note(call: string, what: string, answered: number | null, ms: number): void
}

export function createDriveTrace(log: { info(m: string): void }, o: { now?: () => number; perMinute?: number; total?: number } = {}): DriveTrace {
  const now = o.now ?? Date.now
  const perMinute = o.perMinute ?? 300
  const total = o.total ?? 3000
  let said = 0
  let windowStart = now()
  let inWindow = 0
  let stopped = false
  return {
    note(call, what, answered, ms) {
      if (stopped) return
      const t = now()
      if (t - windowStart >= 60_000) {
        windowStart = t
        inWindow = 0
      }
      if (said >= total) {
        stopped = true
        log.info(`crm drive trace: stopped after ${total} lines (the limit); switch it off in crm-drive.json`)
        return
      }
      if (inWindow >= perMinute) return
      inWindow++
      said++
      log.info(`crm drive trace: ${call} ${what} -> ${answered === null ? 'done' : ntWords(answered)} ${Math.max(0, Math.round(ms))} ms`)
    },
  }
}
