import type { PinsHost } from '../pins-host.ts'
import { PIN } from './codes.ts'
import type { PinChange } from './protocol.ts'

// F-420 phase 1: ONE pin state. Windows' own right-click "Always keep on this device" and "Free up space" on a file or folder of the cloud folder, and the app's "Keep on this PC" (pins-host.ts:
// the /drive page's pins, the In-app drive's kept copies), are the same thing:
//   - Windows' "Always keep" (the shell marks it PINNED and does nothing else) -> a "Keep on this PC" pin of that file or folder, and the agent brings its bytes into the folder.
//   - Windows' "Free up space" (UNPINNED) -> the pin goes (and any pin inside a freed folder), and the agent frees the bytes (Windows only marks them).
//   - A pin made or removed on the page -> the folder follows: PINNED and its bytes brought here, or back to neither (the bytes stay until Windows or the person frees them).
// What cannot be one state is refused in plain words and Windows' mark is put back: a top folder of the CRM (a category) cannot be kept as a whole (keep its projects), and a file inside a
// kept folder cannot be freed alone (free the folder). Phase 1 note: a kept file is stored twice on this PC, the pins' own copy and the folder's copy.

/** What "Keep on this PC" can keep (the pins route's rule): a file, a project, a project's folder. */
export const KEEPABLE = /^(file|proj|grp):/
/**
 * F-426: what is kept on this PC by WINDOWS alone: the Users folder's own items (a person's folder, a personal folder or file). The Keep on this PC page does not list personal files, so nothing is
 * noted there: Windows' "Always keep on this device" is kept as it is and the bytes are brought (a new file in such a kept folder is kept too); the status says so. The "Users" folder itself is a top folder.
 */
export const WINDOWS_KEPT = /^(?:ufile|ugrp):|^usr:(?!root$)/
export const USERS_KEPT_NOTE = 'Personal files in Users are kept on this PC by Windows alone ("Always keep on this device"): the Keep on this PC page does not list them.'

export interface PinSyncOptions {
  pins: () => PinsHost | null
  /** The placed file or folder at a path of the folder, with its folders' ids (its parent first); null for anything the agent did not place (the person's own). */
  lookup(rel: string): { id: string; dir: boolean; ancestors: string[] } | null
  /** Where a CRM id is in the folder; null when it is not placed (no size yet, over the limit). */
  relOf(id: string): { rel: string; dir: boolean } | null
  /** The worker's calls (setPin, hydrate, dehydrate). */
  call<T>(op: string, args: unknown): Promise<T>
  note(text: string): void
  error(name: string, why: string): void
  /** F-420 keep fix: a kept file whose bytes Windows did not get (its path, Windows' answer). */
  notBrought?(rel: string, hr: string): void
  /**
   * F-420 keep fix 2 (K1, K2): brings the bytes of everything under `rel` here OUTSIDE the one-at-a-time chain of pin changes (a big or slow download never holds a new "Always keep" up), never
   * twice at once for the same bytes, a slow one kept as "bringing" (host.ts `bring`). Left out: the worker's hydrate is asked directly, still outside the chain.
   */
  bring?(rel: string): void
  /** F-420 keep fix 2: the downloads going on at, above or inside this path (a free waits for them to end, outside the chain). */
  bringingAt?(rel: string): Promise<void>[]
  /** F-426: a folder above this path is kept by Windows alone (WINDOWS_KEPT: "Always keep on this device" on a folder of Users), so a new placeholder in it is kept too. */
  keptByWindows?(rel: string): boolean
}

/** The words for a kept file whose bytes Windows did not get. */
export const notBroughtWords = (hr: string) => `It could not be brought to this PC (Windows said ${hr}). It is tried again when the folder or the page asks.`

type Each = { done: number; failed: { rel: string; hr: string }[] }

const under = (rel: string, folder: string) => rel.toLowerCase().startsWith(`${folder.toLowerCase()}\\`)
const nameOf = (rel: string) => rel.slice(rel.lastIndexOf('\\') + 1)

