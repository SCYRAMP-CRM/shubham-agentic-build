import { readFileSync } from 'node:fs'
import { apiError } from '../api.ts'
import { writeAtomic } from '../config.ts'

// TRIAD memory step 4: the hub's choice "Ask for an agent when starting a chat" (F-396), one small file in the app's state folder (agent-ask.json), shown with the other chat choices in Settings > Chats. It behaves like
// chat-settings.ts (F-345) on purpose, and is a file of its own so that one's single key and strict readers stay exactly as they were: a MISSING file means nobody chose (the default: ON); an UNREADABLE one (any other
// read error, not JSON, not the one boolean) means the choice is not known, so the SAFE state is the OLD way (OFF: no step, no link) until an owner chooses again, said on the page and in the hub log.

export interface AskSetting {
  askForAgent: boolean
}
export const DEFAULT_ASK_SETTING: Readonly<AskSetting> = Object.freeze({ askForAgent: true })

export function createAgentAskSetting(file: string) {
  let value: AskSetting = { ...DEFAULT_ASK_SETTING }
  let unreadable = false
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 1 && 'askForAgent' in raw && typeof raw.askForAgent === 'boolean') value = { askForAgent: raw.askForAgent }
    else unreadable = true
  } catch (e) {
    // Only "there is no such file" is the not-yet-made choice; anything else is a choice we could not read.
    if (!(e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT')) unreadable = true
  }
  if (unreadable) value = { askForAgent: false }
  return {
    /** Whether a new chat asks for an agent now. */
    enabled: (): boolean => value.askForAgent,
    /** True while the saved choice could not be read: the old way until a choice is saved again. */
    unreadable: (): boolean => unreadable,
    set(raw: unknown): { askForAgent: boolean } {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1 || !('enabled' in raw) || typeof raw.enabled !== 'boolean') throw apiError(400, 'Expected {enabled: true or false}')
      const next = { askForAgent: raw.enabled }
      // After an unreadable file the choice is written even when it equals the safe value in force, so the file is whole again.
      if (unreadable || next.askForAgent !== value.askForAgent) {
        // A failed save must not pretend that the new choice took effect.
        writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
        value = next
        unreadable = false
      }
      return { ...value }
    },
  }
}
export type AgentAskSetting = ReturnType<typeof createAgentAskSetting>
