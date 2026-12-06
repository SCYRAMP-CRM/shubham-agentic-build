import { mkdirSync, openSync, closeSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeAtomic } from './config.ts'

// 5 Dec 2026 (Update on Shubham_Alter failed now and then; two supervisors, the guard and a Git Bash window's start.sh, each ran its own agent): ONE agent per state folder.
// An agent that finds another one serving the same folder must leave BEFORE it touches anything the other one owns: the drive's, the cloud folder's and the pool's stop markers
// and crash counters, the spool, the config, the log. (The second agent used to start all that and only then fail to bind the API port, every 6 seconds: its "stopped too often"
// count switched the drive off.) The loser leaves with ANOTHER_AGENT_EXIT_CODE and ONE log line; agent/main.ts does it first thing, before createBuild and startAgent.
//
// <state>/agent/instance.json says who serves it: { pid, startedAt, updatedAt, bootAt }. It is made with the exclusive flag (two agents starting in the same instant: one wins) and its
// holder writes `updatedAt` every 30 s. A lock is the holder's while ALL of these hold: its process exists, it wrote within the last 3 minutes (six beats), and it was written in
// THIS boot of the PC. A PID alone would hold the folder against a number that Windows gave to another program (after a restart of the PC the same small numbers come round again,
// and the app would stay down until that other program ended); the time alone would let go of a busy one. A holder that was let go of wrongly (its event loop was blocked for 3
// minutes, the PC's clock was set) is no harm: the second agent also asks the API port (agent/main.ts), which a living agent answers whatever its loop is doing.
// Taking over a dead lock goes through a guard directory (instance.json.take, made with mkdir, which is atomic): two agents that both found the dead lock must not both delete
// and both create. A guard left by a process that died in the middle is let go after 10 s.

export const INSTANCE_HEARTBEAT_MS = 30_000
export const INSTANCE_STALE_MS = 3 * 60_000
/** Two readings of "when this PC started" (now minus its uptime) this far apart are the same boot: the clock and the uptime counter are two clocks. */
export const BOOT_TOLERANCE_MS = 60_000
const GUARD_STALE_MS = 10_000
export const instanceFile = (agentDir: string): string => path.join(agentDir, 'instance.json')

/** When the PC started, in ms since the epoch: the same, to within the clocks' own jitter, for every process of one boot. */
export const bootTime = (): number => Date.now() - os.uptime() * 1000

export interface InstanceInfo {
  v: 1
  pid: number
  /** ms since the epoch, when that process began (to tell two processes of the same PID apart in the log, not used to decide). */
  startedAt: number
  /** ms since the epoch, when the holder last wrote. */
  updatedAt: number
  /** When the PC started that this was written on (bootTime()); absent in a file that has none, which then says nothing about the boot. */
  bootAt?: number
}

export interface InstanceDeps {
  /** This process's PID (tests give another). */
  pid?: number
  now?: () => number
  /** When this PC started (tests give another boot). */
  bootAt?: () => number
  alive?: (pid: number) => boolean
  /** Waits between two looks; tests make it instant. */
  sleep?: (ms: number) => Promise<void>
  /** Told when the lock is found to be another agent's while this one holds it (the heartbeat saw it). */
  onLost?: (holder: InstanceInfo | null) => void
  /** For tests only: awaited at the two moments where another agent could get in between ('found-dead': a dead lock was seen, before the guard; 'in-guard': the guard is held, before the lock is looked at again). */
  pause?: (at: 'found-dead' | 'in-guard') => Promise<void> | void
}

export type Instance = { held: true; info: InstanceInfo; release: () => void } | { held: false; holder: InstanceInfo | null }

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

type Read = InstanceInfo | 'missing' | 'unreadable'

function readInfo(file: string): Read {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'
  }
  try {
    const v = JSON.parse(text) as Partial<InstanceInfo>
    if (v.v === 1 && Number.isInteger(v.pid) && typeof v.startedAt === 'number' && typeof v.updatedAt === 'number') {
      return { v: 1, pid: v.pid as number, startedAt: v.startedAt, updatedAt: v.updatedAt, ...(typeof v.bootAt === 'number' ? { bootAt: v.bootAt } : {}) }
    }
  } catch {
    // half written, or not ours: below
  }
  return 'unreadable'
}

