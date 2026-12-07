// F-463 (Shubham, 7 Dec 2026): the UPSTREAM WATCH of the section "Hindsight + T3 Code": the app follows the official T3 Code and Hindsight codebases, lists what they make better or add, maps each change to one of OUR modules, and a person decides what to do with it.
// THIS file is the pure part (no files, no clock, no network, no node modules, so the page can import it too): the types, the fixed rules that read a release's notes (no model), the table that maps a change to our module and feature, the rules that merge
// found changes into the saved rows without ever touching what a person wrote, the call budget, and the route patterns. The file store, the GitHub source, the timer and the routes are agent/hs/upstream/*.
// Upstream text is DATA. It is cut to plain text and a length here, shown as plain text, linked only to github.com, and never executed, installed or sent to an agent from this file.

export const UPSTREAM_VERSION = 1
/** The folder (under the agentic state folder) and the ONE file the rows live in. Named only in agent/hs/upstream/store.ts. */
export const UPSTREAM_DIR = 'hindsight-t3'
export const UPSTREAM_FILE = 'upstream.json'

// ---- what is followed ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type UpstreamRepoId = 't3code' | 'hindsight'
export interface UpstreamRepo {
  id: UpstreamRepoId
  /** owner/name on github.com. */
  slug: string
  title: string
  /** Also count the commits on the default branch since the last release (a count by kind, never listed). */
  commits: boolean
}
export const UPSTREAM_REPOS: readonly UpstreamRepo[] = [
  { id: 't3code', slug: 'pingdotgg/t3code', title: 'T3 Code', commits: false },
  { id: 'hindsight', slug: 'hindsightai/hindsight', title: 'Hindsight', commits: true },
]
export const UPSTREAM_REPO_IDS: readonly UpstreamRepoId[] = UPSTREAM_REPOS.map(r => r.id)

// ---- rows ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const UPSTREAM_KINDS = ['feature', 'improvement', 'fix', 'perf', 'breaking'] as const
export type UpstreamKind = (typeof UPSTREAM_KINDS)[number]
export const UPSTREAM_KIND_WORDS: Record<UpstreamKind, string> = { feature: 'New feature', improvement: 'Improvement', fix: 'Fix', perf: 'Speed-up', breaking: 'Breaking change' }

export const UPSTREAM_STATUSES = ['new', 'worth-trying', 'planned', 'building', 'live', 'rejected'] as const
export type UpstreamStatus = (typeof UPSTREAM_STATUSES)[number]
export const UPSTREAM_STATUS_WORDS: Record<UpstreamStatus, string> = {
  new: 'New',
  'worth-trying': 'Worth trying',
  planned: 'Planned',
  building: 'Building',
  live: 'Live',
  rejected: 'Rejected',
}

/** Our modules and the features behind them (plan 6.1; the registry shared/hs-modules.ts of slice U2 will own this list: until then it is the one list the mapping and the person's choice are checked against). */
export const HS_MODULES = ['memory', 'platform', 'upstream', 'score'] as const
export type HsModuleId = (typeof HS_MODULES)[number]
export const HS_FEATURES: readonly { id: string; module: HsModuleId }[] = [
  { id: 'memory.words', module: 'memory' },
  { id: 'memory.meaning', module: 'memory' },
  { id: 'memory.graph', module: 'memory' },
  { id: 'memory.time', module: 'memory' },
  { id: 'memory.latest-wins', module: 'memory' },
  { id: 'memory.budget', module: 'memory' },
  { id: 'memory.inject', module: 'memory' },
  { id: 'memory.rerank', module: 'memory' },
  { id: 'memory.extract-llm', module: 'memory' },
  { id: 'memory.observations', module: 'memory' },
  { id: 'memory.mental-models', module: 'memory' },
  { id: 'memory.reflect', module: 'memory' },
  { id: 'platform.projects', module: 'platform' },
  { id: 'platform.terminal-drawer', module: 'platform' },
  { id: 'platform.thread-status', module: 'platform' },
  { id: 'platform.keys', module: 'platform' },
  { id: 'platform.changes', module: 'platform' },
  { id: 'platform.worktree', module: 'platform' },
  { id: 'platform.queue', module: 'platform' },
  { id: 'upstream.github-releases', module: 'upstream' },
  { id: 'upstream.github-commits', module: 'upstream' },
  { id: 'score.memory', module: 'score' },
  { id: 'score.platform', module: 'score' },
]
export const isHsModule = (v: unknown): v is HsModuleId => typeof v === 'string' && (HS_MODULES as readonly string[]).includes(v)
export const featureModule = (id: unknown): HsModuleId | null => HS_FEATURES.find(f => f.id === id)?.module ?? null

export const ROW_ID_RE = /^[0-9a-f]{12}$/
export const TITLE_MAX = 200
export const NOTE_MAX = 500
export const SCOPE_MAX = 60
export const TAG_MAX = 80
export const TASK_REF_MAX = 120
export const PERSON_MAX = 80
export const MAX_ROWS = 5_000
export const MAX_UPSTREAM_FILE_BYTES = 2_000_000
/** Most rows one release gives, and the most of its notes that is read. */
export const MAX_ROWS_PER_RELEASE = 60
export const RELEASE_BODY_MAX = 100_000

export interface UpstreamRow {
  /** 12 hex digits, made from `key`: the only id a route takes (the readable key has characters a path cannot carry). */
  id: string
  /** Readable: `<repo>@<tag>#<n>`. */
  key: string
  repo: UpstreamRepoId
  tag: string
  /** ISO time of the release this change was in. */
  date: string
  /** Plain text, at most TITLE_MAX characters. */
  title: string
  /** Always a github.com address (or the repository's own page). */
  link: string
  kind: UpstreamKind
  scope: string | null
  /** A counted row ("Plus 77 more bug fixes ..."): how many. */
  count: number | null
  prerelease: boolean
  /** Our module and feature, or both null = "unmapped, for a person to assign". */
  module: HsModuleId | null
  feature: string | null
  /** 'rule' = the table below; 'person' = a person chose it (a later run never changes it); null = unmapped. */
  matchedBy: 'rule' | 'person' | null
  status: UpstreamStatus
  note: string
  /** Reserved for slice U3 ("Go make this better"): the task or prompt the row was handed to. */
  taskRef: string | null
  statusBy: string | null
  statusAt: string | null
  firstSeen: string
}

