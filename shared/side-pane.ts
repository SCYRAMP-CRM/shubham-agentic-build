// order o831e (11 Nov): an agent's chat can be PINNED into the overlay's side pane. The pane then shows the Assistant or the pinned agent (a switcher at its top), and stays on that agent while
// he clicks about in the main area. This is the pure part: what is kept per device, which of the two the pane shows, and the one sentence for "the same chat is open in the main window".
// The browser side (storage, the hooks) is src/overlay/pane.ts; the pane is src/overlay/Panel.tsx.

/** What the pane shows: the Assistant (the overlay chat, with its Goals, Approvals and Send tabs) or the pinned agent's chat. */
export type PaneSubject = 'assistant' | 'pinned'

/** A pinned agent's id as kept in this browser: a plain non-empty string (ids are generated, never typed). Anything else is "nothing pinned". */
export function parsePinnedId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (raw.length === 0 || raw.length > 200 || [...raw].some(c => c.charCodeAt(0) < 32)) return null
  return raw
}

export const parseSubject = (raw: unknown): PaneSubject | null => (raw === 'assistant' || raw === 'pinned' ? raw : null)

/** What the pane shows now: nothing pinned always means the Assistant; with an agent pinned, what he last chose (the pinned agent is the first choice when he pins it). */
export const effectiveSubject = (pinned: string | null, chosen: PaneSubject | null): PaneSubject => (pinned === null ? 'assistant' : (chosen ?? 'pinned'))

/**
 * The same chat open in the main window AND in the pane: two boxes for one chat would fight over the draft and the send. The main window wins (he just opened it there): the pane keeps the
 * conversation to read, its box is off and this sentence says why. Null when the chat is only in the pane.
 */
export const MAIN_HAS_IT = 'This chat is open in the main window, so type there. Open another chat there and it is yours to type in here again.'
export const paneBlockedReason = (openInMain: boolean): string | null => (openInMain ? MAIN_HAS_IT : null)

/** F-394: the device setting "Pinned chat: keep the Assistant's tabs": on unless it is stored as exactly "0" (a new device, junk and no storage are all on). */
export const parseKeepTabs = (raw: unknown): boolean => raw !== '0'

/** The words on the pin button for one agent, by what the pane is showing: the button shows it when the agent is not in the pane's view, and takes it away when it is. */
export function pinWords(agentName: string, inView: boolean): { label: string; title: string } {
  return inView
    ? { label: `Unpin ${agentName} from the Assistant`, title: 'Unpin from the Assistant' }
    : { label: `Open ${agentName} in the Assistant`, title: 'Pin to the Assistant' }
}

// F-398 (Shubham, 30 Nov and 1 Dec 2026: "now some more features to implemnt is having the abiliy tto pin multiple leads of multiple floors in the assitant", "When will we have ability to pin multiple chats in the assistant"): SEVERAL chats can
// be pinned into the pane at once. The pane still shows ONE chat at a time (the Assistant, or the ACTIVE pin); the switcher says which. With one pin everything is as it was: the same words, the same keys. The pure rules:

/** The most chats pinned at once. */
export const MAX_PINS = 8
/** What the pin button says when a ninth chat is pinned: plain words, and nothing changes. */
export const PIN_FULL_MESSAGE = `You can pin up to ${MAX_PINS} chats in the Assistant. Unpin one first.`

/**
 * What this browser kept: the LIST of pinned ids (a JSON array, the order they were pinned) and the ACTIVE pin (the one key the single pin always had, so an older build still reads it). An old browser has only the active
 * one: it becomes the first pin. Junk, doubles and ids over the cap are dropped; the active pin is always one of the pins (else the first one); no pins = nothing pinned.
 */
export function parsePins(rawList: unknown, rawActive: unknown): { pins: string[]; active: string | null } {
  let pins: string[] = []
  if (typeof rawList === 'string') {
    try {
      const list: unknown = JSON.parse(rawList)
      if (Array.isArray(list)) {
        for (const item of list) {
          const id = parsePinnedId(item)
          if (id !== null && !pins.includes(id) && pins.length < MAX_PINS) pins.push(id)
        }
      }
    } catch {
      pins = []
    }
  }
  const old = parsePinnedId(rawActive)
  if (pins.length === 0 && old !== null) pins = [old]
  const active = old !== null && pins.includes(old) ? old : (pins[0] ?? null)
  return { pins, active }
}

/** Pins one more chat (at the end). Already pinned: nothing changes (the caller shows it). Eight already: refused, nothing changes. */
export function pinTo(pins: readonly string[], id: string): { pins: string[]; added: boolean; full: boolean } {
  if (pins.includes(id)) return { pins: [...pins], added: false, full: false }
  if (pins.length >= MAX_PINS) return { pins: [...pins], added: false, full: true }
  return { pins: [...pins, id], added: true, full: false }
}

/**
 * Takes one pin out. Not pinned: nothing changes. The active one taken out: the pin that follows it becomes the active one (the last pin when it was the last); another taken out: the active one stays. None left: no active pin
 * (the pane shows the Assistant).
 */
export function unpinFrom(pins: readonly string[], active: string | null, id: string): { pins: string[]; active: string | null } {
  const at = pins.indexOf(id)
  if (at < 0) return { pins: [...pins], active }
  const rest = pins.filter(p => p !== id)
  if (id !== active) return { pins: rest, active: active !== null && rest.includes(active) ? active : (rest[0] ?? null) }
  return { pins: rest, active: rest[at] ?? rest[rest.length - 1] ?? null }
}

/**
 * Who a pin is, in words (never only "Lead": the floor comes first). `label` is the one-pin switcher's text as it always was ("Floor · Agent"); `slash` is the select's ("Floor / Agent", the way the chat select's sheet
 * says it). While the agent cannot be found (the floors are still loading, or it was removed) both say "Pinned chat".
 */
export function pinNames(floor: string | null, agent: string | null): { label: string; slash: string; full: string } {
  if (floor === null || agent === null) return { label: 'Pinned chat', slash: 'Pinned chat', full: 'the pinned chat' }
  return { label: `${floor} · ${agent}`, slash: `${floor} / ${agent}`, full: `${floor} · ${agent}` }
}

/** What a pin whose agent cannot be found says about itself: still loading, not reachable just now, or gone. */
export const missingPinState = (loaded: boolean, down: boolean): string => (down ? "Can't be reached just now. It comes back by itself." : loaded ? 'Not here any more (the agent was removed).' : 'Opening...')

/** The line over the select's list: how many are pinned, and what to do. */
export const pinsHint = (count: number): string => (count >= MAX_PINS ? `${count} of ${MAX_PINS} pinned. Unpin one to pin another.` : `${count} of ${MAX_PINS} pinned. Pick one to show it.`)

/** The select's keys on a row: Delete and Backspace take that pin out. */
export const isUnpinKey = (key: string): boolean => key === 'Delete' || key === 'Backspace'

/** The row to give the keyboard to after a pin was taken out of the list: the one that moved up into its place, else the last; null when none is left. */
export const rowAfterRemoval = (count: number, removedAt: number): number | null => (count <= 0 ? null : Math.min(removedAt, count - 1))
