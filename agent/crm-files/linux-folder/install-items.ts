import { EMBLEM_ICON_NAMES, emblemFileName, emblemIconsDir, emblemSvg, iconIsOurs, markOfEmblem } from './emblem-icons.ts'
import { CLIENT_SCRIPT_NAME } from './fuse-client-script.ts'
import { MARK_WORDS } from './marks.ts'
import { actionXml, mergeUca, quoteArg, removeUca, UCA_ACTIONS, ucaPath, type UcaVerb } from './thunar-actions.ts'

// F-436 (Linux CRM Files folder): the right-click items for Thunar and GNOME Files, as a PURE PLANNER: what would be written, changed or removed, and why, for the person to read BEFORE anything is written.
// (The Lead's word, 6 Dec: a command a person runs that PRINTS the plan and writes only with --yes; both file managers, each only if its program is found; Thunar is said to be unverified.) Nothing here touches a
// file: install-items-run.ts reads the files, asks which programs exist, prints this plan and applies it.
//
// Writes, never more than these: Thunar's own uca.xml (only OUR two <action> blocks are added or replaced; every other byte stays; a copy of the person's file is kept first), and two small shell scripts in
// GNOME Files' scripts folder. A file of the same name that is NOT ours (no marker line) is refused, never overwritten or removed. The client program the items run is NOT written here: the app writes it at every
// start of the FUSE folder (client-file.ts).

/** The second line of every script of ours: a file that has this line is ours; one that has not is never touched. */
export const NAUTILUS_MARKER = '# crm-files-app-script v1: written by Shubham Agentic; the app\'s remove step deletes this file. Do not edit.'

/** The menu labels of GNOME Files' scripts (the file names), by verb. */
export const NAUTILUS_SCRIPT_NAMES: Record<UcaVerb, string> = {
  keep: 'CRM Files - Keep on this device',
  free: 'CRM Files - Stop keeping on this device',
}

export interface ItemsEnv {
  home: string
  xdgConfigHome?: string
  xdgDataHome?: string
  /** The app's node program (absolute path). */
  node: string
  /** The client program the app writes at every start of the FUSE folder (absolute path). */
  clientFile: string
}

export interface FoundPrograms {
  thunar: boolean
  nautilus: boolean
}

/** What is on disk now; null = no such file. */
export interface ExistingItems {
  /** Thunar's uca.xml. */
  uca: string | null
  /** The files in GNOME Files' scripts folder that matter, by file name. */
  scripts: Record<string, string | null>
  /** Does the client program exist now. */
  clientFile: boolean
  /** The icon files of the marks that matter, by file name (crm-kept.svg); null or missing = no such file. */
  icons?: Record<string, string | null>
  /** Files that could not be read, or that must not be replaced (read-only, not a file): by path, the words. Such a file is REFUSED, never guessed at and never replaced. */
  problems?: Record<string, string>
}

export type ItemAction = 'create' | 'update' | 'remove' | 'unchanged' | 'refuse' | 'skip'

export interface PlanItem {
  what: 'thunar' | 'nautilus' | 'icons'
  action: ItemAction
  path: string
  /** The text to write (create, update). */
  content?: string
  /** The mode of a file made new (0o755 for a script). */
  mode?: number
  /** The text of the person's own file as it is now, to keep as `backupPath` before it is changed (only when that copy does not exist yet). */
  backupText?: string
  backupPath?: string
  /** Set by the command: the copy already exists from an earlier run, so no new one is made (the printout says so). */
  backupKept?: boolean
  /** Set by the command: the path is a link to this file: the file it points to is the one changed, the link stays. */
  linkTo?: string
  /** The folder of the file is made too when it is missing. */
  makesFolder?: string
  /** What the printout shows of the content (Thunar: our two blocks only, not the person's other actions). */
  shown?: string
  note: string
}

export interface Plan {
  verb: 'install' | 'remove'
  items: PlanItem[]
  notes: string[]
}

/** GNOME Files' scripts folder (the menu items are the files in it). */
export const scriptsDir = (env: ItemsEnv): string => {
  const xdg = env.xdgDataHome
  const base = xdg && xdg.startsWith('/') ? xdg.replace(/\/+$/, '') : `${env.home.replace(/\/+$/, '')}/.local/share`
  return `${base}/nautilus/scripts`
}

const absolute = (p: string): boolean => p.startsWith('/') && !/[\0\r\n]/.test(p)

