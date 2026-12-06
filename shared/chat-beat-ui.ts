import { MEMORY_WORDS, CODEX_METER_WORDS, KEEP_UNSET_WORDS, MAX_BEATS_PER_PC_HOUR, MAX_BEATS_PER_PC_TICK, MAX_BEATS_PER_TICK, MAX_START_PER_BEAT, MIN_FREE_RAM_MB, nextBeatOf, remoteWords, type ChatBeatView, type NextBeat } from './chat-beat.ts'

// F-432 (Shubham, 5 Dec 2026, after opening a chat's Heartbeat dialog: "not soo much text in hearbeat please instead i prefer i" and "then time of heartbeat is irregular please strucutre it ui please"): the WORDS and the
// STATUS ROW of that dialog, pure, so a test pins every one. Page only: no rule of the heartbeat changes here (shared/chat-beat.ts and agent/agentic/chat-beat.ts decide beats), and nothing a chat or a goal wrote is ever in a
// sentence. The dialog keeps short labels and the controls; every longer explanation waits behind an "i" (src/components/info-tip.tsx). A warning that protects him stays on the card.

/** The four groups of choices, each ONE unit: the label says what is chosen, the unit says in what; the choices themselves are bare numbers (or No / Yes). */
export interface BeatGroup {
  label: string
  unit: string | null
}
export const BEAT_GROUPS = {
  idle: { label: 'Beat after idle', unit: 'minutes' },
  cap: { label: 'Most beats a day', unit: 'beats' },
  keep: { label: 'Keep at least this many active', unit: 'agents' },
  start: { label: 'May tell it to start stopped agents', unit: null },
} as const satisfies Record<string, BeatGroup>

/** What a group is called, on screen and to a screen reader (the same words): "Beat after idle (minutes)". */
export const groupName = (g: BeatGroup): string => (g.unit === null ? g.label : `${g.label} (${g.unit})`)

/** The one short line of a chat that runs on another PC (the long words, with what the app does there, are behind the "i"). */
export const remoteShort = (pc: string): string => `Runs on ${pc}.`
/** The short lines that stand in for long ones (the long ones wait behind an "i"). */
export const KEEP_UNSET_SHORT = 'Not chosen yet: the chat still gets the old message.'
export const CODEX_METER_SHORT = 'Without a recent usage reading it waits, and does not beat overnight.'
export const OFF_WORDS = 'Off. The app types nothing into this chat on its own.'
/** F2 (Agent 14's read): a warning that protects him stays on the card. The cost of letting the chat start agents is ONE short line under that choice, with the numbers the app enforces (MAX_START_PER_BEAT, MIN_FREE_RAM_MB); the whole sentence (MEMORY_WORDS) is behind the "i". */
export const MEMORY_SHORT = `Each started agent uses the Server's memory: at most ${MAX_START_PER_BEAT} at a time, none below ${MIN_FREE_RAM_MB / 1024} GB free.`

/** The words behind each "i": paragraphs, each a fixed sentence or two (a chat's name is never one of them). */
export const BEAT_INFO = {
  heartbeat: (agentName: string): string[] => [
    `Keeps ${agentName} working through its floor's goals: when its chat has been idle for the time you pick, the app types one fixed message into it that tells it to check the status of its floor's agents and goals, keep at least the number of agents you pick active, and work on the next open goal, but the app never starts a stopped chat itself. It stops by itself when the goals are done. Claude and Codex chats can have one.`,
    'What guards it: the most beats a day, the usage meter where one can be read (Claude\'s, or the Codex account\'s; Codex in Claude Code has none), and the pauses.',
    'The app looks at the first 100 open goals of the whole organisation. A floor whose goals are further down that list may read as having no open goals: its chat then says so and its heartbeat stops by itself (the safe direction: it stops, it does not run on goals it could not see).',
  ],
  status: (hasLook: boolean): string[] => [
    'A beat is given only when the chat has been idle for the time you picked and nothing holds it. The time shown for the next beat is the EARLIEST it can come: the app gives beats during its own heartbeat, so a beat comes at the first check of the app after that time (a chat that is working is never beaten, and a beat that is held lifts by itself).',
    ...(hasLook ? ["About hh:mm is the app's own next check of its chats, from its heartbeat's schedule (about: its timer checks every 15 seconds): a beat that is due is given then, if the chat is idle and nothing holds it."] : []),
    `A check gives at most ${MAX_BEATS_PER_TICK} beats, at most ${MAX_BEATS_PER_PC_TICK} to the chats of one PC (the Server is one PC) and at most ${MAX_BEATS_PER_PC_HOUR} an hour to one PC, so a third chat that is due on the Server waits for a later check.`,
    'Last beat is the last time the app typed into this chat. Beats today counts today\'s beats against the most you allow a day.',
  ],
  idle: ['How long the chat must have been idle (nothing written in it) before the app types a beat. Shorter means more beats, up to the most a day.'],
  cap: ['The most beats this chat gets in a local day. A beat is also held while the usage meter is high or not known (Claude\'s 5-hour and weekly numbers, or the Codex account\'s), whatever this number is.'],
  keep: (unset: boolean): string[] => [
    'How many agents of this floor the beat tells the chat to keep active (working now, or reporting on a goal in the last half hour). While fewer are active it wakes an idle one with the next open goal. It is lowered to 1 while the usage meter is high.',
    ...(unset ? [KEEP_UNSET_WORDS] : []),
  ],
  start: [MEMORY_WORDS, 'No: the chat is told to start none. Yes: it may start stopped agents of this floor whose home is the Server, within those limits.'],
  remote: (pc: string): string[] => [remoteWords(pc)],
  codexMeter: [CODEX_METER_WORDS],
} as const

