// F-460 (Shubham, 7 Dec 2026, his words as typed: "make horizontal bar / old / then keep agents old / and agentic platform old / and same for agents(shubham) and / agentic platform shubham"): the four
// Agents and Agentic Platform pages that are his and the old ones are shown in TWO GROUPS, each under a horizontal bar with a caption: "Old" (Agents (Old), then Agentic Platform (Old)) and "Shubham"
// (Agents (Shubham), then Agentic Platform (Shubham)). Nothing is merged: four pages, as they were, with their labels, addresses and Access keys unchanged.
//
// One place for which pages are grouped, what each group is called and the order inside it, so every way the app lists its pages (the page picker, the classic menu and tiles, the tab rows, the side menu,
// the rail) and Settings > Access can never differ. src/app/nav.ts and shared/access.ts list their pages in THIS order (shared/page-groups.test.ts pins it), and a menu draws a bar from `barBefore`. Pure.

import { AGENT_DIRECTORY_ROUTE } from './agent-directory.ts'
import { AGENTS_NEW_ROUTE, PLATFORM_SHUBHAM_ROUTE } from './blank-pages.ts'
import { AGENTS_HINDSIGHT_ROUTE, HINDSIGHT_CAPTION, PLATFORM_HINDSIGHT_ROUTE } from './hindsight-pages.ts'
import { OLD_ROUTE_PATH } from './platform-door.ts'

export interface PageGroup {
  /** The word on the bar: what the group is called. */
  caption: string
  /** The addresses of its pages, in the order they are listed (Agents first, then Agentic Platform). */
  routes: readonly string[]
}

export const PAGE_GROUPS: readonly PageGroup[] = [
  { caption: 'Old', routes: [AGENT_DIRECTORY_ROUTE, OLD_ROUTE_PATH] },
  { caption: 'Shubham', routes: [AGENTS_NEW_ROUTE, PLATFORM_SHUBHAM_ROUTE] },
  // The third section (Shubham, 7 Dec 2026: "There are three sections in total: 1. the old 2. Shubham 3. Hindsight + T3 Code"), slice S1: its two pages, Agents first then Agentic Platform, as the two groups above.
  { caption: HINDSIGHT_CAPTION, routes: [AGENTS_HINDSIGHT_ROUTE, PLATFORM_HINDSIGHT_ROUTE] },
]

/** The group a page's address is in (its own address: a page below it is not listed). */
export const groupOf = (route: string): PageGroup | undefined => PAGE_GROUPS.find(g => g.routes.includes(route))

/** Every grouped address, in the order the groups list them. */
export const GROUPED_ROUTES: readonly string[] = PAGE_GROUPS.flatMap(g => g.routes)

/**
 * A bar in a menu: `caption` is its word, null for a plain bar that only ends a group (the page after the group's last is not part of it).
 */
export interface Bar {
  caption: string | null
}

/**
 * The bar that goes BEFORE item `i` of a menu's list, or null for none. A captioned bar goes before the first page of a group (the one before it, if any, is not in the same group); a plain bar
 * goes before the first page after a group that is in no group. A person who may open only some of a group's pages still gets its bar before the first they have, and none for a group they have none of.
 */
export function barBefore(list: readonly { readonly to: string }[], i: number): Bar | null {
  if (i < 0 || i >= list.length) return null
  const here = groupOf(list[i].to)
  const before = i === 0 ? undefined : groupOf(list[i - 1].to)
  if (here) return here === before ? null : { caption: here.caption }
  return before ? { caption: null } : null
}

/** A run of a menu's list: the bar before it (if any) and the pages under it. */
export interface Segment<T> {
  bar: Bar | null
  items: T[]
}

/** A menu's list cut into runs at its bars: what the tile sheet draws as one grid under each bar. The pages keep their order; nothing is dropped. */
export function segments<T extends { readonly to: string }>(list: readonly T[]): Segment<T>[] {
  const out: Segment<T>[] = []
  list.forEach((item, i) => {
    const bar = barBefore(list, i)
    if (bar || out.length === 0) out.push({ bar, items: [item] })
    else out[out.length - 1].items.push(item)
  })
  return out
}

/** The words a bar says to a screen reader and in `data-separator`: its caption lower-cased, or "end" for a plain bar. */
export const barId = (bar: Bar): string => (bar.caption ?? 'end').toLowerCase()