export function createPinSync(o: PinSyncOptions) {
  /** The page's pins as the folder last followed them (null: not yet: the first look applies them all). */
  let followed: Set<string> | null = null
  let busy: Promise<void> = Promise.resolve()
  /** One change at a time, in the order they came. */
  const serial = (fn: () => Promise<void>): Promise<void> => {
    const run = busy.then(fn, fn)
    busy = run.catch(() => undefined)
    return run
  }
  const explicit = (p: PinsHost) => new Set(p.view().pins.map(x => x.id))
  const reportEach = (what: string, r: Each, keeping = false) => {
    for (const f of r.failed) {
      // the worker's answer for a file written on this PC (ERROR_CLOUD_FILE_NOT_IN_SYNC): never freed, its changes stay
      if (f.hr === '0x80070179') o.error(f.rel, 'It was changed on this PC, so it was not freed: its changes stay here.')
      else o.error(f.rel, `${what} (Windows said ${f.hr}). It is tried again when the folder or the page asks.`)
      // F-420 keep fix: a kept file whose bytes did not come is told to the host (the status says why; it is tried again later)
      if (keeping) o.notBrought?.(f.rel, f.hr)
    }
  }
  /**
   * F-420 keep fix: the page's own bookkeeping of a pin ("Keep on this PC": its mark, its own copy, a look at the CRM's whole tree, about 40 s on the Server's CRM) is NOT waited for before the
   * file itself is brought here: a 6 KB file stayed "syncing" for 40 s after "Always keep on this device". The mark is made at once (the pins engine notes it before its first wait), the
   * rest goes on behind; a failure of it is said.
   */
  const behind = (what: string, p: Promise<unknown> | undefined) => void p?.catch(e => o.error('(keep on this PC)', `${what} (${e instanceof Error ? e.message : String(e)}). The folder's file is not affected.`))
  /** F-420 keep fix 2 (K1, K2): the bytes are asked for, never waited for here (see PinSyncOptions.bring). */
  const bring = (rel: string): void => {
    if (o.bring) return o.bring(rel)
    void o.call<Each>('hydrate', { rel }).then(
      r => reportEach('It could not be brought to this PC', r, true),
      e => o.error(rel, `It could not be brought to this PC (${e instanceof Error ? e.message : String(e)}). It is tried again when the folder or the page asks.`),
    )
  }

  async function fromWindows(changes: PinChange[]): Promise<void> {
    // No Keep on this PC here (an agent without it): Windows' keep and free still bring and free the bytes; only the pin itself is not kept.
    const pins = o.pins()
    const list = changes
      .map(c => ({ ...c, at: o.lookup(c.rel) }))
      .filter((c): c is PinChange & { at: NonNullable<ReturnType<PinSyncOptions['lookup']>> } => c.at !== null && c.pin !== 'none')
      .sort((a, b) => a.rel.length - b.rel.length)
    const handled: PinChange[] = []
    for (const c of list) {
      // inside a folder that changed the same way in this very batch: that folder's change covers it (one pin, one download)
      if (handled.some(h => h.pin === c.pin && under(c.rel, h.rel))) continue
      const { id, dir, ancestors } = c.at
      if (c.pin === 'pinned') {
        // F-426: a personal item: Windows' mark stays, nothing is noted on the page (it does not list them), the bytes are brought
        if (WINDOWS_KEPT.test(id)) o.note(USERS_KEPT_NOTE)
        else if (!pins?.markOf(id, ancestors)) {
          if (!KEEPABLE.test(id)) {
            await o.call('setPin', { rel: c.rel, state: PIN.UNSPECIFIED, recurse: dir })
            o.note(`"${nameOf(c.rel)}" is one of the CRM's top folders and cannot be kept as a whole: keep the projects or files in it.`)
            continue
          }
          behind('The page could not note it as kept', pins?.pin(id, dir ? 'folder' : 'file'))
        }
        bring(c.rel)
      } else {
        const own = pins ? explicit(pins) : new Set<string>()
        if (pins?.markOf(id, ancestors)?.via === 'folder' && !own.has(id)) {
          // kept through a folder above it: freeing it alone cannot be one state with that pin
          await o.call('setPin', { rel: c.rel, state: PIN.PINNED, recurse: dir })
          o.note(`"${nameOf(c.rel)}" stays on this PC because a folder above it is kept. Choose "Free up space" on that folder.`)
          continue
        }
        if (own.has(id)) behind('The page could not note it as no longer kept', pins?.unpin(id))
        // a pin inside a freed folder goes too
        for (const inner of own) {
          const at = inner === id ? null : o.relOf(inner)
          if (at && under(at.rel, c.rel)) behind('The page could not note it as no longer kept', pins?.unpin(inner))
        }
        const free = async () => reportEach('It could not be freed', await o.call<Each>('dehydrate', { rel: c.rel }))
        // F-420 keep fix 2: a download of it (or of a folder above or inside it) still going: freed once that has ended, outside the chain (a new change is never held up by it)
        const waits = o.bringingAt?.(c.rel) ?? []
        if (waits.length) void Promise.all(waits).then(free).catch(e => o.error(c.rel, `It could not be freed (${e instanceof Error ? e.message : String(e)}). It is tried again when the folder or the page asks.`))
        else await free()
      }
      handled.push(c)
    }
    // what the page shows now is what the folder follows (so the next look at the page does not undo Windows' own mark)
    if (pins) followed = explicit(pins)
  }

  async function fromPage(): Promise<void> {
    const pins = o.pins()
    if (!pins) return
    const now = explicit(pins)
    const before = followed ?? new Set<string>()
    followed = now
    for (const id of now) {
      if (before.has(id)) continue
      const at = o.relOf(id)
      if (!at) continue
      await o.call('setPin', { rel: at.rel, state: PIN.PINNED, recurse: at.dir })
      bring(at.rel)
    }
    for (const id of before) {
      if (now.has(id)) continue
      const at = o.relOf(id)
      if (at) await o.call('setPin', { rel: at.rel, state: PIN.UNSPECIFIED, recurse: at.dir })
    }
  }

  /** New placeholders inside a kept folder are kept too (a new placeholder does not take its folder's pin by itself). */
  async function placed(ids: string[]): Promise<void> {
    const pins = o.pins()
    for (const id of ids) {
      const at = o.relOf(id)
      const look = at ? o.lookup(at.rel) : null
      if (!at || !look) continue
      // F-426: in a folder of Users kept by Windows alone, or (anything else) kept on the page
      const kept = WINDOWS_KEPT.test(id) ? o.keptByWindows?.(at.rel) === true : !!pins?.markOf(id, look.ancestors)
      if (!kept) continue
      await o.call('setPin', { rel: at.rel, state: PIN.PINNED, recurse: at.dir })
      bring(at.rel)
    }
  }

  return {
    windows: (changes: PinChange[]) => serial(() => fromWindows(changes)),
    page: () => serial(fromPage),
    placed: (ids: string[]) => serial(() => placed(ids)),
    /** Waits for what is going on (tests, a stop). */
    idle: () => serial(async () => undefined),
  }
}
