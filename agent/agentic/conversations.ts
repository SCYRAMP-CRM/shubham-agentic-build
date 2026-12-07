import { createHash } from 'node:crypto'
import { crmCooldown } from '../claude/crm-cooldown.ts'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { CrmNode, CrmUpload, CrmUploadStart } from '../../shared/crm-files.ts'
import { BROWSER_PRIVATE_MARK } from '../../shared/browser.ts'
import { PHONE_PRIVATE_MARK, PHONE_SHOTS_DIR } from '../../shared/phone-private.ts'
import { SSH_PRIVATE_MARK } from '../../shared/ssh-assist.ts'
import { writeAtomic } from '../config.ts'

// F-211, stage 1 (orders obd04, o63c5 and o7472; Shubham's own answers, 13 Nov 2026): every floor chat's conversation (its Claude Code JSONL) is kept in two places, on the PC
// and in the CRM files drive: project "Conversations" › <owner> › <PC> › <floor> › <agent> › <sessionId> › part-0001.jsonl, part-0002.jsonl, … and manifest.json. His choices:
// plain JSONL with readable names (no encryption), all floors, one way only (the drive is a copy: nothing is read back and nothing on the PC is changed), no automatic carry-on
// and no hand-back. The files are not shared by link (the CRM's own "anyone with the link" policy is skipped for them; the CRM itself still shows every file to its organisation).
//
// How: the hub (or a PC on its own) holds every PC's copy of every session's JSONL (F-021), so it alone sends. Every few seconds it looks at each session's file; what the file
// grew by goes up as a PART when 8 MiB is waiting (a backlog goes in parts of up to 64 MiB), when the file has been quiet for 10 minutes, at the latest an hour after its first
// waiting byte, or 30 s after the chat stopped. A part always ends at the end of a row. Parts go through the drive's resumable uploads (od0b1: a journal, retries for ever, md5
// checked) in an engine of their own (index.ts: its own waiting folder, so they never show in the page's uploads list). One part of a session is on its way at a time, and at
// most a few in all. claude only appends to its file; a copy that is shorter, or differs before the bytes already sent (F-021 replaced a diverged copy whole), starts again from
// its first byte as a new EPOCH. manifest.json (a new version of the same file each time: once everything that waited is up, and every 5 minutes while a long backlog goes)
// lists the parts the CRM has, in order, with their byte ranges and sha256: the parts of the last epoch, joined in that order, are the conversation.
//
// F-456 (7 Dec 2026, hub load: "connecting, connecting"), A: while the CRM did not answer, a part was copied (read, blanked, hashed, written) on the agent's main thread and then
// refused at the upload, and the next tick, 5 s later, copied the same range again, for every session due: 47% of that thread. Now a failure waits: a session whose copy or
// upload failed is not tried again for 1 minute, doubling to 30 minutes (only a part that went up starts it over), and a CRM that does not answer (the network, a 5xx, a 429)
// stops the whole pass at once and every pass for 1 minute, doubling to 15 minutes (only an upload the CRM took starts it over): nothing is copied or asked while it waits.

/** The CRM project the conversations go into. */
export const CONVERSATIONS_PROJECT = 'Conversations'

export interface ConvSession {
  sessionId: string
  /** Its folder's names: the chat's owner (username), the PC it ran on, its floor and its agent. */
  owner: string
  pc: string
  floor: string
  agent: string
  /** Its claude is running now (once it has stopped, what waits goes up soon). */
  running: boolean
}

/** What this needs of the CRM files drive (agent/crm-files/service.ts) and of the CRM. */
export interface ConvDrive {
  children(id: string): Promise<{ children: CrmNode[] }>
  folder(parent: string, name: string): Promise<CrmNode>
  /** POST org/projects {name}: the drive shows it once its listing is read again (seconds). */
  createProject(name: string): Promise<void>
}

/** What this needs of the uploads in parts (agent/crm-files/uploads.ts). */
export interface ConvUploads {
  addFile(p: Omit<CrmUploadStart, 'size'>, file: string): Promise<CrmUpload>
  get(id: string): CrmUpload
}

export interface ConvRules {
  /** A part goes up once this much waits. */
  readyBytes: number
  /** The most one part holds (a longer row still goes whole). */
  maxPart: number
  /** Or once the file has been quiet this long, */
  quietMs: number
  /** or at the latest this long after its first waiting byte, */
  maxWaitMs: number
  /** or this long after the chat stopped. */
  endedQuietMs: number
  /** manifest.json is written again as soon as all that waited is up, and at least this often while a long backlog goes. */
  manifestEveryMs: number
  /** Parts and manifests on their way at once, in all. */
  maxInFlight: number
  /** F-456 A: a session whose copy or upload failed is not tried again for this long, doubling at each failure up to `failWaitCapMs`; a part that went up starts it over. */
  failWaitMs: number
  failWaitCapMs: number
  /** F-456 A: while the CRM does not answer nothing is copied or asked, for this long, doubling at each failure up to `crmWaitCapMs`; an upload the CRM took starts it over. */
  crmWaitMs: number
  crmWaitCapMs: number
  /** F-456 D: a chat that has no file on this PC is not looked for in every project folder again for this long (a file that appears is found within it). */
  fileMissMs: number
}

export const CONV_RULES: ConvRules = {
  readyBytes: 8 * 1024 * 1024,
  maxPart: 64 * 1024 * 1024,
  quietMs: 10 * 60_000,
  maxWaitMs: 60 * 60_000,
  endedQuietMs: 30_000,
  manifestEveryMs: 5 * 60_000,
  maxInFlight: 4,
  failWaitMs: 60_000,
  failWaitCapMs: 30 * 60_000,
  crmWaitMs: 60_000,
  crmWaitCapMs: 15 * 60_000,
  fileMissMs: 30_000,
}

export interface ConversationsOptions {
  /** This module's own folder in the agent's state: conversations.json (what was sent) and parts/ (a part while it is handed to the uploads). */
  dir: string
  sessions(): ConvSession[]
  /** The session's JSONL on this PC, or null. */
  fileOf(sessionId: string): string | null
  drive: ConvDrive
  uploads: ConvUploads
  /** The switch: false = nothing is looked at or sent. */
  on(): boolean
  /** The CRM is signed in on this PC: nothing is tried while it is not. */
  signedIn(): boolean
  rules?: Partial<ConvRules>
  now?: () => number
  /** How often the files are looked at (ms); 0: never by itself (tests call tick). */
  tickMs?: number
  log?: { info(m: string): void; warn(m: string): void }
  /** Test seam: what copies a part (default: copyPartAsync, at COPY_PACE). A bare string is the sha256; the mark of the end of the file is then taken afterwards, as before F-456. */
  copy?: (file: string, from: number, to: number, out: string, hidden: Set<string>) => string | CopyResult | Promise<string | CopyResult>
}

