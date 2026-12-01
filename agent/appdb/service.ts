import { APP_DB_HELP, APP_DB_LINES, type AppDbStatus } from '../../shared/app-db.ts'
import { createBackup, KEEP, type Backup, type BackupOptions } from './backup.ts'
import { clearPassword, DEFAULT_WHERE, lockToThisUser, savePassword } from './connection.ts'
import { createAppDb, statusOf, type AppDb, type AppDbOptions } from './pool.ts'

// TRIAD step 1: what the hub runs: the one pool (pool.ts), the daily backup (backup.ts) and the status the Settings page shows ("App database: ready"). Since step 2 the agent record (agentic/agent-records.ts) reads and writes the tables of agents
// through its pool (steps 3 to 12 will add more); besides that, the status check (a `select 1` and a count of migrations, at most once a minute) and the daily pg_dump touch the database.

export interface AppDbServiceOptions {
  /** The agentic state folder (app-db.json, app-db.pass). */
  dir: string
  /** %LOCALAPPDATA%\shubham-agentic\backups\pg */
  backupDir: string
  /** The hub only: the environment variable is read as a fallback password. */
  useEnv: boolean
  env?: AppDbOptions['env']
  now?: () => number
  log?: AppDbOptions['log']
  /** Tests only: the package, the migrations, the dump runner, the file lock and the clock of the checks. */
  test?: {
    load?: AppDbOptions['load']
    migrations?: AppDbOptions['migrations']
    run?: BackupOptions['run']
    find?: BackupOptions['find']
    lock?: (file: string) => boolean
    checkEveryMs?: number
    timeoutMs?: number
  }
}

export interface AppDbService {
  /** The status for the Settings page. A real check at most once a minute unless `force`. */
  status(force?: boolean): Promise<AppDbStatus>
  /** Keeps the password the owner typed (sealed file), makes the pool again, and checks at once. Throws a 400 with a fixed sentence for a password that is not valid. */
  setPassword(password: unknown): Promise<AppDbStatus>
  /** Forgets the sealed password. */
  forgetPassword(): Promise<AppDbStatus>
  /** One tick of the hub's own timer: the status (cached) and, when the database is ready, a backup if one is due. */
  tick(): Promise<void>
  backup: Backup
  /** The ONE pool: used by the agent record (step 2) and, later, by the steps that come after it. */
  db: AppDb
  close(): Promise<void>
}

export function createAppDbService(o: AppDbServiceOptions): AppDbService {
  const lock = o.test?.lock ?? lockToThisUser
  const db = createAppDb({
    dir: o.dir,
    useEnv: o.useEnv,
    ...(o.env ? { env: o.env } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.test?.load ? { load: o.test.load } : {}),
    ...(o.test?.migrations ? { migrations: o.test.migrations } : {}),
    ...(o.test?.checkEveryMs !== undefined ? { checkEveryMs: o.test.checkEveryMs } : {}),
    ...(o.test?.timeoutMs !== undefined ? { timeoutMs: o.test.timeoutMs } : {}),
    ...(o.log ? { log: o.log } : {}),
  })
  const backup = createBackup({
    dir: o.backupDir,
    connection: () => db.connection(),
    ...(o.now ? { now: o.now } : {}),
    ...(o.test?.run ? { run: o.test.run } : {}),
    ...(o.test?.find ? { find: o.test.find } : {}),
    lock,
    ...(o.log ? { log: o.log } : {}),
  })

  async function status(force = false): Promise<AppDbStatus> {
    return statusOf(await db.check(force), backup.status())
  }

  return {
    status,
    async setPassword(password) {
      savePassword(o.dir, password, lock)
      await db.reset()
      return status(true)
    },
    async forgetPassword() {
      clearPassword(o.dir)
      await db.reset()
      return status(true)
    },
    async tick() {
      const s = await db.check(false)
      if (s.state === 'ready') await backup.runIfDue()
    },
    backup,
    db,
    close: () => db.close(),
  }
}

/** The status of a PC that does not run the database (a member PC, or a hub started without it): a plain sentence and nothing else. */
export function offStatus(): AppDbStatus {
  return {
    state: 'off',
    line: APP_DB_LINES.off,
    help: APP_DB_HELP.off,
    checkedAt: null,
    where: { ...DEFAULT_WHERE },
    passwordFrom: 'none',
    migrations: null,
    backup: { lastAt: null, lastOk: null, problem: null, keep: KEEP },
  }
}
