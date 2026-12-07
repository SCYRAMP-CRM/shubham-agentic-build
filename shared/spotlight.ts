// F-063: the search bar (Ctrl+B / Cmd+B). What it lists, how a typed word narrows and orders it, and
// what is remembered, as plain functions; the view (src/spotlight/) only draws and runs them.

export type SpotKind = 'page' | 'floor' | 'chat' | 'action'

/** What choosing a row does. Nothing here presses a button: Update now only goes to Build. */
export type SpotRun =
  | { type: 'go'; to: string }
  | { type: 'mode'; mode: 'system' | 'light' | 'dark' }
  | { type: 'theme'; id: string }
  | { type: 'crm-full' }

export interface SpotItem {
  /** Stable across sessions: recents are kept by it ("page:/chats", "chat:<agent id>"). */
  id: string
  kind: SpotKind
  label: string
  /** The line under the label. */
  hint: string
  /** More words that find it without showing (a floor's chats' names, "dark" for the dark mode). */
  words?: string
  run: SpotRun
}

export const KIND_LABEL: Record<SpotKind, string> = { page: 'Pages', floor: 'Floors', chat: 'Chats', action: 'Actions' }

/**
 * Ctrl+B, or Cmd+B on a Mac. Alt+B is the CRM's (F-054), Shift or Alt with it is another shortcut,
 * and Ctrl+Alt is AltGr on many keyboards. The physical key is used (a layout that moves B still has
 * it), with the typed letter as the fallback for a layout where the code differs.
 */
export function isSpotlightShortcut(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; code: string; key: string }): boolean {
  if (e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey)) return false
  return e.code === 'KeyB' || e.key === 'b' || e.key === 'B'
}

/**
 * Where the keyboard focus goes when the search opens (Shubham's order o5188, "When I click on page menu my keyboard automatically opens, don't want that; until I click on it, it shouldn't open", F-218; F-458
 * made the search the way every page is opened, so it must keep that rule): on a touch screen (its main pointer a finger: `coarse`, at any width) the LIST takes the focus, so the phone's keyboard stays
 * down until the field is tapped and the pages show; the search FIELD takes it on a computer (a fine pointer) and always when the bar was opened with the keyboard shortcut (`byKey`: a real keyboard is there). Pure.
 */
export const spotlightFocusTarget = (o: { coarse: boolean; byKey: boolean }): 'list' | 'field' => (o.coarse && !o.byKey ? 'list' : 'field')

/** The ids the focus goes to (src/spotlight/Spotlight.tsx draws them). */
export const SPOTLIGHT_FOCUS_IDS = { list: 'spotlight-list', field: 'spotlight-field' } as const

/**
 * The bar's own opening focus (Radix's onOpenAutoFocus): the dialog's own choice (the first field) is stopped, and the element `spotlightFocusTarget` names takes the focus, without scrolling. `byId` is
 * `(id) => document.getElementById(id)` in the page. Returns what it chose, for the test.
 */
export function focusSpotlightFirst(
  event: { preventDefault(): void },
  byId: (id: string) => { focus(options?: { preventScroll?: boolean }): void } | null,
  o: { coarse: boolean; byKey: boolean },
): 'list' | 'field' {
  event.preventDefault()
  const target = spotlightFocusTarget(o)
  byId(SPOTLIGHT_FOCUS_IDS[target])?.focus({ preventScroll: true })
  return target
}

/** What `forwardTypedKeyToField` reads of a key press (React's keyboard event, flattened so the rule is pure and testable). */
export interface TypedKeyPress {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  /** The AltGr key is down (Windows reports it as Ctrl+Alt, and the character is still text). */
  altGraph?: boolean
  isComposing?: boolean
  /** The element that has the focus. */
  target: unknown
}

/** A key press that types one character (a letter, a digit, a mark, an emoji): not a named key (Enter, Arrow, Backspace, Dead, ...), not a shortcut (Ctrl, Cmd, Alt), not a space (a space at the start of a search says nothing). */
export function isTypedCharacter(e: TypedKeyPress): boolean {
  if (e.isComposing || e.key === ' ') return false
  if ((e.ctrlKey || e.altKey) && !e.altGraph) return false
  if (e.metaKey) return false
  return Array.from(e.key).length === 1
}

