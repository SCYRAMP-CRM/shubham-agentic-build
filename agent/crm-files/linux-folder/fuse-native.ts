import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import type * as Koffi from 'koffi'
import type { FsOps } from '../winfsp-ops.ts'
import { createFuseAnswers } from './fuse-answers.ts'
import { createFuseCallbacks, type FuseMemory } from './fuse-callbacks.ts'
import { FUSE_LIBRARY_NAMES, FUSE_NEW_NAMES, loadFirst } from './fuse-lookup.ts'
import { statLayoutFor } from './fuse-stat.ts'

// F-436 (Linux CRM Files folder), slice 1: the thin KOFFI half of the Linux folder. It runs ONLY on Linux, inside the folder's worker thread (the same shape as the Windows drive: winfsp-native.ts), and
// NOTHING imports it yet: it is dormant until the host driver does, and koffi is only required when mountFuse is called, so merely having this file loads nothing on Windows.
//
// The recipe is the one the Z800 spike PROVED (6 Dec 2026, Ubuntu 26.04.1, libfuse 3.18.2, koffi 2.16.3: spike-fuse-v2.mjs run A):
//   - libfuse3 by the first name that loads (fuse-lookup.ts: libfuse3.so.4, .so.3, .so) and fuse_new by the first that exists (fuse_new_31, then fuse_new: both the 4-argument shape).
//   - fuse_new + fuse_mount + fuse_loop (NOT fuse_main_real: it installs libfuse's own SIGINT/SIGTERM handlers over the agent's) with the loop run as a koffi .async call, so this thread's event loop stays free
//     and koffi queues every callback onto this JS thread, where it may block (the bridge) while the main thread talks to the CRM.
//   - every callback is REGISTERED (koffi.register): libfuse keeps the pointers after fuse_new returns, and a plain callback in a struct is only valid while the C call that got it runs (that is what failed
//     in the spike's first try). They are unregistered only after fuse_destroy.
//   - the folder is stopped by `fusermount3 -u` (the kernel ends the loop's read), then fuse_unmount and fuse_destroy.
// The callbacks' behaviour is NOT here: it is fuse-callbacks.ts (tested on any OS). This file only wires koffi to it.

export interface FuseMountOptions {
  /** The folder to mount on: absolute, existing, empty. */
  mountpoint: string
  /** The CRM's answers as BLOCKING calls (in the worker: the bridge client). */
  ops: FsOps
  /** Shown as the file system's name in /proc/mounts and the file manager's sidebar. */
  fsname?: string
  /** Library names to try instead of the defaults (a test or an unusual PC). */
  libraries?: readonly string[]
  log?: (line: string) => void
  /** Told which names a folder was just listed with (see CallbackOptions.listed). */
  onListed?: (fusePath: string, names: string[]) => void
}

export interface FuseMount {
  /** Ends the folder (see stopSequence for the order and what each answer means). Safe to call twice. */
  stop(opt?: { force?: boolean }): Promise<StopResult>
  /** Resolves when the loop has ended and everything is freed (after stop(), or when the folder was unmounted from outside). */
  done: Promise<{ stoppedByUs: boolean }>
}

/** The mount options that make a read-only folder named for the CRM (slice 1 is read only). */
export const mountOptions = (fsname: string): string => {
  // H6 (Agent 14's wiring read): the name goes INTO the option string, where a comma would add mount options of its own (even rw): only plain characters
  if (!/^[A-Za-z0-9._-]{1,60}$/.test(fsname)) throw new Error('the file system name can only hold letters, digits, dot, dash and underscore (60 at most)')
  // default_permissions (6 Dec, the icons bench): without it the kernel answers access(X_OK) "yes" for every file (we serve no access call), and GNOME Files offered "Run as a Program" on a 0444 file. With it the kernel itself
  // enforces the 0444 / 0555 modes and the owner (the person) that every answer reports; slice 1 is read only anyway.
  return `ro,fsname=${fsname},subtype=crm-files,default_permissions`
}

/** `fusermount3 -u` (then `-uz`, a lazy unmount, when the first is refused because something still has the folder open). Resolves true when the folder is no longer mounted by this call. */
export async function unmountFolder(mountpoint: string, run: (args: string[]) => Promise<number> = runFusermount): Promise<boolean> {
  if ((await run(['-u', mountpoint])) === 0) return true
  return (await run(['-uz', mountpoint])) === 0
}

/**
 * What ending the folder did. 'ended': unmounted and the loop has ended (everything is freed). 'busy': something still has the folder open (a terminal inside it, a program with a file open), so it is
 * STILL MOUNTED and still served: nothing was ended, and the caller keeps the worker running and tells the person to close what is using it. 'lazy': only with force, the folder was detached at once but the
 * kernel keeps the connection until the last user closes it, so libfuse's loop is STILL RUNNING: the worker thread must NOT be ended until the mount's "done" promise resolves (or the whole agent is ending). 'failed': it could not be ended.
 */
