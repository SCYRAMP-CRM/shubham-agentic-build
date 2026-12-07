import { apiError, type MountRequest } from '../api.ts'
import { LINK_ID_RE } from '../../shared/goal-floors.ts'
import { MAX_QUEUE_ADD, QUEUE_ID_RE, QUEUE_WORDS, type QueueItem, type QueueWire } from '../../shared/prompt-queue.ts'
import type { Logger } from '../log.ts'
import { QueueError, type PromptQueueStore } from './prompt-queue.ts'

// F-457 slice 2: the human-only routes of a person's QUEUE of prompts (list, add, edit a row, delete, his order, send). ONE list per person (the first owner), the same from any floor, so no route is floor-scoped. In this order and every step
// BEFORE the queue file is read or written: a chat's key and every non-person are refused (humanOnly), every administrator who is not the first owner by id (firstOwnerOnly), a row id that is not a row id (404), a body with anything else in it (400).
// Agents have NO route here and no tool: a queued prompt is his own, so an agent cannot create, read, edit, order, send or delete one (the chat's tool list is pinned by a test). Nothing is logged but a count.
//
// SEND is a normal typed send to the chosen chat, done by the hub (so there is one thing to trust, and a member PC's page has nothing to orchestrate): the same function as the chat box's own /say, with the row's id as the message id (so the
// delivery is idempotent: asked twice it is one message). The prompt lands in Executed on THAT floor with its thread; the row leaves the queue only when the send worked. Everything about the chat is asked again AT SEND, not only when it was
// chosen: the chat must still be there, on that floor, for him to type into (access.mayType), and not a person's own Assistant or the Orchestrator (those are not recorded as prompts, so a send there would drop the row without it ever
// appearing in Executed). A failed send keeps the row and writes why on it; a send that may still complete ("not confirmed") keeps it too, and says to look in the chat first.

export interface QueueTargetChat {
  id: string
  name: string
  role: string
}
export interface QueueTargetFloor {
  id: string
  name: string
  chats: QueueTargetChat[]
}

/** What the routes need from the hub (all injected: this module opens no file but the queue's, and runs no chat code of its own). */
export interface PromptQueueDeps {
  store: PromptQueueStore
  log?: Pick<Logger, 'info' | 'warn'>
  /** humanOnly + firstOwnerOnly for this request: the signed-in first owner's person id, or a thrown 403. */
  person(r: MountRequest): string
  /** The floors and the chats of each that this person may type into (access.mayType), without a person's own Assistant or the Orchestrator. */
  targets(r: MountRequest): QueueTargetFloor[]
  /** The place is right NOW (floor there, chat on that floor, typing allowed, not an Assistant/Orchestrator chat), or a thrown 404 / 403 with plain words. */
  place(r: MountRequest, floorId: string, agentId: string): void
  /** The chat box's own typed send: the same checks, the prompt recorded as Executed, the delivery. Resolves when the chat took it; throws the send's own error. */
  send(r: MountRequest, floorId: string, agentId: string, text: string, messageId: string): Promise<unknown>
  /** True when the prompts list already shows a send with this message id to this chat that reached it (so a retry after a half-finished send sends nothing). */
  reached(floorId: string, agentId: string, personId: string, messageId: string): boolean
}

