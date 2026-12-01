// TRIAD memory build, step 1 (Shubham, 1 Dec 2026: "Start step 1 and keep on going"): the app's OWN Postgres database. This file is what the Server (agent/appdb) and the Settings page both know:
// the shape of the status the owner's route answers, its plain words, and the rules for the password he types. Nothing here holds a password, a host's secret or a row of the database.

/** What the check found. 'off': this PC does not run the database (a member PC, or a test); 'checking': the first check has not finished. */
export type AppDbState = 'off' | 'checking' | 'ready' | 'not-reachable' | 'password-not-set' | 'wrong-password' | 'package-missing' | 'bad-settings'

/** The connection setting: all four are NOT secret, so a move to another PC is one change of one file. */
export interface AppDbWhere {
  host: string
  port: number
  database: string
  role: string
}

export interface AppDbBackupStatus {
  /** The newest dump's time (from the file), or null when there is none. */
  lastAt: string | null
  /** The last attempt of this run of the Server: true, false, or null when none has been made since it started. */
  lastOk: boolean | null
  /** A fixed sentence when the last attempt failed (never a command line, a path to a secret or a password). */
  problem: string | null
  /** How many dumps are kept. */
  keep: number
}

export interface AppDbStatus {
  state: AppDbState
  /** The one line the page shows: "App database: ready". */
  line: string
  /** A second sentence that says what to do, when there is something to do. */
  help: string | null
  checkedAt: string | null
  where: AppDbWhere
  /** Where the password comes from, never what it is. */
  passwordFrom: 'sealed' | 'environment' | 'none'
  /** Numbered migrations: how many have run, how many are waiting. null while the database is not reached. */
  migrations: { applied: number; pending: number } | null
  backup: AppDbBackupStatus
}

export const APP_DB_LINES: Record<AppDbState, string> = {
  off: 'App database: not on this PC',
  checking: 'App database: checking',
  ready: 'App database: ready',
  'not-reachable': 'App database: not reachable',
  'password-not-set': 'App database: password not set',
  'wrong-password': 'App database: the password was refused',
  'package-missing': 'App database: the database connector is not installed',
  'bad-settings': 'App database: its settings file is not valid',
}

export const APP_DB_HELP: Record<AppDbState, string | null> = {
  off: null,
  checking: null,
  ready: null,
  'not-reachable': "The Server could not reach the database. Check that the PostgreSQL service is running, and that the host and port in app-db.json (in the agentic folder) are right.",
  'password-not-set': 'Type the database password below. It is kept in a file only you can read, on this Server, and is never shown again.',
  'wrong-password': 'The database refused the password. Type it again below.',
  'package-missing': 'The postgres package is not installed on this PC.',
  'bad-settings': 'app-db.json holds something that is not a host, a port, a database name or a role. Fix the file or delete it to use the defaults.',
}

/** The longest password the field takes; the longest the sealed file keeps. */
export const APP_DB_PASSWORD_MAX = 200

/** Why a typed password is not kept ('' when it is). A password is never trimmed or changed: what is typed is what is kept. Fixed sentences: the password is never in one. */
export function appDbPasswordProblem(v: unknown): string {
  if (typeof v !== 'string' || v.length === 0) return 'Type the password.'
  if (v.length > APP_DB_PASSWORD_MAX) return `The password is longer than ${APP_DB_PASSWORD_MAX} characters.`
  for (const ch of v) {
    const c = ch.codePointAt(0) ?? 0
    if (c < 32 || c === 127) return 'The password has a line break or a control character in it.'
  }
  return ''
}

/** The words for a backup's last attempt, on the same line of the page. */
export function backupWords(b: AppDbBackupStatus, now: number = Date.now()): string {
  if (b.lastAt === null) return b.problem ? `Last backup: none yet (${b.problem})` : 'Last backup: none yet'
  const t = Date.parse(b.lastAt)
  if (!Number.isFinite(t)) return 'Last backup: unknown'
  const hours = Math.max(0, Math.floor((now - t) / 3_600_000))
  const ago = hours < 1 ? 'less than an hour ago' : hours < 48 ? `${hours} hour${hours === 1 ? '' : 's'} ago` : `${Math.floor(hours / 24)} days ago`
  return b.lastOk === false && b.problem ? `Last backup: ${ago}; the latest try failed (${b.problem})` : `Last backup: ${ago}`
}
