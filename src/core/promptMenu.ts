// Reads a numbered choice menu (Claude Code's permission prompt and other select prompts) off the bottom of a terminal
// screen, so the question pane can offer the same choices and answer with the key the prompt expects. Pure.

export interface MenuItem { n: number; label: string; selected: boolean }
export interface Menu { question: string | null; items: MenuItem[] }

const ITEM = /^\s*(❯|>)?\s*(\d{1,2})\.\s+(.*\S)\s*$/;

/**
 * `lines` are the visible screen rows, top to bottom (trailing spaces allowed). Looks at the last menu on screen: a run of
 * "1. ...", "2. ..." rows (continuation rows indented under an item are joined to it), and the question line just above it.
 * Returns null if there is no menu starting at 1 with at least two items.
 */
export function parseMenu(lines: string[]): Menu | null {
  // Find the last row that starts item 1.
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = ITEM.exec(lines[i]);
    if (m && m[2] === '1') { start = i; break; }
  }
  if (start < 0) return null;
  const items: MenuItem[] = [];
  const itemIndent = (lines[start].match(/^\s*/)?.[0].length ?? 0);
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) break;
    const m = ITEM.exec(line);
    if (m && Number(m[2]) === items.length + 1) {
      items.push({ n: Number(m[2]), label: m[3].trim(), selected: !!m[1] });
      continue;
    }
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    if (items.length && indent > itemIndent) { items[items.length - 1].label += ' ' + line.trim(); continue; }
    break;
  }
  if (items.length < 2) return null;
  let question: string | null = null;
  for (let i = start - 1; i >= Math.max(0, start - 3); i--) {
    if (lines[i].trim()) { question = lines[i].trim(); break; }
  }
  return { question, items };
}

/** The key presses that pick item n: its digit (Claude Code's menus take the number directly). */
export function keysForItem(n: number): string {
  return String(n);
}

const RULE = /^─{8,}/; // a horizontal rule of Claude Code's input box (the top one may carry the session title at its right end)

/**
 * Whether Claude Code's input box (the last box on screen: rule, "❯ <draft>", rule) is empty. True only for a one-row box with
 * nothing after the prompt sign; false when it holds a draft; null when no input box is on screen (a menu, a dialog, start-up).
 * Used before the app types into a session itself, so it never mixes its text into something he is typing.
 */
export function inputBoxEmpty(lines: string[]): boolean | null {
  let bottom = -1;
  for (let i = lines.length - 1; i >= 2; i--) if (RULE.test(lines[i].trim()) && /^─+$/.test(lines[i].trim())) { bottom = i; break; }
  if (bottom < 0) return null;
  // The box's rows run from the row under the top rule to the row above the bottom rule.
  let top = -1;
  for (let i = bottom - 1; i >= 0 && i >= bottom - 30; i--) if (RULE.test(lines[i].trim())) { top = i; break; }
  if (top < 0 || !/^\s*❯/.test(lines[top + 1] ?? '')) return null;
  if (bottom - top !== 2) return false; // a draft of more than one row
  return /^\s*❯\s*$/.test(lines[top + 1]);
}
