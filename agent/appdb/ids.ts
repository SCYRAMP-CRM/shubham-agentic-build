// TRIAD step 1: the typed permanent ids, as the app sees them. The database holds the same rules as column types (migrations/0001_foundation.sql: agent_id, chat_id, turn_id, mem_id, rec_id, human_id,
// crm_id, typed_id ...); a test holds the two together (appdb-sql.test.ts). An id is "<kind>:<text>", the text letters, digits, dot, dash and underscore, at most 128 characters.

const TEXT = '[A-Za-z0-9][A-Za-z0-9._-]{0,127}'

export type AgentId = `agent:${string}`
export type TemplateId = `template:${string}`
export type ChatId = `chat:${string}`
export type TurnId = `turn:${string}`
export type MemId = `mem:${string}`
export type RecId = `rec:${string}`
/** A CRM user: human:<the CRM user's id>. */
export type HumanId = `human:${string}`
/** A row of the CRM, named and never copied: crm:<table>:<id>. */
export type CrmId = `crm:${string}:${string}`
export type TypedId = AgentId | TemplateId | ChatId | TurnId | MemId | RecId | HumanId | CrmId

/** Whose memory a row belongs to. */
export type MemoryOwnerId = AgentId | TemplateId | HumanId

export const ID_KINDS = ['agent', 'template', 'chat', 'turn', 'mem', 'rec', 'human'] as const
export type IdKind = (typeof ID_KINDS)[number]

const PATTERNS: Record<IdKind, RegExp> = {
  agent: new RegExp(`^agent:${TEXT}$`),
  // A template's id is the F-316 id (lower case letters, digits, dashes, at most 40).
  template: /^template:[a-z0-9][a-z0-9-]{0,39}$/,
  chat: new RegExp(`^chat:${TEXT}$`),
  turn: new RegExp(`^turn:${TEXT}$`),
  mem: new RegExp(`^mem:${TEXT}$`),
  rec: new RegExp(`^rec:${TEXT}$`),
  human: new RegExp(`^human:${TEXT}$`),
}
const CRM = new RegExp(`^crm:[a-z][a-z0-9_]{0,39}:${TEXT}$`)

export const isAgentId = (v: unknown): v is AgentId => typeof v === 'string' && PATTERNS.agent.test(v)
export const isTemplateId = (v: unknown): v is TemplateId => typeof v === 'string' && PATTERNS.template.test(v)
export const isChatId = (v: unknown): v is ChatId => typeof v === 'string' && PATTERNS.chat.test(v)
export const isTurnId = (v: unknown): v is TurnId => typeof v === 'string' && PATTERNS.turn.test(v)
export const isMemId = (v: unknown): v is MemId => typeof v === 'string' && PATTERNS.mem.test(v)
export const isRecId = (v: unknown): v is RecId => typeof v === 'string' && PATTERNS.rec.test(v)
export const isHumanId = (v: unknown): v is HumanId => typeof v === 'string' && PATTERNS.human.test(v)
export const isCrmId = (v: unknown): v is CrmId => typeof v === 'string' && CRM.test(v)
export const isTypedId = (v: unknown): v is TypedId => isCrmId(v) || (typeof v === 'string' && ID_KINDS.some(k => PATTERNS[k].test(v)))
export const isMemoryOwnerId = (v: unknown): v is MemoryOwnerId => isAgentId(v) || isTemplateId(v) || isHumanId(v)
export const isActorId = (v: unknown): v is AgentId | HumanId => isAgentId(v) || isHumanId(v)

/** The kind of a typed id ('crm' for a CRM row), or null when it is not one. */
export function kindOf(v: unknown): IdKind | 'crm' | null {
  if (typeof v !== 'string') return null
  if (isCrmId(v)) return 'crm'
  return ID_KINDS.find(k => PATTERNS[k].test(v)) ?? null
}