export interface UpstreamUnreleased {
  total: number
  feature: number
  fix: number
  perf: number
  breaking: number
  other: number
}
export type RepoResult = 'ok' | 'not-modified' | 'moved' | 'bad-response' | 'network' | 'blocked' | 'limit-low' | 'budget'
export interface RepoState {
  /** The address the releases were last read from (a renamed repository answers with a redirect; the next run goes straight to the new one). */
  releasesUrl: string | null
  releasesEtag: string | null
  releasesLastModified: string | null
  commitsUrl: string | null
  commitsEtag: string | null
  commitsLastModified: string | null
  lastCheckedAt: string | null
  lastResult: RepoResult | null
  /** Where GitHub says the repository moved to (a rename): shown to a person, never followed on its own beyond one hop. */
  movedTo: string | null
  unreleased: UpstreamUnreleased | null
}
export interface RunSummary {
  at: string
  trigger: 'timer' | 'person'
  calls: number
  added: number
  repos: Partial<Record<UpstreamRepoId, RepoResult>>
}
export interface UpstreamFile {
  version: typeof UPSTREAM_VERSION
  rows: UpstreamRow[]
  repos: Partial<Record<UpstreamRepoId, RepoState>>
  /** When (ms since the epoch) each GitHub call of the last window was made: the budget is counted from here, so a restart cannot spend it twice. */
  calls: number[]
  /** No call before this time (ms since the epoch): GitHub's limit, or a run of failures. */
  blockedUntil: number | null
  blockedWhy: 'limit' | 'errors' | null
  failures: number
  lastRunAt: string | null
  lastManualAt: number | null
  lastRun: RunSummary | null
}
export const emptyRepoState = (): RepoState => ({ releasesUrl: null, releasesEtag: null, releasesLastModified: null, commitsUrl: null, commitsEtag: null, commitsLastModified: null, lastCheckedAt: null, lastResult: null, movedTo: null, unreleased: null })
export const emptyUpstream = (): UpstreamFile => ({ version: UPSTREAM_VERSION, rows: [], repos: {}, calls: [], blockedUntil: null, blockedWhy: null, failures: 0, lastRunAt: null, lastManualAt: null, lastRun: null })

/** The fixed sentences a person reads. Never a word of upstream text, never a path. */
export const UPSTREAM_WORDS = {
  unreadable: 'The upstream list could not be read, so nothing was changed. It is still in its file.',
  write: 'The change could not be saved.',
  missing: 'That upstream change is not there any more.',
  request: 'That request cannot be read.',
  noteLong: `That note is too long (${NOTE_MAX} characters at most).`,
  notHub: 'Only the Server checks upstream. Open this page on the Server.',
  busy: 'A check is already running.',
  tooSoon: 'Checked a moment ago. Try again later.',
  budget: 'Not checked: the call budget for this period is used up. It frees up by itself.',
  limit: "Not checked: GitHub's request limit. It is tried again by itself later.",
  errors: 'Not checked: GitHub did not answer well. It is tried again by itself later.',
} as const

// ---- the call budget (no credentials, so GitHub allows 60 calls an hour per address, shared with everything else on this PC) -----------------------------------------------------------------------

/** At most this many calls in any window of this length, a person's "Check now" included. */
export const UPSTREAM_CALLS_PER_WINDOW = 6
export const UPSTREAM_WINDOW_MS = 6 * 3_600_000
/** At most this many in one run (3 are made today: both releases lists and the Hindsight commits; a moved repository costs one more). */
export const UPSTREAM_CALLS_PER_RUN = 6
export const UPSTREAM_RUN_EVERY_MS = 6 * 3_600_000
/** A person's "Check now" at most this often. */
export const UPSTREAM_MANUAL_GAP_MS = 10 * 60_000
/** Stop for the rest of the window when GitHub says this few calls are left (others share the address). */
export const UPSTREAM_STOP_BELOW = 15
/** No block is ever longer than this, whatever a header says. */
export const UPSTREAM_BLOCK_MAX_MS = 24 * 3_600_000
export const UPSTREAM_BACKOFF_FIRST_MS = 15 * 60_000

/**
 * The calls of the last window, as the budget sees them. A call stamped in the FUTURE (the clock was stepped back, or the file was edited) is NOT dropped: it counts as a call made now, so a step back can never free the budget
 * (and, with settleStamps, never holds it longer than one window).
 */
export const pruneCalls = (calls: readonly number[], now: number): number[] => calls.filter(t => t > now - UPSTREAM_WINDOW_MS).map(t => Math.min(t, now))
/**
 * Time stamps in the file that are in the FUTURE (the clock was stepped back, or was wrong when they were written) become NOW, the first time they are seen: a call, a person's last check, the last run, all count as made now; a block
 * is never longer than a day from now. So a clock step can neither free the budget or the 10-minute gap nor hold the watch for the whole length of the step: at most one window, one gap, one day. Returns the SAME object when nothing was in the future.
 */
