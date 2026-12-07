// "Hindsight + T3 Code" (Shubham, 7 Dec 2026, verbatim: "I want another heading, like for the old we have created and for Shubham we have created. I want one more heading called Hindsight + T3 Code. Here what you do is you
// implement the memory layer of Hindsight and you use the agentic platform side of T3 Code. ... There are three sections in total: 1. the old 2. Shubham 3. Hindsight + T3 Code. I want all three implemented please."; and
// "I leave the hindsight and T3 code up to you. You make it then I'll test it out."), slice S1: the heading and TWO pages, the owners' only.
//
// One place for the addresses, the words and the Access keys, so the router, the menus, Settings > Access and the owner's list can never differ (as shared/blank-pages.ts is for the Shubham pages). The heading and the order
// are shared/page-groups.ts. The door of the Agentic Platform page is shared/platform-door.ts (HINDSIGHT_DOOR); its floors carry the tag 'hindsight' (shared/floor-platform.ts).

import type { BlankPage } from './blank-pages.ts'

export interface HindsightPage extends BlankPage {
  /** Set when the page stays the owner's whatever Settings > Access says: why (the Access row shows it, with no control). */
  locked?: string
}

export const PLATFORM_HINDSIGHT_ROUTE = '/platform-hindsight'
export const AGENTS_HINDSIGHT_ROUTE = '/agents-hindsight'

/** The heading over the section in every menu (a bar with this caption, shared/page-groups.ts). */
export const HINDSIGHT_CAPTION = 'Hindsight + T3 Code'

export const PLATFORM_HINDSIGHT: HindsightPage = {
  route: PLATFORM_HINDSIGHT_ROUTE,
  label: 'Agentic Platform (Hindsight + T3)',
  blurb: 'T3-style threads, Hindsight memory',
  key: 'platform-hindsight',
  access: 'The Hindsight + T3 Code section’s Agentic Platform: its own projects and threads, starting empty. Only the owners can see or make them.',
}

export const AGENTS_HINDSIGHT: HindsightPage = {
  route: AGENTS_HINDSIGHT_ROUTE,
  label: 'Agents (Hindsight + T3)',
  blurb: 'What each agent remembers, and why',
  key: 'agents-hindsight',
  access: 'The Hindsight + T3 Code section’s Agents page: the agents used there (what each remembers comes next).',
  locked: 'It will show what each agent remembers about you.',
}

/** The section's pages, in the order the menu lists them (Agents first, then Agentic Platform, as the Old and Shubham groups do). */
export const HINDSIGHT_PAGES: readonly HindsightPage[] = [AGENTS_HINDSIGHT, PLATFORM_HINDSIGHT]
