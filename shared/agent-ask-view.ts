import { AGENT_ASK_ERRORS, AGENT_ASK_WORDS, REQUEST_ID_RE, askWords, type AgentAskAnswer, type AskAgent, type AskChoicesAnswer, type AskRequest } from './agent-ask.ts'
import { foldName } from './named-agents.ts'

// TRIAD memory step 4, part B (F-396, "whenever we start a new chat ... it is mandatory to select an agent"): the "Which agent?" step before a chat is made by hand. The pure part: from what the Server told the page
// (shared/agent-ask.ts: the choices, the answer of a create) it says WHETHER the step is shown, WHAT it shows and in what words, and WHAT is sent when the person confirms. No network, no store, no clock. The screen is
// src/agentic/AskAgent.tsx, the session (one step at a time, one create) is src/agentic/ask-agent-store.ts, the four flows (a new floor, an added chat, an added copy, an imported chat) ask it before their create call.

/** The four places a person makes a chat by hand (agent/agentic CENSUS rows 1 to 4). */
export type AskFlowId = 'new-floor' | 'add-chat' | 'add-copy' | 'import-chat'

/** What the step's confirm button says (the flow's own words) and what it says while the chat is being made. */
export const ASK_FLOW_WORDS: Record<AskFlowId, { confirm: string; busy: string }> = {
  'new-floor': { confirm: 'Create floor', busy: 'Creating…' },
  'add-chat': { confirm: 'Add chat', busy: 'Adding…' },
  'add-copy': { confirm: 'Add copy', busy: 'Adding…' },
  'import-chat': { confirm: 'Import chat', busy: 'Importing…' },
}

export const ASK_VIEW_WORDS = {
  loading: 'Looking for your agents…',
  unreadable: 'Your agents could not be read.',
  /** The failed read: the two ways out. */
  withoutAgent: 'Make it without an agent',
  withoutHelp: 'The chat is made as it was before this step, and has no agent until it is linked.',
  agentLabel: 'Agent',
  changeAgent: 'Change agent',
  searchLabel: 'Search agents',
  searchPlaceholder: 'Search by agent or template',
  listLabel: 'Agents you can choose',
  noMatch: 'No agent matches that.',
  ownTag: 'Your own Assistant',
  cancel: 'Cancel',
  tryAgain: 'Try again',
  close: 'Close',
  linkAgain: AGENT_ASK_WORDS.retry,
  linking: 'Linking…',
  made: 'The chat was made.',
  notLinkedTitle: 'Not linked yet',
  stillNotLinked: 'It is still not linked.',
  linkedTitle: 'Linked',
  noAnswer: 'The chat could not be linked.',
  help: 'Up and Down choose an agent, Enter picks it, Escape closes the list. Type to search.',
} as const

/** What reading the choices came to: the answer, or the status the Server refused with (0: it could not be reached or its answer was not one). */
export type ChoicesRead = { ok: true; answer: AskChoicesAnswer } | { ok: false; status: number }

/**
 * Whether the step is shown. 'skip': the flow goes on exactly as it did before this step (the setting is off, or its saved choice could not be read so the old way is in force; or the Server does not offer the step to
 * this caller: 401 / 403 / 404, an older hub, or a person who may make a chat but has not the Agents feature). 'show': ask. 'failed': the choices could not be read for another reason (nothing reached, a 5xx, an answer that is
 * not one): the step says so, and offers Try again and "make it without an agent" (the old way, said plainly), never a silent skip.
 */
export function askPlan(read: ChoicesRead): 'skip' | 'show' | 'failed' {
  if (read.ok) return read.answer.enabled && read.answer.settingReadable ? 'show' : 'skip'
  return read.status === 401 || read.status === 403 || read.status === 404 ? 'skip' : 'failed'
}

/** One agent as a row of the list. */
export interface AskRow {
  id: string
  name: string
  own: boolean
  template: string | null
  chosen: boolean
}

