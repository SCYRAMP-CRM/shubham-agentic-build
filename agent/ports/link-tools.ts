import type { PortRequest, PortShare, PortsState } from '../../shared/agent-api.ts'
import { apiError } from '../api.ts'
import { TEXT } from './block.ts'

// F-464 (Shubham, 8 Dec 2026: "a PC should be able to expose any link how they want it to. It should not ask you why it needs permissions to do it."): what the owner's chats' two tools
// link_share / link_unshare do, on the PC the chat runs on, through the PC's own Ports (F-114). Nothing here is new machinery: `share` / `unshare` / `refresh` / `state` are Ports' own, so every rule of
// Ports stays in force (its blocks, the gate that checks every visitor is a device of this tailnet, "never a Funnel", only entries this app made are ever switched off). What this file adds:
//  - NO question and NO prompt: the tool is the owner's chat's own hand, as the Share button is the owner's on the Ports page.
//  - Tailnet ONLY. There is no funnel here, no root address (443 is RESERVED and stays refused) and no way to ask for either; the app has no Funnel switch at all, and Ports switches off any Funnel it finds on its own ports.
//  - The ANSWER is read from Ports' state, never built by hand: a link is given only when Tailscale really serves it ("never a link that cannot open", urls.ts). A port nothing listens on yet is saved (Shubham publishes first, the
//    program comes later) and the answer says so: it goes live by itself within seconds of a program listening there.
//  - Idempotent: sharing a shared port, or unsharing one that is not shared, changes nothing and says so.
//  - Refused before anything is saved: a bad port number, 443 (the root address: it says why and what to do), and the app's own page port (sharing it hands this PC's whole app to every device of the tailnet: that stays a decision on the Ports
//    page). Ports itself refuses the rest (under 1024, the other RESERVED ports, the app's own ports, debuggers, system services, a port Tailscale already serves for something else) and its words are passed on.

/** The tools: who may call them, and that they are answered on the chat's own PC, are decided in agentic/index.ts. */
export const LINK_TOOL_NAMES = ['link_share', 'link_unshare'] as const

export interface LinkPorts {
  state(): PortsState
  share(req: PortRequest): Promise<PortsState>
  unshare(req: PortRequest): Promise<PortsState>
  refresh(): Promise<PortsState>
}

export interface LinkWait {
  /** How many times to look again after the change (each look is a scan of Ports): the first share of a PC needs two scans before Tailscale is told. */
  tries?: number
  /** How long between two looks. */
  stepMs?: number
  /** Tests pass their own (no real waiting). */
  sleep?: (ms: number) => Promise<void>
}
const DEFAULT_TRIES = 3
const DEFAULT_STEP_MS = 2500
const realSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** What a tool answers: JSON for the chat. `url` is set only when it opens now. */
export interface LinkShareResult {
  port: number
  /** 'shared': Tailscale serves it now (url is set). 'pending': saved, Tailscale is not told yet (a few seconds). 'waiting': saved, nothing listens on the port yet. */
  status: 'shared' | 'pending' | 'waiting'
  /** The address that opens now (https by this PC's name when it can, else the one that opens), or null. */
  url: string | null
  /** The address it will have (https by this PC's tailnet name and the port), when the PC's name is known. */
  willBeAt: string | null
  program: string | null
  /** Who can open it, in one sentence. */
  reach: string
  said: string
  /** Set when Ports reports a trouble the owner can act on (Tailscale not running, the operator command on Linux). */
  problem?: string
  /** Set when this very call is what switched Ports on (it was Off, as it is by default on every PC): the same thing the Ports page's Share button does. */
  portsWasOff?: boolean
}
export interface LinkUnshareResult {
  port: number
  status: 'stopped' | 'not-shared' | 'still-shared'
  said: string
}

export const REACH_WORDS = 'Only the devices of this tailnet can open it (the Ports gate checks each visitor); it is not on the public internet, and this tool cannot make it public.'
const PAGE_WORDS = "That is this app's own page port: sharing it would hand this PC's whole app to every device of the tailnet. If he wants that, he switches it on himself on the Ports page."

/** A port number from the tool's arguments: a whole number, or its digits as text. Anything else is refused in plain words. */
export function portOf(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,5}$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw apiError(400, 'Say the port as a whole number from 1024 to 65535 (the one the program listens on, like 8765).')
  return n
}

/** The one refusal that needs no look at the PC and that Ports would word differently (it would say "under 1024"). Thrown as a 409. */
function refuseFixed(port: number): void {
  // 443 is the root address of a PC on the tailnet (https://<pc>.<tailnet>.ts.net/): Christopher's, and RESERVED; the program's own port is the way.
  if (port === 443) throw apiError(409, `Port 443 cannot be shared: ${TEXT.reserved} A root address such as https://<pc>.<tailnet>.ts.net/ is port 443, which stays refused: share the program's own port instead.`)
}

const name = (s: PortsState): string | null => s.self?.name ?? null
const willBe = (s: PortsState, port: number): string | null => (name(s) ? `https://${name(s)}:${port}` : null)
const shareOf = (s: PortsState, port: number): PortShare | undefined => s.shares.find(x => x.port === port)
const listensOf = (s: PortsState, port: number) => s.ports.find(x => x.port === port)
/** The one address that really opens (the links Ports built; the https one by name first). */
const openUrl = (x: PortShare | undefined): string | null => (x && x.sharedBy === 'ports' ? x.httpsUrl ?? x.ipUrl : null)
const trouble = (s: PortsState): string | undefined => {
  if (!s.available) return s.unavailable ?? 'Ports is not available on this PC.'
  if (s.tailscaleRights) return `${s.tailscaleRights.text} ${s.tailscaleRights.command}`
  return s.error ?? undefined
}

