// Detects the numbered selector of a coding-agent TUI (Claude Code's question and permission
// prompts: `❯ 1. Yes / 2. No / 3. Type something`), where its cursor is and whether it sits in the
// free-text field. Pure, linear: every regex is anchored on a trimmed line of at most 1000 characters.
import { prepare } from './excerpt.ts'
import type { Line } from './excerpt.ts'

export interface ScreenOption {
  n: number
  label: string
}

/**
 * The selector the screen ends in. `options` are the choices a digit picks; the free-text row ("Type something.")
 * is never one of them: its digit only moves the cursor into a text field, and from there every digit is typed as
 * text (dev#2608). `editing` says the cursor is in that field, `cursor` is the number under `❯` (null if none), and
 * `key` identifies the question and its choices, whatever the cursor or the field hold.
 */
export interface ScreenSelector {
  options: ScreenOption[]
  cursor: number | null
  freeText: number | null
  editing: boolean
  key: string
}

const ITEM = /^([❯›>]) ?([1-9])[.)] +(\S.*)$|^([1-9])[.)] +(\S.*)$/
const HINT = /^(?:Enter to select|Esc to cancel|Press enter to confirm|Press Enter to confirm|Do you want to |Would you like to )/i
const MARKER = /^ ?[●⏺•] /
/** Claude Code's placeholder of the free-text row, while it is empty. */
const FREE_TEXT = /^Type something\.?$/
/** The extra choice Claude Code draws under the free-text row, past a rule. */
const CHAT = /^Chat about this$/
/** A horizontal rule (Claude Code separates the free-text row from "Chat about this" with one). */
const RULE = /^[─━-]{3,}$/
/** A hint Claude Code shows only while the cursor is in the free-text field. */
const EDIT_HINT = /\bctrl\+g to edit\b/i
const MAX_LABEL = 120
const WINDOW = 60
const MAX_GAP = 6

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g

interface Item {
  at: number
  n: number
  label: string
  cursor: boolean
}

function parseItem(text: string, at: number): Item | null {
  const m = ITEM.exec(text.trim())
  if (!m) return null
  const label = (m[3] ?? m[5] ?? '').replace(CONTROL, ' ').trim().slice(0, MAX_LABEL)
  return label ? { at, n: Number(m[2] ?? m[4]), label, cursor: m[1] !== undefined } : null
}

/**
 * The selector the screen ends in, or null if it does not end in one. A selector is a run of items numbered 1, 2,
 * 3... (up to 9; a few description lines may sit between them) that has the cursor on an item or is followed by a
 * selection hint, and after which the agent printed nothing. A plain numbered list inside an answer is not a selector.
 *
 * The free-text row is the one showing the placeholder, the one right above a rule and "Chat about this" (once it
 * holds text), or the one under the cursor while the edit hint shows.
 */
export function readSelector(raw: readonly string[]): ScreenSelector | null {
  const lines: Line[] = prepare(raw).filter((l) => l.text.trim() !== '').slice(-WINDOW)
  const runs: Item[][] = []
  let run: Item[] = []
  lines.forEach((l, at) => {
    const item = parseItem(l.text, at)
    if (item?.n === 1) {
      run = [item]
      runs.push(run)
    } else if (item && run.length > 0 && item.n === run.at(-1)!.n + 1 && item.at - run.at(-1)!.at <= MAX_GAP) {
      run.push(item)
    }
  })
  const last = runs.at(-1)
  if (!last || last.length < 2) return null
  const end = last.at(-1)!.at
  const after = lines.slice(end + 1)
  if (after.some((l) => MARKER.test(l.text))) return null
  const inside = lines.slice(last[0]!.at, end + 1)
  const hint = after.some((l) => HINT.test(l.text.trim())) || inside.some((l) => HINT.test(l.text.trim()))
  const cursorItem = last.find((x) => x.cursor)
  if (!cursorItem && !hint) return null
  const editHint = after.some((l) => EDIT_HINT.test(l.text))
  let free = last.find((x) => FREE_TEXT.test(x.label))
  if (!free) {
    const chat = last.findIndex((x, k) => k > 0 && CHAT.test(x.label))
    if (chat > 0) {
      const above = last[chat - 1]!
      if (lines.slice(above.at + 1, last[chat]!.at).some((l) => RULE.test(l.text.trim()))) free = above
    }
  }
  if (!free && editHint && cursorItem) free = cursorItem
  const editing = !!cursorItem && cursorItem === free
  const options = last.filter((x) => x !== free).map((x) => ({ n: x.n, label: x.label }))
  const question = lines
    .slice(0, last[0]!.at)
    .map((l) => l.text.trim())
    .filter((t) => !RULE.test(t))
    .at(-1) ?? ''
  return {
    options,
    cursor: cursorItem?.n ?? null,
    freeText: free?.n ?? null,
    editing,
    key: `${question}\n${options.map((o) => `${o.n}:${o.label}`).join('|')}`
  }
}

/** The choices of the selector the screen ends in (see readSelector), or [] if it does not end in one. */
export function detectOptions(raw: readonly string[]): ScreenOption[] {
  return readSelector(raw)?.options ?? []
}
