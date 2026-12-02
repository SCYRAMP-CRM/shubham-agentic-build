import { NAME_MAX, cleanDisplay } from './named-agents.ts'
import type { AgentSource } from './agent-records.ts'

// TRIAD memory step 3 (the chats view): what the Server tells the Agents (Shubham) page about the chats of one agent, and the words the page shows. Pure: no network, no file. The Server's side is
// agent/agentic/agent-records.ts (the routes under /agentic/agent-records/...) over agent/appdb/chat-links.ts (the link table); the page's side is the Chats tab and the Overview's chat count.
// A chat is linked to an agent by an OWNER'S act, one chat at a time (no bulk mapping, nothing links itself), one agent per chat, and can be changed. The chats of one agent may sit on different floors and PCs.
// What the Server stores of a link is only what is stable (the chat's id, its agent, the floor's name when it was linked, when); a chat's LIVE state is asked from the hub at each request and never stored.

/** What a linked chat is doing now: its terminal's state when it is live ('running' = working, 'question' = waiting for an answer, 'idle'), 'stopped' when it is not running anywhere, 'gone' when the Server no longer has such a chat. */
export type AgentChatState = 'running' | 'question' | 'idle' | 'stopped' | 'gone'

/** A chat is "running" for the Overview's count when it is live: working, asking a question or idle at its prompt (its process is up). 'stopped' and 'gone' are not. */
export const isLiveState = (s: AgentChatState): boolean => s === 'running' || s === 'question' || s === 'idle'

const STATES: readonly AgentChatState[] = ['running', 'question', 'idle', 'stopped', 'gone']

/** One chat linked to the agent. */
export interface LinkedChat {
  /** chat:<the hub's id of the chat> (a floor chat's own id, never its session). */
  id: string
  /** The chat's name now; null when it is gone. */
  name: string | null
  /** The floor's id now; null when the chat is gone. */
  floorId: string | null
  /** The floor's name now; when the chat is gone, the name it had when it was linked (null if unknown). */
  floorName: string | null
  state: AgentChatState
  /** isLiveState(state), for the page's convenience. */
  live: boolean
  /** The PC it runs on, or ran on last (a name); null when not known. */
  pc: string | null
  /** An ISO time: when it last did something, as far as the hub knows; null when not known. */
  lastActivityAt: string | null
  /** An ISO time: when it was linked to this agent. */
  linkedAt: string
}

/** GET /agentic/agent-records/<agent id>/chats: the agent's chats ("where it is used"), each merged with the hub's live state, in the order they were linked. */
export interface AgentChatsAnswer {
  /** 'database' when the app database answered; 'file' when it is not ready (then no chat can be listed or linked: `chats` is empty and `chatsLinked` false). */
  source: AgentSource
  chatsLinked: boolean
  agent: { id: string; name: string }
  chats: LinkedChat[]
}

/** A chat of the hub that is not linked to any agent yet: what the "Link a chat" choice offers. */
export interface LinkableChat {
  id: string
  name: string
  state: AgentChatState
  live: boolean
  pc: string | null
  lastActivityAt: string | null
}
export interface LinkableFloor {
  id: string
  name: string
  chats: LinkableChat[]
}
/** GET /agentic/agent-records/linkable-chats: the chats of every floor that are linked to no agent, grouped by floor (a floor with none left is left out). */
export interface LinkableChatsAnswer {
  source: AgentSource
  chatsLinked: boolean
  floors: LinkableFloor[]
}

/** POST /agentic/agent-records/<agent id>/chats/link { chat, move? } */
export interface LinkAnswer {
  chat: LinkedChat
  /** It was linked to another agent and has been moved to this one (only when the request said `move: true`). */
  moved: boolean
  /** It was linked to this agent already: nothing changed. */
  already: boolean
}
/** POST /agentic/agent-records/<agent id>/chats/unlink { chat } */
export interface UnlinkAnswer {
  unlinked: true
  chat: string
}

export const AGENT_CHATS_WORDS = {
  /** The empty state of the Chats tab. */
  none: 'No chats linked yet',
  link: 'Link a chat',
  unlink: 'Unlink',
  /** The empty state of the "Link a chat" choice. */
  nothingToLink: 'No chats left to link',
  /** When the app database is not ready: nothing can be linked, and the tab says so. */
  notReady: 'The app database is not ready, so chats cannot be linked now.',
  linked: 'Linked.',
  moved: 'Moved to this agent.',
  already: 'Already linked to this agent.',
  unlinked: 'Unlinked.',
} as const

export const AGENT_CHAT_STATE_WORDS: Record<AgentChatState, string> = {
  running: 'running',
  question: 'asking a question',
  idle: 'idle',
  stopped: 'stopped',
  gone: 'not on this Server',
}
export const chatStateWords = (s: AgentChatState): string => AGENT_CHAT_STATE_WORDS[s]

