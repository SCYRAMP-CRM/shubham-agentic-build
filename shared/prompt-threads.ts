import { normalizePromptText, type Prompt } from './prompts.ts'

// F-457 slice 3 (Shubham, 8 Dec 2026: "the thread in the executor should answer my question ... If I want to see an answer I should be able to see it there"): the ANSWER under an Executed prompt. The answer is the chat's OWN assistant text for that
// prompt: the assistant messages that follow the person's message in the chat's conversation, up to the next message a person typed (text only: no tool call, no tool result, no thinking). It is read by the hub at VIEW time from the conversation
// file and is never copied into the prompts file (that file has an 8 MB rule) and never logged. This file holds the RULES (pure, no file, no clock): what a conversation item is here, which message of the conversation is a prompt's, where its
// answer ends, how much of it is shown, and the fixed words of the answers that cannot be shown. The reader of the files is agent/agentic/prompt-threads.ts; the route is agent/agentic/prompt-thread-routes.ts.

/** The most prompts one read asks about. */
export const THREAD_IDS_MAX = 30
/** The most characters of one assistant message that is kept (the conversation reader's own cap is the same). */
export const THREAD_ANSWER_MAX = 20_000
/**
 * A long assistant message is cut at THREAD_ANSWER_MAX (by the conversation converter, then here), and a key or a password that straddles the cut would show its first characters. So a cut message ends at the last space or line
 * break before the cap when one is within this many characters: a secret is never longer than a word. (A longer unbroken run is a long random-looking run, which the hiding rule hides whatever its length.)
 */
export const THREAD_CUT_WORD = 300
/** The most answers shown under one prompt (the newest; how many older ones there are is said). */
export const THREAD_ANSWERS_PER_PROMPT = 30
/** The most characters in all the answers of one read: past it the next prompts say so instead of showing text. */
export const THREAD_VIEW_MAX = 400_000
/**
 * A prompt older than the FIRST message of a conversation file by more than this cannot be in that file: the chat was in an older session when it was sent (a chat that is stopped takes a minute or so to start again, so the
 * line is far wider than that). This is how the same words said in an older session and again in the current one ("continue") are told apart; inside one session the order in time decides, as it always did.
 */
export const THREAD_SESSION_GAP_MS = 10 * 60_000
/** A prompt is recorded a moment BEFORE the chat writes it into its conversation (and clocks differ a little): a message up to this long before the prompt's own time still counts as it. */
export const THREAD_SLACK_MS = 15_000

/** What the reader keeps of a conversation: the messages of the person and of the assistant, in the order they were written, as TEXT. */
export interface ThreadItem {
  kind: 'user' | 'assistant'
  /** The conversation's own id for the row (an imported prompt's key is this). */
  id: string
  /** When it was written (ms), or null when the row has no time. */
  at: number | null
  text: string
  /** The text was longer than THREAD_ANSWER_MAX and was cut. */
  cut: boolean
  /** User items only: a PERSON typed it (not another chat, the app, a command or a goal answer: the same test as the import's). */
  person: boolean
}

export interface ThreadAnswer {
  /** ISO time, or null. */
  at: string | null
  text: string
  cut: boolean
}

/** Why a prompt's answer cannot be shown. */
export type ThreadWhy = 'other-pc' | 'gone' | 'engine' | 'unread' | 'not-found' | 'old' | 'not-sent' | 'cap'

export type PromptThread =
  | { state: 'answers'; answers: ThreadAnswer[]; /** How many older answers are not in the list. */ earlier: number }
  | { state: 'waiting' }
  | { state: 'unavailable'; why: ThreadWhy; /** A PC's name, for `other-pc` only: plain text. */ pc?: string }

export interface ThreadsWire {
  threads: Record<string, PromptThread>
}

/** The fixed words of the answers that cannot be shown (the page never shows the server's own words for them). */
export const THREAD_WAITING = 'No answer yet.'
export const THREAD_WORDS = {
  gone: 'The conversation of this chat is no longer available.',
  engine: 'The answers of this kind of chat are not read yet: open the chat to read them.',
  unread: 'The conversation could not be read just now. It is tried again.',
  'not-found': 'This prompt is not in the conversation the app holds (the chat was cleared, or it is older than what is kept).',
  old: 'This prompt is older than the newest part of the conversation that the app reads: open the chat to read it.',
  'not-sent': 'It never reached the chat, so there is no answer.',
  cap: 'Too much text to show at once: open the chat to read the answer.',
} as const satisfies Record<Exclude<ThreadWhy, 'other-pc'>, string>

export const threadWhyWords = (why: ThreadWhy, pc?: string): string => (why === 'other-pc' ? (pc ? `The answer is on ${pc}, not copied here yet.` : 'The answer is on another PC, not copied here yet.') : THREAD_WORDS[why])

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const WHY: readonly string[] = ['other-pc', 'gone', 'engine', 'unread', 'not-found', 'old', 'not-sent', 'cap']
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s)

