import { NOTE_ID_RE } from '../../shared/floor-notes.ts'
import type { Caller } from '../auth/types.ts'
import { LINK_ID_RE } from '../../shared/goal-floors.ts'
import { PROMPT_ID_RE } from '../../shared/prompts.ts'

// F-447 on a member PC (Agent 9, 7 Dec 2026: Floor notes (F-447) answered 401 on a member PC, found by a test; the hub is the Server and the Z800's page is a member): the routes a MEMBER PC may pass to the hub AS A SIGNED-IN PERSON'S OWN PAGE (the four Floor notes routes, and the three reads of the goals curtain).
// A member passes a route it does not run itself to the hub with the person its page signed in as (`by`) and NO headers, so the hub's humanOnly(), which reads the CRM session from the request headers, could never see a session
// there and refused every such route. The fix is narrow and made in two places that both ask THIS list: the member (toHub) checks its page's own CRM session first (requireCrmHuman: a chat's key, or a page nobody signed in on, passes
// nothing on) and adds `human: true` to the frame; the hub (fromMember) honours that mark only for a route of this list (the exact method and the exact path), only from a member link that is paired (team.member, as the human-input
// grants are), and only with a `by` person. The person must STILL be the first owner: every handler of a listed route asks firstOwnerOnly itself (a test pins that). Every other route stays as it was: approvals, Send as me and
// the automatic update are still refused from a member ("Sign in on the Server page"), and so is a frame that carries the mark for any other route.
// NO PREFIX, NO PATTERN: each row is one method and a path read segment by segment, an id only in the shape its own route takes. A route is added with its own test, never by a looser match.

const SAFE_ID = (id: string | undefined): id is string => id !== undefined && id !== '.' && id !== '..' && LINK_ID_RE.test(id)

/** Does this method and path (as the member's page asked it, without the query) belong to the list? */
export function memberHumanRoute(method: unknown, rest: unknown): boolean {
  if (typeof method !== 'string' || typeof rest !== 'string' || rest.length > 300) return false
  const seg = rest.split('/')
  if (seg[0] !== '') return false
  // F-447: a floor's notes: list and add (/floors/<floor>/floor-notes), edit and delete (/floors/<floor>/floor-notes/<note>).
  if (seg.length === 4 && seg[1] === 'floors' && SAFE_ID(seg[2]) && seg[3] === 'floor-notes') return method === 'GET' || method === 'POST'
  if (seg.length === 5 && seg[1] === 'floors' && SAFE_ID(seg[2]) && seg[3] === 'floor-notes' && NOTE_ID_RE.test(seg[4]!)) return method === 'PATCH' || method === 'DELETE'
  // F-453: a floor's prompts: the list (GET /floors/<floor>/prompts) and what only a person does with one (POST /floors/<floor>/prompts/<id>/done or /reopen, DELETE /floors/<floor>/prompts/<id>, and the import: POST /floors/<floor>/prompts/import-preview then /import).
  if (seg[1] === 'floors' && SAFE_ID(seg[2]) && seg[3] === 'prompts') {
    if (seg.length === 4) return method === 'GET'
    if (seg.length === 5 && (seg[4] === 'import-preview' || seg[4] === 'import')) return method === 'POST'
    if (seg.length === 5 && PROMPT_ID_RE.test(seg[4]!)) return method === 'DELETE'
    return seg.length === 6 && PROMPT_ID_RE.test(seg[4]!) && (seg[5] === 'done' || seg[5] === 'reopen') && method === 'POST'
  }
  // The three READS the goals curtain makes (GET only: which goals this app's chats made, what the agents reported on a floor's goals, and the one chat setting its page shows). Each handler asks humanOnly and firstOwnerOnly.
  if (method !== 'GET') return false
  if (seg.length === 2 && (seg[1] === 'goal-floors' || seg[1] === 'chat-settings')) return true
  return seg.length === 4 && seg[1] === 'floors' && SAFE_ID(seg[2]) && seg[3] === 'goal-progress'
}

/**
 * Is this caller one a member's frame was honoured for? Only a caller that is in the hub's set AND carries a PERSON: the set is filled in one place (fromMember) and only with a person, but the open app's caller is one object shared by
 * everything, so if it ever got into the set every human-only route would be open to it for as long as the hub runs. The person is asked again here so that cannot happen, whatever is added to the set later.
 */
export function markedHuman(marked: WeakSet<object>, caller: Caller | undefined): caller is Caller {
  return caller !== undefined && caller.person !== null && caller.person !== undefined && marked.has(caller)
}

/**
 * F-453: the two routes where a PERSON's send enters the app from a member PC's page (a typed send, and the old direct send): POST /floors/<floor>/agents/<agent>/say and .../say-direct. Unlike the list above, these routes do not NEED a signed-in
 * person (a chat acting for its owner may call them too and they run as ever); the mark only lets the hub tell the two apart so a PROMPT is recorded for the first and never for the second. Honoured under the same three conditions as the list
 * (a paired member link, a `by` person, this exact method and path), and kept in its own set at the hub: it never makes a request "human" for humanOnly().
 */
export function memberSenderRoute(method: unknown, rest: unknown): boolean {
  if (method !== 'POST' || typeof rest !== 'string' || rest.length > 300) return false
  const seg = rest.split('/')
  return seg.length === 6 && seg[0] === '' && seg[1] === 'floors' && SAFE_ID(seg[2]) && seg[3] === 'agents' && SAFE_ID(seg[4]) && (seg[5] === 'say' || seg[5] === 'say-direct')
}
