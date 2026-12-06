// F-336 (Akash's request, relayed by the Lead on 24 Nov 2026, his words: "use Crew AI as a reference to build this for Agents task and memory building"; the Lead's list: "agent tasks (description, expected
// output, owner, dependencies, result, check step)"): the rules of an AGENT TASK, pure so a test pins every one. CrewAI is a reference only: its ideas (a task has a description and an expected output, an
// agent that owns it, earlier tasks whose results feed it, a result, and a guardrail that checks the result and sends the agent back with the reason, a few times) are written here in TypeScript; CrewAI
// is not used and no Python runs.
//
//   waiting  an earlier task it depends on is not done yet
//   ready    nothing holds it back; its owner has not started
//   working  its owner has it (the app sent it the brief, or the owner/person started it)
//   checking the owner submitted a result; the CHECK STEP decides: `human` (a person approves or rejects), `agent` (a named reviewer chat decides) or `none` (accepted as submitted)
//   done     accepted. Dependents that waited on it are ready now, and get its result in their brief
//   failed   the check rejected it `maxAttempts` times
//   cancelled  a person cancelled it
// A rejected result goes BACK to the owner with the reason (the task is `working` again, `feedback` set), until `maxAttempts` (3 by default) is used; then it is `failed`. A task whose dependency failed or
// was cancelled can never run: `blockedBy` says which (derived, never stored).

export const AGENT_TASK_STATUSES = ['waiting', 'ready', 'working', 'checking', 'done', 'failed', 'cancelled'] as const
export type AgentTaskStatus = (typeof AGENT_TASK_STATUSES)[number]
export const CHECK_KINDS = ['none', 'human', 'agent'] as const
export type CheckKind = (typeof CHECK_KINDS)[number]

