import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { CONTROL_MAX_LINE, CONTROL_REASONS } from './fuse-control.ts'

// F-436 (Linux CRM Files folder), slice 1: the TRANSPORT of the control protocol (fuse-control.ts): a UNIX-DOMAIN SOCKET in a folder of the person's own, and nothing on any TCP port. The only check of WHO
// connects is the folder: a unix socket can be connected to only by someone who may write to its file, and the folder is the person's own with mode 0700, so nobody else can reach it (root aside). Node has no
// SO_PEERCRED call, so the folder is checked at start instead (owner = this process's user, no symlink, no group or world access) and the socket file itself is made 0600. Linux only: the socket is never
// started on Windows (the Windows drive does not use it). Dormant: nothing imports it yet.
//
// One request line per connection, one answer line back, then the connection is closed; a request that never ends its line is cut after `idleMs`, and a line longer than CONTROL_MAX_LINE is answered "too long"
// and the connection is dropped, so a client cannot hold memory or a slot.

export const SOCKET_NAME = 'crm-files.sock'

/** A unix socket's path may be at most 107 bytes (sun_path is 108 with its end). */
export const SOCKET_PATH_MAX = 107

/** Why this socket path cannot be used, or null. */
export const checkSocketPath = (socketPath: string): string | null => (Buffer.byteLength(socketPath) > SOCKET_PATH_MAX ? 'the control socket path is too long for a unix socket (107 bytes at most)' : null)

/**
 * S3 + H6 (Agent 14's reads): where the socket's folder lives. Under the person's own runtime folder (: 0700, theirs, cleared at logout) when it is an absolute path, else under the app's own state
 * folder; never under /tmp or any shared place. ONE PER MOUNT POINT: two instances of the app on one PC (Dev and Build) would otherwise take each other's socket, because a start removes a socket file it finds.
 */
export function controlDirFor(o: { xdgRuntimeDir?: string; stateDir: string; mountpoint: string }): string {
  const tag = createHash('sha256').update(o.mountpoint).digest('hex').slice(0, 10)
  const base = o.xdgRuntimeDir && o.xdgRuntimeDir.startsWith('/') ? o.xdgRuntimeDir : o.stateDir
  return path.posix.join(base, `crm-files-${tag}`)
}

export interface DirFacts {
  isDirectory: boolean
  isSymlink: boolean
  uid: number
  /** The permission bits (stat.mode & 0o777). */
  mode: number
}

/** May the socket live in this folder? Pure: the facts come from lstat. */
export function checkSocketDir(f: DirFacts, myUid: number): { ok: true } | { ok: false; reason: string } {
  if (f.isSymlink) return { ok: false, reason: 'the folder for the control socket is a link' }
  if (!f.isDirectory) return { ok: false, reason: 'the folder for the control socket is not a folder' }
  if (f.uid !== myUid) return { ok: false, reason: 'the folder for the control socket belongs to someone else' }
  if ((f.mode & 0o077) !== 0) return { ok: false, reason: 'the folder for the control socket can be reached by other people' }
  return { ok: true }
}

const factsOf = (dir: string): DirFacts => {
  const s = lstatSync(dir)
  return { isDirectory: s.isDirectory(), isSymlink: s.isSymbolicLink(), uid: s.uid, mode: s.mode & 0o777 }
}

export interface ControlServerOptions {
  /** The person's own folder for the socket (for example $XDG_RUNTIME_DIR/<app>): made with mode 0700 when missing. */
  dir: string
  handler: (requestLine: string) => Promise<string>
  /** The user id of this process (tests: another). */
  uid?: number
  /** The time a client has to send its request line, counted from the connect and NOT reset by bytes: after it the connection is cut (default 10 s). */
  idleMs?: number
  /** The time the handler may take once the line is read (default 60 s): past it the client is answered "taking too long" and the work goes on behind. */
  handlerMs?: number
  /** T2 (Agent 14's wiring read): after the answer is sent the connection is destroyed after this many ms if the client has not closed it (default 2 s): a client that never closes cannot keep a slot. */
  graceMs?: number
  /** The most connections open at once (default 16). */
  maxConnections?: number
  log?: (line: string) => void
}

