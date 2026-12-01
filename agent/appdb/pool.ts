import {
  APP_DB_HELP,
  APP_DB_LINES,
  type AppDbState,
  type AppDbStatus,
  type AppDbWhere,
} from '../../shared/app-db.ts'
import { DEFAULT_WHERE, fingerprintOf, isLocalHost, readPassword, readSettings, type PasswordFrom } from './connection.ts'
import { listMigrations, migrationCounts, type MigrationFile } from './migrate.ts'

// TRIAD step 1: the hub's ONE pool to the app's own Postgres database, in ONE module, from the ONE setting in connection.ts. Nothing else in the app opens a connection to it. The `postgres` package is loaded
// only when the pool is first needed (as accounts-db.ts does), so a PC without it starts and says so. The pool is made again when the password or a setting changes, and ended on close().
// Errors are kept as a CODE only (an SQLSTATE or a Node error code): a driver's message may carry the host, the role or more, so it is never kept, logged or shown.

export type Row = Record<string, unknown>
/** The tagged template of the postgres package, with the little of it this app uses. */
export interface Sql {
  (strings: TemplateStringsArray, ...values: unknown[]): PromiseLike<Row[]>
  unsafe(query: string): PromiseLike<Row[]>
  begin<T>(fn: (tx: Sql) => Promise<T>): Promise<T>
  end(options?: { timeout?: number }): Promise<void>
}

