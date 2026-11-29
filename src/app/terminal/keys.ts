/**
 * Key encoding for the on-screen special-key bar. Produces exactly the byte
 * sequences xterm.js (and a real xterm) sends for the same keys, honouring
 * the terminal modes a TUI switched on (application cursor keys / DECCKM)
 * and the sticky Ctrl/Alt/Shift modifiers.
 */

export type SpecialKey =
  | 'esc'
  | 'tab'
  | 'enter'
  | 'backspace'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'pgup'
  | 'pgdn'
  | 'ins'
  | 'del'
  | 'f1'
  | 'f2'
  | 'f3'
  | 'f4'
  | 'f5'
  | 'f6'
  | 'f7'
  | 'f8'
  | 'f9'
  | 'f10'
  | 'f11'
  | 'f12';

export interface Modifiers {
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export interface KeyModes {
  /** DECCKM (`CSI ? 1 h`), set by vim, less, htop, zsh's zle … */
  applicationCursorKeys?: boolean;
}

/** Final byte of `CSI … X` / `SS3 X` keys. */
const SS3_KEYS: Partial<Record<SpecialKey, string>> = {
  up: 'A',
  down: 'B',
  right: 'C',
  left: 'D',
  home: 'H',
  end: 'F',
};

/** Function keys F1-F4 use SS3 P..S. */
const PF_KEYS: Partial<Record<SpecialKey, string>> = { f1: 'P', f2: 'Q', f3: 'R', f4: 'S' };

/** `CSI <n> ~` keys. */
const TILDE_KEYS: Partial<Record<SpecialKey, number>> = {
  ins: 2,
  del: 3,
  pgup: 5,
  pgdn: 6,
  f5: 15,
  f6: 17,
  f7: 18,
  f8: 19,
  f9: 20,
  f10: 21,
  f11: 23,
  f12: 24,
};

/** xterm modifier parameter: 1 + shift(1) + alt(2) + ctrl(4). */
function modParam(m: Modifiers): number {
  return 1 + (m.shift ? 1 : 0) + (m.alt ? 2 : 0) + (m.ctrl ? 4 : 0);
}

export function encodeSpecialKey(
  key: SpecialKey,
  mods: Modifiers = {},
  modes: KeyModes = {},
): string {
  const mod = modParam(mods);
  const esc = mods.alt ? '\x1b' : '';

  const ss3 = SS3_KEYS[key];
  if (ss3) {
    if (mod > 1) return `\x1b[1;${mod}${ss3}`;
    return (modes.applicationCursorKeys ? '\x1bO' : '\x1b[') + ss3;
  }
  const pf = PF_KEYS[key];
  if (pf) return mod > 1 ? `\x1b[1;${mod}${pf}` : `\x1bO${pf}`;
  const tilde = TILDE_KEYS[key];
  if (tilde !== undefined) return mod > 1 ? `\x1b[${tilde};${mod}~` : `\x1b[${tilde}~`;

  switch (key) {
    case 'esc':
      return esc + '\x1b';
    case 'tab':
      return mods.shift ? '\x1b[Z' : esc + '\t';
    case 'enter':
      return esc + '\r';
    case 'backspace':
      return esc + (mods.ctrl ? '\x08' : '\x7f');
  }
  return '';
}

/**
 * Applies Ctrl to a single printable character the way xterm does
 * (Ctrl+A → 0x01, Ctrl+[ → ESC, Ctrl+Space → NUL, Ctrl+/ → 0x1f …).
 * Returns the input unchanged when Ctrl has no meaning for it.
 */
export function applyCtrl(ch: string): string {
  if (ch.length !== 1) return ch;
  const code = ch.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  switch (ch) {
    case ' ':
    case '2':
      return '\x00';
    case '3':
      return '\x1b';
    case '4':
      return '\x1c';
    case '5':
      return '\x1d';
    case '6':
      return '\x1e';
    case '7':
    case '/':
    case '-':
      return '\x1f';
    case '8':
    case '?':
      return '\x7f';
  }
  return ch;
}