export const STATUS_WORDS: Record<AgentTaskStatus, string> = { waiting: 'Waiting', ready: 'Ready', working: 'Working', checking: 'Being checked', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' }
export const CHECK_WORDS: Record<CheckKind, string> = { none: 'No check', human: 'A person checks it', agent: 'An agent checks it' }

/** An agent of a floor: the chat that does a task or checks it. Ids of this app's floors and agents. */
export interface AgentRef {
  floorId: string
  agentId: string
}
export const REF_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/
/** A task id: made here (a UUID) or by a page (letters, digits, - and _, 8 to 64). */
export const TASK_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

export const TASKS_MAX = 500
export const TITLE_MAX = 120
export const DESCRIPTION_MAX = 4000
export const EXPECTED_MAX = 2000
export const RESULT_MAX = 20_000
export const REASON_MAX = 1000
export const DEPS_MAX = 10
export const HISTORY_MAX = 10
export const ATTEMPT_RESULT_MAX = 2000
export const DEFAULT_ATTEMPTS = 3
export const MAX_ATTEMPTS_LIMIT = 5
/** How much of each earlier task's result goes into a later task's brief. */
export const CONTEXT_RESULT_MAX = 1500
export const MAX_FILE_BYTES = 6_000_000
export const FILE_VERSION = 1

export interface Attempt {
  n: number
  at: string
  /** What was submitted, cut at ATTEMPT_RESULT_MAX. */
  result: string
  verdict: 'pass' | 'fail' | 'auto' | 'pending'
  reason: string
  /** Who decided: a person's name, an agent's name, or "no check". */
  by: string
}

export interface TaskMaker {
  kind: 'person' | 'agent'
  id: string
  name: string
}

export interface AgentTask {
  id: string
  title: string
  description: string
  expectedOutput: string
  owner: AgentRef | null
  dependsOn: string[]
  check: { kind: CheckKind; reviewer: AgentRef | null }
  maxAttempts: number
  attempts: number
  status: AgentTaskStatus
  result: string | null
  /** Why the last result was rejected (shown to the owner in its next brief); null when none. */
  feedback: string | null
  history: Attempt[]
  /** Send the brief to the owner's chat when the task is ready (and again after a rejection). */
  autoSend: boolean
  /** When the brief was last typed into the owner's chat; null while it was not. */
  sentAt: string | null
  createdBy: TaskMaker
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export type AgentTaskWhy =
  | 'body'
  | 'title'
  | 'description'
  | 'expected'
  | 'owner'
  | 'depends'
  | 'depends-none'
  | 'cycle'
  | 'check'
  | 'reviewer'
  | 'attempts'
  | 'id'
  | 'action'
  | 'result'
  | 'reason'
  | 'verdict'
  | 'state'
  | 'full'
  | 'empty'
  | 'self-check'

export const AGENT_TASK_WHY_WORDS: Record<AgentTaskWhy, string> = {
  body: 'That is not a task I can read.',
  title: `Give the task a title of up to ${TITLE_MAX} characters.`,
  description: `Say what the task is: up to ${DESCRIPTION_MAX} characters.`,
  expected: `Say what the result must be: up to ${EXPECTED_MAX} characters.`,
  owner: 'The owner is an agent of one of your floors.',
  depends: `A task depends on at most ${DEPS_MAX} other tasks, each named once.`,
  'depends-none': 'A task it depends on does not exist.',
  cycle: 'Those dependencies would make a task wait for itself.',
  check: 'The check is none, a person, or an agent.',
  reviewer: 'A check by an agent needs a reviewer, who is an agent of one of your floors.',
  attempts: `Tries are 1 to ${MAX_ATTEMPTS_LIMIT}.`,
  id: 'That task id is not valid.',
  action: 'That is not something a task can do.',
  result: `The result is up to ${RESULT_MAX} characters and not empty.`,
  reason: `Say why, in up to ${REASON_MAX} characters.`,
  verdict: 'The verdict is pass or fail.',
  state: 'The task is not in a state where that can be done.',
  full: `There are ${TASKS_MAX} tasks already: remove some first.`,
  empty: 'Nothing to change.',
  'self-check': 'An agent cannot check its own task.',
}

export type Parsed<T> = { ok: true; v: T } | { ok: false; why: AgentTaskWhy }
const fail = (why: AgentTaskWhy): { ok: false; why: AgentTaskWhy } => ({ ok: false, why })
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isoOk = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v))
const sameRef = (a: AgentRef | null, b: AgentRef | null) => a !== null && b !== null && a.floorId === b.floorId && a.agentId === b.agentId

export const refOf = (v: unknown): AgentRef | null => (isObject(v) && Object.keys(v).length === 2 && typeof v.floorId === 'string' && REF_ID_RE.test(v.floorId) && typeof v.agentId === 'string' && REF_ID_RE.test(v.agentId) ? { floorId: v.floorId, agentId: v.agentId } : null)
export { sameRef }

const text = (v: unknown, max: number, why: AgentTaskWhy, required = true): Parsed<string> => {
  if (typeof v !== 'string') return fail(why)
  const t = v.trim()
  if ((required && !t) || t.length > max) return fail(why)
  return { ok: true, v: t }
}

export interface NewAgentTask {
  id?: string
  title: string
  description: string
  expectedOutput: string
  owner: AgentRef | null
  dependsOn: string[]
  check: { kind: CheckKind; reviewer: AgentRef | null }
  maxAttempts: number
  autoSend: boolean
}

function parseCheck(v: unknown, owner: AgentRef | null): Parsed<{ kind: CheckKind; reviewer: AgentRef | null }> {
  if (v === undefined) return { ok: true, v: { kind: 'human', reviewer: null } }
  if (!isObject(v) || typeof v.kind !== 'string' || !(CHECK_KINDS as readonly string[]).includes(v.kind)) return fail('check')
  for (const k of Object.keys(v)) if (k !== 'kind' && k !== 'reviewer') return fail('check')
  const kind = v.kind as CheckKind
  if (kind !== 'agent') return v.reviewer === undefined || v.reviewer === null ? { ok: true, v: { kind, reviewer: null } } : fail('check')
  const reviewer = refOf(v.reviewer)
  if (!reviewer) return fail('reviewer')
  if (sameRef(reviewer, owner)) return fail('self-check')
  return { ok: true, v: { kind, reviewer } }
}

