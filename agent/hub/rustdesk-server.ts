import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ServerStatus } from '../../shared/agent-api.ts'
import { statePaths, type Ports, type StatePaths } from '../config.ts'
import { dailyFile, log as rootLog, type DailyFile, type Logger } from '../log.ts'
import { primaryLan } from '../net.ts'
import { stopStale, type StaleOptions } from './stale-servers.ts'
import { listZip, readZipEntry } from './zip-read.ts'

// The hub's RustDesk servers: unmodified hbbs and hbbr 1.1.16, fetched sha256-pinned and
// supervised as child processes (agent/SPEC.md › hbbs/hbbr). Source references are to
// rustdesk-server 1.1.16 (design/features/F-004-research-round2.json).
// Windows runs hbbs.exe / hbbr.exe from the windows zip (unpacked with tar.exe); LINUX (x86_64) runs hbbs / hbbr from rustdesk-server-linux-amd64.zip (unpacked by agent/hub/zip-read.ts, no tool
// needed), and stops leftovers of an agent that died hard (agent/hub/stale-servers.ts), because Linux has no job object that kills the children with the agent. Other systems: no pinned build, said in words.

export interface Release {
  version: string
  url: string
  size: number
  sha256: string
  /** The two programs we take from the zip, by the name they get in the folder (hbbs.exe / hbbr.exe on Windows, hbbs / hbbr on Linux), with their sizes. */
  exes: Record<string, number>
  /** Where each one is INSIDE the zip when the zip has a fixed layout (Linux: amd64/hbbs). Without it the zip is searched by file name (Windows). */
  entries?: Record<string, string>
}

export const RELEASE: Release = {
  version: '1.1.16',
  url: 'https://github.com/rustdesk/rustdesk-server/releases/download/1.1.16/rustdesk-server-windows-x86_64-unsigned.zip',
  size: 11_909_626,
  sha256: 'b865a3a62fc8755b45480c508f1c4871c3338590408dda8c58c7e9c373b7adb0',
  exes: { 'hbbs.exe': 7_094_784, 'hbbr.exe': 2_905_088 },
}

/** The Linux x86_64 build of the same release: 6,013,895 bytes. The sha256 was taken with sha256sum of the downloaded file and equals the digest GitHub itself lists for the asset (6 Dec 2026). */
export const RELEASE_LINUX_X64: Release = {
  version: '1.1.16',
  url: 'https://github.com/rustdesk/rustdesk-server/releases/download/1.1.16/rustdesk-server-linux-amd64.zip',
  size: 6_013_895,
  sha256: '0565c41affe6c3f409b0bddfaf5a24ccbf3f64f5f8e3fec250b69a0d5f6bdbcf',
  exes: { hbbs: 9_678_448, hbbr: 3_372_192 },
  entries: { hbbs: 'amd64/hbbs', hbbr: 'amd64/hbbr' },
}

/** The pinned build for a system, or an error in words: nothing else is ever downloaded. */
export function releaseFor(platform: NodeJS.Platform = process.platform, arch: string = process.arch): Release {
  if (platform === 'win32' && arch === 'x64') return RELEASE
  if (platform === 'linux' && arch === 'x64') return RELEASE_LINUX_X64
  throw new Error(`There is no pinned rustdesk-server ${RELEASE.version} build for ${platform}/${arch}: only Windows x64 and Linux x64 have one.`)
}

/** The file name of hbbs or hbbr on a system. */
export const exeName = (name: 'hbbs' | 'hbbr', platform: NodeJS.Platform = process.platform): string => (platform === 'win32' ? `${name}.exe` : name)

const TAR = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
const run = promisify(execFile)

// ---------------------------------------------------------------------------------------
// Fetch

