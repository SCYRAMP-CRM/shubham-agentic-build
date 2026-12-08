import { CODEX_PIN } from '../../shared/tool-versions.ts'
import { log } from '../log.ts'
import { findCodex } from '../codex/find.ts'
import { installPinned } from '../tools/install.ts'
import { toolsRoot } from '../tools/pinned.ts'

// F-467 S1: puts the app's own pinned Codex CLI (shared/tool-versions.ts CODEX_PIN) in <state>/tools/codex/<version>/. Safe to run again: it does nothing when the right one is there.
// A running app notices it at the next chat start. The Dependencies page's "Install the app's copy" does the same.
//   --file <package.tgz>   use the package file you already have (the offline way, e.g. sent by Taildrop); it is checked the same way: sha512, the program's sha256 and --version
//                          The file is the platform package of @openai/codex (codex-<version>-win32-x64.tgz or -linux-x64.tgz).

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  if (i < 0) return undefined
  const value = process.argv[i + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`)
  return value
}

const setup = log.child('setup')
try {
  const r = await installPinned({ root: toolsRoot(), pin: CODEX_PIN, file: flag('--file'), ownVersion: () => findCodex(process.env, { pinned: false })?.version ?? null, log: setup })
  setup.info(r.changed ? `done: Codex ${r.version} (${r.source}) is at ${r.path}` : `Codex ${r.version} is already at ${r.path}; nothing to do`)
} catch (e) {
  setup.error(e instanceof Error ? e.message : String(e))
  process.exitCode = 1
}
