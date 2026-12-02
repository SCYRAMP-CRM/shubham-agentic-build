import { AGENT_ASK_ERRORS, ownAssistantId, ownAssistantName, ownerOfAssistantId, type AgentAskAnswer, type AgentAskErrorCode, type AskAgent, type AskChoicesAnswer, type AskLinkAnswer } from '../../shared/agent-ask.ts'
import { apiError } from '../api.ts'
import type { Logger } from '../log.ts'
import { readable, type Asker, type Audience, type Rules } from '../appdb/access.ts'
import { ensureOwnAssistantRow, listAgentRows, type AgentDbRow } from '../appdb/agents.ts'
import { linkChat } from '../appdb/chat-links.ts'
import { isChatId, isHumanId } from '../appdb/ids.ts'
import type { AppDbService } from '../appdb/service.ts'
import type { AgentAskSetting } from './agent-ask-settings.ts'
import { AGENT_RECORD_AUDIENCE, humanAsker, usableSql, type Sql } from './agent-records.ts'

// TRIAD memory step 4 (every new chat first asks for an agent, F-396): what the hub does when a PERSON makes a chat by hand. Four things, and nothing else:
//   - choices(person): the agents THIS person may pick, the person's own Assistant first. What a person may read is decided by the ONE access function (appdb/access.ts): an owner reads every agent, anybody else reads
//     their own Assistant and nothing of anyone's. A read writes nothing: an Assistant that does not exist yet is listed as it will be made.
//   - resolve(person, choice): BEFORE the chat is made. `null` (none chosen) is the person's own Assistant. The own Assistant is made here the first time it is needed (agents.ts: one row per person, under the lock of the
//     agent record). An agent the person may not read is "no such agent" (the same answer as one that is not there: nobody learns what exists); a switched-off agent takes no new chat. A database that is not ready is
//     NOT a refusal: the chat is made anyway and is "not linked yet".
//   - attach(resolved, chat): AFTER the chat is made: the link row (chat-links.ts, still the only writer of the link table). It never throws: if the link cannot be written the chat still exists and the answer says so
//     ("not linked yet", with the chat's id to retry with); a link is never left to a chat that does not exist (the chat is made first).
//   - linkExisting(person, choice, chat): the retry, and any later link of one's OWN chat to an agent one may read (never a move: a chat that has an agent keeps it, an owner changes it from the agent's Chats tab).
// once(person, requestId, run): a double tap with the same request id is ONE create (the second waits for the first and gets its answer; a failed one may be tried again).
// The caller (agentic/index.ts) has already refused a chat's key and every caller who is not a signed-in person, and has found the chat. Logs say ids, never a name or the database's words.

export interface AskPerson {
  id: string
  name?: string
  username?: string
}
/** The chat that was made: chat:<its floor agent's id> and the floor's name now (what the link keeps). */
export interface AskChat {
  chat: string
  floorName: string
}
export type Resolved =
  | { ok: true; agent: { id: string; name: string }; own: boolean; asker: Asker; sql: Sql }
  | { ok: false; why: AgentAskErrorCode; own: boolean }

export interface AgentAskOptions {
  appDb: () => AppDbService | null
  rules: () => Rules
  setting: AgentAskSetting
  now?: () => number
  log?: Pick<Logger, 'info' | 'warn'>
}

export interface AgentAsk {
  enabled(): boolean
  choices(person: AskPerson): Promise<AskChoicesAnswer>
  resolve(person: AskPerson, choice: string | null): Promise<Resolved>
  attach(resolved: Resolved, chat: AskChat): Promise<AgentAskAnswer>
  linkExisting(person: AskPerson, choice: string | null, chat: AskChat): Promise<AskLinkAnswer>
  once<T>(personId: string, requestId: string, run: () => Promise<T>): Promise<T>
  /** The owner's switch: exactly { enabled: boolean }. */
  setEnabled(raw: unknown): { enabled: boolean }
}

