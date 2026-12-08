import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findPinned, toolsRoot } from '../tools/pinned.ts'

// F-134: the Codex CLI on this PC. Found: SAD_CODEX_BIN, else (F-467) the app's OWN pinned copy under <state>/tools/codex when the owner installed it and it is as the install
// left it, else (the fallback, shown as such on the Dependencies page) codex on PATH, else ~/.local/bin. A PATH copy is the PC's own and can drift. The version of a file is asked
// once (`codex --version`) and remembered until the file changes; the pinned copy's version is the one its install checked, so nothing is run to ask.

export interface CodexInstall {
  path: string
  version: string | null
  /** F-467: where it was found. 'pinned' is the app's own copy; the others are the PC's own (the fallback). Left out by older callers. */
  source?: 'env' | 'pinned' | 'path' | 'local'
  /** F-467: why the app's own copy was NOT used though it is installed (it changed after its install was checked). */
  pinnedProblem?: string
}

const cache = new Map<string, { key: string; version: string | null }>()

/** "codex-cli 0.163.0" to "0.163.0". */
export const parseVersion = (out: string): string | null => /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(out)?.[1] ?? null

function versionOf(file: string): string | null {
  let key: string
  try {
    const st = statSync(file)
    key = `${st.size}:${st.mtimeMs}`
  } catch {
    return null
  }
  const hit = cache.get(file)
  if (hit?.key === key) return hit.version
  let version: string | null = null
  try {
    const cmd = /\.cmd$/i.test(file)
    const r = spawnSync(cmd ? (process.env.ComSpec ?? 'cmd.exe') : file, cmd ? ['/d', '/c', file, '--version'] : ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
    if (r.status === 0) version = parseVersion(`${r.stdout ?? ''}`)
  } catch {
    // Not runnable: installed, version unknown.
  }
  cache.set(file, { key, version })
  return version
}

export interface FindCodexOptions {
  /** The tools folder to look for the app's own copy in. Left out: this PC's (only when `env` is the real environment or gives SAD_TOOLS_DIR, so a test's own env never finds a copy of the person's). */
  toolsRoot?: string
  /** false: leave the app's own copy out (what the PC's OWN Codex is, to tell whether an install would be an older one). Default true. */
  pinned?: boolean
}

export function findCodex(env: NodeJS.ProcessEnv = process.env, o: FindCodexOptions = {}): CodexInstall | null {
  const explicit = env.SAD_CODEX_BIN?.trim()
  if (explicit) return existsSync(explicit) ? { path: explicit, version: versionOf(explicit), source: 'env' } : null
  const root = o.pinned === false ? null : (o.toolsRoot ?? ((env.SAD_TOOLS_DIR?.trim() || env === process.env) ? toolsRoot(env) : null))
  let pinnedProblem: string | undefined
  if (root) {
    const pinned = findPinned(root, 'codex')
    if (pinned.state === 'ok') return { path: pinned.path, version: pinned.version, source: 'pinned' }
    if (pinned.state === 'changed') pinnedProblem = `The app's own copy (${pinned.version}) is not used: ${pinned.why}. Install it again.`
  }
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex']
  for (const name of names)
    for (const dir of dirs) {
      const file = path.join(dir, name)
      if (existsSync(file)) return { path: file, version: versionOf(file), source: 'path', ...(pinnedProblem ? { pinnedProblem } : {}) }
    }
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex')
  return existsSync(local) ? { path: local, version: versionOf(local), source: 'local', ...(pinnedProblem ? { pinnedProblem } : {}) } : null
}
