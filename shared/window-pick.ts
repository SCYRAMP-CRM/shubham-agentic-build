// F-409 (Shubham, 3 Dec 2026: "when i click a chat windoew and in the sidebar i slecet a chat from the sidebar it should open direclty in that windo it should not take me another chat winodw where the agent is open by defualt"):
// where a chat asked for on the Agents page goes among the windows. Pure, so the rule is tested.
//
// The page has 1 to 6 windows; the one he last clicked is the FOCUSED window. A chat is in one window at a time (F-033). He asks for a chat in two ways:
//  - from the LIST (the sidebar): that is a pick for the window he clicked. The chat goes THERE. If it was in another window, the two windows trade places (the other window
//    gets what was here, an empty window included, so no chat leaves the screen). This is the new default, 'here'.
//  - from a window's OWN BAR (its Floor and Agent selects at the top of the window, the single "Floor and Chat" select, the plain selects): that is a pick for THAT window (clicking
//    it is clicking the window). Same: the chat comes into this window and, if it was in another one, the two trade places (his words: "when i click the top floor and swicthh
//    chat it should not take me to the other window insetead it should make the selected window that chat").
//  - from a LINK (?agent=, the search bar, "Open in Agents", F-131): it is shown where it is; if it is on screen already, that window gets the keyboard and nothing moves.
// The Settings choice (F-107) keeps the two older ways: 'stay' (a chat already on screen is never moved: its window gets the keyboard, whoever asked) and 'swap' (F-036: every
// pick comes into the focused window and the two trade places). Choosing a floor in a window's Floor chip never places an agent unless 'swap' is on (F-107; ChatGrid).
// Dragging a chat onto a window is asked for with the hand: it always moves there (ChatGrid place(..., 'drop')).

export type WindowSwap = 'here' | 'stay' | 'swap'
/** What a pick does when the chat is already in another window: Settings › Windows on the Agents page. */
export const DEFAULT_WINDOW_SWAP: WindowSwap = 'here'
export const parseWindowSwap = (raw: unknown): WindowSwap => (raw === 'stay' || raw === 'swap' ? raw : DEFAULT_WINDOW_SWAP)

/** Where the ask came from: the sidebar list, a window's own bar (its selects), or a link. */
export type PickFrom = 'list' | 'bar' | 'link'

export interface Placed {
  slots: (string | null)[]
  /** The window that gets the keyboard. */
  focus: number
}

/** Puts `agentId` among the windows. `slots` is returned as it was (the same array) when nothing moves. */
export function placeRequest(slots: readonly (string | null)[], focus: number, agentId: string, mode: WindowSwap, from: PickFrom): Placed {
  if (slots.length === 0) return { slots: slots as (string | null)[], focus: 0 }
  const i = Math.max(0, Math.min(focus, slots.length - 1))
  const at = slots.indexOf(agentId)
  if (at === i) return { slots: slots as (string | null)[], focus: i }
  // On screen in another window and not to be moved: that window gets the keyboard (F-107; and F-131 for a link).
  if (at !== -1 && (mode === 'stay' || (mode === 'here' && from === 'link'))) return { slots: slots as (string | null)[], focus: at }
  const next = [...slots]
  if (at !== -1) next[at] = next[i]
  next[i] = agentId
  return { slots: next, focus: i }
}