interface Part {
  n: number
  epoch: number
  from: number
  to: number
  sha256: string
  pc: string
  at: string
  uploadId?: string
  done?: boolean
  fileId?: string
  failed?: string
  /** The uploads engine no longer knows its upload (an agent restart dropped an ended one): the folder is looked at, and it goes again if the CRM does not have it. */
  lost?: boolean
}

interface Sess {
  owner: string
  pc: string
  floor: string
  agent: string
  /** The session's folder in the drive (a node id) and its names, once made. */
  folder?: string
  path?: string[]
  epoch: number
  /** The next part's number (never reused, across epochs). */
  next: number
  /** Bytes of the file (this epoch) that are in a part, sent or on its way. */
  sent: number
  /** sha1 of the (at most) 4 KiB before `sent`: the file still holds what was sent. */
  mark?: string
  parts: Part[]
  manifest?: { fileId?: string; uploadId?: string; parts: number; at: number; failed?: string }
  /** The tool ids of rows that were blanked (the newest HIDDEN_KEEP): a row that answers one is blanked too, also in a later part. */
  hidden?: string[]
}

interface State {
  v: 1
  project?: string
  projectAskedAt?: number
  sessions: Record<string, Sess>
}

export interface ConvSessionStatus {
  sessionId: string
  owner: string
  pc: string
  floor: string
  agent: string
  folder: string[] | null
  epoch: number
  /** Bytes of the file now, and how many of them are in parts the CRM has. */
  size: number | null
  inDrive: number
  parts: number
  waitingParts: number
  error: string | null
}

export interface ConvStatus {
  on: boolean
  project: string | null
  sessions: ConvSessionStatus[]
}

export interface Conversations {
  /** One look at every session (one at a time; a call while one runs waits for it). */
  tick(): Promise<void>
  status(): ConvStatus
  close(): void
}

const KEY_SAFE = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').slice(0, 24)
/** A folder name the CRM and every PC's file system take: no path or reserved characters, no control characters, at most 100 characters. */
export function folderName(s: string): string {
  // oxlint-disable-next-line no-control-regex
  const t = s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 100)
  return t && !/^\.+$/.test(t) ? t : '-'
}
export const partName = (n: number) => `part-${String(n).padStart(4, '0')}.jsonl`

function readAt(file: string, from: number, length: number): Buffer {
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(Math.max(0, length))
    let got = 0
    while (got < length) {
      const n = readSync(fd, buf, got, length - got, from + got)
      if (n <= 0) break
      got += n
    }
    return got === length ? buf : buf.subarray(0, got)
  } finally {
    closeSync(fd)
  }
}

/** sha1 of the (at most) 4 KiB before `offset`. */
export function markAt(file: string, offset: number): string {
  const from = Math.max(0, offset - 4096)
  return createHash('sha1').update(readAt(file, from, offset - from)).digest('hex')
}

/**
 * F-456 B (the independent review, 7 Dec 2026): a copy reads its file in several steps with the event loop running between them, and the hub's own mirror may RENAME a new file over the file
 * between two steps (mirror.ts replacer). A part made of two versions can let an answer through whose call, blanked in the other version, this copy never saw. So every step is read from the file
 * it was started on: which file that is, is its device, file number and birth time (an append changes none of them), asked of the very handle the step reads. A rename-over always gives the new
 * file ANOTHER FILE NUMBER (the old file is still there, set aside, when the new one is renamed in: mirror.ts replacer, writeAtomic); the birth time changes with it on most file systems, but on NTFS
 * the replacer's swap gives the new file the OLD file's birth time (the name's tunnelling), so there the file number is what tells the two apart: it is never left out of the identity.
 */
export const identOf = (st: { dev: bigint; ino: bigint; birthtimeNs: bigint }): string => `${st.dev}:${st.ino}:${st.birthtimeNs}`
export function identityOf(file: string): string {
  const fd = openSync(file, 'r')
  try {
    return identOf(fstatSync(fd, { bigint: true }))
  } finally {
    closeSync(fd)
  }
}
const REPLACED = 'the conversation file was replaced while its part was being copied; nothing of it is kept'
/**
 * A part that does not begin at the start of a row, or does not end at the end of one, in the file the copy read (the file was replaced after the part was cut, so its ends belong to another
 * version: the rest of a private row would be in the next part with no mark in it, and go out as an ordinary row). Nothing is kept of such a copy; the next pass cuts the part again.
 */
const boundaryError = (what: string, side: 'start' | 'end'): Error => Object.assign(new Error(`the conversation file changed after its part was cut: ${what}; nothing of it is kept`), { partBoundary: side })
const boundarySide = (e: unknown): 'start' | 'end' | null => {
  const side = e && typeof e === 'object' ? (e as { partBoundary?: unknown }).partBoundary : undefined
  return side === 'start' || side === 'end' ? side : null
}
const isBoundary = (e: unknown): boolean => boundarySide(e) !== null
/** readAt, from the file whose identity is `ident` only: another file there (a replacement) throws, and nothing is read from it. */
function readSame(file: string, from: number, length: number, ident: string): Buffer {
  const fd = openSync(file, 'r')
  try {
    if (identOf(fstatSync(fd, { bigint: true })) !== ident) throw new Error(REPLACED)
    const buf = Buffer.allocUnsafe(Math.max(0, length))
    let got = 0
    while (got < length) {
      const n = readSync(fd, buf, got, length - got, from + got)
      if (n <= 0) break
      got += n
    }
    return got === length ? buf : buf.subarray(0, got)
  } finally {
    closeSync(fd)
  }
}
/** markAt, from the file whose identity is `ident` only. */
function markSame(file: string, offset: number, ident: string): string {
  const from = Math.max(0, offset - 4096)
  const bytes = readSame(file, from, offset - from, ident)
  if (bytes.length !== offset - from) throw new Error('the conversation file is shorter than it was a moment ago')
  return createHash('sha1').update(bytes).digest('hex')
}

/** What a copy of a part gives: the sha256 of what it wrote, and the mark (markAt) of the file at its end, taken from the very file it read. */
export interface CopyResult {
  sha256: string
  mark: string
}

/**
 * Where a part that starts at `from` ends: just after the last newline at or before `limit`; when there is none (one row longer than the most a part holds), just after the next
 * newline before `size`; `from` when the file has no whole row after `from` yet.
 */
export function partEnd(file: string, from: number, limit: number, size: number): number {
  const CHUNK = 64 * 1024
  for (let end = limit; end > from;) {
    const start = Math.max(from, end - CHUNK)
    const nl = readAt(file, start, end - start).lastIndexOf(0x0a)
    if (nl !== -1) return start + nl + 1
    end = start
  }
  for (let start = limit; start < size;) {
    const end = Math.min(size, start + CHUNK)
    const nl = readAt(file, start, end - start).indexOf(0x0a)
    if (nl !== -1) return start + nl + 1
    start = end
  }
  return from
}

