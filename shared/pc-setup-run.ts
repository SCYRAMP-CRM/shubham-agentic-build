/**
 * F-405 (Shubham, 2 Dec 2026, order o2bc5: "make those steps executable ... if I click Run/Execute, then on that machine it should automatically start"):
 * a Run button on the Setup steps that need no person. THE FIXED LIST: this table is the only thing that ever runs. A request carries a step id and nothing
 * else (never a command, never a part of one); the PC that runs it looks the id up in ITS OWN copy of this table, so even a Server (or a page) that is wrong
 * can only ask for a step that is listed. Nothing here reads a request, a chat, a file or the environment to build a command line.
 *
 * Where it runs: on the PC whose agent gets the order. The page asks its own agent; for another PC the Server forwards the order over their link on the
 * 'pc-setup-run-v1' stream (one JSON line in, one JSON line out, like Ports, Dependencies and the build update); the member runs it on itself and only
 * for its own Server. The owner only, by hand: the agent refuses a chat tool and anyone who is not signed in as the first owner.
 *
 * Not in the list, on purpose: every sign-in and approval (those are the person's), the app's own install (the page is already running; Install.cmd
 * would restart the app under its chats), the administrator firewall change, and anything that needs a sudo password typed on that PC.
 */

import { NODE_PROVED } from './node-proved.ts'

export const PC_SETUP_STREAM = 'pc-setup-run-v1'
export const PC_SETUP_PREFIX = '/pc-setup'
export const PC_SETUP_PROTOCOL = 1 as const

export type RunOs = 'windows' | 'linux'
/** none: the person's own account is enough. admin: Windows asks on that PC ("Do you want to allow this app...") and somebody there must say Yes. */
export type RunRights = 'none' | 'admin'

export interface RunPart {
  title: string
  rights: RunRights
  /** The exact script text on Windows (PowerShell) and on Linux (sh); a system with no text has no way to run this part here: it is left to the person. */
  windows?: string
  linux?: string
  /** Why a system with no text is left to the person (shown in the dialog). */
  byHand?: string
}

export interface RunStep {
  /** A Setup step's id (src/setup/steps.tsx). */
  id: string
  title: string
  parts: readonly RunPart[]
}

/** winget's own answer for "already installed and nothing newer": 0x8A15002B. That is not a failure of a setup step. */
const WINGET_UP_TO_DATE = -1978335189
/** `winget install` for one package id (and, when given, EXACTLY one version of it), written so nothing waits on a question and "already there" is a success. */
const winget = (id: string, version?: string) =>
  `winget install --id ${id} --exact${version ? ` --version ${version}` : ''} --silent --accept-package-agreements --accept-source-agreements; if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne ${WINGET_UP_TO_DATE}) { exit $LASTEXITCODE }`
const NO_SUDO = 'Needs an administrator password typed on that PC (sudo): do it by hand there.'

// F-422 (Shubham, 5 Dec 2026): Node, Git and Claude Code are three Setup steps. Each part is written ONCE here: the three steps and the old combined one are made of the same parts, so what a step runs cannot differ from the others.
// Node: EXACTLY the version Christopher is proved with (NODE_PROVED, shared/node-proved.ts: the Codex bridge refuses any other), never the newest 24.x. winget's package OpenJS.NodeJS.LTS carries only Node 26 now (5 Dec 2026), so the 24 line is its own package: OpenJS.NodeJS.24.
const NODE_PART: RunPart = { title: `Node.js ${NODE_PROVED}`, rights: 'admin', windows: winget('OpenJS.NodeJS.24', NODE_PROVED), byHand: NO_SUDO }
const GIT_PART: RunPart = { title: 'Git', rights: 'admin', windows: winget('Git.Git'), byHand: NO_SUDO }
const CLAUDE_CODE_PART: RunPart = { title: 'Claude Code', rights: 'none', windows: 'irm https://claude.ai/install.ps1 | iex', linux: 'curl -fsSL https://claude.ai/install.sh | bash' }

