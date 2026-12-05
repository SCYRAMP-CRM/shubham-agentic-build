import { createRequire } from 'node:module'
import type * as Koffi from 'koffi'
import { currentSid, loadWinRegistry, type Reg } from './win-registry.ts'

// F-420 phase 1: Windows' Cloud Files API (cldapi.dll), the shell's change signal (shell32.dll) and the file attributes (kernel32.dll), through koffi: the same signed addon the agent already
// loads for WinFsp. No program and no library of ours (so Smart App Control has nothing to block, and no certificate is needed). Ported from the 4 Dec proof (proto/cf.mjs), checked against
// cfapi.h for x64; the sizes are asserted at load (a layout that does not match refuses to run instead of corrupting memory).
// It is loaded ONLY in the cloud folder's worker thread (host.ts starts it when the folder is turned on), and in the live tests.
//
// THE CALLBACK LIMIT: Windows calls the provider's callbacks on its own threads; koffi hands each one to this thread's event loop and keeps the Windows thread waiting meanwhile. koffi lets
// at most `max_async_calls` such calls wait at once (256 by default) and CRASHES the process past that (a burst of 10,000 notifications killed the proof). The limit is raised to 4,096 here,
// before the first library is loaded (koffi refuses a change after that), and the callbacks stay tiny (provider.ts: copy, queue, return).

export const CALLBACK_LIMIT = 4096

const SIZES = { CF_SYNC_REGISTRATION: 72, CF_SYNC_POLICIES: 24, CF_CALLBACK_INFO: 152, CF_OPERATION_INFO: 48, CF_PLACEHOLDER_CREATE_INFO: 88 } as const

export interface CfFunctions {
  CfRegisterSyncRoot(path: string, reg: unknown, pol: unknown, flags: number): number
  CfUnregisterSyncRoot(path: string): number
  CfGetSyncRootInfoByPath(path: string, infoClass: number, buf: Buffer, len: number, ret: number[]): number
  CfConnectSyncRoot(path: string, table: Buffer, ctx: null, flags: number, key: unknown[]): number
  CfDisconnectSyncRoot(key: unknown): number
  CfExecute(info: unknown, params: Buffer): number
  CfReportProviderProgress(conn: unknown, transfer: unknown, total: bigint, done: bigint): number
  CfCreatePlaceholders(base: string, arr: unknown[], count: number, flags: number, processed: number[]): number
  CfOpenFileWithOplock(path: string, flags: number, handle: unknown[]): number
  CfCloseHandle(h: unknown): void
  CfGetWin32HandleFromProtectedHandle(h: unknown): unknown
  CfSetPinState(h: unknown, state: number, flags: number, ovl: null): number
  CfSetInSyncState(h: unknown, state: number, flags: number, usn: null): number
  CfHydratePlaceholder: { async(h: unknown, off: bigint, len: bigint, flags: number, ovl: null, cb: (e: unknown, r: number) => void): void }
  CfDehydratePlaceholder: { async(h: unknown, off: bigint, len: bigint, flags: number, ovl: null, cb: (e: unknown, r: number) => void): void }
  CfGetPlaceholderInfo(h: unknown, infoClass: number, buf: Buffer, len: number, ret: number[]): number
  CfUpdatePlaceholder(h: unknown, meta: Buffer | null, identity: Buffer | null, idLen: number, ranges: null, count: number, flags: number, usn: null, ovl: null): number
  GetFileAttributesW(path: string): number
  SHChangeNotify: { async(event: number, flags: number, a: string | null, b: null, cb: (e: unknown) => void): void }
  // F-420 phase 2 (the write side):
  /** A file or folder made on this PC becomes a placeholder (with the CRM id it now has). */
  CfConvertToPlaceholder(h: unknown, identity: Buffer | null, idLen: number, flags: number, usn: number[], ovl: null): number
  /** A placeholder becomes a plain file again (turning the folder off with "keep every file"). */
  CfRevertPlaceholder(h: unknown, flags: number, ovl: null): number
  /** Attributes, times and size in one call (WIN32_FILE_ATTRIBUTE_DATA, 36 bytes). */
  GetFileAttributesExW(path: string, level: number, data: Buffer): boolean
  GetFileSizeEx(h: unknown, size: bigint[]): boolean
  GetFileTime(h: unknown, created: null, accessed: null, written: bigint[]): boolean
  /** A rename that NEVER replaces what is at the new place (flags 0: no MOVEFILE_REPLACE_EXISTING; node's rename would replace it). */
  MoveFileExW(from: string, to: string, flags: number): boolean
  // F-420 fixes (F4): a file opened ONCE, shared with nobody, its state read and its removal made through that very handle (nothing can change it in between)
  CreateFileW(path: string, access: number, share: number, sa: null, disposition: number, flags: number, template: null): unknown
  SetFileInformationByHandle(h: unknown, infoClass: number, info: Buffer, size: number): boolean
  CloseHandle(h: unknown): boolean
}

export interface CfNative {
  koffi: typeof Koffi
  f: CfFunctions
  /** The pointer type of a cldapi callback (for koffi.register). */
  callbackType: unknown
  callbackInfo: unknown
  reg: Reg
  sid: string
}