/**
 * Order o7e1e (Shubham, on the Browser, F-220: "Includes ensure data privacy."): a row that holds a page's address or text never goes to the CRM.
 * Those are the browser tools' calls (their address) and their answers (marked BROWSER_PRIVATE_MARK, in the user row and its api-request-blob
 * row alike). The row's own bytes are replaced by as many bytes of a stand-in (a small JSON object, then spaces, the line's end kept), so a part
 * is still bytes [from, to) of the file in length: the manifest's ranges and the size check of a part already in the drive still hold.
 *
 * Order oae15 (Shubham, 14 Nov 2026, on phone control: "Yes to both, start"): his phone's rows are kept off the CRM the same way. Those are the
 * calls of phone_screen and phone_control (what is typed), their answers (marked PHONE_PRIVATE_MARK: the screen's words), and a screenshot the
 * chat opened: a row that names a file in the phone's shots folder, and then the answer to that call, found by its tool id (Claude Code's answer
 * row holds the picture but not the file's name). Every tool id in a blanked row is remembered (`hidden`), so a later row that answers one of
 * them is blanked as well, also when it falls into the next part.
 */
/**
 * A CALL of one of these tools in a row, never its definition in a tool list (the request's tool schemas, a deferred-tools list): Claude
 * Code's tool_use block {"type":"tool_use","id":…,"name":"mcp__<server>__<tool>","input":…}, Codex's function_call ("<server>__<tool>"
 * then "arguments") and Codex's tool events ({"server":…,"tool":"<tool>"}).
 */
const callOf = (tools: string) =>
  new RegExp(
    `"type"\\s*:\\s*"tool_use"[^{}]{0,300}?"name"\\s*:\\s*"(?:mcp__)?[^"]{1,100}__(?:${tools})"` +
      `|"name"\\s*:\\s*"(?:mcp__)?[^"]{1,100}__(?:${tools})"\\s*,\\s*"(?:input|arguments)"\\s*:` +
      `|"tool"\\s*:\\s*"(?:${tools})"`,
  )
// The names the calls are looked for by (also the first, cheap, look at a row: see GATE below).
const BROWSER_TOOLS = ['browser_open', 'browser_read']
const PHONE_TOOLS = ['phone_screen', 'phone_control']
const UI_TOOLS = ['ui_control']
const SSH_TOOLS = ['ssh_open', 'ssh_read', 'ssh_type', 'ssh_close']
const BROWSER_CALL = callOf(BROWSER_TOOLS.join('|'))
const PHONE_CALL = callOf(PHONE_TOOLS.join('|'))
// The shots folder's name, then a slash or one to four backslashes (a path in a row is escaped once or twice), then the file's name.
const PHONE_SHOT = new RegExp(`${PHONE_SHOTS_DIR}(?:\\\\{1,4}|/)shot-`)
/**
 * A tool call's id (Claude Code: "id":"toolu_…"; Codex: "call_id":"call_…"), and the id a later row about that call names (its answer's
 * "tool_use_id", a progress row's "toolUseID", or Codex's "call_id").
 */
const CALL_ID = /"(?:id|call_id)"\s*:\s*"((?:toolu|call)_[A-Za-z0-9_-]{4,100})"/g
const ANSWER_ID = /"(?:tool_use_id|toolUseID|call_id)"\s*:\s*"((?:toolu|call)_[A-Za-z0-9_-]{4,100})"/g
/** The most tool ids a session remembers (the newest). */
const HIDDEN_KEEP = 200
/**
 * Kept with the ids once a session has had a private row: from then on its compaction summaries are blanked too (Claude Code writes them
 * itself, asked for detail, and they can quote a screen or a page word for word), and so is the request that carries one.
 */
const PRIVATE_SEEN = '@private'
const SUMMARY = /"isCompactSummary"\s*:\s*true|This session is being continued from a previous conversation/
const STAND_IN = Buffer.from('{"type":"private","note":"A row of the Browser or of the phone (a page, a screen or what was typed): kept on the PC only."}')
/**
 * Order o9d97 (the overlay Assistant uses the Browser's tabs with ui_control): its calls that act in a tab (a b-ref, so what it typed there) or open
 * an address in one (browse) hold the page's address or words too. Its answers carry the mark (the Browser part of the screen).
 */
const UI_CALL = callOf(UI_TOOLS.join('|'))
const UI_IN_BROWSER = /"action"\s*:\s*"browse"|"ref"\s*:\s*"b\d{1,5}"/
/** Order o68f0: an SSH terminal's rows: the calls (what is typed, where) and their answers (marked SSH_PRIVATE_MARK: the terminal's text). */
const SSH_CALL = callOf(SSH_TOOLS.join('|'))
/** Order o68f0, slice 2: ui_control typing into the SSH terminal through the screen (ref s1). */
const UI_IN_SSH = /"ref"\s*:\s*"s\d{1,3}"/
const privateText = (s: string): boolean =>
  // oc65c: per-token Quick fragments can split a private marker across rows. The full final/cancelled answer is a separate canonical row;
  // keep intermediate fragments on the PC only, so a fragment of a private answer cannot bypass the normal full-row checks below.
  /"type"\s*:\s*"quick-delta"/.test(s) ||
  s.includes(BROWSER_PRIVATE_MARK) ||
  BROWSER_CALL.test(s) ||
  (UI_CALL.test(s) && (UI_IN_BROWSER.test(s) || UI_IN_SSH.test(s))) ||
  s.includes(PHONE_PRIVATE_MARK) ||
  PHONE_CALL.test(s) ||
  PHONE_SHOT.test(s) ||
  s.includes(SSH_PRIVATE_MARK) ||
  SSH_CALL.test(s)
/**
 * F-456 B: the first, cheap look at a row. Every check of privateText, answersHidden and SUMMARY needs one of these literals in the row (a mark, a tool's name, the quick fragment's type, the
 * phone shots' folder, a tool id's key, a compaction summary's words), so a row with none of them is not private and goes through as it is: no regex, no second look. ONE regex of plain
 * literals instead of nine, and the rows that hit it (a few in a hundred) go through the full checks, which are untouched: the answer is the same for every row. GATE_IDS adds the keys of a
 * tool id (a session that has blanked a row), GATE_ALL the words of a compaction summary (a session that has had a private row: PRIVATE_SEEN). The literals come from the same constants the
 * checks are made of; a test pins that no private row misses its gate.
 */
