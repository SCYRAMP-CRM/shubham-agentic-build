import type { CrmPinMark } from '../../../shared/crm-files.ts'
import { KEEPABLE, WINDOWS_KEPT } from '../cloud-folder/pins.ts'
import type { PinsHost } from '../pins-host.ts'
import { actionsFor, MARK_WORDS, markOf, type LinuxMark, type MarkFacts } from './marks.ts'

// F-436 (Linux CRM Files folder), slice 1: the MARKS SERVICE: the one place that answers, for a path in the folder, "what mark does it have" and does the two right-click actions "Keep on this device" and
// "Stop keeping on this device". It joins three things that already exist and does none of their work: where a FUSE path is in the CRM (`resolve`), what the offline store (pins-host.ts, offline-pins.ts) knows about that
// node, and the pure rules of marks.ts. The two file-manager adapters (Thunar actions, GNOME Files) call this through a local call and only DRAW what it says; they decide nothing. Dormant: nothing imports it
// yet; every dependency is passed in, so a test on any OS uses plain fakes.
//
// What the store can and cannot say today (said once, here):
//   - It knows which nodes are kept (explicitly, or because a folder above is kept) and whether a kept FILE's bytes are here. So: not kept = "cloud"; kept and here = "kept"; kept and not here yet = "coming".
//   - It does not say which unpinned files merely have a cached copy (a read cache), nor which one kept item is stuck: `cached(id)` and `failed(id)` are optional probes for the wiring step, and without them
//     "local" and "failed" are simply never answered (nothing wrong is shown instead).
//   - It has no call that drops one cached copy, so "Stop keeping" works on what is KEPT (it stops keeping it and the engine frees the room by its own rules), not on a read-cache copy: that answers in plain words.
//   - A folder is "kept" when it is kept and nothing is queued to download, "coming" while downloads are queued (the store's counts are global, so this is as exact as it can be today).

/** Where a path is in the CRM: its node id, whether it is a folder, and the ids of the folders above it (its parent first). */
export interface Resolved {
  id: string
  dir: boolean
  ancestors: readonly string[]
}

export interface MarksDeps {
  /** The CRM node of a FUSE path ("/projects/Alpha/a.txt"), or null when there is none. */
  resolve(fusePath: string): Promise<Resolved | null>
  /** The offline store (pins-host.ts), or null when this agent keeps no offline copies. A getter: the store is made after the service. */
  pins: (() => Pick<PinsHost, 'markOf' | 'pin' | 'unpin' | 'view'> | null) | null
  /** The ignore rules skip this path (driveignore.ts): it is never kept or downloaded. May be asked of the rules asynchronously (they read a .driveignore): it gets the node it resolved to. Left out: nothing is ignored. */
  ignored?: (fusePath: string, at: Resolved) => boolean | Promise<boolean>
  /** A finished copy of this (unkept) file is on this PC. Left out: "local" is never answered. */
  cached?: (id: string) => boolean
  /** This kept item cannot come (no room, no size, failed again and again). Left out: "failed" is never answered. */
  failed?: (id: string) => boolean
  /** How long Keep / Stop keeping wait for the offline store before answering at once (default 1.5 s): the store's pin and unpin end with a look at the whole tree, which can take about 40 s on a big CRM. */
  settleMs?: number
  /** Where something that finished badly AFTER the answer was given is told. */
  log?: (line: string) => void
}

export type MarkAnswer = { ok: true; mark: LinuxMark } | { ok: false; reason: string }
export type ActionAnswer = { ok: true; mark: LinuxMark; note?: string } | { ok: false; reason: string; mark?: LinuxMark }

export const MARK_REASONS = {
  notFound: 'That item is not in the CRM files.',
  pinsOff: 'Keeping files on this device is not available right now.',
  alreadyKept: 'It is already kept on this device.',
  keptByFolder: 'It is kept because its folder is kept. Stop keeping the folder instead.',
  nothingToFree: 'Nothing of it is kept on this device, so there is nothing to stop keeping.',
  innerStay: 'Things you kept separately inside it stay kept.',
  localCopy: 'This copy is here only because it was opened. The app removes it by itself when room is needed.',
  /** The same words as the Windows folder and the Keep on this PC page use for what cannot be kept. */
  topFolder: "This is one of the CRM's top folders and cannot be kept as a whole: keep the projects or files in it.",
  onlyThese: 'Only a file, a folder or a project can be kept on this device.',
  personal: 'Personal files in Users cannot be kept from this folder yet.',
} as const

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0].slice(0, 120)

