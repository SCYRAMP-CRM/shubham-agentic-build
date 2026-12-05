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
}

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
  const reportEach = (what: string, r: Each) => {
    for (const f of r.failed) {
      // the worker's answer for a file written on this PC (ERROR_CLOUD_FILE_NOT_IN_SYNC): never freed, its changes stay
      if (f.hr === '0x80070179') o.error(f.rel, 'It was changed on this PC, so it was not freed: its changes stay here.')
      else o.error(f.rel, `${what} (Windows said ${f.hr}). It is tried again when the folder or the page asks.`)
    }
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
        if (!pins?.markOf(id, ancestors)) {
          if (!KEEPABLE.test(id)) {
            await o.call('setPin', { rel: c.rel, state: PIN.UNSPECIFIED, recurse: dir })
            o.note(`"${nameOf(c.rel)}" is one of the CRM's top folders and cannot be kept as a whole: keep the projects or files in it.`)
            continue
          }
          await pins?.pin(id, dir ? 'folder' : 'file')
        }
        reportEach('It could not be brought to this PC', await o.call<Each>('hydrate', { rel: c.rel }))
      } else {
        const own = pins ? explicit(pins) : new Set<string>()
        if (pins?.markOf(id, ancestors)?.via === 'folder' && !own.has(id)) {
          // kept through a folder above it: freeing it alone cannot be one state with that pin
          await o.call('setPin', { rel: c.rel, state: PIN.PINNED, recurse: dir })
          o.note(`"${nameOf(c.rel)}" stays on this PC because a folder above it is kept. Choose "Free up space" on that folder.`)
          continue
        }
        if (own.has(id)) await pins?.unpin(id)
        // a pin inside a freed folder goes too
        for (const inner of own) {
          const at = inner === id ? null : o.relOf(inner)
          if (at && under(at.rel, c.rel)) await pins?.unpin(inner)
        }
        reportEach('It could not be freed', await o.call<Each>('dehydrate', { rel: c.rel }))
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
      reportEach('It could not be brought to this PC', await o.call<Each>('hydrate', { rel: at.rel }))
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
    if (!pins) return
    for (const id of ids) {
      const at = o.relOf(id)
      const look = at ? o.lookup(at.rel) : null
      if (!at || !look || !pins.markOf(id, look.ancestors)) continue
      await o.call('setPin', { rel: at.rel, state: PIN.PINNED, recurse: at.dir })
      reportEach('It could not be brought to this PC', await o.call<Each>('hydrate', { rel: at.rel }))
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
