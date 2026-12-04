import path from 'node:path'
import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'
import { fakeCrm, seed } from './crm.fake.ts'
import { createWinMount, INAPP_MARKER } from './mount-win.ts'
import { createWinNative } from './mount-winfsp-native.ts'
import { createCrmFiles } from './service.ts'

// F-418 (B2), the child of winfsp-hardkill-live.test.ts: ONE agent-like process that serves the in-app drive on a SPARE letter over a fake CRM, so the test can end it the hard way (by its exact process id)
// and start the next one over the same state folder, as the app's restart does. Never part of the product; never given the real letter; the drive is labelled "agent drive" (his rule for every test drive).
// argv: <state folder> <letter> <boot offset ms>  (the "PC started" time handed to the mount = now + the offset: a negative offset puts the boot BEFORE a fresh marker, a positive one AFTER it).
// It prints one JSON line when its drive is up or has said why not ({ready, pid, status, state}), then answers one command per input line: "again" (the person's button: setDriver native), "status", "close" (a clean shutdown: close(), exit 0).

const [stateDir, letter, offset] = process.argv.slice(2)
if (!stateDir || !/^[D-Z]:$/i.test(letter ?? '') || letter.toUpperCase() === 'Y:') {
  console.error('needs a state folder and a spare letter (never Y:)')
  process.exit(2)
}

const crm = fakeCrm()
seed(crm)
const svc = createCrmFiles({ client: crm.client as never, fetch: crm.gfetch as never, ttlMs: 5000 })
const native = createWinNative({
  letter: letter.toUpperCase(),
  service: () => svc,
  markerFile: path.join(stateDir, INAPP_MARKER),
  createWorker: data => new Worker(new URL('./winfsp-worker.ts', import.meta.url), { workerData: { ...data, label: 'agent drive' } }) as never,
})
const m = createWinMount({
  exe: path.join(stateDir, 'no-such-host.exe'),
  dir: stateDir,
  letter: letter.toUpperCase(),
  signedIn: () => true,
  service: () => svc,
  native,
  bridge: { client: { request: async () => new Response('{}') }, forward: async (_r, res) => void res.end('{}') },
  platform: 'win32',
  hostState: path.join(stateDir, 'host'),
  openFolder: () => undefined,
  watchMs: 1000,
  bootTimeMs: () => Date.now() + Number(offset ?? '-3600000'),
  log: { info: l => console.error('info ' + l), warn: l => console.error('warn ' + l) },
})

const line = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n')
const brief = async () => {
  const s = await m.status()
  return { mounted: s.mounted, mountVia: s.mountVia, method: s.method, problem: s.problem, notice: s.notice, inAppCrash: s.inAppCrash, reasonCode: s.reasonCode }
}

await m.resume()
line({ ready: true, pid: process.pid, status: await brief() })

const rl = createInterface({ input: process.stdin })
rl.on('line', async cmd => {
  if (cmd === 'close') {
    await m.close()
    line({ closed: true })
    process.exit(0)
  }
  if (cmd === 'again') await m.setDriver('native')
  line({ status: await brief() })
})
