import { randomBytes } from 'node:crypto'
import { spawn as nodeSpawn } from 'node:child_process'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { Duplex } from 'node:stream'
import { SBSKRRT_ID } from '../shared/auth.ts'
import {
  cleanReply,
  cleanRequest,
  isPcId,
  isRunId,
  isToken,
  NOT_RUNNABLE,
  PC_SETUP_PREFIX,
  PC_SETUP_PROTOCOL,
  PC_SETUP_STREAM,
  partText,
  RUN_ERROR_CODES,
  RUN_LIMITS,
  RUN_STEPS,
  runnableOn,
  stepById,
  type RunActor,
  type RunErrorCode,
  type RunOs,
  type RunPollReply,
  type RunPrepareReply,
  type RunReply,
  type RunRequest,
  type RunStartReply,
  type RunState,
  type RunStepsReply,
  type RunStep,
} from '../shared/pc-setup-run.ts'
import { apiError, type ApiMount, type MountRequest } from './api.ts'
import type { Auth } from './auth/index.ts'
import { requireCrmHuman } from './agentic/human-session.ts'

// F-405 (Shubham, order o2bc5): a Run button on the Setup steps (shared/pc-setup-run.ts is the fixed list and the protocol). This PC's own agent runs a step on this PC; the Server
// forwards the order for another PC over their link ('pc-setup-run-v1': one JSON line in, one out, like pc-deps and pc-build) and the member runs it on itself, only for its own Server.
//
// What this file guarantees (each one is pinned by a test and a mutant):
// - Only text from the fixed list is ever run. A request carries ids; nothing from a request, the page, the Server, a chat or the environment is put in a command line.
// - Every route is the signed-in owner's own (requireCrmHuman: a chat tool is refused) and sbskrrt's (SBSKRRT_ID), as the build update; a member trusts only its own Server's link.
// - Two taps: `prepare` returns the exact commands this PC would run and a single-use token (60 s, for that step and that person's session); `run` needs it.
// - One run at a time on a PC; a run that goes past 30 minutes is stopped; Cancel stops the exact process this PC started (no tree kill, no kill by name or port).
// - The child has no stdin (nothing can wait on a question) and a cleaned environment (an allow-list), never this agent's own.
// - What it prints is kept in memory only (a ring of lines and bytes), with control characters and escape sequences removed; nothing is written to disk or to the log.

const MAX_REQUEST = 4096
const MAX_REPLY = 262_144
const EXCHANGE_MS = 15_000

export interface ChildLike {
  pid?: number
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  on(event: 'close', cb: (code: number | null) => void): unknown
  on(event: 'error', cb: (e: Error) => void): unknown
  kill(signal?: NodeJS.Signals | number): boolean
}
export type SpawnFn = (file: string, args: string[], opts: { env: Record<string, string>; windowsHide: true; stdio: ['ignore', 'pipe', 'pipe'] }) => ChildLike

export interface PcSetupRunOptions {
  selfId: string
  role(): 'hub' | 'member'
  hubId(): string | null
  auth?: Auth
  os?: RunOs | 'other'
  peer(id: string): { open(): Promise<Duplex> } | null
  member(id: string): { name: string } | null
  /** Tests give a pretend one: nothing real ever runs in a test. */
  spawn?: SpawnFn
  env?: NodeJS.ProcessEnv
  log?: { info(m: string): void; warn(m: string): void }
  now?: () => number
  token?: () => string
  runId?: () => string
  exchangeMs?: number
  capMs?: number
}

export interface PcSetupRun {
  mount: ApiMount
  serve(meta: Record<string, unknown>): (stream: Duplex) => void
  /** The test's and the Server's own door: what a request does on this PC (no sign-in here: the callers checked it). */
  local(req: RunRequest): Promise<RunReply>
}

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const fail = (status: number, code: RunErrorCode, message: string) => Object.assign(apiError(status, message), { code })

export const systemOf = (platform: string): RunOs | 'other' => (platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : 'other')

