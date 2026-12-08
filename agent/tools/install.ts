import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { PIN_HOSTS, pinProblems, platformKey, type PinnedTool, type ToolPin } from '../../shared/tool-versions.ts'
import { compareSemver } from '../../shared/pc-deps.ts'
import { apiError } from '../api.ts'
import { parseVersion } from '../codex/find.ts'
import { currentFile, exeOf, findPinned, readRecord, versionDir, type InstalledRecord, type PinnedProgram } from './pinned.ts'

// F-467 S1: install the app's own pinned copy of a tool (the Codex CLI) under <state>/tools/<tool>/<version>/, side by side with any other version, then switch current.json to it.
// Nothing here runs by itself: an owner presses Install on the Dependencies page (agent/tools/routes.ts) or runs agent/scripts/install-codex.ts (which also takes --file <package.tgz>
// for a PC with no internet: the package is put there by hand, e.g. by Taildrop, and checked exactly the same way).
//
// The order is the safety: download to a staging folder inside the tools folder (the same disk, so the last step is a rename) → the package's sha512 against the pinned one → unpack
// → the program's size and sha256 against the pinned ones → `--version` says the pinned version → only then it becomes <version>/ and current.json is switched. A failure at any step
// removes the staging folder and changes nothing that was there. A copy a chat is running is never replaced: a new version is a new folder, and a chat keeps the absolute path it started with.

const run = promisify(execFile)
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
const SPARE_BYTES = 200 * 1024 * 1024
const busy = new Set<string>()

export interface InstallLog {
  info(message: string): void
  warn(message: string): void
}
export interface InstallOptions {
  /** The tools folder (toolsRoot()). */
  root: string
  pin: ToolPin
  platform?: string
  arch?: string
  /** A package file already on this PC (the offline way); it is checked exactly like a download. */
  file?: string
  /** Fetch `url` into `to` (at most `maxBytes`). Left out: the registry over https. Tests give a fake. */
  download?: (url: string, to: string, maxBytes: number) => Promise<void>
  /** Unpack the package's contents (without its top folder) into `into`. Left out: the system's tar. */
  extract?: (tgz: string, into: string) => Promise<void>
  /** What `<exe> --version` says (the version number), or null. */
  versionOf?: (exe: string) => Promise<string | null>
  /** Copy the person's package file into staging (a test's fake can make the copy come out bigger than the file was). Left out: a plain copy. */
  copyFile?: (from: string, to: string) => void
  /** The version of the PC's OWN copy (not the app's), to refuse an install that would put the PC back to an older one. Left out: not asked. */
  ownVersion?: () => string | null
  /** Free bytes on the disk of `dir`, or null when it cannot be told. */
  freeBytes?: (dir: string) => number | null
  log?: InstallLog
  now?: () => number
}
export interface InstallResult {
  tool: string
  version: string
  path: string
  /** false: the app's copy of this version was already in place and as checked (nothing was done). */
  changed: boolean
  source: 'download' | 'file'
}

const mb = (n: number) => `${Math.ceil(n / 1024 / 1024)} MB`

async function hashFile(file: string, algorithm: 'sha256' | 'sha512'): Promise<string> {
  const h = createHash(algorithm)
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer)
  return algorithm === 'sha512' ? `sha512-${h.digest('base64')}` : h.digest('hex')
}

/** What a test may change about the download's rules (the real one never does): the allowed hosts, and whether plain http is allowed (a local test server). */
export interface DownloadRules {
  hosts?: readonly string[]
  http?: boolean
}

/**
 * The registry over https, from the pinned address's own host ONLY. The address is checked BEFORE anything is sent (https and a pinned host), and a redirect is never followed
 * (`redirect: 'error'`): following it would send one request to whatever address it names (another host, an internal address) before the check could refuse it. No credentials, a size
 * limit that stops the stream the moment it is passed, an overall time limit.
 */
