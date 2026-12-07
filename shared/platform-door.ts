import { PLATFORM_SHUBHAM } from './blank-pages.ts'
import { floorPageOf, type FloorPlatform } from './floor-platform.ts'
import { PLATFORM_HINDSIGHT } from './hindsight-pages.ts'
import { inRoute } from './route-match.ts'

// Agentic Platform (Shubham), order oec00 (F-402, Shubham, 2 Dec 2026: "create the agentic platform shubham which will be same as agentic platform old except it will have new memory and agent layer that we implemented ok.
// Same ui ... when we add chat it will ask us to connect an agent to it") and order odf98 ("there should be no chats in the agentic platform shubham it should be a clean slate"). The floors page has TWO DOORS, the same page
// component at two addresses: "Agentic Platform (Old)" at /agents, exactly as it always was, and "Agentic Platform (Shubham)" at /platform-shubham, the same page with the new agent layer on and its OWN floors and chats, empty to
// begin with. They are over the same hub routes, and a floor carries a tag for the door it belongs to (shared/floor-platform.ts): no tag = the Old door's, 'shubham' = the Shubham door's. A door is what differs: the page address, its
// names, which floors it lists, which tag a floor made on it gets, and whether a chat made by hand first asks "Which agent?".
// Pure: no network, no store. The page's address is named from HERE (the links, the resume of where the page was left, the spotlight); a link made on one door stays on that door. The browser side is src/agentic/door.tsx.

export type DoorId = 'old' | 'shubham' | 'hindsight'

export interface Door {
  id: DoorId
  /** The tag a floor made on this door carries (shared/floor-platform.ts); the Old door's floors carry none. */
  platform?: FloorPlatform
  /** The page address of this door. Hub routes (POST /floors/:id/agents and the rest) are NOT page addresses and are not here. */
  route: string
  /** The heading over the floors and the tab's title. */
  heading: string
  /** The name of the page in the app (nav, access). */
  label: string
  /** The key under which where the page was left is remembered for this browser tab (the Old door's is the one it always had). */
  resumeKey: string
  /** Whether a chat made by hand first asks "Which agent?" (memory step 4). The Old door NEVER does: it never sends the ask key and never shows the step. The Shubham door ALWAYS does, with no way past it (order o0a22: there is no switch). */
  ask: boolean
  /** Whether the sidebar has the PCs and Assistants views. They list the hub's PCs and its Assistant chats, which are the Old page's: the Shubham door starts clean and has neither. */
  pcViews: boolean
  /** What the page says when this door has no floor (its title is "No floors yet"). */
  emptyDetail: string
  /** How the page draws the door's floors: the floors page (absent) or the T3-style projects and threads page (src/hindsight/T3Platform.tsx, "Hindsight + T3 Code"). */
  view?: 't3'
}

export const OLD_ROUTE_PATH = '/agents'

export const OLD_DOOR: Door = {
  id: 'old', route: OLD_ROUTE_PATH, heading: 'Agentic Platform', label: 'Agentic Platform (Old)', resumeKey: 'sad-agents-at', ask: false, pcViews: true,
  emptyDetail: 'A floor is a team: a Lead who runs the work, and the agents you add under it, each with its own Claude Code chat. Add one to start.',
}
export const SHUBHAM_DOOR: Door = {
  id: 'shubham', platform: 'shubham', route: PLATFORM_SHUBHAM.route, heading: PLATFORM_SHUBHAM.label, label: PLATFORM_SHUBHAM.label, resumeKey: 'sad-platform-shubham-at', ask: true, pcViews: false,
  emptyDetail: 'This page has its own floors and chats, apart from the Old page, and it starts empty. Add a floor to start: each chat you add asks which agent to connect it to.',
}

// "Hindsight + T3 Code", the third section (Shubham, 7 Dec 2026: "I want another heading ... called Hindsight + T3 Code ... use the agentic platform side of T3 Code ... where I have the alt P prompts ... three sections in total: 1. the old
// 2. Shubham 3. Hindsight + T3 Code"; "I leave the hindsight and T3 code up to you"): a third door over the same hub routes, with its OWN projects (floors tagged 'hindsight') and threads (chats), starting EMPTY like the Shubham
// door (decision D1: it does not show the Old floors), and every thread asks "Which agent?". Its page is the T3-style one (view: 't3'). Its projects ARE floors, so Alt+G, Alt+M and Alt+P work on it.
export const HINDSIGHT_DOOR: Door = {
  id: 'hindsight', platform: 'hindsight', route: PLATFORM_HINDSIGHT.route, heading: PLATFORM_HINDSIGHT.label, label: PLATFORM_HINDSIGHT.label, resumeKey: 'sad-platform-hindsight-at', ask: true, pcViews: false, view: 't3',
  emptyDetail: 'This page has its own projects and threads, apart from the Old and Shubham pages, and it starts empty. Add a project to start: each thread you add asks which agent to connect it to.',
}

export const DOORS: readonly Door[] = [OLD_DOOR, SHUBHAM_DOOR, HINDSIGHT_DOOR]

/** The door a path is inside (the address or a page below it, never a longer address that merely starts with the same letters: "/agents-new" is not inside "/agents"); null when it is neither. */
export const doorOfPath = (pathname: string): Door | null => DOORS.find(d => inRoute(pathname, d.route)) ?? null

/** The door a tag is for: the Old door's for no tag. */
export const doorOfPlatform = (platform: FloorPlatform | undefined): Door => DOORS.find(d => d.platform === platform) ?? OLD_DOOR

/** The door a floor belongs to: the door of the tag it carries ('shubham', 'hindsight'), the Old door's in every other case (no tag, or one this build does not know). */
export const doorOfFloor = (floor: object): Door => {
  const page = floorPageOf(floor)
  return page === 'old' ? OLD_DOOR : doorOfPlatform(page)
}

/** The floors a door lists: its own, in their order. The Old door lists the floors with no tag, which is every floor there was before this. Nothing is changed in the floors themselves. */
export const floorsOfDoor = <F extends object>(floors: readonly F[], door: Door): F[] => floors.filter(f => doorOfFloor(f).id === door.id)

/** The page address of a door with a query: `search` is "" or starts with "?". A link made on a door stays on it. */
export const doorHref = (door: Door, search = ''): string => `${door.route}${search}`

/** A floor, or a chat on a floor, on this door (the same query on either door: ?floor=<id>&agent=<id>). */
export const floorHref = (door: Door, floorId: string): string => doorHref(door, `?floor=${encodeURIComponent(floorId)}`)
export const chatHref = (door: Door, floorId: string, agentId: string): string => doorHref(door, `?floor=${encodeURIComponent(floorId)}&agent=${encodeURIComponent(agentId)}`)
