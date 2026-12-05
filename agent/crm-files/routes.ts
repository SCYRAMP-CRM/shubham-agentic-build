import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import type { ApiMount } from '../api.ts'
import { SBSKRRT_ID } from '../../shared/auth.ts'
import { requireCrmHuman } from '../agentic/human-session.ts'
import type { Auth } from '../auth/index.ts'
import type { Caller } from '../auth/types.ts'
import { CRM_DRIVER_CHOICES, CRM_FILES_BASE, CRM_FILES_REASONS, CRM_REVEALS, CRM_USERS_FILES, type CrmUsersFiles, type CrmUsersSettings, type CrmFilesErrorCode, type CrmRemovedProject, type CrmSpool, type CrmUploadSettingsChange, type CrmUploadStart } from '../../shared/crm-files.ts'
import { emptySyncView } from '../../shared/crm-sync.ts'
import { CrmFilesError, type CrmFilesService } from './service.ts'
import type { CrmUploads } from './uploads.ts'
import type { LocalSync } from './local-sync.ts'
import type { SyncLog } from './sync-log.ts'
import type { CloudControl } from './cloud-folder/control.ts'

// F-126: the CRM files routes for the page, mounted at /agent-api/agentic/crm-files (shared/crm-files.ts says what each one takes and gives).
// Every route is a "raw" one so the errors carry their `code` and bytes are streamed, never held whole. The guard (x-sad-token, no foreign Origin) is api.ts's, before any of this runs.
// There is NO delete: a DELETE on any path is refused with 405 'nodelete'.

export const CRM_FILES_PREFIX = CRM_FILES_BASE
const MAX_JSON = 64 * 1024

function send(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' })
  res.end(body)
}

function fail(res: ServerResponse, e: unknown) {
  if (res.headersSent) return void res.destroy()
  // od0b1: a refusal of an upload part carries the upload as it is, so the page goes on from where the agent is.
  const upload = (e as { upload?: unknown })?.upload
  if (e instanceof CrmFilesError) return send(res, e.status, { error: e.message, code: e.code, ...(upload ? { upload } : {}) })
  const status = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : 500
  const code: CrmFilesErrorCode = status === 404 ? 'notfound' : 'failed'
  send(res, status, { error: e instanceof Error ? e.message : String(e), code })
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > MAX_JSON) throw new CrmFilesError(413, 'toolarge', 'That request is too large.')
    chunks.push(c as Buffer)
  }
  if (!chunks.length) return {}
  try {
    const j: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof j === 'object' && j !== null && !Array.isArray(j)) return j as Record<string, unknown>
  } catch {
    // falls to the error
  }
  throw new CrmFilesError(400, 'failed', 'That request is not JSON.')
}

const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !v) throw new CrmFilesError(400, 'failed', `${what} is needed.`)
  return v
}

const q = (url: URL, name: string): string => {
  const v = url.searchParams.get(name)
  if (!v) throw new CrmFilesError(400, 'failed', `${name} is needed.`)
  return v
}

/** The size of a raw upload: Content-Length, which a streamed body must carry (Google needs the size before the first byte). */
function sizeOf(req: IncomingMessage): number {
  const raw = req.headers['content-length']
  const n = Number(raw)
  if (raw === undefined || !Number.isFinite(n) || n < 0) throw new CrmFilesError(411 as number, 'failed', 'An upload must say its size (Content-Length).')
  return n
}