export const askError = (code: AgentAskErrorCode) => Object.assign(apiError(AGENT_ASK_ERRORS[code][0], AGENT_ASK_ERRORS[code][1]), { code })
const hasStatus = (e: unknown): boolean => typeof e === 'object' && e !== null && typeof (e as { status?: unknown }).status === 'number'

/** Who may read an agent's record: the owners; and, for a person's own Assistant, that person too. */
export function audienceOf(agentId: string): Audience {
  const person = ownerOfAssistantId(agentId)
  if (person !== null && isHumanId(`human:${person}`)) return { owners: true, humans: [`human:${person}`] }
  return AGENT_RECORD_AUDIENCE
}

const ONCE_TTL_MS = 10 * 60_000
const ONCE_MAX = 500

export function createAgentAsk(o: AgentAskOptions): AgentAsk {
  const now = o.now ?? Date.now
  const inflight = new Map<string, { at: number; run: Promise<unknown> }>()

  const readableRow = (asker: Asker, row: AgentDbRow): boolean => readable(asker, [{ row, ownerId: row.id, audience: audienceOf(row.id) }], o.rules()).rows.length === 1

  async function resolve(person: AskPerson, choice: string | null): Promise<Resolved> {
    const asker = humanAsker(person.id)
    if (!asker) throw askError('agent-ask-person')
    const ownId = ownAssistantId(person.id)
    const wantId = choice ?? ownId
    const own = wantId === ownId
    // A write may follow (the own Assistant is made, a link is written): the database is asked fresh.
    const sql = await usableSql(o.appDb(), true)
    if (!sql) return { ok: false, why: 'agent-ask-db', own }
    let row: AgentDbRow | undefined
    try {
      if (own) {
        const made = await ensureOwnAssistantRow(sql, { id: ownId, name: ownAssistantName(person) })
        row = made.agent
        if (made.created) o.log?.info(`agent records: the own Assistant of human:${person.id.toLowerCase()} was made (${ownId})`)
      } else {
        row = (await listAgentRows(sql)).find(r => r.id === wantId)
      }
    } catch (e) {
      if (hasStatus(e)) throw e
      o.log?.warn('agent records: the app database did not answer the choice of an agent')
      return { ok: false, why: 'agent-ask-db', own }
    }
    if (!row || !readableRow(asker, row)) throw askError('agent-ask-no-agent')
    if (row.status !== 'active') throw askError('agent-ask-disabled')
    return { ok: true, agent: { id: row.id, name: row.name }, own, asker, sql }
  }

  const refusalOf = (why: 'no-agent' | 'disabled' | 'linked-elsewhere' | 'has-turns'): AgentAskErrorCode =>
    why === 'no-agent' ? 'agent-ask-no-agent' : why === 'disabled' ? 'agent-ask-disabled' : why === 'has-turns' ? 'agent-ask-has-turns' : 'agent-ask-linked-elsewhere'

  /** The link itself: a refusal comes back as a code, a database failure as 'agent-ask-db'. Never throws. */
  async function link(r: Extract<Resolved, { ok: true }>, chat: AskChat): Promise<{ ok: true; already: boolean } | { ok: false; why: AgentAskErrorCode }> {
    if (!isChatId(chat.chat)) return { ok: false, why: 'agent-ask-no-chat' }
    try {
      const done = await linkChat(r.sql, { agentId: r.agent.id, chatId: chat.chat, floor: chat.floorName.trim().slice(0, 128) || null, move: false })
      if (!done.ok) return { ok: false, why: refusalOf(done.why) }
      if (!done.already) o.log?.info(`agent records: ${chat.chat} linked to ${r.agent.id} when it was made, for ${r.asker.kind === 'human' ? r.asker.id : 'a run'}`)
      return { ok: true, already: done.already }
    } catch {
      o.log?.warn('agent records: the app database did not take the link of a new chat')
      return { ok: false, why: 'agent-ask-db' }
    }
  }

  return {
    enabled: () => o.setting.enabled(),

    async choices(person) {
      const enabled = o.setting.enabled()
      const settingReadable = !o.setting.unreadable()
      const asker = humanAsker(person.id)
      const ownId = ownAssistantId(person.id)
      const ownName = ownAssistantName(person)
      const base = { enabled, settingReadable }
      if (!asker) throw askError('agent-ask-person')
      // A switched-off feature asks the database nothing.
      if (!enabled) return { ...base, source: o.appDb() ? 'database' : 'file', ready: false, own: null, agents: [] }
      const sql = await usableSql(o.appDb(), false)
      if (!sql) return { ...base, source: 'file', ready: false, own: { id: ownId, name: ownName, exists: false }, agents: [] }
      let rows: AgentDbRow[]
      try {
        rows = await listAgentRows(sql)
      } catch {
        o.log?.warn('agent records: the app database did not answer the list of agents to choose from')
        return { ...base, source: 'file', ready: false, own: { id: ownId, name: ownName, exists: false }, agents: [] }
      }
      const mine = rows.find(r => r.id === ownId)
      // The person's own Assistant first; an Assistant not made yet is listed as it will be (a read writes nothing).
      const entries: AgentDbRow[] = [mine ?? { id: ownId, name: ownName, templateId: null, templateName: null, status: 'active', createdAt: new Date(now()).toISOString(), chatsTotal: 0 }, ...rows.filter(r => r.id !== ownId)]
      // The ONE access function decides what this person may choose.
      const seen = readable(asker, entries.map(row => ({ row, ownerId: row.id, audience: audienceOf(row.id) })), o.rules())
      const agents: AskAgent[] = seen.rows
        .filter(x => x.row.status === 'active')
        .map(x => ({ id: x.row.id, name: x.row.name, own: x.row.id === ownId, template: x.row.templateId && x.row.templateName ? { id: x.row.templateId, name: x.row.templateName } : null }))
      return { ...base, source: 'database', ready: true, own: { id: ownId, name: mine?.name ?? ownName, exists: mine !== undefined }, agents }
    },

    resolve,

    async attach(r, chat) {
      if (!r.ok) return { state: 'not-linked', agent: null, own: r.own, chat: chat.chat, why: r.why }
      const done = await link(r, chat)
      return done.ok
        ? { state: 'linked', agent: r.agent, own: r.own, chat: chat.chat, why: null }
        : { state: 'not-linked', agent: r.agent, own: r.own, chat: chat.chat, why: done.why }
    },

    async linkExisting(person, choice, chat) {
      const r = await resolve(person, choice)
      // An explicit act: a database that is not ready is told as it is (nothing changed).
      if (!r.ok) throw askError(r.why)
      const done = await link(r, chat)
      if (!done.ok) throw askError(done.why)
      return { agentAsk: { state: 'linked', agent: r.agent, own: r.own, chat: chat.chat, why: null }, already: done.already }
    },

    once<T>(personId: string, requestId: string, run: () => Promise<T>): Promise<T> {
      const t = now()
      for (const [k, v] of inflight) if (t - v.at > ONCE_TTL_MS) inflight.delete(k)
      const key = `${personId.toLowerCase()}|${requestId}`
      const have = inflight.get(key)
      if (have) return have.run as Promise<T>
      while (inflight.size >= ONCE_MAX) inflight.delete(inflight.keys().next().value!)
      const p = run()
      inflight.set(key, { at: t, run: p })
      // A create that failed may be tried again with the same request id.
      p.catch(() => {
        if (inflight.get(key)?.run === p) inflight.delete(key)
      })
      return p
    },

    setEnabled(raw) {
      const before = o.setting.enabled()
      const after = o.setting.set(raw).askForAgent
      if (after !== before) o.log?.info(`ask for an agent when starting a chat: ${after ? 'on' : 'off'}`)
      return { enabled: after }
    },
  }
}
