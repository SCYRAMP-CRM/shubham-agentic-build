import type { LiveStatus } from './live-socket.ts'

// F-057: what the one small sign at the top of the page says about the link. Pure, so it is tested
// without a page (link-state.test.ts); src/lib/live/ keeps the channels and the clock.
//   ok            nothing shown
//   connecting    the page just opened and no channel has been up yet (the server is slow or down)
//   reconnecting  a channel that was up is down again (the phone woke, the server restarted)
//   offline       the browser itself says there is no network
// A sign only shows once the trouble has lasted a moment: a socket replaced within two seconds, or
// a network that flickers while the phone changes from Wi-Fi to mobile data, never flashes it.

export type LinkState = 'ok' | 'connecting' | 'reconnecting' | 'offline'

export interface ChannelReport {
  status: LiveStatus
  /** When it came to that status, on the same clock as `now` (ms). */
  since: number
  /** F-454: when the channel first tried (ms), never reset by a change of status: a first handshake that keeps cycling connecting and waiting ages from here. Missing: `since`. */
  born?: number
  /** It has been open at least once: if it is down now, the page is "reconnecting", not "connecting". */
  everOpen: boolean
}

export const SIGN_AFTER_MS = 2000
export const OFFLINE_AFTER_MS = 1200
/**
 * F-454 (Shubham, 7 Dec 2026: "when I switch my chat to terminal, also show Connecting at that time. I don't want that also"): a channel that has NEVER been up and that
 * starts while another channel of the page IS open (the Terminal view opens its own the moment it shows, a chat's feed too) is a handshake, not a broken link: the page
 * works. The page-wide sign waits this long for it. With nothing open at all (the page was just loaded, the hub is down) the usual SIGN_AFTER_MS holds.
 */
export const FIRST_CONNECT_SIGN_AFTER_MS = 12_000

export interface LinkAnswer {
  state: LinkState
  /** When to ask again if nothing else happens first: a sign that is due soon (null: nothing is waiting). */
  recheckInMs: number | null
}

/**
 * `offlineSince`: when the browser last said it went offline (null: it is online). `signAfterMs`: how long a channel is down before it counts (order ob8ca:
 * the quiet sign waits longer just after the app came back, src/lib/live; everywhere else it is SIGN_AFTER_MS, as before).
 */
export function linkState(channels: Iterable<ChannelReport>, offlineSince: number | null, now: number, signAfterMs = SIGN_AFTER_MS): LinkAnswer {
  let wait: number | null = null
  const due = (since: number, after: number) => {
    const left = since + after - now
    if (left <= 0) return true
    wait = wait === null ? left : Math.min(wait, left)
    return false
  }
  if (offlineSince !== null && due(offlineSince, OFFLINE_AFTER_MS)) return { state: 'offline', recheckInMs: null }
  let down: LinkState | null = null
  const all = [...channels]
  const someOpen = all.some(c => c.status === 'open')
  for (const c of all) {
    // 'closed' is a channel that ended on purpose (a chat that finished): not a broken link.
    if (c.status !== 'connecting' && c.status !== 'waiting') continue
    // F-454: a first handshake beside a channel that is open waits longer for the page-wide sign (see FIRST_CONNECT_SIGN_AFTER_MS); a channel that WAS up and dropped is a real drop: the usual wait.
    const first = !c.everOpen && someOpen
    const after = first ? Math.max(signAfterMs, FIRST_CONNECT_SIGN_AFTER_MS) : signAfterMs
    if (!due(first ? (c.born ?? c.since) : c.since, after)) continue
    if (c.everOpen) return { state: 'reconnecting', recheckInMs: null }
    down = 'connecting'
  }
  return { state: down ?? 'ok', recheckInMs: wait }
}

export const LINK_TEXT: Record<Exclude<LinkState, 'ok'>, string> = {
  connecting: 'Connecting…',
  reconnecting: 'Reconnecting…',
  offline: 'Offline',
}
