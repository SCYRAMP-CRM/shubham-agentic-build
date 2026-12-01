import { CHATS_LINKED, agentIdOf, type AddAgentAnswer, type AgentFileWhy, type AgentRecord, type AgentRecordsAnswer, type AgentSource } from '../../shared/agent-records.ts'
import { NAME_WORDS, type NameWhy, type NamedAgent } from '../../shared/named-agents.ts'
import { apiError } from '../api.ts'
import type { Logger } from '../log.ts'
import { readable, type Asker, type Audience, type Rules } from '../appdb/access.ts'
import { addAgentRow, listAgentRows, syncFromFile, type AgentDbRow } from '../appdb/agents.ts'
import { isHumanId, type HumanId } from '../appdb/ids.ts'
import type { AppDbService } from '../appdb/service.ts'
import type { NamedAgentsStore } from './named-agents.ts'

/** The pool's tagged template, as the service hands it out (this module never imports the pool itself: the ONE pool is in appdb/pool.ts). */
type Sql = Awaited<ReturnType<AppDbService['db']['sql']>>

// TRIAD memory step 2 (the real agent record, "the Overview tab"): what the hub does with the app database for the list of named agents. It joins three things and holds nothing of its own:
//   - the app database (agent/appdb/agents.ts), used only when it is READY (the password is set, it answers, and every migration of this build is applied), checked fresh when an agent is added;
//   - the old file (named-agents.ts, F-374), which stays untouched in its way and KEEPS BEING WRITTEN while the database is the new source (so going back loses nothing), and is the answer when the database is not ready;
//   - the ONE access function (appdb/access.ts): what the page is shown is what that function lets this asker read, default deny.
// GET /agentic/agent-records -> list(asker); POST /agentic/named-agents -> add(body) (the answer says where it was saved); the hub's timer -> sync() (the one-time import and the catch-up). The guard that asks who is
// calling (a chat's key refused, a signed-in person, an administrator) is agentic/index.ts's, before any of this runs. Logs say counts only: never a name, never the database's words.

/** Who may read an agent's record: the owners. (Whose agents a person may see beyond that is step 10's switches; until then a person who is not an owner reads none.) */
export const AGENT_RECORD_AUDIENCE: Readonly<Audience> = Object.freeze({ owners: true })

export interface AgentRecordsOptions {
  /** The hub's app-database service, asked at each use (null: this PC does not run it, a member PC). */
  appDb: () => AppDbService | null
  file: NamedAgentsStore
  rules: () => Rules
  now?: () => number
  log?: Pick<Logger, 'info' | 'warn'>
}

export interface AgentRecords {
  /** The agents for the Overview, as far as this asker may read them. */
  list(asker: Asker): Promise<AgentRecordsAnswer>
  /** Adds an agent: in the database AND the old file when the database is ready (one transaction, then the file), the old file alone when it is not. */
  add(body: unknown): Promise<AddAgentAnswer>
  /** The hub's timer: the one-time import of the old file's names, and afterwards the catch-up. Never throws. */
  sync(): Promise<void>
}

/** The rules of this hub's access function: an owner (an administrator of the app) reads every agent's record; a person who is not one reads none; a run with nobody typing reads as the owners (decision 21's default). */
export function hubRules(admins: () => readonly string[]): Rules {
  const isOwner = (h: HumanId): boolean => {
    const id = h.slice('human:'.length).toLowerCase()
    return admins().some(a => String(a).toLowerCase() === id)
  }
  return {
    isOwner,
    mayReadMemoryOf: (asker, _memory) => (asker.kind === 'human' ? isOwner(asker.id) : asker.kind === 'system'),
  }
}

/** Who is asking, from the signed-in person's CRM id: null when the id cannot be a human id (then nothing is read). */
export function humanAsker(personId: string | null | undefined): Asker | null {
  const id = `human:${String(personId ?? '').toLowerCase()}`
  return isHumanId(id) ? { kind: 'human', id } : null
}

