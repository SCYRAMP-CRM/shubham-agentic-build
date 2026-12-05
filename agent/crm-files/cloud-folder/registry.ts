import { CRM_CLOUD_SCRATCH_NAME } from '../../../shared/crm-cloud.ts'
import type { CloudIdentity } from './settings.ts'
import type { Reg } from './win-registry.ts'

// F-420 phase 1: WHICH registry keys the cloud folder writes, and nothing else (Shubham's word, 4 Dec 2026, "Yes to both": the one HKLM SyncRootManager entry, written only while he has the
// folder turned on, removed when he turns it off; builders write it only for scratch folders named "agent drive"). Exactly as proven on 4 Dec (C:/saw/explorer-icons-20261204, OPUS-RESULT-2.md):
//   HKLM  SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\<provider!SID!tag>   DisplayNameResource, IconResource, Flags 34, NamespaceCLSID; UserSyncRoots\<SID> = the folder.
//         This is the ONE key that makes File Explorer draw the status icons and offer "Always keep on this device" / "Free up space". Ordinary users may create it (no administrator, no
//         prompt): Windows lets BUILTIN\Users create subkeys there, and the creator owns its own.
//   HKCU  Software\Classes\CLSID\{class id}  (+ DefaultIcon, InProcServer32, Instance\InitPropertyBag, ShellFolder),
//         Software\Microsoft\Windows\CurrentVersion\Explorer\Desktop\NameSpace\{class id},
//         Software\Microsoft\Windows\CurrentVersion\Explorer\HideDesktopIcons\NewStartPanel  value {class id}:  the folder's entry in Explorer's left pane (and not on the desktop).
// The class id is made from the key's name (settings.ts clsidOf), so these are always found again. A removal touches only these names; every step is tried even when one before it fails.

export const SRM = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager'
export const CLSIDS = 'Software\\Classes\\CLSID'
export const NAMESPACE = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace'
export const HIDE = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\NewStartPanel'
/** Windows' own cloud icon (imageres.dll), as OneDrive-like folders use. */
export const ICON = '%SystemRoot%\\system32\\imageres.dll,-1043'
/** SyncRootManager Flags as proven (34 = 0x22). */
export const SRM_FLAGS = 34
/** The shell's "folder shortcut" class that shows a folder in the left pane (as OneDrive's entry does). */
const FOLDER_SHORTCUT = '{0E5AAE11-A475-4c5b-AB00-C66DE400274E}'

export interface EntryKeys {
  hklm: string
  clsid: string
  namespace: string
}

export function keysOf(id: CloudIdentity): EntryKeys {
  return { hklm: `${SRM}\\${id.id}`, clsid: `${CLSIDS}\\${id.clsid}`, namespace: `${NAMESPACE}\\${id.clsid}` }
}

/**
 * Inside a test run (node's test runner sets NODE_TEST_CONTEXT; a worker thread gets a copy of it) only a scratch registration named "agent drive" may be written: the real name never
 * reaches the registry from a test (his rule F-421, and his word that builders write the entry for scratch folders only).
 */
export function assertMayWrite(id: CloudIdentity, env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_TEST_CONTEXT && (id.provider !== CRM_CLOUD_SCRATCH_NAME || id.name !== CRM_CLOUD_SCRATCH_NAME)) throw new Error(`a test may only register a folder named "${CRM_CLOUD_SCRATCH_NAME}"`)
}

/**
 * F-420 fixes (G1): the keys ABOVE the left-pane entries that writing them may create when they were not there (on many PCs they are): Explorer's HideDesktopIcons\NewStartPanel and
 * Desktop\NameSpace. Those this registration made are named in its own class id key (CREATED_VALUE), and the removal deletes them again, deepest first, only while they are EMPTY (no value,
 * no key: nothing of anyone else's in them). No other key is ever deleted this way, whatever that value says.
 */
const EXPLORER = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer'
export const PARENTS = [`${EXPLORER}\\HideDesktopIcons`, HIDE, `${EXPLORER}\\Desktop`, NAMESPACE] as const
export const CREATED_VALUE = 'ShubhamAgenticCreatedKeys'

