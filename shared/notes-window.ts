import { MAX_MIN_VIEWPORT } from './overlay-max.ts'

// F-397 (Shubham, 30 Nov 2026: "If there is a possibility to remove the notes from the assistant and keep it separate, it would be better. I would prefer it that way. It should come up as an overlay on top of the assistant on
// the phone. On the PC it can show on the left of the assistant bar. On the phone it will come above the assistant layer if we click on the notes."): the Notes notebook is its OWN window, not a tab of the Assistant's panel.
// This is the pure part: the device setting and where the window goes. The browser side is src/overlay-notes/notes-own.ts (the setting), window-store.ts (open or shut) and src/overlay/NotesWindow.tsx (the window); who
// is offered Notes, and the key, are unchanged (src/overlay-goals/access.ts, shared/notes-key.ts).

/** The device setting "Notes in its own window": on unless it is stored as exactly "0" (a new device, junk and no storage are all on). Off is the old way: Notes is a tab of the Assistant's panel. */
export const parseNotesOwn = (raw: unknown): boolean => raw !== '0'

/** 'beside': a pane to the LEFT of the Assistant's pane, the same height, covering none of it (a window from 640px with room for both). 'over': a window above everything, the Assistant's layer included (a phone, a narrow window). */
export type NotesPlacement = 'beside' | 'over'

/** The pane's width when there is room (28rem), the least it is given (24rem), and the least the page keeps beside it. */
export const NOTES_BESIDE_PX = 448
export const NOTES_BESIDE_MIN_PX = 384
export const NOTES_PAGE_MIN_PX = 240
/** The floating Assistant card (26rem wide, 1rem from the edge): what it takes from the right edge when the Assistant is not docked. */
export const FLOATING_CARD_ROOM_PX = 432

export interface NotesRoom {
  /** The window's width in CSS px. */
  viewport: number
  /** What the Assistant takes from the right edge now: its docked pane's width, the floating card's, or 0 (shut). */
  panelRoom: number
  /** The Assistant fills the whole page area (maximized): nothing is beside it. */
  panelMaximized: boolean
}

/** Where the window goes. Under the phone line (640px, the panel's own) it is always over; a maximized Assistant covers the page, so over; else beside the Assistant when its least width fits with the least the page keeps, over when it does not. */
export function notesPlacement(r: NotesRoom): NotesPlacement {
  if (!Number.isFinite(r.viewport) || r.viewport < MAX_MIN_VIEWPORT) return 'over'
  if (r.panelMaximized) return 'over'
  return r.viewport - r.panelRoom >= NOTES_BESIDE_MIN_PX + NOTES_PAGE_MIN_PX ? 'beside' : 'over'
}

/** The beside pane's width: 28rem, less when the room is short, never under 24rem (notesPlacement only says 'beside' when that fits). */
export function notesBesideWidth(r: NotesRoom): number {
  const room = Math.floor(r.viewport) - Math.max(0, r.panelRoom) - NOTES_PAGE_MIN_PX
  return Math.max(NOTES_BESIDE_MIN_PX, Math.min(NOTES_BESIDE_PX, room))
}

/** What the Assistant takes from the right edge: its docked pane's width, or the floating card's on a window that is not a phone, or nothing when it is shut (or a phone's sheet, which is the whole screen: the window is over it). */
export function panelRoomOf(open: boolean, dockRoom: number, viewport: number): number {
  if (!open) return 0
  if (dockRoom > 0) return dockRoom
  return viewport >= MAX_MIN_VIEWPORT ? FLOATING_CARD_ROOM_PX : 0
}
