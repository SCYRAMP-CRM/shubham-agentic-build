// F-436 (Linux CRM Files folder), slice 1: the STATUS MARKS, one source of truth in the agent (the brief: "adapters ask a local call, never the network"). The two file-manager adapters (Thunar emblems,
// the GNOME Files extension) only DRAW what this says and call the same two actions; they decide nothing. Pure: no Linux, no koffi, no CRM, so a test on any OS can check every answer.
//
// The facts for one item come from the agent's own state (the offline store: pinned? a finished copy here? failed?; the ignore rules: ignored?). The mark is decided here and nowhere else.
//   ignored  the drive's ignore rules (driveignore.ts) skip it: it is never kept or downloaded by the folder
//   failed   it is kept (pinned) but cannot come: no room, an unknown size, repeated failures (the offline store says so)
//   kept     "Always keep on this device": pinned, and its bytes are here
//   coming   pinned, and its bytes are on their way
//   local    its bytes are here because it was opened (a cache copy), but it is not kept: the agent may drop it when it needs room
//   cloud    only in the CRM; opening it downloads it
// Names of the emblem icons are OUR OWN ('crm-*'): a later step puts them in the person's own icon theme folder (~/.local/share/icons, no root); Thunar and Nautilus look icons up by name.

export type LinuxMark = 'cloud' | 'local' | 'kept' | 'coming' | 'failed' | 'ignored'

export const LINUX_MARKS: readonly LinuxMark[] = ['cloud', 'local', 'kept', 'coming', 'failed', 'ignored']

export interface MarkFacts {
  /** The ignore rules skip it. */
  ignored: boolean
  /** Pinned ("Always keep on this device"), by itself or through a pinned folder above it. */
  pinned: boolean
  /** A finished copy of its bytes is on this PC. */
  cached: boolean
  /** Pinned but stuck: no room, no size known, or failed again and again. */
  failed: boolean
}

/** The one function that says what an item of the folder is. The order matters: an ignored item is never "kept"; a stuck one says so before it says "coming". */
export function markOf(f: MarkFacts): LinuxMark {
  if (f.ignored) return 'ignored'
  if (f.pinned && f.failed && !f.cached) return 'failed'
  if (f.pinned && f.cached) return 'kept'
  if (f.pinned) return 'coming'
  if (f.cached) return 'local'
  return 'cloud'
}

/** The emblem icon names an adapter sets for a mark (GIO's metadata::emblems takes a list of names). null = no emblem at all. */
export const EMBLEMS: Record<LinuxMark, readonly string[] | null> = {
  cloud: ['crm-cloud'],
  local: ['crm-local'],
  kept: ['crm-kept'],
  coming: ['crm-coming'],
  failed: ['crm-failed'],
  ignored: ['crm-ignored'],
}

/** Plain words for a mark (a tooltip, a status line). */
export const MARK_WORDS: Record<LinuxMark, string> = {
  cloud: 'Only in the CRM. Opening it downloads it.',
  local: 'On this PC because you opened it. It may be removed when room is needed.',
  kept: 'Always kept on this device.',
  coming: 'Coming to this device.',
  failed: 'Could not be kept on this device (not enough room, or it failed). Free some space or try again.',
  ignored: 'Skipped by the ignore rules: it is not kept or downloaded here.',
}

export interface MarkActions {
  /** "Keep on this device". */
  keep: boolean
  /** "Stop keeping on this device" (the item the file managers call that; it stops KEEPING, the store frees the room by its own rules). */
  free: boolean
}

/**
 * Which of the two right-click items an adapter shows for an item: Keep for anything that is not kept or coming and not ignored (a failed one may be tried again); "Stop keeping" only for what is KEPT
 * (kept, coming, failed): a copy that is here only because it was opened (local) is not kept, there is nothing to stop, and the app removes it by itself when room is needed. Never for an ignored item. Nothing in either deletes anything in the CRM.
 */
export function actionsFor(mark: LinuxMark): MarkActions {
  switch (mark) {
    case 'cloud':
      return { keep: true, free: false }
    case 'local':
      return { keep: true, free: false }
    case 'kept':
    case 'coming':
      return { keep: false, free: true }
    case 'failed':
      return { keep: true, free: true }
    case 'ignored':
      return { keep: false, free: false }
  }
}
