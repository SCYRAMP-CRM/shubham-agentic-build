import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import type { AppDbBackupStatus, AppDbWhere } from '../../shared/app-db.ts'
import { lockToThisUser } from './connection.ts'

// TRIAD step 1: the daily backup, run BY THE HUB (so the password stays in the sealed setting): one `pg_dump -Fc` (the custom format that pg_restore reads) of this one database into
// %LOCALAPPDATA%\shubham-agentic\backups\pg\ (made owner-only), the newest 7 kept. The password goes into the CHILD PROCESS's environment (PGPASSWORD) and nowhere else: never a command line, never a
// file, never a log line; pg_dump's own messages are not logged (a fixed sentence says what went wrong). A dump is written under a ".partial" name and renamed when pg_dump says it finished, so a half
// file is never taken for a backup. The restore note is in migrations/README.md (tested on a scratch database in appdb-backup.test.ts).
// After Agent 14's read: pg_dump is given a SHORT environment (dumpEnv: PATH, SystemRoot, TEMP, TMP, windir and PGPASSWORD), never the hub's whole one; each dump file is locked to this user before it gets its
// final name; a ".partial" file that a crash left, over an hour old, is taken away at the start of the next run.

export const KEEP = 7
const DAY_MS = 24 * 60 * 60 * 1000
/** After a failed try the next one waits this long (so a broken setup is not retried every few minutes). */
const RETRY_AFTER_MS = 60 * 60 * 1000
const DUMP_TIMEOUT_MS = 10 * 60 * 1000
const FILE = /^[a-z_][a-z0-9_]*-\d{8}-\d{6}\.dump$/
/** A dump that a crash left half written: a dump's name plus ".partial". Only such a file, older than this, is taken away at the start of a run. */
const STALE_PARTIAL = /^[a-z_][a-z0-9_]*-\d{8}-\d{6}\.dump\.partial$/
const STALE_PARTIAL_AFTER_MS = 60 * 60 * 1000
/**
 * The only variables pg_dump is given (besides PGPASSWORD): what a Windows program needs to start and to find its libraries and its temporary folder.
 * Nothing else is handed on: not a PG* variable of the hub's own (PGHOST, PGSERVICE, PGPASSFILE, PGOPTIONS, PGSSLMODE...), which could change where it connects or what it sends, and not any other secret.
 * Windows names are not case sensitive, so the match is not either.
 */
const DUMP_ENV_KEEP = new Set(['path', 'systemroot', 'temp', 'tmp', 'windir'])

export type Connection = { where: AppDbWhere; password: string } | { state: string }

/** The environment pg_dump is started with: the short list above, from `from`, and the password in PGPASSWORD alone. */
export function dumpEnv(from: Record<string, string | undefined>, password: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(from)) if (v !== undefined && DUMP_ENV_KEEP.has(k.toLowerCase())) env[k] = v
  env.PGPASSWORD = password
  return env
}

export interface DumpRun {
  command: string
  args: string[]
  /** The child's whole environment: a short allow-list from the parent's (dumpEnv) and PGPASSWORD. */
  env: Record<string, string | undefined>
}
export type RunDump = (r: DumpRun) => Promise<{ status: number | null; missing?: boolean }>

export interface BackupOptions {
  dir: string
  connection: () => Connection
  keep?: number
  now?: () => number
  /** Where pg_dump is: default SAD_PG_DUMP, then C:\Program Files\PostgreSQL\<newest>\bin, then PATH. */
  find?: () => string
  run?: RunDump
  lock?: (file: string) => boolean
  /** The environment dumpEnv takes its short list from (tests); default the hub's own. */
  env?: () => Record<string, string | undefined>
  log?: { info(m: string): void; warn(m: string): void }
}

export interface Backup {
  /** Takes a backup now. Never throws: the answer says what happened, in fixed sentences. */
  run(): Promise<{ ok: true; file: string } | { ok: false; problem: string }>
  /** Takes one only when the newest is more than a day old (and the last try is not recent). */
  runIfDue(): Promise<void>
  status(): AppDbBackupStatus
  /** The dump files, newest first (names only). */
  files(): string[]
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const stamp = (t: number) => {
  const d = new Date(t)
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

/** pg_dump.exe: SAD_PG_DUMP, then the newest PostgreSQL under Program Files, then the name (left to PATH). */
export function findPgDump(env: Record<string, string | undefined> = process.env): string {
  if (env.SAD_PG_DUMP) return env.SAD_PG_DUMP
  const exe = process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump'
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], process.platform === 'win32' ? undefined : '/usr/lib/postgresql'].filter((x): x is string => !!x)
  for (const root of roots) {
    const base = process.platform === 'win32' ? path.join(root, 'PostgreSQL') : root
    let versions: string[] = []
    try {
      versions = readdirSync(base).filter(v => /^\d+(\.\d+)?$/.test(v)).sort((a, b) => Number(b) - Number(a))
    } catch {
      continue
    }
    for (const v of versions) {
      const candidate = path.join(base, v, 'bin', exe)
      if (existsSync(candidate)) return candidate
    }
  }
  return exe
}

