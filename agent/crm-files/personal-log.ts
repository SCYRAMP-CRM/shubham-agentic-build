// F-408 (the Users folder): the ONE place that decides what a log line may say about a personal item. His rule for the feature: "names of people and files are never logged". A personal item is one whose id belongs
// to the Users folder (usr: ugrp: ufile: udis: udgrp:) or whose drive path starts under Users. Every log call of the CRM files code that could name an item goes through these, so a name never reaches the agent's log
// (a log travels: support, chats that read it). No imports on purpose: the drive's worker thread (winfsp-native.ts) uses it too.

const PERSONAL = /^(usr|ugrp|ufile|udis|udgrp):/

/** What a log line says instead of a name or a path in the Users folder. */
export const IN_USERS = 'a file in the Users folder'

/** An id of the Users folder (a person's space and everything in it). */
export const isPersonalId = (id: string | null | undefined): boolean => typeof id === 'string' && PERSONAL.test(id)

/** The name of an item for a log line: the quoted name, or, in the Users folder, no name at all. */
export const logName = (id: string | null | undefined, name: string): string => (isPersonalId(id) ? IN_USERS : `"${name}"`)

/** A refusal's or error's own words for a log line: kept, except in the Users folder (the CRM's and the drive's messages can repeat a file's name; the person sees them on the page). */
export const logWhy = (id: string | null | undefined, why: string): string => (isPersonalId(id) ? 'the reason is shown to the person' : why)

/** Is a path of the mounted drive under the Users folder? (either kind of separator, any case) */
export const isUsersPath = (p: string): boolean => {
  const slash = String.fromCharCode(92)
  const first = p.split('/').join(slash).split(slash).find(s => s !== '')
  return first !== undefined && first.toLowerCase() === 'users'
}

/** A drive path for a log line: the path, or, under Users, no path (it holds a person's name and a file's). */
export const logPath = (p: string): string => (isUsersPath(p) ? IN_USERS : p)

/** An error for a log line that cannot tell which item it was about (a callback of the in-app drive): a service refusal (it has a status and a code, and its words can repeat a name) is logged as its status and code only; a fault of the program keeps its message. */
export const logError = (e: unknown): string => {
  const x = e as { status?: unknown; code?: unknown; message?: unknown }
  if (typeof x?.status === 'number' && typeof x?.code === 'string') return `refused (${x.status} ${x.code})`
  return typeof x?.message === 'string' ? x.message : String(e)
}

/** An error for a log line about a drive path: its message, but under Users only its status and code (a message can repeat a name); an error with no status and code (a fault of the program) keeps its message. */
export const logPathError = (p: string, e: unknown): string => {
  const x = e as { status?: unknown; code?: unknown; message?: unknown }
  const message = typeof x?.message === 'string' ? x.message : String(e)
  if (!isUsersPath(p)) return message
  return typeof x?.status === 'number' && typeof x?.code === 'string' ? `refused (${x.status} ${x.code})` : 'it failed'
}