export function settleStamps(file: UpstreamFile, now: number): UpstreamFile {
  const lastRunMs = file.lastRunAt === null ? null : Date.parse(file.lastRunAt)
  const callsFuture = file.calls.some(t => t > now)
  const manualFuture = file.lastManualAt !== null && file.lastManualAt > now
  const runFuture = lastRunMs !== null && Number.isFinite(lastRunMs) && lastRunMs > now
  const blockFuture = file.blockedUntil !== null && file.blockedUntil > now + UPSTREAM_BLOCK_MAX_MS
  if (!callsFuture && !manualFuture && !runFuture && !blockFuture) return file
  return {
    ...file,
    calls: callsFuture ? file.calls.map(t => Math.min(t, now)) : file.calls,
    lastManualAt: manualFuture ? now : file.lastManualAt,
    lastRunAt: runFuture ? new Date(now).toISOString() : file.lastRunAt,
    blockedUntil: blockFuture ? now + UPSTREAM_BLOCK_MAX_MS : file.blockedUntil,
  }
}
export const callsLeft = (file: UpstreamFile, now: number): number => Math.max(0, UPSTREAM_CALLS_PER_WINDOW - pruneCalls(file.calls, now).length)
/** When the budget has room again (ms since the epoch), or null when it has room now. */
export function budgetFreesAt(file: UpstreamFile, now: number): number | null {
  const live = pruneCalls(file.calls, now).sort((a, b) => a - b)
  if (live.length < UPSTREAM_CALLS_PER_WINDOW) return null
  return live[live.length - UPSTREAM_CALLS_PER_WINDOW]! + UPSTREAM_WINDOW_MS
}
/** How long to wait after this many failures in a row: 15 minutes, doubling, never over 6 hours. */
export const backoffMs = (failures: number): number => Math.min(6 * 3_600_000, UPSTREAM_BACKOFF_FIRST_MS * 2 ** Math.max(0, Math.min(failures, 10) - 1))
/** When the next automatic run is due (ms since the epoch). */
export function nextDueAt(file: UpstreamFile, now: number, startedAt: number, firstDelayMs: number): number {
  let base = file.lastRunAt === null ? startedAt + firstDelayMs : Date.parse(file.lastRunAt) + UPSTREAM_RUN_EVERY_MS
  // A run that STARTED and never wrote its end (the hub was stopped or restarted in the middle of it) counts as a run: its calls are in the file (they are written before they are made) but no finished run is newer than them. The next
  // automatic run is 6 hours after that call, so a run that hangs or kills the process cannot be started again straight after the restart.
  const lastCall = pruneCalls(file.calls, now).reduce((m, t) => Math.max(m, t), Number.NEGATIVE_INFINITY)
  const finished = file.lastRun === null ? Number.NEGATIVE_INFINITY : Date.parse(file.lastRun.at)
  if (lastCall > (Number.isFinite(finished) ? finished : Number.NEGATIVE_INFINITY)) base = Math.max(Number.isFinite(base) ? base : 0, lastCall + UPSTREAM_RUN_EVERY_MS)
  const blocked = file.blockedUntil ?? 0
  const room = budgetFreesAt(file, now) ?? 0
  return Math.max(Number.isFinite(base) ? base : now, blocked, room)
}

// ---- text: plain, short, safe ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Control characters, the zero-width and direction-changing ones, and the Unicode line separators out (by code: a typed escape would be turned into the character itself by some editors). */
function dropUnsafe(s: string): string {
  let out = ''
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    if (c === 9 || c === 10 || c === 13 || c === 0x2028 || c === 0x2029) out += ' '
    else if (c < 32 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff || c === 0x61c) continue
    else out += ch
  }
  return out
}

/**
 * Markdown images and links out, their text kept. Every class is BOUNDED (text 400, address 600): an unclosed `![` repeated ten thousand times costs a bounded scan each, not a scan of the rest of the text (review R1: the cost grows with
 * the length of the input, not with its square).
 */