let loaded: CfNative | null = null

/**
 * Sets koffi's limit of waiting callbacks to CALLBACK_LIMIT. It must run before the first library is loaded in this thread: past that koffi refuses, and a limit below CALLBACK_LIMIT then
 * makes this throw (the folder refuses to start rather than run where a burst of callbacks could crash the app).
 */
export function setCallbackLimit(k: typeof Koffi): void {
  const now = k.config() as { max_async_calls: number }
  if (now.max_async_calls >= CALLBACK_LIMIT) return
  try {
    k.config({ ...now, max_async_calls: CALLBACK_LIMIT })
  } catch (e) {
    throw new Error(`koffi's limit of waiting callbacks could not be raised to ${CALLBACK_LIMIT} (${e instanceof Error ? e.message : String(e)})`)
  }
  if ((k.config() as { max_async_calls: number }).max_async_calls < CALLBACK_LIMIT) throw new Error(`koffi's limit of waiting callbacks is not ${CALLBACK_LIMIT}`)
}

/** Loads Windows' libraries once per thread (koffi's type names are per thread). */
export function loadNative(): CfNative {
  if (loaded) return loaded
  const koffi = createRequire(import.meta.url)('koffi') as typeof Koffi
  setCallbackLimit(koffi)
  const cld = koffi.load('cldapi.dll')
  const k32 = koffi.load('kernel32.dll')
  const sh = koffi.load('shell32.dll')
  const GUID = koffi.struct('SAD_CF_GUID', { Data1: 'uint32', Data2: 'uint16', Data3: 'uint16', Data4: koffi.array('uint8', 8) })
  const CF_SYNC_REGISTRATION = koffi.struct('SAD_CF_SYNC_REGISTRATION', {
    StructSize: 'uint32',
    ProviderName: 'str16',
    ProviderVersion: 'str16',
    SyncRootIdentity: 'void *',
    SyncRootIdentityLength: 'uint32',
    FileIdentity: 'void *',
    FileIdentityLength: 'uint32',
    ProviderId: GUID,
  })
  const CF_SYNC_POLICIES = koffi.struct('SAD_CF_SYNC_POLICIES', {
    StructSize: 'uint32',
    HydrationPrimary: 'uint16',
    HydrationModifier: 'uint16',
    PopulationPrimary: 'uint16',
    PopulationModifier: 'uint16',
    InSync: 'uint32',
    HardLink: 'uint32',
    PlaceholderManagement: 'uint32',
  })
  const CF_CALLBACK_INFO = koffi.struct('SAD_CF_CALLBACK_INFO', {
    StructSize: 'uint32',
    ConnectionKey: 'int64',
    CallbackContext: 'void *',
    VolumeGuidName: 'void *',
    VolumeDosName: 'void *',
    VolumeSerialNumber: 'uint32',
    SyncRootFileId: 'int64',
    SyncRootIdentity: 'void *',
    SyncRootIdentityLength: 'uint32',
    FileId: 'int64',
    FileSize: 'int64',
    FileIdentity: 'void *',
    FileIdentityLength: 'uint32',
    NormalizedPath: 'void *',
    TransferKey: 'int64',
    PriorityHint: 'uint8',
    CorrelationVector: 'void *',
    ProcessInfo: 'void *',
    RequestKey: 'int64',
  })
  const CF_OPERATION_INFO = koffi.struct('SAD_CF_OPERATION_INFO', {
    StructSize: 'uint32',
    Type: 'uint32',
    ConnectionKey: 'int64',
    TransferKey: 'int64',
    CorrelationVector: 'void *',
    SyncStatus: 'void *',
    RequestKey: 'int64',
  })
  const CF_PLACEHOLDER_CREATE_INFO = koffi.struct('SAD_CF_PLACEHOLDER_CREATE_INFO', {
    RelativeFileName: 'str16',
    CreationTime: 'int64',
    LastAccessTime: 'int64',
    LastWriteTime: 'int64',
    ChangeTime: 'int64',
    FileAttributes: 'uint32',
    FileSize: 'int64',
    FileIdentity: 'void *',
    FileIdentityLength: 'uint32',
    Flags: 'uint32',
    Result: 'int32',
    CreateUsn: 'int64',
  })
  const got = {
    CF_SYNC_REGISTRATION: koffi.sizeof(CF_SYNC_REGISTRATION),
    CF_SYNC_POLICIES: koffi.sizeof(CF_SYNC_POLICIES),
    CF_CALLBACK_INFO: koffi.sizeof(CF_CALLBACK_INFO),
    CF_OPERATION_INFO: koffi.sizeof(CF_OPERATION_INFO),
    CF_PLACEHOLDER_CREATE_INFO: koffi.sizeof(CF_PLACEHOLDER_CREATE_INFO),
  }
  for (const [name, size] of Object.entries(SIZES)) if (got[name as keyof typeof got] !== size) throw new Error(`${name} is ${got[name as keyof typeof got]} bytes here, not ${size}: the cloud folder refuses to run`)
  const callbackType = koffi.pointer(koffi.proto('void __stdcall SAD_CF_CALLBACK(void *info, void *params)'))
  const f = {
    CfRegisterSyncRoot: cld.func('int32_t __stdcall CfRegisterSyncRoot(str16 path, SAD_CF_SYNC_REGISTRATION *reg, SAD_CF_SYNC_POLICIES *pol, uint32_t flags)'),
    CfUnregisterSyncRoot: cld.func('int32_t __stdcall CfUnregisterSyncRoot(str16 path)'),
    CfGetSyncRootInfoByPath: cld.func('int32_t __stdcall CfGetSyncRootInfoByPath(str16 path, uint32_t infoClass, void *buf, uint32_t len, _Out_ uint32_t *ret)'),
    CfConnectSyncRoot: cld.func('int32_t __stdcall CfConnectSyncRoot(str16 path, void *table, void *ctx, uint32_t flags, _Out_ int64_t *key)'),
    CfDisconnectSyncRoot: cld.func('int32_t __stdcall CfDisconnectSyncRoot(int64_t key)'),
    CfExecute: cld.func('int32_t __stdcall CfExecute(SAD_CF_OPERATION_INFO *info, void *params)'),
    CfReportProviderProgress: cld.func('int32_t __stdcall CfReportProviderProgress(int64_t conn, int64_t transfer, int64_t total, int64_t done)'),
    CfCreatePlaceholders: cld.func('int32_t __stdcall CfCreatePlaceholders(str16 base, _Inout_ SAD_CF_PLACEHOLDER_CREATE_INFO *arr, uint32_t count, uint32_t flags, _Out_ uint32_t *processed)'),
    CfOpenFileWithOplock: cld.func('int32_t __stdcall CfOpenFileWithOplock(str16 path, uint32_t flags, _Out_ void **handle)'),
    CfCloseHandle: cld.func('void __stdcall CfCloseHandle(void *handle)'),
    CfGetWin32HandleFromProtectedHandle: cld.func('void * __stdcall CfGetWin32HandleFromProtectedHandle(void *handle)'),
    CfSetPinState: cld.func('int32_t __stdcall CfSetPinState(void *h, uint32_t state, uint32_t flags, void *ovl)'),
    CfSetInSyncState: cld.func('int32_t __stdcall CfSetInSyncState(void *h, uint32_t state, uint32_t flags, void *usn)'),
    CfHydratePlaceholder: cld.func('int32_t __stdcall CfHydratePlaceholder(void *h, int64_t off, int64_t len, uint32_t flags, void *ovl)'),
    CfDehydratePlaceholder: cld.func('int32_t __stdcall CfDehydratePlaceholder(void *h, int64_t off, int64_t len, uint32_t flags, void *ovl)'),
    CfGetPlaceholderInfo: cld.func('int32_t __stdcall CfGetPlaceholderInfo(void *h, uint32_t infoClass, void *buf, uint32_t len, _Out_ uint32_t *ret)'),
    CfUpdatePlaceholder: cld.func('int32_t __stdcall CfUpdatePlaceholder(void *h, void *meta, void *identity, uint32_t idLen, void *ranges, uint32_t count, uint32_t flags, void *usn, void *ovl)'),
    GetFileAttributesW: k32.func('uint32_t __stdcall GetFileAttributesW(str16 path)'),
    SHChangeNotify: sh.func('void __stdcall SHChangeNotify(int32_t event, uint32_t flags, str16 a, void *b)'),
    CfConvertToPlaceholder: cld.func('int32_t __stdcall CfConvertToPlaceholder(void *h, void *identity, uint32_t idLen, uint32_t flags, _Out_ int64_t *usn, void *ovl)'),
    CfRevertPlaceholder: cld.func('int32_t __stdcall CfRevertPlaceholder(void *h, uint32_t flags, void *ovl)'),
    GetFileAttributesExW: k32.func('bool __stdcall GetFileAttributesExW(str16 path, int32_t level, void *data)'),
    GetFileSizeEx: k32.func('bool __stdcall GetFileSizeEx(void *h, _Out_ int64_t *size)'),
    GetFileTime: k32.func('bool __stdcall GetFileTime(void *h, void *created, void *accessed, _Out_ uint64_t *written)'),
    MoveFileExW: k32.func('bool __stdcall MoveFileExW(str16 from, str16 to, uint32_t flags)'),
    CreateFileW: k32.func('void * __stdcall CreateFileW(str16 path, uint32_t access, uint32_t share, void *sa, uint32_t disposition, uint32_t flags, void *tmpl)'),
    SetFileInformationByHandle: k32.func('bool __stdcall SetFileInformationByHandle(void *h, int32_t infoClass, void *info, uint32_t size)'),
    CloseHandle: k32.func('bool __stdcall CloseHandle(void *h)'),
  } as unknown as CfFunctions
  loaded = { koffi, f, callbackType, callbackInfo: CF_CALLBACK_INFO, reg: loadWinRegistry(koffi), sid: currentSid(koffi) }
  return loaded
}

export const hex = (n: number) => `0x${(n >>> 0).toString(16).padStart(8, '0')}`
export const ok = (hr: number) => hr >= 0
