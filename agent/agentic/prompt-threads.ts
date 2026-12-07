import { createReadStream, lstatSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { THREAD_ANSWER_MAX, THREAD_CUT_WORD, type ThreadItem } from '../../shared/prompt-threads.ts'
import type { RowFormat } from './chatview.ts'
import { CLAUDE_FORMAT } from './chatview.ts'
import { CODEX_FORMAT } from '../codex/rollout.ts'
import { typedByPerson } from './prompts-import.ts'

// F-457 slice 3: the READER of a chat's conversation for the answer thread of the Prompts tab (rules: shared/prompt-threads.ts). It streams the NEWEST part of a saved conversation (a Claude JSONL or a Codex rollout, through the same row
// converters the chat view uses, so a tool call, its result and the model's thinking never become text here) and keeps only what the thread needs: what a person typed and what the assistant said, as plain text, each cut to THREAD_ANSWER_MAX.
// It reads at most THREAD_TAIL_BYTES of a file, for at most THREAD_FILE_BUDGET_MS, keeps at most THREAD_ITEMS_KEPT messages (and THREAD_CHARS_KEPT characters) and says when it did not see the whole file (`partial`). A path that is not a plain
// file (a symlink, a pipe, a device) is never opened. Nothing is written, nothing is logged. What it read is kept in memory by file, size and time (a few files): the page asks again every few seconds while a chat works, and an unchanged
// file is not read twice; two asks for the same file at the same moment share one read.

export const THREAD_TAIL_BYTES = 16 * 1024 * 1024
export const THREAD_FILE_BUDGET_MS = 4_000
export const THREAD_ITEMS_KEPT = 1_500
const THREAD_CHARS_KEPT = 12_000_000
const MAX_LINE = 8 * 1024 * 1024
const CACHE_FILES = 4
/** What the reader remembers is dropped when nobody has asked for it for this long (a Prompts tab that was closed holds no memory), and the characters it remembers in all are bounded (F-457 review nit). */
export const CACHE_TTL_MS = 120_000
export const CACHE_CHARS_MAX = 24_000_000

export interface ChatTexts {
  items: ThreadItem[]
  /** Only part of the file was read: it is longer than the tail, the time ran out, or the oldest messages did not fit. */
  partial: boolean
}

/** What a conversation file holds: the messages of the person and of the assistant, oldest first. Null when the path is not a plain file or cannot be read at all. */
export async function readChatTexts(file: string, format: RowFormat, tailBytes = THREAD_TAIL_BYTES, budgetMs = THREAD_FILE_BUDGET_MS, itemsKept = THREAD_ITEMS_KEPT): Promise<ChatTexts | null> {
  let size = 0
  try {
    const st = lstatSync(file)
    if (!st.isFile()) return null
    size = st.size
  } catch {
    return null
  }
  let partial = size > tailBytes
  const start = partial ? size - tailBytes : 0
  const conv = format.make()
  const kept: ThreadItem[] = []
  let chars = 0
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
      if (++seen % 256 === 0 && Date.now() > deadline) {
        partial = true
        break
      }
      if (line.length === 0 || line.length > MAX_LINE) continue
      const row = format.parse(line)
      if (row === null) continue
      for (const op of conv.feed(row)) {
        if (op.op !== 'add') continue
        const item = op.item
        if (item.kind !== 'user' && item.kind !== 'assistant') continue
        if (item.kind === 'assistant' && item.error) continue
        if (item.text.length === 0) continue
        const time = item.at ? Date.parse(item.at) : NaN
        const cut = item.text.length > THREAD_ANSWER_MAX
        const text = cut ? cutAtAWord(item.text) : item.text
        kept.push({ kind: item.kind, id: item.id, at: Number.isNaN(time) ? null : time, text, cut, person: item.kind === 'user' && typedByPerson(item) })
        chars += text.length
        // a ring: the newest are kept (trimmed in steps, so each message is not moved)
        if (kept.length > itemsKept + 256 || chars > THREAD_CHARS_KEPT) {
          while (kept.length > itemsKept || chars > THREAD_CHARS_KEPT) {
            chars -= kept.shift()!.text.length
            partial = true
          }
        }
      }
    }
  } catch {
    // an unreadable file reads as what it gave so far: nothing is guessed
  } finally {
    lines.close()
    input.destroy()
  }
  return { items: kept, partial }
}

