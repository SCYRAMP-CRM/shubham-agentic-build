import { agentIdOf, type AddAgentAnswer, type AgentFileWhy, type AgentRecord, type AgentRecordsAnswer, type AgentSource } from '../../shared/agent-records.ts'
import { ownAssistantId } from '../../shared/agent-ask.ts'
import { AGENT_CHATS_ERRORS, isLiveState, type AgentChatState, type AgentChatsAnswer, type AgentChatsErrorCode, type LinkAnswer, type LinkableChat, type LinkableChatsAnswer, type LinkableFloor, type LinkedChat, type UnlinkAnswer } from '../../shared/agent-chats.ts'
import { NAME_WORDS, cleanDisplay, type NameWhy, type NamedAgent } from '../../shared/named-agents.ts'
import { apiError } from '../api.ts'
import type { Logger } from '../log.ts'
import { readable, type Asker, type Audience, type Rules } from '../appdb/access.ts'
import { addAgentRow, listAgentRows, syncFromFile, type AgentDbRow } from '../appdb/agents.ts'
import { allLinks, linkChat, linksOf, unlinkChat, type LinkRow } from '../appdb/chat-links.ts'
import { isAgentId, isChatId, isHumanId, type HumanId } from '../appdb/ids.ts'
import type { AppDbService } from '../appdb/service.ts'
import type { NamedAgentsStore } from './named-agents.ts'

/** The pool's tagged template, as the service hands it out (this module never imports the pool itself: the ONE pool is in appdb/pool.ts). */
export type Sql = Awaited<ReturnType<AppDbService['db']['sql']>>

/**
 * The pool, when the database can be used for agents: ready, every migration of this build applied (null otherwise, and when it cannot be asked). `fresh` asks the database now (a write), else the last check of at most
 * a minute ago answers. ONE rule for the agent record, the chat links and step 4's ask (agent-ask.ts).
 */
export async function usableSql(service: AppDbService | null, fresh: boolean): Promise<Sql | null> {
  if (!service) return null
  try {
    const c = await service.db.check(fresh)
    if (c.state !== 'ready' || !c.migrations || c.migrations.pending !== 0) return null
    return await service.db.sql()
  } catch {
    return null
  }
}

// TRIAD memory step 2 (the real agent record, "the Overview tab"): what the hub does with the app database for the list of named agents. It joins three things and holds nothing of its own:
//   - the app database (agent/appdb/agents.ts), used only when it is READY (the password is set, it answers, and every migration of this build is applied), checked fresh when an agent is added;
//   - the old file (named-agents.ts, F-374), which stays untouched in its way and KEEPS BEING WRITTEN while the database is the new source (so going back loses nothing), and is the answer when the database is not ready;
//   - the ONE access function (appdb/access.ts): what the page is shown is what that function lets this asker read, default deny.
// GET /agentic/agent-records -> list(asker); POST /agentic/named-agents -> add(body) (the answer says where it was saved); the hub's timer -> sync() (the one-time import and the catch-up). The guard that asks who is
// calling (a chat's key refused, a signed-in person, an administrator) is agentic/index.ts's, before any of this runs. Logs say counts only: never a name, never the database's words.
// TRIAD memory step 3 (the chats view): the same module links a chat to an agent by an OWNER'S act (link, unlink: one chat at a time, no bulk mapping, nothing links itself), lists an agent's chats merged with the hub's LIVE
// state (chatsOf), lists the chats still to be linked (linkable) and counts for the Overview (list). The hub's chats and their live state come from `hub()` (index.ts: the floors, where each session runs, when it last did
// something): read at each request, never copied into the database. A chat's id is chat:<its floor agent's id>; a hub chat whose id is not a valid chat id, or that is the id of more than one chat, cannot be linked.

/** Who may read an agent's record: the owners. (Whose agents a person may see beyond that is step 10's switches; until then a person who is not an owner reads none.) */
export const AGENT_RECORD_AUDIENCE: Readonly<Audience> = Object.freeze({ owners: true })