const literal = (x: string) => x.replace(/[.*+?^${}()|[\]\\\-/]/g, '\\$&')
const GATE_BASE_LITERALS = ['quick-delta', BROWSER_PRIVATE_MARK, PHONE_PRIVATE_MARK, SSH_PRIVATE_MARK, PHONE_SHOTS_DIR, ...BROWSER_TOOLS, ...PHONE_TOOLS, ...UI_TOOLS, ...SSH_TOOLS]
const GATE_ID_LITERALS = ['tool_use_id', 'toolUseID', 'call_id']
const GATE_SUMMARY_LITERALS = ['isCompactSummary', 'This session is being continued from a previous conversation']
const gateOf = (words: string[]) => new RegExp(words.map(literal).join('|'))
export const GATE_BASE = gateOf(GATE_BASE_LITERALS)
export const GATE_IDS = gateOf([...GATE_BASE_LITERALS, ...GATE_ID_LITERALS])
export const GATE_ALL = gateOf([...GATE_BASE_LITERALS, ...GATE_ID_LITERALS, ...GATE_SUMMARY_LITERALS])
/** The gate for a session in this state: what the checks can find depends on what it has hidden so far. */
const gateFor = (hidden: ReadonlySet<string>): RegExp => (hidden.has(PRIVATE_SEEN) ? GATE_ALL : hidden.size ? GATE_IDS : GATE_BASE)
export const privateRow = (row: Buffer): boolean => {
  const s = row.toString('latin1')
  return GATE_BASE.test(s) && privateText(s)
}
/** True when the row answers a tool call whose row was blanked. */
const answersHidden = (s: string, hidden: ReadonlySet<string>): boolean => {
  if (!hidden.size) return false
  for (const m of s.matchAll(ANSWER_ID)) if (hidden.has(m[1])) return true
  return false
}
export function blankRow(row: Buffer): Buffer {
  let end = row.length
  if (end && row[end - 1] === 0x0a) end--
  if (end && row[end - 1] === 0x0d) end--
  const out = Buffer.alloc(row.length, 0x20)
  const stand = STAND_IN.length <= end ? STAND_IN : Buffer.from('{}')
  if (stand.length <= end) stand.copy(out, 0)
  row.copy(out, end, end)
  return out
}

/**
 * Copies bytes [from, to) of `file` into `out` (the Browser's and the phone's rows blanked, the same length), and gives the sha256 of what it wrote.
 * `hidden`: the tool ids of blanked rows so far (the session's); this adds to it.
 *
 * F-456 B: one step is at most 1 MiB (read, rows looked at, hashed, written) and the generator gives control back after each, so `copyRange` (all the steps in a row) and `copyRangeAsync`
 * (the event loop runs between them) are the same code and write the same bytes. A step is ~10 ms; a pass can no longer hold the agent's main thread for a whole part (up to 64 MiB).
 */
function* copySteps(file: string, from: number, to: number, out: string, hidden: Set<string>, gated = true): Generator<number, CopyResult, undefined> {
  const ident = identityOf(file)
  // The byte before the part is a line end (a part starts at a row's start), read from the file the copy started on.
  if (from > 0) {
    const before = readSame(file, from - 1, 1, ident)
    if (before.length !== 1 || before[0] !== 0x0a) throw boundaryError('the part does not begin at the start of a row', 'start')
  }
  const hash = createHash('sha256')
  mkdirSync(path.dirname(out), { recursive: true })
  writeFileSync(out, '')
  const fdOut = openSync(out, 'a')
  // The row begun at the end of the last chunk read (a part holds whole rows; a row may cross chunks).
  let carry: Buffer[] = []
  const put = (b: Buffer) => {
    hash.update(b)
    writeFileSync(fdOut, b)
  }
  const row = (pieces: Buffer[]) => {
    const r = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces)
    const s = r.toString('latin1')
    // F-456 B: a row with none of the literals the checks need is not private (see GATE_BASE): no check is made of it.
    if (gated && !gateFor(hidden).test(s)) return r
    if (!privateText(s) && !answersHidden(s, hidden) && !(hidden.has(PRIVATE_SEEN) && SUMMARY.test(s))) return r
    // Newest last (the session keeps the newest HIDDEN_KEEP): an id seen again moves to the end, and so does the session's private flag.
    const keep = (id: string) => {
      hidden.delete(id)
      hidden.add(id)
    }
    for (const m of s.matchAll(CALL_ID)) keep(m[1])
    for (const m of s.matchAll(ANSWER_ID)) if (hidden.has(m[1])) keep(m[1])
    keep(PRIVATE_SEEN)
    return blankRow(r)
  }
  try {
    for (let at = from; at < to;) {
      const chunk = readSame(file, at, Math.min(COPY_STEP, to - at), ident)
      if (!chunk.length) throw new Error('the conversation file is shorter than it was a moment ago')
      at += chunk.length
      const outs: Buffer[] = []
      let start = 0
      for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
        outs.push(row([...carry, chunk.subarray(start, nl + 1)]))
        carry = []
        start = nl + 1
      }
      if (start < chunk.length) carry.push(chunk.subarray(start))
      if (outs.length) put(outs.length === 1 ? outs[0] : Buffer.concat(outs))
      yield chunk.length
    }
    // A last row with no line end: a part always ends with one (partEnd cuts just after a newline), so this part's end is not where the file it was cut from ends a row: refused, never sent.
    if (carry.length) throw boundaryError('the part does not end at the end of a row', 'end')
    // The mark of this end of the file, from the same file as every step (a file put in its place since throws): what the next pass compares to know the file is still this one.
    const mark = markSame(file, to, ident)
    return { sha256: hash.digest('hex'), mark }
  } finally {
    closeSync(fdOut)
  }
}
/** The most one step of a copy reads. */
const COPY_STEP = 1024 * 1024

export function copyRange(file: string, from: number, to: number, out: string, hidden: Set<string> = new Set()): string {
  const steps = copySteps(file, from, to, out, hidden)
  for (;;) {
    const r = steps.next()
    if (r.done) return r.value.sha256
  }
}

/** The reference for the gate's test: every row goes through the full checks, as before F-456 B (the same bytes are expected). */
export function copyRangeUngated(file: string, from: number, to: number, out: string, hidden: Set<string> = new Set()): string {
  const steps = copySteps(file, from, to, out, hidden, false)
  for (;;) {
    const r = steps.next()
    if (r.done) return r.value.sha256
  }
}

export interface CopyPace {
  /** The most bytes a second one copy takes (0: no limit). The wait is a timer, so the event loop is free meanwhile. */
  bytesPerSec: number
  /** Asked after each step: true stops the copy (the app is closing); the temp file is closed and an error says so. */
  stop?: () => boolean
}
/** The pace of the conversation copy (F-456 B): a part of 64 MiB takes ~8 s (the backup of a busy day is ~2 MiB a second), and in all that time the event loop runs between the steps. */
export const COPY_PACE: CopyPace = { bytesPerSec: 8 * 1024 * 1024 }

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve))
const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** `copyRange`, with the event loop let go after each 1 MiB step and the copy held to `pace.bytesPerSec`: the same bytes and the same sha256. */
export async function copyRangeAsync(file: string, from: number, to: number, out: string, hidden: Set<string> = new Set(), pace: CopyPace = COPY_PACE): Promise<string> {
  return (await copyPartAsync(file, from, to, out, hidden, pace)).sha256
}