export interface EnsureOptions {
  /** Where hbbs and hbbr go. Default: the canonical rustdesk-server folder of the app (%LOCALAPPDATA%\shubham-agentic\rustdesk-server, or ~/.local/share/shubham-agentic/rustdesk-server). */
  dir?: string
  /** A local copy of the release zip, used instead of downloading. It is checked the same way. */
  zip?: string
  log?: Logger
  /** Tests: another pin (a small fake zip). */
  release?: Release
  /** Tests: act as another system (the pinned build, the names and the way the zip is unpacked follow it). Default: this one. */
  platform?: NodeJS.Platform
  arch?: string
}

export interface Binaries {
  dir: string
  hbbs: string
  hbbr: string
  /** False when both were already there with the right sizes. */
  fetched: boolean
}

function hasExes(dir: string, release: Release) {
  return Object.entries(release.exes).every(([name, size]) => {
    try {
      return statSync(path.join(dir, name)).size === size
    } catch {
      return false
    }
  })
}

function checkZip(data: Buffer, release: Release, from: string) {
  if (data.length !== release.size) throw new Error(`Refusing ${from}: ${data.length} bytes, expected ${release.size}`)
  const sha256 = createHash('sha256').update(data).digest('hex')
  if (sha256 !== release.sha256) throw new Error(`Refusing ${from}: sha256 ${sha256}, expected ${release.sha256}`)
}