export type StopResult = { status: 'ended' } | { status: 'busy'; reason: string } | { status: 'lazy' } | { status: 'failed'; reason: string }

export const BUSY_REASON = 'Something is still using the folder (a terminal or a program inside it). Close it, then turn the folder off again.'

/**
 * The SAFE ORDER (W1, Agent 14's read): a plain "fusermount3 -u" first, and the loop is waited for. A refused -u means the folder is busy, and then: without force, nothing more is done (a lazy unmount would leave
 * libfuse's loop running with the folder detached, and ending the thread then would free callbacks that libfuse still calls); with force (the agent itself is ending) "fusermount3 -uz" detaches it and the answer is 'lazy'.
 */
export async function stopSequence(o: { mountpoint: string; force: boolean; run: (args: string[]) => Promise<number>; done: Promise<unknown>; waitMs: number }): Promise<StopResult> {
  if ((await o.run(['-u', o.mountpoint])) === 0) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const ended = await Promise.race([
      o.done.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), o.waitMs)
        timer.unref?.()
      }),
    ])
    clearTimeout(timer)
    return ended ? { status: 'ended' } : { status: 'failed', reason: 'the folder was unmounted but the loop did not end in time' }
  }
  if (!o.force) return { status: 'busy', reason: BUSY_REASON }
  if ((await o.run(['-uz', o.mountpoint])) === 0) return { status: 'lazy' }
  return { status: 'failed', reason: 'fusermount3 could not detach the folder' }
}

function runFusermount(args: string[]): Promise<number> {
  return new Promise(resolve => {
    const child = (() => {
      try {
        return spawn('fusermount3', args, { stdio: 'ignore' })
      } catch {
        return null
      }
    })()
    if (!child) {
      resolve(-1)
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      resolve(-1)
    }, 8000)
    timer.unref?.()
    child.on('error', () => {
      clearTimeout(timer)
      resolve(-1)
    })
    child.on('exit', code => {
      clearTimeout(timer)
      resolve(code ?? -1)
    })
  })
}

// koffi's type names are global to the process: defined once.
const T = {
  getattr: 'crm_fuse_getattr_cb',
  fill: 'crm_fuse_fill_cb',
  readdir: 'crm_fuse_readdir_cb',
  open: 'crm_fuse_open_cb',
  read: 'crm_fuse_read_cb',
  ops: 'crm_fuse_operations',
  args: 'crm_fuse_args',
} as const
let defined = false

function defineTypes(koffi: typeof Koffi): void {
  if (defined) return
  koffi.proto(`int ${T.getattr}(const char *path, void *st, void *fi)`)
  koffi.proto(`int ${T.fill}(void *buf, const char *name, void *st, int64_t off, int flags)`)
  koffi.proto(`int ${T.readdir}(const char *path, void *buf, ${T.fill} *filler, int64_t off, void *fi, int flags)`)
  koffi.proto(`int ${T.open}(const char *path, void *fi)`)
  koffi.proto(`int ${T.read}(const char *path, void *buf, size_t size, int64_t off, void *fi)`)
  // libfuse 3's struct fuse_operations up to releasedir: every earlier slot must exist; the rest is left out and op_size stops here (libfuse copies only that much).
  koffi.struct(T.ops, {
    getattr: `${T.getattr} *`, readlink: 'void *', mknod: 'void *', mkdir: 'void *', unlink: 'void *', rmdir: 'void *', symlink: 'void *', rename: 'void *', link: 'void *', chmod: 'void *', chown: 'void *', truncate: 'void *',
    open: `${T.open} *`, read: `${T.read} *`, write: 'void *', statfs: 'void *', flush: 'void *', release: 'void *', fsync: 'void *', setxattr: 'void *', getxattr: 'void *', listxattr: 'void *', removexattr: 'void *',
    opendir: 'void *', readdir: `${T.readdir} *`, releasedir: 'void *',
  })
  koffi.struct(T.args, { argc: 'int', argv: 'const char **', allocated: 'int' })
  defined = true
}

