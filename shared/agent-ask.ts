import { NAME_MAX, cleanDisplay } from './named-agents.ts'
import type { AgentSource, AgentTemplateRef } from './agent-records.ts'

// TRIAD memory step 4 (every new chat first asks for an agent, F-396): what a PERSON starting a new chat sends and is told, and the words. Pure: no network, no file. The Server's side is agent/agentic/agent-ask.ts (the
// routes under /agentic/agent-records/ask...) over agent/appdb/agents.ts (the person's own Assistant, made once) and agent/appdb/chat-links.ts (the link, written when the chat is made); the page's side is the "Which agent?" step.
// A "flow" is the four routes where a person makes a chat by hand (agent/agentic: POST /floors, POST /floors/:id/agents, POST /floors/:id/agents/copy, POST /floors/:id/import). Each takes ONE optional key in its body,
// `ask`: { agent, requestId }. Key absent = today's behaviour exactly. Key present and the setting ON: the hub resolves the agent FIRST (an agent the person may not read refuses before a chat is made), makes the chat as
// today, then links it, and adds `agentAsk` to its answer. `agent: null` means "none chosen": the person's own Assistant.

export const ASK_KEY = 'ask'
export const OWN_ASSISTANT_PREFIX = 'agent:assistant-'

/** The typed id of a person's own Assistant as an AGENT RECORD: the CRM person's id (lower case) behind agent:assistant-. The same person always gets the same id, which is what makes "made once" safe. */
export const ownAssistantId = (personId: string): string => `${OWN_ASSISTANT_PREFIX}${String(personId).toLowerCase()}`
/** The CRM person id an own-Assistant record id was made from (null: it is not one). */
export const ownerOfAssistantId = (agentId: string): string | null => (agentId.startsWith(OWN_ASSISTANT_PREFIX) && agentId.length > OWN_ASSISTANT_PREFIX.length ? agentId.slice(OWN_ASSISTANT_PREFIX.length) : null)

/** "<name> Assistant": the person's name cleaned to be drawn (at most 40 characters), else their username, else just "My". */
export function ownAssistantName(person: { name?: unknown; username?: unknown }): string {
  const who = cleanDisplay(person.name, 40) || cleanDisplay(person.username, 40)
  return `${who || 'My'} Assistant`
}

