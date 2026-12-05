import type * as Koffi from 'koffi'

// F-420 phase 1: the Windows registry through koffi into advapi32.dll (Windows' own), for the cloud folder's entries only (registry.ts decides WHICH keys; this file only knows how).
// No reg.exe and no PowerShell: nothing goes on a command line. It runs inside the cloud folder's worker thread (host.ts never loads it on the main thread), and never asks for elevation:
// a key Windows refuses is an error in plain words, never a prompt.

export type Hive = 'HKCU' | 'HKLM'

/** What registry.ts needs (a pretend registry in the tests has the same shape). */
export interface Reg {
  exists(hive: Hive, key: string): boolean
  /** Creates the key (and the keys above it) when missing. `name` null = the key's default value. */
  setString(hive: Hive, key: string, name: string | null, value: string, expand?: boolean): void
  setDword(hive: Hive, key: string, name: string, value: number): void
  getString(hive: Hive, key: string, name: string | null): string | null
  /** The key, its values and every key below it; false when it was not there. */
  deleteTree(hive: Hive, key: string): boolean
  /** One value; false when it was not there. */
  deleteValue(hive: Hive, key: string, name: string): boolean
  subkeys(hive: Hive, key: string): string[]
  valueNames(hive: Hive, key: string): string[]
}

// (HKEY)(LONG)0x80000001 and 0x80000002, sign-extended (as agent/claude/userenv.ts passes HKCU)
const ROOTS: Record<Hive, number> = { HKCU: -0x7fffffff, HKLM: -0x7ffffffe }
const REG_SZ = 1
const REG_EXPAND_SZ = 2
const REG_DWORD = 4
const KEY_READ = 0x20019
const KEY_WRITE = 0x20006
const KEY_WOW64_64KEY = 0x0100
const RRF_RT_REG_SZ = 0x2
const RRF_RT_REG_EXPAND_SZ = 0x4
const RRF_NOEXPAND = 0x10000000
const ERROR_SUCCESS = 0
const ERROR_FILE_NOT_FOUND = 2
const ERROR_NO_MORE_ITEMS = 259
const ERROR_ACCESS_DENIED = 5

export class RegistryError extends Error {
  code: number
  constructor(what: string, hive: Hive, key: string, code: number) {
    super(code === ERROR_ACCESS_DENIED ? `Windows did not allow ${what} ${hive}\\${key} (access denied; the app never asks for administrator rights).` : `${what} ${hive}\\${key}: Windows error ${code}`)
    this.code = code
  }
}

