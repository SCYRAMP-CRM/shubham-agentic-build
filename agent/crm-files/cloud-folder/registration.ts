import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { hex, ok, type CfNative } from './cfapi.ts'
import { entryState, removeEntries, writeEntries, type Removal } from './registry.ts'
import { cloudIdentity, type CloudIdentity } from './settings.ts'

// F-420 phase 1: making the folder Windows' cloud folder, and undoing it. In the order proven on 4 Dec: (1) CfRegisterSyncRoot on the folder, (2) the one HKLM entry and the left-pane keys
// (registry.ts), then the worker connects (provider.ts). Undoing: Windows' own CfUnregisterSyncRoot (it also removes the HKLM entry it finds for the folder), then every key of ours that is
// still there, then the shell is told its folders changed, so an open Explorer window drops the left-pane entry. A registration that fails part way is undone before the error is thrown.

/** The provider's own words in the registration (a made-up id: Windows uses it for its own records only). */
const PROVIDER_VERSION = '1.0'
const PROVIDER_ID = { Data1: 0x5ad0c10d, Data2: 0xf420, Data3: 0x4a11, Data4: [0x9c, 0x8d, 0x0e, 0x1f, 0x2a, 0x3b, 0x4c, 0x5d] }
/** CF_REGISTER_FLAG_UPDATE / _MARK_IN_SYNC_ON_ROOT */
const REGISTER_UPDATE = 0x1
const MARK_IN_SYNC_ON_ROOT = 0x4
/** CF_SYNC_ROOT_INFO_STANDARD */
const ROOT_INFO_STANDARD = 1
/** SHCNE_ASSOCCHANGED: the shell looks at its folders (and the left pane) again. */
const SHCNE_ASSOCCHANGED = 0x08000000

/**
 * Is `folder` a registered cloud folder now (of any provider), and whose? F-420 fixes (F7): with its SyncRootIdentity, which this app sets to its registry key's name (provider!SID!tag):
 * two copies of the app (Build and Dev) have the same provider name, so the name alone cannot tell this copy's folder from the other's.
 */
export function syncRootOf(n: CfNative, folder: string): { registered: boolean; provider: string | null; identity: string | null } {
  const buf = Buffer.alloc(8192)
  const hr = n.f.CfGetSyncRootInfoByPath(folder, ROOT_INFO_STANDARD, buf, buf.length, [0])
  if (!ok(hr)) return { registered: false, provider: null, identity: null }
  // CF_SYNC_ROOT_STANDARD_INFO: SyncRootFileId 8, four policies 4 each, ProviderStatus 4, then ProviderName[256] WCHAR at 28, ProviderVersion[256] WCHAR at 540, SyncRootIdentityLength at
  // 1052, SyncRootIdentity from 1056
  const idLen = Math.min(buf.readUInt32LE(1052), buf.length - 1056)
  return { registered: true, provider: buf.toString('utf16le', 28, 28 + 512).split(String.fromCharCode(0))[0], identity: idLen > 0 ? buf.toString('utf8', 1056, 1056 + idLen) : null }
}

/** F-420 fixes (F7): the folder is registered by THIS app copy (its provider name AND its own key name as the sync root's identity). */
export const isOurs = (r: { registered: boolean; provider: string | null; identity: string | null }, identity: CloudIdentity): boolean => r.registered && r.provider === identity.provider && r.identity === identity.id

export interface Registered {
  identity: CloudIdentity
  sid: string
  folder: string
}

/**
 * Makes `folder` (made if missing) this app's cloud folder. A folder registered by ANOTHER provider (OneDrive, another app copy) is refused, never taken over. The registry is written only
 * after Windows accepted the folder; if that fails, Windows forgets the folder again.
 */