/** The environment a step is run with: what an installer needs to find its way and nothing the app keeps (tokens, keys, the app's own settings). */
const ENV_ALLOW = new Set(
  [
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PROGRAMDATA',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'PSMODULEPATH', 'PROCESSOR_ARCHITECTURE', 'OS', 'NUMBER_OF_PROCESSORS',
    'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TMPDIR', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
  ],
)
export function cleanEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(source)) if (typeof v === 'string' && (ENV_ALLOW.has(k.toUpperCase()) || k.startsWith('LC_'))) out[k] = v
  return out
}

/** What is run for one part's text: the system's own shell, the text as ONE argument (Windows: base64, so nothing in it is ever parsed by a command line). */
export function commandLine(os: RunOs, text: string, env: NodeJS.ProcessEnv): { file: string; args: string[] } {
  if (os === 'windows') {
    const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows'
    return { file: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(text, 'utf16le').toString('base64')] }
  }
  return { file: '/bin/sh', args: ['-c', text] }
}

/** One line of what a step printed, made safe to show: a carriage return redraws the line (progress bars), escape sequences and control characters go, the length is bounded. */
export function cleanLine(raw: string): string {
  const noEol = raw.replace(/\r+$/, '')
  const j = noEol.lastIndexOf('\r')
  const s = (j >= 0 ? noEol.slice(j + 1) : noEol)
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b[@-_]/g, '')
    .replace(/\t/g, '  ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
  return s.length > RUN_LIMITS.lineChars ? s.slice(0, RUN_LIMITS.lineChars - 1) + '…' : s
}

interface Run {
  id: string
  step: RunStep
  os: RunOs
  /** The parts that run here, in order, with their exact text. */
  todo: { title: string; text: string }[]
  state: RunState
  exitCode: number | null
  startedAt: number
  endedAt: number | null
  lines: string[]
  /** The number of the first kept line (lines before it were dropped). */
  base: number
  bytes: number
  partial: string
  partNo: number
  child: ChildLike | null
  timer: NodeJS.Timeout | null
  by: RunActor
}