/** "in 12 min" / "in 1 h 5 min": how far away a time is (a whole number of minutes, rounded UP, so "in 1 min" until it is due). Nothing for a time that has passed. */
export function inWords(ms: number): string | null {
  if (!(ms > 0)) return null
  const min = Math.max(1, Math.ceil(ms / 60_000))
  if (min < 60) return `in ${min} min`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m === 0 ? `in ${h} h` : `in ${h} h ${m} min`
}

/** "5 min ago" / "2 h 5 min ago" / "just now": how long ago a time was. */
export function agoWords(ms: number): string {
  if (!(ms >= 60_000)) return 'just now'
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${min} min ago`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m === 0 ? `${h} h ago` : `${h} h ${m} min ago`
}

/** The state as one word beside the heading: On (beating), Paused or Held. */
export const stateWordOf = (v: Pick<ChatBeatView, 'state'>): 'On' | 'Paused' | 'Held' => (v.state === 'paused' ? 'Paused' : v.state === 'held' ? 'Held' : 'On')

export interface StatusCell {
  label: string
  value: string
  /** A second, smaller line (a countdown, how long ago), or null. */
  sub: string | null
}
export interface StatusRow {
  /** The state as one word beside the heading: On, Paused or Held. */
  state: 'On' | 'Paused' | 'Held'
  /** Last beat, Next beat, Beats today: always these three, in this order. */
  cells: [StatusCell, StatusCell, StatusCell]
  /** The fixed sentence of a pause or a hold (why nothing comes now), else null. */
  note: string | null
}

/** The Next beat cell for what nextBeatOf says (a chat that is beating): the same words as the chip, plus the small line. */
function nextCellOf(n: NextBeat, now: number, clock: (ms: number) => string): StatusCell {
  switch (n.kind) {
    case 'off':
      return { label: 'Next beat', value: 'Off', sub: "the app's heartbeat is off" }
    case 'idle':
      return { label: 'Next beat', value: 'When idle', sub: 'not while it works' }
    case 'check':
      return { label: 'Next beat', value: `About ${clock(n.at)}`, sub: `at the app's next check, ${inWords(n.at - now)}` }
    case 'due':
      return { label: 'Next beat', value: 'Due', sub: "at the app's next check" }
    case 'earliest':
      return { label: 'Next beat', value: `Earliest ${clock(n.at)}`, sub: inWords(n.at - now) }
  }
}

/**
 * The structured status of one chat's heartbeat: three cells, from observed times only (the server's view and the page's clock; nothing is guessed). Null while it is off (the dialog says so in one line). `now` is the
 * page's clock, passed in (a component never asks the clock while it draws); `clock` makes a time of day. What the Next beat cell says is nextBeatOf's (shared/chat-beat.ts), the SAME rule as the title-bar chip: a chat due by the app
 * heartbeat's next look (`lookAt`, when the agent says it) gets "About hh:mm" with "at the app's next check" and its countdown; one not due until later keeps "Earliest hh:mm"; a look that has passed is not used; `engineOn` false (the app's OWN
 * heartbeat is switched off, so no beat will be given) says Off and NO time. A paused or held chat is still said as it is. The label is always "Next beat": it never flips.
 */
export function statusRowOf(v: ChatBeatView, now: number, clock: (ms: number) => string, lookAt: number | null = null, engineOn = true): StatusRow | null {
  if (!v.enabled) return null
  const last: StatusCell = v.lastBeatAt === null ? { label: 'Last beat', value: 'None yet', sub: null } : { label: 'Last beat', value: clock(v.lastBeatAt), sub: agoWords(now - v.lastBeatAt) }
  const today: StatusCell = { label: 'Beats today', value: `${v.beatsToday} of ${v.dailyCap}`, sub: null }
  const next: StatusCell = v.state === 'paused' ? { label: 'Next beat', value: 'Paused', sub: 'until you resume' } : v.state === 'held' ? { label: 'Next beat', value: 'Held', sub: null } : nextCellOf(nextBeatOf(v, now, lookAt, engineOn), now, clock)
  const note = v.state === 'paused' ? `${v.why ?? ''} It stays paused until you resume it.`.trim() : v.state === 'held' ? `${v.why ?? 'Held.'} It carries on by itself when that is no longer so.` : null
  return { state: stateWordOf(v), cells: [last, next, today], note }
}
