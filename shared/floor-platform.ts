// Agentic Platform (Shubham), order oec00 / odf98 (F-402, Shubham, 2 Dec 2026: "there should be no chats in the agentic platform shubham it should be a clean slate"): a floor carries a small TAG for the page it belongs to. The Agentic
// Platform (Shubham) page has its OWN floors and chats and starts empty; the Old page lists exactly what it listed before. A floor made on the Shubham page is tagged `platform: 'shubham'`; no floor that exists today has a tag, and a
// floor without one belongs to the Old page. Pure: the server stores and reads the tag (agent/agentic/floors.ts, the create route in agent/agentic/index.ts) and the page filters by it (src/agentic/door-context.ts). The tag only
// says WHICH PAGE lists a floor: who may see a floor and its chats is decided by the one access function exactly as before, and every other list (the hub's tools, goals, approvals, the phone) still lists every floor.

/** The pages a floor can be tagged for. Absent = the Old page. */
export const FLOOR_PLATFORMS = ['shubham'] as const
export type FloorPlatform = (typeof FLOOR_PLATFORMS)[number]

/** The tag as a stored or sent value: 'shubham', or undefined for anything else (a floor with no tag, junk, another type). */
export const readFloorPlatform = (raw: unknown): FloorPlatform | undefined => FLOOR_PLATFORMS.find(p => p === raw)

export type NewFloorPlatform = { ok: true; platform: FloorPlatform | undefined } | { ok: false }

/** The `platform` key of a create-floor body: absent (the Old way: no tag), 'shubham', or present and not a page (refused: nothing is guessed). */
export function parseNewFloorPlatform(body: unknown): NewFloorPlatform {
  if (typeof body !== 'object' || body === null || Array.isArray(body) || !Object.hasOwn(body, 'platform')) return { ok: true, platform: undefined }
  const platform = readFloorPlatform((body as { platform?: unknown }).platform)
  return platform ? { ok: true, platform } : { ok: false }
}

export const FLOOR_PLATFORM_WORDS = {
  bad: 'A floor can only be made for the Agentic Platform (Shubham) page.',
  ownersOnly: 'Only the owners of this app can make a floor for the Agentic Platform (Shubham) page.',
} as const

/** The pages a floor is listed on: a floor with no tag is the Old page's; a tagged one is that page's alone. */
export const floorPageOf = (floor: object): 'old' | FloorPlatform => readFloorPlatform((floor as { platform?: unknown }).platform) ?? 'old'