/** What came over the wire, checked: a row of another shape is dropped, a text is cut to its cap, nothing is trusted. Null when the answer is not the shape at all. */
export function cleanThreads(raw: unknown): ThreadsWire | null {
  if (!isObject(raw) || !isObject(raw.threads)) return null
  const threads: Record<string, PromptThread> = {}
  for (const [id, t] of Object.entries(raw.threads)) {
    if (!ID_RE.test(id) || !isObject(t)) continue
    if (t.state === 'waiting') threads[id] = { state: 'waiting' }
    else if (t.state === 'unavailable' && typeof t.why === 'string' && WHY.includes(t.why)) {
      threads[id] = { state: 'unavailable', why: t.why as ThreadWhy, ...(t.why === 'other-pc' && typeof t.pc === 'string' && t.pc ? { pc: clip(t.pc, 80) } : {}) }
    } else if (t.state === 'answers' && Array.isArray(t.answers)) {
      const answers: ThreadAnswer[] = []
      for (const a of t.answers.slice(0, THREAD_ANSWERS_PER_PROMPT)) {
        if (!isObject(a) || typeof a.text !== 'string' || a.text.length === 0) continue
        const at = typeof a.at === 'string' && Number.isFinite(Date.parse(a.at)) ? a.at : null
        answers.push({ at, text: clip(a.text, THREAD_ANSWER_MAX), cut: a.cut === true || a.text.length > THREAD_ANSWER_MAX })
      }
      if (answers.length > 0) threads[id] = { state: 'answers', answers, earlier: typeof t.earlier === 'number' && Number.isSafeInteger(t.earlier) && t.earlier > 0 ? t.earlier : 0 }
      else threads[id] = { state: 'waiting' }
    }
  }
  return { threads }
}

/**
 * What a typed message is as a prompt keeps it, worked out ONCE per message object (F-457 review B1, 8 Dec 2026): a message used to be normalised again for every prompt asked about, which grows with prompts x messages x length and
 * stalled the hub on every poll of a working chat (200 prompts x 700 messages of 4,000 characters took half a minute). The reader keeps the same message objects between polls (its cache is by file and size), so a message is normalised
 * once for as long as the file is the same. The cache is by the object (a WeakMap): nothing is kept past the message itself.
 */
const normalized = new WeakMap<ThreadItem, string | null>()
const normOf = (item: ThreadItem): string | null => {
  let n = normalized.get(item)
  if (n === undefined) {
    n = normalizePromptText(item.text)?.text ?? null
    normalized.set(item, n)
  }
  return n
}

const sameText = (item: ThreadItem, p: Prompt): boolean => {
  const a = normOf(item)
  if (a === null) return false
  if (a === p.text) return true
  // a prompt that was cut (or a message the reader cut) is matched by its start
  return (p.cut || item.cut) && (a.startsWith(p.text) || p.text.startsWith(a))
}

export interface Matched {
  /** The prompt's answers, oldest first, or null when the prompt's message is not in these items. */
  found: ThreadAnswer[] | null
  total: number
}

/**
 * Which message of a conversation is each prompt's, and its answer. `prompts` are the prompts of ONE chat (any order); `items` are the conversation's messages in file order. A prompt that came from the import is its row by the import's own key
 * (the conversation's row id). A prompt the app recorded is found by its text and time: the FIRST message a person typed with the same text (as a prompt keeps it) that was written no earlier than the prompt minus THREAD_SLACK_MS and
 * that no earlier prompt of this chat took (so the same words sent twice are two messages, in order). A prompt that never reached the chat (not-delivered) takes none, so it cannot take another prompt's. The answer is the assistant
 * messages after that message up to the next message a person typed (another chat's message, the app's own lines and commands are inside it, because the agent is still answering the same turn).
 */
export function matchPrompts(prompts: readonly Prompt[], items: readonly ThreadItem[]): Map<string, Matched> {
  const out = new Map<string, Matched>()
  const typed: number[] = []
  items.forEach((it, i) => {
    if (it.kind === 'user' && it.person) typed.push(i)
  })
  const taken = new Set<number>()
  const byId = new Map<string, number>()
  items.forEach((it, i) => {
    if (it.kind === 'user' && !byId.has(it.id)) byId.set(it.id, i)
  })
  const order = [...prompts].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.n - b.n)
  // the time of the first message this file holds (when it has times): a prompt sent long before it was sent to an older session, so its message is not here
  const start = items.reduce<number | null>((first, it) => (first === null && it.at !== null ? it.at : first), null)
  for (const p of order) {
    if (p.state === 'not-delivered') continue
    let at = -1
    if (p.importKey !== null) {
      at = byId.get(p.importKey) ?? -1
    } else {
      const from = Date.parse(p.at) - THREAD_SLACK_MS
      // sent before this session began: its message is in an older file ("continue" said in an old session and again in this one must not take this session's message)
      if (start !== null && Date.parse(p.at) < start - THREAD_SESSION_GAP_MS) continue
      for (const i of typed) {
        if (taken.has(i)) continue
        const t = items[i]!.at
        if (t !== null && t < from) continue
        if (!sameText(items[i]!, p)) continue
        at = i
        break
      }
    }
    if (at < 0) continue
    taken.add(at)
    const next = typed.find(i => i > at)
    const end = next === undefined ? items.length : next
    const answers: ThreadAnswer[] = []
    for (let i = at + 1; i < end; i++) {
      const it = items[i]!
      if (it.kind !== 'assistant' || it.text.length === 0) continue
      answers.push({ at: it.at === null ? null : new Date(it.at).toISOString(), text: it.text, cut: it.cut })
    }
    out.set(p.id, { found: answers, total: answers.length })
  }
  return out
}

/** The newest answers of a prompt, within what one prompt and one read may hold; `budget` is the characters this read still has. */
export function shapeThread(found: ThreadAnswer[], budget: { left: number }): PromptThread {
  if (found.length === 0) return { state: 'waiting' }
  const picked: ThreadAnswer[] = []
  for (let i = found.length - 1; i >= 0 && picked.length < THREAD_ANSWERS_PER_PROMPT; i--) {
    const a = found[i]!
    if (a.text.length > budget.left && picked.length > 0) break
    if (a.text.length > budget.left) return { state: 'unavailable', why: 'cap' }
    budget.left -= a.text.length
    picked.unshift(a)
  }
  return { state: 'answers', answers: picked, earlier: found.length - picked.length }
}
