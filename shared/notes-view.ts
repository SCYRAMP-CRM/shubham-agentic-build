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