export function registerFolder(n: CfNative, o: { folder: string; provider: string; name: string; tag: string }): Registered {
  // Only a full path on a drive (a relative one would land wherever the process happens to stand: found while testing, 5 Dec 2026).
  if (!/^[A-Za-z]:\\/.test(o.folder) || path.win32.normalize(o.folder) !== o.folder) throw new Error('The cloud folder must be a full Windows path (C:\\...).')
  const identity = cloudIdentity({ provider: o.provider, name: o.name, sid: n.sid, tag: o.tag })
  mkdirSync(o.folder, { recursive: true })
  const before = syncRootOf(n, o.folder)
  if (before.registered && before.provider !== o.provider) throw new Error(`The folder is already a cloud folder of ${before.provider || 'another program'}: choose another one.`)
  // F-420 fixes (F7): the same provider name but not this copy's identity: another copy of this app (Build and Dev) or a registration of another kind: never taken over
  if (before.registered && !isOurs(before, identity)) throw new Error('The folder is already the CRM Files folder of another copy of this app: choose another one.')
  const own = Buffer.from(identity.id, 'utf8')
  const reg = {
    StructSize: 72,
    ProviderName: o.provider,
    ProviderVersion: PROVIDER_VERSION,
    SyncRootIdentity: own,
    SyncRootIdentityLength: own.length,
    FileIdentity: null,
    FileIdentityLength: 0,
    ProviderId: PROVIDER_ID,
  }
  const pol = {
    StructSize: 24,
    HydrationPrimary: 2, // FULL: a file comes whole
    HydrationModifier: 4, // AUTO_DEHYDRATION_ALLOWED: Windows may free a file nobody keeps
    PopulationPrimary: 3, // ALWAYS_FULL: the agent makes every placeholder itself (no listing callbacks)
    PopulationModifier: 0,
    // NONE, as proven. NOTE (a scratch check, 5 Dec 2026): a file written on this PC STAYS "in sync" for Windows, with this policy and with TRACK_ALL alike; only its ModifiedDataSize
    // tells. So the agent never trusts the in-sync state alone (provider.ts placeholderInfo / ownBytes): a file with modified data is never updated, freed or removed by it.
    InSync: 0,
    HardLink: 0,
    PlaceholderManagement: 0,
  }
  const hr = n.f.CfRegisterSyncRoot(o.folder, reg, pol, MARK_IN_SYNC_ON_ROOT | (before.registered ? REGISTER_UPDATE : 0))
  if (!ok(hr)) throw new Error(`Windows did not accept the folder as a cloud folder (${hex(hr)}).`)
  try {
    writeEntries(n.reg, identity, n.sid, o.folder)
  } catch (e) {
    n.f.CfUnregisterSyncRoot(o.folder)
    throw e
  }
  return { identity, sid: n.sid, folder: o.folder }
}

export interface Unregistered extends Removal {
  /** Windows' own unregister: its answer, or null when the folder was not registered. */
  windows: string | null
}

/**
 * Windows forgets the folder; every registry key of this registration goes; the shell is told. Each step is tried even when one before it fails. The shell's signal goes through koffi's
 * .async form and is WAITED for: a worker thread ended while such a call is still out crashes the whole process (found live, 5 Dec 2026).
 */
export async function unregisterFolder(n: CfNative, identity: CloudIdentity, folder: string): Promise<Unregistered> {
  let windows: string | null = null
  const failed: string[] = []
  try {
    const now = syncRootOf(n, folder)
    // F-420 fixes (F7): only THIS copy's registration is undone; another's (another copy of the app, another provider) is left alone and said
    if (now.registered && !isOurs(now, identity)) failed.push(`the folder is registered by ${now.provider === identity.provider ? 'another copy of this app' : now.provider || 'another program'}: it was left alone`)
    else if (now.registered) {
      const hr = n.f.CfUnregisterSyncRoot(folder)
      windows = hex(hr)
      if (!ok(hr)) failed.push(`Windows did not forget the folder (${windows})`)
    }
  } catch (e) {
    failed.push(`Windows' unregister: ${e instanceof Error ? e.message : String(e)}`)
  }
  const r = removeEntries(n.reg, identity)
  await new Promise<void>(resolve => n.f.SHChangeNotify.async(SHCNE_ASSOCCHANGED, 0, null, null, () => resolve()))
  return { windows, removed: r.removed, failed: [...failed, ...r.failed] }
}

/** The ONE HKLM entry as it stands, for the status. */
export function entryOf(n: CfNative, identity: CloudIdentity): { entry: boolean; folder: string | null } {
  return entryState(n.reg, identity, n.sid)
}