/** copyRangeAsync with the mark of the file's end as well (see CopyResult); a file replaced meanwhile throws. */
export async function copyPartAsync(file: string, from: number, to: number, out: string, hidden: Set<string> = new Set(), pace: CopyPace = COPY_PACE): Promise<CopyResult> {
  const steps = copySteps(file, from, to, out, hidden)
  const t0 = Date.now()
  let bytes = 0
  try {
    for (;;) {
      const r = steps.next()
      if (r.done) return r.value
      bytes += r.value
      if (pace.stop?.()) throw new Error('the copy was stopped')
      // Behind the pace: the time those bytes are allowed is not over yet. Not behind: still give the loop a turn.
      const early = pace.bytesPerSec > 0 ? (bytes / pace.bytesPerSec) * 1000 - (Date.now() - t0) : 0
      if (early >= 1) await sleepFor(early)
      else await nextTurn()
    }
  } finally {
    steps.return({ sha256: '', mark: '' })
  }
}

/**
 * What is this PC's own, though it was thrown by a call that goes to the CRM (the uploads engine is mostly local: its queue cap, its disk, its temp file): never the CRM not answering. By the
 * CrmFilesError code (nospace 507, toomany 429 = the local queue cap, toolarge, badname, ...) or a file system error's.
 */
export const LOCAL_ERROR_CODES = ['nospace', 'toomany', 'toolarge', 'badname', 'blocked', 'unsupported', 'driver-missing', 'ENOENT', 'EBUSY', 'EACCES', 'EPERM', 'ENOSPC', 'EMFILE', 'ENFILE', 'EISDIR', 'ENOTDIR', 'EROFS', 'EEXIST', 'EIO'] as const
/** The codes a failed connection carries (on the error, or on its cause: undici's "fetch failed" has the real one there). */
export const NETWORK_ERROR_CODES = ['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED'] as const
const NETWORK_CODES = new Set<string>(NETWORK_ERROR_CODES)
/** The statuses that say the CRM is busy (429, 408) or is not there (a gateway's 502, 503, 504); a 500 or a 4xx is one request's. */
const DOWN_STATUSES = new Set([429, 408, 502, 503, 504])

