import { EMBLEMS, LINUX_MARKS, type LinuxMark } from './marks.ts'

// F-436 (Linux CRM Files folder): the six ICONS of the status marks, as small SVG files. GNOME Files (and Thunar) draw a mark from `metadata::emblems` only when an icon of that NAME exists in the icon theme; the
// icons bench on the Z800 (6 Dec 2026) showed that the emblem-default / emblem-important the first look used do not exist in Adwaita 50, and that our own names DO draw (five of six in the first round, all six in the
// second) when the files are in the person's own icon folder: <XDG_DATA_HOME or ~/.local/share>/icons/hicolor/scalable/emblems/<name>.svg (hicolor is always consulted, whatever the theme). The person-run install
// command (install-items-run.ts) writes them, with its plan printed first, and removes only the ones that carry the marker below.

/** One whole line of every icon file: a file that has it is ours; one that has not is never touched. */
export const ICON_MARKER = '<!-- crm-files-emblem: written by Shubham Agentic; safe to delete -->'

const disc = (fill: string, inner: string): string => `<circle cx="8" cy="8" r="7" fill="${fill}" stroke="#ffffff" stroke-width="1"/>${inner}`

/** The drawing of each emblem name (marks.ts EMBLEMS): simple shapes, legible at 16 px. A test pins that every name of marks.ts has one and none is left over. */
const BODIES: Record<string, string> = {
  // only in the CRM (opening it downloads it): a cloud
  'crm-cloud': '<path d="M4.5 12.5a3 3 0 0 1-.4-5.97A4 4 0 0 1 11.8 6a3.3 3.3 0 0 1 .2 6.5z" fill="#4a90d9" stroke="#ffffff" stroke-width="1"/>',
  // here because it was opened, not kept: a grey disc
  'crm-local': disc('#8a8f98', '<circle cx="8" cy="8" r="2.4" fill="#ffffff"/>'),
  // always kept on this device: a green disc with a tick
  'crm-kept': disc('#2e9e5b', '<path d="M4.6 8.2l2.3 2.4 4.6-5" fill="none" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'),
  // on its way to this device: a blue disc with a down arrow
  'crm-coming': disc('#2f7fd8', '<path d="M8 4.2v6M5.4 8.2L8 10.8l2.6-2.6" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'),
  // could not be kept: a red disc with a mark
  'crm-failed': disc('#d64545', '<path d="M8 4.6v4.2" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"/><circle cx="8" cy="11.2" r="1" fill="#ffffff"/>'),
  // skipped by the ignore rules: a grey disc with a slash
  'crm-ignored': disc('#b9bdc4', '<path d="M4.8 11.2l6.4-6.4" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"/>'),
}

/** Every emblem name the marks use (marks.ts), sorted: the six icon files. */
export const EMBLEM_ICON_NAMES: readonly string[] = [...new Set(LINUX_MARKS.flatMap(m => EMBLEMS[m] ?? []))].sort()

/** The mark an emblem name stands for. */
export function markOfEmblem(name: string): LinuxMark | null {
  return LINUX_MARKS.find(m => EMBLEMS[m]?.includes(name)) ?? null
}

/** The whole text of one icon file. */
export function emblemSvg(name: string): string {
  const body = BODIES[name]
  if (body === undefined) throw new Error(`no icon is drawn for the emblem "${name}"`)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n${ICON_MARKER}\n${body}\n</svg>\n`
}

/** Is this file text one of ours (it has the marker as a whole line). */
export const iconIsOurs = (text: string): boolean => text.split('\n').includes(ICON_MARKER)

export const emblemFileName = (name: string): string => `${name}.svg`

/** The folder of the icons: <XDG_DATA_HOME or <home>/.local/share>/icons/hicolor/scalable/emblems (only an absolute XDG_DATA_HOME counts). */
export function emblemIconsDir(env: { home: string; xdgDataHome?: string }): string {
  const xdg = env.xdgDataHome
  const base = xdg && xdg.startsWith('/') ? xdg.replace(/\/+$/, '') : `${env.home.replace(/\/+$/, '')}/.local/share`
  return `${base}/icons/hicolor/scalable/emblems`
}

/** The icon names that have a drawing here (for the drift test). */
export const DRAWN_EMBLEM_NAMES: readonly string[] = Object.keys(BODIES).sort()