async function look(ports: LinkPorts, state: PortsState, done: (s: PortsState) => boolean, w: LinkWait): Promise<PortsState> {
  const tries = w.tries ?? DEFAULT_TRIES
  const sleep = w.sleep ?? realSleep
  let s = state
  for (let i = 0; i < tries && !done(s); i++) {
    await sleep(w.stepMs ?? DEFAULT_STEP_MS)
    s = await ports.refresh()
  }
  return s
}

/** link_share {port}: see the header. Throws apiError (400 bad port, 409 refused) with plain words; otherwise answers what is true now. */
export async function linkShare(ports: LinkPorts, rawPort: unknown, w: LinkWait = {}): Promise<LinkShareResult> {
  const port = portOf(rawPort)
  refuseFixed(port)
  // A look first: Ports scans only while something is shared (or now and then), so what listens, what Tailscale holds and what the PC's name is must be read now, not taken from the last scan.
  const before = await ports.refresh()
  if (!before.available) throw apiError(409, before.unavailable ?? 'Ports is not available on this PC.')
  // The app's own page: refused before it is saved anywhere (only known while it listens, which the app's own page always does).
  if (listensOf(before, port)?.appPage) throw apiError(409, PAGE_WORDS)
  // An entry Tailscale already holds for something else (the phone gate, one made by hand) is never taken over by Ports: saving the port would switch Ports on and wait for ever, so it is refused now, in Ports' own words, before anything is saved.
  const held = shareOf(before, port)
  if (held && held.sharedBy !== 'ports') throw apiError(409, `Port ${port} cannot be shared: ${TEXT['other-entry']}`)
  const wasChosen = before.chosen.includes(port)
  const wasOff = before.mode === 'off'
  // Ports' own share: it refuses what it must (409 with its words), saves the port, and switches Ports from Off to Chosen as the page's Share button does.
  let s = await ports.share({ port })
  const live = (x: PortsState) => openUrl(shareOf(x, port)) !== null || listensOf(x, port)?.blocked != null
  s = await look(ports, s, live, w)
  const mine = listensOf(s, port)
  // It turned out blocked once the program was looked at (a debugger answers on it): what this call added is taken back, and it says why.
  if (mine?.blocked) {
    if (!wasChosen) await ports.unshare({ port }).catch(() => undefined)
    throw apiError(409, `Port ${port} cannot be shared: ${mine.blocked.text}`)
  }
  const url = openUrl(shareOf(s, port))
  const problem = trouble(s)
  const trail = problem ? ` Trouble to fix first: ${problem}` : ''
  const base = { port, program: mine?.program ?? null, reach: REACH_WORDS, ...(problem ? { problem } : {}), ...(wasOff && !wasChosen ? { portsWasOff: true } : {}) }
  if (url) {
    return { ...base, status: 'shared', url, willBeAt: willBe(s, port), said: `Port ${port} is shared on this PC's tailnet: ${url}. ${REACH_WORDS}${trail}` }
  }
  if (!mine) {
    return {
      ...base,
      status: 'waiting',
      url: null,
      willBeAt: willBe(s, port),
      said: `Nothing listens on port ${port} yet, so it is saved as shared and goes live by itself, within about ten seconds, once a program listens there (on 127.0.0.1 or on all addresses)${willBe(s, port) ? ` at ${willBe(s, port)}` : ''}. ${REACH_WORDS}${trail}`,
    }
  }
  return {
    ...base,
    status: 'pending',
    url: null,
    willBeAt: willBe(s, port),
    said: `Port ${port} is saved as shared and something listens on it; Tailscale is told within a few seconds${willBe(s, port) ? `, then it opens at ${willBe(s, port)}` : ''}. Call link_share again to read the address. ${REACH_WORDS}${trail}`,
  }
}

/** link_unshare {port}: takes the port out of what this PC shares. Idempotent. Never touches an entry this app did not make. */
export async function linkUnshare(ports: LinkPorts, rawPort: unknown, w: LinkWait = {}): Promise<LinkUnshareResult> {
  const port = portOf(rawPort)
  const before = await ports.refresh()
  if (!before.available) throw apiError(409, before.unavailable ?? 'Ports is not available on this PC.')
  const wasChosen = before.chosen.includes(port)
  const foreign = (x: PortsState) => {
    const e = shareOf(x, port)
    return e && e.sharedBy !== 'ports' ? e : undefined
  }
  let s = wasChosen ? await ports.unshare({ port }) : before
  // Gone from Tailscale: the entry this app made is switched off by Ports' next scan.
  const gone = (x: PortsState) => shareOf(x, port)?.sharedBy !== 'ports'
  if (wasChosen) s = await look(ports, s, gone, w)
  if (foreign(s)) return { port, status: 'not-shared', said: `Port ${port} is shared by something else (the phone gate or an entry made by hand), not by this app, so this app leaves it alone.` }
  if (!gone(s)) {
    const why = s.mode === 'all' ? 'Share all is on, which shares every web program on this PC; he switches it off on the Ports page' : listensOf(s, port)?.appPage ? "it is this app's own page" : 'Ports has not switched it off yet; call link_unshare again in a few seconds'
    return { port, status: 'still-shared', said: `Port ${port} is no longer in the list this tool keeps, but it is still shared: ${why}.` }
  }
  return wasChosen
    ? { port, status: 'stopped', said: `Port ${port} is not shared any more.` }
    : { port, status: 'not-shared', said: `Port ${port} was not shared by this app: nothing to stop.` }
}
