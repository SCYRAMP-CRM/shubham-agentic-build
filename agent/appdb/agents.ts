import { AGENTS_MAX, foldName, type NamedAgent } from '../../shared/named-agents.ts'
import type { Sql } from './pool.ts'

// TRIAD memory step 2 (the real agent record): the tables of agents and templates (0002, 0004) read and written for the hub, in ONE module. Three things are done here and nothing else:
//   - listAgentRows: the agents with their template and how many chats are LINKED to each (chat-links.ts, step 3: a chat is linked by an owner's act; which of them run NOW is the hub's to say, never stored);
//   - addAgentRow: ONE transaction that makes the agent (and the default template, if it is not there yet) and, as the LAST step before it commits, lets the caller write the old file: if the file fails, nothing was
//     saved; if the commit fails afterwards, the caller takes the file's entry out again (agent/agentic/agent-records.ts);
//   - syncFromFile: the one-time IMPORT of the names in named-agents.json (the setting `agents_import_done` says it was done), and afterwards a small catch-up that adds an agent which only the old file got (it was added
//     while the database was not ready), so the file and the database never drift apart for good.
// Every function is given the pool's tagged template (pool.ts); this module opens no connection. Ids and names are typed values: the id of an agent is "agent:<the old uuid>", so nothing the page holds changes.
// What is read here is read for the page through the ONE access function (agent/agentic/agent-records.ts), never straight from a route.

/** The one template an agent of the old list is an instance of (decision 20): nothing else is invented. */
export const DEFAULT_TEMPLATE = Object.freeze({ id: 'template:default', name: 'Agent', purpose: 'A named agent: it has a name now; what it is for is set up later.' })
/** The settings row that says the import was done (its value: when, and how many). */
export const IMPORT_FLAG = 'agents_import_done'
/** One transaction at a time makes or imports agents (a number of this feature's own; nothing else takes it). */
export const LOCK_KEY = 7_204_100_201

export interface AgentDbRow {
  id: string
  name: string
  templateId: string | null
  templateName: string | null
  status: 'active' | 'disabled'
  createdAt: string
  chatsTotal: number
}

const iso = (v: unknown): string => {
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString()
}
const toRow = (r: Record<string, unknown>): AgentDbRow => ({
  id: String(r.id),
  name: String(r.name),
  templateId: r.template_id === null || r.template_id === undefined ? null : String(r.template_id),
  templateName: r.template_name === null || r.template_name === undefined ? null : String(r.template_name),
  status: r.status === 'disabled' ? 'disabled' : 'active',
  createdAt: iso(r.created_at),
  chatsTotal: Number(r.chats_total ?? 0),
})

/** The agents in the order they were made, each with its template and how many chats are linked to it (every linked chat counts; which of them are running is the hub's live state, asked at each request, never stored). */
export async function listAgentRows(sql: Sql): Promise<AgentDbRow[]> {
  const rows = await sql`
    select a.id, a.name, a.template_id, t.name as template_name, a.status, a.created_at,
           count(c.id)::int as chats_total
      from agents a
      left join templates t on t.id = a.template_id
      left join chats c on c.agent_id = a.id
     group by a.id, t.name
     order by a.created_at, a.id`
  return rows.map(toRow)
}

/** The default template, made when it is not there (never changed when it is: a person may have edited its words). */
async function ensureDefaultTemplate(tx: Sql): Promise<void> {
  await tx`
    insert into templates (id, name, purpose)
    values (${DEFAULT_TEMPLATE.id}, ${DEFAULT_TEMPLATE.name}, ${DEFAULT_TEMPLATE.purpose})
    on conflict (id) do nothing`
}

const fileTime = (addedAt: string, now: string): string => {
  const t = Date.parse(addedAt)
  // The old file keeps 1 Jan 1970 for an agent whose time it could not read: that is "unknown", and the agent is made now.
  return Number.isNaN(t) || t <= 0 ? now : new Date(t).toISOString()
}

export type AddRefusal = 'same' | 'full'
export type AddResult = { ok: true; agent: AgentDbRow } | { ok: false; why: AddRefusal }

/**
 * Makes one agent in ONE transaction. `beforeCommit` runs after the agent is written and before the commit (the old file is written there): when it throws, nothing is kept. A name that is there already
 * (case and accents do not count) or a full list is refused with nothing written. `agent.id` is the old file's uuid; the typed id is agent:<uuid>.
 */