export interface PromptQueueRoutes {
  list(r: MountRequest): QueueWire & { floors: QueueTargetFloor[] }
  add(r: MountRequest): { added: QueueItem[] } & QueueWire
  edit(r: MountRequest, id: string): { item: QueueItem }
  remove(r: MountRequest, id: string): { ok: true }
  order(r: MountRequest): QueueWire
  send(r: MountRequest, id: string): Promise<{ ok: true; already?: true; kept?: true }>
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const fail = (status: number, words: string, code: string) => Object.assign(apiError(status, words), { code })

/** Why a send did not finish, in one plain sentence for the row (the send's own words when it has them). */
export function sendFailure(e: unknown): { code: string; words: string } {
  const code = isObject(e) && typeof e.code === 'string' && e.code ? e.code : isObject(e) && typeof e.status === 'number' ? `http-${e.status}` : 'failed'
  if (code === 'delivery-pending' || code === 'delivery-unconfirmed') return { code, words: 'It may have reached the chat: look in the chat before you send it again.' }
  const words = isObject(e) && typeof e.message === 'string' ? e.message.replace(/\s+/g, ' ').trim() : ''
  return { code, words: words || 'It was not sent.' }
}

export function createPromptQueueRoutes(d: PromptQueueDeps): PromptQueueRoutes {
  /** The row ids being sent this moment: a second tap while one is under way is refused, whatever the send itself would do. */
  const sending = new Set<string>()

  const which = (index: number | undefined, words: string) => (index === undefined ? words : `Prompt ${index + 1}: ${words}`)
  const failed = (e: unknown): never => {
    if (e instanceof QueueError) {
      switch (e.kind) {
        case 'unreadable': throw fail(503, QUEUE_WORDS.unreadable, 'queue-read')
        case 'none': throw fail(404, QUEUE_WORDS.missing, 'queue-missing')
        // which pasted text it was goes into the words (the page shows the words), and as `index` (from 0) for a caller that reads it
        case 'empty': throw Object.assign(fail(400, which(e.index, QUEUE_WORDS.noText), 'queue-empty'), e.index !== undefined ? { index: e.index } : {})
        case 'long': throw Object.assign(fail(400, which(e.index, QUEUE_WORDS.tooLong), 'queue-too-long'), e.index !== undefined ? { index: e.index } : {})
        case 'full': throw fail(409, QUEUE_WORDS.full, 'queue-full')
        case 'bad': case 'people': throw fail(400, QUEUE_WORDS.request, 'queue-request')
        default: throw fail(503, QUEUE_WORDS.write, 'queue-write')
      }
    }
    throw e
  }
  const idOk = (id: string) => {
    if (!QUEUE_ID_RE.test(id)) throw fail(404, QUEUE_WORDS.missing, 'queue-missing')
  }
  /** A body that is an object with exactly the keys allowed (any subset), else 400. */
  const body = (r: MountRequest, allowed: readonly string[], required: readonly string[] = []): Record<string, unknown> => {
    const b = r.body
    if (!isObject(b)) throw fail(400, QUEUE_WORDS.request, 'queue-request')
    const keys = Object.keys(b)
    if (keys.length === 0 || keys.some(k => !allowed.includes(k)) || required.some(k => !keys.includes(k))) throw fail(400, QUEUE_WORDS.request, 'queue-request')
    return b
  }
  const noBody = (r: MountRequest) => {
    if (r.body !== undefined && r.body !== null && !(isObject(r.body) && Object.keys(r.body).length === 0)) throw fail(400, QUEUE_WORDS.request, 'queue-request')
  }

  return {
    list(r) {
      const person = d.person(r)
      noBody(r)
      try {
        return { ...d.store.list(person), floors: d.targets(r) }
      } catch (e) {
        return failed(e)
      }
    },
    add(r) {
      const person = d.person(r)
      const b = body(r, ['texts'], ['texts'])
      if (!Array.isArray(b.texts) || b.texts.length === 0 || b.texts.length > MAX_QUEUE_ADD) throw fail(400, QUEUE_WORDS.request, 'queue-request')
      try {
        const added = d.store.add(person, b.texts)
        d.log?.info(`prompt queue: ${added.length} added`)
        return { added, ...d.store.list(person) }
      } catch (e) {
        return failed(e)
      }
    },
    edit(r, id) {
      const person = d.person(r)
      idOk(id)
      const b = body(r, ['text', 'floorId', 'agentId'])
      for (const k of ['floorId', 'agentId'] as const) if (b[k] !== undefined && b[k] !== null && (typeof b[k] !== 'string' || !LINK_ID_RE.test(b[k] as string))) throw fail(400, QUEUE_WORDS.request, 'queue-request')
      if (b.text !== undefined && typeof b.text !== 'string') throw fail(400, QUEUE_WORDS.request, 'queue-request')
      const floorId = b.floorId as string | null | undefined
      const agentId = b.agentId as string | null | undefined
      try {
        // a place is checked when it is CHOSEN (the floor and chat exist, he may type there) and again at send; clearing one needs no check
        const now = d.store.get(person, id)
        if (!now) throw new QueueError('none')
        const toFloor = floorId !== undefined ? floorId : now.floorId
        if (agentId) {
          if (!toFloor) throw fail(400, QUEUE_WORDS.request, 'queue-request')
          d.place(r, toFloor, agentId)
        } else if (floorId && floorId !== now.floorId) {
          // a floor alone: it must be a floor he can see (one with at least one chat he may type into)
          if (!d.targets(r).some(f => f.id === floorId)) throw fail(404, 'No such floor, or no chat of it that you may type into.', 'queue-target-gone')
        }
        const item = d.store.edit(person, id, { ...(b.text !== undefined ? { text: b.text } : {}), ...(floorId !== undefined ? { floorId } : {}), ...(agentId !== undefined ? { agentId } : {}) })
        return { item }
      } catch (e) {
        return failed(e)
      }
    },
    remove(r, id) {
      const person = d.person(r)
      idOk(id)
      noBody(r)
      try {
        d.store.remove(person, id)
        return { ok: true }
      } catch (e) {
        return failed(e)
      }
    },
    order(r) {
      const person = d.person(r)
      const b = body(r, ['ids'], ['ids'])
      if (!Array.isArray(b.ids) || b.ids.length > MAX_QUEUE_ADD) throw fail(400, QUEUE_WORDS.request, 'queue-request')
      try {
        d.store.order(person, b.ids)
        return d.store.list(person)
      } catch (e) {
        return failed(e)
      }
    },
    async send(r, id) {
      const person = d.person(r)
      idOk(id)
      noBody(r)
      let item: QueueItem | null
      try {
        item = d.store.get(person, id)
      } catch (e) {
        return failed(e)
      }
      if (!item) throw fail(404, QUEUE_WORDS.missing, 'queue-missing')
      if (!item.floorId) throw fail(409, QUEUE_WORDS.noTarget, 'queue-no-target')
      if (!item.agentId) throw fail(409, QUEUE_WORDS.noChat, 'queue-no-target')
      if (sending.has(id)) throw fail(429, QUEUE_WORDS.busy, 'queue-busy')
      sending.add(id)
      try {
        const { floorId, agentId, text } = item
        const keep = (e: unknown): never => {
          d.store.fail(person, id, sendFailure(e))
          throw e
        }
        // the place is judged again NOW: a chat removed, moved to another floor, or a typing right taken away since he chose it
        try {
          d.place(r, floorId, agentId)
        } catch (e) {
          return keep(e)
        }
        // a send that already reached its chat (it worked, the queue write after it did not): nothing is sent again, the row goes
        if (d.reached(floorId, agentId, person, id)) {
          try {
            d.store.remove(person, id)
          } catch {
            // the row stays; the next tap finds the same answer
          }
          d.log?.info('prompt queue: a row had already been sent; taken off')
          return { ok: true, already: true }
        }
        try {
          await d.send(r, floorId, agentId, text, id)
        } catch (e) {
          return keep(e)
        }
        try {
          d.store.remove(person, id)
        } catch {
          // it WAS sent (the prompt is in Executed): the row staying is a write failure, never a lost send; the next tap sends nothing (reached)
          d.log?.warn('prompt queue: a row was sent but could not be taken off the queue')
          return { ok: true, kept: true }
        }
        d.log?.info('prompt queue: a row was sent')
        return { ok: true }
      } finally {
        sending.delete(id)
      }
    },
  }
}