export interface AgentRecordsOptions {
  /** The hub's app-database service, asked at each use (null: this PC does not run it, a member PC). */
  appDb: () => AppDbService | null
  file: NamedAgentsStore
  rules: () => Rules
  /** The hub's chats and their live state, as they are now (index.ts: the floors and where each chat runs). Asked at each use. */
  hub?: () => HubSnapshot
  now?: () => number
  log?: Pick<Logger, 'info' | 'warn'>
}

/** A chat of the hub (a floor chat): the link table names it by id (chat:<the floor agent's id>). */
export interface HubChat {
  id: string
  name: string
  floorId: string
  floorName: string
}
/** What the hub knows of one chat's life now: 'stopped' when it runs nowhere. `pc` and `lastActivityAt` are null when not known. */
export interface HubLive {
  state: 'running' | 'question' | 'idle' | 'stopped'
  pc: string | null
  lastActivityAt: string | null
}
export interface HubSnapshot {
  /** Every chat of every floor that can be linked (PC Control's own chats are not offered), in the hub's order. */
  chats: readonly HubChat[]
  live(chat: HubChat): HubLive
}

export interface AgentRecords {
  /** The agents for the Overview, as far as this asker may read them. */
  list(asker: Asker): Promise<AgentRecordsAnswer>
  /** One agent's chats (`where it is used`), each merged with the hub's live state. 404 when there is no such agent; the old file's answer (no chats) when the database is not ready. */
  chatsOf(asker: Asker, agentId: string): Promise<AgentChatsAnswer>
  /** The chats of every floor that are linked to no agent yet, grouped by floor, for the "Link a chat" choice. */
  linkable(asker: Asker): Promise<LinkableChatsAnswer>
  /** Links a chat to an agent: an OWNER'S act (the asker must be an owner), one chat, `body` = exactly { chat } or { chat, move }. */
  link(asker: Asker, agentId: string, body: unknown): Promise<LinkAnswer>
  /** Takes the link away; `body` = exactly { chat }. The chat itself is the hub's and is untouched. */
  unlink(asker: Asker, agentId: string, body: unknown): Promise<UnlinkAnswer>
  /** Adds an agent: in the database AND the old file when the database is ready (one transaction, then the file), the old file alone when it is not. */
  add(body: unknown): Promise<AddAgentAnswer>
  /** The hub's timer: the one-time import of the old file's names, and afterwards the catch-up. Never throws. */
  sync(): Promise<void>
}

/** The rules of this hub's access function: an owner (an administrator of the app) reads every agent's record; a person who is not one reads none; a run with nobody typing reads as the owners (decision 21's default). */
export function hubRules(admins: () => readonly string[]): Rules {
  const isOwner = (h: HumanId): boolean => {
    const id = h.slice('human:'.length).toLowerCase()
    return admins().some(a => String(a).toLowerCase() === id)
  }
  return {
    isOwner,
    // Step 4: a person who is not an owner reads exactly one thing: their OWN Assistant (agent:assistant-<their CRM id>). Nothing else of anyone's.
    mayReadMemoryOf: (asker, memory) => (asker.kind === 'human' ? isOwner(asker.id) || memory === ownAssistantId(asker.id.slice('human:'.length)) : asker.kind === 'system'),
  }
}

/** Who is asking, from the signed-in person's CRM id: null when the id cannot be a human id (then nothing is read). */
export function humanAsker(personId: string | null | undefined): Asker | null {
  const id = `human:${String(personId ?? '').toLowerCase()}`
  return isHumanId(id) ? { kind: 'human', id } : null
}