/** A text that is over the cap: the first THREAD_ANSWER_MAX characters, ended at the last space or line break within THREAD_CUT_WORD of the cap, so a key or a password cut in half by the cap is not shown as its first characters. */
export function cutAtAWord(text: string): string {
  const kept = text.slice(0, THREAD_ANSWER_MAX)
  const isSpace = (c: string) => c === ' ' || c === '\n' || c === '\t' || c === '\r'
  // the cap fell between two words: nothing is cut off a word
  if (isSpace(kept.at(-1)!) || isSpace(text[THREAD_ANSWER_MAX] ?? ' ')) return kept.trimEnd()
  for (let i = kept.length - 1; i > kept.length - 1 - THREAD_CUT_WORD && i > 0; i--) {
    if (isSpace(kept[i]!)) return kept.slice(0, i).trimEnd()
  }
  return kept
}

export const formatOf = (engine: 'claude' | 'codex'): RowFormat => (engine === 'codex' ? CODEX_FORMAT : CLAUDE_FORMAT)

export interface ChatTextReader {
  read(file: string, engine: 'claude' | 'codex'): Promise<ChatTexts | null>
}

/** The reader with its little memory (by file, size and time, a few files, forgotten after CACHE_TTL_MS, at most CACHE_CHARS_MAX characters in all) and its one-read-at-a-time rule per file. */
export function createChatTextReader(
  o: { read?: typeof readChatTexts; stat?: (file: string) => { size: number; mtimeMs: number } | null; now?: () => number; ttlMs?: number; charsMax?: number } = {},
): ChatTextReader & { /** How many files are remembered (for tests). */ cached(): number } {
  const run = o.read ?? readChatTexts
  const now = o.now ?? Date.now
  const ttl = o.ttlMs ?? CACHE_TTL_MS
  const charsMax = o.charsMax ?? CACHE_CHARS_MAX
  const stat =
    o.stat ??
    ((file: string) => {
      try {
        const st = lstatSync(file)
        return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null
      } catch {
        return null
      }
    })
  const cache = new Map<string, { sig: string; value: ChatTexts; used: number; chars: number }>()
  const flying = new Map<string, Promise<ChatTexts | null>>()
  let timer: ReturnType<typeof setTimeout> | null = null
  const sweep = () => {
    timer = null
    const t = now()
    for (const [file, e] of cache) if (t - e.used > ttl) cache.delete(file)
    if (cache.size > 0) arm()
  }
  // one timer at most, and it never keeps the process alive
  const arm = () => {
    if (timer === null) timer = setTimeout(sweep, ttl + 50).unref()
  }
  const trim = () => {
    let chars = 0
    for (const e of cache.values()) chars += e.chars
    // the oldest go first; the newest read always stays (one big file may be alone over the line)
    while (cache.size > CACHE_FILES || (chars > charsMax && cache.size > 1)) {
      const oldest = cache.keys().next().value as string
      chars -= cache.get(oldest)!.chars
      cache.delete(oldest)
    }
  }
  return {
    cached: () => cache.size,
    async read(file, engine) {
      const st = stat(file)
      if (st === null) return null
      const sig = `${st.size}:${st.mtimeMs}`
      const t = now()
      for (const [f, e] of cache) if (t - e.used > ttl) cache.delete(f)
      const hit = cache.get(file)
      if (hit && hit.sig === sig) {
        hit.used = t
        cache.delete(file)
        cache.set(file, hit)
        return hit.value
      }
      const key = `${file}\0${sig}`
      const going = flying.get(key)
      if (going) return going
      const p = run(file, formatOf(engine)).then(value => {
        if (value !== null) {
          cache.delete(file)
          cache.set(file, { sig, value, used: now(), chars: value.items.reduce((n, i) => n + i.text.length, 0) })
          trim()
          arm()
        }
        return value
      })
      flying.set(key, p)
      try {
        return await p
      } finally {
        flying.delete(key)
      }
    },
  }
}
