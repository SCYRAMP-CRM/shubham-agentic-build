import type { CloudRecord } from './types.ts'

// F-420 phase 1: the messages between the cloud folder's worker thread (worker.ts, provider.ts) and the agent's main thread (host.ts). Plain data only (structured clone).
//
// Main -> worker: { type: 'call', seq, op, args } (answered by one 'result' with the same seq), and the download's answers ('transfer', 'fail'), which need no reply.
// Worker -> main: 'result'; the events 'fetch' (Windows asks for a file's bytes), 'cancel' (it does not want them any more), 'pins', 'changed' (phase 2), 'log'.

/** One file's bytes asked by Windows (a FETCH_DATA callback, copied out of it at once). */
export interface FetchAsk {
  /** CF_CONNECTION_KEY and CF_TRANSFER_KEY, as text (they are 64-bit). */
  conn: string
  transfer: string
  /** The CRM node's id (the placeholder's file identity). */
  id: string
  /** The file's size as the placeholder has it. */
  size: number
  offset: number
  length: number
}

/** Windows' own "Always keep on this device" (pinned) / "Free up space" (unpinned) on a file or folder of the folder, or neither any more ('none'), as its attributes changed. */
export interface PinChange {
  rel: string
  pin: 'pinned' | 'unpinned' | 'none'
}

/** F-420 phase 2: Windows' word on one placeholder, with the CRM id it carries (its identity, as the agent gave it). */
export interface PlaceholderInfo {
  inSync: boolean
  pin: number
  /** Bytes written here since it was last marked in sync (Windows keeps a written file "in sync": only this tells). */
  modified: number
  onDisk: number
  identity: string
}

/** One entry of the folder as the worker looked at it: its path (backslashes), Windows' attributes, and (phase 2) its size and its write time in ms (Windows' own FILETIME). */
export type ScanEntry = [rel: string, attrs: number, size: number, mtime: number]

export type WorkerEvent =
  | { type: 'result'; seq: number; ok: true; value: unknown }
  | { type: 'result'; seq: number; ok: false; error: string }
  | { type: 'fetch'; asks: FetchAsk[] }
  | { type: 'cancel'; transfers: string[] }
  | { type: 'pins'; changes: PinChange[] }
  | { type: 'log'; line: string }
  /** F-420 phase 2: something changed in the folder (once per burst): the host looks soon. */
  | { type: 'changed'; count: number }

export type MainMessage =
  | { type: 'call'; seq: number; op: string; args: unknown }
  /** Bytes for a transfer: [offset, offset + data.length); `total` and `done` drive Explorer's progress bar. */
  | { type: 'transfer'; conn: string; transfer: string; offset: number; data: Uint8Array; total: number; done: number }
  /** The transfer cannot be done: Windows gets this NTSTATUS (the program that opened the file sees a plain error, never a hang). */
  | { type: 'fail'; conn: string; transfer: string; offset: number; length: number; status: number }

/** What the worker was started with. */
export interface WorkerStart {
  folder: string
  provider: string
  name: string
  tag: string
}

export interface StartResult {
  record: CloudRecord
  entry: boolean
}