/** The text of one GNOME Files script: the selected files' ABSOLUTE paths come in NAUTILUS_SCRIPT_SELECTED_FILE_PATHS (one per line, local files only), split at line breaks only, and handed to the client. */
export function nautilusScript(verb: UcaVerb, node: string, clientFile: string): string {
  if (!absolute(node) || !absolute(clientFile)) throw new Error('the node program and the client program must be absolute paths on one line')
  return [
    '#!/bin/sh',
    NAUTILUS_MARKER,
    "IFS='",
    "'",
    'set -f',
    'set -- $NAUTILUS_SCRIPT_SELECTED_FILE_PATHS',
    '[ "$#" -gt 0 ] || exit 0',
    `exec ${quoteArg(node)} ${quoteArg(clientFile)} ${verb} "$@"`,
    '',
  ].join('\n')
}

const ours = (text: string): boolean => text.split('\n').includes(NAUTILUS_MARKER)

const UNVERIFIED_THUNAR = 'Thunar: UNVERIFIED. No PC with Thunar (XFCE) exists yet, so this was never seen working there. Thunar reads its custom actions when it starts: quit it once (thunar -q) and open it again; QUIT THUNAR BEFORE you apply this, because a Thunar that is still open writes its own copy of the file when its actions are edited in its dialog, and that would overwrite ours. The items show for EVERY file in Thunar (it cannot limit an action to a folder); outside the CRM Files folder they do nothing.'
const UNVERIFIED_NAUTILUS = 'GNOME Files: the Scripts menu was seen working on version 50.2.2 in a private test on the Z800 (not yet on the real desktop). It needs NO restart for the scripts: a new script shows at the next right-click on a FILE, under Scripts (not in the empty-area menu). The items show in every folder and do nothing outside the CRM Files folder.'
const ICONS_NOTE = 'Marks: GNOME Files draws a mark only when its icon exists in the icon theme (seen in a private test); Thunar is expected to do the same but was never tried. These six small icon files (crm-cloud, crm-local, crm-kept, crm-coming, crm-failed, crm-ignored) are found by name in your own icon folder whatever the theme is. A folder that is already open shows a CHANGED mark after F5, or after you leave the folder and come back.'
const CLIENT_MISSING =`The client program (${CLIENT_SCRIPT_NAME}) does not exist yet: the app writes it when the FUSE folder starts ("crmLinuxFolder": "fuse" in config.json, then Start on the CRM Files page). Until then the items do nothing.`

