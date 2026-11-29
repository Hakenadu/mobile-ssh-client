/**
 * Autocompletion for the terminal.
 *
 * The shell itself is remote, so we track what the user typed since the last
 * Enter (`LineTracker`) and offer suggestions from history, the server's
 * command list, well-known sub commands and remote paths (via SFTP).
 */

export interface Suggestion {
  /** Text shown on the chip. */
  label: string;
  /** Characters to send to the shell (may contain backspaces to replace). */
  insert: string;
  kind: 'history' | 'command' | 'sub' | 'dir' | 'file' | 'flag';
  hint?: string;
}

/** Tracks the current input line from the keystrokes we send. */
export class LineTracker {
  line = '';
  /** False when we lost track (arrow keys, Tab completion of the shell, ...). */
  reliable = true;

  feed(data: string): { submitted?: string } {
    let submitted: string | undefined;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === '\r' || ch === '\n') {
        if (this.reliable) submitted = this.line;
        this.reset();
      } else if (ch === '\x7f' || ch === '\b') {
        this.line = this.line.slice(0, -1);
      } else if (ch === '\x03' || ch === '\x15' || ch === '\x04') {
        this.reset();
      } else if (ch === '\x17') {
        this.line = this.line.replace(/\S+\s*$/, '');
      } else if (ch === '\x1b') {
        // Escape sequence (arrows, history...). We cannot know the line anymore.
        this.reliable = false;
        // Skip the rest of a CSI/SS3 sequence.
        if (data[i + 1] === '[' || data[i + 1] === 'O') {
          i += 2;
          while (i < data.length && !/[A-Za-z~]/.test(data[i])) i++;
        }
      } else if (ch === '\t') {
        this.reliable = false;
      } else if (ch >= ' ') {
        this.line += ch;
      } else {
        this.reliable = false;
      }
    }
    return { submitted };
  }

  reset() {
    this.line = '';
    this.reliable = true;
  }
}

export interface Token {
  text: string;
  start: number;
  index: number;
}

/** Splits a command line roughly like a shell (quotes and escapes). */
export function tokenize(line: string): Token[] {
  const tokens: Token[] = [];
  let cur = '';
  let start = -1;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      if (start < 0) start = i;
      cur += line[++i];
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (start < 0) start = i;
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (start >= 0) tokens.push({ text: cur, start, index: tokens.length });
      cur = '';
      start = -1;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&') {
      // New command after a pipe or separator: restart token indices.
      if (start >= 0) tokens.push({ text: cur, start, index: tokens.length });
      tokens.length = 0;
      cur = '';
      start = -1;
      continue;
    }
    if (start < 0) start = i;
    cur += ch;
  }
  if (start >= 0 || /\s$/.test(line) || line === '' || /[|;&]\s*$/.test(line)) {
    tokens.push({ text: cur, start: start >= 0 ? start : line.length, index: tokens.length });
  }
  return tokens;
}

export function shellEscape(s: string): string {
  return /^[\w@%+=:,./~-]+$/.test(s) ? s : s.replace(/([^\w@%+=:,./~-])/g, '\\$1');
}

/** Frequently used sub commands, shown as chips after the command name. */
export const SUBCOMMANDS: Record<string, string[]> = {
  git: ['status', 'add', 'commit', 'push', 'pull', 'fetch', 'checkout', 'switch', 'branch', 'log', 'diff', 'merge', 'rebase', 'stash', 'reset', 'clone', 'remote', 'tag', 'restore', 'show'],
  docker: ['ps', 'images', 'run', 'exec', 'logs', 'compose', 'build', 'pull', 'stop', 'start', 'restart', 'rm', 'rmi', 'inspect', 'stats', 'system', 'volume', 'network'],
  'docker-compose': ['up', 'down', 'ps', 'logs', 'restart', 'pull', 'build', 'exec'],
  systemctl: ['status', 'restart', 'start', 'stop', 'reload', 'enable', 'disable', 'daemon-reload', 'list-units', 'is-active', 'cat', 'edit'],
  journalctl: ['-u', '-f', '-xe', '--since', '-n', '-b', '--no-pager'],
  kubectl: ['get', 'describe', 'logs', 'apply', 'delete', 'exec', 'port-forward', 'rollout', 'config', 'top', 'edit', 'scale'],
  apt: ['update', 'upgrade', 'install', 'remove', 'search', 'show', 'autoremove', 'list'],
  'apt-get': ['update', 'upgrade', 'install', 'remove', 'dist-upgrade', 'autoremove'],
  dnf: ['install', 'update', 'remove', 'search', 'info', 'upgrade'],
  npm: ['install', 'run', 'start', 'test', 'ci', 'update', 'outdated', 'audit', 'init', 'publish', 'exec'],
  pnpm: ['install', 'add', 'run', 'dev', 'build', 'test', 'update'],
  yarn: ['install', 'add', 'run', 'dev', 'build', 'test'],
  pip: ['install', 'uninstall', 'list', 'freeze', 'show'],
  cargo: ['build', 'run', 'test', 'check', 'clippy', 'fmt', 'add', 'update'],
  tmux: ['new', 'attach', 'ls', 'kill-session', 'new -s', 'attach -t'],
  ip: ['a', 'addr', 'route', 'link', 'neigh'],
  ufw: ['status', 'allow', 'deny', 'enable', 'disable', 'delete'],
  tar: ['-xzf', '-czf', '-xf', '-tf', '-xJf'],
};