export function createMarksService(d: MarksDeps) {
  const store = () => d.pins?.() ?? null
  const settleMs = d.settleMs ?? 1_500

  /**
   * S1 (Agent 14's second read): the store's pin and unpin end with a refresh of the whole tree (about 40 s on a big CRM: cloud-folder/pins.ts lets it run behind). So the answer is NOT held for it: the call is raced
   * against settleMs, and if it is still going the answer is given now (the keep itself is already recorded by then) and a failure that comes later is only logged, as on the Windows side.
   */
  async function settle(p: Promise<unknown>, what: string): Promise<{ state: 'done' } | { state: 'later' } | { state: 'failed'; error: unknown }> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const later = new Promise<{ state: 'later' }>(resolve => {
      timer = setTimeout(() => resolve({ state: 'later' }), settleMs)
      timer.unref?.()
    })
    const done = p.then(
      () => ({ state: 'done' as const }),
      (error: unknown) => ({ state: 'failed' as const, error }),
    )
    const r = await Promise.race([done, later])
    clearTimeout(timer)
    if (r.state === 'later') void done.then(x => x.state === 'failed' && d.log?.(`${what} did not finish: ${reasonOf(x.error)}`))
    return r
  }

  /** The facts of one item and what it resolved to. */
  async function look(fusePath: string): Promise<{ at: Resolved; pm: CrmPinMark | null; facts: MarkFacts } | null> {
    const at = await d.resolve(fusePath)
    if (!at) return null
    const s = store()
    const pm = s ? s.markOf(at.id, at.ancestors) : null
    // A kept file is "here" when the store says its bytes are (ready); a kept folder is "here" when nothing is queued. An unkept file may still have a read-cache copy (the probe).
    const cached = pm ? (at.dir ? (s?.view().status.queued ?? 0) === 0 : pm.ready) : !at.dir && (d.cached?.(at.id) ?? false)
    const failed = pm !== null && !cached && (d.failed?.(at.id) ?? false)
    return { at, pm, facts: { ignored: (await d.ignored?.(fusePath, at)) ?? false, pinned: pm !== null, cached, failed } }
  }

  /** The mark of one path, or why it has none. */
  async function mark(fusePath: string): Promise<MarkAnswer> {
    try {
      const l = await look(fusePath)
      return l ? { ok: true, mark: markOf(l.facts) } : { ok: false, reason: MARK_REASONS.notFound }
    } catch (e) {
      return { ok: false, reason: `Could not look it up (${reasonOf(e)}).` }
    }
  }

  /** The mark after an action, looked up again (a kept file whose bytes were already here is "kept" at once, not "coming"). */
  async function after(fusePath: string, fallback: LinuxMark): Promise<LinuxMark> {
    const r = await mark(fusePath)
    return r.ok ? r.mark : fallback
  }

  return {
    mark,

    /** The marks of many paths (a folder that was just listed): the ones that have a mark, in order; paths that are not in the CRM, or that fail, are left out. */
    async marks(fusePaths: readonly string[]): Promise<Array<{ path: string; mark: LinuxMark }>> {
      const out: Array<{ path: string; mark: LinuxMark }> = []
      for (const path of fusePaths) {
        const r = await mark(path)
        if (r.ok) out.push({ path, mark: r.mark })
      }
      return out
    },

    /** "Keep on this device". */
    async keep(fusePath: string): Promise<ActionAnswer> {
      try {
        const l = await look(fusePath)
        if (!l) return { ok: false, reason: MARK_REASONS.notFound }
        const now = markOf(l.facts)
        if (now === 'ignored') return { ok: false, reason: MARK_WORDS.ignored, mark: now }
        // the SAME rule as the pins route and the Windows folder (KEEPABLE: file, project, a project's folder): anything else would be a record that never downloads and reads "coming" for ever
        if (!KEEPABLE.test(l.at.id)) return { ok: false, reason: WINDOWS_KEPT.test(l.at.id) ? MARK_REASONS.personal : l.at.dir ? MARK_REASONS.topFolder : MARK_REASONS.onlyThese, mark: now }
        if (!actionsFor(now).keep) return { ok: false, reason: MARK_REASONS.alreadyKept, mark: now }
        const s = store()
        if (!s) return { ok: false, reason: MARK_REASONS.pinsOff, mark: now }
        const r = await settle(s.pin(l.at.id, l.at.dir ? 'folder' : 'file'), 'keep')
        if (r.state === 'failed') return { ok: false, reason: `Could not keep it (${reasonOf(r.error)}).` }
        return { ok: true, mark: r.state === 'later' ? 'coming' : await after(fusePath, 'coming') }
      } catch (e) {
        return { ok: false, reason: `Could not keep it (${reasonOf(e)}).` }
      }
    },

    /** "Stop keeping on this device" (the op is still called free): stops keeping what was KEPT; the store frees the room by its own rules. A folder's own keep goes; what was kept separately inside it stays kept (said in the answer). */
    async free(fusePath: string): Promise<ActionAnswer> {
      try {
        const l = await look(fusePath)
        if (!l) return { ok: false, reason: MARK_REASONS.notFound }
        const now = markOf(l.facts)
        if (now === 'ignored') return { ok: false, reason: MARK_WORDS.ignored, mark: now }
        if (now === 'cloud') return { ok: false, reason: MARK_REASONS.nothingToFree, mark: now }
        if (l.pm === null) return { ok: false, reason: MARK_REASONS.localCopy, mark: now }
        if (l.pm.via !== 'self') return { ok: false, reason: MARK_REASONS.keptByFolder, mark: now }
        const s = store()
        if (!s) return { ok: false, reason: MARK_REASONS.pinsOff, mark: now }
        const r = await settle(s.unpin(l.at.id), 'stop keeping')
        if (r.state === 'failed') return { ok: false, reason: `Could not stop keeping it (${reasonOf(r.error)}).` }
        const mark: LinuxMark = r.state === 'later' ? 'cloud' : await after(fusePath, 'cloud')
        return l.at.dir ? { ok: true, mark, note: MARK_REASONS.innerStay } : { ok: true, mark }
      } catch (e) {
        return { ok: false, reason: `Could not stop keeping it (${reasonOf(e)}).` }
      }
    },
  }
}
