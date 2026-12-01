import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Sql } from './pool.ts'

// TRIAD step 1: the migrations. Plain numbered SQL files (migrations/0001_name.sql ...), applied in order by this runner, each in ONE transaction, recorded in `schema_migrations` with a checksum of the file as
// it was applied. Re-run safe: a file that is recorded is skipped; a recorded file that has CHANGED since is an error (a migration is never edited after it ran: add a new numbered file); a database that holds a
// migration this code does not have is an error (an older build must not touch a newer database). One runner at a time (an advisory lock inside each transaction).
// The hub does NOT run migrations by itself. Only `node agent/appdb/migrate-cli.ts run` does, once, after review, with the password in a process variable (migrate-cli.ts).

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations')
const NAME = /^(\d{4})_([a-z0-9_]{1,60})\.sql$/
/** The key of the advisory lock that makes one runner at a time. */
const LOCK_KEY = 7243001

export interface MigrationFile {
  name: string
  checksum: string
  sql: string
}

export class MigrationError extends Error {
  readonly code: string
  constructor(code: 'bad-files' | 'changed' | 'unknown-applied' | 'failed', message: string) {
    super(message)
    this.code = code
  }
}

/** The files, in order. A name that is not NNNN_words.sql, a number twice or a gap in the numbers is an error. Line endings do not matter (CRLF and LF give the same checksum). */
export function listMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  const names = readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
  const out: MigrationFile[] = []
  names.forEach((name, i) => {
    const m = NAME.exec(name)
    if (!m) throw new MigrationError('bad-files', `${name} is not a numbered migration (NNNN_words.sql)`)
    if (Number(m[1]) !== i + 1) throw new MigrationError('bad-files', `${name} is out of order: the numbers must run 0001, 0002, ... with none missing`)
    const sql = readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n')
    out.push({ name, checksum: createHash('sha256').update(sql).digest('hex'), sql })
  })
  return out
}

const BOOTSTRAP = `create table if not exists schema_migrations (
  name       text primary key,
  checksum   text        not null,
  applied_at timestamptz not null default now()
)`

/** The recorded migrations: name to checksum. An empty map when the table is not there yet. */
export async function appliedMigrations(sql: Sql): Promise<Map<string, string>> {
  try {
    const rows = await sql`select name, checksum from schema_migrations order by name`
    return new Map(rows.map(r => [String(r.name), String(r.checksum)]))
  } catch (e) {
    // 42P01: the table is not there: nothing has been applied (and asking made nothing).
    if ((e as { code?: string } | null)?.code === '42P01') return new Map()
    throw e
  }
}

/** How many are applied and how many wait, for the status line. Reads only. */
export async function migrationCounts(sql: Sql, files: MigrationFile[]): Promise<{ applied: number; pending: number }> {
  const done = await appliedMigrations(sql)
  const applied = files.filter(f => done.has(f.name)).length
  return { applied, pending: files.length - applied }
}

export interface MigrateResult {
  applied: string[]
  already: string[]
}

/** Applies what is not applied, in order. Stops at the first failure (that file's transaction is rolled back; the ones before it stay). */
export async function migrate(sql: Sql, files: MigrationFile[], o: { say?: (line: string) => void } = {}): Promise<MigrateResult> {
  await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY})`
    await tx.unsafe(BOOTSTRAP)
  })
  const before = await appliedMigrations(sql)
  const known = new Set(files.map(f => f.name))
  for (const name of before.keys()) if (!known.has(name)) throw new MigrationError('unknown-applied', `the database has ${name} applied, which this build does not have: an older build must not change a newer database`)
  const result: MigrateResult = { applied: [], already: [] }
  for (const file of files) {
    let did = false
    try {
      await sql.begin(async tx => {
        await tx`select pg_advisory_xact_lock(${LOCK_KEY})`
        const rows = await tx`select checksum from schema_migrations where name = ${file.name}`
        if (rows.length) {
          if (String(rows[0].checksum) !== file.checksum) throw new MigrationError('changed', `${file.name} was applied as a different file: a migration is never edited after it ran; add a new numbered one`)
          return
        }
        await tx.unsafe(file.sql)
        await tx`insert into schema_migrations (name, checksum) values (${file.name}, ${file.checksum})`
        did = true
      })
    } catch (e) {
      if (e instanceof MigrationError) throw e
      const code = (e as { code?: string } | null)?.code
      // The driver's message names the statement's problem (a table, a column): not a secret, and what the person running it needs. It never holds the password (the driver does not put it in a message).
      throw new MigrationError('failed', `${file.name} failed${code ? ` (${code})` : ''}: ${e instanceof Error ? e.message : 'an error'}; it was rolled back`)
    }
    if (did) {
      result.applied.push(file.name)
      o.say?.(`applied ${file.name}`)
    } else {
      result.already.push(file.name)
    }
  }
  return result
}
