import { detailSectionSearch, detailTabOf } from './detail-tabs.ts'

// F-383 step H1 (Shubham, 29 Nov 2026: "now till the can you plan and humans switcher here so we can access each human using tabs and tell me what tabs we should keep for humans?"; "no we will add more things like their
// questions in the crm that they are responsible"; "one CRM tab, yes"): the TABS of a human on the Human tab of "Agents (Shubham)" (/agents-new). Step H1: ONLY the tabs, their bodies are BLANK. In this order:
// Overview (later: name, role, status, created, how many agents they talk to), Activity (later: every agent and chat they took part in), CRM (later: what they are responsible for in the CRM, read only; the label is
// exactly "CRM"), Subscription (F-386, Shubham: "if possible put a subscription tab there as well if you can"; its body is blank too, nothing is read for it), Access (later: floors, pages, which agents' memory they
// may read or write, the owner flag), Memory (later: their own small curated memory). SIX tabs; NO seventh.
// The rules that are the same as the agents' (which tab an address asks for, the address a choice is kept in) are shared/detail-tabs.ts; this file is the humans' LIST and the address of one human.
// A human is a CRM USER only (decided 28 Nov): the people come from the CRM's members (src/pages/use-humans.ts), there is no Add.

export const HUMAN_DETAIL_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'activity', label: 'Activity' },
  { id: 'crm', label: 'CRM' },
  { id: 'subscription', label: 'Subscription' },
  { id: 'access', label: 'Access' },
  { id: 'memory', label: 'Memory' },
] as const

export type HumanDetailTabId = (typeof HUMAN_DETAIL_TABS)[number]['id']

/** The tab an open human shows to start with: Overview, whatever the order of the strip. */
export const DEFAULT_HUMAN_DETAIL_TAB: HumanDetailTabId = 'overview'

/** The address's name for the human that is open: ?tab=human&human=<id>&section=<id>. */
export const HUMAN_PARAM = 'human'

/** The tab an address asks for: that one if it is one of the six, else Overview. */
export const humanDetailTabOf = (raw: string | null): HumanDetailTabId => detailTabOf(HUMAN_DETAIL_TABS, raw)

/** The address a choice is kept in (shared/detail-tabs.ts): Overview keeps it plain; the human, the page's tab and everything else stay. */
export const humanSectionSearch = (current: string, next: HumanDetailTabId): string => detailSectionSearch(HUMAN_DETAIL_TABS, current, next)

/**
 * The address (its search, without the "?") of one human picked from the list: the page's own Human tab and that human, and NOTHING else, so no section of the previous human is carried over: another human starts at Overview.
 * (The Human tab's address is written here as a literal: this file does not import the page's tab rules; a test holds it equal.)
 */
export const humanSearch = (id: string): string => new URLSearchParams({ tab: 'human', [HUMAN_PARAM]: id }).toString()

/** The address of the Human tab with no human open: the list. */
export const HUMANS_LIST_SEARCH = 'tab=human'
