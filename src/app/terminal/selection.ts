import type { IBuffer } from '@xterm/xterm';

/** A cell in the terminal buffer: `col` 0-based, `row` absolute (scrollback included). */
export interface CellPos {
  col: number;
  row: number;
}

export function comparePos(a: CellPos, b: CellPos): number {
  return a.row - b.row || a.col - b.col;
}

/** Orders two positions; both ends are inclusive. */
export function orderPos(a: CellPos, b: CellPos): [CellPos, CellPos] {
  return comparePos(a, b) <= 0 ? [a, b] : [b, a];
}

/** Length argument for `Terminal.select(col, row, length)` covering start..end inclusive. */
export function selectionLength(start: CellPos, end: CellPos, cols: number): number {
  return (end.row - start.row) * cols + end.col - start.col + 1;
}

/** Characters that end a "word" when long-pressing. Paths, URLs and
 *  user@host stay in one piece, brackets and quotes do not. */
const DELIMITERS = new Set([...' \t()[]{}<>\'"`,;|│']);

function isWordChar(ch: string): boolean {
  return ch !== '' && !DELIMITERS.has(ch);
}

/** The word under `pos` (inclusive range), or just that cell for whitespace / punctuation. */
export function wordAt(buffer: IBuffer, pos: CellPos, cols: number): [CellPos, CellPos] {
  const line = buffer.getLine(pos.row);
  if (!line) return [pos, pos];
  const charAt = (c: number) => line.getCell(c)?.getChars() ?? '';
  // A wide glyph occupies two cells; the second one has no chars of its own.
  let col = pos.col;
  if (col > 0 && charAt(col) === '' && (line.getCell(col)?.getWidth() ?? 1) === 0) col--;
  if (!isWordChar(charAt(col)))
    return [
      { col, row: pos.row },
      { col, row: pos.row },
    ];
  const isPart = (c: number) => {
    const cell = line.getCell(c);
    return !!cell && (cell.getWidth() === 0 || isWordChar(cell.getChars()));
  };
  let start = col;
  while (start > 0 && isPart(start - 1)) start--;
  let end = col;
  while (end < cols - 1 && isPart(end + 1)) end++;
  return [
    { col: start, row: pos.row },
    { col: end, row: pos.row },
  ];
}

/**
 * Writes text to the system clipboard. The async Clipboard API needs a secure
 * context and a recent user gesture; Android WebViews sometimes refuse it, so
 * fall back to the legacy copy command on an off-screen textarea.
 */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through
  }
  const active = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  // readonly: no soft keyboard pops up while the text is selected.
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  if (active && active !== document.body && !active.matches('.xterm-helper-textarea'))
    active.focus();
  return ok;
}
