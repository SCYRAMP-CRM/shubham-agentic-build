import { AGENT_CHATS_WORDS, chatStateWords, isLiveState, type AgentChatState, type AgentChatsAnswer, type LinkableChatsAnswer } from './agent-chats.ts'
import { createdWords, type DateOptions } from './agent-overview.ts'
import { chatsLine } from './agent-records.ts'
import { foldName } from './named-agents.ts'

// TRIAD memory step 3, part B (Shubham: "ive updated what next?"): the CHATS tab of an open agent on "Agents (Shubham)". This is the pure part: from what the Server answered (shared/agent-chats.ts) it says WHAT the tab shows and in
// what words: the rows of the agent's chats (floor, name, state, last activity), the empty and "not ready" states, the "Link a chat" choice (the chats of the floors not linked to any agent, grouped by floor, with a search), and the
// time words. No network, no store, no clock (the page gives the time): the screen (src/pages/AgentChats.tsx, LinkChatSelect.tsx) draws it, the store (src/pages/use-agent-chats.ts) asks for it. A chat is linked by an owner's
// act, one at a time; nothing here links anything.

/** A link or an unlink that is on its way: one at a time per agent (the buttons wait for it). */
export interface Acting {
  kind: 'link' | 'unlink'
  /** chat:<id> */
  chat: string
}

/** The line the tab says after an act: 'ok' (Linked., Unlinked.) or 'problem' (the Server's own fixed sentence). */
export interface Note {
  text: string
  tone: 'ok' | 'problem'
}

/** What the store holds for ONE agent's chats: nothing yet, the last answer (it stays while it asks again and when that fails), why the last ask failed, the act on its way, and what the last act said. */
export interface ChatsView {
  status: 'loading' | 'ready' | 'failed'
  answer: AgentChatsAnswer | null
  error: string | null
  acting: Acting | null
  note: Note | null
}

/** What the store holds for the chats that can still be linked (asked for only when the "Link a chat" choice opens). */
export interface LinkableView {
  status: 'idle' | 'loading' | 'ready' | 'failed'
  answer: LinkableChatsAnswer | null
  error: string | null
}

export const CHATS_VIEW_WORDS = {
  loading: 'Loading the chats…',
  unreadable: 'The chats could not be read.',
  /** Under the empty state: what linking is (and is not). */
  hint: 'You link a chat to an agent yourself, one at a time. Linking changes nothing about the chat.',
  /** The title of a row whose chat the Server no longer has. */
  goneTitle: 'A chat that is not on this Server any more',
  linkFailed: 'The chat could not be linked.',
  unlinkFailed: 'The chat could not be unlinked.',
  linking: 'Linking…',
  unlinking: 'Unlinking…',
  activityLabel: 'Last activity',
  activityUnknown: 'not known',
  searchLabel: 'Search chats',
  searchPlaceholder: 'Search by chat, floor or PC',
  noMatch: 'No chat matches that.',
  linkableLoading: 'Loading the chats you can link…',
  linkableUnreadable: 'The chats you can link could not be read.',
  listLabel: 'Chats you can link',
  help: 'Up and Down choose a chat, Enter links it, Escape closes. Type to search.',
} as const

/** The state's dot: the app's own three for the live states, a hollow one for a chat that is not running. */
export type ChatDot = 'running' | 'waiting' | 'idle' | 'stopped'
export const chatDot = (s: AgentChatState): ChatDot => (s === 'running' ? 'running' : s === 'question' ? 'waiting' : s === 'idle' ? 'idle' : 'stopped')

/**
 * When it last did something, in words that stay true to read: "just now", "5 min ago", "3 h ago", "2 days ago", then the date and time. A time in the future (a clock that is a little off) is "just now"; a time that is not one,
 * or none, is "not known". `now` is given (the page's clock), so this is pure.
 */
export function activityWords(iso: string | null, now: number, o: DateOptions = {}): string {
  if (iso === null) return CHATS_VIEW_WORDS.activityUnknown
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return CHATS_VIEW_WORDS.activityUnknown
  const s = Math.floor((now - t) / 1000)
  if (s < 45) return 'just now'
  const min = Math.floor(s / 60)
  if (min < 60) return `${Math.max(min, 1)} min ago`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  if (d < 7) return d === 1 ? '1 day ago' : `${d} days ago`
  return createdWords(iso, o) ?? CHATS_VIEW_WORDS.activityUnknown
}

/** One linked chat as a row of the tab. */
export interface ChatRow {
  id: string
  title: string
  /** The floor it is on (or was linked from, for a chat that is gone). */
  floor: string | null
  state: AgentChatState
  stateWords: string
  live: boolean
  dot: ChatDot
  pc: string | null
  activity: string
  /** The ISO time behind `activity` (for the page's <time>), or null. */
  activityIso: string | null
  gone: boolean
  /** What the row's button says to a screen reader: "Unlink <the chat>". */
  unlinkLabel: string
}

export function chatRows(answer: AgentChatsAnswer | null, now: number, o: DateOptions = {}): ChatRow[] {
  return (answer?.chats ?? []).map(c => {
    const title = c.name ?? CHATS_VIEW_WORDS.goneTitle
    return {
      id: c.id,
      title,
      floor: c.floorName,
      state: c.state,
      stateWords: chatStateWords(c.state),
      live: isLiveState(c.state),
      dot: chatDot(c.state),
      pc: c.pc,
      activity: activityWords(c.lastActivityAt, now, o),
      activityIso: c.lastActivityAt,
      gone: c.state === 'gone',
      unlinkLabel: `${AGENT_CHATS_WORDS.unlink} ${title}`,
    }
  })
}

