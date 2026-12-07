// F-447 (Shubham: "alt+g is goals alt+m in the same goal a tab for notes"): the tabs of the Alt+G curtain, and the rules that say what a key press does. Pure, so a test pins each rule and a mutant can break each one.
// Alt+G is the Goals tab, Alt+M the Floor notes tab. Alt+M is ALSO the overlay's maximize key while the overlay is open (src/overlay/Overlay.tsx, shared/overlay-max.ts): the overlay owns it then, so the curtain's Alt+M
// is "not ours" whenever the overlay is open (it does not rely on the order of two window listeners).
// F-453: a third tab, Prompts (Alt+P). Alt+P is free in this app with or without the overlay open, but Claude Code binds Alt+P to its model picker (in a chat's terminal), so the key has a per-device switch like Alt+A's
// (src/overlay/prompts-key.ts): off, the key is not ours and Claude Code gets it; the tab itself stays and a tap or a click reaches it.

export type CurtainTab = 'goals' | 'notes' | 'prompts'
export const CURTAIN_TABS: readonly CurtainTab[] = ['goals', 'notes', 'prompts']
export const DEFAULT_TAB: CurtainTab = 'goals'
/** The words on the tabs. "Floor notes", not "Notes": the overlay has a Notes tab of its own (the CRM's notebook, Alt+N) and the Assistant has a notebook; this is neither. */
export const TAB_WORDS: Record<CurtainTab, string> = { goals: 'Goals', notes: 'Floor notes', prompts: 'Prompts' }
export const TAB_KEY: Record<CurtainTab, string> = { goals: 'Alt+G', notes: 'Alt+M', prompts: 'Alt+P' }
export const TABLIST_LABEL = 'Goals, floor notes and prompts'

export interface CurtainKeyLike {
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  code: string
}

/**
 * Which tab a key press is for: Alt alone with G, M or P. Alt+M is not ours while the overlay is open. Alt+P is ours only while this device's switch "Shortcut: Alt+P" is on (the key is Claude Code's model picker otherwise).
 * null = not ours (nobody's default is stopped).
 */
export function curtainKeyTab(e: CurtainKeyLike, ctx: { overlayOpen: boolean; promptsKeyOn: boolean }): CurtainTab | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null
  if (e.code === 'KeyG') return 'goals'
  if (e.code === 'KeyM') return ctx.overlayOpen ? null : 'notes'
  if (e.code === 'KeyP') return ctx.promptsKeyOn ? 'prompts' : null
  return null
}

/** What the key does: a closed curtain opens ON that tab; the curtain open on the other tab switches to it; on its own tab it closes. */
export function keyAct(open: CurtainTab | null, pressed: CurtainTab): 'open' | 'switch' | 'close' {
  if (open === null) return 'open'
  return open === pressed ? 'close' : 'switch'
}

/** The roving arrows of a tab list: left and right go around, Home and End go to the ends; any other key is not a tab key (null). */
export function tabAfterKey(current: CurtainTab, key: string): CurtainTab | null {
  const at = CURTAIN_TABS.indexOf(current)
  switch (key) {
    case 'ArrowRight': return CURTAIN_TABS[(at + 1) % CURTAIN_TABS.length]!
    case 'ArrowLeft': return CURTAIN_TABS[(at + CURTAIN_TABS.length - 1) % CURTAIN_TABS.length]!
    case 'Home': return CURTAIN_TABS[0]!
    case 'End': return CURTAIN_TABS[CURTAIN_TABS.length - 1]!
    default: return null
  }
}

/** The dialog's own name and its heading. */
export const curtainLabel = (tab: CurtainTab, floorName: string): string => (tab === 'notes' ? `Floor notes of ${floorName}` : tab === 'prompts' ? `Prompts of ${floorName}` : `Goals of ${floorName}`)

/** The close button's words and its key hint, per tab. */
export const CLOSE_LABEL: Record<CurtainTab, string> = { goals: 'Close goals', notes: 'Close floor notes', prompts: 'Close prompts' }