export class AppDbError extends Error {
  readonly state: AppDbState
  readonly code: string
  constructor(state: AppDbState, code: string = state) {
    super(state)
    this.state = state
    this.code = code
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The package's name is in a variable so the compiler does not need it installed: it is loaded only when the database is used. */
const PACKAGE = 'postgres'
const loadPackage = (): Promise<unknown> => import(PACKAGE)

/** What a failed call means, from its code only. 28P01 and 28000: the password (or role) was refused; everything else, including a timeout, is "not reachable". */
export function stateOfError(e: unknown): { state: AppDbState; code: string } {
  if (e instanceof AppDbError) return { state: e.state, code: e.code }
  const code = isObject(e) && typeof e.code === 'string' ? e.code.slice(0, 24) : 'error'
  if (code === '28P01' || code === '28000') return { state: 'wrong-password', code }
  return { state: 'not-reachable', code }
}

export interface AppDbOptions {
  /** The agentic state folder: app-db.json and app-db.pass live here. */
  dir: string
  /** The hub only: the environment variable SHUBHAM_AGENTIC_PG_PASSWORD is read as a fallback. */
  useEnv: boolean
  env?: Record<string, string | undefined>
  now?: () => number
  /** Tests: the package. */
  load?: () => Promise<unknown>
  /** The numbered migrations (default: the folder next to this file). */
  migrations?: () => MigrationFile[]
  /** A check at most this often (default a minute). */
  checkEveryMs?: number
  /** How long a connect or a query may take before it is "not reachable" (default 6 s). */
  timeoutMs?: number
  log?: { info(m: string): void; warn(m: string): void }
}

export interface Checked {
  state: AppDbState
  checkedAt: string
  where: AppDbWhere
  passwordFrom: PasswordFrom
  migrations: { applied: number; pending: number } | null
}

export interface AppDb {
  /** The status without the backup (the service adds it). At most one real check a minute unless `force`. */
  check(force?: boolean): Promise<Checked>
  /** The ONE pool, made on first use. Throws an AppDbError (state: password-not-set, package-missing, bad-settings) when it cannot be made. */
  sql(): Promise<Sql>
  /** The settings and the password the pool would use now, for the backup (the password goes to a child process's environment and nowhere else). */
  connection(): { where: AppDbWhere; password: string } | { state: AppDbState }
  /** Ends the pool (the next use makes a new one): the password changed. */
  reset(): Promise<void>
  close(): Promise<void>
}

export const statusOf = (c: Checked, backup: AppDbStatus['backup']): AppDbStatus => ({
  state: c.state,
  line: APP_DB_LINES[c.state],
  help: APP_DB_HELP[c.state],
  checkedAt: c.checkedAt,
  where: c.where,
  passwordFrom: c.passwordFrom,
  migrations: c.migrations,
  backup,
})

export function createAppDb(o: AppDbOptions): AppDb {
  const now = o.now ?? Date.now
  const load = o.load ?? loadPackage
  const every = o.checkEveryMs ?? 60_000
  const timeoutMs = o.timeoutMs ?? 6000
  const files = o.migrations ?? (() => listMigrations())
  let pool: { sql: Sql; fingerprint: string } | null = null
  let last: { at: number; fingerprint: string; checked: Checked } | null = null
  let told: AppDbState | null = null
  let closed = false

  const settle = <T>(p: PromiseLike<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new AppDbError('not-reachable', 'timeout')), timeoutMs)
      t.unref?.()
      Promise.resolve(p).then(
        v => { clearTimeout(t); resolve(v) },
        e => { clearTimeout(t); reject(e) },
      )
    })

  function plan(): { where: AppDbWhere; password: string; from: PasswordFrom } | { state: AppDbState; where: AppDbWhere; from: PasswordFrom } {
    const s = readSettings(o.dir)
    if (!s.ok) return { state: 'bad-settings', where: { ...DEFAULT_WHERE }, from: 'none' }
    const p = readPassword(o.dir, { ...(o.env ? { env: o.env } : {}), useEnv: o.useEnv })
    if (p.from === 'none') return { state: 'password-not-set', where: s.where, from: 'none' }
    return { where: s.where, password: p.password, from: p.from }
  }

  async function open(w: AppDbWhere, password: string): Promise<Sql> {
    const fingerprint = fingerprintOf(w, password)
    if (pool && pool.fingerprint === fingerprint) return pool.sql
    if (pool) await endPool()
    let mod: unknown
    try {
      mod = await load()
    } catch {
      throw new AppDbError('package-missing')
    }
    const factory = (isObject(mod) && typeof mod.default === 'function' ? mod.default : mod) as ((opts: Record<string, unknown>) => Sql) | undefined
    if (typeof factory !== 'function') throw new AppDbError('package-missing')
    const sql = factory({
      host: w.host,
      port: w.port,
      database: w.database,
      username: w.role,
      password,
      ssl: isLocalHost(w.host) ? false : 'require',
      max: 4,
      idle_timeout: 30,
      connect_timeout: Math.max(1, Math.round(timeoutMs / 1000)),
      onnotice: () => {},
      connection: { application_name: 'sad-app' },
    })
    pool = { sql, fingerprint }
    return sql
  }

  async function endPool() {
    const p = pool
    pool = null
    last = null
    if (p) await p.sql.end({ timeout: 2 }).catch(() => {})
  }

  const sayOnce = (state: AppDbState) => {
    if (told === state) return
    told = state
    // Only the state is logged: never the host, the role or a message of the driver.
    o.log?.[state === 'ready' ? 'info' : 'warn'](`app database: ${state}`)
  }

  async function check(force = false): Promise<Checked> {
    const p = plan()
    const fingerprint = 'password' in p ? fingerprintOf(p.where, p.password) : `${p.state}:${fingerprintOf(p.where, '')}`
    if (!force && last && last.fingerprint === fingerprint && now() - last.at < every) return last.checked
    const at = new Date(now()).toISOString()
    const done = (state: AppDbState, migrations: Checked['migrations'] = null): Checked => {
      const checked: Checked = { state, checkedAt: at, where: p.where, passwordFrom: p.from, migrations }
      last = { at: now(), fingerprint, checked }
      sayOnce(state)
      return checked
    }
    if (!('password' in p)) return done(p.state)
    try {
      const sql = await open(p.where, p.password)
      await settle(sql`select 1 as ok`)
      let counts: Checked['migrations'] = null
      try {
        counts = await settle(migrationCounts(sql, files()))
      } catch {
        // The check says "ready" when the database answers; what the migrations table says is extra.
        counts = null
      }
      return done('ready', counts)
    } catch (e) {
      const { state } = stateOfError(e)
      if (state === 'wrong-password' || state === 'package-missing') await endPool()
      return done(state)
    }
  }

  return {
    check,
    async sql() {
      if (closed) throw new AppDbError('off')
      const p = plan()
      if (!('password' in p)) throw new AppDbError(p.state)
      return open(p.where, p.password)
    },
    connection() {
      const p = plan()
      return 'password' in p ? { where: p.where, password: p.password } : { state: p.state }
    },
    reset: endPool,
    async close() {
      closed = true
      await endPool()
    },
  }
}