/** The ONE list. Order matters: a step's parts run one after the other and stop at the first that fails. */
export const RUN_STEPS: readonly RunStep[] = Object.freeze([
  // The old combined step, KEPT ("keep the old way"): a page or a Server that is not updated yet still asks for it by this id. The Setup page has the three steps below instead (src/setup/steps.tsx).
  {
    id: 'node-git-claude',
    title: 'Install Node, Git and Claude',
    parts: [NODE_PART, GIT_PART, CLAUDE_CODE_PART],
  },
  { id: 'chrome', title: 'Install Google Chrome', parts: [{ title: 'Google Chrome', rights: 'admin', windows: winget('Google.Chrome'), byHand: NO_SUDO }] },
  { id: 'github-cli', title: 'Install GitHub CLI', parts: [{ title: 'GitHub CLI', rights: 'admin', windows: winget('GitHub.cli'), byHand: NO_SUDO }] },
  { id: 'aws-cli', title: 'Install the AWS CLI', parts: [{ title: 'AWS CLI', rights: 'admin', windows: winget('Amazon.AWSCLI'), byHand: NO_SUDO }] },
  { id: 'tailscale', title: 'Install Tailscale', parts: [{ title: 'Tailscale', rights: 'admin', windows: winget('Tailscale.Tailscale'), byHand: NO_SUDO }] },
  // F-422: the three Setup steps (ids as in src/setup/steps.tsx; 'claude-code', not 'claude': that is the later CRM sign-in step).
  { id: 'node', title: 'Install Node.js', parts: [NODE_PART] },
  { id: 'git', title: 'Install Git', parts: [GIT_PART] },
  { id: 'claude-code', title: 'Install Claude Code', parts: [CLAUDE_CODE_PART] },
] satisfies readonly RunStep[])

/** Runnable ids that are not Setup steps any more: they stay only so that a page or Server that is not updated yet is still understood (a test names them, so a stray id cannot hide here). */
export const LEGACY_RUN_STEPS: readonly string[] = Object.freeze(['node-git-claude'])

/** Setup steps that are never run from here, and the one plain reason shown instead of a button. */
export const NOT_RUNNABLE: Readonly<Record<string, string>> = Object.freeze({
  'chrome-profiles': 'You do this yourself: it is a sign-in.',
  'github-accounts': 'You do this yourself: it is a sign-in.',
  'aws-sign-in': 'You do this yourself: it is a sign-in, and no agent types or sees an AWS key.',
  // F-431: step 3 copies the app's files from GitHub into this PC's own folder: by hand or with its double-click file, never from the app's page.
  repo: 'By hand, or with the double-click file: it copies the app’s files from GitHub into this PC’s own folder.',
  'shubham-agentic': 'By hand with Install.cmd: it restarts the app, so it is not run from the app’s own page.',
  join: 'You do this yourself: both screens show a number you compare.',
  claude: 'You do this yourself: it is your own CRM sign-in.',
  control: 'You do this yourself: it sets a password.',
  tailnet: 'By hand: it asks for an administrator and changes the firewall.',
  phone: 'On the phone itself.',
})

export const stepById = (id: string): RunStep | undefined => RUN_STEPS.find(s => s.id === id)
export const partText = (p: RunPart, os: RunOs): string | null => p[os] ?? null
/** A step can be run on a system when at least one of its parts has text there. */
export const runnableOn = (s: RunStep, os: RunOs): boolean => s.parts.some(p => partText(p, os) !== null)

// ---------------------------------------------------------------- the protocol

export type RunState = 'running' | 'done' | 'failed' | 'cancelled' | 'timed-out'
export type RunOp = 'steps' | 'prepare' | 'run' | 'poll' | 'cancel'

export interface RunActor {
  id: string
  sid: string
}
/** What the Server sends a member (one JSON line, at most 4 KiB). Nothing here is ever a command. */
export interface RunRequest {
  protocol: 1
  targetId: string
  actor: RunActor
  op: RunOp
  step?: string
  token?: string
  run?: string
  after?: number
}

export interface RunStepInfo {
  id: string
  title: string
  runnable: boolean
  /** When it is not runnable on this PC: the one plain reason. */
  reason: string | null
}
export interface RunStepsReply {
  protocol: 1
  pcId: string
  os: RunOs | 'other'
  steps: RunStepInfo[]
  /** The run that is going on now (or finished last), so a page that was closed can pick it up. */
  current: { run: string; step: string; state: RunState } | null
}
export interface RunPartInfo {
  title: string
  rights: RunRights
  /** The exact text this PC will run; null when this part is left to the person on this system. */
  command: string | null
  byHand: string | null
}
export interface RunPrepareReply {
  protocol: 1
  pcId: string
  step: string
  title: string
  parts: RunPartInfo[]
  token: string
  expiresAt: string
}
export interface RunStartReply {
  protocol: 1
  pcId: string
  run: string
}
export interface RunPollReply {
  protocol: 1
  pcId: string
  run: string
  step: string
  state: RunState
  exitCode: number | null
  startedAt: string
  endedAt: string | null
  /** Which part is going (1-based) of how many. */
  part: { n: number; of: number; title: string } | null
  /** Lines from `after` on (numbered from 0 for the whole run; older ones may have been dropped), and the number to ask for next. */
  from: number
  lines: string[]
  next: number
  /** The line being written right now (no newline yet). */
  tail: string
}
export type RunReply = RunStepsReply | RunPrepareReply | RunStartReply | RunPollReply

