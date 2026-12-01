import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appDbPasswordProblem, type AppDbWhere } from '../../shared/app-db.ts'
import { writeAtomic } from '../config.ts'

// TRIAD step 1: where the hub finds the app's own Postgres database. ONE setting, in ONE place: app-db.json in the agentic state folder holds host, port, database and role (none of them secret, so a move to
// another PC is one change of one file; a missing file means the defaults). The PASSWORD is the one secret, and it is read from exactly two places, in this order:
//   1. the sealed file app-db.pass (this folder, written only by setPassword below from the field in Settings that the owner types into himself; mode 0600, and on Windows locked to this user with icacls);
//   2. the environment variable SHUBHAM_AGENTIC_PG_PASSWORD, for the hub only (useEnv), the way the migration runner is given it.
// It is never logged, never in an answer, an error, a URL or a command line. The same two-file layout as accounts-db.ts (accounts-db.json and accounts-db.pass), the pattern this app already has.

export const SETTINGS_FILE = 'app-db.json'
export const PASSWORD_FILE = 'app-db.pass'
export const PASSWORD_ENV = 'SHUBHAM_AGENTIC_PG_PASSWORD'

/** What the Server runs today (30 Nov 2026): this PC, the default port, the database and the role the Assistant made. */
export const DEFAULT_WHERE: Readonly<AppDbWhere> = { host: '127.0.0.1', port: 5432, database: 'shubham_agentic', role: 'shubham_agentic_app' }

/** Which field of the settings file is wrong: a name only, never its value. */
export type BadSetting = 'file' | 'key' | 'host' | 'port' | 'database' | 'role'

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|[0-9A-Fa-f:]{2,45})$/
const NAME = /^[a-z_][a-z0-9_]{0,62}$/
const KEYS = new Set(['host', 'port', 'database', 'role'])
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export type SettingsRead = { ok: true; where: AppDbWhere } | { ok: false; bad: BadSetting }

/** Reads app-db.json. A missing file is the defaults. A file with a key that is not one of the four (a typo, or somebody putting a password in it) is refused, and what it holds is not read further. */
export function readSettings(dir: string): SettingsRead {
  let raw: unknown
  try {
    // A file saved by Windows PowerShell or Notepad may start with a byte-order mark (0xFEFF): not part of the JSON.
    const text = readFileSync(path.join(dir, SETTINGS_FILE), 'utf8')
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { ok: true, where: { ...DEFAULT_WHERE } } : { ok: false, bad: 'file' }
  }
  if (!isObject(raw)) return { ok: false, bad: 'file' }
  for (const k of Object.keys(raw)) if (!KEYS.has(k)) return { ok: false, bad: 'key' }
  const host = raw.host === undefined ? DEFAULT_WHERE.host : raw.host
  const port = raw.port === undefined ? DEFAULT_WHERE.port : raw.port
  const database = raw.database === undefined ? DEFAULT_WHERE.database : raw.database
  const role = raw.role === undefined ? DEFAULT_WHERE.role : raw.role
  if (typeof host !== 'string' || !HOST.test(host)) return { ok: false, bad: 'host' }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, bad: 'port' }
  if (typeof database !== 'string' || !NAME.test(database)) return { ok: false, bad: 'database' }
  if (typeof role !== 'string' || !NAME.test(role)) return { ok: false, bad: 'role' }
  return { ok: true, where: { host, port, database, role } }
}

/** Whether the host is this machine (then there is no TLS to ask for; another host is asked for it). */
export const isLocalHost = (host: string): boolean => host === 'localhost' || host === '127.0.0.1' || host === '::1'

export type PasswordFrom = 'sealed' | 'environment' | 'none'
export interface PasswordRead {
  from: PasswordFrom
  /** The secret, or '' when from is 'none'. It goes to the database driver and nowhere else. */
  password: string
}

/** The sealed file first, then (the hub only) the environment variable. A file that is not our JSON, or holds a password that is not valid, is "not set". */
export function readPassword(dir: string, o: { env?: Record<string, string | undefined>; useEnv: boolean }): PasswordRead {
  try {
    const raw: unknown = JSON.parse(readFileSync(path.join(dir, PASSWORD_FILE), 'utf8'))
    if (isObject(raw) && raw.version === 1 && typeof raw.password === 'string' && appDbPasswordProblem(raw.password) === '') return { from: 'sealed', password: raw.password }
  } catch {
    // none, or not readable: fall through
  }
  if (o.useEnv) {
    const fromEnv = (o.env ?? process.env)[PASSWORD_ENV]
    if (typeof fromEnv === 'string' && appDbPasswordProblem(fromEnv) === '') return { from: 'environment', password: fromEnv }
  }
  return { from: 'none', password: '' }
}

/** Locks one file to this Windows user (inherited rights removed). Best effort: the state folder is already this user's own, and a failure here never stops a save. */
export function lockToThisUser(file: string): boolean {
  if (process.platform !== 'win32') return true
  const user = process.env.USERNAME || os.userInfo().username
  if (!user) return false
  const r = spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { encoding: 'utf8', windowsHide: true })
  return r.status === 0
}

/** Keeps the password the owner typed. A fixed sentence is thrown for a password that is not valid (never the password). */
export function savePassword(dir: string, password: unknown, lock: (file: string) => boolean = lockToThisUser): void {
  const problem = appDbPasswordProblem(password)
  if (problem) throw Object.assign(new Error(problem), { status: 400 })
  const file = path.join(dir, PASSWORD_FILE)
  writeAtomic(file, `${JSON.stringify({ version: 1, password, savedAt: new Date().toISOString() })}\n`, 0o600)
  lock(file)
}

/** Forgets the sealed password (the file goes). The environment variable, if any, is not ours to remove. */
export function clearPassword(dir: string): void {
  rmSync(path.join(dir, PASSWORD_FILE), { force: true })
}

/** A short fingerprint of a connection (the four settings and the password), kept in memory only, to know when the pool has to be made again. */
export const fingerprintOf = (where: AppDbWhere, password: string): string =>
  createHash('sha256').update(`${where.host}\n${where.port}\n${where.database}\n${where.role}\n${password}`).digest('hex').slice(0, 16)