export async function downloadPackage(url: string, to: string, maxBytes: number, rules: DownloadRules = {}): Promise<void> {
  const hosts = rules.hosts ?? PIN_HOSTS
  let u: URL | null = null
  try {
    u = new URL(url)
  } catch {
    // refused below
  }
  if (!u || (u.protocol !== 'https:' && !rules.http) || !hosts.includes(u.hostname)) throw apiError(502, 'The package came from a different address than the pinned one, so it was refused.')
  let res: Response
  try {
    res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30 * 60_000), headers: { 'user-agent': 'app-tool-install' } })
  } catch {
    throw apiError(502, 'The package server could not be reached, or it tried to send the request somewhere else (a redirect), so nothing was downloaded.')
  }
  if (!res.ok || !res.body) throw apiError(502, `The package server answered ${res.status}.`)
  let got = 0
  const limit = new Transform({
    transform(chunk: Buffer, _enc, done) {
      got += chunk.length
      done(got > maxBytes ? new Error('too big') : null, chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(res.body as never), limit, createWriteStream(to, { flags: 'wx' }))
  } catch (e) {
    throw apiError(502, e instanceof Error && e.message === 'too big' ? `The download is bigger than the ${mb(maxBytes)} the pin allows, so it was stopped.` : 'The download did not finish.')
  }
}

async function unpack(tgz: string, into: string): Promise<void> {
  mkdirSync(into, { recursive: true })
  await run(TAR, ['-xzf', tgz, '-C', into, '--strip-components=1'], { timeout: 10 * 60_000, windowsHide: true, maxBuffer: 1024 * 1024 })
}

async function exeVersion(exe: string): Promise<string | null> {
  try {
    const r = await run(exe, ['--version'], { timeout: 20_000, windowsHide: true, encoding: 'utf8' })
    return parseVersion(`${r.stdout}`)
  } catch {
    return null
  }
}

function freeOn(dir: string): number | null {
  try {
    const s = statfsSync(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    return null
  }
}

function writeRecord(root: string, tool: PinnedTool, record: InstalledRecord): void {
  const file = currentFile(root, tool)
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n')
  renameSync(tmp, file)
}

const program = (r: InstalledRecord): PinnedProgram => ({ version: r.version, exePath: r.exePath, exeSize: r.exeSize, exeMtimeMs: r.exeMtimeMs, exeSha256: r.exeSha256 })

/**
 * Leftovers of an install that was ended (a staging folder, a set-aside folder) go when they are a day old. NO version folder is ever removed (S1, Lead 8 Dec 2026): a chat that
 * runs a copy may start helpers from its folder later (bwrap, rg), and nothing here can tell which chats run what. Every version stays; the record keeps the one before as the way back.
 */
function sweepLeftovers(root: string, tool: PinnedTool, now: number): void {
  const dir = path.join(root, tool)
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!/^\.(staging|old)-/.test(name)) continue
    const full = path.join(dir, name)
    try {
      if (now - statSync(full).mtimeMs > 24 * 3600_000) rmSync(full, { recursive: true, force: true })
    } catch {
      // still in use: next time
    }
  }
}