export interface StepModel {
  /** The agent that is chosen now: `id` null is the person's own Assistant (what is sent as "none"). */
  chosen: { id: string | null; name: string | null; own: boolean }
  /** "Your own Assistant: <name>" for the own one (or just "Your own Assistant" while it has no name), else the agent's name. */
  chosenLine: string
  /** The template of the chosen agent, if known. */
  chosenTemplate: string | null
  /** More than one agent to choose from (an owner); else the choice is shown as a fact, not a select. */
  canPick: boolean
  /** The rows the search leaves, the own Assistant first. */
  rows: AskRow[]
  /** The line under the choice: what happens if none is chosen. */
  byDefault: string
  /** The app database is not ready: the chat can still be made and will have no agent yet. */
  dbLine: string | null
}

const ownOf = (c: AskChoicesAnswer): AskAgent | null => c.agents.find(a => a.own) ?? null

/** What the step shows for these choices, the agent chosen now (null / the own Assistant's id: the own Assistant) and the search. */
export function stepModel(choices: AskChoicesAnswer, chosenId: string | null, query = ''): StepModel {
  const own = ownOf(choices)
  const ownId = choices.own?.id ?? own?.id ?? null
  const pick = chosenId !== null && chosenId !== ownId ? (choices.agents.find(a => a.id === chosenId) ?? null) : null
  const ownName = choices.own?.name ?? own?.name ?? null
  const chosen = pick
    ? { id: pick.id, name: pick.name, own: false }
    : { id: null, name: ownName, own: true }
  const words = foldName(query).split(/\s+/).filter(Boolean)
  const rows: AskRow[] = []
  for (const a of choices.agents) {
    const hay = foldName([a.name, a.template?.name ?? '', a.own ? ASK_VIEW_WORDS.ownTag : ''].join(' '))
    if (!words.every(w => hay.includes(w))) continue
    rows.push({ id: a.id, name: a.name, own: a.own, template: a.template?.name ?? null, chosen: pick ? a.id === pick.id : a.own })
  }
  return {
    chosen,
    chosenLine: chosen.own ? (chosen.name ? AGENT_ASK_WORDS.ownLine(chosen.name) : ASK_VIEW_WORDS.ownTag) : (chosen.name ?? ''),
    chosenTemplate: pick?.template?.name ?? (chosen.own ? (own?.template?.name ?? null) : null),
    canPick: choices.agents.length > 1,
    rows,
    byDefault: AGENT_ASK_WORDS.byDefault,
    dbLine: choices.ready ? null : AGENT_ASK_ERRORS['agent-ask-db'][1],
  }
}

/** What is sent with the create: the agent chosen (its `id` is null for the own Assistant, whether it was preselected or picked: it may not exist until the chat is made, and null is "none chosen") and the request id of this confirmation. */
export function askRequest(model: Pick<StepModel, 'chosen'>, requestId: string): AskRequest {
  return { agent: model.chosen.id, requestId }
}

/** A request id is valid to send (8 to 64 of A-Za-z0-9_-). */
export const isRequestId = (s: string): boolean => REQUEST_ID_RE.test(s)

/**
 * The request id for a confirmation. A retry of the same attempt (nothing but the click again, same agent) reuses `last`'s, so a lost answer to the first try makes ONE chat; another agent, or no attempt yet, is a new
 * confirmation and gets `fresh`.
 */
export function requestIdFor(agent: string | null, last: AskRequest | null, fresh: string): string {
  return last !== null && last.agent === agent && isRequestId(last.requestId) ? last.requestId : fresh
}

/** What the not-linked view says: the Server's own line for the answer (the database is not ready, or the link could not be written). */
export const notLinkedWords = (a: Pick<AgentAskAnswer, 'state' | 'agent' | 'why'>): string => askWords(a) || ASK_VIEW_WORDS.noAnswer

/** The line for a retry of the link that was refused with the very sentence the notice already says (the database is still not ready): "still", not the same sentence twice. Any other refusal is said as the Server worded it. */
export const retryErrorWords = (message: string, line: string): string => (message === line ? ASK_VIEW_WORDS.stillNotLinked : message)

/**
 * Whether the keyboard has been lost inside the step: it was on a button that is gone or switched off (Try again, Link it again, the confirm while the chat was being made), so it is on nothing, on the page, or on the step's own
 * box. It then goes back to the primary action. A keyboard on any control of the step stays where it is.
 */
export function keyboardLost(active: { tag: string; role: string | null; inStep: boolean } | null): boolean {
  if (active === null || !active.inStep) return true
  return active.role === 'dialog' || active.tag === 'body'
}
