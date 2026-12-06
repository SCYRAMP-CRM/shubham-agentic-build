import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  AGENT_TASK_WHY_WORDS,
  MAX_FILE_BYTES,
  TASKS_MAX,
  TASK_ID_RE,
  applyEdit,
  cancel,
  decide,
  makeTask,
  parseAction,
  parseAgentTasks,
  parseNew,
  promote,
  retry,
  serializeAgentTasks,
  shouldSend,
  sortTasks,
  start,
  submit,
  toWire,
  type AgentRef,
  type AgentTask,
  type AgentTaskWhy,
  type AgentTaskWire,
  type Parsed,
  type TaskAction,
  type TaskMaker,
} from '../../shared/agent-tasks.ts'
import { apiError } from '../api.ts'
import { writeAtomic } from '../config.ts'
import type { Logger } from '../log.ts'

// F-336 (Akash's request, relayed by the Lead on 24 Nov 2026: "use Crew AI as a reference to build this for Agents task and memory building"; Shubham's: a page of his own, "Shubham Agentic"): the agent tasks,
// kept in the app's own small file next to its other state (agent-tasks.json), written whole to a temp name and renamed. The rules (the states, the check step, the tries, the brief) are shared/agent-tasks.ts.
// This module holds the list and makes each change atomically; WHO may make a change (a person on the page, the owner agent, the reviewer agent) is the caller's decision (index.ts), and typing a brief into
// an agent's chat is the caller's too: every change answers which tasks now need their brief sent (`send`), and `delivered` records that it was.
//   - Nothing here calls a model or a chat. A failed write is one fixed answer (503) and one log line; the list on disk is the one before.
//   - The file holds the words the person and the agents wrote (a task's words and results): the app's own files of that kind (the Tasks tab's tasks.json) are the model. It is read fail-closed.

export const AGENT_TASKS_FILE = 'agent-tasks.json'

export interface Change {
  task: AgentTask
  /** Tasks whose brief must now be typed into their owner's chat (autoSend, a new ready, or a rejection sent back). */
  send: AgentTask[]
}

export interface AgentTaskStore {
  list(): AgentTaskWire[]
  get(id: string): AgentTask | null
  /** Makes a task. `refOk` says whether an agent ref names a real agent of this app. */
  create(body: unknown, by: TaskMaker, refOk: (r: AgentRef) => boolean): Change
  /** A person's or an agent's action on a task, already authorised by the caller. `by` is the name that goes into the history. */
  act(id: string, body: unknown, by: string, refOk: (r: AgentRef) => boolean): Change
  /** The agent submits a result. */
  submit(id: string, result: unknown): Change
  /** The check step decides. */
  decide(id: string, verdict: 'pass' | 'fail', reason: unknown, by: string): Change
  /** The brief was typed into the owner's chat: a ready task is working now, and the time is kept. */
  delivered(id: string): AgentTask | null
  /** Removes a finished task (done, failed or cancelled). */
  remove(id: string): void
}

const refuse = (status: number, why: AgentTaskWhy) => Object.assign(apiError(status, AGENT_TASK_WHY_WORDS[why]), { code: `agent-task-${why}` })
const none = () => Object.assign(apiError(404, 'No such task.'), { code: 'agent-task-none' })

