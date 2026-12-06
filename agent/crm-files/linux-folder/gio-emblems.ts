import { EMBLEMS, type LinuxMark } from './marks.ts'

// F-436 (Linux CRM Files folder), slice 1: the EMBLEM half of the marks, as PURE command lists for GIO's `gio set` (no Linux, no file manager, nothing is run here). Thunar and GNOME Files both draw the icon
// names found in the GIO attribute "metadata::emblems" of a file (a list of strings); this module only decides WHICH `gio` calls to make for a batch of marks, and makes none for a mark that has not changed.
//
// Facts that decide the shape (the spike's table has them as rows; the first two are from GIO's documentation, not yet tried on a FUSE path):
//   - `gio set -t stringv FILE metadata::emblems NAME...` sets the list; `gio set -t unset FILE metadata::emblems` removes it. One file per call: a folder of thousands would be thousands of processes, so the
//     caller only marks what has just been LISTED (a readdir the file manager asked for), never the whole tree, and the planner below never repeats a mark that is already set.
//   - gvfs keeps this metadata in the person's own ~/.local/share/gvfs-metadata, keyed by the file's path: it needs no root and nothing in the CRM changes.
//   - The emblem icons are ours ("crm-*", marks.ts); a later step puts them in ~/.local/share/icons.

export const EMBLEM_ATTRIBUTE = 'metadata::emblems'

/** `gio` arguments must start with an option or be a file: only an absolute path on one line is taken, so a name can never be read as an option. */
const assertPath = (path: string): void => {
  if (typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path)) throw new Error('an emblem is set on an absolute path on one line')
}

/** The arguments of `gio` that give `path` the emblem of `mark`; a mark with no emblem clears it. */
export function gioArgsFor(path: string, mark: LinuxMark): string[] {
  assertPath(path)
  const names = EMBLEMS[mark]
  if (!names || names.length === 0) return ['set', '-t', 'unset', path, EMBLEM_ATTRIBUTE]
  return ['set', '-t', 'stringv', path, EMBLEM_ATTRIBUTE, ...names]
}

/** The arguments of `gio` that take the emblem off `path` (turning the folder's marks off). */
export function gioClearArgs(path: string): string[] {
  assertPath(path)
  return ['set', '-t', 'unset', path, EMBLEM_ATTRIBUTE]
}

export interface MarkedPath {
  path: string
  mark: LinuxMark
}

/**
 * Remembers the mark last SET on each path and turns a batch into only the calls that change something. `plan` assumes its calls succeed (the caller runs them); `failed(path)` forgets a path so the next
 * batch tries it again. The memory is only in this process: a new run starts from nothing and sets every listed item once (a repeat of the same emblem is harmless).
 */
export function createEmblemPlanner(opt: { limit?: number } = {}) {
  const limit = opt.limit ?? 50_000
  const last = new Map<string, LinuxMark>()
  let skippedCount = 0
  return {
    plan(batch: readonly MarkedPath[]): string[][] {
      const calls: string[][] = []
      for (const { path, mark } of batch) {
        if (last.get(path) === mark) continue
        // E1 (Agent 14): one odd name (a CRM file name with a line break) must not cost the whole listing its emblems: it is skipped and counted, and nothing about it is remembered
        let args: string[]
        try {
          args = gioArgsFor(path, mark)
        } catch {
          skippedCount++
          continue
        }
        calls.push(args)
        // a Map keeps insertion order: delete first so a path set again is the newest, then drop the oldest ones past the limit
        last.delete(path)
        last.set(path, mark)
      }
      while (last.size > limit) {
        const oldest = last.keys().next().value
        if (oldest === undefined) break
        last.delete(oldest)
      }
      return calls
    },
    /** A failed call, or a path removed or renamed in the CRM: forget it, so the next batch sets its mark again. */
    forget(path: string): void {
      last.delete(path)
    },
    /** How many items were skipped because their path cannot be given to gio (not absolute, a line break, a NUL). */
    get skipped(): number {
      return skippedCount
    },
    get size(): number {
      return last.size
    },
  }
}
