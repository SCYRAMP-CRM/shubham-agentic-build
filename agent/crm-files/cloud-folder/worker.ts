import { parentPort, workerData } from 'node:worker_threads'
import type { MainMessage, WorkerEvent, WorkerStart } from './protocol.ts'
import { createProvider } from './provider.ts'

// F-420 phase 1: the cloud folder's own thread. Windows' cloud-files calls (through koffi) live here and only here; host.ts on the main thread answers with the CRM's bytes. The first thing
// that loads a library in this thread is cfapi.ts, which raises koffi's callback limit before it (see cfapi.ts). When the worker or the whole agent ends, Windows drops the connection with it:
// the folder stays, its icons stay, files kept on this PC still open, and a file only in the CRM says plainly that the provider is not running.

const port = parentPort!
const post = (m: WorkerEvent) => port.postMessage(m)
const provider = createProvider({ ...(workerData as WorkerStart), post, log: line => post({ type: 'log', line }) })

port.on('message', (m: MainMessage) => {
  if (m.type === 'transfer' || m.type === 'fail') {
    try {
      provider.answer(m)
    } catch (e) {
      post({ type: 'log', line: `cloud folder: a download's answer failed (${e instanceof Error ? e.message : String(e)})` })
    }
    return
  }
  if (m.type !== 'call') return
  provider.call(m.op, m.args).then(
    value => post({ type: 'result', seq: m.seq, ok: true, value }),
    (e: unknown) => {
      const record = (e as { record?: unknown })?.record
      post({ type: 'result', seq: m.seq, ok: false, error: e instanceof Error ? e.message : String(e), ...(record ? { record } : {}) } as WorkerEvent)
    },
  )
})
