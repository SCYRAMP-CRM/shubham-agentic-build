import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { CrmMountStatus } from '../../../shared/crm-files.ts'
import type { CrmFilesService } from '../service.ts'
import { answerBridgeRequest, newBridgeBuffers, type BridgeBuffers, type BridgeRequest } from '../winfsp-bridge.ts'
import { createCrmFsHandler } from '../winfsp-crm.ts'
import { MAX_LISTED } from './fuse-callbacks.ts'
import { unmountFolder } from './fuse-native.ts'

// F-436 (Linux CRM Files folder), slice 1: the HOST of the folder, the Linux twin of createWinNative (mount-winfsp-native.ts). It starts the folder's worker thread (fuse-worker.ts: libfuse through koffi),
// answers the worker's questions about the CRM from the files service over the blocking bridge (the same bridge and the same CRM file handler the Windows drive uses, nothing copied), and ends the folder
// with a message. DORMANT: nothing imports it yet; the setting that chooses it (beside the old gvfs drive, which stays as the other choice) comes with the wiring step.
//
// Rules kept from the Windows host: the folder is never asked with a call that would wait for this process's own event loop except through a time-boxed async check; a start that fails cleanly leaves no
// marker; the marker (written at start, removed at a clean end) is how a later start knows the agent died while the folder was served (the same crash breaker idea: native code runs inside this process).
// Slice 1 is READ ONLY (the volume is mounted ro): the CRM handler is given no saves.

export interface WorkerLike {
  postMessage(value: unknown): void
  on(event: 'message' | 'error' | 'exit', listener: (...a: never[]) => void): unknown
  terminate(): Promise<number> | void
}

export interface FolderCheck {
  ok: boolean
  reason?: string
  code?: NonNullable<CrmMountStatus['reasonCode']>
}

export interface LinuxNativeOptions {
  /** The folder the CRM's files appear in: an absolute path; it is made when missing and must be empty. */
  mountpoint: string
  service: () => CrmFilesService | null
  log?: { info(m: string): void; warn(m: string): void }
  /** The file system's name in /proc/mounts. Left out = "agent-drive": a mount nobody named is a test or scratch mount (F-421); the real name is given by the wiring step. */
  fsname?: string
  /** The crash breaker's marker file (see the header). */
  markerFile?: string
  /** Tests: what is done to leave the "not mounted" note when the folder has gone (default leaveNotMountedNote). */
  leaveNote?: (mountpoint: string) => void
  /** Told which names a folder of the CRM Files folder was just listed with (the file manager is showing them): its FUSE path ("/projects/Alpha") and the names. Never waited for; a failure of it is swallowed. */
  onListed?: (fusePath: string, names: string[]) => void
  /** Tests: another worker (a fake), and how the folder is checked. */
  createWorker?: (data: { bufs: BridgeBuffers; mountpoint: string; fsname: string }) => WorkerLike
  check?: (mountpoint: string) => Promise<FolderCheck>
  startMs?: number
  stopMs?: number
  checkMs?: number
}

export type NativeStart = { ok: true } | { ok: false; reason: string; code: NonNullable<CrmMountStatus['reasonCode']> }

/** The plain words for what can go wrong (the wiring step puts them on the card). */
export const LINUX_FOLDER_REASONS = {
  libraryMissing: 'The FUSE library (libfuse3) is not on this PC. On Ubuntu and Debian it comes with the package "fuse3".',
  notEmpty: 'The folder already has files in it. Choose an empty folder: the CRM files appear there themselves.',
  alreadyMounted: 'Something is already mounted at this folder.',
  somethingElse: 'Something else (not the CRM Files folder) is mounted at this folder. Unmount it yourself, or choose another folder.',
  notAbsolute: 'The folder must be a full path, for example /home/you/CRM Files.',
  checkTimedOut: 'The folder did not answer in time. If it is a stale mount, unmount it and try again.',
  startTimedOut: 'The folder did not start in time. Try again.',
} as const

/** Is this folder ready to be mounted on? A missing folder is made; a stale mount left by a crash ("Transport endpoint is not connected") is cleaned; a folder with files or a live mount is refused. */
/** The file system type /proc/mounts shows for our mount: "fuse." plus the subtype fuse-native.ts mounts with (mountOptions). */
export const OUR_FS_TYPE = 'fuse.crm-files'

export interface CheckDeps {
  mounts?: () => Promise<string>
  unmount?: (mountpoint: string) => Promise<boolean>
  readdir?: (mountpoint: string) => Promise<string[]>
  mkdir?: (mountpoint: string) => Promise<unknown>
}

