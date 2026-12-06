import { existsSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'

// LINUX relay: a hbbs / hbbr left running by an agent that died hard (kill -9, a crash, the PC's out-of-memory killer) keeps its ports, and the next start would loop on "port in use". On Windows the children
// die with the agent (Node's job object); on Linux nothing does that, which the existing hub test "an agent killed hard leaves no hbbs/hbbr behind" proved on the Z800 (6 Dec 2026: it timed out).
// So, at start, this finds such leftovers by EXACT process id: a process of this user whose /proc/<pid>/exe is OUR pinned binary file (the same path the supervisor runs, or that path with " (deleted)" when
// the file was replaced under it), never by name or command line, and never another program. It stops them (TERM, then KILL after a grace) and says which.

export interface ProcView {
  pids(): number[]
  /** The path /proc/<pid>/exe points to, or null when it cannot be read. */
  exe(pid: number): string | null
  /** The owner of the process, or null. */
  uid(pid: number): number | null
  alive(pid: number): boolean
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void
}

export const realProc: ProcView = {
  pids: () => {
    try {
      return readdirSync('/proc')
        .filter(n => /^\d+$/.test(n))
        .map(Number)
    } catch {
      return []
    }
  },
  exe: pid => {
    try {
      return readlinkSync(`/proc/${pid}/exe`)
    } catch {
      return null
    }
  },
  uid: pid => {
    try {
      return statSync(`/proc/${pid}`).uid
    } catch {
      return null
    }
  },
  alive: pid => {
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      return (e as { code?: string }).code === 'EPERM'
    }
  },
  kill: (pid, signal) => process.kill(pid, signal),
}

export interface StaleOptions {
  proc?: ProcView
  /** The user the servers run as (default: this process's). */
  uid?: number
  /** Never touched (default: this process). */
  selfPid?: number
  /** How long a stopped server may take to go before it is killed (default 3000 ms). */
  graceMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface StaleFound {
  pid: number
  exe: string
  how: 'stopped' | 'killed' | 'still running'
}

/** The paths of the pinned binaries, with a link in them resolved: what /proc/<pid>/exe shows is always the real path. */
function realPaths(binaries: string[]): Set<string> {
  const out = new Set<string>()
  for (const b of binaries) {
    out.add(b)
    try {
      if (existsSync(b)) out.add(realpathSync(b))
    } catch {
      // the plain path stays
    }
  }
  return out
}

export async function stopStale(o: { binaries: string[] } & StaleOptions): Promise<StaleFound[]> {
  const proc = o.proc ?? realProc
  const uid = o.uid ?? process.getuid?.()
  const self = o.selfPid ?? process.pid
  const grace = o.graceMs ?? 3000
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  if (uid === undefined) return []
  const ours = realPaths(o.binaries)
  const found: StaleFound[] = []
  for (const pid of proc.pids()) {
    if (pid === self || pid <= 1) continue
    const exe = proc.exe(pid)
    if (exe === null) continue
    const path = exe.endsWith(' (deleted)') ? exe.slice(0, -' (deleted)'.length) : exe
    if (!ours.has(path)) continue
    if (proc.uid(pid) !== uid) continue
    try {
      proc.kill(pid, 'SIGTERM')
    } catch {
      continue
    }
    let how: StaleFound['how'] = 'stopped'
    for (let waited = 0; proc.alive(pid) && waited < grace; waited += 100) await sleep(100)
    if (proc.alive(pid)) {
      try {
        proc.kill(pid, 'SIGKILL')
      } catch {
        // it went just now
      }
      how = 'killed'
      for (let waited = 0; proc.alive(pid) && waited < 1000; waited += 100) await sleep(100)
      if (proc.alive(pid)) how = 'still running'
    }
    found.push({ pid, exe: path, how })
  }
  return found
}