export async function installPinned(o: InstallOptions): Promise<InstallResult> {
  const tool = o.pin.tool
  const key = platformKey(o.platform ?? process.platform, o.arch ?? process.arch)
  if (!key) throw apiError(409, `The app has no pinned ${tool} copy for this PC's system (${o.platform ?? process.platform}, ${o.arch ?? process.arch}).`)
  const problems = pinProblems(o.pin, key)
  if (problems.length) throw apiError(409, `This build's pinned ${tool} copy is not complete (${problems[0]}), so nothing was installed.`)
  const pin = o.pin.platforms[key]
  const now = o.now ?? Date.now
  if (busy.has(o.root)) throw apiError(409, 'An install is already running on this PC.')
  busy.add(o.root)
  const toolDir = path.join(o.root, tool)
  const staging = path.join(toolDir, `.staging-${randomBytes(6).toString('hex')}`)
  try {
    // Already in place and as it was checked: nothing to do (so pressing Install twice is the same answer).
    const have = findPinned(o.root, tool)
    if (have.state === 'ok' && have.version === o.pin.version && have.record.exeSha256 === pin.exeSha256) return { tool, version: have.version, path: have.path, changed: false, source: have.record.source }
    // Never a downgrade: the app's own copy, or the PC's own, is NEWER than this build's pin: nothing is installed, so the app never puts a PC back to an older one.
    if (have.state !== 'none' && compareSemver(have.version, o.pin.version) > 0) throw apiError(409, `The app's own ${tool} copy here (${have.version}) is newer than the one this build pins (${o.pin.version}), so nothing was changed.`)
    const mine = o.ownVersion?.() ?? null
    if (mine && compareSemver(mine, o.pin.version) > 0) throw apiError(409, `This PC's own ${tool} (${mine}) is newer than the one this build pins (${o.pin.version}), so nothing was changed.`)

    mkdirSync(toolDir, { recursive: true })
    const free = (o.freeBytes ?? freeOn)(toolDir)
    const need = pin.unpackedBytes + pin.maxBytes + SPARE_BYTES
    if (free !== null && free < need) throw apiError(409, `There is not enough free space on this PC's disk: the install needs about ${mb(need)} and ${mb(free)} are free.`)

    mkdirSync(staging, { recursive: true })
    let tgz: string
    let source: 'download' | 'file'
    if (o.file) {
      let st
      try {
        st = statSync(o.file)
      } catch {
        throw apiError(400, 'That package file is not there.')
      }
      if (!st.isFile() || st.size > pin.maxBytes) throw apiError(400, 'That is not the package file this build expects (wrong kind or too big).')
      // The person's file is COPIED into the staging folder first: the checksum is taken of the copy and the unpacking reads the copy, so the file cannot change between the check and its use.
      tgz = path.join(staging, 'package.tgz')
      try {
        ;(o.copyFile ?? copyFileSync)(o.file, tgz)
        if (statSync(tgz).size > pin.maxBytes) throw new Error('too big')
      } catch {
        throw apiError(400, 'That package file could not be read (or it grew while it was copied).')
      }
      source = 'file'
    } else {
      tgz = path.join(staging, 'package.tgz')
      source = 'download'
      o.log?.info(`installing ${tool} ${o.pin.version}: downloading the package`)
      await (o.download ?? downloadPackage)(pin.url, tgz, pin.maxBytes)
    }
    if ((await hashFile(tgz, 'sha512')) !== pin.integrity) throw apiError(502, `The package does not match the checksum this build pins for ${tool} ${o.pin.version}, so nothing was installed.`)

    const unpacked = path.join(staging, 'unpacked')
    o.log?.info(`installing ${tool} ${o.pin.version}: unpacking`)
    try {
      await (o.extract ?? unpack)(tgz, unpacked)
    } catch {
      throw apiError(502, 'The package could not be unpacked, so nothing was installed.')
    }
    const exe = path.join(unpacked, ...pin.exePath.split('/'))
    let st
    try {
      st = statSync(exe)
    } catch {
      throw apiError(502, `The package has no program at the pinned place (${pin.exePath}), so nothing was installed.`)
    }
    if (!st.isFile() || st.size !== pin.exeSize || (await hashFile(exe, 'sha256')) !== pin.exeSha256) throw apiError(502, `The program in the package is not the one this build pins for ${tool} ${o.pin.version}, so nothing was installed.`)
    if (process.platform !== 'win32') chmodSync(exe, 0o755)
    const said = await (o.versionOf ?? exeVersion)(exe)
    if (said !== o.pin.version) throw apiError(502, `The program says it is ${said ?? 'no version'}, not ${o.pin.version}, so nothing was installed.`)

    // In place: a new folder for this version (an old one of the same version is set aside, never changed), then the record is switched.
    const target = versionDir(o.root, tool, o.pin.version)
    let aside: string | null = null
    try {
      if (existsSync(target)) {
        aside = path.join(toolDir, `.old-${randomBytes(6).toString('hex')}`)
        renameSync(target, aside)
      }
      renameSync(unpacked, target)
    } catch {
      if (aside && !existsSync(target)) {
        try {
          renameSync(aside, target)
        } catch {
          // left as .old-...; the record still names the version it named
        }
      }
      throw apiError(500, 'The program could not be moved into place (is it in use?), so nothing was changed.')
    }
    const placed = statSync(path.join(target, ...pin.exePath.split('/')))
    const before = readRecord(o.root, tool)
    const record: InstalledRecord = {
      version: o.pin.version,
      exePath: pin.exePath,
      exeSize: placed.size,
      exeMtimeMs: placed.mtimeMs,
      exeSha256: pin.exeSha256,
      installedAt: new Date(now()).toISOString(),
      source,
      previous: before && before.version !== o.pin.version ? program(before) : before?.previous ?? null,
    }
    writeRecord(o.root, tool, record)
    // The folder this install set aside (the same version, replaced) is the only thing removed at once; other leftovers when a day old.
    if (aside) rmSync(aside, { recursive: true, force: true })
    sweepLeftovers(o.root, tool, now())
    o.log?.info(`installed ${tool} ${record.version} (${source})`)
    return { tool, version: record.version, path: exeOf(o.root, tool, record) ?? target, changed: true, source }
  } finally {
    rmSync(staging, { recursive: true, force: true })
    busy.delete(o.root)
  }
}
