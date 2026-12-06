import { actionsFor, type LinuxMark } from './marks.ts'

// F-436 (Linux CRM Files folder), slice 1: the THUNAR half of the right-click items, as PURE text functions (no Thunar, no Linux, no files touched): the two custom actions "Keep on this device" and
// "Stop keeping on this device" as <action> blocks of Thunar's own file ~/.config/Thunar/uca.xml, and a merge that adds or replaces ONLY our blocks and never touches anything else in the person's file.
//
// What the Thunar source says (plugins/thunar-uca/thunar-uca-model.c and uca.xml.in, read 6 Dec 2026; no XFCE PC existed to try it on, so the spike's "Thunar uca action" row stays UNKNOWN until one does):
//   - The file is xfce_resource_lookup(CONFIG, "Thunar/uca.xml"): <XDG_CONFIG_HOME or ~/.config>/Thunar/uca.xml. Thunar itself REWRITES the whole file when a person edits actions in its dialog (it keeps every
//     action, drops comments), so our blocks must be in Thunar's own shape and survive that rewrite: same elements, same order (icon, name, submenu, unique-id, command, description, range, patterns, flags).
//   - The model reads the file once when it loads (no file monitor in the source): after we write it, Thunar must be restarted (thunar -q) before the items show. Unverified on a real Thunar.
//   - NO action can be limited to a folder: only by file type, name pattern and the number of selected items. So the items appear for EVERY file in Thunar; the command (a helper the agent installs) must
//     answer quietly and do nothing for a path that is not inside the CRM Files folder.
//   - <command> is split into arguments (not run through a shell): a path with a space needs quotes. %F = every selected file, as a local path (the folder is a local FUSE mount, so it has one).
//     A command with %F is offered for a selection of many files. An EMPTY <range> means any number; "1-" would mean 1..0 and hide the item (strtod of "" is 0), so never use it.
//   - unique-id is any non-empty text (it becomes part of a GTK accelerator path); Thunar makes "<time>-<n>" ones itself. Ours start with "crm-files-" so a merge can find exactly our own blocks.

export const UCA_ID_PREFIX = 'crm-files-'

export type UcaVerb = 'keep' | 'free'

export interface UcaAction {
  id: string
  verb: UcaVerb
  name: string
  description: string
  /** A theme icon that every common icon theme has (our own emblem icons are for the file emblems, not for a menu). */
  icon: string
}

export const UCA_ACTIONS: readonly UcaAction[] = [
  {
    id: `${UCA_ID_PREFIX}keep`,
    verb: 'keep',
    name: 'Keep on this device',
    description: 'CRM Files: always keep the selected files on this PC (nothing else in the CRM changes).',
    icon: 'document-save',
  },
  {
    id: `${UCA_ID_PREFIX}free`,
    verb: 'free',
    // W3 (Agent 14): this item only stops KEEPING; the offline store frees the room by its own rules when it needs it, so the words say exactly that (the id stays, so a merge replaces the old block)
    name: 'Stop keeping on this device',
    description: 'CRM Files: stop keeping the selected files on this PC. They stay in the CRM, and the app frees the space when it needs room.',
    icon: 'edit-clear',
  },
]

/** Which of the two items the status mark of an item offers (the same answer the GNOME Files adapter uses, from marks.ts). */
export function verbsFor(mark: LinuxMark): UcaVerb[] {
  const a = actionsFor(mark)
  const out: UcaVerb[] = []
  if (a.keep) out.push('keep')
  if (a.free) out.push('free')
  return out
}