export function stripLinks(s: string): string {
  return s.replace(/!\[([^\]]{0,400})\]\([^)]{0,600}\)/g, '$1').replace(/\[([^\]]{0,400})\]\([^)]{0,600}\)/g, '$1')
}
/** The most of an input plainText reads (the longest answer it gives is 600 characters; a tag name, the one caller with an input of any length, is cut here before any pattern sees it). */
export const PLAIN_INPUT_MAX = 6_000
/** Markdown and HTML out, one line, at most `max` characters (a cut one ends in an ellipsis). Upstream text goes through this before it is stored; it is shown as plain text. */
export function plainText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return ''
  let s = dropUnsafe(raw.length > PLAIN_INPUT_MAX ? raw.slice(0, PLAIN_INPUT_MAX) : raw)
  s = stripLinks(s)
  s = s.replace(/<[^>]{0,300}>/g, ' ')
  s = s.replace(/`+/g, '').replace(/\*\*|__/g, '').replace(/(^|\s)[*_]([^*_\s][^*_]{0,300}?)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
  s = s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  s = s.replace(/\s+/g, ' ').trim()
  const chars = [...s]
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : s
}

const GITHUB_LINK = /^https:\/\/github\.com\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.\-/%~+]{0,200})?(?:#[A-Za-z0-9_.-]{0,80})?$/
/** A github.com address, or the fallback. Anything else (another host, a script address, a query that smuggles text) is never kept. */
export function safeLink(raw: unknown, fallback: string): string {
  return typeof raw === 'string' && raw.length <= 400 && GITHUB_LINK.test(raw) ? raw : fallback
}

/** 12 hex digits out of any text: no node module (the page uses this file too). Two mixed 32-bit hashes; the store checks that a new id is not another row's. */
export function hash12(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return ((h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')).slice(0, 12)
}

// ---- reading a release's notes, by FIXED RULES (no model) ----------------------------------------------------------------------------------------------------------------------------------------

export interface ParsedChange {
  title: string
  kind: UpstreamKind
  scope: string | null
  count: number | null
  /** A pull request or commit address found in the line, if it was a github.com one. */
  link: string | null
}

const CONVENTIONAL = /^(feat|feature|fix|perf|docs|doc|test|tests|chore|ci|build|style|refactor|revert)(?:\(([^)]{0,80})\))?(!)?:\s*(.+)$/i
const COUNTED = /^plus\s+(\d{1,5})\s+more\s+(.{1,200})$/i
/** Conventional-commit types that are not a change a person would use: hidden, never a row. */
const HIDDEN_TYPES = new Set(['docs', 'doc', 'test', 'tests', 'chore', 'ci', 'build', 'style', 'refactor', 'revert'])

/** The longest line the parser reads. A longer one is cut here (a title is 200 characters; a pull request link is far inside the first 1,000). */
export const LINE_MAX = 1_000
export function cutLine(line: string): string {
  if (line.length <= LINE_MAX) return line
  const cut = line.slice(0, LINE_MAX)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}
const isWs = (c: string | undefined): boolean => c !== undefined && /\s/.test(c)
/**
 * The text of a heading line (`## Features ##`: up to three spaces, one to six hashes, white space, the text, an optional closing run of hashes), or null when the line is not one. Plain scans from both ends: a line costs one pass whatever it
 * holds (the pattern it replaces, `(.+?)\s*#*\s*$`, was cubic on a long run of spaces). Returns '' for a heading with no words.
 */
export function headingText(line: string): string | null {
  let i = 0
  while (i < 3 && isWs(line[i])) i++
  let h = 0
  while (h < 7 && line[i + h] === '#') h++
  const start = i + h
  if (h < 1 || h > 6 || !isWs(line[start])) return null
  let end = line.length
  while (end > start && isWs(line[end - 1])) end--
  while (end > start && line[end - 1] === '#') end--
  while (end > start && isWs(line[end - 1])) end--
  return line.slice(start, end).trim()
}

function headingHint(text: string): UpstreamKind | 'hidden' | null {
  const t = text.toLowerCase()
  if (/breaking/.test(t)) return 'breaking'
  if (/\b(docs?|documentation|chores?|tests?|internal|dependenc\w*|ci|build|refactor\w*|other|misc\w*|contributors?|thanks|acknowledg\w*|upgrad\w*|install\w*)\b/.test(t)) return 'hidden'
  if (/\b(fix\w*|bug\w*)\b/.test(t)) return 'fix'
  if (/\b(perf\w*|speed\w*|faster)\b/.test(t)) return 'perf'
  if (/\b(improv\w*|enhanc\w*|changes?)\b/.test(t) && !/what'?s changed/.test(t)) return 'improvement'
  if (/\b(features?|added)\b/.test(t)) return 'feature'
  return null
}

/** A kind from the words of a bullet that has no type of its own (T3's bold-titled bullets). Fixed order: breaking, a leading "fix", speed, improvement, else a new feature. */
export function kindFromWords(title: string): UpstreamKind {
  const t = title.toLowerCase()
  if (/\bbreaking\b/.test(t)) return 'breaking'
  if (/^(fix|fixed|fixes|fixing)\b/.test(t)) return 'fix'
  if (/\b(faster|speed\w*|performance|latency|lower memory|optimi[sz]\w*)\b/.test(t)) return 'perf'
  if (/^(improve\w*|better|polish\w*|enhance\w*|smoother|more reliable|update[sd]?)\b/.test(t)) return 'improvement'
  return 'feature'
}

const PR_LINK = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull|commit|issues)\/[A-Za-z0-9]+/
function tidyTitle(raw: string): { title: string; link: string | null } {
  const link = PR_LINK.exec(raw)?.[0] ?? null
  let s = raw
  s = s.replace(/\s+by\s+@[\w-]+\s+in\s+https?:\/\/\S+/gi, '')
  s = s.replace(/\(\[#\d+\]\([^)]{0,600}\)\)/g, '').replace(/\(\[[0-9a-f]{7,40}\]\([^)]{0,600}\)\)/g, '').replace(/\(#\d+\)/g, '')
  s = s.replace(/\s+https?:\/\/\S+$/g, '')
  return { title: plainText(s, TITLE_MAX).replace(/[\s.]+$/, ''), link }
}

/**
 * The changes in one release's notes. Lines that are not a bullet (or a bold-titled line) are prose and are not rows. Two shapes are read, in this order for each line:
 *  1. a conventional-commit line: `feat(scope): title`, `fix: ...`, `perf(x)!: ...` (Hindsight): feat = new feature, perf = speed-up, fix = fix, `!` or BREAKING = breaking; docs, test, chore, ci, build, style, refactor, revert are hidden;
 *  2. a bold-titled bullet: `**Title.** more words` (T3 Code), and release-please's `**scope:** title` under a heading; the kind is the heading's ("Features", "Bug Fixes") or the words' (kindFromWords);
 * and one counted line, "Plus 77 more bug fixes and performance improvements", is ONE row of kind fix with its number. `nightly`: highlights only (features and improvements; no fixes, no counted line, nothing breaking is dropped).
 */
export function parseReleaseBody(body: unknown, o: { nightly?: boolean } = {}): ParsedChange[] {
  if (typeof body !== 'string') return []
  const out: ParsedChange[] = []
  let hint: UpstreamKind | 'hidden' | null = null
  for (const rawLine of body.slice(0, RELEASE_BODY_MAX).split(/\r?\n/)) {
    if (out.length >= MAX_ROWS_PER_RELEASE) break
    // each line is cut BEFORE any pattern sees it: no hostile or accidental line can cost more than a line of this length (review R1: a heading line of a few thousand spaces froze the hub for half a minute)
    const line = cutLine(rawLine)
    const heading = headingText(line)
    if (heading !== null) {
      hint = headingHint(heading)
      continue
    }
    const bullet = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(.+)$/.exec(line)
    const text = (bullet ? bullet[1]! : line).trim()
    if (!text) continue
    const counted = COUNTED.exec(text.replace(/^\*\*|\*\*$/g, ''))
    if (counted && !bullet?.[1]?.startsWith('**')) {
      if (!o.nightly) out.push({ title: plainText(`${counted[1]} more ${counted[2]}`, TITLE_MAX).replace(/[\s.]+$/, ''), kind: 'fix', scope: null, count: Number(counted[1]), link: null })
      continue
    }
    if (!bullet && !text.startsWith('**')) continue
    const boldHeading = !bullet ? /^\*\*([^*]{1,100})\*\*:?\s*$/.exec(text) : null
    if (boldHeading) {
      hint = headingHint(boldHeading[1]!)
      continue
    }
    const bare = text.replace(/^\*\*(.+?)\*\*/, (_m, inner: string) => (/:$/.test(inner.trim()) ? `**${inner}**` : inner))
    const conv = CONVENTIONAL.exec(plainText(bare, 600))
    if (conv) {
      const type = conv[1]!.toLowerCase()
      if (HIDDEN_TYPES.has(type)) continue
      const tidy = tidyTitle(conv[4]!)
      if (!tidy.title) continue
      const breaking = !!conv[3] || /\bBREAKING( CHANGE)?\b/.test(text)
      const kind: UpstreamKind = breaking ? 'breaking' : type === 'fix' ? 'fix' : type === 'perf' ? 'perf' : 'feature'
      const linked = PR_LINK.exec(text)?.[0] ?? tidy.link
      out.push({ title: tidy.title, kind, scope: conv[2] ? plainText(conv[2], SCOPE_MAX) || null : null, count: null, link: linked })
      continue
    }
    // release-please: **scope:** title
    const scoped = /^\*\*([^*]{1,80}):\*\*\s*(.+)$/.exec(text)
    if (scoped && hint !== 'hidden') {
      const tidy = tidyTitle(scoped[2]!)
      if (tidy.title) out.push({ title: tidy.title, kind: hint ?? kindFromWords(tidy.title), scope: plainText(scoped[1]!, SCOPE_MAX) || null, count: null, link: tidy.link })
      continue
    }
    // bold-titled bullet: **Title.** words
    const bold = /^\*\*(.+?)\*\*/.exec(text)
    if (bold && hint !== 'hidden') {
      const title = plainText(bold[1]!, TITLE_MAX).replace(/[\s.]+$/, '')
      if (title) out.push({ title, kind: hint ?? kindFromWords(title), scope: null, count: null, link: PR_LINK.exec(text)?.[0] ?? null })
      continue
    }
    // a plain bullet under a heading that says what it is ("### Features"): the bullet's own words are the title
    if (bullet && hint && hint !== 'hidden') {
      const tidy = tidyTitle(text)
      if (tidy.title) out.push({ title: tidy.title, kind: hint, scope: null, count: null, link: tidy.link })
    }
  }
  return o.nightly ? out.filter(c => c.kind === 'feature' || c.kind === 'improvement' || c.kind === 'breaking') : out
}

/** The first line of a commit message by kind: a count only (commits are never listed). */
export function countCommit(message: unknown, into: UpstreamUnreleased): void {
  const msg = typeof message === 'string' ? message : ''
  const nl = msg.indexOf('\n')
  const first = msg.slice(0, Math.min(300, nl < 0 ? msg.length : nl))
  into.total++
  const m = CONVENTIONAL.exec(first.trim())
  const type = m?.[1]?.toLowerCase()
  if (m?.[3] || /\bBREAKING CHANGE\b/.test(first)) into.breaking++
  else if (type === 'feat' || type === 'feature') into.feature++
  else if (type === 'fix') into.fix++
  else if (type === 'perf') into.perf++
  else into.other++
}
export const emptyUnreleased = (): UpstreamUnreleased => ({ total: 0, feature: 0, fix: 0, perf: 0, breaking: 0, other: 0 })

// ---- mapping a change to OUR module and feature, by an ordered table ----------------------------------------------------------------------------------------------------------------------------

export interface MapRule {
  /** For the test and the page: why this row landed where it did. */
  id: string
  module: HsModuleId
  feature: string | null
  /** Only for this repository (a general rule for a word that means something else in the other one). */
  repo?: UpstreamRepoId
  /** Tried on the lower-cased scope and title, with a space between. */
  re: RegExp
  /** One example the rule was written for (a test runs every one). */
  example: { repo: UpstreamRepoId; scope: string | null; title: string }
}
/**
 * FIRST match wins, so the narrow rules come first ("recall_max_tokens" is the token budget, not recall; "entity resolution" is the graph, not retain). A change that matches nothing is UNMAPPED: shown as "unmapped, for a person to assign", and a rule never
 * guesses silently. Deliberately absent: "panel" (T3's "Select and manage multiple side-panel tabs" stays unmapped; a person may pick platform.changes), and the bare word "thread" ("Drag thread images" is not the thread list).
 */
export const MAP_RULES: readonly MapRule[] = [
  { id: 'rerank', module: 'memory', feature: 'memory.rerank', repo: 'hindsight', re: /re-?rank/, example: { repo: 'hindsight', scope: 'mcp', title: 'let search_knowledge_bank ask for the rerank (enable_reranking)' } },
  { id: 'budget', module: 'memory', feature: 'memory.budget', repo: 'hindsight', re: /max[_ -]?tokens|token[_ -]?(budget|limit)/, example: { repo: 'hindsight', scope: 'hermes', title: 'split recall_max_tokens across recall banks' } },
  { id: 'graph', module: 'memory', feature: 'memory.graph', repo: 'hindsight', re: /\b(entity|entities|knowledge graph|graph|relationships?)\b/, example: { repo: 'hindsight', scope: 'retain', title: "don't hold a pool connection while entity resolution scores names" } },
  { id: 'observations', module: 'memory', feature: 'memory.observations', repo: 'hindsight', re: /\b(consolidat\w*|observations?)\b/, example: { repo: 'hindsight', scope: 'consolidation', title: 'merge duplicate observations' } },
  { id: 'mental-models', module: 'memory', feature: 'memory.mental-models', repo: 'hindsight', re: /mental[ -]?models?/, example: { repo: 'hindsight', scope: null, title: 'refresh mental models on a schedule' } },
  { id: 'reflect', module: 'memory', feature: 'memory.reflect', repo: 'hindsight', re: /\breflect(ion)?\b/, example: { repo: 'hindsight', scope: null, title: 'reflect answers cite their sources' } },
  { id: 'time', module: 'memory', feature: 'memory.time', repo: 'hindsight', re: /\b(temporal|time[ -]?range|date range|as[ -]of)\b/, example: { repo: 'hindsight', scope: 'recall', title: 'temporal search understands "last week"' } },
  { id: 'meaning', module: 'memory', feature: 'memory.meaning', repo: 'hindsight', re: /\b(embeddings?|semantic|vector|pgvector)\b/, example: { repo: 'hindsight', scope: 'embeddings', title: 'a local embedding model for small installs' } },
  { id: 'words', module: 'memory', feature: 'memory.words', repo: 'hindsight', re: /\b(full[ -]?text|text search|keyword|bm25|fts)\b/, example: { repo: 'hindsight', scope: 'kb', title: 'text search finds the passage, not only the document' } },
  { id: 'latest-wins', module: 'memory', feature: 'memory.latest-wins', repo: 'hindsight', re: /\b(supersed\w*|contradict\w*)\b/, example: { repo: 'hindsight', scope: null, title: 'a newer fact supersedes the one it contradicts' } },
  { id: 'inject', module: 'memory', feature: 'memory.inject', repo: 'hindsight', re: /\binject\w*/, example: { repo: 'hindsight', scope: null, title: 'inject recalled memories into the prompt' } },
  { id: 'memory-general', module: 'memory', feature: null, repo: 'hindsight', re: /\b(retain\w*|recall\w*|memor(y|ies)|banks?|knowledge[ _]base|search_knowledge\w*|kb)\b/, example: { repo: 'hindsight', scope: 'retain', title: 'retain accepts a document id' } },
  { id: 'changes', module: 'platform', feature: 'platform.changes', repo: 't3code', re: /\b(diffs?|checkpoints?|turn changes|uncommitted)\b/, example: { repo: 't3code', scope: null, title: 'Syntax highlighting in diffs' } },
  { id: 'terminal', module: 'platform', feature: 'platform.terminal-drawer', repo: 't3code', re: /\b(terminals?|pty|node-pty|xterm)\b/, example: { repo: 't3code', scope: null, title: 'Terminal drawer remembers its height' } },
  { id: 'thread-status', module: 'platform', feature: 'platform.thread-status', repo: 't3code', re: /\b(sidebar|snooze\w*|settled?|pinned threads?|pin(ning)? threads?|thread (status|list|state|sections?))\b/, example: { repo: 't3code', scope: null, title: 'Snooze a thread from the sidebar' } },
  { id: 'worktree', module: 'platform', feature: 'platform.worktree', repo: 't3code', re: /\bworktrees?\b/, example: { repo: 't3code', scope: null, title: 'One worktree per thread' } },
  { id: 'keys', module: 'platform', feature: 'platform.keys', repo: 't3code', re: /\b(keybindings?|keyboard shortcuts?|shortcuts?)\b/, example: { repo: 't3code', scope: null, title: 'Custom keybindings for the composer' } },
]
export interface Mapped {
  module: HsModuleId | null
  feature: string | null
  matchedBy: 'rule' | null
  /** The rule's id, for the test and a tooltip. */
  rule: string | null
}
export function mapChange(repo: UpstreamRepoId, scope: string | null, title: string): Mapped {
  const text = `${scope ?? ''} ${title}`.toLowerCase()
  for (const r of MAP_RULES) if ((!r.repo || r.repo === repo) && r.re.test(text)) return { module: r.module, feature: r.feature, matchedBy: 'rule', rule: r.id }
  return { module: null, feature: null, matchedBy: null, rule: null }
}

// ---- rows from a release, merging, and a person's changes ------------------------------------------------------------------------------------------------------------------------------------------

/** What a source gives for one release (the parts of GitHub's release object that are used, already checked). */
export interface FoundRelease {
  repo: UpstreamRepoId
  tag: string
  date: string
  link: string
  prerelease: boolean
  changes: ParsedChange[]
}

export const isoOk = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(v) && !Number.isNaN(Date.parse(v))
const normTitle = (t: string): string => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** Adds what is new, and nothing else: a row already there (same key, or the same title in the same repository) is left exactly as it is, so a person's status, note and module are never touched. */
export function mergeFound(file: UpstreamFile, found: readonly FoundRelease[], now: string): { file: UpstreamFile; added: number } {
  const ids = new Set(file.rows.map(r => r.id))
  const keys = new Set(file.rows.map(r => r.key))
  const titles = new Set(file.rows.filter(r => r.count === null).map(r => `${r.repo} ${normTitle(r.title)}`))
  const add: UpstreamRow[] = []
  for (const rel of found) {
    rel.changes.forEach((c, i) => {
      const key = `${rel.repo}@${rel.tag}#${i + 1}`.slice(0, 160)
      if (keys.has(key)) return
      const tkey = `${rel.repo} ${normTitle(c.title)}`
      if (c.count === null && titles.has(tkey)) return
      let id = hash12(key)
      for (let n = 1; ids.has(id) && n < 20; n++) id = hash12(`${key}~${n}`)
      if (ids.has(id)) return
      const m = mapChange(rel.repo, c.scope, c.title)
      const repoPage = `https://github.com/${UPSTREAM_REPOS.find(r => r.id === rel.repo)!.slug}`
      add.push({
        id,
        key,
        repo: rel.repo,
        tag: rel.tag,
        date: rel.date,
        title: c.title,
        link: safeLink(c.link, safeLink(rel.link, repoPage)),
        kind: c.kind,
        scope: c.scope,
        count: c.count,
        prerelease: rel.prerelease,
        module: m.module,
        feature: m.feature,
        matchedBy: m.matchedBy,
        status: 'new',
        note: '',
        taskRef: null,
        statusBy: null,
        statusAt: null,
        firstSeen: now,
      })
      ids.add(id)
      keys.add(key)
      if (c.count === null) titles.add(tkey)
    })
  }
  if (add.length === 0) return { file, added: 0 }
  const rows = [...file.rows, ...add].sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return { file: { ...file, rows }, added: add.length }
}

/** A row a person has touched: never dropped to make room. */
export const touched = (r: UpstreamRow): boolean => r.status !== 'new' || r.note !== '' || r.matchedBy === 'person' || r.taskRef !== null || r.statusBy !== null

export interface HumanPatch {
  status?: UpstreamStatus
  note?: string
  /** A module id, or null for "unmapped". */
  module?: HsModuleId | null
  /** A feature id of that module, or null for none. */
  feature?: string | null
}
export type HumanResult = { file: UpstreamFile; row: UpstreamRow } | { refused: 'missing' | 'bad' }
/** A person's change to ONE row. Only these four fields can change; everything else of the row, and every other row, stays. A module or feature chosen here is 'person' for good (a later run never overwrites it). */
export function humanSet(file: UpstreamFile, id: string, patch: HumanPatch, by: string, now: string): HumanResult {
  const at = file.rows.findIndex(r => r.id === id)
  if (at < 0) return { refused: 'missing' }
  const row = file.rows[at]!
  const next: UpstreamRow = { ...row }
  if (patch.status !== undefined) {
    if (!(UPSTREAM_STATUSES as readonly string[]).includes(patch.status)) return { refused: 'bad' }
    next.status = patch.status
  }
  if (patch.note !== undefined) {
    if (typeof patch.note !== 'string' || [...patch.note].length > NOTE_MAX) return { refused: 'bad' }
    next.note = patch.note
  }
  if (patch.module !== undefined || patch.feature !== undefined) {
    let module = patch.module === undefined ? row.module : patch.module
    let feature = patch.feature === undefined ? (patch.module === undefined ? row.feature : null) : patch.feature
    if (feature !== null) {
      const of = featureModule(feature)
      if (of === null || (module !== null && module !== of)) return { refused: 'bad' }
      module = of
    }
    if (module !== null && !isHsModule(module)) return { refused: 'bad' }
    if (module === null) feature = null
    next.module = module
    next.feature = feature
    next.matchedBy = module === null ? null : 'person'
  }
  if (patch.status !== undefined || patch.note !== undefined || patch.module !== undefined || patch.feature !== undefined) {
    next.statusBy = plainText(by, PERSON_MAX) || 'Unknown person'
    next.statusAt = now
  }
  const rows = file.rows.slice()
  rows[at] = next
  return { file: { ...file, rows }, row: next }
}

// ---- the file: read strictly (a damaged one is never written over), written whole ----------------------------------------------------------------------------------------------------------------

export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).byteLength
export const serializeUpstream = (f: UpstreamFile): string => `${JSON.stringify(f)}\n`
export type UpstreamRead = { ok: true; file: UpstreamFile } | { ok: false }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, max: number): v is string => typeof v === 'string' && [...v].length <= max
const strOrNull = (v: unknown, max: number): v is string | null => v === null || str(v, max)
const intOrNull = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)

function isRow(v: unknown): v is UpstreamRow {
  if (!isObj(v)) return false
  return (
    typeof v.id === 'string' && ROW_ID_RE.test(v.id) &&
    str(v.key, 160) && (UPSTREAM_REPO_IDS as readonly unknown[]).includes(v.repo) && str(v.tag, TAG_MAX) && isoOk(v.date) &&
    str(v.title, TITLE_MAX) && typeof v.link === 'string' && GITHUB_LINK.test(v.link) &&
    (UPSTREAM_KINDS as readonly unknown[]).includes(v.kind) && strOrNull(v.scope, SCOPE_MAX) && intOrNull(v.count) && typeof v.prerelease === 'boolean' &&
    (v.module === null || isHsModule(v.module)) && strOrNull(v.feature, 60) && (v.feature === null || featureModule(v.feature) === v.module) &&
    (v.matchedBy === 'rule' || v.matchedBy === 'person' || v.matchedBy === null) && (v.module === null) === (v.matchedBy === null) &&
    (UPSTREAM_STATUSES as readonly unknown[]).includes(v.status) && str(v.note, NOTE_MAX) && strOrNull(v.taskRef, TASK_REF_MAX) && strOrNull(v.statusBy, PERSON_MAX) &&
    (v.statusAt === null || isoOk(v.statusAt)) && isoOk(v.firstSeen)
  )
}
function isRepoState(v: unknown): v is RepoState {
  if (!isObj(v)) return false
  const u = v.unreleased
  return (
    strOrNull(v.releasesUrl, 400) && strOrNull(v.releasesEtag, 300) && strOrNull(v.releasesLastModified, 100) && strOrNull(v.commitsUrl, 400) && strOrNull(v.commitsEtag, 300) && strOrNull(v.commitsLastModified, 100) &&
    (v.lastCheckedAt === null || isoOk(v.lastCheckedAt)) && (v.lastResult === null || ['ok', 'not-modified', 'moved', 'bad-response', 'network', 'blocked', 'limit-low', 'budget'].includes(v.lastResult as string)) &&
    strOrNull(v.movedTo, 400) &&
    (u === null || (isObj(u) && ['total', 'feature', 'fix', 'perf', 'breaking', 'other'].every(k => intOrNull(u[k]) && u[k] !== null)))
  )
}

/** Strict: a file that is there but is not exactly what this module writes is "damaged" ({ ok: false }): never read from and never written over. No text at all = no rows yet. */
export function parseUpstream(text: string | null): UpstreamRead {
  if (text === null) return { ok: true, file: emptyUpstream() }
  if (utf8Bytes(text) > MAX_UPSTREAM_FILE_BYTES) return { ok: false }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { ok: false }
  }
  if (!isObj(v) || v.version !== UPSTREAM_VERSION || !Array.isArray(v.rows) || v.rows.length > MAX_ROWS || !v.rows.every(isRow) || !isObj(v.repos) || !Array.isArray(v.calls)) return { ok: false }
  const repos = v.repos as Record<string, unknown>
  if (!Object.keys(repos).every(k => (UPSTREAM_REPO_IDS as readonly string[]).includes(k) && isRepoState(repos[k]))) return { ok: false }
  if (v.calls.length > 200 || !v.calls.every(t => typeof t === 'number' && Number.isFinite(t))) return { ok: false }
  if (!(v.blockedUntil === null || (typeof v.blockedUntil === 'number' && Number.isFinite(v.blockedUntil)))) return { ok: false }
  if (!(v.blockedWhy === null || v.blockedWhy === 'limit' || v.blockedWhy === 'errors')) return { ok: false }
  if (!(typeof v.failures === 'number' && Number.isSafeInteger(v.failures) && v.failures >= 0)) return { ok: false }
  if (!(v.lastRunAt === null || isoOk(v.lastRunAt)) || !(v.lastManualAt === null || (typeof v.lastManualAt === 'number' && Number.isFinite(v.lastManualAt)))) return { ok: false }
  const run = v.lastRun
  if (!(run === null || (isObj(run) && isoOk(run.at) && (run.trigger === 'timer' || run.trigger === 'person') && intOrNull(run.calls) && intOrNull(run.added) && isObj(run.repos)))) return { ok: false }
  const ids = new Set<string>()
  for (const r of v.rows as UpstreamRow[]) {
    if (ids.has(r.id)) return { ok: false }
    ids.add(r.id)
  }
  return { ok: true, file: v as unknown as UpstreamFile }
}

