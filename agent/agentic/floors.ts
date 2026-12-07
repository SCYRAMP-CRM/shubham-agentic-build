import { openCodeModel, validOpenCodeModel, OPENCODE_SESSION_RE, OPENCODE_PROVIDERS, isOpenCodeFreeModel } from '../../shared/opencode.ts'
import { randomUUID } from 'node:crypto'
import { appendFileSync, constants as fsConstants, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  AGENT_BRIEF_MAX,
  AGENT_EFFORTS,
  AGENT_MODELS,
  AGENT_ULTRACODES,
  FLOOR_PREAMBLE_MAX,
  isOrchestratorAgent,
  isPersonAssistant,
  MAX_AGENTS_PER_FLOOR,
  type AgentEffort,
  type AgentModel,
  type AgentUltracode,
  type Floor,
  type FloorAgent,
  type FloorPatch,
  type NewAgent,
  type ShareFloorAnswer,
  type UnshareFloorAnswer,
} from '../../shared/agentic.ts'
import { AGENT_ENGINES, CODEX_EFFORTS, CODEX_MODEL_MAX, ENGINE_CHANGE_CODE, ENGINE_CHANGE_MESSAGE, engineOf, isCodexServiceTier, type AgentEngine, type CodexEffort } from '../../shared/codex.ts'
import { SBSKRRT_ID, SHARE_LEVELS, type ChatOwner, type ChatShare, type ShareLevel } from '../../shared/auth.ts'
import { cleanTemplate, isTemplateId, templateIdOf, templateName, type AgentTemplate } from '../../shared/agent-template.ts'
import { apiError } from '../api.ts'
import { writeAtomic } from '../config.ts'
import { conversationHistory, rememberConversation } from './conversation-history.ts'
import { assertExecutionCAS, assertPreparedExecution, contractRecord, requireExecutionIdentity, requireExecutionSnapshot,
  sameExecution, snapshotAgentExecution, type ExecutionIdentity, type ExecutionLineage, type ExecutionSnapshot } from '../../shared/chat-execution.ts'
import { executionHttpError, executionIntentId, requireHttpExecutionSnapshot } from '../../shared/chat-execution-http.ts'
import { executionIdentityOf, requireLegacyExecution } from './runtime-engine.ts'
import { validatePreparedConversation } from './prepared-conversation.ts'
import { checkAgentName, renamedForHome } from './home-name.ts'
import type { ExecutionCommitStamp } from './execution-intents.ts'
import type { FloorEventInput } from './floor-events.ts'
import { readFloorPlatform, type FloorPlatform } from '../../shared/floor-platform.ts'

// F-018: floors and their agents (agentic-claude-manager server/lib/floors.js), kept in
// <state>/agent/agentic/floors.json. A floor starts with its boss seated; the page owns the
// chart (it sends the whole agent list back), but not the chat bindings: an agent's sessionId
// is set only here, when its chat is opened, so a page saving a stale copy can't unbind it.

const SESSION_ID_RE = /^[0-9a-zA-Z-]{8,64}$/
const NAME_MAX = 80
const ROLE_MAX = 120
const LIST_MAX = 64
/** F-231: how many of Share floor's copies of floors.json are kept (the newest). */
export const SHARE_FLOOR_COPIES_KEPT = 5

/**
 * The most a PATCH /floors/<id> body may weigh (order o869c follow-up). The page saves ONE field by sending EVERY agent (store.ts patchFloor), so the
 * body grows with the floor: Agentic Platform passed the API's usual 64 KiB (api.ts MAX_BODY) with 19 agents, and every save from the page there
 * (rename, brief, engine switch, model) failed with 413. This is what a full floor can legitimately weigh: the most agents, each with the longest
 * brief and 16 KiB for the rest of its record.
 * THE CAP IS A PLASTER, NOT THE ANSWER. The defect is that one change carries every other agent's record past the server; the cure is a narrow save
 * that sends only what changed (PATCH /floors/<id>/agents/<agentId>). Until then a whole-floor save grows with the floor and will meet any cap.
 */
export const MAX_FLOOR_BODY = MAX_AGENTS_PER_FLOOR * (AGENT_BRIEF_MAX + 16 * 1024)

const now = () => new Date().toISOString()
const str = (v: unknown, max: number, fallback = '') => (typeof v === 'string' ? v.slice(0, max) : fallback)
const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback)
const strList = (v: unknown) =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim().slice(0, 200)))].slice(0, LIST_MAX) : []
const isModel = (v: unknown): v is AgentModel => typeof v === 'string' && (AGENT_MODELS as readonly string[]).includes(v)
const isUltracode = (v: unknown): v is AgentUltracode => typeof v === 'string' && (AGENT_ULTRACODES as readonly string[]).includes(v)
const isEffort = (v: unknown): v is AgentEffort => typeof v === 'string' && (AGENT_EFFORTS as readonly string[]).includes(v)
const isEngine = (v: unknown): v is AgentEngine => typeof v === 'string' && (AGENT_ENGINES as readonly string[]).includes(v)
const isCodexEffort = (v: unknown): v is CodexEffort => typeof v === 'string' && (CODEX_EFFORTS as readonly string[]).includes(v)
/** A Codex conversation id (a UUID, as Codex makes it). */
const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** F-021: a floor's folder on each of the hub's other PCs: device id to an absolute path. */
const folderMap = (v: unknown): Record<string, string> =>
  isObject(v)
    ? Object.fromEntries(
        Object.entries(v)
          .filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== '' && e[0].length <= 64)
          .slice(0, LIST_MAX)
          .map(([k, d]) => [k, d.trim().slice(0, 1024)]),
      )
    : {}

const LEAD_MD =
  '# Lead\n\n' +
  'The boss of this floor. Runs the work, does not do the work.\n\n' +
  '- Keeps an accurate picture of every agent and what they are on.\n' +
  '- Decomposes incoming work and hands it to the right owner.\n' +
  '- Owns only the high-leverage calls: sign-offs, conflicts, integration.\n' +
  '- Escalates to the human only for spend, destructive actions, or scope changes.\n'

function hydrateAgent(raw: unknown, index: number): FloorAgent {
  const a = isObject(raw) ? raw : {}
  if (['executionProfile', 'executionRevision', 'provider', 'harness', 'transcript'].some(k => Object.hasOwn(a, k))) executionIdentityOf(a)
  const name = str(a.name, NAME_MAX).trim()
  // F-316: the template is kept only when it is a whole, valid one; otherwise there is NO key at all (never null: a file with no templates stays byte for byte what it was).
  const template = cleanTemplate(a.template)
  const hydrated: FloorAgent = {
    id: typeof a.id === 'string' && a.id ? a.id.slice(0, 64) : randomUUID(),
    ...(a.pcControlSlot === 1 || a.pcControlSlot === 2 ? { pcControlSlot: a.pcControlSlot } : {}),
    name: name || 'Untitled',
    role: str(a.role, ROLE_MAX).trim(),
    isBoss: a.isBoss === true,
    reportsTo: typeof a.reportsTo === 'string' && a.reportsTo ? a.reportsTo : null,
    md: str(a.md, AGENT_BRIEF_MAX),
    sessionId: typeof a.sessionId === 'string' && SESSION_ID_RE.test(a.sessionId) ? a.sessionId : null,
    homePc: typeof a.homePc === 'string' && a.homePc.trim() ? a.homePc.trim().slice(0, 64) : null,
    homePcName: typeof a.homePc === 'string' && a.homePc.trim() && typeof a.homePcName === 'string' && a.homePcName.trim() ? a.homePcName.trim().slice(0, NAME_MAX) : null,
    // F-086: the hub's own mark (see ensureDuty); a page can neither set nor clear it (patch() puts the old one back).
    duty: a.duty === 'orchestrator' || a.duty === 'person-assistant' ? a.duty : null,
    model: isModel(a.model) ? a.model : '',
    effort: isEffort(a.effort) ? a.effort : '',
    ultracode: isUltracode(a.ultracode) ? a.ultracode : '',
    // F-134: the engine and the Codex model and effort are the page's to set; the Codex conversation id is the agent's (patch() puts the old one back).
    engine: isEngine(a.engine) ? a.engine : '',
    ...(Object.hasOwn(a, 'executionProfile') ? { executionProfile: a.executionProfile as FloorAgent['executionProfile'] } : {}),
    ...(Object.hasOwn(a, 'executionRevision') ? { executionRevision: a.executionRevision as number } : {}),
    opencodeProvider: (OPENCODE_PROVIDERS as readonly unknown[]).includes(a.opencodeProvider) ? a.opencodeProvider as FloorAgent['opencodeProvider'] : '',
    opencodeModel: openCodeModel(a.opencodeModel),
    opencodeSession: typeof a.opencodeSession === 'string' && OPENCODE_SESSION_RE.test(a.opencodeSession) ? a.opencodeSession : null,
    codexModel: typeof a.codexModel === 'string' ? a.codexModel.trim().slice(0, CODEX_MODEL_MAX) : '',
    codexEffort: isCodexEffort(a.codexEffort) ? a.codexEffort : '',
    codexServiceTier: isCodexServiceTier(a.codexServiceTier) ? a.codexServiceTier : '',
    codexThread: typeof a.codexThread === 'string' && THREAD_ID_RE.test(a.codexThread) ? a.codexThread.toLowerCase() : null,
    conversationHistory: conversationHistory(a.conversationHistory),
    skills: strList(a.skills),
    mcpServers: strList(a.mcpServers),
    x: num(a.x, 80 + (index % 4) * 250),
    y: num(a.y, 240 + Math.floor(index / 4) * 190),
    // F-118: the hub's own, like sessionId and homePc: a page's copy of the chart never sets them (patch() puts the old ones back).
    owner: ownerOf(a.owner),
    sharedWith: shareList(a.sharedWith),
    ...(template ? { template } : {}),
  }
  if (Object.hasOwn(a, 'executionProfile')) {
    // New explicit identities are never repaired into another native binding during hydration.
    assertExecutionCAS(snapshotAgentExecution(a), snapshotAgentExecution(hydrated))
  }
  return hydrated
}

/**
 * One boss, no duplicate ids, and a chart that is a tree: a reportsTo that names nobody, or
 * that loops back on itself, goes to the boss. Repaired on every read and write.
 */
function repairAgents(agents: FloorAgent[]): FloorAgent[] {
  const seen = new Set<string>()
  const list = agents.filter(a => (seen.has(a.id) ? false : (seen.add(a.id), true)))
  if (!list.length) return list
  const bossAt = list.findIndex(a => a.isBoss)
  const boss = list[bossAt === -1 ? 0 : bossAt]
  for (const a of list) a.isBoss = a === boss
  boss.reportsTo = null
  const byId = new Map(list.map(a => [a.id, a]))
  for (const a of list) {
    if (a.isBoss) continue
    if (!a.reportsTo || !byId.has(a.reportsTo) || a.reportsTo === a.id) {
      a.reportsTo = boss.id
      continue
    }
    // Walk up; a loop that never reaches the boss is cut here.
    const path = new Set([a.id])
    let up = byId.get(a.reportsTo)
    while (up && !up.isBoss) {
      if (path.has(up.id)) {
        a.reportsTo = boss.id
        break
      }
      path.add(up.id)
      up = up.reportsTo ? byId.get(up.reportsTo) : undefined
    }
  }
  return list
}