/** Thunar's file for the custom actions. `env` is process.env; `home` is the person's home folder; always "/" separators (this is Linux). */
export function ucaPath(env: { XDG_CONFIG_HOME?: string }, home: string): string {
  const xdg = env.XDG_CONFIG_HOME
  const base = xdg && xdg.startsWith('/') ? xdg.replace(/\/+$/, '') : `${home.replace(/\/+$/, '')}/.config`
  return `${base}/Thunar/uca.xml`
}

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** One argument of a command line that Thunar splits (POSIX-style quotes): always in single quotes, a quote inside as '\''. */
export function quoteArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * The command of one action: our helper program, the verb, then every selected file. `helper` is the helper's absolute path, OR (S4, Agent 14's second read) the program and its script as two parts
 * (the app's node and the client script: [node, script]), each quoted on its own.
 */
export function commandFor(helper: string | readonly string[], verb: UcaVerb): string {
  const parts = typeof helper === 'string' ? [helper] : [...helper]
  if (parts.length === 0 || parts.some(p => !p.startsWith('/') || /[\0\r\n]/.test(p))) throw new Error('the helper must be an absolute path on one line')
  // U2: Thunar expands %F, %d, %f and the like in the command text, so a literal "%" in the helper's own path is written "%%" (the desktop-entry rule), or it would be taken for a field code
  return `${parts.map(p => quoteArg(p).replace(/%/g, '%%')).join(' ')} ${verb} %F`
}

const ALL_TYPES = ['directories', 'audio-files', 'image-files', 'other-files', 'text-files', 'video-files'] as const

/** One <action> block in the shape and order Thunar writes itself (tab indented). */
export function actionXml(a: UcaAction, helper: string | readonly string[]): string {
  const lines = [
    '<action>',
    `\t<icon>${xmlEscape(a.icon)}</icon>`,
    `\t<name>${xmlEscape(a.name)}</name>`,
    '\t<submenu></submenu>',
    `\t<unique-id>${xmlEscape(a.id)}</unique-id>`,
    `\t<command>${xmlEscape(commandFor(helper, a.verb))}</command>`,
    `\t<description>${xmlEscape(a.description)}</description>`,
    '\t<range></range>',
    '\t<patterns>*</patterns>',
    ...ALL_TYPES.map(t => `\t<${t}/>`),
    '</action>',
  ]
  return lines.join('\n')
}

const HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n'

/** Every one of our <action> blocks (the ones whose unique-id starts with our prefix) plus the line break after it. */
const OURS = new RegExp(`[ \\t]*<action>(?:(?!</action>|<action>)[\\s\\S])*?<unique-id>\\s*${UCA_ID_PREFIX}[^<]*</unique-id>[\\s\\S]*?</action>[ \\t]*\\r?\\n?`, 'g')

export type UcaResult = { ok: true; xml: string; changed: boolean } | { ok: false; reason: string }

const rootProblem = (xml: string): string | null => {
  const open = xml.match(/<actions(\s[^>]*)?>/g)?.length ?? 0
  const close = xml.match(/<\/actions>/g)?.length ?? 0
  if (open !== 1 || close !== 1) return 'the file does not have exactly one <actions> element: it is not changed'
  if (xml.indexOf('</actions>') < xml.search(/<actions(\s[^>]*)?>/)) return 'the <actions> element is the wrong way round: the file is not changed'
  // U1 (Agent 14): a damaged or hand-edited file with an <action> that is never closed (or closed twice) would have a person's action swallowed together with ours: such a file is refused, not guessed at
  const opens = xml.match(/<action[\s>]/g)?.length ?? 0
  const closes = xml.match(/<\/action>/g)?.length ?? 0
  if (opens !== closes) return 'the file has an <action> that is not closed (or closed twice): it is not changed'
  return null
}

/**
 * The uca.xml text with OUR two actions in it: every block of ours (by unique-id prefix) is dropped and the current two are added at the end; every other action, and everything else, stays
 * byte for byte. `existing` null or empty means there is no file yet. A file that is not recognisably Thunar's is refused, never overwritten. Running it again on its own result changes nothing.
 */
export function mergeUca(existing: string | null | undefined, helper: string | readonly string[]): UcaResult {
  const ours = UCA_ACTIONS.map(a => actionXml(a, helper)).join('\n') + '\n'
  if (existing === null || existing === undefined || existing.trim() === '') {
    const xml = `${HEADER}<actions>\n${ours}</actions>\n`
    return { ok: true, xml, changed: true }
  }
  const problem = rootProblem(existing)
  if (problem) return { ok: false, reason: problem }
  const without = existing.replace(OURS, '')
  const at = without.indexOf('</actions>')
  const lineStart = without.lastIndexOf('\n', at - 1) + 1
  const head = without.slice(0, at)
  // </actions> normally stands on its own line: put ours before that line; a file with it after other text on the same line gets a line break first
  const insertAt = head.slice(lineStart).trim() === '' ? lineStart : at
  const prefix = insertAt === at && !head.endsWith('\n') ? '\n' : ''
  const xml = `${without.slice(0, insertAt)}${prefix}${ours}${without.slice(insertAt)}`
  return { ok: true, xml, changed: xml !== existing }
}

/** The uca.xml text without our blocks (turning the folder's Thunar items off); everything else byte for byte. */
export function removeUca(existing: string): UcaResult {
  const problem = rootProblem(existing)
  if (problem) return { ok: false, reason: problem }
  const xml = existing.replace(OURS, '')
  return { ok: true, xml, changed: xml !== existing }
}