export function loadWinRegistry(k: typeof Koffi): Reg {
  const a = k.load('advapi32.dll')
  const RegCreateKeyExW = a.func('long __stdcall RegCreateKeyExW(intptr_t hkey, const char16_t *sub, uint32_t reserved, void *cls, uint32_t options, uint32_t sam, void *sa, _Out_ intptr_t *out, _Out_ uint32_t *disposition)')
  const RegOpenKeyExW = a.func('long __stdcall RegOpenKeyExW(intptr_t hkey, const char16_t *sub, uint32_t options, uint32_t sam, _Out_ intptr_t *out)')
  const RegCloseKey = a.func('long __stdcall RegCloseKey(intptr_t hkey)')
  const RegSetValueExW = a.func('long __stdcall RegSetValueExW(intptr_t hkey, const char16_t *name, uint32_t reserved, uint32_t type, const void *data, uint32_t size)')
  const RegGetValueW = a.func('long __stdcall RegGetValueW(intptr_t hkey, const char16_t *sub, const char16_t *name, uint32_t flags, _Out_ uint32_t *type, void *data, _Inout_ uint32_t *size)')
  const RegDeleteTreeW = a.func('long __stdcall RegDeleteTreeW(intptr_t hkey, const char16_t *sub)')
  const RegDeleteKeyValueW = a.func('long __stdcall RegDeleteKeyValueW(intptr_t hkey, const char16_t *sub, const char16_t *name)')
  const RegEnumKeyExW = a.func('long __stdcall RegEnumKeyExW(intptr_t hkey, uint32_t index, void *name, _Inout_ uint32_t *cch, void *reserved, void *cls, void *cchCls, void *time)')
  const RegEnumValueW = a.func('long __stdcall RegEnumValueW(intptr_t hkey, uint32_t index, void *name, _Inout_ uint32_t *cch, void *reserved, void *type, void *data, void *cb)')

  const open = (hive: Hive, key: string, sam: number): number | null => {
    const out = [0]
    const code = RegOpenKeyExW(ROOTS[hive], key, 0, sam | KEY_WOW64_64KEY, out) as number
    if (code === ERROR_FILE_NOT_FOUND) return null
    if (code !== ERROR_SUCCESS) throw new RegistryError('could not open', hive, key, code)
    return out[0]
  }
  const create = (hive: Hive, key: string): number => {
    const out = [0]
    const code = RegCreateKeyExW(ROOTS[hive], key, 0, null, 0, KEY_WRITE | KEY_WOW64_64KEY, null, out, [0]) as number
    if (code !== ERROR_SUCCESS) throw new RegistryError('could not write', hive, key, code)
    return out[0]
  }
  const set = (hive: Hive, key: string, name: string | null, type: number, data: Buffer) => {
    const h = create(hive, key)
    try {
      const code = RegSetValueExW(h, name, 0, type, data, data.length) as number
      if (code !== ERROR_SUCCESS) throw new RegistryError(`could not set ${name ?? '(default)'} in`, hive, key, code)
    } finally {
      RegCloseKey(h)
    }
  }
  const names = (hive: Hive, key: string, enumerate: (h: number, i: number, buf: Buffer, cch: number[]) => number): string[] => {
    const h = open(hive, key, KEY_READ)
    if (h === null) return []
    const out: string[] = []
    try {
      for (let i = 0; i < 100_000; i++) {
        const buf = Buffer.alloc(32768 * 2)
        const cch = [32768]
        const code = enumerate(h, i, buf, cch)
        if (code === ERROR_NO_MORE_ITEMS) break
        if (code !== ERROR_SUCCESS) throw new RegistryError('could not list', hive, key, code)
        out.push(buf.toString('utf16le', 0, cch[0] * 2))
      }
    } finally {
      RegCloseKey(h)
    }
    return out
  }

  return {
    exists(hive, key) {
      const h = open(hive, key, KEY_READ)
      if (h === null) return false
      RegCloseKey(h)
      return true
    },
    setString(hive, key, name, value, expand = false) {
      set(hive, key, name, expand ? REG_EXPAND_SZ : REG_SZ, Buffer.from(`${value}${String.fromCharCode(0)}`, 'utf16le'))
    },
    setDword(hive, key, name, value) {
      const b = Buffer.alloc(4)
      b.writeUInt32LE(value >>> 0)
      set(hive, key, name, REG_DWORD, b)
    },
    getString(hive, key, name) {
      const flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND
      const size = [0]
      let code = RegGetValueW(ROOTS[hive], key, name, flags, [0], null, size) as number
      if (code === ERROR_FILE_NOT_FOUND) return null
      if (code !== ERROR_SUCCESS) throw new RegistryError(`could not read ${name ?? '(default)'} of`, hive, key, code)
      const data = Buffer.alloc(size[0])
      code = RegGetValueW(ROOTS[hive], key, name, flags, [0], data, size) as number
      if (code === ERROR_FILE_NOT_FOUND) return null
      if (code !== ERROR_SUCCESS) throw new RegistryError(`could not read ${name ?? '(default)'} of`, hive, key, code)
      return data.subarray(0, size[0]).toString('utf16le').replace(/\0+$/, '')
    },
    deleteTree(hive, key) {
      const code = RegDeleteTreeW(ROOTS[hive], key) as number
      if (code === ERROR_FILE_NOT_FOUND) return false
      if (code !== ERROR_SUCCESS) throw new RegistryError('could not remove', hive, key, code)
      return true
    },
    deleteValue(hive, key, name) {
      const code = RegDeleteKeyValueW(ROOTS[hive], key, name) as number
      if (code === ERROR_FILE_NOT_FOUND) return false
      if (code !== ERROR_SUCCESS) throw new RegistryError(`could not remove ${name} from`, hive, key, code)
      return true
    },
    subkeys: (hive, key) => names(hive, key, (h, i, buf, cch) => RegEnumKeyExW(h, i, buf, cch, null, null, null, null) as number),
    valueNames: (hive, key) => names(hive, key, (h, i, buf, cch) => RegEnumValueW(h, i, buf, cch, null, null, null, null) as number),
  }
}

/** This Windows account's id (its SID, "S-1-5-21-..."), asked of Windows through the process's own token. */
export function currentSid(k: typeof Koffi): string {
  const a = k.load('advapi32.dll')
  const k32 = k.load('kernel32.dll')
  const GetCurrentProcess = k32.func('intptr_t __stdcall GetCurrentProcess()')
  const CloseHandle = k32.func('bool __stdcall CloseHandle(intptr_t h)')
  const LocalFree = k32.func('void * __stdcall LocalFree(void *mem)')
  const OpenProcessToken = a.func('bool __stdcall OpenProcessToken(intptr_t process, uint32_t access, _Out_ intptr_t *token)')
  const GetTokenInformation = a.func('bool __stdcall GetTokenInformation(intptr_t token, uint32_t cls, void *info, uint32_t len, _Out_ uint32_t *ret)')
  const ConvertSidToStringSidW = a.func('bool __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **out)')
  const token = [0]
  if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /* TOKEN_QUERY */, token)) throw new Error('Windows did not give this process its own account id (OpenProcessToken)')
  try {
    const buf = Buffer.alloc(1024)
    if (!GetTokenInformation(token[0], 1 /* TokenUser */, buf, buf.length, [0])) throw new Error('Windows did not give this process its own account id (GetTokenInformation)')
    // TOKEN_USER starts with the SID's pointer (into this very buffer)
    const sidPtr = k.decode(buf, 'void *')
    const out: unknown[] = [null]
    if (!ConvertSidToStringSidW(sidPtr, out)) throw new Error('Windows did not write the account id as text (ConvertSidToStringSidW)')
    try {
      return String(k.decode(out[0] as never, 'char16_t', -1))
    } finally {
      LocalFree(out[0])
    }
  } finally {
    CloseHandle(token[0])
  }
}
