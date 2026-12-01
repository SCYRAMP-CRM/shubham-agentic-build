import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { AGENTS_MAX, MAX_FILE_BYTES, NAME_WORDS, foldName, makeAgent, parseAgentsFile, parseNewName, serializeAgents, type NameWhy, type NamedAgent } from '../../shared/named-agents.ts'
import { apiError } from '../api.ts'
import { writeAtomic } from '../config.ts'
import type { Logger } from '../log.ts'

// F-374 (Shubham, 27 Nov 2026: "Please create an Add Agent button and only have the name in it so only the agent will be added"; the page "Agents (Shubham)", /agents-new): the list of NAMED AGENTS, one small file in
// the app's state folder (named-agents.json), written whole to a temp name and renamed. It lives on the Server (the hub), so every device sees the same list. An agent here is ONLY a name (the rules are
// shared/named-agents.ts, the same the page runs). Three things use this store: the list route in index.ts (GET /named-agents), the agent record (agent-records.ts, TRIAD memory step 2: the add goes to the app
// database AND here, one transaction and then this file; the one-time import reads it; the list answers from it when the database is not ready), and nothing else: no chat tool, no MCP tool, no floor, no notebook, no
// wiki, no memory layer reads or writes it, and it writes to none of them (agentic/named-agents-wire.test.ts pins that). The file KEEPS BEING WRITTEN while the database is the new source, so going back loses nothing.
//   - A MISSING file is an empty list. A file that is THERE but cannot be read (not JSON, not version 1, over MAX_FILE_BYTES) is NOT an empty list: nothing is listed and nothing is written, so a damaged file is
//     never written over; the owner is told the list could not be read.
//   - The name of an agent is never logged; the log says only that one was added, and its id.

export const NAMED_AGENTS_FILE = 'named-agents.json'

export interface NamedAgentsStore {
  /** The agents, in the order they were added. */
  list(): NamedAgent[]
  /** Adds the agent `body.name` names (nothing else of `body` is read). 400 for a name that fails the rules, 409 for a name already there or a full list. */
  add(body: unknown): NamedAgent
  /**
   * TRIAD memory step 2: the agent that `body` would add, made but NOT written (the same refusals as add, the same rules): the caller (agent-records.ts) saves it in the app database first and then calls append.
   * Throws the same 503 as add for a file that cannot be read, so a damaged file is never written over.
   */
  plan(body: unknown): NamedAgent
  /** Writes an agent that plan() made (the old file keeps being written while the database is the new source). Refuses (409) one whose id or name is there already, or a full list; 503 when the write fails. */
  append(agent: NamedAgent): void
  /** Takes an agent out of the file again (only when the database failed to commit what append had already written). Nothing happens when it is not there. */
  undo(id: string): void
}

const WHY_STATUS: Record<NameWhy, number> = { name: 400, chars: 400, long: 400, same: 409, full: 409 }
const refuse = (why: NameWhy) => Object.assign(apiError(WHY_STATUS[why], NAME_WORDS[why]), { code: `named-agents-${why}` })
const unreadable = () => Object.assign(apiError(503, 'The saved agents could not be read.'), { code: 'named-agents-unreadable' })

export function createNamedAgents(o: { dir: string; log?: Pick<Logger, 'info' | 'warn'>; now?: () => number }): NamedAgentsStore {
  const file = path.join(o.dir, NAMED_AGENTS_FILE)
  const now = o.now ?? Date.now

  /** The saved list; [] when there is no file yet; throws (503) when the file is there and cannot be read, so it is never written over. */
  function load(): NamedAgent[] {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (e) {
      if (e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT') return []
      o.log?.warn('named agents: the file could not be read')
      throw unreadable()
    }
    const agents = text.length > MAX_FILE_BYTES ? null : parseAgentsFile(text)
    if (agents === null) {
      o.log?.warn('named agents: the file is not a list of agents')
      throw unreadable()
    }
    return agents
  }

  function save(agents: NamedAgent[]) {
    try {
      writeAtomic(file, serializeAgents(agents))
    } catch {
      o.log?.warn('named agents not saved (write failed)')
      throw Object.assign(apiError(503, 'The agent could not be saved.'), { code: 'named-agents-write' })
    }
  }

  function plan(body: unknown): NamedAgent {
    const all = load()
    const p = parseNewName(body, all)
    if (!p.ok) throw refuse(p.why)
    // The cap is on what is kept; parseNewName has said there is room.
    if (all.length >= AGENTS_MAX) throw refuse('full')
    return makeAgent(p.name, randomUUID(), now())
  }

  function append(made: NamedAgent): void {
    const all = load()
    // What plan() checked a moment ago is checked again at the write: the file is the one that is written.
    if (all.some(a => a.id === made.id || foldName(a.name) === foldName(made.name))) throw refuse('same')
    if (all.length >= AGENTS_MAX) throw refuse('full')
    save([...all, made])
    o.log?.info(`named agent added: ${made.id}`)
  }

  function undo(id: string): void {
    const all = load()
    if (all.some(a => a.id === id)) save(all.filter(a => a.id !== id))
  }

  return {
    list: load,
    add(body) {
      const made = plan(body)
      append(made)
      return made
    },
    plan,
    append,
    undo,
  }
}