/** The body of POST /agent-tasks (and what a chat's agent_task_create is turned into): exactly these keys, nothing else is kept. The default check is a person. */
export function parseNew(body: unknown): Parsed<NewAgentTask> {
  if (!isObject(body)) return fail('body')
  const allowed = ['id', 'title', 'description', 'expectedOutput', 'owner', 'dependsOn', 'check', 'maxAttempts', 'autoSend']
  for (const k of Object.keys(body)) if (!allowed.includes(k)) return fail('body')
  const title = text(body.title, TITLE_MAX, 'title')
  if (!title.ok) return title
  const description = text(body.description, DESCRIPTION_MAX, 'description')
  if (!description.ok) return description
  const expected = text(body.expectedOutput, EXPECTED_MAX, 'expected')
  if (!expected.ok) return expected
  let owner: AgentRef | null = null
  if (body.owner !== undefined && body.owner !== null) {
    owner = refOf(body.owner)
    if (!owner) return fail('owner')
  }
  let dependsOn: string[] = []
  if (body.dependsOn !== undefined) {
    if (!Array.isArray(body.dependsOn) || body.dependsOn.length > DEPS_MAX || body.dependsOn.some(d => typeof d !== 'string' || !TASK_ID_RE.test(d)) || new Set(body.dependsOn).size !== body.dependsOn.length) return fail('depends')
    dependsOn = body.dependsOn as string[]
  }
  const check = parseCheck(body.check, owner)
  if (!check.ok) return check
  let maxAttempts = DEFAULT_ATTEMPTS
  if (body.maxAttempts !== undefined) {
    if (typeof body.maxAttempts !== 'number' || !Number.isInteger(body.maxAttempts) || body.maxAttempts < 1 || body.maxAttempts > MAX_ATTEMPTS_LIMIT) return fail('attempts')
    maxAttempts = body.maxAttempts
  }
  if (body.autoSend !== undefined && typeof body.autoSend !== 'boolean') return fail('body')
  if (body.id !== undefined && (typeof body.id !== 'string' || !TASK_ID_RE.test(body.id))) return fail('id')
  return {
    ok: true,
    v: { ...(typeof body.id === 'string' ? { id: body.id } : {}), title: title.v, description: description.v, expectedOutput: expected.v, owner, dependsOn, check: check.v, maxAttempts, autoSend: body.autoSend !== false },
  }
}

export type TaskAction =
  | { kind: 'send' }
  | { kind: 'start' }
  | { kind: 'submit'; result: string }
  | { kind: 'approve' }
  | { kind: 'reject'; reason: string }
  | { kind: 'cancel' }
  | { kind: 'retry' }
  | { kind: 'edit'; edit: TaskEdit }

export interface TaskEdit {
  title?: string
  description?: string
  expectedOutput?: string
  owner?: AgentRef | null
  dependsOn?: string[]
  check?: { kind: CheckKind; reviewer: AgentRef | null }
  autoSend?: boolean
}

