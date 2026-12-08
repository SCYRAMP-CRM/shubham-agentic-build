import { SBSKRRT_ID } from '../../shared/auth.ts'
import { PC_TOOLS_PREFIX } from '../../shared/tool-versions.ts'
import { apiError, type ApiMount, type MountRequest } from '../api.ts'
import { requireCrmHuman } from '../agentic/human-session.ts'
import type { Auth } from '../auth/index.ts'
import type { InstallResult } from './install.ts'

// F-467 S1: ONE route, the Dependencies page's "Install the app's copy" button: POST /agent-api/pc-tools/codex/install on THIS PC (nothing is forwarded: another PC is installed by
// opening the app on that PC, or by its owner running agent/scripts/install-codex.ts there). The first owner only, by hand: a signed-in CRM session of sbskrrt (requireCrmHuman
// refuses a chat's key and anyone not signed in), the request carries NOTHING (no address, no path, no version: what is installed is this build's pin).

export interface PcToolsOptions {
  auth: Auth | undefined
  /** Installs this build's pinned Codex copy on this PC (installPinned with this PC's folder and the log). */
  installCodex(): Promise<InstallResult>
  log?: { info(message: string): void; warn(message: string): void }
}

export function createPcTools(o: PcToolsOptions): { mount: ApiMount } {
  let running: Promise<InstallResult> | null = null
  const mount: ApiMount = {
    prefix: PC_TOOLS_PREFIX,
    // Scoped only to get the caller; the route below is for the first owner and nobody else.
    scoped: true,
    async http(r: MountRequest) {
      const caller = requireCrmHuman(o.auth, r, true)
      if (caller.person?.id !== SBSKRRT_ID || !caller.sid) throw apiError(403, "Only the owner of the app may install the app's own copy of a tool.")
      if (r.rest !== '/codex/install') throw apiError(404, 'Nothing here.')
      if (r.method !== 'POST') throw apiError(405, 'Only POST.')
      if (r.query.toString()) throw apiError(400, 'No query here.')
      const empty = r.body === undefined || r.body === null || (typeof r.body === 'object' && !Array.isArray(r.body) && Object.keys(r.body).length === 0)
      if (!empty) throw apiError(400, 'This request takes nothing: what is installed is what this build pins.')
      if (running) throw apiError(409, 'An install is already running on this PC.')
      o.log?.info('tools: Install the app\'s Codex copy pressed by the owner')
      running = o.installCodex()
      try {
        return await running
      } catch (e) {
        o.log?.warn(`tools: the install of the app's Codex copy did not finish: ${e instanceof Error ? e.message : String(e)}`)
        throw e
      } finally {
        running = null
      }
    },
  }
  return { mount }
}