export function createConversations(o: ConversationsOptions): Conversations {
  const rules: ConvRules = { ...CONV_RULES, ...o.rules }
  const now = o.now ?? Date.now
  const stateFile = path.join(o.dir, 'conversations.json')
  const partsDir = path.join(o.dir, 'parts')
  const state: State = load()
  /** In memory only: per session, when its file was last seen to grow, how big it was, when its first waiting byte was seen, its last error. */
  const seen = new Map<string, { size: number; grewAt: number; waitingSince?: number; error?: string }>()
  const fileCache = new Map<string, string>()
  const copy = o.copy ?? ((file, from, to, out, hidden) => copyPartAsync(file, from, to, out, hidden, { ...COPY_PACE, stop: () => closed }))
  /** F-456 A, in memory only: per session, when it may be tried again after a failure (`step` counts the failures since a part went up); and when the CRM may be asked again. */
  const hold = new Map<string, { until: number; step: number; wait: number; crm: boolean; down: boolean; at: number }>()
  /** When something last went up (any session): a session that met the CRM not answering, and meets it again after that, has its own trouble. */
  let lastUploadAt = -Infinity
  let crmFails = 0
  let crmUntil = 0
  let crmWait = 0
  /** A wait that is not over: `until` is ahead, and by no more than the wait itself (a clock stepped back never keeps a session, or the whole backup, waiting for the skew). */
  const stillWaiting = (until: number, wait: number) => now() < until && until - now() <= wait
  let dirty = false
  let running: Promise<void> | null = null
  let closed = false

  function load(): State {
    try {
      const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as State
      if (raw && raw.v === 1 && raw.sessions && typeof raw.sessions === 'object') return raw
    } catch {
      // No state yet (or an unreadable one: started over; the CRM's names then move on, see `addPart`).
    }
    return { v: 1, sessions: {} }
  }
  function save() {
    if (!dirty) return
    try {
      mkdirSync(o.dir, { recursive: true })
      writeAtomic(stateFile, JSON.stringify(state))
      dirty = false
    } catch (e) {
      o.log?.warn(`conversations: what was sent could not be saved (${e instanceof Error ? e.message : String(e)})`)
    }
  }
  const sessOf = (s: ConvSession): Sess => {
    let st = state.sessions[s.sessionId]
    if (!st) {
      st = { owner: s.owner, pc: s.pc, floor: s.floor, agent: s.agent, epoch: 0, next: 1, sent: 0, parts: [] }
      state.sessions[s.sessionId] = st
      dirty = true
    }
    return st
  }
  /** Says each different trouble of a session once (the log is not filled with the same line every few seconds). */
  function trouble(sid: string, what: string) {
    // F-371: while the app is waiting out a 429 the one line is the cooldown's own (agent/claude/crm-cooldown.ts), not one per chat; nothing is recorded, so a trouble that is still there afterwards is said then.
    if (crmCooldown.active()) return
    const v = seen.get(sid)
    if (v && v.error === what) return
    if (v) v.error = what
    else seen.set(sid, { size: -1, grewAt: now(), error: what })
    o.log?.warn(`conversations: chat ${sid.slice(0, 8)}: ${what}`)
  }
  /** A call to the drive or the uploads: what it throws is marked as the CRM's side (a failure of a file of this PC is not). */
  async function viaCrm<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (e) {
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { viaCrm: true })
    }
  }
  /**
   * What is this PC's own, though it was thrown by a call that goes to the CRM (the uploads engine is mostly local: its queue cap, its disk, its temp file): never the CRM not answering
   * (the independent review, 7 Dec 2026). By the CrmFilesError code (nospace 507, toomany 429 = the local queue cap, toolarge, badname, ...) or a file system error's.
   */
  const LOCAL_CODES = new Set<string>(LOCAL_ERROR_CODES)
  /**
   * The CRM did not answer: the drive said so (code crm-down, which is a 502), the network failed (a network error code, or undici's own TypeError "fetch failed"), a time-out, it is busy (429, 408), or a
   * gateway says it is not there (502, 503, 504). Nothing else: an error with no status and no code of the kind (a TypeError of a bug), a 500 or another 4xx/5xx is about one request, so it is that
   * session's own (the independent review, 7 Dec 2026: a session that fails the same way every time must not hold up every other session's backup); a trouble of this PC's is not the CRM either.
   */
  const crmDown = (e: unknown): boolean => {
    const err = e as { viaCrm?: unknown; status?: unknown; code?: unknown; cause?: { code?: unknown } | null; name?: unknown; message?: unknown } | null
    if (!err?.viaCrm) return false
    const code = typeof err.code === 'string' ? err.code : ''
    if (LOCAL_CODES.has(code)) return false
    if (code === 'crm-down' || NETWORK_CODES.has(code)) return true
    if (typeof err.cause?.code === 'string' && NETWORK_CODES.has(err.cause.code)) return true
    if (err instanceof TypeError && err.message === 'fetch failed') return true
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return true
    return typeof err.status === 'number' && DOWN_STATUSES.has(err.status)
  }
  const waitText = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`)
  /**
   * A part (or manifest) of this session went up: its waits start over, and so do the CRM's if it had any. The CRM answered, so every session that waits only because it met the CRM not answering is
   * let go at once (the third review, LOW2: after an outage each of them waited its own doubled wait, up to 45 min, with the CRM back); its steps stay, so that one that meets it again is known.
   * A session that waits after ITS OWN failure (a refusal, a bug) is not let go by another session's success: it waits its own wait, and its steps go on doubling (the second review).
   */
  function uploaded(sid: string) {
    hold.delete(sid)
    for (const h of hold.values()) {
      if (!h.crm) continue
      h.until = 0
      h.crm = false
    }
    lastUploadAt = now()
    if (crmFails) o.log?.info('conversations: the CRM answers again')
    crmFails = 0
    crmUntil = 0
    crmWait = 0
  }
  /** A failure: this session waits (1 min, doubling to 30), and when it was the CRM, no session is looked at (1 min, doubling to 15). Said once per step. */
  function failed(sid: string, e: unknown) {
    const prev = hold.get(sid)
    const step = prev ? prev.step + 1 : 0
    const looksDown = crmDown(e)
    // It met the CRM not answering before, something went up AFTER that (the CRM answers others), and it meets it again: this is one request the CRM cannot answer: that session's own trouble.
    const again = looksDown && !!prev?.down && lastUploadAt > prev.at
    const down = looksDown && !again
    const sessionWait = Math.min(rules.failWaitMs * 2 ** Math.min(step, 40), rules.failWaitCapMs)
    const wait = down ? Math.min(rules.crmWaitMs * 2 ** Math.min(crmFails, 40), rules.crmWaitCapMs) : 0
    // The session that met the CRM not answering waits its own wait AFTER the CRM's: when the CRM's is over, another session asks first (a request of this one may be what the CRM cannot answer: with
    // both waits ending together this one was tried first at every pass and held up every other session, the second review's head of line). A success of another session lets it go (uploaded).
    hold.set(sid, { until: now() + wait + sessionWait, step, wait: wait + sessionWait, crm: down, down: looksDown, at: now() })
    if (!down) return false
    crmFails++
    crmUntil = now() + wait
    crmWait = wait
    o.log?.warn(`conversations: the CRM did not answer (${e instanceof Error ? e.message : String(e)}): nothing is copied or asked for ${waitText(wait)}`)
    return true
  }
  /** F-456 D, in memory only: when a chat was last looked for and had no file here (every pass looked in every project folder for each such chat). */
  const missedAt = new Map<string, number>()
  const fileOf = (sid: string): string | null => {
    const cached = fileCache.get(sid)
    if (cached && existsSync(cached)) return cached
    const missed = missedAt.get(sid)
    if (missed !== undefined && now() - missed < rules.fileMissMs && now() >= missed) return null
    const f = o.fileOf(sid)
    if (f) {
      fileCache.set(sid, f)
      missedAt.delete(sid)
    } else {
      fileCache.delete(sid)
      missedAt.set(sid, now())
    }
    return f
  }
  const inFlight = () =>
    Object.values(state.sessions).reduce((n, st) => n + st.parts.filter(p => p.uploadId && !p.done && !p.failed).length + (st.manifest?.uploadId ? 1 : 0), 0)

  // ---- the drive: the project and each session's folder -------------------------------------------------------------------

  async function project(): Promise<string | null> {
    if (state.project) return state.project
    const kids = (await viaCrm(() => o.drive.children('cat:projects'))).children
    const hit = kids.filter(k => k.kind === 'project' && k.name.trim() === CONVERSATIONS_PROJECT).sort((a, b) => a.id.localeCompare(b.id))[0]
    if (hit) {
      state.project = hit.id
      dirty = true
      o.log?.info(`conversations: the CRM project "${CONVERSATIONS_PROJECT}" is ${hit.id}`)
      return hit.id
    }
    // Made once; then looked for until the drive's listing shows it (never a second one while it may still be on its way).
    if (state.projectAskedAt && now() - state.projectAskedAt < 5 * 60_000) return null
    state.projectAskedAt = now()
    dirty = true
    save()
    await viaCrm(() => o.drive.createProject(CONVERSATIONS_PROJECT))
    o.log?.info(`conversations: the CRM project "${CONVERSATIONS_PROJECT}" was made`)
    return null
  }

  async function childFolder(parent: string, name: string): Promise<string> {
    const kids = (await viaCrm(() => o.drive.children(parent))).children
    const hit = kids.find(k => k.isFolder && k.kind === 'group' && k.name.trim().toLowerCase() === name.toLowerCase())
    if (hit) return hit.id
    return (await viaCrm(() => o.drive.folder(parent, name))).id
  }

  /** <project> › owner › PC › floor › agent › sessionId; where the CRM refuses that deep a folder, one folder with all of those names under the project. */
  async function folderOf(sid: string, st: Sess): Promise<string | null> {
    if (st.folder) return st.folder
    const top = await project()
    if (!top) return null
    const names = [folderName(st.owner), folderName(st.pc), folderName(st.floor), folderName(st.agent), sid]
    let at = top
    try {
      for (const name of names) at = await childFolder(at, name)
      st.path = names
    } catch (e) {
      if (at === top) throw e
      const flat = folderName(names.join(' · '))
      o.log?.warn(`conversations: chat ${sid.slice(0, 8)}: the nested folder was refused (${e instanceof Error ? e.message : String(e)}); "${flat}" under the project instead`)
      at = await childFolder(top, flat)
      st.path = [flat]
    }
    st.folder = at
    dirty = true
    return at
  }

  // ---- parts and the manifest --------------------------------------------------------------------------------------------

  async function addPart(sid: string, st: Sess, file: string, from: number, to: number): Promise<void> {
    const folder = await folderOf(sid, st)
    if (!folder) return
    const tmp = path.join(partsDir, `${KEY_SAFE(sid)}-${st.epoch}-${st.next}.jsonl`)
    const hidden = new Set(st.hidden ?? [])
    let made: string | CopyResult
    try {
      made = await copy(file, from, to, tmp, hidden)
    } catch (e) {
      rmSync(tmp, { force: true })
      // The saved position is not at a row's start in the file as it is now (a position saved by a build whose part ended inside a row, with a mark that still matches, or a file replaced since the mark
      // was looked at): it can never be the start of a part, so the file goes up again from its first byte (the third review, LOW1), not refused at every pass for ever.
      if (from > 0 && boundarySide(e) === 'start') {
        restartEpoch(sid, st, `its saved position ${from} is inside a row of its file on this PC`)
        return
      }
      throw e
    }
    const sha256 = typeof made === 'string' ? made : made.sha256
    try {
      for (let tries = 0; ; tries++) {
        const n = st.next
        try {
          const u = await viaCrm(() => o.uploads.addFile({ kind: 'new', target: folder, name: partName(n), type: 'application/x-ndjson', clientKey: `cv-${KEY_SAFE(sid)}-${st.epoch}-${n}` }, tmp))
          st.parts.push({ n, epoch: st.epoch, from, to, sha256, pc: st.pc, at: new Date(now()).toISOString(), uploadId: u.id, ...(u.state === 'done' ? { done: true, fileId: u.node?.id } : {}) })
          st.next = n + 1
          break
        } catch (e) {
          // That name is in the folder already (what was sent was forgotten: the state was lost): the next number.
          if ((e as { code?: unknown }).code === 'conflict' && tries < 50) {
            st.next = n + 1
            continue
          }
          throw e
        }
      }
    } finally {
      rmSync(tmp, { force: true })
    }
    st.sent = to
    st.mark = typeof made === 'string' ? markAt(file, to) : made.mark
    if (hidden.size) st.hidden = [...hidden].slice(-HIDDEN_KEEP)
    dirty = true
    uploaded(sid)
  }

  function manifestOf(sid: string, st: Sess): string {
    const done = st.parts.filter(p => p.done && p.epoch === st.epoch).sort((a, b) => a.from - b.from)
    return `${JSON.stringify(
      {
        v: 1,
        what: 'A Claude Code conversation (its JSONL). The parts of the last epoch, joined in this order, are the whole file; a new epoch started again from its first byte. Rows of the Browser (the address or text of a page) and of the phone (its screen, a screenshot, what was typed there) are blanked: the same number of bytes, a small {"type":"private"} object then spaces; they stay on the PC only.',
        sessionId: sid,
        owner: st.owner,
        pc: st.pc,
        floor: st.floor,
        agent: st.agent,
        epoch: st.epoch,
        bytes: done.reduce((n, p) => Math.max(n, p.to), 0),
        updatedAt: new Date(now()).toISOString(),
        parts: done.map(p => ({ name: partName(p.n), epoch: p.epoch, from: p.from, to: p.to, bytes: p.to - p.from, sha256: p.sha256, pc: p.pc, at: p.at })),
      },
      null,
      2,
    )}\n`
  }

  async function writeManifest(sid: string, st: Sess): Promise<void> {
    if (!st.folder) return
    const doneCount = st.parts.filter(p => p.done && p.epoch === st.epoch).length
    const m = (st.manifest ??= { parts: 0, at: 0 })
    const tmp = path.join(partsDir, `${KEY_SAFE(sid)}-manifest-${doneCount}.json`)
    mkdirSync(partsDir, { recursive: true })
    writeFileSync(tmp, manifestOf(sid, st))
    try {
      const u = await viaCrm(() =>
        o.uploads.addFile(
          m.fileId ? { kind: 'version', target: m.fileId, name: 'manifest.json', type: 'application/json', clientKey: `cm-${KEY_SAFE(sid)}-${st.epoch}-${doneCount}` } : { kind: 'new', target: st.folder!, name: 'manifest.json', type: 'application/json', clientKey: `cm-${KEY_SAFE(sid)}-${st.epoch}-${doneCount}` },
          tmp,
        ),
      )
      m.uploadId = u.id
      m.parts = doneCount
      m.at = now()
      delete m.failed
      if (u.state === 'done' && u.node) {
        m.fileId = u.node.id
        delete m.uploadId
      }
      dirty = true
      uploaded(sid)
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  /** The uploads on their way: done ones are noted, failed ones said once (the uploads engine retries what waiting can mend by itself). */
  function follow(sid: string, st: Sess) {
    for (const p of st.parts) {
      if (!p.uploadId || p.done || p.failed || p.lost) continue
      let u: CrmUpload
      try {
        u = o.uploads.get(p.uploadId)
      } catch {
        // The uploads engine no longer knows it: never taken as done on a guess; the folder is looked at (settleLost).
        p.lost = true
        dirty = true
        continue
      }
      if (u.state === 'done') {
        p.done = true
        if (u.node) p.fileId = u.node.id
        dirty = true
      } else if (u.state === 'failed' || u.state === 'cancelled') {
        p.failed = u.note ?? u.state
        dirty = true
        trouble(sid, `${partName(p.n)} did not go up: ${p.failed}`)
      }
    }
    const m = st.manifest
    if (m?.uploadId) {
      try {
        const u = o.uploads.get(m.uploadId)
        if (u.state === 'done') {
          if (u.node) m.fileId = u.node.id
          delete m.uploadId
          dirty = true
        } else if (u.state === 'failed' || u.state === 'cancelled') {
          m.failed = u.note ?? u.state
          delete m.uploadId
          dirty = true
          trouble(sid, `manifest.json did not go up: ${m.failed}`)
        }
      } catch {
        delete m.uploadId
        dirty = true
      }
    }
  }

  /**
   * A part whose upload the engine forgot: done when the session's folder has a file of its name and size; sent again (the same bytes, the same name) when it has none; said
   * once when another file of another size has its name. A part of an earlier epoch is let go (the manifest only lists the last epoch).
   */
  async function settleLost(sid: string, st: Sess, file: string, size: number) {
    const lost = st.parts.filter(p => p.lost && !p.done && !p.failed)
    if (!lost.length || !st.folder) return
    const folder = st.folder
    const kids = (await viaCrm(() => o.drive.children(folder))).children
    for (const p of lost) {
      const there = kids.find(k => !k.isFolder && k.name === partName(p.n))
      if (there && there.size === p.to - p.from) {
        p.done = true
        p.fileId = there.id
      } else if (there) {
        p.failed = `another ${partName(p.n)} (${there.size ?? '?'} bytes) is in its folder`
        trouble(sid, p.failed)
      } else if (p.epoch !== st.epoch || size < p.to) {
        p.failed = 'its bytes are no longer in the file on this PC (the copy was replaced)'
      } else {
        const tmp = path.join(partsDir, `${KEY_SAFE(sid)}-${p.epoch}-${p.n}-again.jsonl`)
        // With the session's tool ids (order oae15): an answer in this part to a phone call blanked in an earlier part is blanked again, so the
        // bytes are the same as the first time. (The ids added since belong to later calls, whose answers come later in the file.)
        let again: string | CopyResult
        try {
          again = await copy(file, p.from, p.to, tmp, new Set(st.hidden ?? []))
        } catch (e) {
          rmSync(tmp, { force: true })
          if (!isBoundary(e)) throw e
          // The bytes of this part are not the file's rows any more (its ends fall inside a row): the same as bytes that changed.
          p.failed = 'its bytes changed in the file on this PC'
          trouble(sid, `${partName(p.n)} could not go again: ${p.failed}`)
          delete p.lost
          dirty = true
          continue
        }
        const sha256 = typeof again === 'string' ? again : again.sha256
        try {
          if (sha256 !== p.sha256) {
            p.failed = 'its bytes changed in the file on this PC'
            trouble(sid, `${partName(p.n)} could not go again: ${p.failed}`)
          } else {
            const u = await viaCrm(() => o.uploads.addFile({ kind: 'new', target: folder, name: partName(p.n), type: 'application/x-ndjson', clientKey: `cv-${KEY_SAFE(sid)}-${p.epoch}-${p.n}` }, tmp))
            uploaded(sid)
            p.uploadId = u.id
            if (u.state === 'done') {
              p.done = true
              if (u.node) p.fileId = u.node.id
            }
          }
        } catch (e) {
          if ((e as { code?: unknown }).code !== 'conflict') throw e
          p.done = true // it landed meanwhile
        } finally {
          rmSync(tmp, { force: true })
        }
      }
      delete p.lost
      dirty = true
    }
  }

  /** A new epoch: the file goes up again from its first byte, through the gate (what was sent before is the last epoch's). */
  function restartEpoch(sid: string, st: Sess, why: string) {
    o.log?.info(`conversations: chat ${sid.slice(0, 8)}: ${why}; it goes up again from its first byte (epoch ${st.epoch + 1})`)
    st.epoch++
    st.sent = 0
    delete st.mark
    // Order oae15, REVIEW-4: the memory of the calls blanked so far (`hidden`) is KEPT. The new epoch sees the calls of the file again from its
    // first byte, but a file that was rewritten may hold an answer whose call went up in an earlier part (or epoch): clearing the memory
    // would let that answer out unblanked, while keeping it can only blank MORE rows (the ids are only added to, newest HIDDEN_KEEP).
    if (st.manifest) st.manifest.parts = -1
    dirty = true
  }

  /** False when the session is waiting out a failure (F-456 A): nothing of it was done but looking at its uploads. */
  async function lookAt(s: ConvSession): Promise<boolean> {
    const sid = s.sessionId
    const st = sessOf(s)
    follow(sid, st)
    const file = fileOf(sid)
    if (!file) return true
    let size: number
    try {
      size = statSync(file).size
    } catch {
      fileCache.delete(sid)
      return true
    }
    const t = now()
    const v = seen.get(sid) ?? { size: -1, grewAt: t }
    if (size !== v.size) {
      v.grewAt = t
      v.size = size
    }
    seen.set(sid, v)
    const h = hold.get(sid)
    if (h && stillWaiting(h.until, h.wait)) return false
    await settleLost(sid, st, file, size)
    // The copy was replaced (shorter, or different before what was sent): a new epoch from its first byte.
    if (size < st.sent || (st.sent > 0 && st.mark !== markAt(file, st.sent))) restartEpoch(sid, st, 'its file on this PC was replaced')
    const waiting = size - st.sent
    if (waiting <= 0) {
      delete v.waitingSince
    } else {
      v.waitingSince ??= t
      const onItsWay = st.parts.some(p => p.uploadId && !p.done && !p.failed)
      const due = waiting >= rules.readyBytes || t - v.grewAt >= rules.quietMs || t - v.waitingSince >= rules.maxWaitMs || (!s.running && t - v.grewAt >= rules.endedQuietMs)
      if (due && !onItsWay && inFlight() < rules.maxInFlight) {
        const end = partEnd(file, st.sent, Math.min(size, st.sent + rules.maxPart), size)
        if (end > st.sent) {
          await addPart(sid, st, file, st.sent, end)
          v.waitingSince = end < size ? t : undefined
        }
      }
    }
    // The manifest: once parts are in that it does not list yet, as soon as everything that waited is up (the end of a burst), and every few minutes while a long backlog goes.
    const doneNow = st.parts.filter(p => p.done && p.epoch === st.epoch).length
    const m = st.manifest
    const allUp = st.sent === size && !st.parts.some(p => p.uploadId && !p.done && !p.failed)
    if (doneNow > 0 && (!m || m.parts !== doneNow) && !m?.uploadId && inFlight() < rules.maxInFlight && (!m || allUp || t - m.at >= rules.manifestEveryMs)) {
      await writeManifest(sid, st)
    }
    return true
  }

  async function tickOnce() {
    if (closed || !o.on() || !o.signedIn()) return
    // F-456 A: the CRM did not answer a moment ago (or the app waits out a 429): nothing is looked at, copied or asked until that wait is over.
    if (stillWaiting(crmUntil, crmWait) || crmCooldown.active()) return
    for (const s of o.sessions()) {
      if (closed) break
      // F-456 B: the loop runs between two sessions (a pass over 40 chats is 40 looks at files).
      await nextTurn()
      try {
        const looked = await lookAt(s)
        const v = seen.get(s.sessionId)
        if (looked && v?.error) delete v.error
      } catch (e) {
        if (closed) break
        trouble(s.sessionId, e instanceof Error ? e.message : String(e))
        // The CRM does not answer: the other sessions would meet the same, each after a copy of its own.
        if (failed(s.sessionId, e)) break
      }
    }
    save()
  }

  const timer = o.tickMs === 0 ? null : setInterval(() => void tick().catch(() => undefined), o.tickMs ?? 5000)
  timer?.unref?.()

  function tick(): Promise<void> {
    running ??= tickOnce().finally(() => {
      running = null
    })
    return running
  }

  return {
    tick,
    status() {
      const list = o.sessions()
      return {
        on: o.on(),
        project: state.project ?? null,
        sessions: list.map(s => {
          const st = state.sessions[s.sessionId]
          const file = fileCache.get(s.sessionId) ?? null
          let size: number | null = null
          try {
            size = file ? statSync(file).size : null
          } catch {
            size = null
          }
          const done = st ? st.parts.filter(p => p.done && p.epoch === st.epoch) : []
          return {
            sessionId: s.sessionId,
            owner: st?.owner ?? s.owner,
            pc: st?.pc ?? s.pc,
            floor: st?.floor ?? s.floor,
            agent: st?.agent ?? s.agent,
            folder: st?.path ?? null,
            epoch: st?.epoch ?? 0,
            size,
            inDrive: done.reduce((n, p) => Math.max(n, p.to), 0),
            parts: done.length,
            waitingParts: st ? st.parts.filter(p => p.uploadId && !p.done && !p.failed).length : 0,
            error: seen.get(s.sessionId)?.error ?? null,
          }
        }),
      }
    },
    close() {
      closed = true
      if (timer) clearInterval(timer)
      save()
    },
  }
}