/** The body of PATCH /agent-tasks/:id: ONE of { action: 'send'|'start'|'approve'|'cancel'|'retry' }, { action: 'submit', result }, { action: 'reject', reason }, or an edit of the task's own fields. */
export function parseAction(body: unknown): Parsed<TaskAction> {
  if (!isObject(body)) return fail('body')
  const keys = Object.keys(body)
  if (!keys.length) return fail('empty')
  if ('action' in body) {
    const a = body.action
    if (a === 'send' || a === 'start' || a === 'approve' || a === 'cancel' || a === 'retry') return keys.length === 1 ? { ok: true, v: { kind: a } } : fail('body')
    if (a === 'submit') {
      if (keys.length !== 2 || !('result' in body)) return fail('result')
      const r = text(body.result, RESULT_MAX, 'result')
      return r.ok ? { ok: true, v: { kind: 'submit', result: r.v } } : r
    }
    if (a === 'reject') {
      if (keys.length !== 2 || !('reason' in body)) return fail('reason')
      const r = text(body.reason, REASON_MAX, 'reason')
      return r.ok ? { ok: true, v: { kind: 'reject', reason: r.v } } : r
    }
    return fail('action')
  }
  const edit: TaskEdit = {}
  for (const k of keys) {
    if (k === 'title') {
      const t = text(body.title, TITLE_MAX, 'title')
      if (!t.ok) return t
      edit.title = t.v
    } else if (k === 'description') {
      const t = text(body.description, DESCRIPTION_MAX, 'description')
      if (!t.ok) return t
      edit.description = t.v
    } else if (k === 'expectedOutput') {
      const t = text(body.expectedOutput, EXPECTED_MAX, 'expected')
      if (!t.ok) return t
      edit.expectedOutput = t.v
    } else if (k === 'owner') {
      if (body.owner === null) edit.owner = null
      else {
        const r = refOf(body.owner)
        if (!r) return fail('owner')
        edit.owner = r
      }
    } else if (k === 'dependsOn') {
      const d = body.dependsOn
      if (!Array.isArray(d) || d.length > DEPS_MAX || d.some(x => typeof x !== 'string' || !TASK_ID_RE.test(x)) || new Set(d).size !== d.length) return fail('depends')
      edit.dependsOn = d as string[]
    } else if (k === 'check') {
      const c = parseCheck(body.check, null)
      if (!c.ok) return c
      edit.check = c.v
    } else if (k === 'autoSend') {
      if (typeof body.autoSend !== 'boolean') return fail('body')
      edit.autoSend = body.autoSend
    } else return fail('body')
  }
  return { ok: true, v: { kind: 'edit', edit } }
}

// --- the state machine ---------------------------------------------------------------------------------------------------------------------------------------------

/** Tasks that have this task's id among their dependencies: the other way round. */
export const dependentsOf = (tasks: readonly AgentTask[], id: string) => tasks.filter(t => t.dependsOn.includes(id))

/** The dependencies of `task` that can never be done: failed, cancelled, or gone. Derived; never stored. */
export function blockedBy(task: Pick<AgentTask, 'dependsOn' | 'status'>, tasks: readonly AgentTask[]): string[] {
  if (task.status === 'done' || task.status === 'cancelled') return []
  return task.dependsOn.filter(id => {
    const d = tasks.find(t => t.id === id)
    return !d || d.status === 'failed' || d.status === 'cancelled'
  })
}

/** The status a task that nobody has started has, by its dependencies. */
export const holdStatus = (task: Pick<AgentTask, 'dependsOn'>, tasks: readonly AgentTask[]): 'waiting' | 'ready' => (task.dependsOn.every(id => tasks.find(t => t.id === id)?.status === 'done') ? 'ready' : 'waiting')

/** Would `id` depending on `deps` make a loop (some dependency, through its own dependencies, depends on `id`)? */
export function wouldCycle(tasks: readonly AgentTask[], id: string, deps: readonly string[]): boolean {
  const seen = new Set<string>()
  const stack = [...deps]
  while (stack.length) {
    const next = stack.pop() as string
    if (next === id) return true
    if (seen.has(next)) continue
    seen.add(next)
    const t = tasks.find(x => x.id === next)
    if (t) stack.push(...t.dependsOn)
  }
  return false
}