export async function mountFuse(o: FuseMountOptions): Promise<FuseMount> {
  if (process.platform !== 'linux') throw new Error('the CRM Files folder through FUSE is for Linux only')
  const arch = statLayoutFor(process.arch)
  if (!arch) throw new Error(`this CPU (${process.arch}) is not served by the CRM Files folder yet`)
  if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') throw new Error('the person\'s user id is not available')
  const log = o.log ?? (() => undefined)
  const koffi = createRequire(import.meta.url)('koffi') as typeof Koffi

  const lib = loadFirst('libfuse3', o.libraries ?? FUSE_LIBRARY_NAMES, name => koffi.load(name))
  defineTypes(koffi)
  const fuseNew = loadFirst('fuse_new', FUSE_NEW_NAMES, name => lib.value.func(`void *${name}(${T.args} *args, const ${T.ops} *op, size_t op_size, void *private_data)`))
  const fuseMount = lib.value.func('int fuse_mount(void *f, const char *mountpoint)')
  const fuseLoop = lib.value.func('int fuse_loop(void *f)')
  const fuseUnmount = lib.value.func('void fuse_unmount(void *f)')
  const fuseDestroy = lib.value.func('void fuse_destroy(void *f)')
  log(`libfuse: ${lib.name} via koffi ${(koffi as { version?: string }).version ?? '?'}, ${fuseNew.name}`)

  // The memory the callbacks touch, through koffi.
  let lastFiller: unknown = null
  let lastFill: ((buf: unknown, name: string, st: null, off: number, flags: number) => number) | null = null
  const mem: FuseMemory = {
    view: (ptr, length) => new Uint8Array(koffi.view(ptr as never, length)),
    readInt: ptr => (ptr === null || ptr === undefined ? 0 : Number(koffi.decode(ptr as never, 'int32_t'))),
    fill(filler, buf, name) {
      // libfuse hands the filler over as an opaque pointer, not a function (the spike): decode it once per readdir call
      if (filler !== lastFiller || lastFill === null) {
        lastFill = koffi.decode(filler as never, T.fill) as never
        lastFiller = filler
      }
      return Number(lastFill!(buf, name, null, 0, 0))
    },
  }
  const answers = createFuseAnswers(o.ops, { uid: process.getuid(), gid: process.getgid() })
  const cb = createFuseCallbacks(answers, mem, arch.layout, { log: line => log(`folder: ${line}`), listed: o.onListed })

  const registered: unknown[] = []
  const reg = (fn: (...a: never[]) => number, type: string): unknown => {
    const r = koffi.register(fn as never, `${type} *`)
    registered.push(r)
    return r
  }
  const free = () => {
    for (const r of registered.splice(0)) {
      try {
        koffi.unregister(r as never)
      } catch {
        // an entry that cannot be released only keeps one slot of 8192
      }
    }
  }
  const ops = { getattr: reg(cb.getattr as never, T.getattr), open: reg(cb.open as never, T.open), read: reg(cb.read as never, T.read), readdir: reg(cb.readdir as never, T.readdir) }
  const opSize = koffi.sizeof(T.ops)

  const f = fuseNew.value({ argc: 3, argv: ['crm-files', '-o', mountOptions(o.fsname ?? 'crm-files')], allocated: 0 }, ops, opSize, null)
  if (!f) {
    free()
    throw new Error('libfuse could not create the file system (fuse_new returned nothing)')
  }
  const rc = fuseMount(f, o.mountpoint) as number
  if (rc !== 0) {
    fuseDestroy(f)
    free()
    throw new Error(`the folder could not be mounted at ${o.mountpoint} (fuse_mount said ${rc}: is the folder empty, and is /dev/fuse usable by this person?)`)
  }
  log(`mounted read-only at ${o.mountpoint}`)

  let stopping = false
  let ended = false
  const done = new Promise<{ stoppedByUs: boolean }>(resolve => {
    fuseLoop.async(f, (err: unknown, loopRc: number) => {
      if (err) log(`fuse_loop failed: ${err instanceof Error ? err.message : String(err)}`)
      else if (loopRc !== 0) log(`fuse_loop ended with ${loopRc}`)
      try {
        fuseUnmount(f)
      } catch (e) {
        log(`fuse_unmount: ${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        fuseDestroy(f)
      } catch (e) {
        log(`fuse_destroy: ${e instanceof Error ? e.message : String(e)}`)
      }
      free()
      ended = true
      resolve({ stoppedByUs: stopping })
    })
  })

  return {
    done,
    async stop(opt = {}) {
      if (ended) return { status: 'ended' }
      stopping = true
      const r = await stopSequence({ mountpoint: o.mountpoint, force: opt.force === true, run: runFusermount, done, waitMs: 8000 })
      // a folder that is still mounted (busy, or not ended) was not stopped by us: a later unmount from outside must not be reported as ours
      if (r.status === 'busy' || r.status === 'failed') stopping = false
      if (r.status !== 'ended') log(`the folder was not ended: ${r.status}${'reason' in r ? ' (' + r.reason + ')' : ''}`)
      return r
    },
  }
}
