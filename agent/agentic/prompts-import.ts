import { createReadStream, lstatSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { isOrchestratorAgent, isPersonAssistant, type ConversationRecord, type Floor } from '../../shared/agentic.ts'
import { IMPORT_AHEAD_MS, IMPORT_KEY_RE, IMPORT_MIN_AT, MAX_PROMPTS_PER_FLOOR, PROMPT_TEXT_MAX, isoOk, normalizePromptText, type ImportRow } from '../../shared/prompts.ts'
import { CLAUDE_FORMAT } from './chatview.ts'
import { CONTINUE_TEXT } from './recover.ts'

// F-453 (his: "Import earlier prompts from this floor's chats"): the READER of the one-time, human-only import of old prompts. It reads the saved conversations of the chats of ONE floor that this machine holds (Claude's own JSONL files) and
// turns what a PERSON typed into rows for shared/prompts.ts importPrompts. It writes nothing, it keeps nothing, it logs nothing but counts; the rows are handed to the store by the route and are never sent to the page (the preview shows counts, chat
// names and dates only). Chats it cannot read here (on another PC, run by Codex or OpenCode, or with no saved file on this machine) are COUNTED in `notRead`, never guessed at.
// What counts as typed by a person: the chat view's own reading of a row (chatview.ts Converter): a `user` item with no sender and no relay class, not a slash command or a shell line, and not one of the two lines the APP types into a chat
// without any marker (the carry-on after a restart, and an agent task's brief). Everything another chat, the app (heartbeats, nudges), his Assistant (an order it passed on) or a goal answer wrote is left out, as are tool results, system
// lines and Claude's own summaries. The chats of a person's own Assistant and of the Orchestrator are not read at all (what is typed there is not a prompt of the floor: the live capture skips them too). A path that is not a plain file
// (a symlink, a pipe, a device) is never opened, and one file gets a time budget.

/** The most of one saved file that is read: the newest part (a conversation here can be hundreds of megabytes). */
export const IMPORT_TAIL_BYTES = 64 * 1024 * 1024
/** The most rows kept from one chat (a ring: the newest), and from the whole floor (a floor's list keeps 500, so no more can ever be used). */
export const IMPORT_ROWS_PER_CHAT = 1_000
export const IMPORT_ROWS_PER_FLOOR = MAX_PROMPTS_PER_FLOOR
/** The most time one file may take; what it gave by then is used and it is counted as read in part. */
export const IMPORT_FILE_BUDGET_MS = 20_000
/** A line longer than this is skipped without being decoded. */
const MAX_LINE = 8 * 1024 * 1024

export type Engine = ConversationRecord['engine']

/** One saved conversation of one chat of the floor. */
export interface ImportChat {
  agentId: string
  agentName: string
  engine: Engine
  sessionId: string
  /** The chat's home is this machine (no home PC, or this one). */
  here: boolean
}

export interface NotRead {
  /** Saved conversations of chats that live on another PC. */
  otherPc: number
  /** Saved conversations of chats run by Codex or OpenCode. */
  otherEngine: number
  /** Saved conversations with no file on this machine, or whose path is not a plain file. */
  missing: number
  /** Files read in part: longer than IMPORT_TAIL_BYTES (only their newest part was read), or too slow (read as far as the time allowed). */
  partial: number
}
export const noneNotRead = (): NotRead => ({ otherPc: 0, otherEngine: 0, missing: 0, partial: 0 })

/** The saved conversations of a floor's chats: each chat's current one and the ones it had before (conversationHistory), once each. A person's own Assistant and the Orchestrator give none (a personal Assistant's floor holds only that Assistant, so it gives nothing). */
export function importChats(floor: Pick<Floor, 'agents'> & { name?: string }, o: { engineOf: (agent: Floor['agents'][number]) => Engine; isHere: (homePc: string | null) => boolean }): ImportChat[] {
  const out: ImportChat[] = []
  const seen = new Set<string>()
  for (const a of floor.agents) {
    // the same two chats the live capture skips: what is typed there is not a prompt of the floor
    if (isPersonAssistant(a) || isOrchestratorAgent(floor.name ?? '', a)) continue
    const add = (engine: Engine, sessionId: string | null | undefined, homePc: string | null | undefined) => {
      if (!sessionId || seen.has(`${engine}:${sessionId}`)) return
      seen.add(`${engine}:${sessionId}`)
      out.push({ agentId: a.id, agentName: a.name, engine, sessionId, here: o.isHere(homePc ?? null) })
    }
    add(o.engineOf(a), a.sessionId, a.homePc)
    for (const h of a.conversationHistory ?? []) add(h.engine, h.sessionId, h.homePc)
  }
  return out
}

/** The two things the APP types into a chat with no marker the chat view could know: the carry-on after a restart, and an agent task's brief (shared/agent-tasks.ts briefOf, reviewBriefOf). Neither is a person's prompt. */
const APP_BRIEF = /^\s*\[Task (?:from the app|to check, from the app):/
const typedByTheApp = (text: string): boolean => text.trim() === CONTINUE_TEXT || APP_BRIEF.test(text)
/** THE test of "a person typed this" for a conversation's user row (the import's and the answer thread's, so they cannot disagree): no sender, no relay class, not a slash command or a shell line, and not one of the two lines the app types. */
export const typedByPerson = (item: { from?: unknown; relay?: unknown; command?: boolean; text: string }): boolean => !item.from && !item.relay && !item.command && !typedByTheApp(item.text)

export interface TypedPrompts {
  rows: Array<{ key: string; at: string; text: string; cut: boolean }>
  /** Only part of the file was read: it is longer than `tailBytes` (its newest part), or the time ran out. */
  partial: boolean
  /** The path is not a plain file (a symlink, a pipe, a device, a folder): it was not opened. */
  notFile?: true
}

/** What a saved file holds: the typed prompts, oldest first (at most the newest IMPORT_ROWS_PER_CHAT, each cut to what a prompt keeps), and whether only part of it was read. */
export async function readTypedPrompts(file: string, tailBytes = IMPORT_TAIL_BYTES, budgetMs = IMPORT_FILE_BUDGET_MS, now: number = Date.now()): Promise<TypedPrompts> {
  let size = 0
  try {
    // lstat, never stat: a symlink is not followed, and a pipe or a device (a path that never ends, or whose size says 0) is not opened
    const st = lstatSync(file)
    if (!st.isFile()) return { rows: [], partial: false, notFile: true }
    size = st.size
  } catch {
    return { rows: [], partial: false }
  }
  let partial = size > tailBytes
  const start = partial ? size - tailBytes : 0
  const conv = CLAUDE_FORMAT.make()
  let kept: Array<{ key: string; at: string; raw: string }> = []
  // the stream is kept so it can be destroyed: readline's close() does not close its input, and a file that stops early (the time budget) would leave its descriptor open
  const input = createReadStream(file, { start, encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  const deadline = Date.now() + budgetMs
  let first = true
  let seen = 0
  try {
    for await (const line of lines) {
      // the first line of a tail read starts in the middle of a row
      if (first && partial) {
        first = false
        continue
      }
      first = false
      if (++seen % 512 === 0 && Date.now() > deadline) {
        partial = true
        break
      }
      if (line.length === 0 || line.length > MAX_LINE) continue
      const row = CLAUDE_FORMAT.parse(line)
      if (row === null) continue
      for (const op of conv.feed(row)) {
        if (op.op !== 'add' || op.item.kind !== 'user') continue
        const item = op.item
        if (!typedByPerson(item) || !item.at) continue
        const time = Date.parse(item.at)
        if (Number.isNaN(time) || time < IMPORT_MIN_AT || time > now + IMPORT_AHEAD_MS) continue
        const at = new Date(time).toISOString()
        if (!isoOk(at) || !IMPORT_KEY_RE.test(item.id)) continue
        // cut BEFORE anything else is done with it: a text can be 20,000 characters, and only what a prompt keeps (and a little more, so the cut is noticed) is ever looked at
        kept.push({ key: item.id, at, raw: item.text.length > 2 * PROMPT_TEXT_MAX ? item.text.slice(0, 2 * PROMPT_TEXT_MAX) : item.text })
        // a ring: only the newest are kept (trimmed in steps, so each row is not moved)
        if (kept.length > 2 * IMPORT_ROWS_PER_CHAT) kept = kept.slice(-IMPORT_ROWS_PER_CHAT)
      }
    }
  } catch {
    // an unreadable file reads as what it gave so far: nothing is guessed
  } finally {
    lines.close()
    input.destroy()
  }
  const rows: TypedPrompts['rows'] = []
  for (const k of kept.slice(-IMPORT_ROWS_PER_CHAT)) {
    const t = normalizePromptText(k.raw)
    if (t !== null) rows.push({ key: k.key, at: k.at, text: t.text, cut: t.cut })
  }
  return { rows, partial }
}

/**
 * The import rows of a floor: for each saved conversation that this machine holds, what a person typed in it. `find` says where a conversation's file is (null: none here). One row is one prompt: its key is the row's own id, so a conversation
 * that was copied into a new session (resumed or brought in) gives the same keys and is counted once (the chat listed first keeps it). Only the newest IMPORT_ROWS_PER_FLOOR are kept: a floor's list holds no more.
 */
export async function readImportRows(chats: readonly ImportChat[], find: (sessionId: string) => string | null): Promise<{ rows: ImportRow[]; notRead: NotRead }> {
  const notRead = noneNotRead()
  const byKey = new Map<string, ImportRow>()
  for (const chat of chats) {
    if (chat.engine !== 'claude') {
      notRead.otherEngine++
      continue
    }
    if (!chat.here) {
      notRead.otherPc++
      continue
    }
    const file = find(chat.sessionId)
    if (file === null) {
      notRead.missing++
      continue
    }
    const got = await readTypedPrompts(file)
    if (got.notFile) {
      notRead.missing++
      continue
    }
    if (got.partial) notRead.partial++
    for (const r of got.rows) if (!byKey.has(r.key)) byKey.set(r.key, { key: r.key, at: r.at, agentId: chat.agentId, agentName: chat.agentName, text: r.text, ...(r.cut ? { cut: true } : {}) })
  }
  const rows = [...byKey.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-IMPORT_ROWS_PER_FLOOR)
  return { rows, notRead }
}
