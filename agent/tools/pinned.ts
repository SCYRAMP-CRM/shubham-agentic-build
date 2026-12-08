import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { isInnerPath, isSha256, isVersion, type PinnedTool } from '../../shared/tool-versions.ts'
import { defaultRoot } from '../config.ts'

// F-467 S1: where the app's own pinned programs live and how one is recognised. <state>/tools/<tool>/<version>/ holds an unpacked package (several files, side by side with the
// other versions); <state>/tools/<tool>/current.json says which version is the app's copy and what its program looked like when it was installed and checked. The state folder
// is outside the app folder, so an Update (git pull in the app folder) never touches it, and a running chat keeps the absolute path it started with.
//
// "Verified before use" without reading 0.5 GB at every start: the install checked the program's size and sha256 and its `--version`, then wrote its size and modified time into
// current.json. Resolving only looks at the file's size and modified time. A program that changed since (size or time differs) is NOT used: the app falls back to the PC's own copy
// and the Dependencies row says why. The full check is repeated by Install.

export const toolsRoot = (env: NodeJS.ProcessEnv = process.env): string => (env.SAD_TOOLS_DIR?.trim() ? path.resolve(env.SAD_TOOLS_DIR.trim()) : path.join(defaultRoot(env), 'tools'))
export const currentFile = (root: string, tool: PinnedTool): string => path.join(root, tool, 'current.json')
export const versionDir = (root: string, tool: PinnedTool, version: string): string => path.join(root, tool, version)

/** What was checked at install time, for one version's program. */
export interface PinnedProgram {
  version: string
  /** Inside versionDir (forward slashes). */
  exePath: string
  exeSize: number
  exeMtimeMs: number
  exeSha256: string
}
export interface InstalledRecord extends PinnedProgram {
  installedAt: string
  /** 'download' (the registry) or 'file' (a package file put there by hand: the offline way). */
  source: 'download' | 'file'
  /** The copy that was current before this one, kept for a way back. */
  previous: PinnedProgram | null
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function cleanProgram(raw: unknown): PinnedProgram | null {
  if (!obj(raw) || !isVersion(raw.version) || !isInnerPath(raw.exePath) || !num(raw.exeSize) || raw.exeSize <= 0 || !num(raw.exeMtimeMs) || !isSha256(raw.exeSha256)) return null
  return { version: raw.version, exePath: raw.exePath, exeSize: raw.exeSize, exeMtimeMs: raw.exeMtimeMs, exeSha256: raw.exeSha256 }
}

/** current.json, strictly read: null when it is not there, too big, damaged or not what this program writes. */
export function readRecord(root: string, tool: PinnedTool): InstalledRecord | null {
  let text: string
  try {
    const file = currentFile(root, tool)
    if (statSync(file).size > 8192) return null
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const now = cleanProgram(raw)
  if (!now || !obj(raw) || typeof raw.installedAt !== 'string' || raw.installedAt.length > 40 || (raw.source !== 'download' && raw.source !== 'file')) return null
  const previous = raw.previous === null || raw.previous === undefined ? null : cleanProgram(raw.previous)
  if (raw.previous !== null && raw.previous !== undefined && !previous) return null
  return { ...now, installedAt: raw.installedAt, source: raw.source, previous }
}

/** The program's absolute path inside its version folder, or null when the recorded path would leave it. */
export function exeOf(root: string, tool: PinnedTool, p: Pick<PinnedProgram, 'version' | 'exePath'>): string | null {
  const dir = versionDir(root, tool, p.version)
  const exe = path.resolve(dir, ...p.exePath.split('/'))
  return exe.startsWith(dir + path.sep) ? exe : null
}

export type PinnedLookup =
  | { state: 'none' }
  | { state: 'changed'; version: string; why: string }
  | { state: 'ok'; path: string; version: string; record: InstalledRecord }

/** The app's own copy of one tool: usable (the file is as the install left it), changed (it is there but is not), or none. Never throws and never runs anything. */
export function findPinned(root: string, tool: PinnedTool): PinnedLookup {
  const record = readRecord(root, tool)
  if (!record) return { state: 'none' }
  const exe = exeOf(root, tool, record)
  if (!exe) return { state: 'changed', version: record.version, why: 'its record points outside its folder' }
  let st
  try {
    st = statSync(exe)
  } catch {
    return { state: 'changed', version: record.version, why: 'the program is gone from its folder' }
  }
  if (!st.isFile()) return { state: 'changed', version: record.version, why: 'the program is not a file any more' }
  if (st.size !== record.exeSize || st.mtimeMs !== record.exeMtimeMs) return { state: 'changed', version: record.version, why: 'the program was changed after it was installed and checked' }
  return { state: 'ok', path: exe, version: record.version, record }
}