export function makeTask(v: NewAgentTask, id: string, by: TaskMaker, tasks: readonly AgentTask[], now: number): Parsed<AgentTask> {
  if (v.dependsOn.some(d => !tasks.some(t => t.id === d))) return fail('depends-none')
  if (wouldCycle(tasks, id, v.dependsOn)) return fail('cycle')
  const at = new Date(now).toISOString()
  const t: AgentTask = {
    id,
    title: v.title,
    description: v.description,
    expectedOutput: v.expectedOutput,
    owner: v.owner,
    dependsOn: v.dependsOn,
    check: v.check,
    maxAttempts: v.maxAttempts,
    attempts: 0,
    status: 'waiting',
    result: null,
    feedback: null,
    history: [],
    autoSend: v.autoSend,
    sentAt: null,
    createdBy: by,
    createdAt: at,
    updatedAt: at,
    finishedAt: null,
  }
  return { ok: true, v: { ...t, status: holdStatus(t, tasks) } }
}

/** What an agent or person did to a task. `by` is the name that goes into the history. */
const touch = (t: AgentTask, now: number, patch: Partial<AgentTask>): AgentTask => ({ ...t, ...patch, updatedAt: new Date(now).toISOString() })

/** Its owner starts it (the brief was sent, or the owner or a person says so). Only a ready task. */
export function start(t: AgentTask, now: number): Parsed<AgentTask> {
  if (t.status !== 'ready') return fail('state')
  return { ok: true, v: touch(t, now, { status: 'working' }) }
}

/**
 * The owner submits a result. From ready or working (a submission starts a task that was not started). The result is kept (cut) in the history. With no check it is accepted at once; otherwise the
 * task is being checked. The number of tries used goes up by one either way.
 */
export function submit(t: AgentTask, result: string, now: number): Parsed<AgentTask> {
  if (t.status !== 'ready' && t.status !== 'working') return fail('state')
  const r = text(result, RESULT_MAX, 'result')
  if (!r.ok) return r
  const n = t.attempts + 1
  const at = new Date(now).toISOString()
  const auto = t.check.kind === 'none'
  const entry: Attempt = { n, at, result: r.v.slice(0, ATTEMPT_RESULT_MAX), verdict: auto ? 'auto' : 'pending', reason: '', by: auto ? 'no check' : '' }
  const history = [...t.history, entry].slice(-HISTORY_MAX)
  return { ok: true, v: touch(t, now, { attempts: n, result: r.v, feedback: null, history, status: auto ? 'done' : 'checking', finishedAt: auto ? at : null }) }
}

/**
 * The check step decides on the result being checked. Pass: done. Fail: the reason goes back to the owner and the task is working again, unless the tries are used up: failed. `by` is who decided.
 */
export function decide(t: AgentTask, verdict: 'pass' | 'fail', reason: string, by: string, now: number): Parsed<AgentTask> {
  if (t.status !== 'checking') return fail('state')
  if (verdict !== 'pass' && verdict !== 'fail') return fail('verdict')
  const why = text(reason, REASON_MAX, 'reason', verdict === 'fail')
  if (!why.ok) return why
  const at = new Date(now).toISOString()
  const history = t.history.map((h, i) => (i === t.history.length - 1 ? { ...h, verdict, reason: why.v, by: by.slice(0, 80) } : h))
  if (verdict === 'pass') return { ok: true, v: touch(t, now, { status: 'done', history, finishedAt: at }) }
  if (t.attempts >= t.maxAttempts) return { ok: true, v: touch(t, now, { status: 'failed', history, feedback: why.v, finishedAt: at }) }
  return { ok: true, v: touch(t, now, { status: 'working', history, feedback: why.v }) }
}

/** A person cancels it: not a finished one. */
export function cancel(t: AgentTask, now: number): Parsed<AgentTask> {
  if (t.status === 'done' || t.status === 'cancelled') return fail('state')
  return { ok: true, v: touch(t, now, { status: 'cancelled', finishedAt: new Date(now).toISOString() }) }
}

