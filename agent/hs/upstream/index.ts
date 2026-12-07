import type { MountRequest } from '../../api.ts'
import type { Caller } from '../../auth/types.ts'
import type { Logger } from '../../log.ts'
import { upstreamRoutes, type UpstreamRouteRow } from './routes.ts'
import { createUpstreamStore, type UpstreamStore } from './store.ts'
import { createUpstreamWatch, defaultFetch, type UpstreamFetch, type UpstreamWatch } from './watch.ts'

// F-463: the ONE entry the agentic mount calls: it makes the store and the watch, puts the three routes into the mount's own table (so they go through the same dispatcher: the access policy, the member PC's forwarding), and starts the timer.
// The timer starts ONLY when the caller says so (`startTimer: true`): the app's main.ts does (through createAgentic's `upstreamWatch`), nothing else does, so no test ever polls GitHub, whatever the test runner's isolation. A test that wants the timer passes `startTimer: true` with its own fake fetch and fake timers.

/** Whether the timer starts: only when asked to, and never by default. (It used to follow NODE_TEST_CONTEXT, which is not set under --test-isolation=none.) */
export const shouldStartTimer = (explicit: boolean | undefined): boolean => explicit === true

export interface UpstreamHandle {
  store: UpstreamStore
  watch: UpstreamWatch
  /** Stops the timer. */
  close(): void
}

export function registerUpstreamRoutes(
  table: { push(...rows: UpstreamRouteRow[]): number },
  o: {
    /** The agentic state folder (the same `dir` the other stores get). */
    dir: string
    log?: Pick<Logger, 'info' | 'warn'>
    /** True on the Server and on a PC that is alone; false on a member PC (it never polls: its page's requests go to the hub). */
    runsHere: () => boolean
    humanOnly: (r: MountRequest) => unknown
    firstOwnerOnly: (c: Caller, where: string, words?: string) => void
    callerOf: (r: MountRequest) => Caller
    nameOf: (c: Caller) => string
    /** Tests: a fake. The app: left out (the real fetch). */
    fetch?: UpstreamFetch
    startTimer?: boolean
    now?: () => number
    /** Tests: fake timers for the watch. */
    timers?: Parameters<typeof createUpstreamWatch>[0]['timers']
  },
): UpstreamHandle {
  const store = createUpstreamStore({ dir: o.dir, log: o.log, now: o.now })
  const watch = createUpstreamWatch({ store, fetch: o.fetch ?? defaultFetch, runsHere: o.runsHere, log: o.log, now: o.now, timers: o.timers })
  table.push(...upstreamRoutes({ store, watch, humanOnly: o.humanOnly, firstOwnerOnly: o.firstOwnerOnly, callerOf: o.callerOf, nameOf: o.nameOf }))
  if (shouldStartTimer(o.startTimer)) watch.start()
  return { store, watch, close: () => watch.stop() }
}
