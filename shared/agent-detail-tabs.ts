import { detailSectionSearch, detailTabOf } from './detail-tabs.ts'

// F-382 (Shubham, 29 Nov 2026: "ok now lets implment that ins the agetns shubham but step by step first on clicking agent the second side of page show sugest me what tabs should show then implement"; after the
// suggestion: "alirght then make it completely these four tabs sound"): the FOUR TABS on the right side of "Agents (Shubham)" (/agents-new) when an agent is clicked. Step 1 of a step-by-step build of his plan
// (the agent diagram of the TRIAD): ONLY the tabs. Their bodies are BLANK. In this order: Overview (later: name, status, created, chat count), Chats (later: every chat of this agent with its floor and state),
// Context (later: system prompt, skills, memory index, floor brief), Memory (later: the memory bank). NO fifth tab (the "Records" branch of the diagram is left out on purpose).
// F-383: the rules that are the same for an agent's tabs and a human's (which tab an address asks for, the address a choice is kept in) are ONE set, shared/detail-tabs.ts, given a list; this file is the agents' LIST
// and its two names for them. The page's own two tabs (Human, Agents) are shared/agents-tabs.ts; the keys on the strip are the Accounts page's (shared/accounts-tabs.ts tabAfterKey).

export { SECTION_PARAM, sectionHeading, sectionsLabel } from './detail-tabs.ts'

export const AGENT_DETAIL_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'chats', label: 'Chats' },
  { id: 'context', label: 'Context' },
  { id: 'memory', label: 'Memory' },
] as const

export type AgentDetailTabId = (typeof AGENT_DETAIL_TABS)[number]['id']

/** The tab an open agent shows to start with: Overview, whatever the order of the strip. */
export const DEFAULT_AGENT_DETAIL_TAB: AgentDetailTabId = 'overview'

/** The tab an address asks for: that one if it is one of the four, else Overview. */
export const agentDetailTabOf = (raw: string | null): AgentDetailTabId => detailTabOf(AGENT_DETAIL_TABS, raw)

/** The address a choice is kept in (shared/detail-tabs.ts): Overview keeps it plain; the agent and everything else stay. */
export const sectionSearch = (current: string, next: AgentDetailTabId): string => detailSectionSearch(AGENT_DETAIL_TABS, current, next)
