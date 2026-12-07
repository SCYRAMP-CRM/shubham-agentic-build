import { apiError, type MountRequest } from '../api.ts'
import { PROMPT_ID_RE, type Prompt } from '../../shared/prompts.ts'
import { hideSecrets } from '../../shared/secret-text.ts'
import { THREAD_ANSWER_MAX, THREAD_IDS_MAX, THREAD_VIEW_MAX, matchPrompts, shapeThread, type PromptThread, type ThreadAnswer, type ThreadsWire, type ThreadWhy } from '../../shared/prompt-threads.ts'
import type { ChatTextReader } from './prompt-threads.ts'

// F-457 slice 3: the human-only door that gives the ANSWER under Executed prompts: GET /floors/:id/prompts/threads?ids=<prompt ids>. The first owner's own page only, in the order of the other prompt routes and every step BEFORE a conversation
// is read: a chat's key and every non-person are refused (humanOnly), every administrator who is not the first owner by id (firstOwnerOnly), a floor id that is not well formed or not a floor of this app (404): all in `gate`, the hub's own
// prompts gate. Then the ids: at most THREAD_IDS_MAX, each a prompt id, else 400. An agent has NO route and NO tool here (the chat's tool list is pinned by a test): the text of a conversation is read for the person's own page only, at the
// moment it is looked at, and is not stored, not logged and not sent to any chat. The answer is the chat's own assistant text after the person's message (shared/prompt-threads.ts says how it is found and where it ends); what cannot be
// shown comes back as a REASON that the page turns into a fixed sentence. Text that looks like a key, a token or a password is hidden (shared/secret-text.ts) before it leaves the hub. One read costs at most one pass over each conversation file of the chats asked about (bounded in prompt-threads.ts) and at most THREAD_TOTAL_MS in all.

export const THREAD_TOTAL_MS = 8_000

/** One conversation file a chat may have its prompts in (the chat's current session first, then older ones, newest first). */
export interface ChatFile {
  engine: 'claude' | 'codex' | 'opencode'
  /** Where it is on this machine, or null when there is none here. */
  file: string | null
}
export interface ChatPlace {
  files: ChatFile[]
  /** The chat lives on this machine (no home PC, or this one). */
  here: boolean
  /** The name of its home PC, for the words when it is not here. */
  pcName: string | null
}

export interface PromptThreadDeps {
  /** humanOnly + firstOwnerOnly + a floor of this app (a thrown 403 / 404). */
  gate(r: MountRequest, floorId: string): void
  /** The floor's prompts (throws what the prompts store throws). */
  list(floorId: string): Prompt[]
  /** Where a chat's conversations are, or null when the chat is not on the floor any more. */
  chat(floorId: string, agentId: string): ChatPlace | null
  reader: ChatTextReader
  now?: () => number
  /** What hides a secret in a text (the app's own rule by default; a test passes a counter). */
  hide?: (text: string) => string
}

export interface PromptThreadRoutes {
  threads(r: MountRequest, floorId: string): Promise<ThreadsWire>
}

const fail = (status: number, words: string, code: string) => Object.assign(apiError(status, words), { code })

