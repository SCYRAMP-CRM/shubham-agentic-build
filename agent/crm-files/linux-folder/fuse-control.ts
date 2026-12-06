import path from 'node:path'
import type { createMarksService } from './fuse-marks.ts'

// F-436 (Linux CRM Files folder), slice 1: the CONTROL PROTOCOL the file-manager adapters (a Thunar custom action, a Nautilus script) use to ask the agent about marks and to Keep / Free up, as PURE functions: a request line in,
// an answer line out. No socket, no Linux and no file here (the socket server is its own small step, Linux only). Nothing listens on a TCP port: the transport is a unix socket in the person's own 0700 folder (STATE.md,
// "how an adapter asks the agent"), so the folder's permission is the same-user check; THIS file is the second line of defence: every path is checked to lie INSIDE the folder before anything is asked of the CRM,
// the size of a line, of a list and of an answer is bounded, and nothing a client sends can name anything but a path in the folder.
//
// One JSON object per line, one JSON line back:
//   {"op":"hello"}                          -> {"ok":true,"mountpoint":"/home/a/CRM Files","version":1}
//   {"op":"mark","path":"/home/a/CRM Files/x.txt"}      -> {"ok":true,"mark":"kept"}                      | {"ok":false,"reason":"..."}
//   {"op":"marks","paths":["...","..."]}    -> {"ok":true,"marks":[{"path":"...","mark":"cloud"}, ...]}      (paths with no mark are left out)
//   {"op":"keep","paths":["...","..."]}     -> {"ok":true,"results":[{"path":"...","ok":true,"mark":"coming"} | {"path":"...","ok":false,"reason":"..."}, ...]}      same for "free"
// A path outside the folder is not an error of the whole request: its own result says "That is not in the CRM Files folder." (a file manager shows these items for EVERY file, so the client stays quiet when
// every path of a request was outside).

export const CONTROL_VERSION = 1
/** The longest request line taken (bytes). */
export const CONTROL_MAX_LINE = 64 * 1024
export const MAX_MARK_PATHS = 500
export const MAX_ACTION_PATHS = 200

export const CONTROL_REASONS = {
  notUnderstood: 'That was not understood.',
  tooLong: 'That request is too long.',
  tooMany: 'Too many items at once.',
  outside: 'That is not in the CRM Files folder.',
  slow: 'That is taking too long. It carries on in the background.',
} as const

export type ControlRequest = { op: 'hello' } | { op: 'mark'; path: string } | { op: 'marks'; paths: string[] } | { op: 'keep' | 'free'; paths: string[] }

type MarksLike = Pick<ReturnType<typeof createMarksService>, 'mark' | 'marks' | 'keep' | 'free'>

const isPaths = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(p => typeof p === 'string')

/** Reads one request line. */
export function parseControl(line: string): { ok: true; req: ControlRequest } | { ok: false; reason: string } {
  if (Buffer.byteLength(line) > CONTROL_MAX_LINE) return { ok: false, reason: CONTROL_REASONS.tooLong }
  let v: unknown
  try {
    v = JSON.parse(line)
  } catch {
    return { ok: false, reason: CONTROL_REASONS.notUnderstood }
  }
  if (typeof v !== 'object' || v === null) return { ok: false, reason: CONTROL_REASONS.notUnderstood }
  const o = v as Record<string, unknown>
  if (o.op === 'hello') return { ok: true, req: { op: 'hello' } }
  if (o.op === 'mark') return typeof o.path === 'string' ? { ok: true, req: { op: 'mark', path: o.path } } : { ok: false, reason: CONTROL_REASONS.notUnderstood }
  if (o.op === 'marks' || o.op === 'keep' || o.op === 'free') {
    if (!isPaths(o.paths)) return { ok: false, reason: CONTROL_REASONS.notUnderstood }
    if (o.paths.length > (o.op === 'marks' ? MAX_MARK_PATHS : MAX_ACTION_PATHS)) return { ok: false, reason: CONTROL_REASONS.tooMany }
    return { ok: true, req: { op: o.op, paths: o.paths } }
  }
  return { ok: false, reason: CONTROL_REASONS.notUnderstood }
}

/** The FUSE path ("/x/y.txt", "/" for the folder itself) of an absolute path that lies inside `mountpoint`; null for anything else (outside, relative, with a NUL or a line break). `..` is resolved first, so it cannot climb out. */
export function insideFolder(mountpoint: string, absolute: string): string | null {
  if (typeof absolute !== 'string' || !absolute.startsWith('/') || /[\0\r\n]/.test(absolute)) return null
  const root = path.posix.normalize(mountpoint).replace(/\/+$/, '')
  const p = path.posix.normalize(absolute).replace(/\/+$/, '') || '/'
  if (p === root || (root === '' && p === '/')) return '/'
  return p.startsWith(`${root}/`) ? p.slice(root.length) : null
}

const line = (v: unknown): string => `${JSON.stringify(v)}\n`

/** The agent's side: one request line in, one answer line out; never throws. */
export function createControlHandler(o: { mountpoint: string; marks: MarksLike }): (requestLine: string) => Promise<string> {
  return async (requestLine: string): Promise<string> => {
    const parsed = parseControl(requestLine)
    if (!parsed.ok) return line({ ok: false, reason: parsed.reason })
    const req = parsed.req
    try {
      if (req.op === 'hello') return line({ ok: true, mountpoint: o.mountpoint, version: CONTROL_VERSION })
      if (req.op === 'mark') {
        const at = insideFolder(o.mountpoint, req.path)
        if (at === null) return line({ ok: false, reason: CONTROL_REASONS.outside })
        return line(await o.marks.mark(at))
      }
      if (req.op === 'marks') {
        // only the paths inside the folder are asked about; the answer carries the paths as they were given
        const asked = req.paths.flatMap(p => {
          const at = insideFolder(o.mountpoint, p)
          return at === null ? [] : [{ given: p, at }]
        })
        const got = await o.marks.marks(asked.map(a => a.at))
        const byFuse = new Map(got.map(g => [g.path, g.mark]))
        return line({ ok: true, marks: asked.flatMap(a => (byFuse.has(a.at) ? [{ path: a.given, mark: byFuse.get(a.at) }] : [])) })
      }
      const results: unknown[] = []
      for (const given of req.paths) {
        const at = insideFolder(o.mountpoint, given)
        if (at === null) {
          results.push({ path: given, ok: false, reason: CONTROL_REASONS.outside })
          continue
        }
        const r = req.op === 'keep' ? await o.marks.keep(at) : await o.marks.free(at)
        results.push({ path: given, ...r })
      }
      return line({ ok: true, results })
    } catch (e) {
      return line({ ok: false, reason: `That could not be done (${(e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0].slice(0, 100)}).` })
    }
  }
}