export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const AGENT_ID_RE = /^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const CHAT_ID_RE = /^chat:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** What the "Which agent?" step sends with a create: the agent chosen (null: none, so the person's own Assistant) and one request id per confirmation (a double tap makes ONE chat). */
export interface AskRequest {
  agent: string | null
  requestId: string
}

export type AskParse =
  | { present: false }
  | { present: true; ok: false }
  | { present: true; ok: true; ask: AskRequest; rest: Record<string, unknown> }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The `ask` key of a create's body: absent; present and not well formed (exactly the two keys, an agent id or null, a request id); or present and good, with the body as it was before the key was added (`rest`). */
export function parseAsk(body: unknown): AskParse {
  if (!isObject(body) || !Object.hasOwn(body, ASK_KEY)) return { present: false }
  const raw = body[ASK_KEY]
  if (!isObject(raw)) return { present: true, ok: false }
  const keys = Object.keys(raw)
  if (keys.length !== 2 || !keys.includes('agent') || !keys.includes('requestId')) return { present: true, ok: false }
  if (!(raw.agent === null || (typeof raw.agent === 'string' && AGENT_ID_RE.test(raw.agent)))) return { present: true, ok: false }
  if (typeof raw.requestId !== 'string' || !REQUEST_ID_RE.test(raw.requestId)) return { present: true, ok: false }
  const rest: Record<string, unknown> = { ...body }
  delete rest[ASK_KEY]
  return { present: true, ok: true, ask: { agent: raw.agent, requestId: raw.requestId }, rest }
}

/** One agent the person may choose. */
export interface AskAgent {
  id: string
  name: string
  /** The person's own Assistant (listed first, and the one that is preselected). */
  own: boolean
  template: AgentTemplateRef | null
}

/** GET /agentic/agent-records/ask: what the "Which agent?" step shows THIS person. */
export interface AskChoicesAnswer {
  /** Always true since order o0a22: the step is compulsory on the Agentic Platform (Shubham) page and there is no switch for it. Kept in the answer so that an older page, which shows the step only when this is true, keeps working. */
  enabled: boolean
  /** Always true since order o0a22 (there is no saved choice to read). Kept for the same reason. */
  settingReadable: boolean
  source: AgentSource
  /** The app database can take a link now. false: a chat made now is "not linked yet" (the step may say so); `agents` is then empty. */
  ready: boolean
  /** The person's own Assistant, as it is or will be made (the first time it is needed); `exists` false until then. */
  own: { id: string; name: string; exists: boolean } | null
  /** Every agent this person may choose (the one access function decides: an owner reads all, anybody else their own Assistant and what it lets them), own Assistant first. */
  agents: AskAgent[]
}

export type AskState = 'linked' | 'not-linked' | 'off' | 'existing'

/** What a create answers when its body had the `ask` key (added beside the answer it always gave). */
export interface AgentAskAnswer {
  state: AskState
  /** The agent the chat is an instance of (null when off / existing / the agent could not be resolved). */
  agent: { id: string; name: string } | null
  /** It is the person's own Assistant (chosen by default or on purpose). */
  own: boolean
  /** chat:<id> of the chat that was made, to retry the link with (null when none was made). */
  chat: string | null
  /** Why it is "not linked yet" (an AGENT_ASK_ERRORS code), else null. */
  why: AgentAskErrorCode | null
}

/** POST /agentic/agent-records/ask/link { chat, agent? } (the retry of a link that did not happen): the same answer, and whether it was linked already. */
export interface AskLinkAnswer {
  agentAsk: AgentAskAnswer
  already: boolean
}

export const AGENT_ASK_ERRORS = {
  'agent-ask-body': [400, 'Send the agent (or none) and a request id, and nothing else.'],
  'agent-ask-id': [400, 'That is not an agent or a chat of this app.'],
  'agent-ask-person': [403, 'Sign in to choose an agent.'],
  'agent-ask-no-agent': [404, 'There is no such agent for you.'],
  'agent-ask-no-chat': [404, 'That chat is not yours, or not on this Server any more.'],
  'agent-ask-disabled': [409, 'That agent is switched off and takes no new chat.'],
  'agent-ask-linked-elsewhere': [409, 'That chat already has an agent. An owner changes it from the agent\'s Chats tab.'],
  'agent-ask-has-turns': [409, 'That chat has remembered turns, so it stays with its agent.'],
  'agent-ask-db': [503, 'The app database is not ready, so the chat has no agent yet.'],
  // Order o0a22 (the agent is compulsory on the Agentic Platform (Shubham) page): a create on a floor made there that carries no `ask` is refused, before anything is made.
  'agent-required': [400, 'Choose an agent first: a chat on the Agentic Platform (Shubham) page always has one.'],
} as const
export type AgentAskErrorCode = keyof typeof AGENT_ASK_ERRORS

export const AGENT_ASK_WORDS = {
  /** The step's heading and the one line that says what the choice means. */
  title: 'Which agent?',
  means: 'The chat becomes an instance of this agent: it is listed under the agent, and what it learns is kept for it.',
  ownLine: (name: string) => `Your own Assistant: ${name}`,
  /** When the person does not choose, this is what happens. */
  byDefault: 'If you choose none, the chat goes to your own Assistant.',
  linked: 'The chat is an instance of this agent.',
  notLinked: 'The chat was made, but it has no agent yet. Link it again.',
  retry: 'Link it again',
} as const

/** The line to show for what a create answered (empty for off / existing: nothing to say). */
export function askWords(a: Pick<AgentAskAnswer, 'state' | 'agent' | 'why'>): string {
  if (a.state === 'linked') return a.agent ? `${AGENT_ASK_WORDS.linked} (${a.agent.name})` : AGENT_ASK_WORDS.linked
  if (a.state === 'not-linked') return a.why === 'agent-ask-db' ? AGENT_ASK_ERRORS['agent-ask-db'][1] : AGENT_ASK_WORDS.notLinked
  return ''
}

const STATES: readonly AskState[] = ['linked', 'not-linked', 'off', 'existing']
const textOrNull = (v: unknown, max: number): string | null => {
  const t = cleanDisplay(v, max)
  return t === '' ? null : t
}

/** What the page may use of the answer of a create's `agentAsk`; null when it is not one. */
export function readAgentAskAnswer(raw: unknown): AgentAskAnswer | null {
  if (!isObject(raw)) return null
  const state = STATES.find(s => s === raw.state)
  if (!state) return null
  let agent: AgentAskAnswer['agent'] = null
  if (isObject(raw.agent) && typeof raw.agent.id === 'string' && AGENT_ID_RE.test(raw.agent.id)) {
    const name = textOrNull(raw.agent.name, NAME_MAX)
    if (name) agent = { id: raw.agent.id, name }
  }
  const why = (Object.keys(AGENT_ASK_ERRORS) as AgentAskErrorCode[]).find(c => c === raw.why) ?? null
  return { state, agent, own: raw.own === true, chat: typeof raw.chat === 'string' && CHAT_ID_RE.test(raw.chat) ? raw.chat : null, why }
}

/** What the "Which agent?" step may use of GET .../ask; null when it is not an answer. Names are cleaned to be drawn; the person's own Assistant is first. */
export function readAskChoicesAnswer(raw: unknown): AskChoicesAnswer | null {
  if (!isObject(raw) || !Array.isArray(raw.agents)) return null
  const source: AgentSource | null = raw.source === 'database' || raw.source === 'file' ? raw.source : null
  if (!source) return null
  let own: AskChoicesAnswer['own'] = null
  if (isObject(raw.own) && typeof raw.own.id === 'string' && AGENT_ID_RE.test(raw.own.id)) {
    const name = textOrNull(raw.own.name, NAME_MAX)
    if (name) own = { id: raw.own.id, name, exists: raw.own.exists === true }
  }
  const agents: AskAgent[] = []
  const seen = new Set<string>()
  for (const item of raw.agents) {
    if (!isObject(item) || typeof item.id !== 'string' || !AGENT_ID_RE.test(item.id) || seen.has(item.id)) continue
    const name = textOrNull(item.name, NAME_MAX)
    if (!name) continue
    seen.add(item.id)
    const t = item.template
    const template = isObject(t) && typeof t.id === 'string' && /^template:[a-z0-9][a-z0-9-]{0,39}$/.test(t.id) && textOrNull(t.name, 60) ? { id: t.id, name: textOrNull(t.name, 60)! } : null
    agents.push({ id: item.id, name, own: own !== null && item.id === own.id, template })
  }
  // The person's own Assistant first, whatever order the Server sent.
  agents.sort((a, b) => Number(b.own) - Number(a.own))
  return { enabled: raw.enabled === true, settingReadable: raw.settingReadable !== false, source, ready: raw.ready === true, own, agents }
}

export function readAskLinkAnswer(raw: unknown): AskLinkAnswer | null {
  if (!isObject(raw)) return null
  const agentAsk = readAgentAskAnswer(raw.agentAsk)
  return agentAsk ? { agentAsk, already: raw.already === true } : null
}
