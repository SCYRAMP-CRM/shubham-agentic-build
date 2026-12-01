import { AGENT_RECORDS_WORDS, agentIdOf, chatsLine, sourceWords, type AgentRecord, type AgentRecordsAnswer } from './agent-records.ts'
import type { NamedAgent } from './named-agents.ts'

// TRIAD memory step 2, part B (Shubham: "ive put the password nwo move forward"): the OVERVIEW tab of an open agent on "Agents (Shubham)" shows the agent's real facts: name, template, status, created, chats, and where they
// were read from. This is the pure part: from the agent the page already has (the old list's row: its id, name and when it was added), and what the Server's records route answered (shared/agent-records.ts), it says WHAT is
// shown and in what words. No network, no store, no clock: the screen (src/pages/AgentOverview.tsx) draws it, the store (src/pages/use-agent-records.ts) asks for it.
// Nothing here changes how the old list works: it keeps answering from the file (GET /agentic/named-agents) and is what the page's left side shows.

/** What the page's store of the Server's records holds: nothing yet, the last answer, or why the last ask failed (the last answer stays while it asks again and when it fails). */
export interface RecordsView {
  status: 'loading' | 'ready' | 'failed'
  answer: AgentRecordsAnswer | null
  /** The sentence of a failed ask (the Server's own fixed sentence, or the page's). */
  error: string | null
}

export type OverviewRowId = 'name' | 'template' | 'status' | 'created' | 'chats' | 'source'

/**
 * One fact. `tone` is how it is drawn: 'plain' (a fact), 'muted' (a fact that is not known yet, said plainly), 'warning' (a fact that tells the person the old file answered), 'positive' (an agent that is working)
 * and 'inactive' (an agent that is switched off); the words carry the meaning too, so no tone is the only thing that says it.
 */
export interface OverviewRow {
  id: OverviewRowId
  label: string
  value: string
  tone: 'plain' | 'muted' | 'warning' | 'positive' | 'inactive'
  /** The ISO time of a 'created' row, for the page's <time>. */
  iso?: string
}

export interface OverviewModel {
  /** 'full': the agent's record is shown whole. 'partial': only what the old list has (its name and when it was added) while the rest is read, or cannot be. */
  kind: 'full' | 'partial'
  rows: OverviewRow[]
  /** The sentence above the facts, or null: 'loading', a failed ask, or that the record is not there yet. Its `tone` says how the page draws it. */
  message: { text: string; tone: 'loading' | 'problem' } | null
  /** A failed ask may be tried again. */
  retry: boolean
}

export const OVERVIEW_LABELS: Record<OverviewRowId, string> = { name: 'Name', template: 'Template', status: 'Status', created: 'Created', chats: 'Chats', source: 'Source' }

export const OVERVIEW_WORDS = {
  loading: 'Loading the details…',
  /** An agent from the old file has no template (the file has no such idea). */
  noTemplate: 'No template yet',
  active: 'Active',
  disabled: 'Disabled',
  /** The records were read but this agent is not among them (the import has not caught up, or the agent is newer than the answer). */
  notThere: 'The other details of this agent are not available yet.',
  unreadable: 'The details could not be read.',
} as const

export interface DateOptions {
  /** A BCP 47 tag; the page leaves it out and the browser's own is used. */
  locale?: string
  /** An IANA zone; the page leaves it out and the device's own is used. */
  timeZone?: string
}

/**
 * "1 Dec 2026, 15:28": the day, the month in letters (so no reader has to guess day and month), the year and the time, in the device's own zone. null for a time that is not one (the row is then left out rather than
 * showing "Invalid Date").
 */
export function createdWords(iso: string, o: DateOptions = {}): string | null {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  try {
    return new Intl.DateTimeFormat(o.locale, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: o.timeZone }).format(t)
  } catch {
    return null
  }
}

/** The record of this agent in the Server's answer (its typed id is the old list's id behind "agent:"), or null. */
export function recordOf(agent: NamedAgent, answer: AgentRecordsAnswer | null): AgentRecord | null {
  return answer?.agents.find(r => r.id === agentIdOf(agent.id)) ?? null
}

function createdRow(iso: string, o: DateOptions): OverviewRow | null {
  const words = createdWords(iso, o)
  return words === null ? null : { id: 'created', label: OVERVIEW_LABELS.created, value: words, tone: 'plain', iso: new Date(iso).toISOString() }
}

/** What the Overview shows for an agent: the whole record, or the old list's own facts while the rest is read or when it cannot be. */
export function overviewModel(agent: NamedAgent, view: RecordsView, o: DateOptions = {}): OverviewModel {
  const record = recordOf(agent, view.answer)
  if (record && view.answer) {
    const rows: OverviewRow[] = [
      { id: 'name', label: OVERVIEW_LABELS.name, value: record.name, tone: 'plain' },
      record.template
        ? { id: 'template', label: OVERVIEW_LABELS.template, value: record.template.name, tone: 'plain' }
        : { id: 'template', label: OVERVIEW_LABELS.template, value: OVERVIEW_WORDS.noTemplate, tone: 'muted' },
      record.status === 'active'
        ? { id: 'status', label: OVERVIEW_LABELS.status, value: OVERVIEW_WORDS.active, tone: 'positive' }
        : { id: 'status', label: OVERVIEW_LABELS.status, value: OVERVIEW_WORDS.disabled, tone: 'inactive' },
    ]
    const created = createdRow(record.createdAt, o)
    if (created) rows.push(created)
    // Chats are linked to agents in the next step: until the Server says so, a count of 0 would read as "this agent has no chats", which is not known. Say it plainly instead.
    rows.push(
      view.answer.chatsLinked
        ? { id: 'chats', label: OVERVIEW_LABELS.chats, value: chatsLine(record.chats), tone: 'plain' }
        : { id: 'chats', label: OVERVIEW_LABELS.chats, value: AGENT_RECORDS_WORDS.chatsNotLinked, tone: 'muted' },
    )
    rows.push({ id: 'source', label: OVERVIEW_LABELS.source, value: sourceWords(view.answer.source), tone: view.answer.source === 'file' ? 'warning' : 'muted' })
    // The last answer stays on screen when a later ask fails: say that it failed, and let it be tried again.
    return view.status === 'failed'
      ? { kind: 'full', rows, message: { text: view.error ?? OVERVIEW_WORDS.unreadable, tone: 'problem' }, retry: true }
      : { kind: 'full', rows, message: null, retry: false }
  }
  // No record to show: what the old list has (its name and when it was added), and the reason the rest is missing.
  const rows: OverviewRow[] = [{ id: 'name', label: OVERVIEW_LABELS.name, value: agent.name, tone: 'plain' }]
  const created = createdRow(agent.addedAt, o)
  if (created) rows.push(created)
  if (view.status === 'loading') return { kind: 'partial', rows, message: { text: OVERVIEW_WORDS.loading, tone: 'loading' }, retry: false }
  if (view.status === 'failed') return { kind: 'partial', rows, message: { text: view.error ?? OVERVIEW_WORDS.unreadable, tone: 'problem' }, retry: true }
  return { kind: 'partial', rows, message: { text: OVERVIEW_WORDS.notThere, tone: 'problem' }, retry: false }
}