export function createPromptThreadRoutes(d: PromptThreadDeps): PromptThreadRoutes {
  const now = d.now ?? Date.now
  const hide = d.hide ?? hideSecrets
  /**
   * One answer as it leaves the hub: what looks like a key or a password hidden FIRST (on the text the reader kept, which runs a little past the cap so a secret that straddles it is whole), then cut to the cap. Done on the
   * answers that are shown only, after the newest ones were picked (F-457 review B2): hiding every answer a chat ever gave, before the pick, was up to 12 million characters on the event loop per poll.
   */
  const leaving = (a: ThreadAnswer): ThreadAnswer => {
    const text = hide(a.text)
    return text.length > THREAD_ANSWER_MAX ? { ...a, text: text.slice(0, THREAD_ANSWER_MAX), cut: true } : text === a.text ? a : { ...a, text }
  }
  /** One chat's prompts: where each one's answer is. Never throws. */
  async function ofChat(floorId: string, agentId: string, mine: readonly Prompt[], deadline: number): Promise<Map<string, ThreadAnswer[] | { why: ThreadWhy; pc?: string }>> {
    const out = new Map<string, ThreadAnswer[] | { why: ThreadWhy; pc?: string }>()
    const place = d.chat(floorId, agentId)
    if (place === null) {
      for (const p of mine) out.set(p.id, { why: 'gone' })
      return out
    }
    let left = mine.filter(p => p.state !== 'not-delivered')
    for (const p of mine) if (p.state === 'not-delivered') out.set(p.id, { why: 'not-sent' })
    let anyRead = false
    let anyPartial = false
    let unreadable = false
    let engineOnly = true
    for (const f of place.files) {
      if (left.length === 0) break
      if (f.engine === 'opencode') continue
      engineOnly = false
      if (f.file === null) continue
      if (now() > deadline) {
        unreadable = true
        break
      }
      const got = await d.reader.read(f.file, f.engine).catch(() => null)
      if (got === null) {
        unreadable = true
        continue
      }
      anyRead = true
      if (got.partial) anyPartial = true
      // every prompt of the chat takes part in the matching (an earlier one with the same words takes its own message first); only the asked-for ones are answered
      const matched = matchPrompts(mine, got.items)
      for (const p of left) {
        const m = matched.get(p.id)
        if (m?.found) out.set(p.id, m.found)
      }
      left = left.filter(p => !out.has(p.id))
    }
    for (const p of left) {
      if (anyRead) out.set(p.id, { why: anyPartial ? 'old' : 'not-found' })
      else if (unreadable) out.set(p.id, { why: 'unread' })
      else if (engineOnly && place.files.length > 0) out.set(p.id, { why: 'engine' })
      else if (!place.here) out.set(p.id, { why: 'other-pc', ...(place.pcName ? { pc: place.pcName } : {}) })
      else out.set(p.id, { why: 'gone' })
    }
    return out
  }

  return {
    async threads(r, floorId) {
      d.gate(r, floorId)
      const raw = r.query?.get('ids') ?? ''
      const ids = [...new Set(raw.split(',').filter(x => x !== ''))]
      if (ids.length === 0 || ids.length > THREAD_IDS_MAX || !ids.every(id => PROMPT_ID_RE.test(id))) throw fail(400, 'Ask for at least one and at most 30 prompts by their ids.', 'prompts-request')
      const all = d.list(floorId)
      const asked = ids.map(id => all.find(p => p.id === id)).filter((p): p is Prompt => p !== undefined)
      const deadline = now() + THREAD_TOTAL_MS
      const byChat = new Map<string, Map<string, ThreadAnswer[] | { why: ThreadWhy; pc?: string }>>()
      for (const agentId of new Set(asked.map(p => p.chat.agentId))) {
        const mine = all.filter(p => p.chat.agentId === agentId)
        byChat.set(agentId, await ofChat(floorId, agentId, mine, deadline))
      }
      const budget = { left: THREAD_VIEW_MAX }
      const threads: Record<string, PromptThread> = {}
      for (const p of asked) {
        const got = byChat.get(p.chat.agentId)?.get(p.id)
        if (got === undefined) continue
        if (!Array.isArray(got)) {
          threads[p.id] = { state: 'unavailable', why: got.why, ...(got.pc ? { pc: got.pc } : {}) }
          continue
        }
        // the newest answers are picked first, and only those are hidden (the same rule the import dialog's conversation preview has), so a secret an agent printed is not carried to the page
        const shaped = shapeThread(got, budget)
        threads[p.id] = shaped.state === 'answers' ? { ...shaped, answers: shaped.answers.map(leaving) } : shaped
      }
      return { threads }
    },
  }
}
