// F-397 (Shubham, 30 Nov 2026: "If there is a possibility to remove the notes from the assistant and keep it separate, it would be better. I would prefer it that way. It should come up as an overlay on top of the assistant on
// the phone. On the PC it can show on the left of the assistant bar. On the phone it will come above the assistant layer if we click on the notes."): the Notes notebook is its OWN window, not a tab of the Assistant's panel.
// F-399 (Shubham, 30 Nov 2026: "Notes should should take full.screen it wokr as half modal.let it take full spcae"): and that window is the WHOLE app window on every screen. There is no longer a place to decide (F-397's
// 'beside' pane and its room rules are gone), so this is the pure part that is left: the device setting. The browser side is src/overlay-notes/notes-own.ts (the setting), window-store.ts (open or shut) and
// src/overlay/NotesWindow.tsx (the window); who is offered Notes, and the key, are unchanged (src/overlay-goals/access.ts, shared/notes-key.ts).

/** The device setting "Notes in its own window": on unless it is stored as exactly "0" (a new device, junk and no storage are all on). Off is the old way: Notes is a tab of the Assistant's panel. */
export const parseNotesOwn = (raw: unknown): boolean => raw !== '0'
