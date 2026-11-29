// F-383 step H1 (Shubham, 29 Nov 2026: "now till the can you plan and humans switcher here so we can access each human using tabs and tell me what tabs we should keep for humans?"; "one CRM tab, yes"): ONE set of pure rules for the
// tabs of an OPEN person on "Agents (Shubham)", whichever side it is: the four tabs of an agent (F-382, shared/agent-detail-tabs.ts) and the six of a human (shared/human-detail-tabs.ts) are two LISTS; everything else, which
// tab an address asks for and the address a choice is kept in, is here, written once and given the list. The first tab of a list is its default (Overview, for both). The keys on the strip are the Accounts page's
// (shared/accounts-tabs.ts tabAfterKey: the arrows, Home and End). The strip that draws them is src/pages/DetailTabs.tsx, one component for both.

/** The address's name for the tab of an open agent or human: ?agent=<id>&section=<id>, ?tab=human&human=<id>&section=<id>. (The page's own Human | Agents tab drops it with the person: shared/agents-tabs.ts tabSearch.) */
export const SECTION_PARAM = 'section'

/** One tab of a list: an id (it is the address's ?section=) and the words on it. */
export interface DetailTab {
  readonly id: string
  readonly label: string
}

/** The tab an address asks for: that one if it is one of the list, else the list's first (nothing, junk, another case, a name that only looks like one). */
export const detailTabOf = <T extends string>(tabs: readonly { readonly id: T }[], raw: string | null): T => tabs.find(t => t.id === raw)?.id ?? tabs[0].id

/**
 * The address (its search, without the "?") a choice is kept in: ?section=<id> is set, the list's first tab (the default) keeps the address plain, and EVERYTHING ELSE stays (the person, the page's own tab, whatever else the
 * address has). A tab is a view, not a place: the page REPLACES the address with it, so the browser's Back leaves the person the way it came.
 */
export function detailSectionSearch<T extends string>(tabs: readonly { readonly id: T }[], current: string, next: T): string {
  const q = new URLSearchParams(current)
  if (next === tabs[0].id) q.delete(SECTION_PARAM)
  else q.set(SECTION_PARAM, next)
  return q.toString()
}

/** What the strip is called to a screen reader: it names the person (agent or human) whose sections these are. */
export const sectionsLabel = (name: string): string => `Sections of ${name}`

/** The visually hidden heading of a tab's blank body. */
export const sectionHeading = (name: string, label: string): string => `${name}: ${label}`