export interface ControlServer {
  /** The socket file's path. */
  socketPath: string
  /** How many connections are open now (a test and a diagnostic: the grace timer of an answered connection is seen through it). */
  connections(): Promise<number>
  stop(): Promise<void>
}

export async function startControlServer(o: ControlServerOptions): Promise<ControlServer> {
  if (process.platform === 'win32') throw new Error('the control socket is for Linux only')
  const myUid = o.uid ?? process.getuid?.()
  if (myUid === undefined) throw new Error('the person\'s user id is not available')
  mkdirSync(o.dir, { recursive: true, mode: 0o700 })
  // a folder that already existed may have looser permissions: tighten once, then it must pass the check
  const first = factsOf(o.dir)
  if (first.isDirectory && !first.isSymlink && first.uid === myUid && (first.mode & 0o077) !== 0) chmodSync(o.dir, 0o700)
  const dirOk = checkSocketDir(factsOf(o.dir), myUid)
  if (!dirOk.ok) throw new Error(dirOk.reason)
  // the REAL path (a link in a parent of the folder is resolved): that is where the socket really is, and its length is what the kernel counts
  const socketPath = path.join(realpathSync(o.dir), SOCKET_NAME)
  const tooLong = checkSocketPath(socketPath)
  if (tooLong) throw new Error(tooLong)
  // the folder is ours alone: a socket file left by a crash is removed
  if (existsSync(socketPath)) unlinkSync(socketPath)
  const idleMs = o.idleMs ?? 10_000
  const handlerMs = o.handlerMs ?? 60_000
  const graceMs = o.graceMs ?? 2_000
  const open = new Set<net.Socket>()

  const server = net.createServer(conn => {
    open.add(conn)
    conn.on('error', () => conn.destroy())
    // S1 + S2 (Agent 14's second read): the time to SEND the line is a hard deadline from the connect, NOT reset by every byte (a client that drips a byte every few seconds is cut), and it is cleared
    // the moment the line is complete: from then on the handler has its own, longer limit, so a slow Keep is no longer cut off with its answer lost.
    const lineTimer = setTimeout(() => conn.destroy(), idleMs)
    conn.on('close', () => {
      open.delete(conn)
      clearTimeout(lineTimer)
    })
    // T2: an answered connection has a timer too: the answer is sent, and the connection is closed by us if the client does not close it
    const finish = (text: string) => {
      conn.end(text)
      const grace = setTimeout(() => conn.destroy(), graceMs)
      grace.unref?.()
      conn.once('close', () => clearTimeout(grace))
    }
    let buf = Buffer.alloc(0)
    let done = false
    const answer = (text: string) => {
      if (done) return
      done = true
      clearTimeout(lineTimer)
      finish(text)
    }
    conn.on('data', chunk => {
      if (done) return
      buf = Buffer.concat([buf, chunk])
      const at = buf.indexOf(0x0a)
      if (at < 0 && buf.length > CONTROL_MAX_LINE) {
        answer(`${JSON.stringify({ ok: false, reason: CONTROL_REASONS.tooLong })}\n`)
        return
      }
      if (at < 0) return
      const text = buf.subarray(0, at).toString('utf8')
      done = true
      clearTimeout(lineTimer)
      let handlerTimer: ReturnType<typeof setTimeout> | undefined
      const slow = new Promise<string>(resolve => {
        handlerTimer = setTimeout(() => resolve(`${JSON.stringify({ ok: false, reason: CONTROL_REASONS.slow })}\n`), handlerMs)
      })
      Promise.race([o.handler(text), slow]).then(
        out => {
          clearTimeout(handlerTimer)
          finish(out)
        },
        () => {
          clearTimeout(handlerTimer)
          finish(`${JSON.stringify({ ok: false, reason: CONTROL_REASONS.notUnderstood })}\n`)
        },
      )
    })
  })
  // S2: a cap on the connections open at once (only the person can connect, so this is robustness, not security)
  server.maxConnections = o.maxConnections ?? 16
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      resolve()
    })
  })
  chmodSync(socketPath, 0o600)
  o.log?.(`control socket at ${socketPath}`)

  return {
    socketPath,
    connections: () => new Promise<number>(resolve => server.getConnections((_e, n) => resolve(n ?? 0))),
    async stop() {
      for (const c of open) c.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
      try {
        unlinkSync(socketPath)
      } catch {
        // already gone
      }
    },
  }
}
