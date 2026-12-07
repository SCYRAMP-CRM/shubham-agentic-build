// F-459 and F-460 (Shubham, 7 Dec 2026): pages taken out of the app on his word. Their addresses may still be in a bookmark, a link or an open tab, so none of them is a 404 or a blank page: each
// opens Agentic Platform (/agents), as the router's redirects say (src/main.tsx). Nothing else about a page is kept here: not its menu entry, its Access row or its owner's-list address (those
// are gone from nav.ts, access.ts and chat-scope.ts), and no data or backend went with it (the agent task store, the agents' memory, the reminder store and their tools are as they were).
//
// To bring a page back: its component, route, nav entry and Access row come from git (the commits of F-335, F-336, F-337 and F-340), and its line leaves this list.

import { OLD_ROUTE_PATH } from './platform-door.ts'

export interface RemovedPage {
  /** The address the page had. */
  route: string
  /** What the menus called it. */
  was: string
  /** The feature entry that removed it, and Shubham's words are in features.html under it. */
  by: 'F-459' | 'F-460'
}

/** Where a removed page's address goes. */
export const REMOVED_PAGE_TARGET = OLD_ROUTE_PATH

export const REMOVED_PAGES: readonly RemovedPage[] = [
  // F-459: "Please remove the Shubham Agentic, Shubham Memory, and Shubham Reminders. Those are all redundant things."
  { route: '/shubham-agentic', was: 'Shubham Agentic', by: 'F-459' },
  { route: '/shubham-memory', was: 'Shubham Memory', by: 'F-459' },
  { route: '/shubham-reminders', was: 'Shubham Reminders', by: 'F-459' },
  // F-460: "Agentic Platform Akash and Agents Akash, remove it."
  { route: '/platform-akash', was: 'Agentic Platform (Akash)', by: 'F-460' },
  { route: '/agents-akash', was: 'Agents (Akash)', by: 'F-460' },
]

/** Whether this address was a page that is gone (its own address only: a path below it never was a page). */
export const isRemovedPage = (pathname: string): boolean => REMOVED_PAGES.some(p => pathname === p.route || pathname === `${p.route}/`)