/**
 * The review of F-458 (L-3): a phone or an iPad with a hardware keyboard opens the bar by a tap, which puts the focus on the LIST (so the soft keyboard stays down), and then the letters typed went nowhere.
 * A character typed while the LIST itself has the focus goes to the search field: the field takes the focus, the caret goes to the end, and the browser delivers the very key press that is being handled
 * (the default action is NOT stopped, so the field's own onChange, autocapitalize and IME rules still apply). Returns whether it forwarded. Pure but for the two calls it makes on `field`.
 */
export function forwardTypedKeyToField(
  e: TypedKeyPress,
  list: unknown,
  field: { value: string; focus(options?: { preventScroll?: boolean }): void; setSelectionRange(start: number, end: number): void } | null,
): boolean {
  if (!field || list === null || list === undefined || e.target !== list || !isTypedCharacter(e)) return false
  field.focus({ preventScroll: true })
  field.setSelectionRange(field.value.length, field.value.length)
  return true
}

/**
 * F-458: the search's page rows. With no page picker in the foot bar (Settings › Pages › Search only, the start) the search is how every page is opened, so it lists EVERY page the picker
 * would: one row each, named and described as the picker's row was, in the order the pages are given. `notes` adds a few words to a page's line (the picker's green "a Control session is
 * open" dot, said in words).
 */
export function pageSpotItems(pages: readonly { to: string; label: string; blurb: string }[], notes: Readonly<Record<string, string>> = {}): SpotItem[] {
  return pages.map(p => ({ id: `page:${p.to}`, kind: 'page', label: p.label, hint: notes[p.to] ? `${p.blurb} · ${notes[p.to]}` : p.blurb, run: { type: 'go', to: p.to } }))
}

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')

/** 0: no match. Higher is better: the whole name, then the start of it, then a word's start, then inside it, then the other words. */
export function scoreItem(item: SpotItem, needle: string): number {
  const label = norm(item.label)
  const rest = norm(`${item.hint} ${item.words ?? ''}`)
  const tokens = norm(needle).split(/\s+/).filter(Boolean)
  if (!tokens.length) return 1
  // F-458: the whole name typed is that page, above one whose name only starts with it ("CRM" opens CRM, not "CRM files" that comes first in the list).
  if (label.split(/\s+/).filter(Boolean).join(' ') === tokens.join(' ')) return 200
  let total = 0
  for (const t of tokens) {
    let s = 0
    if (label.startsWith(t)) s = 100
    else if (label.split(/[\s\-_/.:()]+/).some(w => w.startsWith(t))) s = 80
    else if (label.includes(t)) s = 60
    else if (rest.split(/[\s\-_/.:()]+/).some(w => w.startsWith(t))) s = 35
    else if (rest.includes(t)) s = 20
    if (!s) return 0
    total += s
  }
  return total / tokens.length
}

/**
 * The rows to show. With nothing typed: what was chosen lately comes first (newest first), then
 * everything else in the order given. Typed: only what matches, best first, ties in the order given
 * (a recent one a little ahead of an equal that is not).
 */
export function rankItems(items: readonly SpotItem[], query: string, recents: readonly string[]): SpotItem[] {
  const needle = query.trim()
  const recency = (id: string) => {
    const at = recents.indexOf(id)
    return at < 0 ? 0 : recents.length - at
  }
  if (!needle) {
    const byId = new Map(items.map(i => [i.id, i]))
    const first = recents.flatMap(id => (byId.has(id) ? [byId.get(id)!] : []))
    const seen = new Set(first.map(i => i.id))
    return [...first, ...items.filter(i => !seen.has(i.id))]
  }
  return items
    .map((item, order) => ({ item, order, score: scoreItem(item, needle) + (recency(item.id) ? 4 + recency(item.id) / 100 : 0) }))
    .filter(r => scoreItem(r.item, needle) > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map(r => r.item)
}

/** The list of recents with `id` newest, no repeat, at most `max`. */
export function pushRecent(recents: readonly string[], id: string, max = 6): string[] {
  return [id, ...recents.filter(r => r !== id)].slice(0, max)
}

/** What was kept in storage, trusted for nothing: an array of short strings. */
export function readRecents(raw: string | null): string[] {
  try {
    const v: unknown = JSON.parse(raw ?? '')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length < 200).slice(0, 12) : []
  } catch {
    return []
  }
}