export async function addAgentRow(sql: Sql, agent: NamedAgent, o: { beforeCommit: () => void; max?: number }): Promise<AddResult> {
  const max = o.max ?? AGENTS_MAX
  return sql.begin(async (tx): Promise<AddResult> => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY}::bigint)`
    const [n] = await tx`select count(*)::int as n from agents`
    if (Number(n?.n ?? 0) >= max) return { ok: false, why: 'full' }
    const key = foldName(agent.name)
    const same = await tx`select 1 as x from agents where name_key = ${key}`
    if (same.length > 0) return { ok: false, why: 'same' }
    await ensureDefaultTemplate(tx)
    const at = new Date(agent.addedAt).toISOString()
    await tx`
      insert into agents (id, name, name_key, template_id, status, created_at)
      values (${`agent:${agent.id}`}, ${agent.name}, ${key}, ${DEFAULT_TEMPLATE.id}, 'active', ${at}::timestamptz)`
    o.beforeCommit()
    const [made] = await tx`
      select a.id, a.name, a.template_id, t.name as template_name, a.status, a.created_at, 0 as chats_total
        from agents a left join templates t on t.id = a.template_id where a.id = ${`agent:${agent.id}`}`
    return { ok: true, agent: toRow(made) }
  })
}

/**
 * TRIAD memory step 4: a person's OWN ASSISTANT as an agent record, made the first time it is needed and never twice. Its id carries the CRM person's id (`agent:assistant-<id>`, made by the caller), so the primary key
 * is the stable key; the check and the insert run under the SAME lock as every other write of the agent record, so a double tap and two hubs at once get ONE row. It is an instance of the default template. Its
 * name is the caller's ("<person> Assistant"); when another agent already has that name (case and accents do not count) a short tail of the person's id is added, so the unique name key of 0004 never refuses it.
 * An agent that exists is returned as it is (its name is never changed: a person or an owner may have renamed it).
 */
export async function ensureOwnAssistantRow(sql: Sql, o: { id: string; name: string }): Promise<{ agent: AgentDbRow; created: boolean }> {
  return sql.begin(async (tx): Promise<{ agent: AgentDbRow; created: boolean }> => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY}::bigint)`
    const row = async (): Promise<AgentDbRow> => {
      const [r] = await tx`
        select a.id, a.name, a.template_id, t.name as template_name, a.status, a.created_at, 0 as chats_total
          from agents a left join templates t on t.id = a.template_id where a.id = ${o.id}`
      return toRow(r)
    }
    if ((await tx`select 1 as x from agents where id = ${o.id}`).length > 0) return { agent: await row(), created: false }
    await ensureDefaultTemplate(tx)
    // The person's own id, from the typed id: the tail that tells two people of one name apart.
    const tail = o.id.replace(/[^A-Za-z0-9]/g, '').slice(-4)
    const names = [o.name, `${o.name} (${tail})`, `${o.name} (${o.id.replace(/[^A-Za-z0-9]/g, '').slice(-8)})`]
    for (const name of names) {
      const key = foldName(name)
      if ((await tx`select 1 as x from agents where name_key = ${key}`).length > 0) continue
      await tx`
        insert into agents (id, name, name_key, template_id, status)
        values (${o.id}, ${name}, ${key}, ${DEFAULT_TEMPLATE.id}, 'active')`
      return { agent: await row(), created: true }
    }
    // Three names all taken by other agents: nothing is made (the caller says the chat has no agent yet).
    throw Object.assign(new Error('own assistant name taken'), { code: 'own-assistant-name' })
  })
}

export type SyncResult =
  | { kind: 'import'; imported: number; skipped: number }
  | { kind: 'catch-up'; added: number; skipped: number }
  | { kind: 'none' }

/** Inserts the agents of the file that the database does not have (by id), skipping one whose name another agent has. Counts only. */
async function insertMissing(tx: Sql, agents: readonly NamedAgent[], now: string): Promise<{ added: number; skipped: number }> {
  let added = 0
  let skipped = 0
  for (const a of agents) {
    const rows = await tx`
      insert into agents (id, name, name_key, template_id, status, created_at)
      values (${`agent:${a.id}`}, ${a.name}, ${foldName(a.name)}, ${DEFAULT_TEMPLATE.id}, 'active', ${fileTime(a.addedAt, now)}::timestamptz)
      on conflict do nothing
      returning id`
    if (rows.length > 0) added++
    else skipped++
  }
  return { added, skipped }
}

/**
 * The one-time import and the catch-up. While `agents_import_done` is not set: one transaction makes the default template, every agent of the file (an id the database has already, or a name another agent has, is
 * skipped) and the setting. Afterwards: only an agent of the file that the database lacks is added (nothing is written when there is none). Idempotent: running it twice changes nothing the second time. Counts only; no name.
 */
export async function syncFromFile(sql: Sql, agents: readonly NamedAgent[], nowMs: number): Promise<SyncResult> {
  const now = new Date(nowMs).toISOString()
  const done = await sql`select 1 as x from settings where key = ${IMPORT_FLAG}`
  if (done.length === 0) {
    return sql.begin(async (tx): Promise<SyncResult> => {
      await tx`select pg_advisory_xact_lock(${LOCK_KEY}::bigint)`
      // Another run may have finished while this one waited for the lock.
      if ((await tx`select 1 as x from settings where key = ${IMPORT_FLAG}`).length > 0) return { kind: 'none' }
      await ensureDefaultTemplate(tx)
      const { added, skipped } = await insertMissing(tx, agents, now)
      const value = { at: now, imported: added, skipped }
      await tx`insert into settings (key, value) values (${IMPORT_FLAG}, ${value}::jsonb) on conflict (key) do nothing`
      return { kind: 'import', imported: added, skipped }
    })
  }
  const have = new Set((await sql`select id from agents`).map(r => String(r.id)))
  const missing = agents.filter(a => !have.has(`agent:${a.id}`))
  if (missing.length === 0) return { kind: 'none' }
  return sql.begin(async (tx): Promise<SyncResult> => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY}::bigint)`
    await ensureDefaultTemplate(tx)
    const { added, skipped } = await insertMissing(tx, missing, now)
    return { kind: 'catch-up', added, skipped }
  })
}