/** /proc/mounts writes a space, tab, newline and backslash in a path as \040 \011 \012 \134: read them back. */
export const unescapeMountPath = (s: string): string => s.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)))

/**
 * The mount table's (/proc/mounts) entry for a folder: its file system type, or null when nothing is mounted exactly there. The folder is compared as the kernel writes it, so a name with a space (the default
 * "CRM Files (<drive name>)") is found: "\040" in the table is a space. (The first real Linux run found a TEST that compared the raw text and never saw its own mount.)
 */
export function mountEntryOf(table: string, mountpoint: string): { type: string } | null {
  let found: { type: string } | null = null
  // the LAST line of a path is the visible mount when two are stacked on the same place (Agent 14's third read)
  for (const l of table.split('\n')) {
    const f = l.split(' ')
    if (f.length >= 3 && unescapeMountPath(f[1]) === mountpoint) found = { type: f[2] }
  }
  return found
}

/** The folder as /proc/mounts and the adapters know it: no trailing slash (C1b, Agent 14's second read), except the top "/" itself. */
export const trimmedFolder = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') || '/' : p)

/** H4 (Agent 14's second read): while the app is off, the mount point is an EMPTY LOCAL folder, and a program that saves into it (a "Save As", a cp, during an Update) would put files on the disk that the next start then refuses. One hidden note says why; checkFolder treats it as empty. */
export const NOT_MOUNTED_NOTE = '.crm-files-not-mounted'
const NOT_MOUNTED_TEXT = 'This folder is the CRM Files folder, but the app is not running right now (or is updating), so it is empty and anything saved here is NOT in the CRM. It is mounted again when the app is back. You can leave this file here.\n'

/** Leaves the note in the (unmounted, empty) folder. Never throws: a folder that cannot be written to simply gets no note. */
export function leaveNotMountedNote(mountpoint: string): void {
  try {
    writeFileSync(path.join(mountpoint, NOT_MOUNTED_NOTE), NOT_MOUNTED_TEXT)
  } catch {
    // no note is no harm: the next start only refuses a folder that holds other files
  }
}

export async function checkFolder(rawMountpoint: string, deps: CheckDeps = {}): Promise<FolderCheck> {
  if (/[\0\r\n]/.test(rawMountpoint)) return { ok: false, reason: LINUX_FOLDER_REASONS.notAbsolute, code: 'failed' }
  const mountpoint = trimmedFolder(rawMountpoint)
  const mounts = deps.mounts ?? (() => readFile('/proc/mounts', 'utf8'))
  const unmount = deps.unmount ?? unmountFolder
  const list = deps.readdir ?? ((p: string) => readdir(p))
  const make = deps.mkdir ?? ((p: string) => mkdir(p, { recursive: true }))
  if (!path.isAbsolute(mountpoint)) return { ok: false, reason: LINUX_FOLDER_REASONS.notAbsolute, code: 'failed' }
  /** The mount table's entry for this folder (its type), or null. */
  const entry = async (): Promise<{ type: string } | null> => mountEntryOf(await mounts().catch(() => ''), mountpoint)
  const mounted = async () => (await entry()) !== null
  const look = async (): Promise<string[] | 'stale'> => {
    try {
      return await list(mountpoint)
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'ENOENT') {
        await make(mountpoint)
        return []
      }
      if (code === 'ENOTCONN') return 'stale'
      throw e
    }
  }
  let found = await look()
  if (found === 'stale') {
    // C1 (Agent 14): only a dead mount that is OURS (type fuse.crm-files, from the subtype we mount with) is cleaned. A dead mount of the person's own sshfs or rclone at the folder they chose is not ours to unmount.
    const e = await entry()
    if (e === null || e.type !== OUR_FS_TYPE) return { ok: false, reason: LINUX_FOLDER_REASONS.somethingElse, code: 'failed' }
    await unmount(mountpoint)
    found = await look()
  }
  if (found === 'stale') return { ok: false, reason: LINUX_FOLDER_REASONS.alreadyMounted, code: 'failed' }
  if (await mounted()) return { ok: false, reason: LINUX_FOLDER_REASONS.alreadyMounted, code: 'failed' }
  if (found.some(n => n !== NOT_MOUNTED_NOTE)) return { ok: false, reason: LINUX_FOLDER_REASONS.notEmpty, code: 'failed' }
  return { ok: true }
}