/** A person tries a failed or cancelled task again: tries start from none, the result and the reason go, the history stays; ready or waiting by its dependencies. */
export function retry(t: AgentTask, tasks: readonly AgentTask[], now: number): Parsed<AgentTask> {
  if (t.status !== 'failed' && t.status !== 'cancelled') return fail('state')
  return { ok: true, v: touch(t, now, { attempts: 0, result: null, feedback: null, sentAt: null, finishedAt: null, status: holdStatus(t, tasks) }) }
}

/** A change of the task's own words, owner, dependencies and check: only before it is started (waiting or ready). */
export function applyEdit(t: AgentTask, e: TaskEdit, tasks: readonly AgentTask[], now: number): Parsed<AgentTask> {
  if (t.status !== 'waiting' && t.status !== 'ready') return fail('state')
  const next: AgentTask = {
    ...t,
    ...(e.title !== undefined ? { title: e.title } : {}),
    ...(e.description !== undefined ? { description: e.description } : {}),
    ...(e.expectedOutput !== undefined ? { expectedOutput: e.expectedOutput } : {}),
    ...(e.owner !== undefined ? { owner: e.owner } : {}),
    ...(e.dependsOn !== undefined ? { dependsOn: e.dependsOn } : {}),
    ...(e.check !== undefined ? { check: e.check } : {}),
    ...(e.autoSend !== undefined ? { autoSend: e.autoSend } : {}),
  }
  if (next.check.kind === 'agent' && sameRef(next.check.reviewer, next.owner)) return fail('self-check')
  if (e.dependsOn !== undefined) {
    if (e.dependsOn.some(d => !tasks.some(x => x.id === d))) return fail('depends-none')
    if (wouldCycle(tasks, t.id, e.dependsOn)) return fail('cycle')
  }
  return { ok: true, v: touch(next, now, { status: holdStatus(next, tasks) }) }
}

/**
 * Tasks that were waiting and whose dependencies are all done now become ready. Returns the new list and the ids that changed (the caller sends their briefs). One pass is enough: a task becoming ready
 * does not make anything done.
 */
export function promote(tasks: readonly AgentTask[], now: number): { tasks: AgentTask[]; promoted: string[] } {
  const promoted: string[] = []
  const out = tasks.map(t => {
    if (t.status !== 'waiting' || holdStatus(t, tasks) !== 'ready') return t
    promoted.push(t.id)
    return touch(t, now, { status: 'ready' })
  })
  return { tasks: out, promoted }
}

/**
 * Does this change ask for the brief to be typed into the owner's chat? Yes when the task has an owner and wants sending (autoSend), and it just became ready, or it was being checked and was sent back with
 * the reason. Never for a task that stays as it was, or one that goes on to done, failed or cancelled.
 */
export function shouldSend(before: AgentTask | undefined, after: AgentTask): boolean {
  if (!after.autoSend || after.owner === null) return false
  if (after.status === 'ready' && before?.status !== 'ready') return true
  return after.status === 'working' && before?.status === 'checking'
}