export const spawnDump: RunDump = r =>
  new Promise(resolve => {
    let done = false
    const finish = (v: { status: number | null; missing?: boolean }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(v)
    }
    // stdout and stderr are not read into anything that is kept: pg_dump's messages are not logged (they can name the host and the role).
    const child = spawn(r.command, r.args, { env: r.env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })
    // Only THIS child, by its own handle, is ever stopped.
    const timer = setTimeout(() => {
      child.kill()
      finish({ status: null })
    }, DUMP_TIMEOUT_MS)
    timer.unref?.()
    child.on('error', e => finish({ status: null, missing: (e as NodeJS.ErrnoException).code === 'ENOENT' }))
    child.on('close', code => finish({ status: code }))
  })

export function createBackup(o: BackupOptions): Backup {
  const now = o.now ?? Date.now
  const keep = o.keep ?? KEEP
  const run = o.run ?? spawnDump
  const lock = o.lock ?? lockToThisUser
  let lastOk: boolean | null = null
  let problem: string | null = null
  let lastTryAt = 0
  let running: Promise<{ ok: true; file: string } | { ok: false; problem: string }> | null = null

  const dumps = (): { name: string; at: number }[] => {
    try {
      return readdirSync(o.dir)
        .filter(f => FILE.test(f))
        .map(name => ({ name, at: statSync(path.join(o.dir, name)).mtimeMs }))
        .sort((a, b) => (a.name < b.name ? 1 : -1))
    } catch {
      return []
    }
  }

  /** Takes away the half-written dumps a crash left (a dump's name + ".partial", a plain file in this folder, over an hour old): nothing else, never a folder, never a link's target. */
  function clearStalePartials(): void {
    let names: string[] = []
    try {
      names = readdirSync(o.dir)
    } catch {
      return
    }
    for (const name of names) {
      if (!STALE_PARTIAL.test(name)) continue
      try {
        const file = path.join(o.dir, name)
        const s = lstatSync(file)
        if (s.isFile() && now() - s.mtimeMs > STALE_PARTIAL_AFTER_MS) rmSync(file, { force: true })
      } catch {
        // Not ours to settle now: the next run looks again.
      }
    }
  }

  async function take(): Promise<{ ok: true; file: string } | { ok: false; problem: string }> {
    lastTryAt = now()
    const fail = (words: string) => {
      lastOk = false
      problem = words
      o.log?.warn(`app database backup failed: ${words}`)
      return { ok: false as const, problem: words }
    }
    const c = o.connection()
    if (!('password' in c)) return fail('the database is not ready (its password or settings are not usable)')
    try {
      mkdirSync(o.dir, { recursive: true, mode: 0o700 })
      lock(o.dir)
    } catch {
      return fail('the backup folder could not be made')
    }
    clearStalePartials()
    const final = path.join(o.dir, `${c.where.database}-${stamp(now())}.dump`)
    if (!FILE.test(path.basename(final))) return fail('the database name cannot be used in a file name')
    const partial = `${final}.partial`
    const env = dumpEnv((o.env ?? (() => process.env))(), c.password)
    const args = ['-Fc', '--no-password', '-h', c.where.host, '-p', String(c.where.port), '-U', c.where.role, '-d', c.where.database, '-f', partial]
    const result = await run({ command: (o.find ?? (() => findPgDump()))(), args, env })
    if (result.status !== 0) {
      rmSync(partial, { force: true })
      return fail(result.missing ? 'pg_dump is not installed on this PC' : result.status === null ? 'pg_dump did not finish' : `pg_dump stopped with exit code ${result.status}`)
    }
    // The dump is locked to this user BEFORE it gets its final name (the folder's own lock does not reach a file in it): a dump that could not be locked is not kept.
    let locked = false
    try {
      locked = lock(partial) === true
    } catch {
      locked = false
    }
    if (!locked) {
      rmSync(partial, { force: true })
      return fail('the dump could not be locked to this user')
    }
    try {
      renameSync(partial, final)
    } catch {
      rmSync(partial, { force: true })
      return fail('the dump could not be saved')
    }
    for (const old of dumps().slice(keep)) rmSync(path.join(o.dir, old.name), { force: true })
    lastOk = true
    problem = null
    o.log?.info('app database backup made')
    return { ok: true as const, file: path.basename(final) }
  }

  return {
    run() {
      // One at a time: a second ask while one runs gets that one's answer.
      running ??= take().finally(() => {
        running = null
      })
      return running
    },
    async runIfDue() {
      if (running) return
      const t = now()
      const newest = dumps()[0]
      if (newest && t - newest.at < DAY_MS) return
      if (lastOk === false && t - lastTryAt < RETRY_AFTER_MS) return
      await this.run()
    },
    status() {
      const newest = dumps()[0]
      return { lastAt: newest ? new Date(newest.at).toISOString() : null, lastOk, problem, keep }
    },
    files: () => dumps().map(d => d.name),
  }
}