export function createLinuxNative(o: LinuxNativeOptions) {
  const mountpoint = trimmedFolder(o.mountpoint)
  const fsname = o.fsname ?? 'agent-drive'
  const startMs = o.startMs ?? 20_000
  const stopMs = o.stopMs ?? 8_000
  const checkMs = o.checkMs ?? 3_000
  const check = o.check ?? ((p: string) => checkFolder(p))
  let worker: WorkerLike | null = null
  let handlerNow: ReturnType<typeof createCrmFsHandler> | null = null
  let ready = false
  let exited = false
  let ending = false
  /** While end() waits for the thread, its answers (stopped, busy, lazy, error, or the thread ending) go here. */
  let stopWaiter: ((m: { type: string; reason?: string; message?: string }) => void) | null = null
  let starting: Promise<NativeStart> | null = null

  const make = (data: { bufs: BridgeBuffers; mountpoint: string; fsname: string }): WorkerLike => new Worker(new URL('./fuse-worker.ts', import.meta.url), { workerData: data }) as unknown as WorkerLike

  const writeMarker = () => {
    if (!o.markerFile) return
    try {
      mkdirSync(path.dirname(o.markerFile), { recursive: true })
      writeFileSync(o.markerFile, JSON.stringify({ startedAt: new Date().toISOString(), pid: process.pid, mountpoint }))
    } catch (e) {
      o.log?.warn(`crm folder: could not write the folder's marker (${(e as Error).message})`)
    }
  }
  const removeMarker = () => {
    if (!o.markerFile) return
    try {
      rmSync(o.markerFile, { force: true })
    } catch {
      // a marker that cannot be removed only keeps the folder off at the next start: the safe side
    }
  }

  /** The check, time-boxed: a folder on a hung mount must not hang the start. */
  async function checked(): Promise<FolderCheck> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const r = await Promise.race([
      check(mountpoint).catch((e: unknown): FolderCheck => ({ ok: false, reason: `The folder cannot be used (${(e as Error).message.slice(0, 80)}).`, code: 'failed' })),
      new Promise<FolderCheck>(resolve => {
        timer = setTimeout(() => resolve({ ok: false, reason: LINUX_FOLDER_REASONS.checkTimedOut, code: 'failed' }), checkMs)
        timer.unref?.()
      }),
    ])
    clearTimeout(timer)
    return r
  }

  function start(): Promise<NativeStart> {
    if (ready && !exited) return Promise.resolve({ ok: true })
    starting ??= (async (): Promise<NativeStart> => {
      const c = await checked()
      if (!c.ok) return { ok: false, reason: c.reason ?? LINUX_FOLDER_REASONS.alreadyMounted, code: c.code ?? 'failed' }
      const bufs = newBridgeBuffers()
      // Read only: no saves are allowed, and no save is ever made by the folder.
      const handler = (handlerNow = createCrmFsHandler(o.service, { log: o.log, allowWrites: () => false }))
      ready = false
      exited = false
      writeMarker()
      const w = (worker = (o.createWorker ?? make)({ bufs, mountpoint, fsname }))
      return await new Promise<NativeStart>(resolve => {
        let settled = false
        const settle = (r: NativeStart) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          // A start that failed cleanly (the thread told us, or ended) left nothing mounted: no marker.
          if (!r.ok) removeMarker()
          resolve(r)
        }
        const timer = setTimeout(() => {
          o.log?.warn('crm folder: the folder did not start in time')
          void w.terminate()
          settle({ ok: false, reason: LINUX_FOLDER_REASONS.startTimedOut, code: 'failed' })
        }, startMs)
        timer.unref?.()
        w.on('message', ((m: { type?: string; message?: string; line?: string } & Partial<BridgeRequest>) => {
          if (m?.type === 'fs') void answerBridgeRequest(handler, bufs, m as BridgeRequest)
          else if (m?.type === 'ready') {
            ready = true
            o.log?.info(`crm folder: ${mountpoint} is served by the agent (FUSE)`)
            settle({ ok: true })
          } else if (m?.type === 'error') {
            const text = String(m.message ?? 'the folder failed')
            o.log?.warn(`crm folder: ${text}`)
            stopWaiter?.({ type: 'error', message: text })
            if (/libfuse3|fusermount3/i.test(text) && /none of|cannot open|not found|no such/i.test(text)) settle({ ok: false, reason: LINUX_FOLDER_REASONS.libraryMissing, code: 'driver-missing' })
            else settle({ ok: false, reason: `The folder could not start (${text.slice(0, 100)}).`, code: 'failed' })
          } else if (m?.type === 'log' && m.line) o.log?.info(`crm folder: ${m.line}`)
          else if (m?.type === 'listed') {
            // what the thread says is checked again here: a path inside the folder and a bounded list of plain names
            const p = (m as { path?: unknown }).path
            const names = (m as { names?: unknown }).names
            if (typeof p === 'string' && p.startsWith('/') && Array.isArray(names) && names.length <= MAX_LISTED && names.every(n => typeof n === 'string')) {
              try {
                o.onListed?.(p, names as string[])
              } catch (e) {
                o.log?.warn(`crm folder: the listing hook failed (${(e as Error).message.slice(0, 80)})`)
              }
            }
          } else if (stopWaiter && (m?.type === 'stopped' || m?.type === 'busy' || m?.type === 'lazy')) stopWaiter({ type: m.type, reason: (m as { reason?: string }).reason })
        }) as never)
        w.on('error', ((e: Error) => {
          o.log?.warn(`crm folder: the folder's thread failed (${e.message.slice(0, 80)})`)
          settle({ ok: false, reason: `The folder could not start (${e.message.slice(0, 80)}).`, code: 'failed' })
        }) as never)
        w.on('exit', (() => {
          const was = ready
          exited = true
          ready = false
          // The thread is over and this process is still here: not a crash of the agent.
          removeMarker()
          stopWaiter?.({ type: 'exit' })
          if (was && !ending) o.log?.warn('crm folder: the folder stopped')
          settle({ ok: false, reason: 'The folder stopped right after it started.', code: 'failed' })
        }) as never)
      })
    })().finally(() => (starting = null))
    return starting
  }

  /**
   * Ends the folder (W1, Agent 14's read). A "stop" message goes to the thread (fusermount3 -u, the loop ends, libfuse is freed) and the thread ends itself. The answer:
   *   { ended: true }                 the folder is gone and everything is freed.
   *   { ended: false, busy: true }    something still uses the folder: it stays MOUNTED and served, the thread keeps running, the crash marker stays; the person is to close what uses it and try again.
   *   { ended: false, lazy: true }    only with `force` (the agent itself is ending): the folder was detached at once, libfuse's loop ends by itself when the last user leaves; the thread is NOT ended meanwhile.
   *   { ended: false, reason }        it did not answer in time or failed. The thread is NOT terminated (libfuse may still be calling its callbacks), except with `force`, when the agent is going away anyway.
   */
  async function end(opt: { force?: boolean } = {}): Promise<{ ended: boolean; busy?: boolean; lazy?: boolean; reason?: string }> {
    const force = opt.force === true
    const w = worker
    if (!w) {
      removeMarker()
      return { ended: true }
    }
    // A CLEAN end begins here, so the marker goes now, before any wait (an Update may exit the agent while the thread is still stopping); a real native fault never reaches this. A busy answer puts it back.
    removeMarker()
    ending = true
    let answer: { type: string; reason?: string; message?: string } = { type: 'exit' }
    if (ready && !exited) {
      answer = await new Promise<{ type: string; reason?: string; message?: string }>(resolve => {
        const timer = setTimeout(() => {
          stopWaiter = null
          resolve({ type: 'timeout' })
        }, stopMs)
        timer.unref?.()
        stopWaiter = m => {
          clearTimeout(timer)
          stopWaiter = null
          resolve(m)
        }
        w.postMessage({ type: 'stop', force })
      })
    }
    ending = false
    if (answer.type === 'busy') {
      writeMarker()
      o.log?.warn('crm folder: the folder is in use and stays on')
      return { ended: false, busy: true, reason: answer.reason }
    }
    if (answer.type === 'lazy') {
      o.log?.warn('crm folder: the folder was detached while in use; it ends by itself when the last user leaves')
      ;(o.leaveNote ?? leaveNotMountedNote)(mountpoint)
      return { ended: false, lazy: true }
    }
    if (answer.type === 'error') {
      // H1 (Agent 14's second read): a stop that failed leaves the folder served: the "served" marker goes back, as for busy and for a timeout
      writeMarker()
      return { ended: false, reason: answer.message ?? 'the folder did not stop cleanly' }
    }
    if (answer.type === 'timeout') {
      if (!force) {
        o.log?.warn('crm folder: the folder did not stop in time; its thread is left running (libfuse may still be using it)')
        writeMarker()
        return { ended: false, reason: 'The folder did not stop in time.' }
      }
      o.log?.warn('crm folder: the folder did not stop in time; its thread is ended (the agent is ending)')
      void w.terminate()
    }
    ready = false
    worker = null
    await handlerNow?.close().catch(() => undefined)
    handlerNow = null
    removeMarker()
    ;(o.leaveNote ?? leaveNotMountedNote)(mountpoint)
    return { ended: true }
  }

  return { start, end, alive: () => ready && !exited }
}