/** Under the caps, or null. Only a row nobody has touched is dropped (the oldest first); a touched row never is, and neither is a row in `keep`. Sizes are summed once (no re-serialising per row), then the result is measured for real. */
export function shrinkToCap(file: UpstreamFile, keep: ReadonlySet<string> = new Set()): { file: UpstreamFile; dropped: number } | null {
  const fits = (f: UpstreamFile) => f.rows.length <= MAX_ROWS && utf8Bytes(serializeUpstream(f)) <= MAX_UPSTREAM_FILE_BYTES
  if (fits(file)) return { file, dropped: 0 }
  const rowBytes = new Map<string, number>()
  let total = utf8Bytes(serializeUpstream({ ...file, rows: [] })) - 2
  for (const r of file.rows) {
    const b = utf8Bytes(JSON.stringify(r)) + 1
    rowBytes.set(r.id, b)
    total += b
  }
  const order = file.rows.filter(r => !touched(r) && !keep.has(r.id)).sort((a, b) => Date.parse(a.date) - Date.parse(b.date) || (a.id < b.id ? -1 : 1))
  const gone = new Set<string>()
  let count = file.rows.length
  for (const r of order) {
    if (count <= MAX_ROWS && total <= MAX_UPSTREAM_FILE_BYTES - 64) break
    gone.add(r.id)
    count--
    total -= rowBytes.get(r.id)!
  }
  const next: UpstreamFile = { ...file, rows: file.rows.filter(r => !gone.has(r.id)) }
  return fits(next) ? { file: next, dropped: gone.size } : null
}