export function planInstall(env: ItemsEnv, found: FoundPrograms, existing: ExistingItems): Plan {
  const items: PlanItem[] = []
  const notes: string[] = []
  const helper = [env.node, env.clientFile]
  if (!absolute(env.node) || !absolute(env.clientFile)) throw new Error('the node program and the client program must be absolute paths on one line')

  const uca = ucaPath({ XDG_CONFIG_HOME: env.xdgConfigHome }, env.home)
  if (!found.thunar) {
    items.push({ what: 'thunar', action: 'skip', path: uca, note: 'thunar was not found on this PC: nothing to do for Thunar' })
  } else {
    const merged = mergeUca(existing.uca, helper)
    const shown = UCA_ACTIONS.map(a => actionXml(a, helper)).join('\n')
    const bad = existing.problems?.[uca]
    if (bad) {
      items.push({ what: 'thunar', action: 'refuse', path: uca, note: bad })
    } else if (!merged.ok) {
      items.push({ what: 'thunar', action: 'refuse', path: uca, note: `${merged.reason}` })
    } else if (existing.uca === null || existing.uca.trim() === '') {
      items.push({ what: 'thunar', action: 'create', path: uca, content: merged.xml, mode: 0o644, shown, makesFolder: uca.slice(0, uca.lastIndexOf('/')), note: 'a new file with our two actions' })
    } else if (merged.changed) {
      items.push({
        what: 'thunar',
        action: 'update',
        path: uca,
        content: merged.xml,
        shown,
        backupText: existing.uca,
        backupPath: `${uca}.crm-files-backup`,
        note: 'our two actions are added or replaced; every other action and byte stays; a copy of the file as it is now is kept first (if no copy exists yet)',
      })
    } else {
      items.push({ what: 'thunar', action: 'unchanged', path: uca, note: 'our two actions are already there as they should be' })
    }
    notes.push(UNVERIFIED_THUNAR)
  }

  const dir = scriptsDir(env)
  if (!found.nautilus) {
    items.push({ what: 'nautilus', action: 'skip', path: dir, note: 'nautilus (GNOME Files) was not found on this PC: nothing to do for it' })
  } else {
    for (const verb of ['keep', 'free'] as const) {
      const name = NAUTILUS_SCRIPT_NAMES[verb]
      const file = `${dir}/${name}`
      const text = nautilusScript(verb, env.node, env.clientFile)
      const cur = existing.scripts[name] ?? null
      const bad = existing.problems?.[file]
      if (bad) items.push({ what: 'nautilus', action: 'refuse', path: file, note: bad })
      else if (cur === null) items.push({ what: 'nautilus', action: 'create', path: file, content: text, mode: 0o755, shown: text, makesFolder: dir, note: 'a new script' })
      else if (cur === text) items.push({ what: 'nautilus', action: 'unchanged', path: file, note: 'already there as it should be' })
      // I3 (Agent 14): a script that carries our marker but differs from what we write now may be an older one of ours OR one the person edited: a copy is kept first (never overwritten)
      else if (ours(cur)) items.push({ what: 'nautilus', action: 'update', path: file, content: text, mode: 0o755, shown: text, backupText: cur, backupPath: `${file}.crm-files-backup`, note: 'our script, rewritten (it differs from what is written now: an older one, or edited by hand; a copy is kept first if no copy exists yet)' })
      else items.push({ what: 'nautilus', action: 'refuse', path: file, note: 'a file with this name is already there and is not ours: it is left alone' })
    }
    notes.push(UNVERIFIED_NAUTILUS)
  }

  // the six icons of the marks: GNOME Files and Thunar draw a mark only when its icon exists in the theme; ours are found by name in the person's own hicolor folder (the icons bench, 6 Dec)
  const iconDir = emblemIconsDir(env)
  if (!found.thunar && !found.nautilus) {
    items.push({ what: 'icons', action: 'skip', path: iconDir, note: 'no file manager was found on this PC: no mark would be drawn, so the icons are not written' })
  } else {
    for (const name of EMBLEM_ICON_NAMES) {
      const file = `${iconDir}/${emblemFileName(name)}`
      const text = emblemSvg(name)
      const cur = existing.icons?.[emblemFileName(name)] ?? null
      const bad = existing.problems?.[file]
      const mark = markOfEmblem(name)
      const what = mark ? `the "${mark}" mark: ${MARK_WORDS[mark]}` : 'a mark'
      if (bad) items.push({ what: 'icons', action: 'refuse', path: file, note: bad })
      else if (cur === null) items.push({ what: 'icons', action: 'create', path: file, content: text, mode: 0o644, makesFolder: iconDir, note: `a new icon for ${what}` })
      else if (cur === text) items.push({ what: 'icons', action: 'unchanged', path: file, note: 'already there as it should be' })
      else if (iconIsOurs(cur)) items.push({ what: 'icons', action: 'update', path: file, content: text, mode: 0o644, backupText: cur, backupPath: `${file}.crm-files-backup`, note: `our icon for ${what}, rewritten (it differs from what is written now: an older one, or edited by hand; a copy is kept first if no copy exists yet)` })
      else items.push({ what: 'icons', action: 'refuse', path: file, note: 'a file with this name is already there and is not ours: it is left alone' })
    }
    notes.push(ICONS_NOTE)
  }
  if (!existing.clientFile) notes.push(CLIENT_MISSING)
  return { verb: 'install', items, notes }
}