const refuse = (why: NameWhy) => Object.assign(apiError(why === 'same' || why === 'full' ? 409 : 400, NAME_WORDS[why]), { code: `named-agents-${why}` })
const fromRow = (r: AgentDbRow): AgentRecord => ({
  id: r.id,
  name: r.name,
  template: r.templateId && r.templateName ? { id: r.templateId, name: r.templateName } : null,
  status: r.status,
  createdAt: r.createdAt,
  chats: { total: r.chatsTotal, running: 0 },
})
const fromFile = (a: NamedAgent): AgentRecord => ({
  id: agentIdOf(a.id),
  name: a.name,
  template: null,
  status: 'active',
  createdAt: a.addedAt,
  chats: { total: 0, running: 0 },
})
const chatsError = (code: AgentChatsErrorCode) => Object.assign(apiError(AGENT_CHATS_ERRORS[code][0], AGENT_CHATS_ERRORS[code][1]), { code })
/** The hub's chats by id; an id that is not a valid chat id, or that more than one chat has, is left out (it cannot be named safely). */
function hubIndex(hub: HubSnapshot | undefined): Map<string, HubChat> {
  const seen = new Map<string, HubChat>()
  const dup = new Set<string>()
  for (const c of hub?.chats ?? []) {
    if (!isChatId(c.id)) continue
    if (seen.has(c.id)) dup.add(c.id)
    else seen.set(c.id, c)
  }
  for (const id of dup) seen.delete(id)
  return seen
}
/** One link row, merged with what the hub says of the chat now: a chat the hub no longer has is 'gone' (its floor's name is the one it had when it was linked). */
function linkedView(l: LinkRow, index: Map<string, HubChat>, snapshot: HubSnapshot | undefined): LinkedChat {
  const c = index.get(l.chatId)
  if (!c || !snapshot) return { id: l.chatId, name: null, floorId: null, floorName: l.floor, state: 'gone', live: false, pc: null, lastActivityAt: null, linkedAt: l.linkedAt }
  const lv = snapshot.live(c)
  const state: AgentChatState = lv.state
  return { id: l.chatId, name: c.name, floorId: c.floorId, floorName: c.floorName, state, live: isLiveState(state), pc: lv.pc, lastActivityAt: lv.lastActivityAt, linkedAt: l.linkedAt }
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** The body of a link ({ chat } or { chat, move: boolean }) or an unlink ({ chat }): exactly these keys and nothing else, so nothing can ride in with a chat. */
function chatBody(body: unknown, allowMove: boolean): { chat: string; move: boolean } {
  if (!isObj(body)) throw chatsError('agent-chats-body')
  const keys = Object.keys(body)
  if (!keys.includes('chat') || keys.some(k => k !== 'chat' && !(allowMove && k === 'move'))) throw chatsError('agent-chats-body')
  if (typeof body.chat !== 'string' || ('move' in body && typeof body.move !== 'boolean')) throw chatsError('agent-chats-body')
  if (!isChatId(body.chat)) throw chatsError('agent-chats-id')
  return { chat: body.chat, move: body.move === true }
}
const hasStatus = (e: unknown): boolean => typeof e === 'object' && e !== null && typeof (e as { status?: unknown }).status === 'number'

export function createAgentRecords(o: AgentRecordsOptions): AgentRecords {
  const now = o.now ?? Date.now
  let syncing = false
  let warned = ''
  const warnOnce = (words: string) => {
    if (warned === words) return
    warned = words
    o.log?.warn(words)
  }

  /** The pool, when the database can be used for agents: ready, every migration of this build applied. `fresh` asks the database now (an add), else the last check of at most a minute ago answers. */
  async function usable(fresh: boolean): Promise<Sql | null> {
    return usableSql(o.appDb(), fresh)
  }

  /** Linking is an OWNER'S act: only a person who is an owner (never a run, never an agent) makes or takes away a link, whatever the route's own guard said. */
  function requireOwner(asker: Asker): void {
    if (asker.kind !== 'human' || !o.rules().isOwner(asker.id)) throw Object.assign(apiError(403, 'The agents list is for the owners of this app.'), { code: 'admin-only' })
  }

  return {
    async list(asker) {
      let source: AgentSource = 'file'
      let why: AgentFileWhy | null = o.appDb() ? 'not-ready' : 'off'
      let records: AgentRecord[] = []
      const sql = await usable(false)
      if (sql) {
        try {
          const rows = await listAgentRows(sql)
          // Step 3: the count is the LINKED chats; "running" is how many of those the hub says are live now (read now, never stored).
          const snapshot = o.hub?.()
          const index = hubIndex(snapshot)
          const running = new Map<string, number>()
          for (const l of await allLinks(sql)) {
            const c = index.get(l.chatId)
            if (c && snapshot && isLiveState(snapshot.live(c).state)) running.set(l.agentId, (running.get(l.agentId) ?? 0) + 1)
          }
          records = rows.map(r => ({ ...fromRow(r), chats: { total: r.chatsTotal, running: running.get(r.id) ?? 0 } }))
          source = 'database'
          why = null
        } catch {
          why = 'not-ready'
        }
      }
      if (source === 'file') records = o.file.list().map(fromFile)
      // The ONE access function: each record is the owner's by default (AGENT_RECORD_AUDIENCE); whatever it does not let this asker read is not in the answer, and the answer does not say how many were left out.
      const seen = readable(asker, records.map(record => ({ record, ownerId: record.id, audience: AGENT_RECORD_AUDIENCE })), o.rules())
      return { source, fileWhy: why, chatsLinked: source === 'database', agents: seen.rows.map(r => r.record) }
    },

    async chatsOf(asker, agentId) {
      if (!isAgentId(agentId)) throw chatsError('agent-chats-id')
      const sql = await usable(false)
      if (!sql) {
        // The database is not ready: the old file knows no chats. The agent is answered if the file has it.
        const file = o.file.list().map(fromFile).find(r => r.id === agentId)
        const seen = file && readable(asker, [{ file, ownerId: file.id, audience: AGENT_RECORD_AUDIENCE }], o.rules()).rows[0]
        if (!file || !seen) throw chatsError('agent-chats-no-agent')
        return { source: 'file', chatsLinked: false, agent: { id: file.id, name: file.name }, chats: [] }
      }
      let rows: AgentDbRow[]
      let links: LinkRow[]
      try {
        rows = await listAgentRows(sql)
        links = await linksOf(sql, agentId)
      } catch {
        throw chatsError('agent-chats-db')
      }
      const agent = rows.find(r => r.id === agentId)
      const known = agent && readable(asker, [{ agent, ownerId: agent.id, audience: AGENT_RECORD_AUDIENCE }], o.rules()).rows[0]
      if (!agent || !known) throw chatsError('agent-chats-no-agent')
      const snapshot = o.hub?.()
      const index = hubIndex(snapshot)
      const views = links.map(l => linkedView(l, index, snapshot))
      const seen = readable(asker, views.map(chat => ({ chat, ownerId: agent.id, audience: AGENT_RECORD_AUDIENCE })), o.rules())
      return { source: 'database', chatsLinked: true, agent: { id: agent.id, name: agent.name }, chats: seen.rows.map(r => r.chat) }
    },

    async linkable(asker) {
      const sql = await usable(false)
      if (!sql) return { source: 'file', chatsLinked: false, floors: [] }
      let links: LinkRow[]
      try {
        links = await allLinks(sql)
      } catch {
        throw chatsError('agent-chats-db')
      }
      const linked = new Set(links.map(l => l.chatId))
      const snapshot = o.hub?.()
      const index = hubIndex(snapshot)
      const offered: { hub: HubChat; view: LinkableChat }[] = []
      for (const c of snapshot?.chats ?? []) {
        if (index.get(c.id) !== c || linked.has(c.id)) continue
        const lv = snapshot!.live(c)
        offered.push({ hub: c, view: { id: c.id, name: c.name, state: lv.state, live: isLiveState(lv.state), pc: lv.pc, lastActivityAt: lv.lastActivityAt } })
      }
      // The ONE access function again: a chat the asker may not read is not offered (here too: the owners').
      const seen = readable(asker, offered.map(x => ({ x, ownerId: x.hub.id, audience: AGENT_RECORD_AUDIENCE })), o.rules())
      const floors = new Map<string, LinkableFloor>()
      for (const { x } of seen.rows) {
        const f = floors.get(x.hub.floorId) ?? { id: x.hub.floorId, name: x.hub.floorName, chats: [] }
        f.chats.push(x.view)
        floors.set(x.hub.floorId, f)
      }
      return { source: 'database', chatsLinked: true, floors: [...floors.values()] }
    },

    async link(asker, agentId, body) {
      requireOwner(asker)
      const { chat: chatId, move } = chatBody(body, true)
      if (!isAgentId(agentId)) throw chatsError('agent-chats-id')
      const sql = await usable(true)
      if (!sql) throw chatsError('agent-chats-db')
      const snapshot = o.hub?.()
      const c = hubIndex(snapshot).get(chatId)
      if (!c || !snapshot) throw chatsError('agent-chats-no-chat')
      let r
      try {
        r = await linkChat(sql, { agentId, chatId, floor: cleanDisplay(c.floorName, 128) || null, move })
      } catch {
        o.log?.warn('agent records: the app database did not take the link')
        throw chatsError('agent-chats-db')
      }
      if (!r.ok) throw chatsError(r.why === 'no-agent' ? 'agent-chats-no-agent' : r.why === 'disabled' ? 'agent-chats-disabled' : r.why === 'has-turns' ? 'agent-chats-has-turns' : 'agent-chats-linked-elsewhere')
      if (!r.already) o.log?.info(`agent records: ${chatId} ${r.moved ? 'moved to' : 'linked to'} ${agentId} by ${asker.kind === 'human' ? asker.id : 'a run'}`)
      return { chat: linkedView(r.link, hubIndex(snapshot), snapshot), moved: r.moved, already: r.already }
    },

    async unlink(asker, agentId, body) {
      requireOwner(asker)
      const { chat: chatId } = chatBody(body, false)
      if (!isAgentId(agentId)) throw chatsError('agent-chats-id')
      const sql = await usable(true)
      if (!sql) throw chatsError('agent-chats-db')
      let r
      try {
        r = await unlinkChat(sql, { agentId, chatId })
      } catch {
        o.log?.warn('agent records: the app database did not take the unlink')
        throw chatsError('agent-chats-db')
      }
      if (!r.ok) throw chatsError(r.why === 'has-turns' ? 'agent-chats-has-turns' : 'agent-chats-not-linked')
      o.log?.info(`agent records: ${chatId} unlinked from ${agentId} by ${asker.kind === 'human' ? asker.id : 'a run'}`)
      return { unlinked: true, chat: chatId }
    },

    async add(body) {
      const sql = await usable(true)
      // The database is not ready: the old way alone, exactly as before.
      if (!sql) return { agent: o.file.add(body), saved: 'file' }
      // The rules first (400, 409, and 503 for a file that cannot be read: never written over), then ONE transaction that ends with the file's write.
      const agent = o.file.plan(body)
      let wrote = false
      let result
      try {
        result = await addAgentRow(sql, agent, { beforeCommit: () => { o.file.append(agent); wrote = true } })
      } catch (e) {
        // The commit failed after the file was written: the file gives the agent back, so the two agree (nothing saved).
        if (wrote) {
          try {
            o.file.undo(agent.id)
          } catch {
            o.log?.warn('agent records: the old file could not be put back after a failed save')
          }
        }
        // The file's own refusal (409 or 503) is told as it is; anything else is the database, whose words are never passed on.
        if (hasStatus(e)) throw e
        o.log?.warn('agent records: the app database did not take the new agent')
        throw Object.assign(apiError(503, 'The agent could not be saved: the app database did not answer. Nothing was saved. Try again.'), { code: 'agent-records-db' })
      }
      if (!result.ok) throw refuse(result.why)
      o.log?.info(`agent added to the app database: ${agent.id}`)
      return { agent, saved: 'database' }
    },

    async sync() {
      if (syncing) return
      syncing = true
      try {
        const sql = await usable(false)
        if (!sql) return
        let agents: NamedAgent[]
        try {
          agents = o.file.list()
        } catch {
          warnOnce('agent records: the old file of named agents could not be read, so nothing was imported')
          return
        }
        const r = await syncFromFile(sql, agents, now())
        warned = ''
        if (r.kind === 'import') o.log?.info(`agent records: imported ${r.imported} named agent(s) from the old file (${r.skipped} skipped)`)
        else if (r.kind === 'catch-up') o.log?.info(`agent records: added ${r.added} agent(s) that only the old file had (${r.skipped} skipped)`)
      } catch {
        warnOnce('agent records: the import or catch-up did not finish; it is tried again later')
      } finally {
        syncing = false
      }
    },
  }
}