// ---- what the routes answer, and the routes' own patterns ------------------------------------------------------------------------------------------------------------------------------------------

export interface UpstreamWatchStatus {
  /** This PC runs the watch (the Server does; a member PC never does). */
  runs: boolean
  running: boolean
  intervalHours: number
  nextCheckAt: string | null
  lastRunAt: string | null
  lastRun: RunSummary | null
  callsUsed: number
  callsMax: number
  windowHours: number
  /** A sentence from UPSTREAM_WORDS when a check cannot run now (blocked, or the budget is used), else null. */
  holdWords: string | null
  holdUntil: string | null
}
export interface UpstreamRepoWire {
  id: UpstreamRepoId
  title: string
  slug: string
  lastCheckedAt: string | null
  lastResult: RepoResult | null
  movedTo: string | null
  unreleased: UpstreamUnreleased | null
}
export interface UpstreamWire {
  rows: UpstreamRow[]
  /** Rows that match the filter, before `limit`. */
  total: number
  /** Rows still "new" (not looked at yet), over ALL rows. */
  newCount: number
  /** Rows that nothing mapped, over ALL rows. */
  unmappedCount: number
  repos: UpstreamRepoWire[]
  watch: UpstreamWatchStatus
  modules: readonly HsModuleId[]
  features: readonly { id: string; module: HsModuleId }[]
}
/** "Check now" starts the check in the background and answers at once; the page reads GET /hs/upstream (watch.running, watch.lastRun) to see it finish. */
export interface CheckNowWire {
  started: boolean
  reason: null | 'not-hub' | 'busy' | 'too-soon' | 'budget' | 'blocked' | 'unreadable'
  words: string | null
}

/**
 * The routes (under the agentic mount, so the page asks them at /agent-api/agentic/hs/upstream...): the first owner's own page only, and human-only. The ONE list the route table (agent/hs/upstream/routes.ts), the access policy (agent/agentic/access.ts) and
 * the member PC's pass-through list (agent/agentic/member-human.ts) all read, so the three can never disagree. A row id is 12 hex digits and nothing else, so `check` (which comes first) can never be taken for an id.
 */
export const UPSTREAM_ROUTE_PATTERNS: readonly (readonly [method: string, re: RegExp])[] = [
  ['GET', /^\/hs\/upstream$/],
  ['POST', /^\/hs\/upstream\/check$/],
  ['POST', /^\/hs\/upstream\/([0-9a-f]{12})$/],
]
/** Does this method and path (as a member's page asked it, without the query) belong to the upstream routes? Exact method, exact path, an id only in its own shape. */
export function upstreamMemberHumanRoute(method: unknown, rest: unknown): boolean {
  if (typeof method !== 'string' || typeof rest !== 'string' || rest.length > 100) return false
  return UPSTREAM_ROUTE_PATTERNS.some(([m, re]) => m === method && re.test(rest))
}