/** Takes OUR items away again. Works whether or not the programs are found (the files may be left from before). The client program is left: the app rewrites it at every start and it does nothing by itself. */
export function planRemove(env: ItemsEnv, _found: FoundPrograms, existing: ExistingItems): Plan {
  const items: PlanItem[] = []
  const notes: string[] = []
  const uca = ucaPath({ XDG_CONFIG_HOME: env.xdgConfigHome }, env.home)
  if (existing.problems?.[uca]) {
    items.push({ what: 'thunar', action: 'refuse', path: uca, note: existing.problems[uca] })
  } else if (existing.uca === null) {
    items.push({ what: 'thunar', action: 'unchanged', path: uca, note: 'there is no such file' })
  } else {
    const r = removeUca(existing.uca)
    if (!r.ok) items.push({ what: 'thunar', action: 'refuse', path: uca, note: r.reason })
    else if (!r.changed) items.push({ what: 'thunar', action: 'unchanged', path: uca, note: 'none of our actions is in it' })
    else items.push({ what: 'thunar', action: 'update', path: uca, content: r.xml, backupText: existing.uca, backupPath: `${uca}.crm-files-backup`, note: 'only our two actions are taken out; every other action and byte stays; a copy of the file as it is now is kept first (if no copy exists yet)' })
  }
  const dir = scriptsDir(env)
  for (const verb of ['keep', 'free'] as const) {
    const name = NAUTILUS_SCRIPT_NAMES[verb]
    const file = `${dir}/${name}`
    const cur = existing.scripts[name] ?? null
    const bad = existing.problems?.[file]
    if (bad) items.push({ what: 'nautilus', action: 'refuse', path: file, note: bad })
    else if (cur === null) items.push({ what: 'nautilus', action: 'unchanged', path: file, note: 'there is no such file' })
    // I3: a script of ours that is NOT exactly what is written now (edited by hand, or an older one) is copied before it is deleted
    else if (ours(cur) && cur !== nautilusScript(verb, env.node, env.clientFile)) items.push({ what: 'nautilus', action: 'remove', path: file, backupText: cur, backupPath: `${file}.crm-files-backup`, note: 'our script is deleted (it differs from what is written now: an older one, or edited by hand; a copy is kept first if no copy exists yet)' })
    else if (ours(cur)) items.push({ what: 'nautilus', action: 'remove', path: file, note: 'our script is deleted' })
    else items.push({ what: 'nautilus', action: 'skip', path: file, note: 'a file with this name is there and is not ours: it is left alone' })
  }
  // the six icons: only the files that carry our marker; the folders they were in stay
  const iconDir = emblemIconsDir(env)
  for (const name of EMBLEM_ICON_NAMES) {
    const file = `${iconDir}/${emblemFileName(name)}`
    const cur = existing.icons?.[emblemFileName(name)] ?? null
    const bad = existing.problems?.[file]
    if (bad) items.push({ what: 'icons', action: 'refuse', path: file, note: bad })
    else if (cur === null) items.push({ what: 'icons', action: 'unchanged', path: file, note: 'there is no such file' })
    else if (iconIsOurs(cur) && cur !== emblemSvg(name)) items.push({ what: 'icons', action: 'remove', path: file, backupText: cur, backupPath: `${file}.crm-files-backup`, note: 'our icon is deleted (it differs from what is written now: an older one, or edited by hand; a copy is kept first if no copy exists yet)' })
    else if (iconIsOurs(cur)) items.push({ what: 'icons', action: 'remove', path: file, note: 'our icon is deleted' })
    else items.push({ what: 'icons', action: 'skip', path: file, note: 'a file with this name is there and is not ours: it is left alone' })
  }
  notes.push('Left on purpose: the client program (the app rewrites it at every start of the FUSE folder; it does nothing by itself), the "crmLinuxFolder" line in config.json, the emblem notes the desktop keeps for files it has seen in the folder, and every copy named *.crm-files-backup (your own text as it was before we changed it, mode 600, never shown as a menu item: delete them by hand when you no longer need them). The folders stay as they are, only our files are taken out of them: ' + `${iconDir} and ${dir}.`)
  return { verb: 'remove', items, notes }
}

const WORD: Record<ItemAction, string> = { create: 'CREATE   ', update: 'CHANGE   ', remove: 'DELETE   ', unchanged: 'SAME     ', refuse: 'REFUSED  ', skip: 'SKIPPED  ' }

/** The plan as the text the person reads. `written` says whether it was applied (the header says so either way: never a doubt about whether anything was written). */
export function renderPlan(plan: Plan, written: boolean | 'none'): string {
  // 'none': there was nothing to do (everything is already as it should be, or nothing was found): the header must not ask for --yes then
  const state = written === 'none' ? ' (nothing to do: NOTHING was written)' : written ? ' (APPLIED)' : ' (NOTHING was written: add --yes to do it)'
  const lines: string[] = [`CRM Files right-click items: ${plan.verb === 'install' ? 'INSTALL' : 'REMOVE'} plan${state}`, '']
  const folderSaid = new Set<string>()
  for (const i of plan.items) {
    lines.push(`${i.what === 'thunar' ? 'Thunar  ' : i.what === 'icons' ? 'Icons   ' : 'Files   '} ${WORD[i.action]}${i.path}${i.mode ? `  (mode ${i.mode.toString(8)})` : ''}`)
    lines.push(`         ${i.note}`)
    if (i.linkTo) lines.push(`         (a link to ${i.linkTo}: ${i.action === 'remove' ? 'only the link is deleted' : 'the file it points to is changed and the link stays'})`)
    // L3 (Agent 14): said ONCE per folder (the six icons share one)
    if (i.makesFolder && (i.action === 'create' || i.action === 'update') && !folderSaid.has(i.makesFolder)) {
      folderSaid.add(i.makesFolder)
      lines.push(`         (the folder ${i.makesFolder} is made if it is missing)`)
    }
    // I2: say whether a NEW copy is made or an earlier one stays
    if (i.backupPath && (i.action === 'update' || i.action === 'create' || i.action === 'remove')) lines.push(i.backupKept ? `         (an earlier copy stays as it is, no new one is made: ${i.backupPath})` : `         (a copy of the file as it is now: ${i.backupPath})`)
    if (i.shown && (i.action === 'create' || i.action === 'update')) lines.push(...i.shown.split('\n').map(l => `         | ${l}`))
  }
  if (plan.notes.length > 0) lines.push('', ...plan.notes.map(n => `* ${n}`))
  return lines.join('\n') + '\n'
}

export const planHasRefusal = (plan: Plan): boolean => plan.items.some(i => i.action === 'refuse')
export const planHasWork = (plan: Plan): boolean => plan.items.some(i => i.action === 'create' || i.action === 'update' || i.action === 'remove')
