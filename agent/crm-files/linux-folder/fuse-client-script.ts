import { CONTROL_REASONS } from './fuse-control.ts'

/** How long the client waits for the app's answer (ms): more than the control server gives its handler (60 s). */
export const DEFAULT_WAIT_MS = 75_000

/** Said after a successful Keep or Stop keeping (the icons bench, 6 Dec): GNOME Files redraws the marks of an open folder only when the view is refreshed (F5), when the person leaves the folder and comes back, or when it is closed and opened again. */
export const REFRESH_HINT = 'Press F5 to refresh the marks.'

// F-436 (Linux CRM Files folder), slice 1: the TINY CLIENT the file-manager adapters run (a Thunar custom action, a Nautilus script): the text of one small node program that sends ONE request line to the agent's
// control socket and shows the answer. It is generated here so the socket's path and the one reason it must stay quiet about are written in by the agent, never typed by a person, and it is tested by running it
// against the real server on Linux. The agent will write it into its own state folder (nothing system-wide, no package, no curl or nc needed: it is run by the app's own node). Dormant: nothing installs it yet.
//
// What it does, and does NOT do:
//   - it sends {op:"keep"|"free", paths:[...]} (the paths Thunar or Nautilus gives it) to the unix socket and reads one line back; it never connects to anything else (no TCP, no HTTP).
//   - the items show for EVERY file in Thunar, so a path outside the CRM Files folder is expected: when every path of the request was outside, it says NOTHING and exits 0. Only the agent decides what is inside.
//   - the agent not running (no socket) is silent too: nothing is shown, nothing is retried.
//   - it shows a short notice with notify-send when there is one (and always writes it to its own standard output): what was kept, or why something could not be.

/** The program's source, with the socket path, the quiet reason and how long to wait for an answer written in as JSON text. */
export function clientScriptFor(socketPath: string, opt: { waitMs?: number } = {}): string {
  if (!socketPath.startsWith('/') || /[\0\r\n]/.test(socketPath)) throw new Error('the socket path must be an absolute path on one line')
  // S1 (Agent 14's second read): longer than the control server's own limit for its handler (60 s), so the server's "taking too long" answer arrives before the client gives up
  const waitMs = Math.max(1_000, Math.floor(opt.waitMs ?? DEFAULT_WAIT_MS))
  return [
    '// CRM Files: asks the app to keep or stop keeping the selected files on this device. Written by the app; do not edit.',
    "import net from 'node:net'",
    "import { execFile } from 'node:child_process'",
    "import { existsSync } from 'node:fs'",
    "import os from 'node:os'",
    `const SOCKET = ${JSON.stringify(socketPath)}`,
    `const OUTSIDE = ${JSON.stringify(CONTROL_REASONS.outside)}`,
    `const WAIT = ${waitMs}`,
    `const HINT = ${JSON.stringify(REFRESH_HINT)}`,
    // L2 (Agent 14): the hint is only TRUE when the marks exist: our icons are in the person's own icon folder (the install command wrote them; see emblem-icons.ts for the folder rule)
    'const xdg = process.env.XDG_DATA_HOME',
    "const ICON = (xdg && xdg.startsWith('/') ? xdg : os.homedir() + '/.local/share') + '/icons/hicolor/scalable/emblems/crm-kept.svg'",
    'const [verb, ...paths] = process.argv.slice(2)',
    "if ((verb !== 'keep' && verb !== 'free') || paths.length === 0) process.exit(2)",
    "const base = p => String(p).split('/').filter(Boolean).pop() ?? p",
    'const say = text => {',
    '  console.log(text)',
    "  const body = text.replace(/&/g, '&amp;').replace(/</g, '&lt;')",
    // S5 (Agent 14's second read): a CRM file name that begins with a dash or holds markup must not become an option or a notification link: after "--" everything is text, and & and < are escaped
    "  execFile('notify-send', ['--', 'CRM Files', body], () => process.exit(0))",
    '  setTimeout(() => process.exit(0), 2000).unref()',
    '}',
    'const c = net.connect(SOCKET)',
    "let out = ''",
    'let connected = false',
    'let over = false',
    'const finish = fn => {',
    '  if (over) return',
    '  over = true',
    '  fn()',
    '}',
    "const noAnswer = () => finish(() => say('No answer from the app. Try again in a moment.'))",
    "c.on('connect', () => (connected = true))",
    '// the app not running (nothing to connect to) is silent; a connection that was made and then gave no answer is NOT',
    "c.on('error', () => (connected ? noAnswer() : process.exit(0)))",
    "c.on('data', d => (out += d.toString('utf8')))",
    'setTimeout(noAnswer, WAIT).unref()',
    "c.on('close', () => finish(() => {",
    '  let r',
    '  try {',
    '    r = JSON.parse(out)',
    '  } catch {',
    '    return connected ? say("No answer from the app. Try again in a moment.") : process.exit(0)',
    '  }',
    '  const inside = (Array.isArray(r?.results) ? r.results : []).filter(x => x && x.reason !== OUTSIDE)',
    '  if (inside.length === 0) return r && r.ok === false && r.reason ? say(String(r.reason)) : process.exit(0)',
    '  const failed = inside.filter(x => !x.ok)',
    '  if (failed.length > 0) return say(failed.slice(0, 5).map(x => base(x.path) + ": " + x.reason).join("\\n"))',
    "  const summary = verb === 'keep' ? 'Kept on this device: ' + inside.length + (inside.length === 1 ? ' item.' : ' items.') : 'Stopped keeping on this device: ' + inside.length + (inside.length === 1 ? ' item.' : ' items.')",
    // S5: the answer's own note (for example what stays kept inside a folder) reaches the person too
    "  const notes = [...new Set(inside.map(x => x.note).filter(n => typeof n === 'string' && n))]",
    "  say((notes.length > 0 ? summary + ' ' + notes.join(' ') : summary) + (existsSync(ICON) ? ' ' + HINT : ''))",
    '}))',
    "c.write(JSON.stringify({ op: verb, paths }) + '\\n')",
    '',
  ].join('\n')
}

/** The command line an adapter runs for one verb: the app's node, the script, the verb, then the selected files (the adapter adds them). Absolute paths only; the adapters quote them. */
export function clientCommandFor(nodePath: string, scriptPath: string, verb: 'keep' | 'free'): string[] {
  for (const p of [nodePath, scriptPath]) if (!p.startsWith('/') || /[\0\r\n]/.test(p)) throw new Error('the paths must be absolute and on one line')
  return [nodePath, scriptPath, verb]
}

/**
 * T5 (Agent 14's wiring read): the client script is written under this name. It MUST end in .mjs: it is run as `<node> <script> keep %F` and its imports are ES modules, which node only takes from a .mjs file (or a
 * package that says "type": "module": the state folder has none). The install step (Lead's word first: it writes files) uses this name and clientScriptPath.
 */
export const CLIENT_SCRIPT_NAME = 'crm-files-client.mjs'

/** Where the install step writes the script: inside the app's own state folder (never a shared place). */
export const clientScriptPath = (stateDir: string): string => `${stateDir.replace(/\/+$/, '')}/${CLIENT_SCRIPT_NAME}`