const refuse = (why: NameWhy) => Object.assign(apiError(why === 'same' || why === 'full' ? 409 : 400, NAME_WORDS[why]), { code: `named-agents-${why}` })
const fromRow = (r: AgentDbRow): AgentRecord => ({
  id: r.id,
  name: r.name,
  template: r.templateId && r.templateName ? { id: r.templateId, name: r.templateName } : null,
  status: r.status,
  createdAt: r.createdAt,
  chats: { total: r.chatsTotal, running: r.chatsRunning },
})
const fromFile = (a: NamedAgent): AgentRecord => ({
  id: agentIdOf(a.id),
  name: a.name,
  template: null,
  status: 'active',
  createdAt: a.addedAt,
  chats: { total: 0, running: 0 },
})
const hasStatus = (e: unknown): boolean => typeof e === 'object' && e !== null && typeof (e as { status?: unknown }).status === 'number'

export function createAgentRecords(o: AgentRecordsOptions): AgentRecords {
  const now = o.now ?? Date.now
  let syncing = false
  let warned = ''
  const warnOnce = (words: string) => {
    if (warned === words) return
    warned = words
    o.log?.warn(words)
  }

  /** The pool, when the database can be used for agents: ready, every migration of this build applied. `fresh` asks the database now (an add), else the last check of at most a minute ago answers. */
  async function usable(fresh: boolean): Promise<Sql | null> {
    const service = o.appDb()
    if (!service) return null
    try {
      const c = await service.db.check(fresh)
      if (c.state !== 'ready' || !c.migrations || c.migrations.pending !== 0) return null
      return await service.db.sql()
    } catch {
      return null
    }
  }

  return {
    async list(asker) {
      let source: AgentSource = 'file'
      let why: AgentFileWhy | null = o.appDb() ? 'not-ready' : 'off'
      let records: AgentRecord[] = []
      const sql = await usable(false)
      if (sql) {
        try {
          records = (await listAgentRows(sql)).map(fromRow)
          source = 'database'
          why = null
        } catch {
          why = 'not-ready'
        }
      }
      if (source === 'file') records = o.file.list().map(fromFile)
      // The ONE access function: each record is the owner's by default (AGENT_RECORD_AUDIENCE); whatever it does not let this asker read is not in the answer, and the answer does not say how many were left out.
      const seen = readable(asker, records.map(record => ({ record, ownerId: record.id, audience: AGENT_RECORD_AUDIENCE })), o.rules())
      return { source, fileWhy: why, chatsLinked: CHATS_LINKED, agents: seen.rows.map(r => r.record) }
    },

    async add(body) {
      const sql = await usable(true)
      // The database is not ready: the old way alone, exactly as before.
      if (!sql) return { agent: o.file.add(body), saved: 'file' }
      // The rules first (400, 409, and 503 for a file that cannot be read: never written over), then ONE transaction that ends with the file's write.
      const agent = o.file.plan(body)
      let wrote = false
      let result
      try {
        result = await addAgentRow(sql, agent, { beforeCommit: () => { o.file.append(agent); wrote = true } })
      } catch (e) {
        // The commit failed after the file was written: the file gives the agent back, so the two agree (nothing saved).
        if (wrote) {
          try {
            o.file.undo(agent.id)
          } catch {
            o.log?.warn('agent records: the old file could not be put back after a failed save')
          }
        }
        // The file's own refusal (409 or 503) is told as it is; anything else is the database, whose words are never passed on.
        if (hasStatus(e)) throw e
        o.log?.warn('agent records: the app database did not take the new agent')
        throw Object.assign(apiError(503, 'The agent could not be saved: the app database did not answer. Nothing was saved. Try again.'), { code: 'agent-records-db' })
      }
      if (!result.ok) throw refuse(result.why)
      o.log?.info(`agent added to the app database: ${agent.id}`)
      return { agent, saved: 'database' }
    },

    async sync() {
      if (syncing) return
      syncing = true
      try {
        const sql = await usable(false)
        if (!sql) return
        let agents: NamedAgent[]
        try {
          agents = o.file.list()
        } catch {
          warnOnce('agent records: the old file of named agents could not be read, so nothing was imported')
          return
        }
        const r = await syncFromFile(sql, agents, now())
        warned = ''
        if (r.kind === 'import') o.log?.info(`agent records: imported ${r.imported} named agent(s) from the old file (${r.skipped} skipped)`)
        else if (r.kind === 'catch-up') o.log?.info(`agent records: added ${r.added} agent(s) that only the old file had (${r.skipped} skipped)`)
      } catch {
        warnOnce('agent records: the import or catch-up did not finish; it is tried again later')
      } finally {
        syncing = false
      }
    },
  }
}
