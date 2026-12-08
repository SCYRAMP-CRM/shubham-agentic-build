// F-134: what a Codex chat's terminal shows, as text. The chat pool (agentic/chats.ts) reads Claude's screen for its state (working, idle, asking), for a draft in the
// input box and for background work; this is the same for the Codex TUI, as seen in a pseudo-terminal on Codex 0.163.0 (6 Nov 2026) and read through agentic/screen.ts:
//
//   idle      › Ask Codex to do anything
//             GPT-6.1-Sol default · C:\work · <the thread title>
//             ? for shortcuts                                             ⚠ 1 warning · f2 to view
//   working   • Working (7s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close
//             › Ask Codex to do anything
//             GPT-6.1-Sol default · C:\work · <the thread title> ⠹
//   finished  Worked for 16s • 16:22
//   typed     › Say hi in three words
//   a menu    "› 1. Yes, …" under the cursor, and a footer such as "Press enter to confirm or Esc to go back" (approvals are off in these chats, so a menu is rare: a sign-in
//             screen, a model-migration notice)
//
// Codex 0.163.0 drew no rule lines around its input (Claude's box is rule, line, rule), so the "menu replaced the input box" test Claude's screen uses does not apply: a menu
// is a numbered option under the cursor, or one of the menu footers, near the bottom of the screen.
//
// F-464 (8 Dec 2026, read from the Vivek chats on DESKTOP-V4QLGML, whose Codex is codex-cli 0.174.0 per Agent 17): the box now IS drawn like Claude's, a full-width rule above and below the prompt line, and the footer grew a row:
//   idle      ──────────────────────────────────────────────────────────
//             › Ask Codex to do anything
//             ──────────────────────────────────────────────────────────
//               GPT-6.1-Sol xhigh · ~\Documents\shubham-agentic · <the thread title>
//               ← for agents · ? for shortcuts                                    ⚠ 2 warnings · f2 to view
//   working   the same, its last row "← for agents · esc to interrupt"
// The rule under the prompt used to be read as a second row of what is typed ("Ask Codex to do anything\n────…" is not the placeholder), so EVERY send to such a chat was refused as "unsent text in its box" (blocked 'draft').

/** Squashed text (all whitespace removed), like the pool's: the TUI paints with cursor moves, so spaced words aren't there to match. */
export const CODEX_RUNNING_RE = /esctointerrupt/i
export const CODEX_IDLE_RE = /\?forshortcuts/i
export const CODEX_DONE_RE = /Workedfor<?\d/i
/** A question is up: a menu footer, a numbered option, or a sign-in screen (Codex without a login asks how to sign in). */
export const CODEX_QUESTION_RE = /pressentertoconfirm|pressentertoselect|pressentertocontinue|entertoconfirm|entertoselect|escapetogoback|esctogoback|signinwithchatgpt|provideyourownapikey|doyouwant/i
/** The prompt line is drawn (the chat can be typed into). */
export const CODEX_PROMPT_READY_RE = /[›❯»]|\?forshortcuts/

// The cursor of a menu is "›" in some of Codex's menus and ">" in the sign-in one (seen on 0.163.0 when the login on disk was not accepted).
const OPTION_UNDER_CURSOR = /^\s*[›❯»>]\s*\d{1,2}\.\s+\S/
const MENU_FOOTER = /(?:press\s+)?enter\s+to\s+(?:confirm|select|continue)|esc(?:ape)?\s+to\s+(?:cancel|go\s+back)/i
const INPUT_LINE = /^\s*[›❯»](?!\s*\d{1,2}\.\s)\s?(.*)$/
const PLACEHOLDER = /^Ask Codex to do anything$/i
const COMPOSER_FOOTER = /^\s*(?:GPT-[\w.-]+|←\s*for\s+agents\b|\?\s*for shortcuts|tab\s+to\s+queue\s+message\b)/i
/** A full-width rule of the box drawing characters (the Codex of the Vivek chats, 0.174.0 per Agent 17, draws one above and one below its input line). Never typed text: a person's own row of eight box-drawing characters is the one case it could be, and it is then only left out of the draft, never added to it. */
const RULE_LINE = /^\s*[\u2500-\u257f]{8,}\s*$/
/** What Codex prints after the footer rows: the status tail of a footer row ("78% context left", "⚠ 2 warnings · f2 to view"). */
const FOOTER_STATUS = /^\s*.*\b(?:context left|tokens left|f2 to view)\b/i
/** The model row of the footer ("GPT-6.2-Sol default · <cwd> · <title>"): the first row of the footer block, above the "← for agents · ? for shortcuts" row. */
const MODEL_ROW = /^\s*GPT-[\w.-]+/i
/** F-464 (8 Dec 2026): Codex 0.174.0 WRAPS a footer row that is longer than the window onto the rows below it (0.167.0 cut it with "…"): at 46 columns "GPT-6.2-Sol default · /home/…/saw/codex-new/…" takes three rows, at 80 columns two, and a long cwd or thread title does the same at 120.
 *  A row of that wrap is neither a footer row nor a status row, and the box was read as "no composer" (every send refused as composer-unavailable, and a typed draft not seen). At most this many such rows sit under a footer row. */