/** Writes the HKLM entry and the left-pane keys for `folder`. On a failure part way, what was written is removed again (the caller's finally also removes all). */
export function writeEntries(reg: Reg, id: CloudIdentity, sid: string, folder: string, env: NodeJS.ProcessEnv = process.env): void {
  assertMayWrite(id, env)
  const k = keysOf(id)
  // F-420 fixes (G1): which of the keys above ours are not there yet (this registration makes them, and its removal takes them away again)
  const made = PARENTS.filter(p => !reg.exists('HKCU', p))
  try {
    if (made.length) reg.setString('HKCU', k.clsid, CREATED_VALUE, made.join('|'))
    reg.setString('HKLM', k.hklm, 'DisplayNameResource', id.name, true)
    reg.setString('HKLM', k.hklm, 'IconResource', ICON, true)
    reg.setDword('HKLM', k.hklm, 'Flags', SRM_FLAGS)
    reg.setString('HKLM', k.hklm, 'NamespaceCLSID', id.clsid)
    reg.setString('HKLM', `${k.hklm}\\UserSyncRoots`, sid, folder)
    reg.setString('HKCU', k.clsid, null, id.name)
    reg.setDword('HKCU', k.clsid, 'System.IsPinnedToNameSpaceTree', 1)
    reg.setDword('HKCU', k.clsid, 'SortOrderIndex', 0x42)
    reg.setString('HKCU', `${k.clsid}\\DefaultIcon`, null, ICON, true)
    reg.setString('HKCU', `${k.clsid}\\InProcServer32`, null, '%systemroot%\\system32\\shell32.dll', true)
    reg.setString('HKCU', `${k.clsid}\\Instance`, 'CLSID', FOLDER_SHORTCUT)
    reg.setDword('HKCU', `${k.clsid}\\Instance\\InitPropertyBag`, 'Attributes', 0x11)
    reg.setString('HKCU', `${k.clsid}\\Instance\\InitPropertyBag`, 'TargetFolderPath', folder, true)
    reg.setDword('HKCU', `${k.clsid}\\ShellFolder`, 'FolderValueFlags', 0x28)
    reg.setDword('HKCU', `${k.clsid}\\ShellFolder`, 'Attributes', 0xf080004d)
    reg.setString('HKCU', k.namespace, null, id.name)
    reg.setDword('HKCU', HIDE, id.clsid, 1)
  } catch (e) {
    removeEntries(reg, id)
    throw e
  }
}

export interface Removal {
  /** What was there and is gone now. */
  removed: string[]
  /** What could not be removed (with Windows' words). */
  failed: string[]
}

/** Removes exactly the keys of this registration (each step tried even when another fails). Nothing else is ever deleted. */
export function removeEntries(reg: Reg, id: CloudIdentity): Removal {
  const k = keysOf(id)
  const out: Removal = { removed: [], failed: [] }
  const step = (what: string, fn: () => boolean) => {
    try {
      if (fn()) out.removed.push(what)
    } catch (e) {
      out.failed.push(`${what}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  // F-420 fixes (G1): the keys above ours that this registration made (read before its own key goes); only the known PARENTS, never another name
  let made: string[] = []
  try {
    const said = (reg.getString('HKCU', k.clsid, CREATED_VALUE) ?? '').split('|')
    made = PARENTS.filter(p => said.some(x => x.toLowerCase() === p.toLowerCase()))
  } catch {
    // none said
  }
  step(`HKLM\\${k.hklm}`, () => reg.deleteTree('HKLM', k.hklm))
  step(`HKCU\\${k.namespace}`, () => reg.deleteTree('HKCU', k.namespace))
  step(`HKCU\\${k.clsid}`, () => reg.deleteTree('HKCU', k.clsid))
  step(`HKCU\\${HIDE} ${id.clsid}`, () => reg.deleteValue('HKCU', HIDE, id.clsid))
  // deepest first; only while empty (nothing of anyone else's was put there meanwhile)
  for (const p of [...made].reverse()) step(`HKCU\\${p}`, () => reg.exists('HKCU', p) && reg.subkeys('HKCU', p).length === 0 && reg.valueNames('HKCU', p).length === 0 && reg.deleteTree('HKCU', p))
  return out
}

/** Is the ONE HKLM entry there, for this folder? */
export function entryState(reg: Reg, id: CloudIdentity, sid: string): { entry: boolean; folder: string | null } {
  const k = keysOf(id)
  if (!reg.exists('HKLM', k.hklm)) return { entry: false, folder: null }
  return { entry: true, folder: reg.getString('HKLM', `${k.hklm}\\UserSyncRoots`, sid) }
}
