import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { writeAtomic } from '../config.ts'

// F-451 step 1 (Shubham, 7 Dec 2026: "effiecient drive is what we requrie"): the CRM files service kept everything it knew of the CRM in MEMORY only, so a restart (or a CRM that did not answer) left it with
// nothing: every open waited for the whole-organisation list (three calls, 20 s each when the CRM hangs) and a start was dead until that list came (V4, 7 Dec: a 2 KB open blocked over 90 s). This is the small
// file that keeps what the service last learned (the list, the folder lists, what is known of the person's rights), written after each list that came from the CRM and read at the next start, so a start and an
// open have something to go on at once while the fresh list is fetched behind. It is only a COPY: the service decides what may be served from it (service.ts: reads and listings, never the folder's passes, never
// anything after a change made here). No token and no password is ever put in it; it holds what the list holds: names, ids, sizes, times and the Drive links of the files as the CRM lists them (the open data the
// service needs to read a file), in the agent's own state folder like the sizes file next to it. Written atomically, debounced, never twice with the same content (the caller sorts what it gives, so a list that comes
// in another order is the same content).

export const META_VERSION = 1

export interface MetaFile {
  /** When the CRM said what is in `body` (ms): the time of the list, not of the writing. */
  at: number
  savedAt: number
  body: unknown
}

export interface MetaStore {
  /** The file as it is, or null (no file, unreadable, damaged, another version). Never throws. */
  read(): Promise<MetaFile | null>
  /** Keeps what `build()` says soon (the call is made when the timer fires, so the latest state is written once); a content that is what was written last is not written again; null = nothing to keep now. */
  save(build: () => { at: number; body: unknown } | null): void
  /** Writes what is waiting, now. */
  flush(): void
  /** Forgets what is waiting (the timer) without writing. */
  close(): void
  /** How many times the file was written (tests, the log). */
  writes(): number
}

export function createMetaStore(o: { file: string; delayMs?: number; now?: () => number; log?: { warn(m: string): void }; /** One line per write (size in KB), for the speed log: it shows churn on a real PC. */ note?: (line: string) => void }): MetaStore {
  const now = o.now ?? Date.now
  const delay = o.delayMs ?? 2_000
  let timer: ReturnType<typeof setTimeout> | null = null
  let pending: (() => { at: number; body: unknown } | null) | null = null
  let lastDigest = ''
  let written = 0
  const write = () => {
    if (timer) clearTimeout(timer)
    timer = null
    const build = pending
    pending = null
    if (!build) return
    try {
      const made = build()
      if (!made) return
      const bodyText = JSON.stringify(made.body)
      const digest = createHash('sha1').update(bodyText).digest('hex')
      if (digest === lastDigest) return
      const text = `{"v":${META_VERSION},"at":${Math.round(made.at)},"savedAt":${Math.round(now())},"body":${bodyText}}`
      // 0o600: the copy holds the names and Drive links of every file the person may see; on Linux the default mode would make it readable by the group (the Lead's hardening, 7 Dec).
      writeAtomic(o.file, text, 0o600)
      o.note?.(`crm copy: written ${Math.round(text.length / 1024)} KB (write ${written + 1})`)
      lastDigest = digest
      written++
    } catch (e) {
      o.log?.warn(`crm files: the copy of the CRM's list could not be kept (${e instanceof Error ? e.message : String(e)})`)
    }
  }
  return {
    async read() {
      try {
        const j = JSON.parse(await readFile(o.file, 'utf8')) as Partial<MetaFile> & { v?: unknown }
        if (j.v !== META_VERSION || typeof j.at !== 'number' || !Number.isFinite(j.at) || typeof j.savedAt !== 'number' || j.body === undefined) return null
        return { at: j.at, savedAt: j.savedAt, body: j.body }
      } catch {
        return null
      }
    },
    save(build) {
      pending = build
      if (timer) return
      timer = setTimeout(write, delay)
      timer.unref?.()
    },
    flush: write,
    close() {
      if (timer) clearTimeout(timer)
      timer = null
      pending = null
    },
    writes: () => written,
  }
}