export function createPcSetupRun(o: PcSetupRunOptions): PcSetupRun {
  const now = o.now ?? Date.now
  const os = o.os ?? systemOf(process.platform)
  const spawn: SpawnFn = o.spawn ?? ((file, args, opts) => nodeSpawn(file, args, opts) as unknown as ChildLike)
  const makeToken = o.token ?? (() => randomBytes(32).toString('hex'))
  const makeRunId = o.runId ?? (() => randomBytes(8).toString('hex'))
  const runs: Run[] = []
  const tokens = new Map<string, { step: string; id: string; sid: string; expires: number }>()
  const iso = (t: number) => new Date(t).toISOString()

  const active = () => runs.find(r => r.state === 'running') ?? null
  const latest = () => runs[runs.length - 1] ?? null

  const reasonNotRunnable = () => (os === 'other' ? 'This kind of PC is not supported yet: do the step by hand there.' : 'It needs an administrator password typed on that PC (sudo): do it by hand there.')

  function stepsReply(): RunStepsReply {
    const cur = latest()
    return {
      protocol: 1,
      pcId: o.selfId,
      os,
      steps: RUN_STEPS.map(s => {
        const ok = os !== 'other' && runnableOn(s, os)
        return { id: s.id, title: s.title, runnable: ok, reason: ok ? null : reasonNotRunnable() }
      }),
      current: cur ? { run: cur.id, step: cur.step.id, state: cur.state } : null,
    }
  }

  function parts(step: RunStep) {
    return step.parts.map(p => ({ title: p.title, rights: p.rights, command: os === 'other' ? null : partText(p, os), byHand: os === 'other' ? 'Not supported on this kind of PC yet.' : partText(p, os) === null ? (p.byHand ?? null) : null }))
  }

  function prepare(req: RunRequest): RunPrepareReply {
    const step = stepById(req.step ?? '')
    if (!step) throw fail(400, 'not-listed', 'That step is not one the app can run.')
    if (os === 'other' || !runnableOn(step, os)) throw fail(409, 'not-runnable', reasonNotRunnable())
    for (const [k, v] of tokens) if (v.expires <= now()) tokens.delete(k)
    if (tokens.size >= 64) throw fail(409, 'token-required', 'Too many confirmations are waiting: try again in a minute.')
    const token = makeToken()
    const expires = now() + RUN_LIMITS.tokenMs
    tokens.set(token, { step: step.id, id: req.actor.id, sid: req.actor.sid, expires })
    return { protocol: 1, pcId: o.selfId, step: step.id, title: step.title, parts: parts(step), token, expiresAt: iso(expires) }
  }

  function push(run: Run, line: string) {
    run.lines.push(line)
    run.bytes += line.length + 1
    while (run.lines.length > RUN_LIMITS.keepLines || run.bytes > RUN_LIMITS.keepBytes) {
      const d = run.lines.shift()
      run.bytes -= (d?.length ?? 0) + 1
      run.base++
    }
  }
  function feed(run: Run, text: string) {
    run.partial += text
    let i: number
    while ((i = run.partial.indexOf('\n')) >= 0) {
      const line = cleanLine(run.partial.slice(0, i))
      run.partial = run.partial.slice(i + 1)
      if (line.trim()) push(run, line)
    }
    if (run.partial.length > 8192) run.partial = run.partial.slice(-8192)
  }

  function finish(run: Run, state: Exclude<RunState, 'running'>, code: number | null) {
    if (run.state !== 'running') return
    run.state = state
    run.exitCode = code
    run.endedAt = now()
    if (run.timer) clearTimeout(run.timer)
    run.timer = null
    const last = cleanLine(run.partial)
    run.partial = ''
    if (last.trim()) push(run, last)
    o.log?.info(`setup run ${run.step.id} (${run.id}) on this PC ended: ${state}${code === null ? '' : ` (exit ${code})`}`)
    // Only so many finished runs are kept in memory.
    const done = runs.filter(r => r.state !== 'running')
    while (done.length > RUN_LIMITS.keepRuns) runs.splice(runs.indexOf(done.shift()!), 1)
  }

  function runPart(run: Run, i: number) {
    if (run.state !== 'running') return
    if (i >= run.todo.length) return finish(run, 'done', 0)
    run.partNo = i + 1
    push(run, `== Part ${i + 1} of ${run.todo.length}: ${run.todo[i].title} ==`)
    const { file, args } = commandLine(run.os, run.todo[i].text, o.env ?? process.env)
    let child: ChildLike
    try {
      child = spawn(file, args, { env: cleanEnv(o.env ?? process.env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      push(run, 'This PC could not start it.')
      return finish(run, 'failed', null)
    }
    run.child = child
    for (const stream of [child.stdout, child.stderr]) {
      const dec = new StringDecoder('utf8')
      stream?.on('data', (chunk: Buffer | string) => feed(run, typeof chunk === 'string' ? chunk : dec.write(chunk)))
    }
    let ended = false
    child.on('error', () => {
      if (ended) return
      ended = true
      push(run, 'This PC could not start it.')
      finish(run, 'failed', null)
    })
    child.on('close', code => {
      if (ended) return
      ended = true
      if (run.child === child) run.child = null
      if (run.state !== 'running') return
      if (code === 0) runPart(run, i + 1)
      else finish(run, 'failed', code)
    })
  }

  function start(req: RunRequest): RunStartReply {
    const t = tokens.get(req.token ?? '')
    // A confirmation is good once, whatever happens next.
    if (t) tokens.delete(req.token!)
    if (!t) throw fail(409, 'token-required', 'Confirm first: the confirmation is missing or was already used.')
    if (t.expires <= now()) throw fail(409, 'token-expired', 'The confirmation ran out: press Run again.')
    if (t.step !== req.step || t.id !== req.actor.id || t.sid !== req.actor.sid) throw fail(409, 'token-required', 'That confirmation is for something else: press Run again.')
    const step = stepById(t.step)
    if (!step || os === 'other' || !runnableOn(step, os)) throw fail(409, 'not-runnable', reasonNotRunnable())
    if (active()) throw fail(409, 'busy', 'Something is already being run on this PC. Wait for it to end, or cancel it.')
    const todo = step.parts.flatMap(p => {
      const text = partText(p, os)
      return text === null ? [] : [{ title: p.title, text }]
    })
    const run: Run = { id: makeRunId(), step, os, todo, state: 'running', exitCode: null, startedAt: now(), endedAt: null, lines: [], base: 0, bytes: 0, partial: '', partNo: 0, child: null, timer: null, by: req.actor }
    for (const p of step.parts) if (partText(p, os) === null) push(run, `Left to you: ${p.title}${p.byHand ? `. ${p.byHand}` : ''}`)
    runs.push(run)
    o.log?.info(`setup run ${step.id} (${run.id}) started on this PC by ${req.actor.id.slice(0, 8)}`)
    const timer = setTimeout(() => {
      if (run.state !== 'running') return
      const child = run.child
      finish(run, 'timed-out', null)
      child?.kill()
    }, o.capMs ?? RUN_LIMITS.capMs)
    timer.unref()
    run.timer = timer
    runPart(run, 0)
    return { protocol: 1, pcId: o.selfId, run: run.id }
  }

  function poll(run: Run, after: number): RunPollReply {
    const total = run.base + run.lines.length
    const from = Math.min(Math.max(after, run.base), total)
    const lines = run.lines.slice(from - run.base, from - run.base + RUN_LIMITS.answerLines)
    return {
      protocol: 1,
      pcId: o.selfId,
      run: run.id,
      step: run.step.id,
      state: run.state,
      exitCode: run.exitCode,
      startedAt: iso(run.startedAt),
      endedAt: run.endedAt === null ? null : iso(run.endedAt),
      part: run.state === 'running' && run.partNo > 0 ? { n: run.partNo, of: run.todo.length, title: run.todo[run.partNo - 1].title } : null,
      from,
      lines,
      next: from + lines.length,
      tail: run.state === 'running' ? cleanLine(run.partial) : '',
    }
  }

  async function perform(req: RunRequest): Promise<RunReply> {
    if (req.actor.id !== SBSKRRT_ID) throw fail(403, 'owner-required', 'Only the owner of the app may run a setup step.')
    if (req.op === 'steps') return stepsReply()
    if (req.op === 'prepare') return prepare(req)
    if (req.op === 'run') return start(req)
    const run = runs.find(r => r.id === req.run)
    if (!run) throw fail(404, 'no-such-run', 'That run is not there any more.')
    if (req.op === 'cancel') {
      if (run.state === 'running') {
        const child = run.child
        finish(run, 'cancelled', null)
        // The exact process this PC started: no tree kill, never by name or port.
        child?.kill()
      }
      // No lines in the answer: the page keeps asking from where it was.
      return poll(run, Number.MAX_SAFE_INTEGER)
    }
    return poll(run, req.after ?? 0)
  }

  // ---------------------------------------------------------------- the link: the Server asks a member, a member answers only its Server

  function receive(stream: Duplex) {
    let data = ''
    let used = false
    const timer = setTimeout(() => stream.destroy(), EXCHANGE_MS)
    timer.unref()
    stream.setEncoding('utf8')
    stream.on('error', () => {})
    stream.on('close', () => clearTimeout(timer))
    stream.on('data', (chunk: string) => {
      if (used) return
      data += chunk
      if (Buffer.byteLength(data) > MAX_REQUEST) {
        used = true
        stream.destroy()
        return
      }
      const i = data.indexOf('\n')
      if (i < 0) return
      used = true
      const refuse = (status: number, code: RunErrorCode) => stream.end(JSON.stringify({ ok: false, status, code }) + '\n')
      let raw: unknown
      try {
        raw = JSON.parse(data.slice(0, i))
      } catch {
        return refuse(400, 'invalid-request')
      }
      const req = cleanRequest(raw, o.selfId)
      if (!req) return refuse(400, 'invalid-request')
      void perform(req).then(
        value => stream.end(JSON.stringify({ ok: true, value }) + '\n'),
        (e: unknown) => {
          const status = obj(e) && typeof e.status === 'number' ? e.status : 500
          const code = obj(e) && typeof e.code === 'string' && (RUN_ERROR_CODES as readonly string[]).includes(e.code) ? (e.code as RunErrorCode) : 'target-error'
          refuse([400, 403, 404, 409].includes(status) ? status : 500, code)
        },
      )
    })
  }

  function exchange(stream: Duplex, req: RunRequest): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let data = ''
      let done = false
      const finishWith = (error: Error | null, value?: unknown) => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      const timer = setTimeout(() => finishWith(new Error('timeout')), o.exchangeMs ?? EXCHANGE_MS)
      timer.unref()
      stream.setEncoding('utf8')
      stream.on('error', () => finishWith(new Error('transport failed')))
      stream.on('end', () => finishWith(new Error('incomplete answer')))
      stream.on('close', () => finishWith(new Error('connection closed')))
      stream.on('data', (chunk: string) => {
        data += chunk
        if (Buffer.byteLength(data) > MAX_REPLY) {
          finishWith(new Error('oversized answer'))
          stream.destroy()
          return
        }
        const i = data.indexOf('\n')
        if (i < 0) return
        try {
          const raw: unknown = JSON.parse(data.slice(0, i))
          if (obj(raw) && raw.ok === true && Object.keys(raw).length === 2) finishWith(null, raw.value)
          else if (obj(raw) && raw.ok === false && Object.keys(raw).length === 3 && [400, 403, 404, 409, 500].includes(Number(raw.status)) && (RUN_ERROR_CODES as readonly string[]).includes(String(raw.code))) {
            finishWith(Object.assign(fail(Number(raw.status), raw.code as RunErrorCode, 'That PC refused.'), { refused: true }))
          } else finishWith(new Error('invalid answer'))
        } catch {
          finishWith(new Error('invalid answer'))
        }
      })
      stream.end(JSON.stringify(req) + '\n')
    })
  }

  async function remote(id: string, req: RunRequest): Promise<RunReply> {
    if (id === o.selfId) return perform({ ...req, targetId: id })
    if (o.role() !== 'hub') throw fail(409, 'invalid-request', 'Open Setup on the Server to run a step on another PC.')
    const pc = o.member(id)
    if (!pc) throw fail(404, 'invalid-request', 'That PC is not one of the Server’s PCs.')
    const peer = o.peer(id)
    if (!peer) throw fail(503, 'target-offline', `${pc.name} is off or not connected to the app right now.`)
    let stream: Duplex
    try {
      stream = await peer.open()
    } catch {
      throw fail(426, 'peer-unsupported', `${pc.name} runs an older build that cannot run setup steps. Update it from its Updates tab first.`)
    }
    try {
      const raw = await exchange(stream, { ...req, targetId: id })
      const reply = cleanReply(req.op, raw, id)
      if (!reply) throw fail(426, 'peer-unsupported', `${pc.name} did not answer in the way this build expects. Update it from its Updates tab.`)
      return reply
    } catch (e) {
      if (obj(e) && typeof e.status === 'number' && typeof e.code === 'string') throw e
      // A start that was sent may or may not have begun: never guess, never send it again by itself.
      if (req.op === 'run') throw fail(504, 'target-error', `${pc.name} did not answer. Look at it before running the step again: it may have started.`)
      throw fail(503, 'target-offline', `${pc.name} did not answer. Try again in a moment.`)
    } finally {
      stream.destroy()
    }
  }

  function serve(meta: Record<string, unknown>): (stream: Duplex) => void {
    const from = meta.from
    if (o.role() !== 'member' || !obj(from) || typeof from.id !== 'string' || from.id !== o.hubId()) throw new Error('Only this PC’s Server may send it a setup step.')
    return receive
  }

  // ---------------------------------------------------------------- the page's own routes (this PC's agent)

  const mount: ApiMount = {
    prefix: PC_SETUP_PREFIX,
    // Scoped only to get the caller: nothing here is ever for anyone but the owner (checked on every route below).
    scoped: true,
    async http(r: MountRequest) {
      const caller = requireCrmHuman(o.auth, r, true)
      if (caller.person?.id !== SBSKRRT_ID || !caller.sid) throw fail(403, 'owner-required', 'Only the owner of the app may run a setup step.')
      const actor: RunActor = { id: caller.person.id, sid: caller.sid }
      const m = /^\/pcs\/([^/]+)\/(steps|prepare|run|runs\/([^/]+)(?:\/(cancel))?)$/.exec(r.rest)
      if (!m || !isPcId(m[1])) throw apiError(404, 'Nothing here.')
      const pcId = m[1]
      const base = { protocol: PC_SETUP_PROTOCOL, targetId: pcId, actor }
      const bad = (message: string) => fail(400, 'invalid-request', message)
      const noQuery = () => {
        if (r.query.toString()) throw bad('No query here.')
      }
      const bodyKeys = (allowed: string[]) => {
        if (!obj(r.body) || Object.keys(r.body).some(k => !allowed.includes(k))) throw bad('That is not a request this route takes.')
        return r.body
      }
      let req: RunRequest
      if (m[2] === 'steps') {
        if (r.method !== 'GET') throw apiError(405, 'Only GET.')
        noQuery()
        req = { ...base, op: 'steps' }
      } else if (m[2] === 'prepare') {
        if (r.method !== 'POST') throw apiError(405, 'Only POST.')
        noQuery()
        const b = bodyKeys(['step'])
        if (typeof b.step !== 'string') throw bad('Which step?')
        req = { ...base, op: 'prepare', step: b.step }
      } else if (m[2] === 'run') {
        if (r.method !== 'POST') throw apiError(405, 'Only POST.')
        noQuery()
        const b = bodyKeys(['step', 'token'])
        if (typeof b.step !== 'string' || !isToken(b.token)) throw bad('Confirm first.')
        req = { ...base, op: 'run', step: b.step, token: b.token }
      } else if (m[4] === 'cancel') {
        if (r.method !== 'POST') throw apiError(405, 'Only POST.')
        noQuery()
        bodyKeys([])
        if (!isRunId(m[3])) throw apiError(404, 'Nothing here.')
        req = { ...base, op: 'cancel', run: m[3] }
      } else {
        if (r.method !== 'GET') throw apiError(405, 'Only GET.')
        if (!isRunId(m[3])) throw apiError(404, 'Nothing here.')
        const q = [...r.query.keys()]
        if (q.some(k => k !== 'after')) throw bad('Only ?after=.')
        const after = r.query.has('after') ? Number(r.query.get('after')) : 0
        if (!Number.isSafeInteger(after) || after < 0) throw bad('after is a number.')
        req = { ...base, op: 'poll', run: m[3], after }
      }
      try {
        const reply = await remote(pcId, req)
        return req.op === 'steps' ? { ...reply, connection: 'online', reason: null } : reply
      } catch (e) {
        // The list of steps of a PC that cannot answer is an answer, not an error page (as Dependencies says it).
        if (req.op === 'steps' && obj(e) && (e.code === 'target-offline' || e.code === 'peer-unsupported')) {
          return { protocol: 1, pcId, connection: e.code === 'target-offline' ? 'offline' : 'unsupported', reason: typeof e.message === 'string' ? e.message : 'That PC cannot answer.', os: null, steps: [], current: null }
        }
        throw e
      }
    },
  }

  return { mount, serve, local: perform }
}

export { PC_SETUP_STREAM, NOT_RUNNABLE }