const FOOTER_WRAP_MAX = 4
const ACTIVITY_ROW = /^\s*(?:[\u2022\u25a0]|Working\b|Worked for\b)/
/** A row that can never be the wrapped rest of a footer row: a reply or activity row, a menu option or footer, a prompt line. These keep the box unreadable (fail closed) wherever they are. */
const notWrapped = (l: string) => ACTIVITY_ROW.test(l) || OPTION_UNDER_CURSOR.test(l) || MENU_FOOTER.test(l) || INPUT_LINE.test(l)
const WORKING_LINE = /Working\s*\(\d+s?[^)]*esc to interrupt/i
const BACKGROUND = /(\d+)\s+background\s+terminals?\s+running/i

/** The last few non-empty lines, bottom last. */
function bottom(lines: readonly string[], n: number): string[] {
  const out: string[] = []
  for (let i = lines.length - 1; i >= 0 && out.length < n; i--) if (lines[i].trim()) out.unshift(lines[i])
  return out
}

/** Whether a menu is on the screen. */
export function menuOnScreen(lines: readonly string[]): boolean {
  let lastMenu = -1, remaining = 14
  for (let i = lines.length - 1; i >= 0 && remaining > 0; i--) {
    if (!lines[i].trim()) continue
    remaining--
    if (OPTION_UNDER_CURSOR.test(lines[i]) || MENU_FOOTER.test(lines[i])) { lastMenu = i; break }
  }
  if (lastMenu < 0) return false
  // Tool output and conversation text can quote a menu. A newer, fully drawn
  // composer below it establishes that those words are history. A missing
  // footer, later activity or a menu BELOW the composer stays fail closed.
  const current = composerFrame(lines)
  return !current || current.footer < 0 || current.index <= lastMenu
}

/** What is typed in the input box and not sent yet ('' when it is empty or shows the placeholder, or when a menu is up). */
export function draftText(lines: readonly string[]): string {
  return composer(lines)?.text ?? ''
}

/** Current composer only: a historical prompt above a reply is never an empty input. */
export function composer(lines: readonly string[]): { text: string; collapsed: boolean } | null {
  if (menuOnScreen(lines)) return null
  const current = composerFrame(lines)
  return current ? { text: current.text, collapsed: current.collapsed } : null
}

/** True when a row below the first footer row is not part of the footer: not blank, a rule, a footer or status row, or (F-464) one of at most FOOTER_WRAP_MAX rows of the wrapped model row, right under it. Rows under the shortcuts row are never a wrap. */
function strayBelowFooter(lines: readonly string[], footer: number): boolean {
  // A real screen has ONE model row. A second one below the first "footer" row means the first was a row of the draft that starts like it ("GPT-5 notes": text typed after an empty first row), so the box is not read (Agent 12's review).
  if (MODEL_ROW.test(lines[footer]) && lines.slice(footer + 1).some(l => MODEL_ROW.test(l))) return true
  let run = 0
  let underModel = MODEL_ROW.test(lines[footer])
  for (let k = footer + 1; k < lines.length; k++) {
    const l = lines[k]
    if (!l.trim() || RULE_LINE.test(l)) { underModel = false; run = 0; continue }
    if (COMPOSER_FOOTER.test(l)) { underModel = MODEL_ROW.test(l); run = 0; continue }
    if (FOOTER_STATUS.test(l)) { underModel = false; run = 0; continue }
    if (underModel && run < FOOTER_WRAP_MAX && !notWrapped(l)) { run++; continue }
    return true
  }
  return false
}

function composerFrame(lines: readonly string[]): { index: number; footer: number; text: string; collapsed: boolean } | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = INPUT_LINE.exec(lines[i])
    if (!m) continue
    // Find the footer AFTER this prompt, never a stale footer above the current draft.
    const footer = lines.findIndex((l, n) => n > i && COMPOSER_FOOTER.test(l))
    const end = footer < 0 ? lines.length : footer
    if (footer >= 0 && strayBelowFooter(lines, footer)) return null
    // The rule drawn under the prompt (and under a multi-row draft) is the box's edge, not a row of what is typed.
    const after = lines.slice(i + 1, end).filter(l => !RULE_LINE.test(l))
    // A blank paragraph is fine; native response/activity rows are not composer continuations.
    if (after.some(l => /^\s*(?:[•■]|Working\b|Worked for\b)/.test(l))) return null
    const text = [m[1], ...after].join('\n').trim()
    return { index: i, footer, text: PLACEHOLDER.test(text) ? '' : text, collapsed: /\[Pasted (?:Content|text)\b/i.test(text) }
  }
  return null
}

/** Only for a transaction that already observed an empty composer and owns all input.
 * A narrow viewport can scroll the prompt glyph away while the end of a long paste remains.
 * Never use this to decide that an unknown initial screen is empty or safe to paste into.
 */
