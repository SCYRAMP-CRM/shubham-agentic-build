// F-420 phase 1: Windows' numbers for the cloud folder (from cfapi.h, ntstatus.h, winnt.h). Plain constants: the main thread uses them without loading anything native.

/** The NTSTATUS a failed download gives Windows (the program that opened the file gets a plain error at once). */
export const NTSTATUS = {
  /** The download failed (a refusal of the CRM, a file it does not show any more). STATUS_CLOUD_FILE_UNSUCCESSFUL */
  UNSUCCESSFUL: 0xc000cf12 | 0,
  /** The CRM is signed out. STATUS_CLOUD_FILE_AUTHENTICATION_FAILED */
  AUTHENTICATION_FAILED: 0xc000cf0f | 0,
  /** The CRM (or the network) cannot be reached. STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE */
  NETWORK_UNAVAILABLE: 0xc000cf11 | 0,
  /** This PC's disk is nearly full. STATUS_CLOUD_FILE_INSUFFICIENT_RESOURCES */
  INSUFFICIENT_RESOURCES: 0xc000cf10 | 0,
} as const

/** CF_CALLBACK_TYPE */
export const CB = { FETCH_DATA: 0, CANCEL_FETCH_DATA: 2, NONE: 0xffffffff } as const
/** CF_PIN_STATE */
export const PIN = { UNSPECIFIED: 0, PINNED: 1, UNPINNED: 2 } as const
/** File attributes Windows sets on a cloud file. */
export const ATTR = { DIRECTORY: 0x10, REPARSE_POINT: 0x400, OFFLINE: 0x1000, PINNED: 0x80000, UNPINNED: 0x100000, RECALL_ON_DATA_ACCESS: 0x400000, INVALID: 0xffffffff } as const
/** F-420 fixes 3 (N6): the files Windows or Explorer put into a folder by themselves (hidden: the person cannot see them to move them). Nothing else is ever overlooked. (Moved here from control.ts: the worker uses them too.) */
export const SYSTEM_NAMES: readonly string[] = ['desktop.ini', 'thumbs.db', '.ds_store']
export const isSystemName = (name: string): boolean => SYSTEM_NAMES.includes(name.toLowerCase())
