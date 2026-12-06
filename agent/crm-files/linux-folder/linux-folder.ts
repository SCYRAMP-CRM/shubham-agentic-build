import path from 'node:path'
import type { CrmFilesService } from '../service.ts'
import { ensureClientFile } from './client-file.ts'
import { createControlHandler } from './fuse-control.ts'
import { startControlServer, type ControlServer, type ControlServerOptions } from './fuse-control-server.ts'
import { createMarksService } from './fuse-marks.ts'
import { createResolver, type ChildrenSource } from './fuse-resolve.ts'
import { createEmblemWriter } from './gio-writer.ts'
import { createLinuxNative, type LinuxNativeOptions, type NativeStart } from './mount-fuse-native.ts'

// F-436 (Linux CRM Files folder), slice 1: the ASSEMBLY. One object that puts the dormant parts together so that the wiring step is a few lines: the folder's host (mount-fuse-native.ts: the FUSE mount in its own
// thread, read only), the marks service (fuse-marks.ts: which mark an item has, Keep / Stop keeping), the path resolver (fuse-resolve.ts), the control socket the file-manager adapters talk to
// (fuse-control*.ts: a unix socket in the person's own 0700 folder) and the emblem writer (gio-writer.ts: marks set only for what a readdir just listed).
//
// Rules (the Lead's, 6 Dec): nothing here starts by itself and nothing loads at import time (koffi is required only inside the worker's mountFuse); a failing control socket never takes the folder down
// (the folder stays up and says the adapters are off); the folder is READ ONLY in every layer; ending it follows the safe order (a busy folder stays up, and its control socket with it).
// Dormant: nothing imports this file yet.

export interface HostLike {
  start(): Promise<NativeStart>
  end(opt?: { force?: boolean }): Promise<{ ended: boolean; busy?: boolean; lazy?: boolean; reason?: string }>
  alive(): boolean
}

export interface LinuxFolderOptions {
  /** The folder the CRM's files appear in (absolute). */
  mountpoint: string
  service: () => CrmFilesService | null
  /** The person's own folder for the control socket (for example $XDG_RUNTIME_DIR/<app>; made 0700). */
  controlDir: string
  fsname?: string
  markerFile?: string
  /** Where the client program of the right-click items is written at every start (inside the app's own state folder; see client-file.ts). Left out: nothing is written. */
  clientFile?: string
  log?: { info(m: string): void; warn(m: string): void }
  /** Tests: stand-in for writing the client program. */
  writeClientFile?: (file: string, socketPath: string) => Promise<unknown>
  /** Tests: stand-ins for the host, the socket server and the emblem writer. */
  makeHost?: (o: LinuxNativeOptions) => HostLike
  startServer?: (o: ControlServerOptions) => Promise<ControlServer>
  emblems?: Pick<ReturnType<typeof createEmblemWriter>, 'apply' | 'forget'>
}

export type AdaptersState = 'off' | 'on' | 'failed'

export interface LinuxFolderStatus {
  running: boolean
  /** The control socket the Thunar / GNOME Files items use: 'on', 'failed' (the folder works, the items cannot ask) or 'off' (not started). */
  adapters: AdaptersState
  socket: string | null
}

/** Listings waiting for their marks: the newest MAX_WAITING folders (an older listing is not worth marking: it is no longer on screen). */
export const MAX_WAITING = 20

export function createLinuxFolder(o: LinuxFolderOptions) {
  const log = o.log
  const mountpoint = o.mountpoint
  const resolver = createResolver(() => o.service() as unknown as ChildrenSource | null)
  const marks = createMarksService({
    resolve: resolver.resolve,
    pins: () => o.service()?.keep ?? null,
    // K1 (Agent 14's wiring read): the .driveignore rules are NOT asked for CRM items. They mean "not uploaded" (the Windows folder never marks a CRM file ignored and Keep ignores them); this folder is
    // read only, nothing is uploaded, and opening a CRM .psd downloads it. So no grey "ignored" emblem and Keep is never refused for it. (The marks service can still take such a predicate.)
    log: line => log?.info(`crm folder: ${line}`),
  })
  const handler = createControlHandler({ mountpoint, marks })
  const emblems = o.emblems ?? createEmblemWriter({ root: mountpoint, log: line => log?.info(`crm folder: ${line}`) })

  let up = false
  let server: ControlServer | null = null
  let adapters: AdaptersState = 'off'

  // ---- marks for what was just listed (never waited for by the file manager) ----
  const waiting = new Map<string, string[]>()
  let busy = false
  async function markListings(): Promise<void> {
    if (busy) return
    busy = true
    try {
      while (waiting.size > 0 && up) {
        const [folder, names] = waiting.entries().next().value as [string, string[]]
        waiting.delete(folder)
        const fuse = names.map(n => path.posix.join(folder, n))
        const got = await marks.marks(fuse)
        await emblems.apply(got.map(g => ({ path: path.posix.join(mountpoint, g.path), mark: g.mark })))
      }
    } catch (e) {
      log?.warn(`crm folder: the marks could not be set (${(e instanceof Error ? e.message : String(e)).slice(0, 80)})`)
    } finally {
      busy = false
    }
  }
  const onListed = (fusePath: string, names: string[]): void => {
    if (!up) return
    // the newest listing of a folder replaces an older one; past the limit the oldest waiting folder is dropped
    waiting.delete(fusePath)
    waiting.set(fusePath, names)
    while (waiting.size > MAX_WAITING) {
      const oldest = waiting.keys().next().value
      if (oldest === undefined) break
      waiting.delete(oldest)
    }
    void markListings()
  }

  const host: HostLike = (o.makeHost ?? createLinuxNative)({
    mountpoint,
    service: o.service,
    log: o.log,
    fsname: o.fsname,
    markerFile: o.markerFile,
    onListed,
  })
  const startSocket = o.startServer ?? startControlServer

  return {
    async start(): Promise<NativeStart> {
      const r = await host.start()
      if (!r.ok) return r
      up = true
      if (!server) {
        try {
          server = await startSocket({ dir: o.controlDir, handler, log: line => log?.info(`crm folder: ${line}`) })
          adapters = 'on'
          // the client program the right-click items run is written now that the socket it names is listening (a failure leaves the folder up and says the items cannot ask)
          if (o.clientFile) {
            try {
              await (o.writeClientFile ?? ensureClientFile)(o.clientFile, server.socketPath)
            } catch (e) {
              adapters = 'failed'
              log?.warn(`crm folder: the client program for the menu items could not be written, the items cannot ask the app (${(e instanceof Error ? e.message : String(e)).slice(0, 100)})`)
            }
          }
        } catch (e) {
          adapters = 'failed'
          log?.warn(`crm folder: the control socket did not start, the folder works without its menu items (${(e instanceof Error ? e.message : String(e)).slice(0, 100)})`)
        }
      }
      return r
    },

    /** Ends the folder (see mount-fuse-native.ts end). The control socket goes only when the folder does; a busy folder keeps both. */
    async end(opt: { force?: boolean } = {}): Promise<{ ended: boolean; busy?: boolean; lazy?: boolean; reason?: string }> {
      const r = await host.end(opt)
      if (r.ended || r.lazy) {
        up = false
        waiting.clear()
        const s = server
        server = null
        adapters = 'off'
        if (s) await s.stop().catch(() => undefined)
      }
      return r
    },

    alive: (): boolean => host.alive(),

    status(): LinuxFolderStatus {
      return { running: host.alive(), adapters, socket: server?.socketPath ?? null }
    },

    /** Tests and the wiring: the marks service (for the page's own questions, if ever). */
    marks,
  }
}
