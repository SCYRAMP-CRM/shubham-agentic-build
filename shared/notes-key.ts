import { parseKeyOn, type KeyLike } from './assistant-key.ts'

// F-375 (Shubham, 28 Nov 2026: "i want one very important feasture implemted for shubham agentic that is havnig alt+n throughout the application / on doing alt+n notes should open"; asked what Notes should be, he chose
// "Overlay panel, Notes tab": the same panel as Alt+J, on its existing Notes tab (F-306: the CRM's own notebook)): Alt+N (Option+N on a Mac) opens the Assistant's panel on its Notes tab. The pure part: which key presses count,
// and what a press does for the state the panel is in. The browser side (the setting kept per device, the request to bring the keyboard into the notebook, the two listeners) is src/overlay/notes-key.ts.
//
// The rules are Alt+A's (shared/assistant-key.ts), because it is the same three-way key:
//  * Only Alt (Option) with N: Ctrl, Shift and Meta must be off, so Ctrl+Alt+N (AltGr+N on many keyboards, which types a letter) and Alt+Shift+N and Cmd+Option+N are never ours.
//  * The physical key (code KeyN), so a Dvorak or AZERTY layout keeps it where the key is printed.
//  * Not while an input method is composing (IME).
//  * It works from any field on purpose (with Alt held, N is not a character on Windows), the terminal included, like Alt+J and Alt+A.
//  * A person who does NOT have the Notes tab (the CRM page's rule: src/overlay-goals/access.ts, or the old two-tab row) gets nothing: the key is left to the page, with no preventDefault.

export const NOTES_SHORTCUT = 'Alt+N'
export const NOTES_SHORTCUT_MAC = 'Option+N'

/** The shortcut as this keyboard calls it. */
export const notesShortcutLabel = (mac: boolean): string => (mac ? NOTES_SHORTCUT_MAC : NOTES_SHORTCUT)

export function isNotesShortcut(e: KeyLike): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false
  if (e.code !== 'KeyN') return false
  if (e.isComposing || e.keyCode === 229) return false
  return true
}

/**
 * What a press does. Shut -> open the panel on the Notes tab. Open on another tab, or on Notes with the keyboard elsewhere -> switch to Notes and bring the keyboard into the notebook's editor. Open on Notes with
 * the keyboard already inside the notebook -> close the panel.
 */
export type NotesKeyAction = 'open' | 'focus' | 'close'

export function notesKeyAction(open: boolean, onNotes: boolean, focusInside: boolean): NotesKeyAction {
  if (!open) return 'open'
  return onNotes && focusInside ? 'close' : 'focus'
}

export interface NotesKeyContext {
  /** Switched on in Settings (on to start with, per device). */
  on: boolean
  /** This person has the Notes tab in their row (the owner always, with the five tabs; a person when the CRM page is open to them). */
  offered: boolean
  /** The panel is open. */
  open: boolean
  /** The tab on show is Notes. */
  onNotes: boolean
  /** The keyboard is inside the notebook now. */
  focusInside: boolean
  /** The key was pressed on a Control screen (the keys belong to the other PC there). */
  acrossScreen: boolean
}

/**
 * One answer for one key press: null = not ours, leave it alone (the page, the terminal and the browser hear it as before: no preventDefault); { act: null } = ours but held down (eaten, does nothing, so the panel cannot
 * flicker); otherwise what to do.
 */
export function notesKeyDecision(e: KeyLike, c: NotesKeyContext): { act: NotesKeyAction | null } | null {
  if (!c.on || !c.offered || c.acrossScreen || !isNotesShortcut(e)) return null
  if (e.repeat) return { act: null }
  return { act: notesKeyAction(c.open, c.onNotes, c.focusInside) }
}

/** Parse what is kept in this browser: switched on unless it says "off" (the same rule as Alt+A's). */
export const parseNotesKeyOn = (raw: unknown): boolean => parseKeyOn(raw)