export interface TabModel {
  /** 'loading' nothing read yet; 'failed' it could not be read and nothing was before; 'not-ready' the app database is not ready (nothing can be listed or linked); 'empty' no chat is linked; 'rows' the list. */
  kind: 'loading' | 'failed' | 'not-ready' | 'empty' | 'rows'
  rows: ChatRow[]
  /** "N chats (M running)" (the Overview's own words), when there is a list to count. */
  countLine: string | null
  message: { text: string; tone: 'info' | 'problem' } | null
  retry: boolean
  /** "Link a chat" may be opened. */
  canLink: boolean
}

/** What the Chats tab shows for one agent. */
export function chatsTabModel(view: ChatsView, now: number, o: DateOptions = {}): TabModel {
  const a = view.answer
  if (!a) {
    if (view.status === 'failed') return { kind: 'failed', rows: [], countLine: null, message: { text: view.error ?? CHATS_VIEW_WORDS.unreadable, tone: 'problem' }, retry: true, canLink: false }
    return { kind: 'loading', rows: [], countLine: null, message: { text: CHATS_VIEW_WORDS.loading, tone: 'info' }, retry: false, canLink: false }
  }
  // The app database is not ready (the old file answered): no chat can be listed or linked, and the tab says so.
  if (a.source !== 'database' || !a.chatsLinked) return { kind: 'not-ready', rows: [], countLine: null, message: { text: AGENT_CHATS_WORDS.notReady, tone: 'problem' }, retry: true, canLink: false }
  const rows = chatRows(a, now, o)
  const failed = view.status === 'failed'
  return {
    kind: rows.length === 0 ? 'empty' : 'rows',
    rows,
    countLine: chatsLine({ total: rows.length, running: rows.filter(r => r.live).length }),
    // The last answer stays on screen when a later ask fails: say that it failed, and let it be tried again.
    message: failed ? { text: view.error ?? CHATS_VIEW_WORDS.unreadable, tone: 'problem' } : null,
    retry: failed,
    canLink: view.acting === null,
  }
}

/** One chat of the "Link a chat" choice. */
export interface LinkRow {
  id: string
  name: string
  floorName: string
  stateWords: string
  dot: ChatDot
  live: boolean
  pc: string | null
  activity: string
}

export interface LinkGroup {
  id: string
  name: string
  rows: LinkRow[]
}

/**
 * The chats of the floors that match a search, floor by floor (a floor with none left is left out). The search is not about case or accents, and every word of it must be found somewhere in the chat's name, its floor's name, its PC or
 * its state in words ("sales out" finds the chat "Outreach" on the floor "Sales"). An empty search keeps all of them.
 */
export function linkGroups(answer: LinkableChatsAnswer, query: string, now: number, o: DateOptions = {}): LinkGroup[] {
  const words = foldName(query).split(/\s+/).filter(Boolean)
  const groups: LinkGroup[] = []
  for (const f of answer.floors) {
    const rows: LinkRow[] = []
    for (const c of f.chats) {
      const stateWords = chatStateWords(c.state)
      const hay = foldName([f.name, c.name, c.pc ?? '', stateWords].join(' '))
      if (!words.every(w => hay.includes(w))) continue
      rows.push({ id: c.id, name: c.name, floorName: f.name, stateWords, dot: chatDot(c.state), live: c.live, pc: c.pc, activity: activityWords(c.lastActivityAt, now, o) })
    }
    if (rows.length > 0) groups.push({ id: f.id, name: f.name, rows })
  }
  return groups
}

export interface LinkableModel {
  /** 'loading' nothing yet; 'failed' it could not be read; 'not-ready' the app database is not ready; 'nothing' no chat is left to link; 'no-match' the search found none; 'list' the groups. */
  kind: 'loading' | 'failed' | 'not-ready' | 'nothing' | 'no-match' | 'list'
  groups: LinkGroup[]
  /** Every row in the order drawn: what the keys walk. */
  flat: LinkRow[]
  message: { text: string; tone: 'info' | 'problem' } | null
  retry: boolean
}

export function linkableModel(view: LinkableView, query: string, now: number, o: DateOptions = {}): LinkableModel {
  const a = view.answer
  if (!a) {
    if (view.status === 'failed') return { kind: 'failed', groups: [], flat: [], message: { text: view.error ?? CHATS_VIEW_WORDS.linkableUnreadable, tone: 'problem' }, retry: true }
    return { kind: 'loading', groups: [], flat: [], message: { text: CHATS_VIEW_WORDS.linkableLoading, tone: 'info' }, retry: false }
  }
  if (a.source !== 'database' || !a.chatsLinked) return { kind: 'not-ready', groups: [], flat: [], message: { text: AGENT_CHATS_WORDS.notReady, tone: 'problem' }, retry: false }
  if (a.floors.length === 0) return { kind: 'nothing', groups: [], flat: [], message: { text: AGENT_CHATS_WORDS.nothingToLink, tone: 'info' }, retry: false }
  const groups = linkGroups(a, query, now, o)
  const failed = view.status === 'failed'
  const message = failed ? { text: view.error ?? CHATS_VIEW_WORDS.linkableUnreadable, tone: 'problem' as const } : null
  if (groups.length === 0) return { kind: 'no-match', groups, flat: [], message: message ?? { text: CHATS_VIEW_WORDS.noMatch, tone: 'info' }, retry: failed }
  return { kind: 'list', groups, flat: groups.flatMap(g => g.rows), message, retry: failed }
}