const METHODS: Record<string, string[]> = {
  status: ['GET'],
  children: ['GET'],
  search: ['GET'],
  node: ['GET'],
  file: ['GET'],
  versions: ['GET'],
  upload: ['POST'],
  version: ['POST'],
  folder: ['POST'],
  rename: ['POST'],
  move: ['POST'],
  mount: ['GET', 'POST'],
  unmount: ['POST'],
  'mount/auto': ['POST'],
  'mount/saves': ['POST'],
  'mount/letter': ['POST'],
  'mount/letters': ['GET'],
  'mount/reveal': ['POST'],
  'mount/driver': ['POST'],
  spool: ['GET'],
  removed: ['GET'],
  'removed/dismiss': ['POST'],
  ignore: ['GET', 'POST'],
  'spool/retry': ['POST'],
  // ocbbf: Keep on this PC (pins-host.ts): the view, a pin, an unpin, the limit, and the copies kept for a removed project dropped.
  pins: ['GET'],
  'pins/pin': ['POST'],
  'pins/unpin': ['POST'],
  'pins/settings': ['POST'],
  'pins/drop-kept': ['POST'],
  // oe86a: this PC's synced CRM folder (local-sync.ts): how it stands, and a sync now.
  sync: ['GET'],
  // F-415: what is syncing now and what has synced (the Sync tab). Owner only: it is not one of STAFF_NAMES, so another signed-in person is refused above.
  'sync/log': ['GET'],
  'sync/now': ['POST'],
  'sync/settings': ['POST'],
  'sync/open': ['POST'],
  // F-408: the Users folder's setting "Users files: Open | Locked" (the owner's, like the other settings of this PC's drive).
  'users/settings': ['GET', 'POST'],
  // F-420: the CRM Files folder in File Explorer (cloud-folder/control.ts): how it stands, the owner's switch and folder, and the one button for a registration left behind.
  cloud: ['GET'],
  'cloud/settings': ['POST'],
  'cloud/remove-stale': ['POST'],
  // F-420 phase 2: "Try again" for files of the folder that wait or did not go up
  'cloud/retry': ['POST'],
}

/** od0b1: the uploads in parts (there only when the agent holds them: uploads.ts). */
const UPLOAD_METHODS: Record<string, string[]> = {
  uploads: ['GET'],
  'uploads/start': ['POST'],
  'uploads/part': ['PUT', 'POST'],
  'uploads/pause': ['POST'],
  'uploads/resume': ['POST'],
  'uploads/retry': ['POST'],
  'uploads/cancel': ['POST'],
  'uploads/clear': ['POST'],
  // oa2f8: the size limit, the waiting folder, the warning line
  'uploads/settings': ['GET', 'POST'],
}

/** A whole number of bytes from the query (an offset), or NaN. */
const count = (v: string | null): number => (v !== null && /^\d{1,16}$/.test(v) ? Number(v) : Number.NaN)

async function uploadRoute(up: CrmUploads, name: string, req: IncomingMessage, res: ServerResponse, url: URL) {
  switch (name) {
    case 'uploads': {
      const id = url.searchParams.get('id')
      return send(res, 200, id ? up.get(id) : await up.list())
    }
    case 'uploads/settings':
      return send(res, 200, (req.method ?? 'GET').toUpperCase() === 'POST' ? await up.setSettings((await readJson(req)) as CrmUploadSettingsChange) : await up.settings())
    case 'uploads/start':
      return send(res, 200, await up.begin((await readJson(req)) as unknown as CrmUploadStart))
    case 'uploads/part': {
      const raw = req.headers['content-length']
      const length = count(typeof raw === 'string' ? raw : null)
      if (!Number.isFinite(length)) {
        req.destroy()
        throw new CrmFilesError(411, 'failed', 'A part must say its size (Content-Length).')
      }
      return send(res, 200, await up.receive(q(url, 'id'), count(url.searchParams.get('offset')), req, length))
    }
    case 'uploads/pause':
      return send(res, 200, await up.pause(str((await readJson(req)).id, 'id')))
    case 'uploads/resume':
      return send(res, 200, await up.resume(str((await readJson(req)).id, 'id')))
    case 'uploads/retry':
      return send(res, 200, await up.retry(str((await readJson(req)).id, 'id')))
    case 'uploads/cancel':
      return send(res, 200, await up.cancel(str((await readJson(req)).id, 'id')))
    case 'uploads/clear':
      await up.clear(str((await readJson(req)).id, 'id'))
      return send(res, 200, { ok: true })
  }
}

/** ocbbf: Keep on this PC; a refusal (not set up here) says so in plain words. */
function keepOf(svc: CrmFilesService) {
  if (!svc.keep) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
  return svc.keep
}

/** S6: the projects whose access was removed, with how many saves are still kept for each. */
function removedOf(svc: CrmFilesService): { removed: CrmRemovedProject[] } {
  return { removed: (svc.lostAccess?.list() ?? []).map(p => ({ id: p.id, name: p.name, since: p.since, saves: svc.spool?.forProject(p.id).length ?? 0 })) }
}