export type RunErrorCode =
  | 'owner-required'
  | 'invalid-request'
  | 'not-listed'
  | 'not-runnable'
  | 'token-required'
  | 'token-expired'
  | 'busy'
  | 'no-such-run'
  | 'peer-unsupported'
  | 'target-offline'
  | 'target-error'
export const RUN_ERROR_CODES: readonly RunErrorCode[] = ['owner-required', 'invalid-request', 'not-listed', 'not-runnable', 'token-required', 'token-expired', 'busy', 'no-such-run', 'peer-unsupported', 'target-offline', 'target-error']

export const RUN_LIMITS = Object.freeze({
  /** Lines kept per run, bytes kept per run, characters of one line, lines in one answer. */
  keepLines: 2000,
  keepBytes: 262_144,
  lineChars: 400,
  answerLines: 200,
  /** A run that goes on longer than this is stopped. */
  capMs: 30 * 60_000,
  /** How long a prepared confirmation is good for. */
  tokenMs: 60_000,
  /** Finished runs kept in memory. */
  keepRuns: 5,
})

// ---------------------------------------------------------------- strict checks (what a member says is checked again by the Server)

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const keysAre = (v: Record<string, unknown>, allowed: readonly string[]) => Object.keys(v).every(k => allowed.includes(k))
/** A short plain string: no control characters (a tab is not one we keep), a bounded length. */
const plain = (v: unknown, max: number, min = 1): v is string => typeof v === 'string' && v.length >= min && v.length <= max && ![...v].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
const ID = /^[a-z0-9]{16}$/
const HEX = /^[a-f0-9]{64}$/
const SID = /^[a-zA-Z0-9_-]{1,128}$/
export const isPcId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
export const isRunId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{16}$/.test(v)
export const isToken = (v: unknown): v is string => typeof v === 'string' && HEX.test(v)
export const isSid = (v: unknown): v is string => typeof v === 'string' && SID.test(v)
const STATES: readonly string[] = ['running', 'done', 'failed', 'cancelled', 'timed-out']
const OSES: readonly string[] = ['windows', 'linux', 'other']
const isIso = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v))

/** A request as the member gets it: exactly the allowed keys, bounded, with an op that fits its fields. null when it is not that. */
export function cleanRequest(raw: unknown, selfId: string): RunRequest | null {
  if (!obj(raw) || !keysAre(raw, ['protocol', 'targetId', 'actor', 'op', 'step', 'token', 'run', 'after']) || raw.protocol !== PC_SETUP_PROTOCOL || raw.targetId !== selfId) return null
  const a = raw.actor
  if (!obj(a) || !keysAre(a, ['id', 'sid']) || !plain(a.id, 64) || !isSid(a.sid)) return null
  const op = raw.op
  if (op !== 'steps' && op !== 'prepare' && op !== 'run' && op !== 'poll' && op !== 'cancel') return null
  const out: RunRequest = { protocol: 1, targetId: selfId, actor: { id: a.id, sid: a.sid }, op }
  const want: readonly string[] = {
    steps: [] as string[],
    prepare: ['step'],
    run: ['step', 'token'],
    poll: ['run', 'after'],
    cancel: ['run'],
  }[op]
  for (const k of ['step', 'token', 'run', 'after']) if ((raw[k] !== undefined) !== want.includes(k)) return null
  if (raw.step !== undefined) {
    if (!plain(raw.step, 40)) return null
    out.step = raw.step
  }
  if (raw.token !== undefined) {
    if (!isToken(raw.token)) return null
    out.token = raw.token
  }
  if (raw.run !== undefined) {
    if (!isRunId(raw.run)) return null
    out.run = raw.run
  }
  if (raw.after !== undefined) {
    if (!Number.isSafeInteger(raw.after) || (raw.after as number) < 0) return null
    out.after = raw.after as number
  }
  return out
}

const cleanCurrent = (v: unknown): RunStepsReply['current'] | undefined => {
  if (v === null) return null
  if (!obj(v) || !keysAre(v, ['run', 'step', 'state']) || !isRunId(v.run) || !plain(v.step, 40) || !STATES.includes(String(v.state))) return undefined
  return { run: v.run, step: v.step, state: v.state as RunState }
}

