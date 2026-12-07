import type { Floor } from '../../shared/agentic.ts'
import { isPcControl } from './pc-control.ts'

// F-456 C (7 Dec 2026, hub load): controlPinnedPc(id) answered "which PC is this id pinned to" by copying every floor (structuredClone, 19% of the Server agent's main thread) and looking through PC
// Control's few floors. This is the same answer from an index: every id PC Control's floors name (the floor, its agents, each chat's session / Codex thread / OpenCode session, and those of the
// chat's earlier conversations) to the PC of the FIRST floor, in order, that names it. The ids are compared as index.ts sameControlId does: exactly, or, for two UUIDs, in any letter case.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** What two ids that mean the same share: a UUID in lower case, anything else as it is. */
export const pinKey = (id: string): string => (UUID_RE.test(id) ? id.toLowerCase() : id)

/** id (as pinKey) → the PC of the first PC Control floor that names it. Reads the rows, never changes them. */
export function buildPinIndex(rows: readonly Floor[]): Map<string, string> {
  const byId = new Map<string, string>()
  for (const f of rows) {
    if (!isPcControl(f)) continue
    const pc = f.targetPcId
    const add = (v: unknown) => {
      if (typeof v !== 'string') return
      const k = pinKey(v)
      if (!byId.has(k)) byId.set(k, pc)
    }
    add(f.id)
    for (const a of f.agents) {
      add(a.id)
      add(a.sessionId)
      add(a.codexThread)
      add(a.opencodeSession)
      for (const h of a.conversationHistory ?? []) {
        add(h.sessionId)
        add(h.codexThread)
        add(h.opencodeSession)
      }
    }
  }
  return byId
}

/**
 * What the hub's readers share (F-456 C): the stores' own rows for a READ, the PC Control namespace checked once for each state of the stores (`key`), and the pin index built once for each state.
 * `key()` is a different string whenever the rows may have changed (null: the stores cannot say, so nothing is kept) and `rows()` null where there are no own rows to read (a member's floors are the
 * replica's). A collision still throws, at the first call after it appears and at every call while it lasts (the check is only remembered once it passed).
 */
export interface RowsSource {
  member(): boolean
  rows(): readonly Floor[] | null
  key(): string | null
  /** Throws when two stores claim one id (checkedPcControlNamespace). */
  check(rows: Floor[]): unknown
  /** What the reader hands out (a test run hands out a frozen copy, so a caller that changes the rows fails there). */
  view?(rows: readonly Floor[]): readonly Floor[]
}

export function createRowsReader(src: RowsSource) {
  let checkedKey: string | null = null
  let pins: { key: string; byId: Map<string, string> } | null = null
  const read = (): { rows: readonly Floor[]; key: string | null } | null => {
    if (src.member()) return null
    const rows = src.rows()
    if (!rows) return null
    const key = src.key()
    if (key === null || key !== checkedKey) {
      src.check([...rows])
      checkedKey = key
    }
    return { rows: src.view ? src.view(rows) : rows, key }
  }
  return {
    /** The rows for a read, or null (a member, or a store that cannot say its rows): the caller reads through the copies as before. */
    rows: (): readonly Floor[] | null => read()?.rows ?? null,
    /** The PC the id is pinned to (null: none), or undefined when the rows cannot answer (the caller asks the copies, as before). */
    pinnedPc(id: string): string | null | undefined {
      const at = read()
      if (!at || at.key === null) return undefined
      if (pins?.key !== at.key) pins = { key: at.key, byId: buildPinIndex(at.rows) }
      return pins.byId.get(pinKey(id)) ?? null
    },
  }
}

/**
 * A deep, frozen copy of plain data (floors), made WITHOUT structuredClone: what a test run hands out in place of the stores' own rows, so that a caller that changes them fails there. It is not
 * structuredClone so that the tests that COUNT the app's structuredClone calls (the copies the app really makes) are not counting this.
 */
export function frozenCopy<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return Object.freeze(v.map(x => frozenCopy(x))) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) out[k] = frozenCopy(x)
  return Object.freeze(out) as T
}