/** The waiting list; an agent without a spool has an empty one (and no folder). */
function spoolOf(svc: CrmFilesService): CrmSpool {
  return { entries: svc.spool?.list() ?? [], dir: svc.spool?.dir ?? '' }
}

/** Order oc186 (slice 2): a signed-in person who is not the owner gets their own CRM files service (theirs alone; see crm-files/index.ts). */
export interface CrmFilesStaff {
  serviceFor(caller: Caller, headers: IncomingHttpHeaders): CrmFilesService | null
  /** F-415 slice 2: the sync log of THIS caller (the person's own; null for no person or an id that is not a person's). Never another person's: the id comes from the caller, not from the request. */
  logFor(caller: Caller): SyncLog | null
}

/**
 * Order oc186 (slice 2): what a signed-in person who is not the owner may ask: the CRM's own files, changed with THEIR CRM session (the CRM decides).
 * Everything that is this PC's own (the drive, auto-mount, the waiting copies, the copies kept here, the uploads and their folder, the synced folder) is the owner's.
 */
const STAFF_NAMES = new Set(['status', 'children', 'search', 'node', 'file', 'versions', 'upload', 'version', 'folder', 'rename', 'move', 'sync/log'])

/** F-408: the Users folder's switch and its "Open | Locked" setting, as this PC's agent keeps them (users-space.ts). */
export interface CrmUsersControl {
  /** The folder is switched on (not turned off by the file crm-users-folder.off). */
  on(): boolean
  files(): CrmUsersFiles
  setFiles(v: CrmUsersFiles): void
}

/** What a person who is not the first owner is told when they change the Users setting (403, code admin-only). */
export const USERS_SETTING_OWNER_ONLY = 'Only the first owner of this app may change "Users files: Open | Locked". It is this PC\'s setting.'
/** F-420: the same for the CRM Files folder in File Explorer (it writes Windows' registry entry for the folder, so it is the first owner's alone). */
export const CLOUD_SETTING_OWNER_ONLY = 'Only the first owner of this app may change the CRM Files folder in File Explorer. It is this PC\'s setting.'