export function createAgentTasks(o: { dir: string; log?: Pick<Logger, 'info' | 'warn'>; now?: () => number }): AgentTaskStore {
  const file = path.join(o.dir, AGENT_TASKS_FILE)
  const now = o.now ?? Date.now

  function read(): AgentTask[] {
    try {
      if (statSync(file).size > MAX_FILE_BYTES) return []
      return parseAgentTasks(readFileSync(file, 'utf8')).tasks
    } catch {
      return []
    }
  }

  function write(tasks: AgentTask[]) {
    try {
      writeAtomic(file, serializeAgentTasks({ version: 1, tasks }))
    } catch {
      o.log?.warn('agent tasks not saved (write failed)')
      throw Object.assign(apiError(503, 'The task could not be saved.'), { code: 'agent-task-write' })
    }
  }

  /**
   * Puts `next` in the list in place of the task with its id (or at the end), lets the waiting tasks that are ready now become ready, writes, and says which tasks need their brief sent: the ones whose
   * change since `before` asks for it (shared/agent-tasks.ts shouldSend).
   */
  function commit(tasks: AgentTask[], next: AgentTask): Change {
    const t = now()
    const had = tasks.find(x => x.id === next.id)
    const replaced = had ? tasks.map(x => (x.id === next.id ? next : x)) : [...tasks, next]
    const { tasks: after } = promote(replaced, t)
    write(after)
    const send: AgentTask[] = []
    for (const a of after) {
      const b = tasks.find(x => x.id === a.id)
      if (shouldSend(b, a)) send.push(a)
    }
    return { task: after.find(x => x.id === next.id) as AgentTask, send }
  }

  const need = (tasks: AgentTask[], id: string): AgentTask => {
    const t = TASK_ID_RE.test(id) ? tasks.find(x => x.id === id) : undefined
    if (!t) throw none()
    return t
  }
  const ok = <T>(r: Parsed<T>, status = 409): T => {
    if (!r.ok) throw refuse(r.why === 'state' ? 409 : status, r.why)
    return r.v
  }

  return {
    list() {
      const tasks = read()
      return sortTasks(tasks.map(t => toWire(t, tasks)))
    },

    get: id => read().find(t => t.id === id) ?? null,

    create(body, by, refOk) {
      const tasks = read()
      const parsed = ok(parseNew(body), 400)
      if (parsed.owner && !refOk(parsed.owner)) throw refuse(400, 'owner')
      if (parsed.check.reviewer && !refOk(parsed.check.reviewer)) throw refuse(400, 'reviewer')
      if (parsed.id && tasks.some(t => t.id === parsed.id)) {
        // The same id sent again (a lost answer): the task that is there, nothing added, nothing to send.
        return { task: tasks.find(t => t.id === parsed.id) as AgentTask, send: [] }
      }
      if (tasks.length >= TASKS_MAX) throw refuse(409, 'full')
      const made = ok(makeTask(parsed, parsed.id ?? randomUUID(), by, tasks, now()), 400)
      const change = commit(tasks, made)
      o.log?.info(`agent task added: ${made.id}, by ${by.kind} ${by.id.slice(0, 8)}`)
      return change
    },

    act(id, body, by, refOk) {
      const tasks = read()
      const t = need(tasks, id)
      const a: TaskAction = ok(parseAction(body), 400)
      const n = now()
      switch (a.kind) {
        case 'send':
          // "Send it to the agent now": a ready task, or one the agent has (a lost brief): its brief goes again.
          if (t.status !== 'ready' && t.status !== 'working') throw refuse(409, 'state')
          if (!t.owner) throw refuse(409, 'owner')
          return { task: t, send: [t] }
        case 'start':
          return commit(tasks, ok(start(t, n)))
        case 'submit':
          return commit(tasks, ok(submit(t, a.result, n)))
        case 'approve':
          return commit(tasks, ok(decide(t, 'pass', '', by, n)))
        case 'reject':
          return commit(tasks, ok(decide(t, 'fail', a.reason, by, n)))
        case 'cancel':
          return commit(tasks, ok(cancel(t, n)))
        case 'retry':
          return commit(tasks, ok(retry(t, tasks, n)))
        case 'edit': {
          if (a.edit.owner && !refOk(a.edit.owner)) throw refuse(400, 'owner')
          if (a.edit.check?.reviewer && !refOk(a.edit.check.reviewer)) throw refuse(400, 'reviewer')
          return commit(tasks, ok(applyEdit(t, a.edit, tasks, n)))
        }
      }
    },

    submit(id, result) {
      const tasks = read()
      return commit(tasks, ok(submit(need(tasks, id), typeof result === 'string' ? result : '', now())))
    },

    decide(id, verdict, reason, by) {
      const tasks = read()
      return commit(tasks, ok(decide(need(tasks, id), verdict, typeof reason === 'string' ? reason : '', by, now())))
    },

    delivered(id) {
      const tasks = read()
      const t = tasks.find(x => x.id === id)
      if (!t) return null
      const at = new Date(now()).toISOString()
      const next: AgentTask = { ...t, sentAt: at, updatedAt: at, status: t.status === 'ready' ? 'working' : t.status }
      try {
        write(tasks.map(x => (x.id === id ? next : x)))
      } catch {
        return null
      }
      return next
    },

    remove(id) {
      const tasks = read()
      const t = need(tasks, id)
      if (t.status !== 'done' && t.status !== 'failed' && t.status !== 'cancelled') throw refuse(409, 'state')
      write(tasks.filter(x => x.id !== id))
    },
  }
}