/** The refusals of the link routes: code -> [status, the fixed sentence the page shows]. A sentence never repeats a name. */
export const AGENT_CHATS_ERRORS = {
  'agent-chats-body': [400, 'Send the chat, and nothing else.'],
  'agent-chats-id': [400, 'That is not an agent or a chat of this app.'],
  'agent-chats-no-agent': [404, 'There is no such agent.'],
  'agent-chats-no-chat': [404, 'That chat is not on this Server any more.'],
  'agent-chats-not-linked': [404, 'That chat is not linked to this agent.'],
  'agent-chats-linked-elsewhere': [409, 'That chat is linked to another agent. Unlink it there first, or move it.'],
  'agent-chats-has-turns': [409, 'That chat has remembered turns, so it stays with its agent.'],
  'agent-chats-disabled': [409, 'That agent is switched off and takes no new chat.'],
  'agent-chats-db': [503, 'The app database is not ready, so nothing was changed.'],
} as const
export type AgentChatsErrorCode = keyof typeof AGENT_CHATS_ERRORS

const CHAT_ID_RE = /^chat:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const AGENT_ID_RE = /^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null)
const textOrNull = (v: unknown, max: number): string | null => {
  const t = cleanDisplay(v, max)
  return t === '' ? null : t
}

function readChat(raw: unknown): LinkedChat | null {
  if (!isObject(raw) || typeof raw.id !== 'string' || !CHAT_ID_RE.test(raw.id)) return null
  const state = STATES.find(s => s === raw.state)
  if (!state) return null
  const linkedAt = isoOrNull(raw.linkedAt)
  if (linkedAt === null) return null
  return {
    id: raw.id,
    name: textOrNull(raw.name, NAME_MAX),
    floorId: typeof raw.floorId === 'string' && raw.floorId !== '' && raw.floorId.length <= 128 ? raw.floorId : null,
    floorName: textOrNull(raw.floorName, NAME_MAX),
    state,
    live: isLiveState(state),
    pc: textOrNull(raw.pc, NAME_MAX),
    lastActivityAt: isoOrNull(raw.lastActivityAt),
    linkedAt,
  }
}

const sourceOf = (v: unknown): AgentSource | null => (v === 'database' || v === 'file' ? v : null)

/** What the Chats tab may use of the answer; null when it is not one (the tab then says it could not be read). A chat that is not one is left out; `live` is worked out from `state`, never taken on trust. */
export function readAgentChatsAnswer(raw: unknown): AgentChatsAnswer | null {
  if (!isObject(raw) || !Array.isArray(raw.chats) || !isObject(raw.agent)) return null
  const source = sourceOf(raw.source)
  if (!source || typeof raw.agent.id !== 'string' || !AGENT_ID_RE.test(raw.agent.id)) return null
  const name = cleanDisplay(raw.agent.name, NAME_MAX)
  if (name === '') return null
  const chats: LinkedChat[] = []
  for (const item of raw.chats) {
    const c = readChat(item)
    if (c && !chats.some(x => x.id === c.id)) chats.push(c)
  }
  return { source, chatsLinked: raw.chatsLinked === true, agent: { id: raw.agent.id, name }, chats }
}

/** The same for the list of chats still to be linked. */
export function readLinkableChatsAnswer(raw: unknown): LinkableChatsAnswer | null {
  if (!isObject(raw) || !Array.isArray(raw.floors)) return null
  const source = sourceOf(raw.source)
  if (!source) return null
  const floors: LinkableFloor[] = []
  const seen = new Set<string>()
  for (const f of raw.floors) {
    if (!isObject(f) || typeof f.id !== 'string' || f.id === '' || !Array.isArray(f.chats)) continue
    const name = cleanDisplay(f.name, NAME_MAX)
    if (name === '') continue
    const chats: LinkableChat[] = []
    for (const item of f.chats) {
      if (!isObject(item) || typeof item.id !== 'string' || !CHAT_ID_RE.test(item.id) || seen.has(item.id)) continue
      const state = STATES.find(s => s === item.state && s !== 'gone')
      const chatName = cleanDisplay(item.name, NAME_MAX)
      if (!state || chatName === '') continue
      seen.add(item.id)
      chats.push({ id: item.id, name: chatName, state, live: isLiveState(state), pc: textOrNull(item.pc, NAME_MAX), lastActivityAt: isoOrNull(item.lastActivityAt) })
    }
    if (chats.length > 0) floors.push({ id: f.id, name, chats })
  }
  return { source, chatsLinked: raw.chatsLinked === true, floors }
}

/** The answer of a link, as the Chats tab may use it. */
export function readLinkAnswer(raw: unknown): LinkAnswer | null {
  if (!isObject(raw)) return null
  const chat = readChat(raw.chat)
  return chat ? { chat, moved: raw.moved === true, already: raw.already === true } : null
}

/** The line the Chats tab shows after a link. */
export const linkWords = (a: Pick<LinkAnswer, 'moved' | 'already'>): string => (a.moved ? AGENT_CHATS_WORDS.moved : a.already ? AGENT_CHATS_WORDS.already : AGENT_CHATS_WORDS.linked)