function hydrateFloor(raw: unknown): Floor | null {
  if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id) return null
  // A future/unsupported execution cannot hide beyond the legacy chart-size trimming boundary.
  if (Array.isArray(raw.agents)) for (const agent of raw.agents) if (isObject(agent)) {
    if (['executionProfile', 'executionRevision', 'provider', 'harness', 'transcript'].some(k => Object.hasOwn(agent, k))) executionIdentityOf(agent)
    if (Array.isArray(agent.conversationHistory)) for (const history of agent.conversationHistory) if (isObject(history)
      && ['executionProfile', 'executionRevision', 'execution'].some(k => Object.hasOwn(history, k))) conversationHistory([history])
  }
  const created = typeof raw.createdAt === 'string' ? raw.createdAt : now()
  const agents = (Array.isArray(raw.agents) ? raw.agents : []).slice(0, MAX_AGENTS_PER_FLOOR).map(hydrateAgent)
  return {
    id: raw.id,
    ...(raw.workspace === 'pc-control' && typeof raw.targetPcId === 'string' && raw.targetPcId ? { workspace: 'pc-control' as const, targetPcId: raw.targetPcId } : {}),
    name: str(raw.name, NAME_MAX).trim() || 'New floor',
    globalPrompt: str(raw.globalPrompt, FLOOR_PREAMBLE_MAX),
    codeDir: typeof raw.codeDir === 'string' && raw.codeDir.trim() ? raw.codeDir.trim() : null,
    folders: folderMap(raw.folders),
    createdAt: created,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : created,
    createdBy: ownerOf(raw.createdBy),
    // Order oec00 / odf98: the page the floor belongs to, only a known one; a floor stored without it stays without it (the Old page's).
    ...(readFloorPlatform(raw.platform) ? { platform: readFloorPlatform(raw.platform) } : {}),
    agents: raw.workspace === 'pc-control' ? agents : repairAgents(agents),
  }
}

const clone = <T>(v: T): T => structuredClone(v)

/** F-118: a person as a chat or floor keeps them: the CRM id, username and name. */
function ownerOf(v: unknown): ChatOwner | null {
  if (!isObject(v) || typeof v.id !== 'string' || !v.id) return null
  return { id: v.id.slice(0, 64), username: str(v.username, NAME_MAX), name: str(v.name, NAME_MAX).trim() || str(v.username, NAME_MAX) }
}

/** F-118: who a chat is shared with: one row per person, each 'view' or 'type'. */
function shareList(v: unknown): ChatShare[] {
  if (!Array.isArray(v)) return []
  const out = new Map<string, ChatShare>()
  for (const x of v) {
    const o = ownerOf(x)
    const can = isObject(x) && (SHARE_LEVELS as readonly unknown[]).includes(x.can) ? (x.can as ShareLevel) : null
    if (o && can) out.set(o.id, { ...o, can })
  }
  return [...out.values()].slice(0, LIST_MAX)
}

export interface FloorStore {
  /** Backend only: unknown provider/runtime ownership must fence native credential cleanup. */
  hasUnverifiedExecution(): boolean
  /** Backend only: private selection stamp is never a member of public Floor or event payloads. */
  executionState(floorId: string, agentId: string): { binding: ExecutionSnapshot; selection: ExecutionCommitStamp | null }
  commitExecution(request: FloorExecutionCommit): Floor
  validatePatch(id: string, patch: FloorPatch, as?: ChatOwner): Floor
  list(): Floor[]
  get(id: string): Floor | null
  /** `as` (F-118): who makes it; the floor and its Lead are theirs. `platform` (order oec00): the page it belongs to, set only here, once (absent: the Old page's). */
  create(name?: string, as?: ChatOwner | null, platform?: FloorPlatform): Floor
  /** `as` (F-118): who edits the chart; agents they add are theirs. */
  patch(id: string, patch: FloorPatch, as?: ChatOwner | null): Floor
  /** F-118: replaces who a chat is shared with (the owner's or an admin's call; the caller checks). `as`: who changed it (the floor-events line). */
  setShare(floorId: string, agentId: string, list: ChatShare[], as?: ChatOwner | null): Floor
  /** F-118: the one-time move: every floor and agent without an owner becomes `owner`'s. How many. */
  assignUnowned(owner: ChatOwner): number
  /**
   * F-127: a floor a member made while the hub was out of reach, taken in WHOLE with its ids, owners, shares and chats. Its chats' home is the member.
   * A floor that is here already (same id) is left as it is: adopting twice is a no-op. Another floor with the same name: this one is named
   * "<name> (<member's name>)" (and numbered if that too is taken). `created` is false for the no-op.
   * Whose word it takes (opts.adoptTrust): a member's floor names its maker, its chats' owners and who they are shared with, and none of that is the
   * hub's to accept on the member's say. With `adoptTrust` set (the hub, always), a person is kept only when the hub already lists them (an administrator,
   * someone Settings > Access lets use Agents, or someone already on one of its own floors); any other maker or chat owner becomes the hub's owner and any
   * other sharee is dropped, and `restamped` counts what was put back. The floor, its chats and their content all arrive; only who they belong to is
   * put right, and the member keeps its own copy as it was. Adoption can then never MINT a floor-holder (it does not stop the Agents row doing so directly).
   */
  adopt(raw: unknown, from: { id: string; name: string }): { floor: Floor; created: boolean; renamedFrom: string | null; restamped?: AdoptRestamped }
  /**
   * `as`: who removed it (the floor-events line, which also keeps who made the floor and how many agents it held). `handedTo`: this is not a removal but a member
   * PC dropping its OWN copy of a floor the Server has taken in (F-127): the line says "handed over, held by that PC", never "removed", so it cannot be read as
   * the floor having been destroyed.
   */
  remove(id: string, as?: ChatOwner | null, handedTo?: { id: string; name: string }): Floor | null
  reorder(order: string[]): Floor[]
  /**
   * F-033: an agent moved, keeping its chat: before `before` (another agent there; last when
   * left out) on its own floor, or onto another floor (under that floor's boss; its own floor's
   * chart repaired, a new boss when it was the boss).
   */
  moveAgent(fromFloorId: string, agentId: string, toFloorId: string, before?: string | null, as?: ChatOwner | null): { from: Floor; to: Floor }
  /** `via`: when a chat's own tool adds the agent, the first 8 characters of that chat's session id (the floor-events line names the chat that acted). */
  addAgent(floorId: string, req: NewAgent, as?: ChatOwner | null, via?: string): { floor: Floor; agent: FloorAgent }
  /**
   * F-316 T2: a new chat that is a COPY of another and an instance of its template (POST /floors/:floorId/agents/copy; shared/agentic.ts CopyAgentRequest). ONE write or none: every check is made on
   * the floors as they are, then the copy (and, for a source with no template, the source's new template) are written together. The caller (index.ts) has already decided that the caller may own the
   * source, and R1b. `req` is the raw body. A source with no template needs `templateName`; a template that already has the id the name gives is joined, under its own name.
   */
  copyAgent(toFloorId: string, req: unknown, as?: ChatOwner | null, via?: string): { floor: Floor; agent: FloorAgent; stamped: boolean }
  /**
   * F-316 T2, the first owner's one click: every chat of the floor that has no template (and is not PC Control or a person's Assistant) becomes an instance of `template`. Before anything is
   * written, floors.json is copied beside itself (floors.json.before-template-<UTC>, never deleted here) and the stamped chats are recorded (floors.json.template-stamps.jsonl): the way back.
   */
  stampTemplate(floorId: string, template: unknown, as?: ChatOwner | null): { floor: Floor; stamped: number; skipped: number; copy: string | null }
  /** F-316 T2: takes the template away from exactly the chats the last stamping of it on this floor gave it (and that still have it). */
  unstampTemplate(floorId: string, templateId: unknown, as?: ChatOwner | null): { floor: Floor; removed: number }
  /**
   * F-231 (Shubham: "Currently we only have the ability to share agents, not floors. Please add that."), the first owner's one click: `person` is added to the share list of every chat on the floor AS IT IS NOW at the level `can`, MERGED (every other
   * person's share is left exactly as it was), skipping PC Control, a person's own Assistant, the Orchestrator, a chat the person owns and one already shared at that level (all named in the answer). ALL or NONE: worked out on a copy, floors.json
   * is copied beside itself first (floors.json.before-share-floor-<UTC>; only the last few are kept), then written once; a chat that would pass the 64 people it can be shared with refuses the whole. A chat added later is NOT shared.
   * A chat owned by a THIRD person (neither the caller nor the person) is left alone ('other-owner') unless `includeOthers` is true: it holds that person's conversation.
   */
  shareFloor(floorId: string, person: ChatOwner, can: ShareLevel, as?: ChatOwner | null, includeOthers?: boolean): ShareFloorAnswer
  /** F-231: takes `personId` out of the share list of every chat on the floor. Only that entry changes. */
  unshareFloor(floorId: string, personId: unknown, as?: ChatOwner | null): UnshareFloorAnswer
  /** Binds (or with null unbinds) an agent's chat. A different chat has no home PC yet. */
  bindSession(floorId: string, agentId: string, sessionId: string | null): Floor
  /** F-134: the Codex conversation id of an agent's chat (null: none yet). Only the agent calls this, never a page. */
  setOpenCodeSession(floorId: string, agentId: string, native: string | null): Floor
  setCodexThread(floorId: string, agentId: string, thread: string | null): Floor
  /** F-064: the PC an agent's chat lives on (null: none yet). Only the hub calls this, never a page. */
  setHome(floorId: string, agentId: string, home: { id: string; name: string } | null): Floor
  /**
   * F-444: one agent's name changed, nothing else (the floor's other agents are not sent back, so no one else's edit can be undone by it). 400 for a name that is not allowed
   * (home-name.ts checkAgentName), 409 for a name another agent of the floor has or a PC Control slot. The chat, its conversation and its home are untouched. Only the hub's
   * agent_rename tool calls this; a page changes a name through the floor's chart as before.
   */
  renameAgent(floorId: string, agentId: string, name: string): Floor
  /** F-162 slice B: sets a person's own Assistant's duty ('person-assistant') on its boss. Only own-assistant.ts calls this, never a page. */
  setPersonAssistantDuty(floorId: string, agentId: string, as?: ChatOwner | null): Floor
  /** The floor and agent a chat belongs to: how a tool call knows who is calling. */
  bySession(sessionId: string): { floor: Floor; agent: FloorAgent } | null
  /**
   * Backend only (the profile of 16 Nov: index.ts's bySession deep-copied EVERY floor to find one chat): this store's own rows, NOT copied, for a caller that
   * only READS them (the PC Control namespace check, a search that then copies only what it found). Never change them, never hand them out. Optional: a store
   * without it is read through list() as before.
   */
  rows?(): readonly Floor[]
  /**
   * Backend only (F-456 C): bySession for a READ: the same answer (and the same refusal for a quarantined session) but the store's OWN floor and agent, not copies. Never change them, never keep them.
   */
  bySessionRef?(sessionId: string): { floor: Floor; agent: FloorAgent } | null
  /**
   * Backend only (F-456 C): a number for a cache of what is worked out from rows(): the same number twice means no method that could change the rows ran in between, and while one runs every
   * answer is a new number (so nothing worked out in the middle of a change is kept). Optional: a store without it is not cached.
   */
  revision?(): number
  /**
   * Order o7e6d S1 (Agent 3's H1): what this store's load found, read only, as copies: its file missing, a corrupt one set aside (the store
   * started empty), a shape it does not read (kept as it is, read as empty), the floors quarantined at load and every session of theirs.
   * Nothing here hydrates, repairs, validates, commits or writes anything; a store made from a seed reports nothing.
   */
  loadStatus(): FloorLoadStatus
}

