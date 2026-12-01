import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { stateRoot, statePaths } from '../config.ts'
import { PASSWORD_ENV, readPassword, readSettings } from './connection.ts'
import { MIGRATIONS_DIR, MigrationError, appliedMigrations, listMigrations, migrate } from './migrate.ts'
import { createAppDb } from './pool.ts'

// TRIAD step 1: the ONE way a migration reaches the real database. Run by a person (the Assistant, after the security read), once:
//   node agent/appdb/migrate-cli.ts status   what is applied and what waits (reads only; makes nothing)
//   node agent/appdb/migrate-cli.ts run      applies what waits, in order, each file in one transaction
// Options: --dir <the agentic state folder>   --migrations <a folder of numbered .sql files>
// The password is read the way the hub reads it (connection.ts): the sealed file in the state folder, else the variable SHUBHAM_AGENTIC_PG_PASSWORD, which a person sets for this one command and nothing writes
// down. It is never printed. The host, port, database and role are printed (they are not secret), so the person can see WHICH database this is before anything changes.

export interface Io {
  out(line: string): void
  err(line: string): void
}

export async function main(argv: string[], io: Io, env: Record<string, string | undefined> = process.env, load?: () => Promise<unknown>): Promise<number> {
  const args = argv.slice()
  const take = (flag: string): string | null => {
    const i = args.indexOf(flag)
    if (i < 0) return null
    const v = args[i + 1]
    args.splice(i, v === undefined ? 1 : 2)
    return v ?? ''
  }
  const dirArg = take('--dir')
  const migrationsArg = take('--migrations')
  const command = args[0]
  if ((command !== 'status' && command !== 'run') || args.length !== 1 || dirArg === '' || migrationsArg === '') {
    io.err('usage: node agent/appdb/migrate-cli.ts status|run [--dir <agentic state folder>] [--migrations <folder>]')
    return 2
  }
  const dir = dirArg ?? path.join(statePaths(stateRoot(env), env).agent, 'agentic')
  const s = readSettings(dir)
  if (!s.ok) {
    io.err(`app-db.json is not valid (${s.bad}); nothing was done`)
    return 1
  }
  const pw = readPassword(dir, { env, useEnv: true })
  if (pw.from === 'none') {
    io.err(`no database password: set ${PASSWORD_ENV} for this command, or type it in Settings; nothing was done`)
    return 1
  }
  let files
  try {
    files = listMigrations(migrationsArg ?? MIGRATIONS_DIR)
  } catch (e) {
    io.err(e instanceof MigrationError ? e.message : 'the migration files could not be read')
    return 1
  }
  io.out(`database ${s.where.database} on ${s.where.host}:${s.where.port} as ${s.where.role} (password from ${pw.from})`)
  const db = createAppDb({ dir, useEnv: true, env, ...(load ? { load } : {}) })
  try {
    const sql = await db.sql()
    if (command === 'status') {
      const done = await appliedMigrations(sql)
      for (const f of files) io.out(`${done.has(f.name) ? (done.get(f.name) === f.checksum ? 'applied  ' : 'CHANGED  ') : 'waiting  '} ${f.name}`)
      for (const name of done.keys()) if (!files.some(f => f.name === name)) io.out(`UNKNOWN  ${name} (applied, but this build does not have it)`)
      return 0
    }
    const r = await migrate(sql, files, { say: line => io.out(line) })
    io.out(r.applied.length ? `done: ${r.applied.length} applied, ${r.already.length} already there` : `nothing to do: all ${r.already.length} were already applied`)
    return 0
  } catch (e) {
    if (e instanceof MigrationError) io.err(e.message)
    else io.err(`could not use the database (${(e as { state?: string } | null)?.state ?? (e as { code?: string } | null)?.code ?? 'error'}); nothing was done after that`)
    return 1
  } finally {
    await db.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2), { out: l => console.log(l), err: l => console.error(l) }).then(code => {
    process.exitCode = code
  })
}
