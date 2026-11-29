// F-390 (Shubham, 29 Nov 2026: "so now the alt+N should have a button in bottom bar and when it open inthe assistnat we get notes files sin top and actual notes in bottom we dont need that / we slect a particualr notes we go
// inside"): the Assistant panel's Notes tab shows a LIST of notes, and choosing one goes INSIDE it (the note fills the tab, with a way back to the list), not the list on top and the note below. The notebook is the CRM's
// own component (crm-host/CrmNotes.tsx, the CRM's DashboardNotes: a list and an editor, both always drawn); this app only restyles it, one pane at a time (src/overlay-notes/notes-one.css) and keeps which pane in a view
// of its own (src/overlay-notes/NotesTab.tsx). The pure part is here: the setting, the two views, what a press inside the notebook means and what the view becomes when the list's rows change.

/** 'one': the list, and a note inside it, one at a time (the start). 'both': the list over the open note, as it was (the old way stays as a setting; Settings > Chats > Assistant style). */
export type NotesLayout = 'one' | 'both'
export const DEFAULT_NOTES_LAYOUT: NotesLayout = 'one'

/** What is kept in this browser: anything but 'both' is the start (a new device, junk in storage, or no storage at all). */
export const parseNotesLayout = (raw: unknown): NotesLayout => (raw === 'both' ? 'both' : 'one')

/** Which pane the tab shows in the 'one' layout: the list of notes, or inside one note. */
export type NotesView = 'list' | 'note'
/** The tab opens on the list: the list is home. */
export const NOTES_START_VIEW: NotesView = 'list'

/** The words and the box the notebook's own controls are found by (they are the CRM component's: pinned in src/overlay-notes/notes-wiring.test.mjs against its source). */
export const NEW_NOTE_TEXT = 'New note'
export const DELETE_NOTE_TITLE = 'Delete note'

/** What a press on a button inside the notebook is: it was on a note's row in the list, and the button's words and its title. */
export interface NotesPress {
  onRow: boolean
  text: string
  title: string | null
}
/** 'open': a note was chosen in the list. 'new': New note (in the list, or in the notebook's empty box). 'delete': the trash button of the open note. null: anything else (search, Save, a drag handle, Back). */
export type NotesMeaning = 'open' | 'new' | 'delete'

export function notesPressMeaning(p: NotesPress): NotesMeaning | null {
  if (p.onRow) return 'open'
  if (p.text.trim() === NEW_NOTE_TEXT) return 'new'
  if (p.title === DELETE_NOTE_TITLE) return 'delete'
  return null
}

/**
 * New note and Delete are asked of the CRM and answered a moment later (and Delete asks "are you sure?" first), so the view follows the list: more rows after a New note = the new note is open, go inside it; fewer rows
 * after a Delete = back to the list (the list is home). No change in the rows (a refusal, a "no") = nothing moves.
 */
export function viewAfterRows(meaning: 'new' | 'delete', before: number, after: number): NotesView | null {
  if (meaning === 'new') return after > before ? 'note' : null
  return after < before ? 'list' : null
}

// F-392 (Shubham, 29 Nov 2026: "or if i maximize notes then notes file should show in the left and notes on the right"; "also one more thing in the maximiize 20%  of the left should be notes fiels" / "and rihgt should be notes when we
// maximuize liek it is in the cmr"): a MAXIMIZED Notes tab shows the list on the left and the open note on the right, both at once, like the CRM's own notebook page (its list is a 280px column from its `md` breakpoint,
// 768px, and the note takes the rest): the list is 20% of the width and never narrower than the CRM's 280px (17.5rem), so a row always shows its title. Below the CRM's own breakpoint a 20% list would be unusably thin
// (a 360px phone, a narrow window): a maximized Notes keeps the one-at-a-time layout there. The normal panel keeps F-390: the list first, a note opens inside it. The old stacked layout (the setting "Notes: one note at a
// time" off) is the old stacked layout everywhere, maximized or not.
export const NOTES_TWO_PANE_MIN = 768
/** The list's share of the width, in percent, and its floor in rem (the CRM's own 280px column): the CSS (src/overlay-notes/notes-one.css) has these two numbers and a test holds them equal. */
export const NOTES_LIST_SHARE = 20
export const NOTES_LIST_MIN_REM = 17.5

/** 'stacked': the list over the open note (the old way). 'one': the list, and a note inside it, one at a time. 'two': the list on the left and the open note on the right. */
export type NotesPanes = 'stacked' | 'one' | 'two'

export function notesPanes(layout: NotesLayout, maximized: boolean, wide: boolean): NotesPanes {
  if (layout === 'both') return 'stacked'
  return maximized && wide ? 'two' : 'one'
}
