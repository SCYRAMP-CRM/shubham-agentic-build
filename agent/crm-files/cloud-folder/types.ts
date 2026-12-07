import type { CrmCloudReasonCode, CrmCloudStatus } from '../../../shared/crm-cloud.ts'
import type { PinsHost } from '../pins-host.ts'
import type { CrmFilesService } from '../service.ts'
import type { WorkerStart } from './protocol.ts'
import type { StatusIcons } from './states.ts'

// F-420 phase 1: the contract between control.ts (always loaded: the setting, the status, the decisions) and host.ts (loaded ONLY when the folder is turned on: the worker thread with
// Windows' cloud-files calls). control.ts imports this file for types only, so turning the folder off never loads anything native.

/** What the record file (crm-cloud/registered.json) says was registered with Windows. */
export interface CloudRecord {
  id: string
  clsid: string
  provider: string
  name: string
  folder: string
  at: string
  /** F-420 fixes (G3): written before Windows was asked (the registration may or may not have been made). */
  pending?: boolean
}

/** A start that could not happen, with the person's reason. */
export class CloudStartError extends Error {
  code: CrmCloudReasonCode
  constructor(code: CrmCloudReasonCode, message: string) {
    super(message)
    this.code = code
  }
}

export interface CloudHostOptions {
  /** The agent's state folder (crm-cloud/ holds the records). */
  dir: string
  folder: string
  provider: string
  name: string
  /** This app copy's tag in the registry key (settings.ts instanceTag; tests: "scratch-..."). */
  tag: string
  service: () => CrmFilesService | null
  pins: () => PinsHost | null
  signedIn: () => boolean
  log?: { info(m: string): void; warn(m: string): void }
  /** Called once the folder is registered (to write the record) and once it is gone. */
  onRecord(r: CloudRecord | null): void
  /** Called when the folder stops by itself (its worker ended): the plain reason. */
  onStopped(reason: string): void
  /** Tests: a pretend worker instead of the real thread; how often a pass runs (default every minute). */
  createWorker?: (data: WorkerStart) => WorkerLike
  passEveryMs?: number
  /** Tests: a smaller download part than 4 MiB; how often the page's pins are looked at (default every 3 s). */
  partBytes?: number
  pageEveryMs?: number
  // F-420 phase 2 (the write side):
  /** Turning it off keeps every downloaded file as a plain file (the person's setting, read when it is turned off); default: only what was made or changed here stays (as phase 1). */
  keepFiles?: () => boolean
  /** This PC's name in a changed copy kept beside the CRM's ("<name> (conflict, <PC>, <date>)"). Default: the computer's name. */
  pc?: string
  /** Tests: how long a file must be still before it goes up (default 10 s), how soon a change in the folder brings a pass (default 3 s), Explorer's custom icons (null: none). */
  stableMs?: number
  changedPassMs?: number
  icons?: StatusIcons | null
  /** Tests (F-420 fixes): how long one call into the worker may take (default 60 s), and a stop (default 20 s). */
  callMs?: number
  stopMs?: number
  /** Tests (F-420 keep fix): how long a kept file that did not come waits before it is tried again (default 1 min, doubling). */
  keepRetryMs?: number
  /** Tests (F-420 keep fix 2, K1): how long one download of a kept file or folder may take as a call before it counts as slow (default 10 min). */
  keepCallMs?: number
}

/** F-420 phase 2: a file of the write side, as the status lists it. */
export type CloudPending = NonNullable<CrmCloudStatus['pending']>[number]
/** F-420 keep fix: a kept file whose bytes are not here (yet). */
export type CloudKeeping = NonNullable<CrmCloudStatus['keeping']>[number]
/** F-430 part B: an item the ignore rules keep out, as the status lists it. */
export type CloudIgnored = NonNullable<CrmCloudStatus['ignored']>[number]

/** What host.ts needs of a worker thread (a pretend one in the tests). */
export interface WorkerLike {
  postMessage(value: unknown, transfer?: readonly ArrayBuffer[]): void
  on(event: 'message' | 'error' | 'exit', listener: (...a: never[]) => void): unknown
  terminate(): Promise<number> | void
  /** F-420 fixes (F6): a worker left to finish no longer holds the agent's process open. */
  unref?(): void
}

export interface CloudHostStatus {
  registered: boolean
  registry: CrmCloudStatus['registry']
  counts: CrmCloudStatus['counts']
  lastPass: CrmCloudStatus['lastPass']
  /** F-451 step 0: the pass counts (optional: a host made without it says none). */
  passes?: CrmCloudStatus['passes']
  errors: CrmCloudStatus['errors']
  notes: string[]
  // F-420 phase 2:
  countsAt?: string | null
  pending?: CloudPending[]
  keeping?: CloudKeeping[]
  /** F-430 part B: what the ignore rules keep out (at most 50; counts.ignored has how many). */
  ignored?: CloudIgnored[]
  icons?: CrmCloudStatus['icons']
}

export interface CloudHost {
  /** Registers (or finds registered) and serves the folder; throws a CloudStartError with the plain reason. */
  start(): Promise<void>
  /** Stops serving. `unregister`: Windows forgets the folder, the registry entries go, the placeholders that hold nothing of this PC's own are removed (turn-off). */
  stop(o: { unregister: boolean }): Promise<void>
  status(): CloudHostStatus
  alive(): boolean
  /** A pass now (the CRM's tree made into placeholders). */
  pass(): Promise<void>
  /** F-420 phase 2: the person's "Try again" for files that wait or failed (one by its path in the folder, or all): a pass follows at once. How many. */
  retry?(rel?: string): number
  /** F-420 fixes 2 (R2): a worker left to finish a stop or a start that did not answer in time: resolved when it has ended (null: none). */
  finishing?(): Promise<void> | null
}

export interface CloudHostModule {
  createCloudHost(o: CloudHostOptions): CloudHost
  /** Removes a registration left behind (no folder is served while this runs): Windows' own unregister, the registry entries, nothing else. `keepFiles`: the turn-off setting (phase 2). */
  removeRegistration(r: CloudRecord, o?: Pick<CloudHostOptions, 'log' | 'createWorker' | 'stopMs'> & { keepFiles?: boolean; provider?: string; tag?: string }): Promise<void>
}
