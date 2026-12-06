// F-436 (Linux CRM Files folder), slice 1: HOW THE AGENT FINDS libfuse3 AND ITS FUNCTIONS on a given Linux PC, as a pure "try these names in order" helper (no koffi, no Linux: the koffi half hands it a loader).
// Needed because the names differ between libfuse versions. REAL FACTS, from the spike on the Z800 (Ubuntu 26.04.1, libfuse 3.18.2, koffi 2.16.3, node 24, x64; relayed by the Lead on 6 Dec) and libfuse's own
// sources (lib/fuse.c and lib/fuse_versionscript at tag fuse-3.18.2, read 6 Dec):
//   - The library is libfuse3.so.4 there, NOT libfuse3.so.3 (older distros) and there is no plain libfuse3.so without the dev package: try .so.4, then .so.3, then .so.
//   - `fuse_new` is only a hidden versioned symbol there (fuse_new@FUSE_3.1, a single @): dlsym, and so koffi, does not find the plain name. The exported names are `fuse_new_31` (the ABI-compat
//     function with the OLD 4-argument shape: args, ops, op_size, user_data; it tells libfuse the caller's version is unknown) and `_fuse_new_31` (5 arguments: it adds a `struct libfuse_version *`
//     = { uint32 major, minor, hotfix, api_version } before user_data; the header's fuse_new() macro calls this one). Older libfuse (before 3.17) exports plain `fuse_new` with the 4-argument shape.
//     So the 4-argument call is the same shape under `fuse_new_31` and `fuse_new`: try `fuse_new_31` first, then `fuse_new`; the 5-argument `_fuse_new_31` is not needed.
//   - fuse_mount, fuse_unmount, fuse_destroy, fuse_loop and fuse_main_real resolve by their plain names on 3.18.2. (The header of libfuse 3.19 turns fuse_loop into a macro for fuse_loop_319 inside C code
//     only; the exported fuse_loop stays, and the folder is stopped by `fusermount3 -u`, which ends any loop.)

/** The library file names to try, newest first. */
export const FUSE_LIBRARY_NAMES: readonly string[] = ['libfuse3.so.4', 'libfuse3.so.3', 'libfuse3.so']

/** The names of the function that creates the file system, in the order to try them. All of them take (args, ops, op_size, user_data). */
export const FUSE_NEW_NAMES: readonly string[] = ['fuse_new_31', 'fuse_new']

export interface Tried {
  name: string
  error: string
}

/** Nothing on the list could be loaded: says what was wanted and why every name failed (one short line each). */
export class NothingLoaded extends Error {
  readonly tried: readonly Tried[]
  constructor(what: string, tried: readonly Tried[]) {
    super(`${what}: none of ${tried.map(t => t.name).join(', ') || '(no names)'} could be loaded${tried.length ? ` (${tried.map(t => `${t.name}: ${t.error}`).join('; ')})` : ''}`)
    this.name = 'NothingLoaded'
    this.tried = tried
  }
}

const oneLine = (e: unknown): string => {
  const text = e instanceof Error ? e.message : String(e)
  const line = text.split(/\r?\n/)[0] ?? ''
  return line.length > 160 ? `${line.slice(0, 157)}...` : line
}

/** The first name that `load` accepts (returns something other than null or undefined, and does not throw), with what it loaded. Later names are not tried. */
export function loadFirst<T>(what: string, names: readonly string[], load: (name: string) => T | null | undefined): { name: string; value: T } {
  const tried: Tried[] = []
  for (const name of names) {
    try {
      const value = load(name)
      if (value !== null && value !== undefined) return { name, value }
      tried.push({ name, error: 'not found' })
    } catch (e) {
      tried.push({ name, error: oneLine(e) })
    }
  }
  throw new NothingLoaded(what, tried)
}