/** Order o7e6d S1 (H1): FloorStore.loadStatus. */
export interface FloorLoadStatus {
  missing: boolean
  corrupt: boolean
  unsupported: boolean
  quarantinedFloors: string[]
  quarantinedSessions: string[]
}

/**
 * F-086: the one Orchestrator. If some agent already has the duty, it keeps it and no other does. If none has it, the agent that used
 * to be recognised by its name (the agent "Assistant" on the floor "Assistant", the overlay chat) is given it, once: this is the only
 * place the old name still counts, and it is what lets that chat be renamed. True when anything changed.
 */
export function ensureDuty(floors: Floor[]): boolean {
  let changed = false
  let owner: FloorAgent | null = null
  for (const f of floors)
    for (const a of f.agents) {
      if (a.duty !== 'orchestrator') continue
      if (!owner) owner = a
      else {
        a.duty = null
        changed = true
      }
    }
  if (owner) return changed
  for (const f of floors) {
    const hit = f.agents.find(a => f.name.trim().toLowerCase() === 'assistant' && a.name.trim().toLowerCase() === 'assistant')
    if (hit) {
      hit.duty = 'orchestrator'
      return true
    }
  }
  return changed
}

/** F-127: what adopt() put back on a member's floor because the hub did not list the person: makers and chat owners made the hub's owner, sharees dropped. */
export interface AdoptRestamped {
  makers: number
  owners: number
  sharees: number
}

/** Reads `file` (a corrupt one is set aside as .corrupt-<time>, never overwritten) and keeps it written. */
export interface FloorStoreOptions {
  /**
   * F-127 (the trust boundary of adopt): the hub's owner and administrators, and `allowed`: whether the owner's Settings > Access lets this person use Agents
   * (named, or everyone). Read at each adopt. Given, adopt() keeps a maker, a chat owner or a sharee only if the hub already lists that person: an administrator,
   * someone `allowed`, or someone already on one of its OWN floors as maker, owner or sharee. Each of those can make or hold a floor here already, so adopting
   * adds no floor-holder the owner did not make. A person that cannot be verified is the same case as one that is not listed (no `allowed`: nobody is verified),
   * so there is no "no sign-in, take them whole" branch for a hub to fall into. ONLY a store made without `adoptTrust` (one that adopts nothing: a member's own
   * local store, a test) takes a floor whole; the hub always passes it.
   */
  adoptTrust?: () => { owner: ChatOwner; admins: readonly string[]; allowed?: (personId: string) => boolean }
  /**
   * The floors' structural history (floor-events.ts): told AFTER each change has been made and written (a floor made, removed or adopted, an agent added,
   * dropped or moved, a share changed, an Assistant made), once per change, never before it and never able to fail it. Names and ids only, no content.
   */
  events?: (e: FloorEventInput) => void
  /** One plain line for the app's log (names only, no content): told when the store decides something a person would otherwise have to guess (F-444: a name that did not follow its chat's home). Never able to fail a change. */
  note?: (line: string) => void
  /** Absent in production in this phase: real storage, ACL/source fences and target proof are not wired. */
  executionAuthority?: FloorExecutionAuthority
  /** Check the other canonical stores before persisting a discovered native binding. */
  validateCodexThread?: (floorId: string, agentId: string, thread: string | null) => void
  /** Internal PC Control store: only exact engine-only chart changes are accepted. */
  pcControl?: boolean
  seed?: Floor[]
  readOnly?: boolean
  /** F-134: the engine an agent set to "Default" runs, so changing it is judged by what really runs. */
  defaultEngine?: () => AgentEngine
  /** Full inherited provider identity for execution CAS; independent of legacy native-engine inference. */
  executionDefaults?: () => { engine?: AgentEngine; opencodeProvider?: FloorAgent['opencodeProvider'] }
  /** F-142: after validation, carry a confirmed engine change into a fresh server-owned binding. */
  switchConversation?: (floor: Floor, previous: FloorAgent, to: 'claude' | 'codex' | 'opencode') => Pick<FloorAgent, 'sessionId' | 'codexThread' | 'opencodeSession' | 'homePc' | 'homePcName'> | null
}

export interface FloorExecutionAuthority {
  /** Current actor/owner, full target/pin/link proof, sealed native source hashes and exclusive writer fence. */
  assertCurrent(request: FloorExecutionCommit): void
  /** Durable same-directory atomic document replacement AND file/directory sync under owner-only storage. */
  persist(file: string, text: string): void
}
export interface FloorExecutionCommit {
  readonly floorId: string
  readonly agentId: string
  readonly expected: ExecutionSnapshot
  readonly next: ExecutionSnapshot
  readonly target: ExecutionIdentity
  readonly lineage: ExecutionLineage | null
  readonly homePcName: string
  readonly stamp: ExecutionCommitStamp
}
interface PrivateExecutionCommit {
  floorId: string
  agentId: string
  binding: ExecutionSnapshot
  stamp: ExecutionCommitStamp
}
function validExecutionStamp(value: unknown): value is ExecutionCommitStamp {
  return contractRecord(value) && Object.keys(value).sort().join(',') === 'fingerprint,openIntentId,scopeDigest,selectionIntentId'
    && executionIntentId(value.selectionIntentId) && executionIntentId(value.openIntentId)
    && typeof value.scopeDigest === 'string' && /^[a-f0-9]{64}$/.test(value.scopeDigest)
    && typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint)
}

/** Only the already-selected native binding is idempotent; an app SID or older native ID is never a new thread. */
export function assertCodexThreadAvailable(rows: Floor[], floorId: string, agentId: string, thread: string | null): void {
  if (thread === null) return
  const target = rows.find(f => f.id === floorId)?.agents.find(a => a.id === agentId)
  if (!target) throw apiError(404, 'No such agent on this floor')
  const matches = (value: string | null | undefined) => typeof value === 'string' && value.toLowerCase() === thread.toLowerCase()
  const fail = () => { throw Object.assign(apiError(409, 'That native conversation already belongs to a protected identity or another conversation. The binding is unchanged.'), { code: 'engine-change-conversion-failed' }) }
  for (const floor of rows) {
    if (matches(floor.id)) fail()
    for (const a of floor.agents) {
      const same = floor.id === floorId && a.id === agentId && matches(a.codexThread)
      if (matches(a.id) || matches(a.sessionId) || matches(a.opencodeSession) || (matches(a.codexThread) && !same)) fail()
      for (const h of a.conversationHistory ?? []) {
        if (matches(h.sessionId) || matches(h.opencodeSession) || matches(h.sourceSessionId) ||
            (matches(h.codexThread) && !(same && h.sessionId === target.sessionId))) fail()
      }
    }
  }
}

/**
 * F-456 C: gives a store its revision (FloorStore.revision). Every method but the plain reads counts as a change, before it runs and after it ends (even when it throws): a method that
 * changes nothing only makes a cache of the rows work again, never a wrong one.
 */
const READS = new Set(['list', 'get', 'bySession', 'bySessionRef', 'rows', 'loadStatus', 'hasUnverifiedExecution', 'executionState', 'revision'])
/** One clock for every store: a store made again (PC Control's is, when its file is read again) never repeats a number an earlier one gave. */
let revisionClock = 0
function withRevision(store: FloorStore): FloorStore {
  let rev = ++revisionClock
  let running = 0
  const methods = store as unknown as Record<string, unknown>
  for (const name of Object.keys(methods)) {
    const method = methods[name]
    if (typeof method !== 'function' || READS.has(name)) continue
    methods[name] = function (this: unknown, ...args: unknown[]) {
      rev = ++revisionClock
      running++
      try {
        return (method as (...a: unknown[]) => unknown).apply(this, args)
      } finally {
        running--
        rev = ++revisionClock
      }
    }
  }
  store.revision = () => (running ? (rev = ++revisionClock) : rev)
  return store
}