/** Commands whose arguments are usually directories only. */
const DIR_ONLY = new Set(['cd', 'pushd', 'rmdir']);

export interface CompletionContext {
  line: string;
  history: string[];
  commands: string[];
  /** Lists a remote directory (absolute path) - cached by the caller. */
  listDir: (absDir: string) => Promise<{ name: string; dir: boolean }[]>;
  cwd: string;
  home: string;
}

const MAX = 14;

export async function computeSuggestions(ctx: CompletionContext): Promise<Suggestion[]> {
  const { line } = ctx;
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  const push = (s: Suggestion) => {
    const key = s.kind + s.label;
    if (seen.has(key) || out.length >= MAX) return;
    seen.add(key);
    out.push(s);
  };

  // 1) History: full-line prefix matches (or most recent commands when empty).
  if (line.trim() === '') {
    for (const h of ctx.history.slice(0, 8)) push({ label: h, insert: h, kind: 'history' });
    return out;
  }
  for (const h of ctx.history) {
    if (h.length > line.length && h.startsWith(line)) push({ label: h, insert: h.slice(line.length), kind: 'history' });
    if (out.length >= 4) break;
  }

  const tokens = tokenize(line);
  const current = tokens[tokens.length - 1] ?? { text: '', start: line.length, index: 0 };
  const cmdName = tokens[0]?.text ?? '';
  const prefix = current.text;
  const typedRaw = line.slice(current.start);
  const replace = (full: string, suffix = ' ') => '\x7f'.repeat(typedRaw.length) + full + suffix;

  // 2) Command names for the first token.
  if (current.index === 0) {
    if (!prefix) return out;
    const matches = ctx.commands.filter((c) => c.startsWith(prefix) && c !== prefix);
    matches.sort((a, b) => a.length - b.length || a.localeCompare(b));
    for (const c of matches.slice(0, MAX)) push({ label: c, insert: c.slice(prefix.length) + ' ', kind: 'command' });
    if (prefix.includes('/')) await pathSuggestions(ctx, prefix, typedRaw, false, push);
    return out;
  }

  // 3) Sub commands.
  const subs = SUBCOMMANDS[cmdName];
  if (subs && current.index === 1) {
    for (const s of subs) if (s.startsWith(prefix) && s !== prefix) push({ label: s, insert: replace(s), kind: 'sub' });
  }
  if (prefix.startsWith('-')) return out;

  // 4) Paths.
  await pathSuggestions(ctx, prefix, typedRaw, DIR_ONLY.has(cmdName), push, replace);
  return out;
}

async function pathSuggestions(
  ctx: CompletionContext,
  prefix: string,
  typedRaw: string,
  dirsOnly: boolean,
  push: (s: Suggestion) => void,
  replace?: (full: string, suffix?: string) => string,
) {
  const slash = prefix.lastIndexOf('/');
  const dirPart = slash >= 0 ? prefix.slice(0, slash + 1) : '';
  const base = slash >= 0 ? prefix.slice(slash + 1) : prefix;
  const absDir = resolvePath(dirPart || '.', ctx.cwd, ctx.home);
  let entries: { name: string; dir: boolean }[];
  try {
    entries = await ctx.listDir(absDir);
  } catch {
    return;
  }
  const showHidden = base.startsWith('.');
  const matches = entries
    .filter((e) => e.name.startsWith(base) && (showHidden || !e.name.startsWith('.')) && (!dirsOnly || e.dir))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  for (const e of matches) {
    const full = dirPart + e.name;
    const suffix = e.dir ? '/' : ' ';
    const escaped = shellEscape(full);
    const insert = replace
      ? replace(escaped, suffix)
      : '\x7f'.repeat(typedRaw.length) + escaped + suffix;
    push({ label: e.name + (e.dir ? '/' : ''), insert, kind: e.dir ? 'dir' : 'file' });
  }
}

export function resolvePath(p: string, cwd: string, home: string): string {
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1);
  const abs = p.startsWith('/') ? p : `${cwd}/${p}`;
  const parts: string[] = [];
  for (const part of abs.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return '/' + parts.join('/');
}

/** Parses an OSC 7 payload (`file://host/path`) into a path. */
export function parseOsc7(data: string): string | null {
  const m = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim());
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

/**
 * Shell integration for bash and zsh: reports the working directory through
 * OSC 7 after every command, so the file browser can follow the terminal.
 * The leading space keeps the line out of the shell history and the trailing
 * printf erases the echoed line so the user does not see it.
 */
export function shellIntegrationScript(echoRows: number): string {
  return (
    // Many sshd configs drop COLORTERM (AcceptEnv); TUIs need it to detect truecolor.
    ` export COLORTERM="\${COLORTERM:-truecolor}";` +
    ` __mssh_cwd(){ printf '\\033]7;file://%s%s\\033\\\\' "\${HOSTNAME:-$HOST}" "$PWD"; };` +
    ` PROMPT_COMMAND="__mssh_cwd\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"; precmd_functions+=(__mssh_cwd);` +
    ` printf '\\033[%dA\\r\\033[J' ${echoRows}\r`
  );
}
