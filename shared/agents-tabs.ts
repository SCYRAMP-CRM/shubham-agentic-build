// F-377 (Shubham, 28 Nov 2026: "inteh implementation of agnets(Shubham) Implement tow tabs one is human and oen is agetns ok", then, asked what the Human tab should hold, "only the tabs"): the two tabs of the
// "Agents (Shubham)" page (/agents-new). Human first, Agents second, in the order he said them; the page OPENS on Agents (today's page, F-374); Human is blank. These are the pure rules: which tab an address asks
// for, whether the tab bar steps aside on a phone, and the address a tab is kept in. The keys on the strip are the Accounts page's (shared/accounts-tabs.ts tabAfterKey: the arrows, Home and End).

export const AGENTS_TABS = [
  { id: 'human', label: 'Human' },
  { id: 'agents', label: 'Agents' },
] as const

export type AgentsTabId = (typeof AGENTS_TABS)[number]['id']

/** The tab the page opens on: Agents (today's page), whatever the order of the strip. */
export const DEFAULT_AGENTS_TAB: AgentsTabId = 'agents'

/** The tab an address asks for (?tab=human, ?tab=agents): that one if it is one of the two, else Agents. A bare ?agent=<id> (the F-374 link) therefore opens the Agents tab on that agent. */
export const agentsTabOf = (raw: string | null): AgentsTabId => AGENTS_TABS.find(t => t.id === raw)?.id ?? DEFAULT_AGENTS_TAB

/**
 * Whether the tab bar steps aside on a phone: while an agent's detail is the whole screen (the Agents tab with ?agent=<id> in the address), or, F-383, a human's (the Human tab with ?human=<id>), the page's own
 * controls give way to the detail's Back, as the Memory page's filter does (F-328). Each tab has its own person: an ?agent= on the Human tab, or a ?human= on the Agents tab, steps nothing aside. From 1024px nothing
 * steps aside. Judged from the address alone, so the bar does not flicker while the list loads.
 */
export const barSteppedAside = (tab: AgentsTabId, agentParam: string | null, humanParam: string | null = null): boolean => {
  const open = tab === 'agents' ? agentParam : humanParam
  return open !== null && open !== ''
}

/**
 * The address (its search, without the "?") a tab is kept in: the other parts of the address stay, ?agent=<id> is dropped (a tab starts clean: the detail of an agent belongs to the Agents tab), the default
 * tab keeps the address plain, and Human is ?tab=human. F-382: ?section=<id> (which of the agent's four tabs is open, shared/agent-detail-tabs.ts SECTION_PARAM) belongs to the agent too, so it is dropped with it.
 * (The name is written here and not imported: this file imports nothing; a test holds the two names equal.) F-383: and ?human=<id> (the human open on the Human tab, shared/human-detail-tabs.ts HUMAN_PARAM) belongs to its tab:
 * the page's own tab switch drops it too, so a tab always starts at its list.
 */
export function tabSearch(current: string, next: AgentsTabId): string {
  const q = new URLSearchParams(current)
  q.delete('agent')
  q.delete('human')
  q.delete('section')
  if (next === DEFAULT_AGENTS_TAB) q.delete('tab')
  else q.set('tab', next)
  return q.toString()
}
