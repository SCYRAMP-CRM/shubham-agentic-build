// F-335 (Shubham, 24 Nov 2026, his words: "Do not merge this in existing instead for Agentic, Memory and Reminders keep a seperator in UI what i am building add my name as prefix to it"): the pages he is
// building NOW are not folded into the existing ones. They are their own pages, in a group of their own that is set apart in every menu by a separator (a rule, and the caption "Shubham"), and each is named
// with his name first: "Shubham Reminders", then (as they are built) "Shubham Agentic" and "Shubham Memory". The existing Goals, Tasks and Memory pages are not changed by them.
//
// One place for the addresses, the words and the Access keys, so the router, the menus, the page chooser, Settings > Access and the owner's list can never differ. Pure.

export interface ShubhamPage {
  /** The page's address. */
  route: string
  /** What the menus, the tab title and a screen reader call it: exactly this ("Shubham" first). */
  label: string
  /** The page chooser's one line under the name (about 36 characters at most). */
  blurb: string
  /** The row in Settings > Access (shared/access.ts FEATURES). */
  key: string
  /** The row's sentence in Settings > Access. */
  access: string
  /** Set when the page is the owners' only and cannot be opened to anyone else (the Access row is locked, with this sentence). */
  locked?: string
}

/** The caption of the separator, and the name every page of the group starts with. */
export const SHUBHAM_GROUP = 'Shubham'

export const SHUBHAM_REMINDERS: ShubhamPage = {
  route: '/shubham-reminders',
  label: `${SHUBHAM_GROUP} Reminders`,
  blurb: 'Your reminders about your goals',
  key: 'shubham-reminders',
  access: 'Their own reminders about their CRM goals, on their own CRM sign-in: each person sees and changes only their own.',
}

export const SHUBHAM_AGENTIC: ShubhamPage = {
  route: '/shubham-agentic',
  label: `${SHUBHAM_GROUP} Agentic`,
  blurb: 'Tasks for your agents and checks',
  key: 'shubham-agentic',
  access: 'Tasks for the agents: what to do, what the result must be, who does it and who checks it.',
  locked: 'It gives work to your agents and decides on what they hand in: the owners only.',
}

export const SHUBHAM_MEMORY: ShubhamPage = {
  route: '/shubham-memory',
  label: `${SHUBHAM_GROUP} Memory`,
  blurb: 'What your agents remember',
  key: 'shubham-memory',
  access: 'What the agents remember: working memory, lessons and people. Owners view, edit and delete it.',
  locked: 'It holds what your agents remember, some of it from your WhatsApp: the owners only.',
}

/** The pages of the group, in the menu's order: Agentic, Memory, Reminders (the order he named them in). */
export const SHUBHAM_PAGES: readonly ShubhamPage[] = [SHUBHAM_AGENTIC, SHUBHAM_MEMORY, SHUBHAM_REMINDERS]

export const isShubhamPage = (route: string): boolean => SHUBHAM_PAGES.some(p => route === p.route || route.startsWith(`${p.route}/`))

/**
 * Whether the separator goes BEFORE item `i` of a menu's list: the item is one of the group's and the one before it (if any) is not. The group sits after the ordinary pages, so this is one place in a
 * list; a person who may open only some of the group still gets one separator before the first they have, and none when they have none.
 */
export function separatorBefore(list: readonly { readonly to: string }[], i: number): boolean {
  return i >= 0 && i < list.length && isShubhamPage(list[i].to) && (i === 0 || !isShubhamPage(list[i - 1].to))
}
