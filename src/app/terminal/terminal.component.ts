import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  afterNextRender,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { Backend } from '../core/backend';
import { Session } from '../core/session.service';
import { StoreService } from '../core/store.service';
import { DialogService } from '../ui/dialog.service';
import { IconComponent } from '../ui/icon.component';
import { LineTracker, Suggestion, computeSuggestions, parseOsc7, shellIntegrationScript } from './completion';
import { DirCache } from '../files/dir-cache';

interface ExtraKey {
  label: string;
  send?: string;
  mod?: 'ctrl' | 'alt';
  icon?: string;
  title?: string;
}

const EXTRA_KEYS: ExtraKey[] = [
  { label: 'Esc', send: '\x1b' },
  { label: 'Tab', send: '\t' },
  { label: 'Ctrl', mod: 'ctrl' },
  { label: 'Alt', mod: 'alt' },
  { label: '', icon: 'arrow-up', send: '\x1b[A', title: 'Hoch' },
  { label: '', icon: 'arrow-down', send: '\x1b[B', title: 'Runter' },
  { label: '', icon: 'arrow-left', send: '\x1b[D', title: 'Links' },
  { label: '', icon: 'arrow-right', send: '\x1b[C', title: 'Rechts' },
  { label: '/', send: '/' },
  { label: '-', send: '-' },
  { label: '|', send: '|' },
  { label: '~', send: '~' },
  { label: 'Home', send: '\x1b[H' },
  { label: 'End', send: '\x1b[F' },
  { label: 'PgUp', send: '\x1b[5~' },
  { label: 'PgDn', send: '\x1b[6~' },
  { label: '^C', send: '\x03', title: 'Abbrechen (Ctrl+C)' },
  { label: '^D', send: '\x04', title: 'EOF (Ctrl+D)' },
  { label: '^Z', send: '\x1a', title: 'Pausieren (Ctrl+Z)' },
  { label: '^R', send: '\x12', title: 'History-Suche (Ctrl+R)' },
  { label: '^L', send: '\x0c', title: 'Bildschirm leeren' },
];

const THEME = {
  background: '#0b0d14',
  foreground: '#e6e8f2',
  cursor: '#a78bfa',
  cursorAccent: '#0b0d14',
  selectionBackground: '#7c5cff55',
  black: '#1c2030',
  red: '#ff6b81',
  green: '#4ade80',
  yellow: '#facc15',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e6e8f2',
  brightBlack: '#5b6078',
  brightRed: '#ff8fa0',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#ffffff',
};

@Component({
  selector: 'app-terminal',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './terminal.component.html',
  styleUrl: './terminal.component.scss',
  host: { '[class.active]': 'active()' },
})
export class TerminalComponent implements OnDestroy {
  readonly session = input.required<Session>();
  readonly tabId = input.required<string>();
  readonly active = input(true);

  private backend = inject(Backend);
  private store = inject(StoreService);
  private dialogs = inject(DialogService);
  private host = viewChild.required<ElementRef<HTMLDivElement>>('host');
  private searchInput = viewChild<ElementRef<HTMLInputElement>>('searchInput');

  readonly keys = EXTRA_KEYS;
  readonly ctrl = signal(false);
  readonly alt = signal(false);
  readonly suggestions = signal<Suggestion[]>([]);
  readonly exited = signal<number | null | undefined>(undefined);
  readonly searching = signal(false);
  readonly showKeys = signal(matchMedia('(pointer: coarse)').matches);

  private term?: Terminal;
  private fit = new FitAddon();
  private search = new SearchAddon();
  private shellId?: string;
  private tracker = new LineTracker();
  private resizeObs?: ResizeObserver;
  private suggestTimer?: ReturnType<typeof setTimeout>;
  private resizeTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private integrated = false;
  private suggestSeq = 0;
  private dirCache!: DirCache;
  private disposed = false;

  constructor() {
    afterNextRender(() => void this.init());
    effect(() => {
      // Refit when the tab becomes visible again.
      if (this.active()) setTimeout(() => this.refit(), 30);
    });
    effect(() => {
      const size = this.store.settings().fontSize;
      if (this.term && this.term.options.fontSize !== size) {
        this.term.options.fontSize = size;
        this.refit();
      }
    });
  }

