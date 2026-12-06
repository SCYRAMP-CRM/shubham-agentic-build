import type { CrmNode } from '../../../shared/crm-files.ts'
import { legalWindowsName, namesOf } from '../dav-crm.ts'
import type { Resolved } from './fuse-marks.ts'

// F-436 (Linux CRM Files folder), slice 1: "which CRM node is this path in the folder?", for the marks service. The CRM file handler already walks paths internally (winfsp-crm.ts lookup), but that is Windows
// code and not for this folder to change, so this is a small walker of its own over the same service call (`children`) with the SAME names (namesOf with legalWindowsName and case folding: a forbidden
// character becomes "_", names that differ only by case are told apart by an id), so a path the folder shows resolves to the node the folder shows. Like the handler, a name is matched without regard to case.
// Dormant: nothing imports it yet; the service is passed in, so a test uses a pretend CRM.

/** What the walker needs of the CRM files service (CrmFilesService has both). */
export interface ChildrenSource {
  children(id: string): Promise<{ node: CrmNode; children: CrmNode[] }>
  /** Changes whenever the service's view of the tree changes (a listing kept for the same number is still right). */
  generation(): number
}

/** How long one folder's names are kept while the generation is the same (ms): a whole listing of marks asks about every file of one folder. */
export const RESOLVE_LIST_MS = 4_000
const MAX_FOLDERS_KEPT = 2_000

export function createResolver(service: () => ChildrenSource | null, opt: { listMs?: number; now?: () => number; maxFolders?: number } = {}) {
  const listMs = opt.listMs ?? RESOLVE_LIST_MS
  const now = opt.now ?? Date.now
  const maxFolders = opt.maxFolders ?? MAX_FOLDERS_KEPT
  type Listed = { gen: number; at: number; node: CrmNode; /** the names in lower case, for a lookup that does not scan the folder */ byFold: Map<string, CrmNode> }
  const lists = new Map<string, Listed>()

  async function listOf(id: string): Promise<Listed> {
    const s = service()
    if (!s) throw new Error('the CRM files are not ready')
    const hit = lists.get(id)
    if (hit && hit.gen === s.generation() && now() - hit.at < listMs) return hit
    const r = await s.children(id)
    const byFold = new Map<string, CrmNode>()
    for (const [name, node] of namesOf(r.children, legalWindowsName, true)) byFold.set(name.toLowerCase(), node)
    const v: Listed = { gen: s.generation(), at: now(), node: r.node, byFold }
    if (lists.size >= maxFolders) {
      // R1 (Agent 14's second read): first let go of what is already too old to be used (it stayed in memory until the whole map was cleared); only if that is not enough, start again
      for (const [k, old] of lists) if (now() - old.at >= listMs || old.gen !== s.generation()) lists.delete(k)
      if (lists.size >= maxFolders) lists.clear()
    }
    lists.set(id, v)
    return v
  }

  /** The node of a FUSE path ("/projects/Alpha/a.txt"; "/" is the top), with the ids of the folders above it, parent first; null when there is none. */
  async function resolve(fusePath: string): Promise<Resolved | null> {
    if (typeof fusePath !== 'string' || !fusePath.startsWith('/')) return null
    const parts = fusePath.split('/').filter(Boolean)
    // The folder being looked in, with its names; the last one found is never listed (only a folder that is passed through is).
    let here: { node: CrmNode; byFold: Map<string, CrmNode> } = await listOf('root')
    const above: string[] = []
    for (let i = 0; i < parts.length; i++) {
      if (!here.node.isFolder) return null
      const next = here.byFold.get(parts[i].toLowerCase())
      if (!next) return null
      above.unshift(here.node.id)
      here = i < parts.length - 1 && next.isFolder ? await listOf(next.id) : { node: next, byFold: new Map() }
    }
    return { id: here.node.id, dir: here.node.isFolder, ancestors: above }
  }

  return { resolve, /** how many folders are kept now (tests) */ get size(): number { return lists.size } }
}