/** What a member answered, checked for this op and this PC: known words, bounded sizes, no extra keys. null when it is not that. */
export function cleanReply(op: RunOp, raw: unknown, pcId: string): RunReply | null {
  if (!obj(raw) || raw.protocol !== PC_SETUP_PROTOCOL || raw.pcId !== pcId) return null
  if (op === 'steps') {
    if (!keysAre(raw, ['protocol', 'pcId', 'os', 'steps', 'current']) || !OSES.includes(String(raw.os)) || !Array.isArray(raw.steps) || raw.steps.length > 40) return null
    const steps: RunStepInfo[] = []
    for (const s of raw.steps) {
      if (!obj(s) || !keysAre(s, ['id', 'title', 'runnable', 'reason']) || !plain(s.id, 40) || !plain(s.title, 120) || typeof s.runnable !== 'boolean' || !(s.reason === null || plain(s.reason, 240))) return null
      steps.push({ id: s.id, title: s.title, runnable: s.runnable, reason: s.reason })
    }
    const current = cleanCurrent(raw.current)
    if (current === undefined) return null
    return { protocol: 1, pcId, os: raw.os as RunStepsReply['os'], steps, current }
  }
  if (op === 'prepare') {
    if (!keysAre(raw, ['protocol', 'pcId', 'step', 'title', 'parts', 'token', 'expiresAt']) || !plain(raw.step, 40) || !plain(raw.title, 120) || !isToken(raw.token) || !isIso(raw.expiresAt) || !Array.isArray(raw.parts) || raw.parts.length < 1 || raw.parts.length > 12) return null
    const parts: RunPartInfo[] = []
    for (const p of raw.parts) {
      if (!obj(p) || !keysAre(p, ['title', 'rights', 'command', 'byHand']) || !plain(p.title, 120) || (p.rights !== 'none' && p.rights !== 'admin') || !(p.command === null || plain(p.command, 1200)) || !(p.byHand === null || plain(p.byHand, 240))) return null
      parts.push({ title: p.title, rights: p.rights, command: p.command, byHand: p.byHand })
    }
    return { protocol: 1, pcId, step: raw.step, title: raw.title, parts, token: raw.token, expiresAt: raw.expiresAt }
  }
  if (op === 'run') {
    if (!keysAre(raw, ['protocol', 'pcId', 'run']) || !isRunId(raw.run)) return null
    return { protocol: 1, pcId, run: raw.run }
  }
  // poll and cancel answer with the run
  if (!keysAre(raw, ['protocol', 'pcId', 'run', 'step', 'state', 'exitCode', 'startedAt', 'endedAt', 'part', 'from', 'lines', 'next', 'tail'])) return null
  if (!isRunId(raw.run) || !plain(raw.step, 40) || !STATES.includes(String(raw.state)) || !(raw.exitCode === null || Number.isSafeInteger(raw.exitCode)) || !isIso(raw.startedAt) || !(raw.endedAt === null || isIso(raw.endedAt))) return null
  if (!Number.isSafeInteger(raw.from) || !Number.isSafeInteger(raw.next) || (raw.from as number) < 0 || (raw.next as number) < (raw.from as number) || !Array.isArray(raw.lines) || raw.lines.length > RUN_LIMITS.answerLines) return null
  if (raw.next !== (raw.from as number) + raw.lines.length) return null
  const lines: string[] = []
  for (const l of raw.lines) {
    if (typeof l !== 'string' || l.length > RUN_LIMITS.lineChars) return null
    lines.push(l)
  }
  if (typeof raw.tail !== 'string' || raw.tail.length > RUN_LIMITS.lineChars) return null
  let part: RunPollReply['part'] = null
  if (raw.part !== null) {
    const p = raw.part
    if (!obj(p) || !keysAre(p, ['n', 'of', 'title']) || !Number.isSafeInteger(p.n) || !Number.isSafeInteger(p.of) || (p.n as number) < 1 || (p.of as number) < (p.n as number) || (p.of as number) > 12 || !plain(p.title, 120)) return null
    part = { n: p.n as number, of: p.of as number, title: p.title }
  }
  return {
    protocol: 1,
    pcId,
    run: raw.run,
    step: raw.step,
    state: raw.state as RunState,
    exitCode: raw.exitCode as number | null,
    startedAt: raw.startedAt,
    endedAt: raw.endedAt as string | null,
    part,
    from: raw.from as number,
    lines,
    next: raw.next as number,
    tail: raw.tail,
  }
}