// --- the brief ---------------------------------------------------------------------------------------------------------------------------------------------------

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}... (cut)` : s)

/**
 * What the owner's chat is sent: CrewAI's idea of a task with a description, an expected output and the CONTEXT of the tasks it depends on (their results, cut), and, after a rejection, why. It ends with
 * how to hand the result back. `nameOf` turns an agent ref into a name; plain text, no markup.
 */
export function briefOf(t: AgentTask, tasks: readonly AgentTask[], nameOf: (r: AgentRef) => string): string {
  const lines: string[] = [`[Task from the app: ${t.title}] (id ${t.id})`, '', `What to do: ${t.description}`, '', `What the result must be: ${t.expectedOutput}`]
  const deps = t.dependsOn.map(id => tasks.find(x => x.id === id)).filter((d): d is AgentTask => d !== undefined && d.status === 'done' && d.result !== null)
  if (deps.length) {
    lines.push('', 'Results of the tasks this one follows (use them):')
    for (const d of deps) lines.push(`- ${d.title}: ${cut(d.result as string, CONTEXT_RESULT_MAX)}`)
  }
  if (t.feedback) lines.push('', `Your last result was not accepted (try ${t.attempts} of ${t.maxAttempts}). Why: ${t.feedback}`)
  const who = t.check.kind === 'none' ? 'It is accepted as you submit it.' : t.check.kind === 'human' ? 'A person will check it.' : `${t.check.reviewer ? nameOf(t.check.reviewer) : 'A reviewer'} will check it.`
  lines.push('', `When it is done, call the tool agent_task_submit with this id and your result. ${who}`)
  return lines.join('\n')
}

/** What a REVIEWER agent's chat is sent when a result is ready to be checked: the task, what the result had to be, the result (cut), and how to decide. */
export function reviewBriefOf(t: AgentTask, nameOf: (r: AgentRef) => string): string {
  return [
    `[Task to check, from the app: ${t.title}] (id ${t.id})`,
    '',
    `What it was to do: ${t.description}`,
    '',
    `What the result had to be: ${t.expectedOutput}`,
    '',
    `The result, from ${t.owner ? nameOf(t.owner) : 'its owner'} (try ${t.attempts} of ${t.maxAttempts}):`,
    cut(t.result ?? '', RESULT_MAX),
    '',
    'Check it against what the result had to be. Then call the tool agent_task_decide with this id: verdict pass, or verdict fail with the reason (what is missing or wrong), which is sent back to the owner.',
  ].join('\n')
}

// --- what the page is sent ----------------------------------------------------------------------------------------------------------------------------------------

export interface AgentTaskWire extends AgentTask {
  /** Dependencies that can never be done (failed, cancelled or gone). */
  blockedBy: string[]
}
export const toWire = (t: AgentTask, tasks: readonly AgentTask[]): AgentTaskWire => ({ ...t, blockedBy: blockedBy(t, tasks) })

export interface AgentTasksAnswer {
  tasks: AgentTaskWire[]
}

/** Open first (working, being checked, ready, waiting), then the finished ones; newest first within each. */
export function sortTasks<T extends Pick<AgentTask, 'status' | 'createdAt'>>(list: readonly T[]): T[] {
  const rank: Record<AgentTaskStatus, number> = { checking: 0, working: 1, ready: 2, waiting: 3, failed: 4, done: 5, cancelled: 6 }
  return [...list].sort((a, b) => rank[a.status] - rank[b.status] || Date.parse(b.createdAt) - Date.parse(a.createdAt))
}

// --- the file ----------------------------------------------------------------------------------------------------------------------------------------------------

export interface AgentTasksFile {
  version: typeof FILE_VERSION
  tasks: AgentTask[]
}
export const emptyAgentTasks = (): AgentTasksFile => ({ version: FILE_VERSION, tasks: [] })

function readRef(v: unknown): AgentRef | null | undefined {
  if (v === null) return null
  return refOf(v) ?? undefined
}

function readTask(raw: unknown): AgentTask | null {
  if (!isObject(raw) || typeof raw.id !== 'string' || !TASK_ID_RE.test(raw.id)) return null
  const title = text(raw.title, TITLE_MAX, 'title')
  const description = text(raw.description, DESCRIPTION_MAX, 'description')
  const expected = text(raw.expectedOutput, EXPECTED_MAX, 'expected')
  if (!title.ok || !description.ok || !expected.ok) return null
  const owner = readRef(raw.owner)
  if (owner === undefined) return null
  if (!Array.isArray(raw.dependsOn) || raw.dependsOn.length > DEPS_MAX || raw.dependsOn.some(d => typeof d !== 'string' || !TASK_ID_RE.test(d))) return null
  if (!isObject(raw.check) || typeof raw.check.kind !== 'string' || !(CHECK_KINDS as readonly string[]).includes(raw.check.kind)) return null
  const reviewer = readRef(raw.check.reviewer)
  if (reviewer === undefined) return null
  if (typeof raw.status !== 'string' || !(AGENT_TASK_STATUSES as readonly string[]).includes(raw.status)) return null
  if (typeof raw.maxAttempts !== 'number' || !Number.isInteger(raw.maxAttempts) || raw.maxAttempts < 1 || raw.maxAttempts > MAX_ATTEMPTS_LIMIT) return null
  if (typeof raw.attempts !== 'number' || !Number.isInteger(raw.attempts) || raw.attempts < 0 || raw.attempts > MAX_ATTEMPTS_LIMIT + 1) return null
  if (!isoOk(raw.createdAt) || !isoOk(raw.updatedAt) || (raw.finishedAt !== null && !isoOk(raw.finishedAt)) || (raw.sentAt !== null && !isoOk(raw.sentAt))) return null
  const result = raw.result === null ? null : typeof raw.result === 'string' && raw.result.length <= RESULT_MAX ? raw.result : undefined
  const feedback = raw.feedback === null ? null : typeof raw.feedback === 'string' && raw.feedback.length <= REASON_MAX ? raw.feedback : undefined
  if (result === undefined || feedback === undefined) return null
  const by = raw.createdBy
  if (!isObject(by) || (by.kind !== 'person' && by.kind !== 'agent') || typeof by.id !== 'string' || by.id.length > 64 || typeof by.name !== 'string') return null
  const history: Attempt[] = []
  if (!Array.isArray(raw.history)) return null
  for (const h of raw.history.slice(-HISTORY_MAX)) {
    if (!isObject(h) || typeof h.n !== 'number' || !isoOk(h.at) || typeof h.result !== 'string' || typeof h.reason !== 'string' || typeof h.by !== 'string') continue
    if (h.verdict !== 'pass' && h.verdict !== 'fail' && h.verdict !== 'auto' && h.verdict !== 'pending') continue
    history.push({ n: Math.trunc(h.n), at: h.at, result: h.result.slice(0, ATTEMPT_RESULT_MAX), verdict: h.verdict, reason: h.reason.slice(0, REASON_MAX), by: h.by.slice(0, 80) })
  }
  return {
    id: raw.id,
    title: title.v,
    description: description.v,
    expectedOutput: expected.v,
    owner,
    dependsOn: raw.dependsOn as string[],
    check: { kind: raw.check.kind as CheckKind, reviewer },
    maxAttempts: raw.maxAttempts,
    attempts: raw.attempts,
    status: raw.status as AgentTaskStatus,
    result,
    feedback,
    history,
    autoSend: raw.autoSend !== false,
    sentAt: raw.sentAt as string | null,
    createdBy: { kind: by.kind, id: by.id, name: by.name.slice(0, 80) },
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    finishedAt: raw.finishedAt as string | null,
  }
}

/** What a file says. Tolerant on purpose: anything odd is "no tasks" or a dropped task, never a crash and never a guess; no key beyond the ones above survives. */
export function parseAgentTasks(raw: unknown): AgentTasksFile {
  const out = emptyAgentTasks()
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_FILE_BYTES) return out
  let j: unknown
  try {
    j = JSON.parse(raw)
  } catch {
    return out
  }
  if (!isObject(j) || j.version !== FILE_VERSION || !Array.isArray(j.tasks)) return out
  const ids = new Set<string>()
  for (const r of j.tasks) {
    if (out.tasks.length >= TASKS_MAX) break
    const t = readTask(r)
    if (!t || ids.has(t.id)) continue
    ids.add(t.id)
    out.tasks.push(t)
  }
  return out
}

export const serializeAgentTasks = (f: AgentTasksFile): string => `${JSON.stringify({ version: FILE_VERSION, tasks: f.tasks })}\n`