export function createFloorStore(file: string, onChange: () => void = () => {}, opts: FloorStoreOptions = {}): FloorStore {
  const defaultEngine = () => opts.defaultEngine?.() ?? ''
  const executionDefaults = () => opts.executionDefaults?.() ?? { engine: defaultEngine() }
  // The floors' structural history (floor-events.ts). Told after a change is made and written; a sink that throws never undoes or fails the change.
  const actorOf = (o: ChatOwner | null | undefined) => (o ? { id: o.id, name: o.name || o.username } : null)
  const refOf = (x: { id: string; name: string }) => ({ id: x.id, name: x.name })
  const report = (e: FloorEventInput): void => {
    try { opts.events?.(e) } catch { /* the change has been made */ }
  }
  const quarantined = new Set<string>(), quarantinedSessions = new Set<string>()
  let privateCommits: PrivateExecutionCommit[] = [], metadataUnsupported = false, writeUncertain = false
  /** Order o7e6d S1 (H1): what load() found (loadStatus reports it; nothing reads it to decide anything here). Set before load() runs. */
  const loadFacts = { missing: false, corrupt: false, unsupported: false }
  let floors: Floor[] = opts.seed ? clone(opts.seed) : load()
  // F-086: the migration runs at the start; what it changed is written with the next change at the latest (and at once if it can be).
  if (!quarantined.size && !metadataUnsupported && ensureDuty(floors) && !opts.readOnly) {
    try {
      writeAtomic(file, document())
    } catch {
      // Written with the next save.
    }
  }

  function load(): Floor[] {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        loadFacts.missing = true
        return []
      }
      throw e
    }
    let data: unknown
    try { data = JSON.parse(text) } catch {
      loadFacts.corrupt = true
      renameSync(file, `${file}.corrupt-${Date.now()}`)
      return []
    }
    // Unsupported schema/profile is not corrupt JSON. Preserve every original byte; never erase/default it.
    if (!(isObject(data) && Array.isArray(data.floors))) loadFacts.unsupported = true
    const list = isObject(data) && Array.isArray(data.floors) ? data.floors : []
    const loaded: Floor[] = []
    for (const raw of list) {
      try { const floor = hydrateFloor(raw); if (floor) loaded.push(floor) } catch (error) {
        if (!['execution-invalid', 'execution-stale'].includes(String((error as { code?: unknown }).code)) || !isObject(raw) || typeof raw.id !== 'string') throw error
        quarantined.add(raw.id)
        if (Array.isArray(raw.agents)) for (const agent of raw.agents) if (isObject(agent)) {
          for (const id of [agent.sessionId, agent.codexThread, agent.opencodeSession]) if (typeof id === 'string') quarantinedSessions.add(id)
          if (Array.isArray(agent.conversationHistory)) for (const history of agent.conversationHistory) if (isObject(history)) {
            for (const id of [history.sessionId, history.codexThread, history.opencodeSession, history.sourceSessionId]) if (typeof id === 'string') quarantinedSessions.add(id)
          }
        }
      }
    }
    if (isObject(data) && Object.hasOwn(data, 'executionPrivate')) {
      const metadata = data.executionPrivate
      if (!isObject(metadata) || Object.keys(metadata).sort().join(',') !== 'commits,version' || metadata.version !== 1 || !Array.isArray(metadata.commits) || metadata.commits.length > 4096) metadataUnsupported = true
      else for (const raw of metadata.commits) {
        try {
          if (!isObject(raw) || Object.keys(raw).sort().join(',') !== 'agentId,binding,floorId,stamp' || typeof raw.floorId !== 'string' || typeof raw.agentId !== 'string' || !validExecutionStamp(raw.stamp)) throw executionHttpError('execution-invalid', 'selection')
          const agent = loaded.find(f => f.id === raw.floorId)?.agents.find(a => a.id === raw.agentId)
          if (!agent || privateCommits.some(c => c.floorId === raw.floorId && c.agentId === raw.agentId)) throw executionHttpError('execution-invalid', 'selection')
          const binding = requireHttpExecutionSnapshot(raw.binding)
          assertExecutionCAS(binding, snapshotAgentExecution(agent))
          privateCommits.push({ floorId: raw.floorId, agentId: raw.agentId, binding, stamp: raw.stamp })
        } catch { metadataUnsupported = true }
      }
    }
    return loaded
  }

  function assertWritable(): void {
    if (writeUncertain) throw executionHttpError('execution-intent-uncertain', 'selection')
    if (quarantined.size || metadataUnsupported) throw executionHttpError('execution-invalid', 'selection')
  }
  function document(): string {
    // Legacy envelope is byte-for-byte the existing serializer when no execution commits exist.
    return `${JSON.stringify({ floors, ...(privateCommits.length ? { executionPrivate: { version: 1, commits: privateCommits } } : {}) }, null, 2)}\n`
  }

  function save() {
    assertWritable()
    ensureDuty(floors)
    if (!opts.readOnly) { writeAtomic(file, document()); onChange() }
  }

  function find(id: string): Floor {
    if (quarantined.has(id)) throw executionHttpError('execution-invalid', 'selection')
    const f = floors.find(x => x.id === id)
    if (!f) throw apiError(404, 'No such floor')
    return f
  }

  function agentOf(floor: Floor, agentId: string): FloorAgent {
    const a = floor.agents.find(x => x.id === agentId)
    if (!a) throw apiError(404, 'No such agent on this floor')
    return a
  }

  /**
   * F-316 T2: the way back for the owner's stamping. floors.json is copied to floors.json.before-template-<UTC> (never overwritten, never deleted here); returns that file's name, or null for a store with
   * no file yet or one that writes nothing. When the copy cannot be made the stamping is refused and nothing is changed.
   */
  /**
   * F-231 (Agent 14): the copies that Share floor keeps before each change (floors.json.before-share-floor-<UTC>) are the way back for the LAST few; each is a whole floors.json (with every chat's brief), so they are not allowed to pile up: only the newest
   * `keep` are kept, the older ones are removed. Only this label: the template copies are never deleted here.
   */
  function pruneCopies(label: string, keep: number, justMade: string): void {
    const dir = path.dirname(file)
    const prefix = `${path.basename(file)}.before-${label}-`
    let names: string[]
    try {
      // Oldest first by the file's own time (a name is reused once its older copy is gone, so the name alone cannot say which is newer); the copy just made is never the one removed.
      names = readdirSync(dir)
        .filter(n => n.startsWith(prefix) && n !== justMade)
        .map(n => ({ n, at: statSync(path.join(dir, n)).mtimeMs }))
        .sort((a, b) => a.at - b.at || a.n.localeCompare(b.n))
        .map(x => x.n)
    } catch {
      return
    }
    for (const old of names.slice(0, Math.max(0, names.length - (keep - 1)))) {
      try {
        unlinkSync(path.join(dir, old))
      } catch {
        // a copy that cannot be removed is left: it is only disk
      }
    }
  }
  function keepFileCopy(label = 'template'): string | null {
    if (opts.readOnly || !existsSync(file)) return null
    const at = now().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    for (let i = 1; i <= 50; i++) {
      const dest = `${file}.before-${label}-${at}${i > 1 ? `-${i}` : ''}`
      if (existsSync(dest)) continue
      try {
        copyFileSync(file, dest, fsConstants.COPYFILE_EXCL)
      } catch (error) {
        throw apiError(500, `A copy of floors.json could not be kept (${error instanceof Error ? error.message : String(error)}): nothing was changed.`)
      }
      const made = dest.replace(/^.*[\\/]/, '')
      if (label === 'share-floor') pruneCopies(label, SHARE_FLOOR_COPIES_KEPT, made)
      return made
    }
    throw apiError(500, 'A copy of floors.json could not be kept (too many beside it): nothing was changed.')
  }
  const journalFile = `${file}.template-stamps.jsonl`
  interface StampRecord { id: string; at: string; op: 'stamp' | 'unstamp'; by: { id: string; name: string } | null; floor: { id: string; name: string }; template: AgentTemplate; agents: string[]; copy?: string | null; undoes?: string }
  /** The record of stampings and undos, one JSON line each, appended before the change is written (so the way back exists first); it is kept, never rewritten. */
  function journal(e: Omit<StampRecord, 'id' | 'at'>): void {
    if (opts.readOnly) return
    try {
      appendFileSync(journalFile, `${JSON.stringify({ id: randomUUID(), at: now(), ...e })}\n`)
    } catch (error) {
      throw apiError(500, `The record of this change could not be written (${error instanceof Error ? error.message : String(error)}): nothing was changed.`)
    }
  }
  /** The latest stamping of this template on this floor that has not been undone yet. */
  function lastStamp(floorId: string, templateId: string): StampRecord | null {
    let lines: string[]
    try { lines = readFileSync(journalFile, 'utf8').split('\n') } catch { return null }
    const undone = new Set<string>()
    const stamps: StampRecord[] = []
    for (const line of lines) {
      if (!line.trim()) continue
      let rec: unknown
      try { rec = JSON.parse(line) } catch { continue }
      if (!isObject(rec) || typeof rec.id !== 'string' || !isObject(rec.floor) || rec.floor.id !== floorId || !isObject(rec.template) || rec.template.id !== templateId || !Array.isArray(rec.agents)) continue
      const clean = cleanTemplate(rec.template)
      if (!clean) continue
      if (rec.op === 'unstamp' && typeof rec.undoes === 'string') undone.add(rec.undoes)
      else if (rec.op === 'stamp') stamps.push({ ...(rec as unknown as StampRecord), template: clean, agents: rec.agents.filter((x): x is string => typeof x === 'string') })
    }
    return stamps.filter(r => !undone.has(r.id)).at(-1) ?? null
  }

  function uniqueName(floor: Floor, wanted: string, exceptId?: string): boolean {
    const w = wanted.trim().toLowerCase()
    return !floor.agents.some(a => a.id !== exceptId && a.name.trim().toLowerCase() === w)
  }

  const store: FloorStore = {
    hasUnverifiedExecution: () => writeUncertain || metadataUnsupported || quarantined.size > 0 || floors.some(f => f.agents.some(a => a.executionProfile === 'codex-in-claude-v1')),
    executionState(floorId, agentId) {
      if (writeUncertain) throw executionHttpError('execution-intent-uncertain', 'status')
      if (metadataUnsupported) throw executionHttpError('execution-invalid', 'status')
      const agent = agentOf(find(floorId), agentId)
      const binding = snapshotAgentExecution(agent, executionDefaults())
      const commit = privateCommits.find(c => c.floorId === floorId && c.agentId === agentId)
      if (commit) assertExecutionCAS(binding, commit.binding)
      return { binding, selection: commit ? clone(commit.stamp) : null }
    },
    commitExecution(request) {
      assertWritable()
      if (!opts.executionAuthority || opts.readOnly) throw executionHttpError('execution-capability-required', 'selection')
      const floor = clone(find(request.floorId)), source = agentOf(floor, request.agentId)
      if (floor.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control cannot use workflow execution selection.'), { code: 'pc-control-immutable' })
      const expected = requireExecutionSnapshot(request.expected), next = requireExecutionSnapshot(request.next), target = requireExecutionIdentity(request.target)
      assertExecutionCAS(expected, snapshotAgentExecution(source, executionDefaults()))
      if (expected.agentId !== request.agentId || !expected.homePc || next.homePc !== expected.homePc || !validExecutionStamp(request.stamp)
        || !sameExecution(next.execution, target)) throw executionHttpError('execution-lineage-invalid', 'selection')
      if (sameExecution(expected.execution, target) && request.lineage === null) {
        assertExecutionCAS(expected, next)
      } else {
        assertExecutionCAS(next, assertPreparedExecution(expected, request.lineage, expected.homePc, target).binding)
        validatePreparedConversation({ ...next, homePcName: request.homePcName }, target.engine, source, expected.homePc,
          floors.flatMap(f => f.agents), [], { expected, target, lineage: request.lineage!, defaults: executionDefaults() })
      }
      opts.executionAuthority.assertCurrent(request)
      const archived = clone(source)
      Object.assign(archived, { engine: expected.execution.engine, executionProfile: expected.execution.profile, executionRevision: expected.executionRevision })
      if (expected.execution.engine === 'opencode') archived.opencodeProvider = expected.execution.provider as FloorAgent['opencodeProvider']
      rememberConversation(archived, expected.execution.engine)
      const agent = agentOf(floor, request.agentId)
      Object.assign(agent, { engine: target.engine, executionProfile: target.profile, executionRevision: next.executionRevision,
        sessionId: next.sessionId, codexThread: next.codexThread, opencodeSession: next.opencodeSession, homePc: next.homePc,
        homePcName: request.homePcName, conversationHistory: archived.conversationHistory })
      if (target.engine === 'opencode') agent.opencodeProvider = target.provider as FloorAgent['opencodeProvider']
      rememberConversation(agent, target.engine, next.sessionId !== expected.sessionId ? expected.sessionId ?? undefined : undefined)
      floor.updatedAt = now()
      const beforeFloors = floors, beforeCommits = privateCommits
      const beforeBytes = existsSync(file) ? readFileSync(file, 'utf8') : null
      floors = floors.map(f => f.id === floor.id ? floor : f)
      privateCommits = [...privateCommits.filter(c => c.floorId !== floor.id || c.agentId !== agent.id),
        { floorId: floor.id, agentId: agent.id, binding: next, stamp: clone(request.stamp) }]
      const intended = document()
      try {
        opts.executionAuthority.assertCurrent(request)
        opts.executionAuthority.persist(file, intended)
      } catch (error) {
        // A lost acknowledgement after atomic replacement is not proof of no commit. Never overwrite/rollback bytes.
        let observed: string | null = null
        try { observed = readFileSync(file, 'utf8') } catch { /* Retain fenced uncertainty. */ }
        if (observed === beforeBytes) { floors = beforeFloors; privateCommits = beforeCommits }
        else if (observed !== intended) writeUncertain = true
        throw error
      }
      // Publication uses only public Floor; the stamp never enters it or an event.
      onChange()
      return clone(floor)
    },
    validatePatch(id, patch, as) { return createFloorStore('', () => {}, { seed: floors, readOnly: true, defaultEngine, executionDefaults, pcControl: opts.pcControl }).patch(id, patch, as) },
    list: () => clone(floors),
    rows: () => floors,
    get: id => {
      if (quarantined.has(id)) throw executionHttpError('execution-invalid', 'selection')
      const f = floors.find(x => x.id === id)
      return f ? clone(f) : null
    },

    create(name, as, platform) {
      assertWritable()
      const t = now()
      const floor: Floor = {
        id: randomUUID(),
        name: typeof name === 'string' && name.trim() ? name.trim().slice(0, NAME_MAX) : 'New floor',
        globalPrompt: '',
        codeDir: null,
        folders: {},
        createdAt: t,
        updatedAt: t,
        createdBy: as ?? null,
        ...(platform ? { platform } : {}),
        agents: [hydrateAgent({ name: 'Lead', role: 'Orchestrator', isBoss: true, md: LEAD_MD, x: 320, y: 40, owner: as }, 0)],
      }
      floors = [floor, ...floors]
      save()
      report({ kind: 'floor-created', by: actorOf(as), floor: refOf(floor), agents: floor.agents.length })
      return clone(floor)
    },

    patch(id, p, as) {
      assertWritable()
      if (['executionPrivate', 'stamp', 'fingerprint', 'scopeDigest'].some(k => Object.hasOwn(p, k))) throw executionHttpError('execution-invalid', 'selection')
      // Stage the entire chart: a failure in any conversion must not mutate another binding or field.
      const floor = clone(find(id))
      const priorAgents = floor.agents.map(refOf)
      if (floor.workspace === 'pc-control') {
        if (!opts.pcControl || Object.keys(p).some(k => !['agents','confirmNewConversation','expectedConversation'].includes(k)) || !Array.isArray(p.agents) || p.agents.length !== 2 || p.agents.some((raw, i) => {
          if (!isObject(raw) || raw.id !== floor.agents[i]?.id || !['claude','codex'].includes(String(raw.engine))) return true
          const expected = { ...floor.agents[i], engine: raw.engine }
          return JSON.stringify(raw) !== JSON.stringify(expected)
        })) throw Object.assign(apiError(409, 'PC Control slots are immutable except for their engine.'), { code: 'pc-control-immutable' })
      }
      const expected = p.expectedConversation
      if (p.expectedExecution) assertExecutionCAS(p.expectedExecution, snapshotAgentExecution(agentOf(floor, p.expectedExecution.agentId), executionDefaults()))
      if (expected) {
        const a = floor.agents.find(a => a.id === expected.agentId)
        if (!a || engineOf(a.engine, defaultEngine()) !== expected.engine || a.sessionId !== expected.sessionId ||
          (expected.codexThread !== undefined && (a.codexThread ?? null) !== expected.codexThread) ||
          (expected.opencodeSession !== undefined && (a.opencodeSession ?? null) !== expected.opencodeSession)) {
          throw Object.assign(apiError(409, 'This conversation changed after confirmation. Refresh the agent and confirm again.'), { code: 'engine-change-stale' })
        }
      }
      if (p.name !== undefined) {
        if (typeof p.name !== 'string' || !p.name.trim()) throw apiError(400, 'A floor needs a name')
        floor.name = p.name.trim().slice(0, NAME_MAX)
      }
      if (p.globalPrompt !== undefined) {
        if (typeof p.globalPrompt !== 'string') throw apiError(400, 'globalPrompt is text')
        if (p.globalPrompt.length > FLOOR_PREAMBLE_MAX) throw apiError(400, `The preamble is longer than ${FLOOR_PREAMBLE_MAX} characters`)
        floor.globalPrompt = p.globalPrompt
      }
      if (p.codeDir !== undefined) {
        if (p.codeDir !== null && typeof p.codeDir !== 'string') throw apiError(400, 'codeDir is a folder path, or null')
        floor.codeDir = p.codeDir && p.codeDir.trim() ? p.codeDir.trim() : null
      }
      if (p.folderFor !== undefined) {
        const f = p.folderFor
        if (!isObject(f) || typeof f.id !== 'string' || !f.id || (f.dir !== null && typeof f.dir !== 'string')) throw apiError(400, 'folderFor is {id, dir}')
        const folders = { ...floor.folders }
        if (f.dir && f.dir.trim()) folders[f.id] = f.dir.trim()
        else delete folders[f.id]
        floor.folders = folderMap(folders)
      }
      if (p.agents !== undefined) {
        if (!Array.isArray(p.agents)) throw apiError(400, 'agents is a list')
        if (p.agents.length > MAX_AGENTS_PER_FLOOR) throw apiError(400, `At most ${MAX_AGENTS_PER_FLOOR} agents on a floor`)
        const before = new Map(floor.agents.map(a => [a.id, a]))
        // The boss can be removed too: the page marks who takes over (else repairAgents makes
        // it the first agent), and taking the last agent off leaves an empty floor.
        const next = p.agents.map((raw, i) => {
          if (isObject(raw)) {
            if (['execution', 'provider', 'harness', 'transcript', 'executionPrivate', 'stamp', 'fingerprint'].some(k => Object.hasOwn(raw, k))) throw executionHttpError('execution-invalid', 'selection')
            if (raw.opencodeProvider !== undefined && !['', ...OPENCODE_PROVIDERS].includes(String(raw.opencodeProvider))) throw apiError(400, 'OpenCode provider is openai, anthropic or opencode')
            if (raw.opencodeModel !== undefined && !validOpenCodeModel(raw.opencodeModel)) throw apiError(400, 'Invalid OpenCode model')
          }
          const a = hydrateAgent(raw, i)
          // A page cannot forge or remove a managed slot marker.
          const managedSlot = before.get(a.id)?.pcControlSlot
          if (managedSlot) a.pcControlSlot = managedSlot
          else delete a.pcControlSlot
          if (a.opencodeProvider === 'opencode' && a.opencodeModel && !isOpenCodeFreeModel(a.opencodeModel)) throw apiError(400, 'Choose a verified OpenCode free model')
          // The binding is the server's: kept from what was there, never taken from the page.
          a.sessionId = before.get(a.id)?.sessionId ?? null
          // F-064: and so is the PC it lives on.
          a.homePc = before.get(a.id)?.homePc ?? null
          a.homePcName = before.get(a.id)?.homePcName ?? null
          // F-086: nor the job (Orchestrator) the hub gave it.
          a.duty = before.get(a.id)?.duty ?? null
          // The conversation binding is server-owned. F-142 carries it across engines after validation below.
          const had = before.get(a.id)
          if (had) {
            if (isObject(raw) && ((Object.hasOwn(raw, 'executionProfile') && raw.executionProfile !== had.executionProfile)
              || (Object.hasOwn(raw, 'executionRevision') && raw.executionRevision !== had.executionRevision))) throw executionHttpError('execution-capability-required', 'selection')
            if (had.executionProfile !== undefined) a.executionProfile = had.executionProfile
            else delete a.executionProfile
            if (had.executionRevision !== undefined) a.executionRevision = had.executionRevision
            else delete a.executionRevision
            if (had.executionProfile !== undefined && (a.engine !== had.engine || a.opencodeProvider !== had.opencodeProvider)) throw executionHttpError('execution-capability-required', 'selection')
            if (executionIdentityOf(had, { engine: defaultEngine() }).profile === 'codex-in-claude-v1'
              && ['model', 'effort', 'ultracode', 'codexModel', 'codexEffort', 'codexServiceTier', 'opencodeModel'].some(k => a[k as keyof FloorAgent] !== had[k as keyof FloorAgent])) throw executionHttpError('bridge-policy-refused', 'selection')
          } else if (a.executionProfile !== undefined || a.executionRevision !== undefined) throw executionHttpError('execution-capability-required', 'selection')
          a.conversationHistory = clone(had?.conversationHistory ?? [])
          a.opencodeSession = had?.opencodeSession ?? null
          a.codexThread = had?.codexThread ?? null
          if (had && had.sessionId && engineOf(a.engine, defaultEngine()) !== engineOf(had.engine, defaultEngine())) {
            if (p.confirmNewConversation !== true) {
              throw Object.assign(apiError(409, ENGINE_CHANGE_MESSAGE), { code: ENGINE_CHANGE_CODE })
            }
            if (isObject(raw) && raw.sessionId !== undefined && raw.sessionId !== had.sessionId) {
              throw Object.assign(apiError(409, 'This conversation changed after confirmation. Refresh the agent and confirm again.'), { code: 'engine-change-stale' })
            }
            a.sessionId = null
            a.opencodeSession = null
            a.codexThread = null
            a.homePc = null
            a.homePcName = null
          }
          // F-118: nor whose it is or who it is shared with; an agent the chart adds is the editor's.
          const was = before.get(a.id)
          a.owner = was ? (was.owner ?? null) : (as ?? null)
          a.sharedWith = was?.sharedWith ?? []
          // F-316: nor its template (the family it is an instance of): kept from what was there, never taken from the page, so a chart that leaves it out cannot wipe it and one that
          // sends it cannot set it. An agent the chart adds has none.
          if (was?.template) a.template = was.template
          else delete a.template
          return a
        })
        const names = new Set<string>()
        for (const a of next) {
          const n = a.name.trim().toLowerCase()
          if (names.has(n)) throw apiError(400, `Two agents are called "${a.name}"; names are unique on a floor`)
          names.add(n)
        }
        // Conversion has disk side effects, so only run after the whole chart has passed validation.
        const carriedIds = new Set<string>(), carriedNative = new Set<string>()
        for (const a of next) {
          const had = before.get(a.id)
          if (had?.sessionId && engineOf(a.engine, defaultEngine()) !== engineOf(had.engine, defaultEngine())) {
            if (!opts.readOnly) {
              const carried = opts.switchConversation?.(floor, had, engineOf(a.engine, defaultEngine()))
              if (!carried?.sessionId) throw Object.assign(apiError(409, 'History could not be carried over. The current engine and conversation are unchanged.'), { code: 'engine-change-conversion-failed' })
              const to = engineOf(a.engine, defaultEngine())
              const native = to === 'codex' ? carried.codexThread : to === 'opencode' ? carried.opencodeSession : null
              const badNative = to === 'codex' ? !carried.codexThread || !THREAD_ID_RE.test(carried.codexThread) || carried.opencodeSession != null
                : to === 'opencode' ? !carried.opencodeSession || !OPENCODE_SESSION_RE.test(carried.opencodeSession) || carried.codexThread != null
                  : carried.codexThread != null || carried.opencodeSession != null
              if (!SESSION_ID_RE.test(carried.sessionId) || carried.sessionId === had.sessionId || badNative || carriedIds.has(carried.sessionId) || (native && carriedNative.has(native)) ||
                floors.some(f => f.agents.some(old => old.sessionId === carried.sessionId || (carried.codexThread && old.codexThread === carried.codexThread) || (carried.opencodeSession && old.opencodeSession === carried.opencodeSession)))) {
                throw Object.assign(apiError(409, 'Prepared conversation aliases an existing session or has invalid native bindings. The chart is unchanged.'), { code: 'engine-change-conversion-failed' })
              }
              carriedIds.add(carried.sessionId)
              if (native) carriedNative.add(native)
              const archived = clone(had)
              // Conversion runs where the current source actually lives (which can correct an old home mark).
              archived.homePc = carried.homePc ?? archived.homePc
              archived.homePcName = carried.homePcName ?? archived.homePcName
              rememberConversation(archived, engineOf(had.engine, defaultEngine()))
              a.conversationHistory = archived.conversationHistory
              Object.assign(a, { sessionId: carried.sessionId, codexThread: carried.codexThread, opencodeSession: carried.opencodeSession,
                homePc: carried.homePc, homePcName: carried.homePcName })
              rememberConversation(a, engineOf(a.engine, defaultEngine()), had.sessionId)
            }
          }
        }
        floor.agents = floor.workspace === 'pc-control' ? next : repairAgents(next)
        if ([...before.values()].some(a => a.executionProfile === 'codex-in-claude-v1' && !floor.agents.some(n => n.id === a.id))) throw executionHttpError('execution-capability-required', 'selection')
      }
      floor.updatedAt = now()
      const previousFloors = floors
      floors = floors.map(f => f.id === floor.id ? floor : f)
      try { save() } catch (error) { floors = previousFloors; throw error }
      // Only a chart that changes WHICH agents are on the floor is a structural change (a rename or an edited field is not).
      const added = floor.agents.filter(a => !priorAgents.some(p => p.id === a.id)).map(refOf)
      const removed = priorAgents.filter(p => !floor.agents.some(a => a.id === p.id))
      if (added.length || removed.length) report({ kind: 'agents-changed', by: actorOf(as), floor: refOf(floor), added, removed, agents: floor.agents.length })
      return clone(floor)
    },

    remove(id, as, handedTo) {
      assertWritable()
      const f = floors.find(x => x.id === id)
      if (!f) return null
      if (f.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control cannot be removed.'), { code: 'pc-control-immutable' })
      if (f.agents.some(a => a.executionProfile === 'codex-in-claude-v1')) throw executionHttpError('execution-capability-required', 'selection')
      floors = floors.filter(x => x !== f)
      save()
      // A removed floor leaves nothing else behind, so this line keeps who made it, when, and how many agents it held. A floor a member PC hands over to the
      // Server (it drops its own copy once the Server holds it) is told as that, not as a removal.
      if (handedTo) report({ kind: 'floor-handed-over', by: null, heldBy: { id: handedTo.id, name: handedTo.name.slice(0, NAME_MAX) }, floor: refOf(f), agents: f.agents.length })
      else report({ kind: 'floor-removed', by: actorOf(as), floor: refOf(f), agents: f.agents.length, madeBy: actorOf(f.createdBy), madeAt: f.createdAt })
      return clone(f)
    },

    reorder(order) {
      assertWritable()
      if (floors.some(f => f.workspace === 'pc-control')) throw Object.assign(apiError(409, 'PC Control cannot be reordered.'), { code: 'pc-control-immutable' })
      const rank = new Map(order.map((id, i) => [id, i]))
      floors = [...floors].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
      save()
      return clone(floors)
    },

    moveAgent(fromFloorId, agentId, toFloorId, before, as) {
      assertWritable()
      const from = find(fromFloorId)
      const to = find(toFloorId)
      if (from.workspace === 'pc-control' || to.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control slots cannot move.'), { code: 'pc-control-immutable' })
      const agent = agentOf(from, agentId)
      if (agent.executionProfile === 'codex-in-claude-v1' && from !== to) throw executionHttpError('execution-capability-required', 'selection')
      if (to !== from) {
        if (to.agents.length >= MAX_AGENTS_PER_FLOOR) throw apiError(409, `${to.name} already has ${MAX_AGENTS_PER_FLOOR} agents, the most it can`)
        if (!uniqueName(to, agent.name)) throw apiError(409, `There is already an agent called "${agent.name}" on ${to.name}; rename one first`)
      }
      from.agents = from.agents.filter(a => a !== agent)
      if (to !== from) {
        // Its reports stay behind, moving up to its manager there; there, it joins under the boss.
        for (const a of from.agents) if (a.reportsTo === agent.id) a.reportsTo = agent.reportsTo
        const wasBoss = agent.isBoss
        agent.isBoss = to.agents.length === 0
        agent.reportsTo = to.agents.find(a => a.isBoss)?.id ?? null
        if (wasBoss && from.agents.length) {
          const next = from.agents.find(a => a.reportsTo === agent.id || a.reportsTo === null) ?? from.agents[0]
          next.isBoss = true
        }
        from.agents = repairAgents(from.agents)
        from.updatedAt = now()
      }
      const at = before ? to.agents.findIndex(a => a.id === before) : -1
      to.agents.splice(at === -1 ? to.agents.length : at, 0, agent)
      to.agents = repairAgents(to.agents)
      to.updatedAt = now()
      save()
      // A move within one floor is a reorder: neither floor's agents change, so it is not a structural change.
      if (to !== from) report({ kind: 'agent-moved', by: actorOf(as), floor: refOf(from), to: refOf(to), agent: refOf(agent), agents: to.agents.length })
      return { from: clone(from), to: clone(to) }
    },

    addAgent(floorId, req, as, via) {
      assertWritable()
      if (['executionProfile', 'executionRevision', 'execution', 'provider', 'harness', 'transcript'].some(k => Object.hasOwn(req, k))) throw executionHttpError('execution-capability-required', 'selection')
      const floor = find(floorId)
      if (floor.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control has exactly two persistent slots.'), { code: 'pc-control-immutable' })
      if (floor.agents.length >= MAX_AGENTS_PER_FLOOR) throw apiError(409, `This floor already has ${MAX_AGENTS_PER_FLOOR} agents, the most it can`)
      let name = typeof req.name === 'string' ? req.name.trim().slice(0, NAME_MAX) : ''
      if (!name) {
        let n = Math.max(1, floor.agents.length)
        do name = `Agent ${n++}`
        while (!uniqueName(floor, name))
      } else if (!uniqueName(floor, name)) throw apiError(409, `There is already an agent called "${name}" on this floor`)
      const boss = floor.agents.find(a => a.isBoss)
      let reportsTo = boss?.id ?? null
      if (typeof req.reportsTo === 'string' && req.reportsTo.trim()) {
        const want = req.reportsTo.trim().toLowerCase()
        const manager = floor.agents.find(a => a.id === req.reportsTo || a.name.trim().toLowerCase() === want)
        if (!manager) throw apiError(400, `No agent called "${req.reportsTo}" to report to`)
        reportsTo = manager.id
      }
      if (req.model !== undefined && !isModel(req.model)) throw apiError(400, 'model is opus, sonnet or haiku')
      if (req.effort !== undefined && !isEffort(req.effort)) throw apiError(400, 'effort is low, medium, high, xhigh or max')
      if (req.engine !== undefined && !isEngine(req.engine)) throw apiError(400, 'engine is claude, codex, opencode, or "" for the default')
      if (req.opencodeProvider !== undefined && !['', ...OPENCODE_PROVIDERS].includes(req.opencodeProvider)) throw apiError(400, 'OpenCode provider is openai, anthropic or opencode')
      if (req.opencodeProvider === 'opencode' && req.opencodeModel && !isOpenCodeFreeModel(req.opencodeModel)) throw apiError(400, 'Choose a verified OpenCode free model')
      if (req.opencodeModel !== undefined && !validOpenCodeModel(req.opencodeModel)) throw apiError(400, 'Invalid OpenCode model')
      if (req.codexEffort !== undefined && !isCodexEffort(req.codexEffort)) throw apiError(400, 'codexEffort is low, medium, high, xhigh, max, or "" for the one Codex chooses')
      if (req.codexServiceTier !== undefined && !isCodexServiceTier(req.codexServiceTier)) throw apiError(400, 'codexServiceTier is a short name like ultrafast (lower case letters, digits, - or _), or "" for the one Codex chooses')
      const index = floor.agents.length
      // The first agent on an empty floor is its boss, at the boss's desk; the rest go in rows below.
      const desk = index === 0 ? { x: 320, y: 40 } : { x: 80 + ((index - 1) % 4) * 250, y: 240 + Math.floor((index - 1) / 4) * 190 }
      const agent = hydrateAgent(
        {
          name,
          role: req.role ?? '',
          md: typeof req.md === 'string' && req.md.trim() ? req.md : `# ${name}\n\nWhat this agent is for.\n`,
          reportsTo,
          model: req.model ?? '',
          effort: req.effort ?? '',
          engine: req.engine ?? '',
          opencodeProvider: req.opencodeProvider,
          opencodeModel: req.opencodeModel,
          codexModel: req.codexModel ?? '',
          codexEffort: req.codexEffort ?? '',
          codexServiceTier: req.codexServiceTier ?? '',
          owner: as,
          ...desk,
        },
        index,
      )
      floor.agents = repairAgents([...floor.agents, agent])
      floor.updatedAt = now()
      save()
      report({ kind: 'agent-added', by: actorOf(as), ...(via ? { chat: via } : {}), floor: refOf(floor), agent: refOf(agent), agents: floor.agents.length })
      return { floor: clone(floor), agent: clone(agent) }
    },

    copyAgent(toFloorId, req, as, via) {
      assertWritable()
      if (!isObject(req) || !isObject(req.from) || typeof req.from.floorId !== 'string' || !req.from.floorId || typeof req.from.agentId !== 'string' || !req.from.agentId) {
        throw apiError(400, 'Expected {from: {floorId, agentId}, name?, templateName?}')
      }
      if (req.name !== undefined && typeof req.name !== 'string') throw apiError(400, 'name is text')
      if (req.templateName !== undefined && typeof req.templateName !== 'string') throw apiError(400, 'templateName is text')
      const to = find(toFloorId)
      const fromFloor = find(req.from.floorId)
      const src = agentOf(fromFloor, req.from.agentId)
      if (to.workspace === 'pc-control' || fromFloor.workspace === 'pc-control' || src.pcControlSlot) throw Object.assign(apiError(409, 'PC Control has exactly two persistent slots.'), { code: 'pc-control-immutable' })
      if (isPersonAssistant(src)) throw Object.assign(apiError(409, "A person's own Assistant cannot be copied."), { code: 'copy-source-refused' })
      if (src.executionProfile === 'codex-in-claude-v1') throw executionHttpError('execution-capability-required', 'selection')
      if (to.agents.length >= MAX_AGENTS_PER_FLOOR) throw apiError(409, `This floor already has ${MAX_AGENTS_PER_FLOOR} agents, the most it can`)
      let name = typeof req.name === 'string' ? req.name.trim().slice(0, NAME_MAX) : ''
      if (name) {
        if (!uniqueName(to, name)) throw apiError(409, `There is already an agent called "${name}" on this floor`)
      } else {
        const base = src.name.trim().slice(0, NAME_MAX - 8) || 'Agent'
        let n = 2
        do name = `${base} ${n++}`
        while (!uniqueName(to, name))
      }
      // The family: the source's own, or (a source with no template) the one the owner names: the same name always gives the same id, and an id that is in use is joined under its own name.
      let template = src.template
      let stampSource = false
      if (!template) {
        const given = templateName(req.templateName)
        if (!given) throw Object.assign(apiError(409, 'This chat is in no template yet. Say what to call the family it starts.'), { code: 'template-name-required' })
        const id = templateIdOf(given)
        template = floors.flatMap(f => f.agents).find(a => a.template?.id === id)?.template ?? { id, name: given }
        stampSource = true
      }
      const family: AgentTemplate = { id: template.id, name: template.name }
      // Staged on copies of the floors, written once: a failure anywhere leaves the file and the list as they were.
      const toNext = clone(to)
      const fromNext = fromFloor === to ? toNext : clone(fromFloor)
      if (stampSource) {
        const mine = fromNext.agents.find(a => a.id === src.id)
        if (mine) mine.template = { ...family }
        fromNext.updatedAt = now()
      }
      const boss = toNext.agents.find(a => a.isBoss)
      const index = toNext.agents.length
      const desk = index === 0 ? { x: 320, y: 40 } : { x: 80 + ((index - 1) % 4) * 250, y: 240 + Math.floor((index - 1) / 4) * 190 }
      const copy = hydrateAgent(
        {
          name,
          role: src.role,
          md: src.md,
          reportsTo: boss?.id ?? null,
          model: src.model,
          effort: src.effort,
          ultracode: src.ultracode,
          engine: src.engine,
          opencodeProvider: src.opencodeProvider,
          opencodeModel: src.opencodeModel,
          codexModel: src.codexModel,
          codexEffort: src.codexEffort,
          codexServiceTier: src.codexServiceTier,
          skills: src.skills,
          mcpServers: src.mcpServers,
          owner: as ?? null,
          template: family,
          ...desk,
        },
        index,
      )
      toNext.agents = repairAgents([...toNext.agents, copy])
      toNext.updatedAt = now()
      // Agent 14's T2-2: the stamping of the SOURCE is recorded like the owner's own stamping (before the write, so the way back exists first; no copy of floors.json for one chat), and the undo reaches it.
      if (stampSource) journal({ op: 'stamp', by: actorOf(as), floor: refOf(fromFloor), template: family, agents: [src.id], copy: null })
      const previousFloors = floors
      floors = floors.map(f => (f.id === toNext.id ? toNext : f.id === fromNext.id ? fromNext : f))
      try { save() } catch (error) { floors = previousFloors; throw error }
      report({ kind: 'agent-copied', by: actorOf(as), ...(via ? { chat: via } : {}), floor: refOf(toNext), agent: refOf(copy), source: refOf(src), sourceFloor: refOf(fromNext), template: family, agents: toNext.agents.length })
      return { floor: clone(toNext), agent: clone(toNext.agents.find(a => a.id === copy.id) ?? copy), stamped: stampSource }
    },

    stampTemplate(floorId, raw, as) {
      assertWritable()
      const family = cleanTemplate(raw)
      if (!family) throw apiError(400, 'Expected {id, name}: an id (lower case letters, digits and dashes, at most 40) and a name')
      const floor = find(floorId)
      if (floor.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control slots take no template.'), { code: 'pc-control-immutable' })
      const next = clone(floor)
      const stamped: string[] = []
      let skipped = 0
      for (const a of next.agents) {
        if (a.template || a.pcControlSlot || isPersonAssistant(a)) {
          skipped++
          continue
        }
        a.template = { ...family }
        stamped.push(a.id)
      }
      if (!stamped.length) throw Object.assign(apiError(409, 'Every chat on this floor has a template already, or cannot have one: nothing to do.'), { code: 'template-nothing-to-do' })
      // The way back first: the copy of the file, and the record of what is about to be stamped. If either cannot be made, nothing is changed.
      const copy = keepFileCopy()
      journal({ op: 'stamp', by: actorOf(as), floor: refOf(floor), template: family, agents: stamped, copy })
      next.updatedAt = now()
      const previousFloors = floors
      floors = floors.map(f => (f.id === next.id ? next : f))
      try { save() } catch (error) { floors = previousFloors; throw error }
      report({ kind: 'template-stamped', by: actorOf(as), floor: refOf(floor), template: family, count: stamped.length })
      return { floor: clone(next), stamped: stamped.length, skipped, copy }
    },

    unstampTemplate(floorId, templateId, as) {
      assertWritable()
      if (!isTemplateId(templateId)) throw apiError(400, 'Expected {id}: the id of the template')
      const floor = find(floorId)
      const last = lastStamp(floor.id, templateId)
      if (!last) throw Object.assign(apiError(409, 'No stamping of this template on this floor is left to undo.'), { code: 'template-nothing-to-undo' })
      const next = clone(floor)
      let removed = 0
      // Only the chats that stamping gave it, and only while they still have THAT template (one that has been given another since is left as it is).
      for (const a of next.agents) {
        if (last.agents.includes(a.id) && a.template?.id === templateId) {
          delete a.template
          removed++
        }
      }
      const name = last.template.name
      journal({ op: 'unstamp', by: actorOf(as), floor: refOf(floor), template: last.template, agents: next.agents.filter(a => last.agents.includes(a.id) && !a.template).map(a => a.id), undoes: last.id })
      if (removed) {
        next.updatedAt = now()
        const previousFloors = floors
        floors = floors.map(f => (f.id === next.id ? next : f))
        try { save() } catch (error) { floors = previousFloors; throw error }
        report({ kind: 'template-unstamped', by: actorOf(as), floor: refOf(floor), template: { id: templateId, name }, count: removed })
      }
      return { floor: clone(removed ? next : floor), removed }
    },

    shareFloor(floorId, person, can, as, includeOthers = false) {
      assertWritable()
      if (!(SHARE_LEVELS as readonly unknown[]).includes(can)) throw apiError(400, "can is 'view' or 'type'")
      const floor = find(floorId)
      if (floor.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control sharing is managed by the server.'), { code: 'pc-control-immutable' })
      const pid = person.id.toLowerCase()
      const next = clone(floor)
      const shared: ShareFloorAnswer['shared'] = []
      const skipped: ShareFloorAnswer['skipped'] = []
      for (const a of next.agents) {
        const ref = refOf(a)
        if (a.pcControlSlot) skipped.push({ ...ref, why: 'pc-control' })
        else if (isPersonAssistant(a) || isOrchestratorAgent(next.name, a)) skipped.push({ ...ref, why: 'assistant' })
        else if (a.owner?.id.toLowerCase() === pid) skipped.push({ ...ref, why: 'owner' })
        // A chat that a THIRD person owns holds that person's conversation: left unless the first owner ticked the box that includes them (an owner may share any chat, so this is a default, not a rule).
        else if (!includeOthers && a.owner?.id && a.owner.id.toLowerCase() !== (as?.id ?? SBSKRRT_ID).toLowerCase()) skipped.push({ ...ref, why: 'other-owner' })
        else if ((a.sharedWith ?? []).some(s => s.id.toLowerCase() === pid && s.can === can)) skipped.push({ ...ref, why: 'already' })
        // A bulk share never LOWERS anybody: a view asked for a person who can type there is left as it is, and said so (the per-agent door lowers; or unshare, then share).
        else if (can === 'view' && (a.sharedWith ?? []).some(s => s.id.toLowerCase() === pid && s.can === 'type')) skipped.push({ ...ref, why: 'has-type' })
        else {
          const was = (a.sharedWith ?? []).find(s => s.id.toLowerCase() === pid)?.can === 'view' ? ('view' as const) : null
          // MERGE: everybody else's entry is kept as it is, in its place; this person's is put at the end at the new level.
          const raw = [...(a.sharedWith ?? []).filter(s => s.id.toLowerCase() !== pid), { id: pid, username: person.username, name: person.name, can }]
          if (raw.length > LIST_MAX) throw Object.assign(apiError(409, `"${a.name}" is already shared with ${LIST_MAX} people: nothing was changed.`), { code: 'share-floor-full' })
          // The list goes through the same normaliser as every share list (ids and names clipped, one row per person, a level that is view or type): what is written is what a load would read back.
          a.sharedWith = shareList(raw)
          shared.push({ ...ref, was })
        }
      }
      // Nothing to change: nothing is copied, written or recorded.
      if (!shared.length) return { floor: clone(floor), shared, skipped, copy: null }
      // The way back first: if the copy cannot be made, nothing is changed.
      const copy = keepFileCopy('share-floor')
      next.updatedAt = now()
      const previousFloors = floors
      floors = floors.map(f => (f.id === next.id ? next : f))
      try { save() } catch (error) { floors = previousFloors; throw error }
      report({ kind: 'floor-shared', by: actorOf(as), floor: refOf(floor), person: refOf({ id: pid, name: person.name || person.username }), level: can, count: shared.length })
      return { floor: clone(next), shared, skipped, copy }
    },

    unshareFloor(floorId, personId, as) {
      assertWritable()
      const pid = typeof personId === 'string' ? personId.trim().toLowerCase() : ''
      if (!pid) throw apiError(400, 'Expected {id}: the id of the person')
      const floor = find(floorId)
      if (floor.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control sharing is managed by the server.'), { code: 'pc-control-immutable' })
      const next = clone(floor)
      const removed: UnshareFloorAnswer['removed'] = []
      let who = ''
      for (const a of next.agents) {
        const had = (a.sharedWith ?? []).find(s => s.id.toLowerCase() === pid)
        if (!had) continue
        who ||= had.name || had.username
        a.sharedWith = (a.sharedWith ?? []).filter(s => s.id.toLowerCase() !== pid)
        removed.push({ ...refOf(a), was: had.can === 'type' ? 'type' : 'view' })
      }
      if (!removed.length) return { floor: clone(floor), removed, copy: null }
      const copy = keepFileCopy('share-floor')
      next.updatedAt = now()
      const previousFloors = floors
      floors = floors.map(f => (f.id === next.id ? next : f))
      try { save() } catch (error) { floors = previousFloors; throw error }
      report({ kind: 'floor-unshared', by: actorOf(as), floor: refOf(floor), person: refOf({ id: pid, name: who }), count: removed.length })
      return { floor: clone(next), removed, copy }
    },

    setShare(floorId, agentId, list, as) {
      assertWritable()
      const floor = find(floorId)
      if (floor.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control sharing is managed by the server.'), { code: 'pc-control-immutable' })
      const agent = agentOf(floor, agentId)
      agent.sharedWith = shareList(list).filter(x => x.id !== agent.owner?.id)
      floor.updatedAt = now()
      save()
      report({ kind: 'share-changed', by: actorOf(as), floor: refOf(floor), agent: refOf(agent), sharedWith: (agent.sharedWith ?? []).map(s => ({ id: s.id, can: s.can })) })
      return clone(floor)
    },

    adopt(raw, from) {
      assertWritable()
      const f = hydrateFloor(raw)
      if (!f) throw apiError(400, 'Not a floor')
      if (f.agents.some(a => a.executionProfile === 'codex-in-claude-v1')) throw executionHttpError('execution-capability-required', 'selection')
      if (f.workspace === 'pc-control' || floors.some(x => x.id === f.id && x.workspace === 'pc-control')) throw Object.assign(apiError(409, 'PC Control cannot be adopted.'), { code: 'pc-control-immutable' })
      const have = floors.find(x => x.id === f.id)
      if (have) return { floor: clone(have), created: false, renamedFrom: null }
      for (const a of f.agents) {
        a.duty = null
        // F-316: a template is the key into a notebook of THIS hub: a member PC's word never puts a chat into one.
        delete a.template
        a.homePc = a.sessionId ? from.id : null
        a.homePcName = a.sessionId ? from.name.slice(0, NAME_MAX) : null
      }
      // F-127: the member's word about WHO made, owns or was shared the floor is kept only for people this hub already lists (opts.adoptTrust). The people it
      // lists are its administrators and everyone on one of its OWN floors (read before this floor is added): they are floor-holders already, so an adopted
      // floor cannot make a new one. Any other maker or chat owner is put back as the hub's owner; any other sharee is dropped (a share cannot be made to the owner).
      const restamped: AdoptRestamped = { makers: 0, owners: 0, sharees: 0 }
      const trust = opts.adoptTrust?.()
      if (trust) {
        const known = new Set<string>([trust.owner.id, ...trust.admins])
        for (const x of floors) {
          if (x.createdBy) known.add(x.createdBy.id)
          for (const a of x.agents) {
            if (a.owner) known.add(a.owner.id)
            for (const s of a.sharedWith ?? []) known.add(s.id)
          }
        }
        const listed = (id: string) => known.has(id) || trust.allowed?.(id) === true
        if (f.createdBy && !listed(f.createdBy.id)) {
          f.createdBy = { ...trust.owner }
          restamped.makers++
        }
        for (const a of f.agents) {
          if (a.owner && !listed(a.owner.id)) {
            a.owner = { ...trust.owner }
            restamped.owners++
          }
          const kept = (a.sharedWith ?? []).filter(s => listed(s.id))
          restamped.sharees += (a.sharedWith ?? []).length - kept.length
          a.sharedWith = kept
        }
      }
      const clash = (name: string) => floors.some(x => x.name.trim().toLowerCase() === name.trim().toLowerCase())
      let renamedFrom: string | null = null
      if (clash(f.name)) {
        renamedFrom = f.name
        const base = `${f.name} (${from.name})`.slice(0, NAME_MAX)
        let name = base
        for (let i = 2; clash(name); i++) name = `${base.slice(0, NAME_MAX - 4)} ${i}`
        f.name = name
      }
      f.updatedAt = now()
      floors = [f, ...floors]
      save()
      // `madeBy` is who the floor says made it AFTER the trust check (a maker the hub does not list is already the hub's owner here); `restamped` says how many
      // people were put back or dropped on the way in (absent: this store does not check, so nothing was).
      report({
        kind: 'floor-adopted',
        by: null,
        pc: { id: from.id, name: from.name.slice(0, NAME_MAX) },
        floor: refOf(f),
        agents: f.agents.length,
        madeBy: actorOf(f.createdBy),
        madeAt: f.createdAt,
        ...(trust ? { restamped: { ...restamped } } : {}),
      })
      return { floor: clone(f), created: true, renamedFrom, ...(trust ? { restamped } : {}) }
    },

    assignUnowned(owner) {
      assertWritable()
      let n = 0
      for (const f of floors) {
        if (!f.createdBy) {
          f.createdBy = { ...owner }
          n++
        }
        for (const a of f.agents) {
          if (!a.owner) {
            a.owner = { ...owner }
            n++
          }
        }
      }
      if (n) {
        save()
        // The Server's own start-up migration: nobody did this, so the line names NOBODY. `owner` is who RECEIVED the rows, not who acted: naming them would tell that person
        // they did something they did not do (Agent 6's review, 18 Nov; pinned by the store test, which says why).
        report({ kind: 'owners-assigned', by: null, count: n })
      }
      return n
    },

    bindSession(floorId, agentId, sessionId) {
      assertWritable()
      const floor = find(floorId)
      const agent = agentOf(floor, agentId)
      requireLegacyExecution(agent, { engine: defaultEngine() })
      if (sessionId) for (const f of floors) for (const a of f.agents) if (a.sessionId === sessionId) requireLegacyExecution(a, { engine: defaultEngine() })
      if (sessionId && floors.some(f => f.agents.some(a => a.id !== agentId && a.pcControlSlot && (a.sessionId === sessionId || a.conversationHistory?.some(h => h.sessionId === sessionId || h.codexThread === sessionId || h.opencodeSession === sessionId))))) throw Object.assign(apiError(409, 'A PC Control conversation cannot be reassigned.'), { code: 'pc-control-immutable' })
      if (sessionId !== null && !SESSION_ID_RE.test(sessionId)) throw apiError(400, 'Not a chat id')
      if (sessionId !== null) {
        // One chat, one agent: taking it from whoever had it.
        for (const f of floors) for (const a of f.agents) if (a.sessionId === sessionId && a !== agent) a.sessionId = null
      }
      // A different chat starts without a home: the PC that starts it becomes it (F-064).
      if (agent.sessionId !== sessionId) {
        rememberConversation(agent, engineOf(agent.engine, defaultEngine()))
        agent.homePc = floor.workspace === 'pc-control' ? floor.targetPcId ?? null : null
        agent.homePcName = floor.workspace === 'pc-control' ? floor.name : null
        agent.opencodeSession = null
        agent.codexThread = null
      }
      agent.sessionId = sessionId
      rememberConversation(agent, engineOf(agent.engine, defaultEngine()))
      floor.updatedAt = now()
      save()
      return clone(floor)
    },

    setOpenCodeSession(floorId, agentId, native) {
      assertWritable()
      if (native !== null && !OPENCODE_SESSION_RE.test(native)) throw apiError(400, 'Invalid OpenCode session id')
      const floor = find(floorId), agent = agentOf(floor, agentId)
      requireLegacyExecution(agent, { engine: defaultEngine() })
      agent.opencodeSession = native
      rememberConversation(agent, engineOf(agent.engine, defaultEngine()))
      floor.updatedAt = now(); save(); return clone(floor)
    },

    setCodexThread(floorId, agentId, thread) {
      assertWritable()
      const current = find(floorId)
      const previous = agentOf(current, agentId)
      requireLegacyExecution(previous, { engine: defaultEngine() })
      if (thread !== null && !THREAD_ID_RE.test(thread)) throw apiError(400, 'Not a Codex conversation id')
      const next = thread === null ? null : thread.toLowerCase()
      assertCodexThreadAvailable(floors, floorId, agentId, next)
      opts.validateCodexThread?.(floorId, agentId, next)
      if ((previous.codexThread ?? null) !== next) {
        const before = floors
        const bytes = !opts.readOnly && existsSync(file) ? readFileSync(file) : null
        floors = clone(floors)
        const floor = find(floorId), agent = agentOf(floor, agentId)
        agent.codexThread = next
        rememberConversation(agent, engineOf(agent.engine, defaultEngine()))
        floor.updatedAt = now()
        try { save() } catch (error) {
          floors = before
          if (!opts.readOnly) {
            if (bytes !== null && (!existsSync(file) || !readFileSync(file).equals(bytes))) {
              const tmp = `${file}.native-rollback-${randomUUID()}.tmp`
              writeFileSync(tmp, bytes); renameSync(tmp, file)
            } else if (bytes === null && existsSync(file)) unlinkSync(file)
          }
          throw error
        }
      }
      return clone(find(floorId))
    },

    setPersonAssistantDuty(floorId, agentId, as) {
      assertWritable()
      const floor = find(floorId)
      const agent = agentOf(floor, agentId)
      if (!agent.owner?.id) throw apiError(409, 'Only a person\'s own Assistant takes this duty.')
      if (agent.duty === 'person-assistant') return clone(floor)
      agent.duty = 'person-assistant'
      floor.updatedAt = now()
      save()
      report({ kind: 'assistant-made', by: actorOf(as), floor: refOf(floor), agent: refOf(agent) })
      return clone(floor)
    },

    renameAgent(floorId, agentId, name) {
      assertWritable()
      const floor = find(floorId)
      if (floor.workspace === 'pc-control') throw Object.assign(apiError(409, 'PC Control has exactly two persistent slots; they keep their names.'), { code: 'pc-control-immutable' })
      const agent = agentOf(floor, agentId)
      const checked = checkAgentName(name)
      if (!checked.ok) throw apiError(400, checked.why)
      if (checked.name === agent.name) return clone(floor)
      if (!uniqueName(floor, checked.name, agent.id)) throw apiError(409, `There is already an agent called "${checked.name}" on ${floor.name}`)
      agent.name = checked.name
      floor.updatedAt = now()
      save()
      return clone(floor)
    },

    setHome(floorId, agentId, home) {
      assertWritable()
      const floor = find(floorId)
      if (floor.workspace === 'pc-control' && home?.id !== floor.targetPcId) throw Object.assign(apiError(409, 'This chat is pinned to its PC.'), { code: 'pc-control-wrong-device' })
      const agent = agentOf(floor, agentId)
      requireLegacyExecution(agent, { engine: defaultEngine() })
      const id = home?.id.trim().slice(0, 64) || null
      const name = id ? home!.name.trim().slice(0, NAME_MAX) || id : null
      if (agent.homePc === id && agent.homePcName === name) return clone(floor)
      // F-444 (Shubham: "agent number plus the name of the machine ahead of it ... Keep it like that"): a name of exactly the shape "<old machine> Agent <n>" follows the chat to its new
      // machine. Any other name is left as it is, and so is a name whose new form another agent of the floor already has (the move itself is never refused for that: the
      // chat may already be running there; agent_set_home checks the clash BEFORE it moves anything).
      const followed = id && name ? renamedForHome(agent.name, agent.homePcName, name) : null
      if (followed && uniqueName(floor, followed, agent.id)) agent.name = followed
      else if (followed) {
        // Agent 6's read (6 Dec 2026): the move goes on, so say in the log why the name did not follow, or "Server Agent 2" on the Laptop stays a puzzle.
        try { opts.note?.(`F-444: ${agent.name} on ${floor.name} keeps its name when its home moves to ${name}: another agent of the floor is already called "${followed}" (the home was moved)`) } catch { /* the change goes on */ }
      }
      agent.homePc = id
      agent.homePcName = name
      rememberConversation(agent, engineOf(agent.engine, defaultEngine()))
      floor.updatedAt = now()
      save()
      return clone(floor)
    },

    bySession(sessionId) {
      if (quarantinedSessions.has(sessionId)) throw executionHttpError('execution-invalid', 'runtime')
      for (const floor of floors) {
        const agent = floor.agents.find(a => a.sessionId === sessionId)
        if (agent) return { floor: clone(floor), agent: clone(agent) }
      }
      return null
    },

    bySessionRef(sessionId) {
      if (quarantinedSessions.has(sessionId)) throw executionHttpError('execution-invalid', 'runtime')
      for (const floor of floors) {
        const agent = floor.agents.find(a => a.sessionId === sessionId)
        if (agent) return { floor, agent }
      }
      return null
    },

    loadStatus: () => ({ ...loadFacts, quarantinedFloors: [...quarantined], quarantinedSessions: [...quarantinedSessions] }),
  }
  return withRevision(store)
}