  private async init() {
    const session = this.session();
    this.dirCache = new DirCache(this.backend, session.connId);
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Code", Menlo, Consolas, monospace',
      fontSize: this.store.settings().fontSize,
      lineHeight: 1.15,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 10000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: THEME,
      smoothScrollDuration: 80,
    });
    this.term = term;
    term.loadAddon(this.fit);
    term.loadAddon(this.search);
    term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, '_blank')));
    const unicode = new Unicode11Addon();
    term.loadAddon(unicode);
    term.unicode.activeVersion = '11';
    term.open(this.host().nativeElement);
    const ta = this.host().nativeElement.querySelector('textarea');
    if (ta) {
      ta.setAttribute('autocapitalize', 'off');
      ta.setAttribute('autocorrect', 'off');
      ta.setAttribute('spellcheck', 'false');
      ta.setAttribute('enterkeyhint', 'send');
    }
    this.fit.fit();

    term.parser.registerOscHandler(7, (data) => {
      const path = parseOsc7(data);
      if (path && session.lastTerminal === this.tabId()) session.cwd.set(path);
      this.tracker.reset();
      return true;
    });

    term.onData((d) => this.userInput(d));
    term.onWriteParsed(() => this.scheduleSuggestions());
    term.textarea?.addEventListener('focus', () => (session.lastTerminal = this.tabId()));

    session.registerSink(this.tabId(), {
      write: (data) => this.send(data),
      focus: () => this.term?.focus(),
    });

    this.resizeObs = new ResizeObserver(() => this.refit());
    this.resizeObs.observe(this.host().nativeElement);

    try {
      this.shellId = await this.backend.openShell(session.connId, term.cols, term.rows, {
        onData: (bytes) => {
          term.write(bytes);
          this.armIntegration();
        },
        onExit: (code) => {
          this.exited.set(code);
          term.write(`\r\n\x1b[2m[Sitzung beendet${code != null ? `, Exit-Code ${code}` : ''}]\x1b[0m\r\n`);
        },
      });
      if (this.disposed) void this.backend.closeShell(this.shellId);
      if (this.active()) term.focus();
    } catch (e) {
      term.write(`\x1b[31mShell konnte nicht geöffnet werden: ${e instanceof Error ? e.message : e}\x1b[0m\r\n`);
      this.exited.set(null);
    }
  }

  /** After the first prompt (output idle), inject shell integration + startup command. */
  private armIntegration() {
    if (this.integrated) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.integrated || !this.term) return;
      this.integrated = true;
      const session = this.session();
      const shell = session.shellName;
      if (this.store.settings().shellIntegration && (shell === 'bash' || shell === 'zsh') && !this.backend.isDemo) {
        const probe = shellIntegrationScript(9);
        const x = this.term.buffer.active.cursorX;
        const rows = Math.floor((x + probe.length - 1) / this.term.cols) + 1;
        this.backend.writeShell(this.shellId!, shellIntegrationScript(rows)).catch(() => undefined);
      }
      const startup = session.profile.startupCommand?.trim();
      if (startup) setTimeout(() => this.send(startup + '\r'), 250);
    }, 450);
  }

  private userInput(data: string) {
    if (this.exited() !== undefined) return;
    let out = data;
    if (this.ctrl() && data.length === 1) {
      const c = data.toUpperCase().charCodeAt(0);
      if (c >= 64 && c <= 95) out = String.fromCharCode(c - 64);
      else if (data === ' ') out = '\x00';
      this.ctrl.set(false);
    }
    if (this.alt() && data.length === 1) {
      out = '\x1b' + out;
      this.alt.set(false);
    }
    this.send(out);
  }

  /** Sends data to the shell and keeps the line tracker in sync. */
  send(data: string) {
    if (!this.shellId) return;
    const session = this.session();
    session.lastTerminal = this.tabId();
    const lineBefore = this.tracker.line;
    const echoed = this.cursorLineMatches(lineBefore);
    const { submitted } = this.tracker.feed(data);
    // Only remember commands the terminal actually echoed - never passwords.
    if (submitted !== undefined && submitted.trim() && echoed) {
      this.store.addHistory(session.profile.id, submitted);
      if (/^\s*(cd|pushd|popd)\b/.test(submitted)) this.dirCache.clear();
    }
    if (submitted !== undefined) {
      this.suggestions.set([]);
      setTimeout(() => session.fsTick.update((v) => v + 1), 700);
    }
    this.backend.writeShell(this.shellId, data).catch((e) => this.dialogs.error(e));
  }

  private cursorLineMatches(line: string): boolean {
    const term = this.term;
    if (!term || !line) return !!term;
    const buf = term.buffer.active;
    let y = buf.baseY + buf.cursorY;
    let text = buf.getLine(y)?.translateToString(true) ?? '';
    while (y > 0 && buf.getLine(y)?.isWrapped && text.length < line.length + 200) {
      y--;
      text = (buf.getLine(y)?.translateToString(false) ?? '') + text;
    }
    return text.trimEnd().endsWith(line.trimEnd());
  }

  private scheduleSuggestions() {
    if (!this.store.settings().suggestions) return;
    clearTimeout(this.suggestTimer);
    this.suggestTimer = setTimeout(() => void this.updateSuggestions(), 70);
  }

  private async updateSuggestions() {
    const term = this.term;
    if (!term) return;
    const session = this.session();
    const line = this.tracker.line;
    const usable =
      this.tracker.reliable && term.buffer.active.type === 'normal' && this.exited() === undefined && this.cursorLineMatches(line);
    if (!usable) {
      this.suggestions.set([]);
      return;
    }
    const seq = ++this.suggestSeq;
    const list = await computeSuggestions({
      line,
      history: this.store.getHistory(session.profile.id),
      commands: session.commands(),
      cwd: session.cwd(),
      home: session.home,
      listDir: (dir) => this.dirCache.list(dir),
    });
    if (seq === this.suggestSeq) this.suggestions.set(list);
  }

  applySuggestion(s: Suggestion) {
    this.send(s.insert);
    this.term?.focus();
  }

  pressKey(k: ExtraKey) {
    if (k.mod === 'ctrl') this.ctrl.update((v) => !v);
    else if (k.mod === 'alt') this.alt.update((v) => !v);
    else if (k.send) {
      let data = k.send;
      if (this.alt()) {
        data = '\x1b' + data;
        this.alt.set(false);
      }
      if (this.ctrl() && data.length === 1) {
        this.userInput(data);
        return;
      }
      this.send(data);
    }
    this.term?.focus();
  }

  async paste() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) this.term?.paste(text);
    } catch {
      const text = await this.dialogs.prompt('Einfügen', 'Text', '', 'textarea', 'Einfügen');
      if (text) this.term?.paste(text);
    }
    this.term?.focus();
  }

  copySelection() {
    const sel = this.term?.getSelection();
    if (!sel) {
      this.dialogs.toast('Nichts markiert. Lange tippen oder ziehen zum Markieren.');
      return;
    }
    navigator.clipboard.writeText(sel).then(
      () => this.dialogs.toast('Kopiert', 'success'),
      () => this.dialogs.toast('Zwischenablage nicht verfügbar', 'error'),
    );
  }

  zoom(delta: number) {
    const size = Math.min(28, Math.max(8, this.store.settings().fontSize + delta));
    void this.store.updateSettings({ fontSize: size });
  }

  toggleSearch() {
    this.searching.update((v) => !v);
    if (this.searching()) setTimeout(() => this.searchInput()?.nativeElement.focus(), 30);
    else this.term?.focus();
  }

  doSearch(q: string, back = false) {
    if (!q) return;
    const opts = { caseSensitive: false, decorations: { matchOverviewRuler: '#a78bfa', activeMatchColorOverviewRuler: '#facc15', matchBackground: '#7c5cff66', activeMatchBackground: '#facc1588' } };
    if (back) this.search.findPrevious(q, opts);
    else this.search.findNext(q, opts);
  }

  onDragOver(e: DragEvent) {
    if (e.dataTransfer?.types.includes('application/x-mssh-paths')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  }

  onDrop(e: DragEvent) {
    const raw = e.dataTransfer?.getData('application/x-mssh-paths');
    if (!raw) return;
    e.preventDefault();
    const paths = JSON.parse(raw) as string[];
    this.send(paths.map((p) => shellQuote(p)).join(' ') + ' ');
    this.term?.focus();
  }

  private refit() {
    if (!this.term || !this.active()) return;
    const el = this.host().nativeElement;
    if (!el.offsetWidth || !el.offsetHeight) return;
    this.fit.fit();
    clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      if (this.shellId && this.term) void this.backend.resizeShell(this.shellId, this.term.cols, this.term.rows).catch(() => undefined);
    }, 120);
  }

  ngOnDestroy() {
    this.disposed = true;
    this.resizeObs?.disconnect();
    clearTimeout(this.suggestTimer);
    clearTimeout(this.idleTimer);
    this.session().unregisterSink(this.tabId());
    if (this.shellId) void this.backend.closeShell(this.shellId).catch(() => undefined);
    this.term?.dispose();
  }
}

export function shellQuote(p: string): string {
  return /^[\w@%+=:,./~-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}
