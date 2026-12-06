import { parentPort, workerData } from 'node:worker_threads'
import { createBridgeClient, type BridgeBuffers } from '../winfsp-bridge.ts'
import { mountFuse } from './fuse-native.ts'

// F-436 (Linux CRM Files folder), slice 1: the folder's own thread, the Linux twin of winfsp-worker.ts. libfuse (through koffi) lives here; every question about the CRM goes to the agent's main thread through the
// SAME blocking bridge the Windows drive uses (winfsp-bridge.ts). Nothing imports this file but the host's `new Worker(...)` (mount-fuse-native.ts), so it is dormant on Windows.
// Messages TO the main thread: { type: 'ready' } once the folder is mounted, { type: 'error', message }, { type: 'stopped' }, { type: 'fs', ... } (the bridge's questions), { type: 'log', line }.
// Message FROM it: { type: 'stop' }. When the worker or the whole agent ends, the kernel drops the mount with the process (an in-process folder has no one to outlive).

const { bufs, mountpoint, fsname } = workerData as { bufs: BridgeBuffers; mountpoint: string; fsname?: string }
const port = parentPort!
const ops = createBridgeClient(port, bufs)
// Slice 1 is read only: the save calls are never made, and none is offered.
ops.writes = undefined

mountFuse({
  mountpoint,
  ops,
  fsname,
  log: line => port.postMessage({ type: 'log', line }),
  // a folder was just listed: the main thread (which knows the marks) is told its names, never waited for
  onListed: (path, names) => port.postMessage({ type: 'listed', path, names }),
}).then(
  mount => {
    port.postMessage({ type: 'ready' })
    // The folder was unmounted from outside (a person ran fusermount3 -u, or the kernel dropped it): the thread ends, and the host tells the person.
    void mount.done.then(r => {
      if (!r.stoppedByUs) {
        port.postMessage({ type: 'error', message: 'the folder was unmounted from outside' })
        setTimeout(() => process.exit(0), 50)
      }
    })
    // W1: the thread is ended ONLY when libfuse's loop has ended (the callbacks are freed by then). A busy folder stays mounted and served; a forced (lazy) detach waits for the last user to leave.
    const finish = () => {
      port.postMessage({ type: 'stopped' })
      setTimeout(() => process.exit(0), 50)
    }
    port.on('message', (m: { type?: string; force?: boolean }) => {
      if (m?.type !== 'stop') return
      mount.stop({ force: m.force === true }).then(
        r => {
          if (r.status === 'ended') finish()
          else if (r.status === 'busy') port.postMessage({ type: 'busy', reason: r.reason })
          else if (r.status === 'lazy') {
            port.postMessage({ type: 'lazy' })
            void mount.done.then(finish)
          } else port.postMessage({ type: 'error', message: `the folder did not stop cleanly: ${r.reason}` })
        },
        e => port.postMessage({ type: 'error', message: `the folder did not stop cleanly: ${(e as Error).message}` }),
      )
    })
  },
  e => {
    port.postMessage({ type: 'error', message: (e as Error).message })
    setTimeout(() => process.exit(1), 50)
  },
)
