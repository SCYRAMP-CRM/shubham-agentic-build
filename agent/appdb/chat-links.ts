import type { Sql } from './pool.ts'
import { LOCK_KEY } from './agents.ts'

// TRIAD memory step 3 (the chats view): which chat belongs to which agent, in the `chats` table of 0002 (every row has exactly ONE agent, a chat id is its primary key, so a chat can never have two). A link is made by an
// OWNER'S act (the route asks), one chat at a time: there is no bulk mapping and nothing links itself. What a row keeps is only what is stable: the chat's id (chat:<the hub's id of the chat>), its agent, the floor's name when it
// was linked (what is shown if the chat is gone from the hub) and when. The chat's LIVE state (running, idle, stopped, where, last activity) is never stored: the hub is asked at each request (agent-records.ts). The column
// `chats.state` of 0002 keeps its default and is never read or written here.
// Four functions, all in tagged templates (no string-built SQL), and the only writes to `chats` anywhere:
//   - linkChat / unlinkChat: ONE transaction each, under the same lock as the rest of the agent record (so a link and an add of an agent cannot race);
//   - linksOf / allLinks: the rows, in the order they were linked.
// A chat that has remembered turns (step 6) is never moved or unlinked: its memory belongs to the agent that heard it.

export interface LinkRow {
  /** chat:<the hub's id of the chat> */
  chatId: string
  agentId: string
  /** The floor's name when the chat was linked. */
  floor: string | null
  linkedAt: string
}

const iso = (v: unknown): string => {
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString()
}
const toLink = (r: Record<string, unknown>): LinkRow => ({
  chatId: String(r.id),
  agentId: String(r.agent_id),
  floor: r.floor === null || r.floor === undefined ? null : String(r.floor),
  linkedAt: iso(r.created_at),
})

/** The chats linked to one agent, in the order they were linked. */
export async function linksOf(sql: Sql, agentId: string): Promise<LinkRow[]> {
  const rows = await sql`select id, agent_id, floor, created_at from chats where agent_id = ${agentId} order by created_at, id`
  return rows.map(toLink)
}

/** Every link (for the counts of the Overview and for the list of chats still to be linked). */
export async function allLinks(sql: Sql): Promise<LinkRow[]> {
  const rows = await sql`select id, agent_id, floor, created_at from chats order by created_at, id`
  return rows.map(toLink)
}

export type LinkResult =
  | { ok: true; link: LinkRow; moved: boolean; already: boolean }
  | { ok: false; why: 'no-agent' | 'disabled' | 'linked-elsewhere' | 'has-turns' }

/**
 * Links `chatId` to `agentId` in ONE transaction. Not linked yet: made. Linked to this agent: nothing changes (`already`). Linked to ANOTHER agent: refused ("linked-elsewhere") unless `move` is true, which changes
 * its agent (and its floor name) when it has no remembered turns. A missing agent is "no-agent", a disabled one takes no new chat ("disabled").
 */
export async function linkChat(sql: Sql, o: { agentId: string; chatId: string; floor: string | null; move: boolean }): Promise<LinkResult> {
  return sql.begin(async (tx): Promise<LinkResult> => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY}::bigint)`
    const agent = await tx`select status from agents where id = ${o.agentId}`
    if (agent.length === 0) return { ok: false, why: 'no-agent' }
    if (agent[0].status !== 'active') return { ok: false, why: 'disabled' }
    const have = await tx`select id, agent_id, floor, created_at from chats where id = ${o.chatId}`
    if (have.length === 0) {
      const made = await tx`insert into chats (id, agent_id, floor) values (${o.chatId}, ${o.agentId}, ${o.floor}) returning id, agent_id, floor, created_at`
      return { ok: true, link: toLink(made[0]), moved: false, already: false }
    }
    if (have[0].agent_id === o.agentId) return { ok: true, link: toLink(have[0]), moved: false, already: true }
    if (!o.move) return { ok: false, why: 'linked-elsewhere' }
    if ((await tx`select 1 as x from turns where chat_id = ${o.chatId} limit 1`).length > 0) return { ok: false, why: 'has-turns' }
    // A moved chat's link is new: `created_at` (shown as when it was linked) is the time of the move.
    const moved = await tx`update chats set agent_id = ${o.agentId}, floor = ${o.floor}, created_at = now() where id = ${o.chatId} returning id, agent_id, floor, created_at`
    return { ok: true, link: toLink(moved[0]), moved: true, already: false }
  })
}

export type UnlinkResult = { ok: true } | { ok: false; why: 'not-linked' | 'has-turns' }

/** Takes the link away (only the link: the chat itself is the hub's and is untouched). Not linked to THIS agent: "not-linked". A chat with remembered turns: "has-turns", and it stays. */
export async function unlinkChat(sql: Sql, o: { agentId: string; chatId: string }): Promise<UnlinkResult> {
  return sql.begin(async (tx): Promise<UnlinkResult> => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY}::bigint)`
    const have = await tx`select id from chats where id = ${o.chatId} and agent_id = ${o.agentId}`
    if (have.length === 0) return { ok: false, why: 'not-linked' }
    if ((await tx`select 1 as x from turns where chat_id = ${o.chatId} limit 1`).length > 0) return { ok: false, why: 'has-turns' }
    await tx`delete from chats where id = ${o.chatId} and agent_id = ${o.agentId}`
    return { ok: true }
  })
}