async function download(release: Release, log: Logger): Promise<Buffer> {
  log.info(`downloading rustdesk-server ${release.version} (${(release.size / 1e6).toFixed(1)} MB) from ${release.url}`)
  const res = await fetch(release.url, { redirect: 'follow', signal: AbortSignal.timeout(5 * 60_000) })
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status} for ${release.url}`)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared && declared !== release.size) throw new Error(`Refusing the download: ${declared} bytes, expected ${release.size}`)
  // Collected with a cap, so a wrong or hostile answer can't fill memory.
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.byteLength
    if (size > release.size) throw new Error(`Refusing the download: more than ${release.size} bytes`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function findFile(root: string, name: string): string | null {
  const hit = readdirSync(root, { recursive: true, encoding: 'utf8' }).find(rel => path.basename(rel).toLowerCase() === name)
  return hit ? path.join(root, hit) : null
}

/**
 * Makes sure hbbs and hbbr (hbbs.exe and hbbr.exe on Windows) are in `dir` (npm run setup:hub). Skips when both are there
 * with the right sizes; otherwise downloads the pinned zip, refuses it on any size or sha256
 * mismatch, takes the two programs out (Windows: tar.exe in a temp folder; Linux: agent/hub/zip-read.ts,
 * no tool) and puts them in `dir`, executable on Linux.
 */
export async function ensureBinaries(opts: EnsureOptions = {}): Promise<Binaries> {
  const platform = opts.platform ?? process.platform
  const release = opts.release ?? releaseFor(platform, opts.arch)
  const log = opts.log ?? rootLog.child('setup')
  const dir = opts.dir ?? statePaths().rustdeskServerBin
  const out = { dir, hbbs: path.join(dir, exeName('hbbs', platform)), hbbr: path.join(dir, exeName('hbbr', platform)) }
  if (hasExes(dir, release)) return { ...out, fetched: false }

  const data = opts.zip ? readFileSync(opts.zip) : await download(release, log)
  checkZip(data, release, opts.zip ?? 'the download')
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sad-rustdesk-server-'))
  try {
    // Every file is first made in the temp folder or in memory and checked there; only then does anything go to `dir`.
    const staged: Array<[name: string, from: string]> = []
    if (platform === 'win32') {
      const zip = path.join(tmp, 'server.zip')
      const extracted = path.join(tmp, 'x')
      writeFileSync(zip, data)
      mkdirSync(extracted)
      await run(TAR, ['-xf', zip, '-C', extracted], { windowsHide: true })
      for (const [name, size] of Object.entries(release.exes)) {
        const found = findFile(extracted, name)
        if (!found) throw new Error(`${name} is not in the rustdesk-server ${release.version} zip`)
        const actual = statSync(found).size
        if (actual !== size) throw new Error(`${name} in the zip is ${actual} bytes, expected ${size}`)
        staged.push([name, found])
      }
    } else {
      const entries = listZip(data)
      for (const [name, size] of Object.entries(release.exes)) {
        const inside = release.entries?.[name] ?? name
        const entry = entries.find(e => e.name === inside)
        if (!entry) throw new Error(`${name} is not in the rustdesk-server ${release.version} zip`)
        if (entry.size !== size) throw new Error(`${name} in the zip is ${entry.size} bytes, expected ${size}`)
        const bytes = readZipEntry(data, entry)
        const from = path.join(tmp, name)
        writeFileSync(from, bytes)
        staged.push([name, from])
      }
    }
    mkdirSync(dir, { recursive: true })
    for (const [name, from] of staged) {
      // Copied beside, then renamed: a half-copied program never has the real name.
      const dest = path.join(dir, name)
      copyFileSync(from, `${dest}.part`)
      if (platform !== 'win32') chmodSync(`${dest}.part`, 0o755)
      renameSync(`${dest}.part`, dest)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  log.info(`${exeName('hbbs', platform)} and ${exeName('hbbr', platform)} ${release.version} verified and copied to ${dir}`)
  return { ...out, fetched: true }
}

// ---------------------------------------------------------------------------------------
// The command lines, env and output, kept pure for the tests

type Name = 'hbbs' | 'hbbr'

/** `hbbs.exe -p <hbbs> -r <publicHost>:<hbbr> --mask <lanCidr> -k _ -c hbbs.ini` */
export function hbbsArgs(o: { hbbsPort: number; hbbrPort: number; publicHost: string; lanCidr: string }): string[] {
  return ['-p', String(o.hbbsPort), '-r', `${o.publicHost}:${o.hbbrPort}`, '--mask', o.lanCidr, '-k', '_', '-c', 'hbbs.ini']
}

/** `hbbr.exe -p <hbbr> -k _`: it loads the key hbbs wrote in the same folder. */
export function hbbrArgs(hbbrPort: number): string[] {
  return ['-p', String(hbbrPort), '-k', '_']
}

/**
 * hbbs reads local-ip only from .env or -c (rendezvous_server.rs:119-129). With --mask it is
 * the relay address handed to LAN peers, so it carries hbbr's port.
 */
export function hbbsIni(lanAddress: string, hbbrPort: number): string {
  return `local-ip=${lanAddress}:${hbbrPort}\n`
}

/**
 * Nothing inherited: a PORT or KEY in the agent's env would change hbbr's port or key
 * (hbbr.rs:25-41). DB_URL keeps the db in the working folder instead of RustDesk's own
 * config folder, and RUST_LOG must be in the real env (logging starts before .env is read).
 */
export function serverEnv(env: Record<string, string | undefined> = process.env, o: { platform?: NodeJS.Platform; home?: string } = {}): Record<string, string> {
  if ((o.platform ?? process.platform) !== 'win32') {
    // Linux: the same rule, nothing inherited. HOME is the servers' own working folder, so nothing is read or written in the person's real home; TMPDIR follows the agent's.
    return {
      PATH: '/usr/bin:/bin',
      HOME: o.home ?? env.TMPDIR ?? os.tmpdir(),
      TMPDIR: env.TMPDIR || os.tmpdir(),
      DB_URL: 'db_v2.sqlite3',
      RUST_LOG: 'info',
    }
  }
  const systemRoot = env.SystemRoot || 'C:\\Windows'
  const temp = env.TEMP || env.TMP || os.tmpdir()
  return {
    SystemRoot: systemRoot,
    TEMP: temp,
    TMP: env.TMP || temp,
    PATH: `${systemRoot}\\System32;${systemRoot}`,
    DB_URL: 'db_v2.sqlite3',
    RUST_LOG: 'info',
  }
}

/** The ports each one takes: hbbs P-1 (NAT test), P, P+2 (WebSocket); hbbr R, R+2 (WebSocket). */
export function serverPorts(name: Name, port: number): number[] {
  return name === 'hbbs' ? [port - 1, port, port + 2] : [port, port + 2]
}

/** The public key from a "Key: <base64>" log line (rendezvous_server.rs:1243, relay_server.rs:583). */
export function parseKeyLine(line: string): string | null {
  const m = /(?:^|[\s\]])Key: ([A-Za-z0-9+/]{43}=)\s*$/.exec(line)
  return m ? m[1] : null
}

// hbbs logs this after binding all its listeners (rendezvous_server.rs:150-165).
const HBBS_BOUND = /\bALWAYS_USE_RELAY=[YN]\s*$/
// hbbr logs "Start" just before binding (relay_server.rs:91-96); a bind failure exits at once.
const HBBR_START = /\]\s*Start\s*$/

/** The trimmed id_ed25519.pub, or null unless both key files are there. */
function readPublicKey(dir: string): string | null {
  try {
    if (!existsSync(path.join(dir, 'id_ed25519'))) return null
    const pub = readFileSync(path.join(dir, 'id_ed25519.pub'), 'utf8').trim()
    return pub || null
  } catch {
    return null
  }
}

// Windows lets a second socket with SO_REUSEADDR share a port another holds (hbbs's IPv4
// fallback does that, tcp.rs:226-262), so a busy port could go unnoticed. Check first.
// A PC with IPv6 switched off cannot listen on "::" (EAFNOSUPPORT / EADDRNOTAVAIL): that is not "busy", so it is asked again on 0.0.0.0 (hbbs and hbbr fall back to IPv4 the same way).
export function tcpPortFree(port: number, create: () => net.Server = () => net.createServer()): Promise<boolean> {
  const attempt = (host: '::' | '0.0.0.0') =>
    new Promise<boolean | 'no-ipv6'>(resolve => {
      const server = create()
      server.once('error', (e: NodeJS.ErrnoException) => resolve(host === '::' && (e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL') ? 'no-ipv6' : false))
      server.listen(host === '::' ? { port, host, ipv6Only: false, exclusive: true } : { port, host, exclusive: true }, () => server.close(() => resolve(true)))
    })
  return attempt('::').then(first => (first === 'no-ipv6' ? attempt('0.0.0.0').then(second => second === true) : first === true))
}

async function firstBusyPort(ports: number[]): Promise<number | null> {
  for (const port of ports) if (!(await tcpPortFree(port))) return port
  return null
}

// ---------------------------------------------------------------------------------------
// Supervise

export interface ServersConfig {
  ports: Pick<Ports, 'hbbs' | 'hbbr'>
  publicHost: string
  /** config.json's pin; detection otherwise. */
  lanAddress?: string | null
  paths: Pick<StatePaths, 'rustdeskServer' | 'rustdeskServerBin'>
}

export interface Lan {
  address: string
  cidr: string
}

interface Timing {
  /** For the key files, the "Key:" line and the listeners. */
  keyWaitMs: number
  backoffMs: number[]
  lanPollMs: number
  /** Running this long resets the backoff. */
  stableMs: number
  /** hbbr: alive this long after "Start" counts as bound. */
  settleMs: number
  /** How often a missing exe or a busy port is looked at again. */
  retryMs: number
}

const TIMING: Timing = {
  keyWaitMs: 10_000,
  backoffMs: [1000, 2000, 5000, 10_000, 30_000],
  lanPollMs: 10_000,
  stableMs: 60_000,
  settleMs: 1000,
  retryMs: 30_000,
}

export interface ServersOptions {
  /** Default cfg.paths.rustdeskServerBin. Tests keep it: every new exe path is a new firewall prompt. */
  exeDir?: string
  /** hbbs.ini, keys, db and logs/. Default cfg.paths.rustdeskServer; tests use a temp folder. */
  workDir?: string
  /** Tests: the LAN to use instead of detecting it. */
  lan?: () => Lan | null
  log?: Logger
  /** Called on every status change. */
  onChange?: (servers: ServerStatus[]) => void
  /** Tests: shorter waits. */
  timing?: Partial<Timing>
  /** Tests: run this instead of the exe, e.g. [process.execPath, 'fake.ts']; the real flags follow. */
  command?: Partial<Record<Name, string[]>>
  /** Tests: act as another system (the program names, the environment, the pdeathsig and the leftover search follow it). Default: this one. */
  platform?: NodeJS.Platform
  /**
   * LINUX only: the program that makes a child die with its parent (util-linux `setpriv`, run as `setpriv --pdeathsig SIGKILL -- <program> ...`). Default: found in /usr/bin or /bin when it exists;
   * null = none (a plain spawn). It is the first of two answers to "an agent killed hard leaves hbbs/hbbr behind", which Windows solves with its job object; the second is the leftover search at start.
   */
  pdeathsig?: string | null
  /** LINUX only: the search for leftover servers of an agent that died hard (agent/hub/stale-servers.ts). false = none; default: on, except when `command` stands in for the programs. */
  stale?: StaleOptions | false
}

/** util-linux's setpriv, when this PC has it. */
export function findSetpriv(exists: (p: string) => boolean = existsSync): string | null {
  return ['/usr/bin/setpriv', '/bin/setpriv', '/usr/local/bin/setpriv'].find(exists) ?? null
}

export interface Servers {
  status(): ServerStatus[]
  /** The trimmed id_ed25519.pub once hbbs has proven it runs with it; null before. */
  licenceKey(): string | null
  /** Resolves once both run; rejects on timeout or stop(), with each one's last error. */
  ready(timeoutMs?: number): Promise<void>
  /** Re-reads the LAN now (also done every 10 s); a new address or subnet restarts hbbs. */
  checkLan(): void
  /** Kills both and waits for them to exit. */
  stop(): Promise<void>
}

interface Slot {
  name: Name
  port: number
  state: ServerStatus['state']
  child: ChildProcess | null
  pid: number | null
  since: string | null
  restarts: number
  lastError: string | null
  /** Index into the backoff. */
  attempt: number
  /** A pending restart or retry. */
  timer: NodeJS.Timeout | null
  /** Between launch() and spawn (the port check is async). */
  launching: boolean
  /** Killed on purpose (LAN or key change): start again at once. */
  respawn: boolean
  out: DailyFile
}

/**
 * Starts hbbs, waits until it has proven it runs with a key, then starts hbbr, and keeps both
 * running (restart backoff 1, 2, 5, 10, 30 s). The children are not detached: they die with
 * the agent.
 */
export function startServers(cfg: ServersConfig, opts: ServersOptions = {}): Servers {
  const timing: Timing = { ...TIMING, ...opts.timing }
  const log = opts.log ?? rootLog.child('rustdesk-server')
  const platform = opts.platform ?? process.platform
  const exeDir = opts.exeDir ?? cfg.paths.rustdeskServerBin
  const workDir = opts.workDir ?? cfg.paths.rustdeskServer
  const pdeathsig = platform === 'linux' ? (opts.pdeathsig !== undefined ? opts.pdeathsig : findSetpriv()) : null
  const logDir = path.join(workDir, 'logs')
  const detectLan = opts.lan ?? (() => primaryLan({ lanAddress: cfg.lanAddress }))
  const waiters = new Set<() => void>()
  let lan: Lan | null = null
  let key: string | null = null
  let stopping = false
  let stopped: Promise<void> | null = null

  const slot = (name: Name, port: number): Slot => ({
    name, port, state: 'stopped', child: null, pid: null, since: null, restarts: 0, lastError: null,
    attempt: 0, timer: null, launching: false, respawn: false, out: dailyFile(logDir, name),
  })
  const hbbs = slot('hbbs', cfg.ports.hbbs)
  const hbbr = slot('hbbr', cfg.ports.hbbr)

  function status(): ServerStatus[] {
    return [hbbs, hbbr].map(s => ({
      name: s.name, state: s.state, pid: s.pid, ports: serverPorts(s.name, s.port), since: s.since, restarts: s.restarts, lastError: s.lastError,
    }))
  }

  function changed() {
    opts.onChange?.(status())
    for (const waiter of [...waiters]) waiter()
  }

  // `error` undefined keeps the last one: a server starting again still shows why it fell over.
  function setState(s: Slot, state: ServerStatus['state'], error?: string | null) {
    if (s.state !== state) s.since = new Date().toISOString()
    s.state = state
    if (error !== undefined) s.lastError = error
    changed()
  }

  function later(s: Slot, ms: number, fn: () => void) {
    if (s.timer) clearTimeout(s.timer)
    s.timer = setTimeout(() => {
      s.timer = null
      if (!stopping) fn()
    }, ms)
  }

  function crashed(s: Slot, why: string) {
    const delay = timing.backoffMs[Math.min(s.attempt, timing.backoffMs.length - 1)]
    s.attempt++
    log.warn(`${s.name} ${why}; starting it again in ${delay / 1000} s`)
    setState(s, 'crashed', why)
    later(s, delay, () => {
      s.restarts++
      void launch(s)
    })
  }

  // LINUX: leftovers of an agent that died hard are stopped (by exact process id, only OUR binary files) before the first start, so their ports are free. Not with stand-in programs: `command` is not a pinned binary.
  // (null when there is nothing to wait for: the first states are then still set before startServers returns, as main.ts and the tests rely on.)
  const staleDone: Promise<void> | null =
    // (by default only when there is a program file to compare with: with no hbbs and no hbbr in the folder there is nothing of ours that could still be running)
    platform === 'linux' && opts.stale !== false && (opts.stale !== undefined || (!opts.command && [exeName('hbbs', platform), exeName('hbbr', platform)].some(n => existsSync(path.join(exeDir, n)))))
      ? stopStale({ binaries: [path.join(exeDir, exeName('hbbs', platform)), path.join(exeDir, exeName('hbbr', platform))], ...(opts.stale ?? {}) }).then(
          found => {
            for (const f of found) log.warn(`a leftover ${path.basename(f.exe)} (pid ${f.pid}) of an agent that died was ${f.how === 'stopped' ? 'stopped' : f.how === 'killed' ? 'killed' : 'NOT stopped'}`)
          },
          e => log.warn(`could not look for leftover servers: ${e instanceof Error ? e.message : String(e)}`),
        )
      : null

  async function launch(s: Slot) {
    if (stopping || s.child || s.launching) return
    s.launching = true
    try {
      if (staleDone) {
        await staleDone
        if (stopping) return
      }
      await spawnServer(s)
    } catch (e) {
      // An unwritable working folder, or spawn() refusing outright: a crash like any other.
      if (!stopping && !s.child) crashed(s, `could not start: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      s.launching = false
    }
  }

  async function spawnServer(s: Slot) {
    const [file, ...pre] = opts.command?.[s.name] ?? [path.join(exeDir, exeName(s.name, platform))]
    if (!existsSync(file)) {
      setState(s, 'missing', `${path.basename(file)} is not in ${path.dirname(file)}. Run npm run setup:hub.`)
      later(s, timing.retryMs, () => void launch(s))
      return
    }
    let args: string[]
    if (s.name === 'hbbs') {
      // The mask decides "same LAN" in hbbs; without a LAN there is nothing to serve yet.
      if (!lan) {
        setState(s, 'stopped', 'This PC has no LAN address yet; hbbs starts when it has one.')
        return
      }
      mkdirSync(workDir, { recursive: true })
      writeFileSync(path.join(workDir, 'hbbs.ini'), hbbsIni(lan.address, cfg.ports.hbbr))
      args = hbbsArgs({ hbbsPort: s.port, hbbrPort: cfg.ports.hbbr, publicHost: cfg.publicHost, lanCidr: lan.cidr })
    } else {
      args = hbbrArgs(s.port)
    }

    setState(s, 'starting')
    const busy = await firstBusyPort(serverPorts(s.name, s.port))
    if (stopping) return
    if (busy !== null) {
      crashed(s, `cannot start: port ${busy} is in use by another program`)
      return
    }

    mkdirSync(workDir, { recursive: true })
    // LINUX: `setpriv --pdeathsig SIGKILL -- <program> ...` execs the program (same pid) and asks the kernel to KILL it when the agent's process dies, however it dies.
    const [exec, execArgs]: [string, string[]] = pdeathsig ? [pdeathsig, ['--pdeathsig', 'SIGKILL', '--', file, ...pre, ...args]] : [file, [...pre, ...args]]
    const child = spawn(exec, execArgs, {
      cwd: workDir,
      env: serverEnv(process.env, { platform, home: workDir }),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    s.child = child
    s.pid = child.pid ?? null
    if (child.pid) log.info(`${s.name} started (pid ${child.pid}): ${exeName(s.name, platform)} ${args.join(' ')}`)
    supervise(s, child)
  }

  function supervise(s: Slot, child: ChildProcess) {
    let done = false
    let failure: string | null = null
    let sawKey: string | null = null
    let bound = false
    let settling = false
    let lastLine = ''
    const timers: NodeJS.Timeout[] = []

    // The gate: a hbbs that could not write its key runs keyless and accepts anyone
    // (common.rs:107-155), so no key in time means stop it.
    const fail = (why: string) => {
      if (done || failure) return
      failure = why
      child.kill()
    }
    const gate = setTimeout(() => {
      if (sawKey && !bound) fail(`did not open its ports within ${timing.keyWaitMs / 1000} s`)
      else if (s.name === 'hbbs') fail(`started without a key: no id_ed25519/id_ed25519.pub and "Key:" line within ${timing.keyWaitMs / 1000} s. Is ${workDir} writable? Stopped it, since a keyless hbbs lets anyone in.`)
      else fail(`printed no "Key:" line within ${timing.keyWaitMs / 1000} s`)
    }, timing.keyWaitMs)
    timers.push(gate)

    const running = () => {
      for (const t of timers.splice(0)) clearTimeout(t)
      setState(s, 'running', null)
      log.info(`${s.name} running (pid ${child.pid}, ports ${serverPorts(s.name, s.port).join(', ')})`)
      timers.push(setTimeout(() => (s.attempt = 0), timing.stableMs))
    }

    const check = () => {
      if (done || failure || settling || s.state !== 'starting' || !sawKey || !bound) return
      if (s.name === 'hbbs') {
        const pub = readPublicKey(workDir)
        if (!pub) return fail(`printed a key but id_ed25519/id_ed25519.pub are not in ${workDir}`)
        if (pub !== sawKey) return fail('printed a key that differs from id_ed25519.pub')
        const rekeyed = key !== null && key !== pub
        key = pub
        running()
        if (rekeyed && hbbr.child) {
          // hbbr checks licence_key against the key it loaded at start (relay_server.rs:425-433).
          log.warn('hbbs has a new key; restarting hbbr so both use it')
          hbbr.respawn = true
          hbbr.child.kill()
        } else if (!hbbr.child && !hbbr.timer && !hbbr.launching) {
          // hbbr loads id_ed25519 at start, or makes its own if it is missing: only after hbbs.
          void launch(hbbr)
        }
      } else {
        if (sawKey !== key) return fail("loaded a different key than hbbs's id_ed25519.pub")
        settling = true
        clearTimeout(gate)
        timers.push(setTimeout(() => !done && !failure && running(), timing.settleMs))
      }
    }

    const onLine = (line: string) => {
      lastLine = line.trim() || lastLine
      const found = parseKeyLine(line)
      if (found) sawKey = found
      if (s.name === 'hbbs' ? HBBS_BOUND.test(line) : HBBR_START.test(line)) bound = true
      check()
    }

    for (const stream of [child.stdout, child.stderr]) {
      let partial = ''
      stream?.setEncoding('utf8')
      stream?.on('data', (text: string) => {
        s.out.write(text)
        const lines = (partial + text).split(/\r?\n/)
        partial = lines.pop() ?? ''
        for (const line of lines) onLine(line)
      })
      stream?.on('end', () => partial && onLine(partial))
    }

    const exited = (why: string) => {
      if (done) return
      done = true
      for (const t of timers.splice(0)) clearTimeout(t)
      if (s.child === child) {
        s.child = null
        s.pid = null
      }
      if (stopping) return setState(s, 'stopped')
      if (s.respawn) {
        s.respawn = false
        setState(s, 'starting')
        void launch(s)
        return
      }
      crashed(s, failure ?? (lastLine ? `${why}. Last output: ${lastLine.slice(0, 300)}` : why))
    }
    child.on('exit', (code, signal) => exited(signal ? `was killed (${signal})` : `exited with code ${code}`))
    child.on('error', e => {
      // No pid: it never started. Otherwise (a failed kill) it is still running.
      if (child.pid === undefined) exited(`could not start: ${e.message}`)
      else log.error(`${s.name}: ${e.message}`)
    })
  }

  function readLan(): Lan | null {
    const found = detectLan()
    return found ? { address: found.address, cidr: found.cidr } : null
  }

  function checkLan() {
    if (stopping) return
    const next = readLan()
    // No LAN for now (Wi-Fi dropped): keep what runs; nobody can reach it anyway.
    if (!next || (lan && next.address === lan.address && next.cidr === lan.cidr)) return
    const first = lan === null
    lan = next
    if (first) {
      if (!hbbs.child && !hbbs.timer) void launch(hbbs)
      return
    }
    log.info(`the LAN is now ${next.address} (${next.cidr}); restarting hbbs with it`)
    if (hbbs.child) {
      hbbs.respawn = true
      hbbs.child.kill()
    }
    // Otherwise a pending restart reads the new LAN when it runs.
  }

  async function stop() {
    stopping = true
    clearInterval(lanTimer)
    for (const s of [hbbs, hbbr]) {
      if (s.timer) clearTimeout(s.timer)
      s.timer = null
    }
    // Wait for 'close' (the output is flushed), not just 'exit'; give up after 5 s.
    await Promise.all(
      [hbbs, hbbr].map(s => {
        const child = s.child
        if (!child) {
          setState(s, s.state === 'missing' ? 'missing' : 'stopped')
          return
        }
        return new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5000)
          child.once('close', () => {
            clearTimeout(timer)
            resolve()
          })
          child.kill()
        })
      }),
    )
    await Promise.all([hbbs.out.close(), hbbr.out.close()])
    log.info('hbbs and hbbr stopped')
    changed()
  }

  function ready(timeoutMs = 20_000) {
    return new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => {
        clearTimeout(timer)
        waiters.delete(waiter)
        if (error) reject(error)
        else resolve()
      }
      const why = () => [hbbs, hbbr].map(s => `${s.name} ${s.state}${s.lastError ? ` (${s.lastError})` : ''}`).join('; ')
      const waiter = () => {
        if (hbbs.state === 'running' && hbbr.state === 'running') done()
        else if (stopping) done(new Error(`stopped before both ran: ${why()}`))
      }
      const timer = setTimeout(() => done(new Error(`hbbs/hbbr not running after ${timeoutMs / 1000} s: ${why()}`)), timeoutMs)
      waiters.add(waiter)
      waiter()
    })
  }

  // Start.
  if (existsSync(path.join(workDir, '.env'))) {
    log.warn(`${path.join(workDir, '.env')} exists: hbbs and hbbr read it, and it can change their settings`)
  }
  lan = readLan()
  const lanTimer = setInterval(checkLan, timing.lanPollMs)
  lanTimer.unref()
  void launch(hbbs)

  return {
    status,
    licenceKey: () => key,
    ready,
    checkLan,
    stop: () => (stopped ??= stop()),
  }
}
