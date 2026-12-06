// F-444 (Shubham, 6 Dec 2026: "rename the chats to agent number plus the name of the machine ahead of it. I want it like that. Keep it like that. I want to change the machines on those agents"):
// the machine's name stands in front of an agent's number ("Server Agent 14", "DESKTOP-V4QLGML Agent 1", "Z800 Agent 6"), and when the agent's chat moves to another machine the
// name follows it. These are the pure rules, with no store and no clock, so the tools (agent_rename, agent_set_home) and the store (floors.setHome) share ONE source.
//
//   - pcLabel: the name a machine goes by IN an agent's name. Every PC goes by the name the app gives it, except the Z800, which is "Z800" (its app name is the long
//     "scyramp-ai-1-HP-Z800-Workstation"; Shubham: "Z800 name stays 'Z800'").
//   - renamedForHome: the new name of an agent whose home changes, or null when its name does not have EXACTLY the shape "<old machine> Agent <number>" (a name of any other
//     shape, or an agent with no home yet, is never touched: the people who named it meant it).
//   - checkAgentName: what a name must be for agent_rename (the same bounds the page has, with a refusal in words instead of a silent cut).

/** The longest an agent's name may be (floors.ts keeps the same number). */
export const AGENT_NAME_MAX = 80

/** The name a PC goes by inside an agent's name: the Z800 is "Z800", every other PC its own app name. */
export function pcLabel(pcName: string): string {
  const name = pcName.trim()
  return /(^|[^A-Za-z0-9])Z800([^A-Za-z0-9]|$)/i.test(name) ? 'Z800' : name
}

const escapeRe = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')

/**
 * The name an agent gets when its home changes from `oldHome` to `newHome` (both PC names as the app has them), or null for no change: the name must be exactly
 * "<label of the old home> Agent <digits>", the old and new labels must differ, and `newHome` must be a real name. The number is kept as written.
 */
export function renamedForHome(agentName: string, oldHome: string | null | undefined, newHome: string | null | undefined): string | null {
  if (!oldHome || !newHome || !oldHome.trim() || !newHome.trim()) return null
  const from = pcLabel(oldHome)
  const to = pcLabel(newHome)
  if (from === to) return null
  const m = new RegExp(`^${escapeRe(from)} (Agent [0-9]+)$`).exec(agentName)
  if (!m) return null
  const next = `${to} ${m[1]}`
  return next.length <= AGENT_NAME_MAX ? next : null
}

/** True when `name` is already the name of another agent of the floor (the same compare floors.ts makes: trimmed, any letter case). */
export function nameTaken(others: readonly string[], name: string): boolean {
  const w = name.trim().toLowerCase()
  return others.some(o => o.trim().toLowerCase() === w)
}

export type NameCheck = { ok: true; name: string } | { ok: false; why: string }

/** A new name for agent_rename: text, 1 to AGENT_NAME_MAX characters once trimmed, no control character. Nothing is cut: a name that is too long is refused. */
export function checkAgentName(raw: unknown): NameCheck {
  if (typeof raw !== 'string') return { ok: false, why: 'name is text' }
  const name = raw.trim()
  if (!name) return { ok: false, why: 'name is empty' }
  if (name.length > AGENT_NAME_MAX) return { ok: false, why: `name is longer than ${AGENT_NAME_MAX} characters` }
  if (/\p{Cc}|\p{Cf}|\p{Zl}|\p{Zp}/u.test(name)) return { ok: false, why: 'name holds a control or invisible character' }
  return { ok: true, name }
}
