import { NAME_MAX, cleanDisplay, type NamedAgent } from './named-agents.ts'

// TRIAD memory step 2 (the real agent record, "the Overview tab"): what the Server tells the Agents (Shubham) page about an agent, and the words the page shows. Pure: no network, no file. The Server's side is
// agent/agentic/agent-records.ts (the route GET /agentic/agent-records and the Add Agent answer of POST /agentic/named-agents) over agent/appdb/agents.ts (the tables); the page's side is the Overview tab.
// The old list (GET /agentic/named-agents, F-374) is unchanged and keeps answering exactly what it did.

/** Where the facts came from: the app database, or the old file (named-agents.json) when the database is not ready. */
export type AgentSource = 'database' | 'file'

/** Why the old file answered (null when the database did). Only these: a fixed set, never a driver's words. */
export type AgentFileWhy = 'not-ready' | 'off'

/** An agent is an instance of a template (decision 20): the template's id (template:<slug>) and its name. */
export interface AgentTemplateRef {
  id: string
  name: string
}

/**
 * How many chats are linked to the agent: ALL of them, running or stopped (`total`), and how many of those are running now (`running`: live on the hub, whether working, asking a question or idle; one that is
 * stopped or no longer there is not). A chat is linked by an owner's act (step 3); `running` is the hub's live state at the time of the request and is never stored.
 */
export interface AgentChatCount {
  total: number
  running: number
}

export interface AgentRecord {
  /** agent:<uuid>: the typed permanent id (the old file's bare uuid, behind "agent:"). */
  id: string
  name: string
  /** null: no template known (an agent from the old file, shown while the database is not ready). */
  template: AgentTemplateRef | null
  status: 'active' | 'disabled'
  /** An ISO time. */
  createdAt: string
  chats: AgentChatCount
}

export interface AgentRecordsAnswer {
  source: AgentSource
  /** null when `source` is 'database'. */
  fileWhy: AgentFileWhy | null
  /** Step 3: true when the answer comes from the app database (chats are linked to agents there, by an owner's act, and `chats` of each agent is the real count); false when the old file answered (it knows no chats). */
  chatsLinked: boolean
  /** In the order they were added. */
  agents: AgentRecord[]
}

/** Where an added agent was saved (the answer of POST /agentic/named-agents carries it as `saved`). */
export type AgentSaved = 'database' | 'file'
export interface AddAgentAnswer {
  /** The same agent the old route always answered with. */
  agent: NamedAgent
  saved: AgentSaved
}

export const AGENT_RECORDS_WORDS = {
  /** The line under the Overview when the old file answered. */
  fromFile: 'from the file (database not ready)',
  fromDatabase: 'from the app database',
  /** In place of the chat count while the old file answers (chats are linked in the app database). */
  chatsNotLinked: 'chats are linked when the app database is ready',
  /** The line in the Add Agent dialog: which one it used. */
  savedDatabase: 'Saved in the app database (and in the old file too).',
  savedFile: 'Saved in the old file only: the app database is not ready.',
} as const

/** The dialog's one plain line for where an agent was saved. */
export const savedWords = (saved: AgentSaved): string => (saved === 'database' ? AGENT_RECORDS_WORDS.savedDatabase : AGENT_RECORDS_WORDS.savedFile)
/** The line the Overview shows under the list for where its facts came from. */
export const sourceWords = (source: AgentSource): string => (source === 'database' ? AGENT_RECORDS_WORDS.fromDatabase : AGENT_RECORDS_WORDS.fromFile)

/** "N chats (M running)", as the Overview writes it ("1 chat (1 running)", "0 chats (0 running)"). */
export function chatsLine(c: AgentChatCount): string {
  return `${c.total} ${c.total === 1 ? 'chat' : 'chats'} (${c.running} running)`
}

/** The typed permanent id of an agent of the old file: its uuid behind "agent:". */
export const agentIdOf = (uuid: string): string => `agent:${uuid}`

const ID_RE = /^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const TEMPLATE_RE = /^template:[a-z0-9][a-z0-9-]{0,39}$/
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? v : null)

/**
 * What the page makes of the Server's answer: the answer as the page may use it, or null when it is not one (the page then shows the old list and says so). Names and template names are cleaned to be drawn (the same
 * rule the other pages use for somebody else's words), an entry that is not an agent is left out, nothing else of the answer is kept.
 */
export function readAgentRecordsAnswer(raw: unknown): AgentRecordsAnswer | null {
  if (!isObject(raw) || !Array.isArray(raw.agents)) return null
  const source = raw.source
  if (source !== 'database' && source !== 'file') return null
  const fileWhy = raw.fileWhy === 'not-ready' || raw.fileWhy === 'off' ? raw.fileWhy : null
  const agents: AgentRecord[] = []
  for (const item of raw.agents) {
    if (!isObject(item) || typeof item.id !== 'string' || !ID_RE.test(item.id)) continue
    const name = cleanDisplay(item.name, NAME_MAX)
    if (name === '') continue
    const t = item.template
    const template = isObject(t) && typeof t.id === 'string' && TEMPLATE_RE.test(t.id) && cleanDisplay(t.name, 60) !== '' ? { id: t.id, name: cleanDisplay(t.name, 60) } : null
    const status = item.status === 'disabled' ? 'disabled' : item.status === 'active' ? 'active' : null
    if (status === null) continue
    const at = typeof item.createdAt === 'string' && !Number.isNaN(Date.parse(item.createdAt)) ? new Date(item.createdAt).toISOString() : null
    if (at === null) continue
    const c = isObject(item.chats) ? item.chats : null
    const total = c ? count(c.total) : null
    const running = c ? count(c.running) : null
    if (total === null || running === null || running > total) continue
    agents.push({ id: item.id, name, template, status, createdAt: at, chats: { total, running } })
  }
  return { source, fileWhy: source === 'database' ? null : (fileWhy ?? 'not-ready'), chatsLinked: raw.chatsLinked === true, agents }
}

/** The answer of POST /agentic/named-agents as the dialog may use it: the agent, and where it was saved ('file' when an older Server did not say). */
export function readAddAnswer(raw: unknown): AddAgentAnswer | null {
  if (!isObject(raw) || !isObject(raw.agent)) return null
  const a = raw.agent
  if (typeof a.id !== 'string' || typeof a.name !== 'string' || typeof a.addedAt !== 'string') return null
  return { agent: { id: a.id, name: a.name, addedAt: a.addedAt }, saved: raw.saved === 'database' ? 'database' : 'file' }
}