/** Made only when there is no file: true when this call made it. */
function createExclusive(file: string, info: InstanceInfo): boolean {
  let fd: number
  try {
    fd = openSync(file, 'wx')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw e
  }
  try {
    writeSync(fd, JSON.stringify(info))
  } finally {
    closeSync(fd)
  }
  return true
}

/**
 * Takes the folder for this process, or says who has it. Never throws for "somebody else has it"; a folder that cannot be written to throws as every other state write does.
 * The lock is held until `release()` (the heartbeat, a timer that does not keep the process alive, stops with it).
 */
export async function acquireInstance(agentDir: string, d: InstanceDeps = {}): Promise<Instance> {
  const pid = d.pid ?? process.pid
  const now = d.now ?? Date.now
  const alive = d.alive ?? pidAlive
  const boot = d.bootAt ?? bootTime
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  mkdirSync(agentDir, { recursive: true })
  const file = instanceFile(agentDir)
  const guard = `${file}.take`
  const mine: InstanceInfo = { v: 1, pid, startedAt: now(), updatedAt: now(), bootAt: boot() }
  // Alive, written lately (a time in the future, from a clock that was set back, is not "lately"), and written in this boot of the PC.
  const live = (h: InstanceInfo) => alive(h.pid) && Math.abs(now() - h.updatedAt) <= INSTANCE_STALE_MS && (h.bootAt === undefined || Math.abs(h.bootAt - boot()) <= BOOT_TOLERANCE_MS)

  const held = (): Instance => {
    let info = mine
    let told = false
    const timer = setInterval(() => {
      const cur = readInfo(file)
      if (cur !== 'missing' && cur !== 'unreadable' && (cur.pid !== pid || cur.startedAt !== mine.startedAt)) {
        // Another agent's file stands there (this one was let go of wrongly): said once, nothing overwritten. When that one leaves (it removes it), the next beat writes this agent's again.
        if (!told) {
          told = true
          d.onLost?.(cur)
        }
        return
      }
      told = false
      info = { ...mine, updatedAt: now() }
      try {
        writeAtomic(file, JSON.stringify(info))
      } catch {
        // the next beat tries again; the lock is stale only after three minutes of these
      }
    }, INSTANCE_HEARTBEAT_MS)
    timer.unref()
    return {
      held: true,
      get info() {
        return info
      },
      release: () => {
        clearInterval(timer)
        const cur = readInfo(file)
        if (cur !== 'missing' && cur !== 'unreadable' && (cur.pid !== pid || cur.startedAt !== mine.startedAt)) return
        rmSync(file, { force: true })
      },
    }
  }

  let holder: InstanceInfo | null = null
  let unreadable = 0
  for (let attempt = 0; attempt < 60; attempt++) {
    if (createExclusive(file, mine)) return held()
    const cur = readInfo(file)
    if (cur === 'missing') continue
    if (cur === 'unreadable') {
      // Another agent in the middle of writing it (a few milliseconds), or a file that is not ours: waited for, then taken as dead.
      if (++unreadable < 10) {
        await sleep(25)
        continue
      }
    } else if (cur.pid === pid) {
      // Ours already (the same process asks twice): the file is rewritten as ours.
      writeAtomic(file, JSON.stringify(mine))
      return held()
    } else if (live(cur)) {
      return { held: false, holder: cur }
    } else {
      holder = cur
    }
    // Dead: taken over under the guard, so that two agents that both found it dead do not both delete it and both create it.
    await d.pause?.('found-dead')
    let own = false
    try {
      mkdirSync(guard)
      own = true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      try {
        // The folder's own time, so the real clock (the injected one is for the lock's written times).
        if (Date.now() - statSync(guard).mtimeMs > GUARD_STALE_MS) rmSync(guard, { recursive: true, force: true })
      } catch {
        // gone already
      }
    }
    if (own) {
      try {
        await d.pause?.('in-guard')
        // Looked at again inside the guard: another agent may have taken it over while this one waited for the guard.
        const again = readInfo(file)
        if (again !== 'missing' && again !== 'unreadable' && again.pid !== pid && live(again)) return { held: false, holder: again }
        rmSync(file, { force: true })
      } finally {
        rmSync(guard, { recursive: true, force: true })
      }
    } else {
      await sleep(25)
    }
  }
  return { held: false, holder }
}