export function ownedComposerTail(lines: readonly string[], pasted: string): { text: string; collapsed: false } | null {
  if (menuOnScreen(lines)) return null
  // The footer is the block of footer rows at the bottom (blank rows and the box's rule left out): its FIRST row is where the draft ends. That Codex has two of them ("GPT-… · cwd · title", then "← for agents · ? for shortcuts").
  let footer = -1
  // F-464: rows of a WRAPPED footer row sit below the model row and above the shortcuts row (or at the very bottom: with a draft typed, Codex leaves the shortcuts row out). Going up they are held as `pending`, and they belong to the footer
  // only when a footer row is found above them; once the model row is reached nothing above it is part of the footer, so the draft's own rows are never taken for a wrap.
  let pending = 0
  let model = false
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    if (!l.trim() || RULE_LINE.test(l)) {
      if (pending > 0) break
      continue
    }
    if (COMPOSER_FOOTER.test(l)) {
      // Rows held under a footer row are its wrap only when that row is the model row; under the shortcuts row they are something else on the screen.
      if (pending > 0 && !MODEL_ROW.test(l)) break
      footer = i
      pending = 0
      if (MODEL_ROW.test(l)) model = true
      continue
    }
    // A status row BELOW the footer rows ("78% context left") belongs to them; one above them is a row of the draft.
    // (rows held above it are not the wrap of the model row when a status row sits between: composerFrame ends the wrap at a status row, so the proof must too)
    if (footer < 0 && FOOTER_STATUS.test(l)) { if (pending > 0) break; continue }
    if (!model && pending < FOOTER_WRAP_MAX && !notWrapped(l)) { pending++; continue }
    break
  }
  if (footer < 3) return null
  const body = lines.slice(0, footer).filter(l => !RULE_LINE.test(l))
  if (body.some(l => /^\s*(?:[\u2022\u25a0]|Working\b|Worked for\b)/.test(l))) return null
  const first = body.findIndex(l => l.trim())
  const prompt = INPUT_LINE.exec(body[first] ?? '')
  // Native Codex repeats its prompt at the first visible row when scrolling a draft.
  // Remove that ONE decoration, retaining literal glyphs in every continuation row.
  const candidates = prompt ? [[prompt[1], ...body.slice(first + 1)].join('\n').trim()] : [body.join('\n').trim()]
  // The clipped first row can retain a cell during a wide-character redraw. Only
  // an intact multi-row continuation suffix may prove drain; never delete a
  // character in the middle or search arbitrary output for a matching fragment.
  const rest = body.slice(first + 1)
  if (prompt && rest.filter(l => l.trim()).length >= 2) candidates.push(rest.join('\n').trim())
  const expected = pasted.replace(/\s+/g, '')
  for (const text of candidates) {
    const visible = text.replace(/\s+/g, '')
    // A repeated prefix must not masquerade as the fully drained end of a paste.
    if (visible.length >= 32 && expected.length > visible.length && expected.indexOf(visible) === expected.length - visible.length) return { text, collapsed: false }
  }
  return null
}

/** Whether Codex is working on a turn: its "Working (12s • esc to interrupt)" line. */
export function working(lines: readonly string[]): boolean {
  return bottom(lines, 14).some(l => WORKING_LINE.test(l))
}

const TURN_DONE_LINE = /^\s*(?:[─━·•-]+\s*)?Worked\s+for\s+<?\d/i
const TURN_INTERRUPT_LINE = /\besc\s+to\s+interrupt\b/i
const TURN_START_LINE = /^\s*(?:[•■]\s*)?Working\s*\(/i

/** Turn status from the final rendered screen, not every old paint in a PTY replay.
 * A newer completion supersedes an older interrupt line, and a newer turn does
 * the reverse. Draft/footer words are not activity. A partial paint or a menu
 * supplies no replacement state; in particular a prompt alone does not mean idle.
 * This is status projection only, not the sender's working/composer evidence.
 */
export function readTurnState(lines: readonly string[]): 'running' | 'idle' | null {
  if (menuOnScreen(lines)) return null
  const current = composerFrame(lines)
  let end = current?.index ?? lines.length
  let ambiguousInput = false
  if (!current) {
    // The sender rejects activity-looking continuations in a draft. That does
    // NOT make the rejected input tail authoritative activity for status.
    // Bound it separately without accepting it as a safe/readable composer.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!INPUT_LINE.test(lines[i])) continue
      end = i
      ambiguousInput = true
      break
    }
  }
  for (let i = end - 1; i >= 0; i--) {
    // Without a complete current frame, an older completion cannot prove idle.
    if (TURN_DONE_LINE.test(lines[i])) return ambiguousInput ? null : 'idle'
    if (TURN_INTERRUPT_LINE.test(lines[i])) return 'running'
    // Do not let an older completed turn end a new spinner mid-redraw.
    if (TURN_START_LINE.test(lines[i])) return null
  }
  return null
}

/** Work going on in the background (a shell the model started), or null. */
export function backgroundWork(lines: readonly string[]): string | null {
  for (const l of bottom(lines, 14)) if (BACKGROUND.test(l)) return 'a background terminal'
  return null
}