export function crmFilesMount(pcSvc: CrmFilesService, uploads?: CrmUploads, sync?: LocalSync, staff?: CrmFilesStaff, usersControl?: CrmUsersControl, auth?: Auth, cloud?: CloudControl): ApiMount {
  return {
    prefix: CRM_FILES_PREFIX,
    // Order oc186: open to any signed-in person (api.ts still refuses a logged-out page); the owner-only names are refused in the handler below.
    scoped: true,
    http: async () => {
      throw Object.assign(new Error('No such CRM files call'), { status: 404 })
    },
    raw: (rest, url) => {
      const name = rest.replace(/^\/+/, '').replace(/\/+$/, '')
      const isUpload = !!uploads && Object.hasOwn(UPLOAD_METHODS, name)
      const allowed = Object.hasOwn(METHODS, name) ? METHODS[name] : isUpload ? UPLOAD_METHODS[name] : undefined
      if (!allowed) return null
      return async (req, res, caller) => {
        try {
          const method = (req.method ?? 'GET').toUpperCase()
          if (method === 'DELETE') return send(res, 405, { error: CRM_FILES_REASONS.noDelete, code: 'nodelete' satisfies CrmFilesErrorCode })
          if (!allowed.includes(method)) return send(res, 405, { error: `${method} is not allowed on ${name}`, code: 'failed' satisfies CrmFilesErrorCode })
          // Order oc186: the owner (and the PC's own program) is the PC's files; another signed-in person is their own CRM's, and only for the names in STAFF_NAMES.
          let svc = pcSvc
          // A second owner (the owners file, order o2f32) is an administrator but the PC's CRM files run on SHUBHAM'S CRM sign-in: by his id, so a second owner goes the other person's way, on his OWN CRM session.
          if (caller?.person && (caller.person.canSeeAll !== true || caller.person.id !== SBSKRRT_ID)) {
            if (!STAFF_NAMES.has(name)) return send(res, 403, { error: 'This is for the owner of this app.', code: 'admin-only' })
            // F-415 slice 2: everyone's own Sync tab. The caller's OWN log only (no CRM call, so it answers even when their CRM session has lapsed); the first owner's is the PC's, answered below.
            if (name === 'sync/log') return send(res, 200, staff?.logFor(caller)?.view() ?? emptySyncView())
            const own = staff?.serviceFor(caller, req.headers) ?? null
            if (!own) return send(res, 401, { error: CRM_FILES_REASONS.signedOut, code: 'crm-signin' satisfies CrmFilesErrorCode })
            svc = own
          }
          if (uploads && isUpload) return await uploadRoute(uploads, name, req, res, url)

          switch (name) {
            case 'status':
              return send(res, 200, await svc.status())
            case 'sync':
              if (!sync) throw new CrmFilesError(404, 'notfound', 'This agent keeps no synced folder.')
              return send(res, 200, sync.status())
            case 'sync/log':
              return send(res, 200, svc.syncLog?.view() ?? emptySyncView())
            case 'sync/now':
              if (!sync) throw new CrmFilesError(404, 'notfound', 'This agent keeps no synced folder.')
              return send(res, 200, await sync.now())
            case 'sync/settings': {
              if (!sync) throw new CrmFilesError(404, 'notfound', 'This agent keeps no synced folder.')
              const b = await readJson(req)
              const pick = (k: string) => (Object.hasOwn(b, k) ? (b as Record<string, unknown>)[k] : undefined)
              return send(res, 200, await sync.setSettings({ on: pick('on') as boolean | undefined, capMb: pick('capMb') as number | undefined, quotaGb: pick('quotaGb') as number | undefined }))
            }
            case 'sync/open':
              if (!sync) throw new CrmFilesError(404, 'notfound', 'This agent keeps no synced folder.')
              await sync.open()
              return send(res, 200, { ok: true })
            case 'users/settings': {
              // F-408: owner only (it is not one of STAFF_NAMES, so another signed-in person is refused above): the setting is this PC's.
              if (!usersControl) throw new CrmFilesError(404, 'notfound', 'This agent keeps no Users folder.')
              if (method === 'POST') {
                // V4 (Agent 14's read): changing it takes a signed-in PERSON who is an app administrator AND the first owner (the pool's pattern, requireCrmHuman + isFirstOwner): a chat that reads the app's
                // token acts as the person-less machine caller and is refused here, as is a chat key, a second owner, a member and a request with no sign-in. Reading it (GET) is as before.
                const human = requireCrmHuman(auth, req, true)
                if (!auth?.isFirstOwner(human)) return send(res, 403, { error: USERS_SETTING_OWNER_ONLY, code: 'admin-only' })
                const b = await readJson(req)
                const v = CRM_USERS_FILES.find(x => x === b.files)
                if (!v) throw new CrmFilesError(400, 'failed', "files must be 'open' or 'locked'.")
                usersControl.setFiles(v)
              }
              const view: CrmUsersSettings = { files: usersControl.files(), on: usersControl.on(), crm: svc.users?.supported() ?? null }
              return send(res, 200, view)
            }
            case 'cloud':
            case 'cloud/settings':
            case 'cloud/remove-stale':
            case 'cloud/retry': {
              // F-420: owner only (none of these is a STAFF_NAME, so another signed-in person is refused above). A change (POST) takes the users/settings guard: a signed-in PERSON who is
              // an administrator AND the first owner; a machine caller (a chat that reads the app's token), a chat key, a second owner and a member are refused. Reading it (GET) is as before.
              if (!cloud) throw new CrmFilesError(404, 'notfound', 'This agent has no CRM Files folder for File Explorer.')
              if (method === 'POST') {
                const human = requireCrmHuman(auth, req, true)
                if (!auth?.isFirstOwner(human)) return send(res, 403, { error: CLOUD_SETTING_OWNER_ONLY, code: 'admin-only' })
              }
              if (name === 'cloud') return send(res, 200, cloud.status())
              if (name === 'cloud/remove-stale') return send(res, 200, await cloud.removeStale())
              const b = await readJson(req)
              if (name === 'cloud/retry') {
                if (b.rel !== undefined && typeof b.rel !== 'string') throw new CrmFilesError(400, 'failed', 'rel must be a path inside the folder, or left out for all.')
                return send(res, 200, await cloud.retry(typeof b.rel === 'string' && b.rel ? b.rel : undefined))
              }
              if (b.offMode !== undefined && b.offMode !== 'remove-copies' && b.offMode !== 'keep-files') throw new CrmFilesError(400, 'failed', 'offMode must be remove-copies or keep-files.')
              if (b.on !== undefined && typeof b.on !== 'boolean') throw new CrmFilesError(400, 'failed', 'on must be true or false.')
              if (b.folder !== undefined && b.folder !== null && typeof b.folder !== 'string') throw new CrmFilesError(400, 'failed', 'folder must be a text (a full path), or empty for the default.')
              if (b.on === undefined && b.folder === undefined && b.offMode === undefined) throw new CrmFilesError(400, 'failed', 'on, folder or offMode is needed.')
              return send(res, 200, await cloud.setSettings({ on: b.on as boolean | undefined, folder: b.folder as string | null | undefined, offMode: b.offMode as 'remove-copies' | 'keep-files' | undefined }))
            }
            case 'children': {
              const r = await svc.children(url.searchParams.get('id') || 'root')
              // P1: a big folder is read in parts: the first `limit` children and how many there are in all (no limit: everything, as before).
              const limit = Number(url.searchParams.get('limit'))
              if (Number.isInteger(limit) && limit > 0) return send(res, 200, { ...r, children: [...r.children.filter(c => c.isFolder), ...r.children.filter(c => !c.isFolder)].slice(0, limit), total: r.children.length })
              return send(res, 200, r)
            }
            case 'search': {
              const limit = Number(url.searchParams.get('limit') ?? 50)
              return send(res, 200, await svc.search(url.searchParams.get('q') ?? '', Number.isFinite(limit) ? limit : 50))
            }
            case 'node':
              return send(res, 200, await svc.node(q(url, 'id')))
            case 'versions':
              return send(res, 200, { versions: await svc.versions(q(url, 'id')) })
            case 'file': {
              const f = await svc.file(q(url, 'id'))
              const ascii = f.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
              res.writeHead(200, {
                'Content-Type': f.type,
                ...(f.size !== null ? { 'Content-Length': f.size } : {}),
                'Content-Disposition': `${url.searchParams.get('inline') === '1' ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
              })
              res.on('close', () => f.stream.destroy())
              await pipeline(f.stream, res).catch(() => undefined)
              return
            }
            case 'upload':
              return send(res, 200, { node: await svc.upload(q(url, 'parent'), q(url, 'name'), url.searchParams.get('type') ?? '', req, sizeOf(req)) })
            case 'version':
              return send(res, 200, { node: await svc.version(q(url, 'id'), url.searchParams.get('name') ?? '', url.searchParams.get('type') ?? '', req, sizeOf(req)) })
            case 'folder': {
              const b = await readJson(req)
              return send(res, 200, { node: await svc.folder(str(b.parent, 'parent'), str(b.name, 'name')) })
            }
            case 'rename': {
              const b = await readJson(req)
              return send(res, 200, { node: await svc.rename(str(b.id, 'id'), str(b.name, 'name')) })
            }
            case 'move': {
              const b = await readJson(req)
              return send(res, 200, { node: await svc.move(str(b.id, 'id'), str(b.to, 'to')) })
            }
            case 'mount':
              return send(res, 200, method === 'POST' ? await svc.mount.start() : await svc.mount.status())
            case 'unmount':
              return send(res, 200, await svc.mount.stop())
            case 'mount/auto': {
              const b = await readJson(req)
              if (typeof b.on !== 'boolean') throw new CrmFilesError(400, 'failed', 'on is needed (true or false).')
              if (!svc.mount.setAuto) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              return send(res, 200, await svc.mount.setAuto(b.on))
            }
            case 'mount/letters': {
              if (!svc.mount.letters) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              return send(res, 200, await svc.mount.letters())
            }
            case 'mount/letter': {
              const b = await readJson(req)
              if (typeof b.letter !== 'string') throw new CrmFilesError(400, 'failed', 'letter is needed (for example "Z:").')
              if (!svc.mount.setLetter) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              return send(res, 200, await svc.mount.setLetter(b.letter))
            }
            case 'mount/saves': {
              const b = await readJson(req)
              if (typeof b.on !== 'boolean') throw new CrmFilesError(400, 'failed', 'on is needed (true or false).')
              if (!svc.mount.setSaves) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              return send(res, 200, await svc.mount.setSaves(b.on))
            }
            case 'mount/driver': {
              const b = await readJson(req)
              const via = CRM_DRIVER_CHOICES.find(v => v === b.via)
              if (!via) throw new CrmFilesError(400, 'failed', "via must be 'native' or 'auto' (use the in-app drive again); 'winfsp' and 'webdav' are answered with a refusal, the way is picked by the system.")
              if (!svc.mount.setDriver) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              return send(res, 200, await svc.mount.setDriver(via))
            }
            case 'removed':
              return send(res, 200, removedOf(svc))
            case 'removed/dismiss': {
              const b = await readJson(req)
              if (!svc.lostAccess) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              if (!svc.lostAccess.dismiss(str(b.id, 'id'))) throw new CrmFilesError(404, 'notfound', 'That project is not in the Access removed folder.')
              return send(res, 200, removedOf(svc))
            }
            case 'ignore': {
              if (!svc.ignore) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              if (method === 'POST') {
                const b = await readJson(req)
                if (typeof b.defaults !== 'boolean') throw new CrmFilesError(400, 'failed', 'defaults is needed (true or false).')
                svc.ignore.setDefaults(b.defaults)
              }
              return send(res, 200, { defaults: svc.ignore.defaults(), keptHere: svc.spool?.keptHere() ?? 0 })
            }
            case 'pins':
              return send(res, 200, keepOf(svc).view())
            case 'pins/pin': {
              const b = await readJson(req)
              const id = str(b.id, 'id')
              const kind = b.kind === 'folder' ? 'folder' : b.kind === 'file' ? 'file' : null
              if (!kind || !/^(file|proj|grp):/.test(id)) throw new CrmFilesError(400, 'failed', 'Only a file, a folder or a project can be kept on this PC.')
              return send(res, 200, await keepOf(svc).pin(id, kind))
            }
            case 'pins/unpin': {
              const b = await readJson(req)
              return send(res, 200, await keepOf(svc).unpin(str(b.id, 'id')))
            }
            case 'pins/settings': {
              const b = await readJson(req)
              if (typeof b.quotaMb !== 'number') throw new CrmFilesError(400, 'failed', 'quotaMb is needed (a whole number of MB).')
              try {
                return send(res, 200, await keepOf(svc).setQuota(b.quotaMb))
              } catch (e) {
                throw new CrmFilesError(400, 'failed', e instanceof Error ? e.message : String(e))
              }
            }
            case 'pins/drop-kept': {
              const b = await readJson(req)
              const dropped = await keepOf(svc).dropKept(str(b.projectId, 'projectId'))
              return send(res, 200, { ...keepOf(svc).view(), dropped })
            }
            case 'spool':
              return send(res, 200, spoolOf(svc))
            case 'spool/retry': {
              const b = await readJson(req)
              if (!svc.spool) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              if (b.id !== undefined && typeof b.id !== 'string') throw new CrmFilesError(400, 'failed', 'id must be a text.')
              const retried = svc.spool.retry(typeof b.id === 'string' && b.id ? b.id : undefined)
              return send(res, 200, { ...spoolOf(svc), retried })
            }
            case 'mount/reveal': {
              // Only one of four words; the agent knows where each is. No path from the request is ever used.
              const b = await readJson(req)
              const what = CRM_REVEALS.find(w => w === b.what)
              if (!what) throw new CrmFilesError(400, 'failed', "what must be 'drive', 'pending', 'recovered' or 'spool'.")
              if (!svc.mount.reveal) throw new CrmFilesError(400, 'unsupported', CRM_FILES_REASONS.unsupported)
              await svc.mount.reveal(what)
              return send(res, 200, { ok: true })
            }
          }
        } catch (e) {
          fail(res, e)
        }
      }
    },
  }
}
