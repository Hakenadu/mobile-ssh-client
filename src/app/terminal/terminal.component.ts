import {
  ChangeDetectionStrategy,
  Component,
  computed,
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
import { WebglAddon } from '@xterm/addon-webgl';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { Backend, PixelSize } from '../core/backend';
import { Session } from '../core/session.service';
import { StoreService } from '../core/store.service';
import { DialogService } from '../ui/dialog.service';
import { IconComponent } from '../ui/icon.component';
import {
  LineTracker,
  Suggestion,
  computeSuggestions,
  parseOsc7,
  shellIntegrationScript,
} from './completion';
import { DirCache } from '../files/dir-cache';
import { SpecialKey, applyCtrl, encodeSpecialKey } from './keys';
import { CellPos, orderPos, selectionLength, wordAt, writeClipboard } from './selection';

interface ExtraKey {
  label: string;
  /** Literal text to send (single chars get the sticky modifiers applied). */
  send?: string;
  /** Special key, encoded according to the terminal modes and modifiers. */
  key?: SpecialKey;
  mod?: Modifier;
  icon?: string;
  title?: string;
  /** Auto-repeat while held (arrows, PgUp/PgDn, Del). */
  repeat?: boolean;
}

type Modifier = 'ctrl' | 'alt' | 'shift' | 'fn';

interface HandlePos {
  x: number;
  y: number;
  visible: boolean;
}

/** Hold this long without moving to start selecting. */
const LONG_PRESS_MS = 450;

const MOD_KEYS: ExtraKey[] = [
  { label: 'Esc', key: 'esc' },
  { label: 'Tab', key: 'tab' },
  { label: 'Ctrl', mod: 'ctrl' },
  { label: 'Alt', mod: 'alt' },
  { label: '⇧', mod: 'shift', title: 'Shift' },
];

const ARROW_KEYS: ExtraKey[] = [
  { label: '', icon: 'arrow-up', key: 'up', title: 'Hoch', repeat: true },
  { label: '', icon: 'arrow-down', key: 'down', title: 'Runter', repeat: true },
  { label: '', icon: 'arrow-left', key: 'left', title: 'Links', repeat: true },
  { label: '', icon: 'arrow-right', key: 'right', title: 'Rechts', repeat: true },
];

const MAIN_KEYS: ExtraKey[] = [
  ...MOD_KEYS,
  ...ARROW_KEYS,
  { label: 'Fn', mod: 'fn', title: 'Funktionstasten F1–F12' },
  { label: '/', send: '/' },
  { label: '-', send: '-' },
  { label: '|', send: '|' },
  { label: '~', send: '~' },
  { label: 'Home', key: 'home' },
  { label: 'End', key: 'end' },
  { label: 'PgUp', key: 'pgup', repeat: true },
  { label: 'PgDn', key: 'pgdn', repeat: true },
  { label: 'Del', key: 'del', repeat: true },
  { label: '^C', send: '\x03', title: 'Abbrechen (Ctrl+C)' },
  { label: '^D', send: '\x04', title: 'EOF (Ctrl+D)' },
  { label: '^Z', send: '\x1a', title: 'Pausieren (Ctrl+Z)' },
  { label: '^R', send: '\x12', title: 'History-Suche (Ctrl+R)' },
  { label: '^L', send: '\x0c', title: 'Bildschirm leeren' },
];

const FN_KEYS: ExtraKey[] = [
  ...MOD_KEYS,
  { label: 'Fn', mod: 'fn', title: 'Zurück zu den normalen Tasten' },
  ...Array.from({ length: 12 }, (_, i) => ({ label: `F${i + 1}`, key: `f${i + 1}` as SpecialKey })),
  { label: 'Ins', key: 'ins' },
  { label: 'Del', key: 'del', repeat: true },
  { label: 'Home', key: 'home' },
  { label: 'End', key: 'end' },
  ...ARROW_KEYS,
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
  private area = viewChild.required<ElementRef<HTMLDivElement>>('area');
  private searchInput = viewChild<ElementRef<HTMLInputElement>>('searchInput');

  readonly ctrl = signal(false);
  readonly alt = signal(false);
  readonly shift = signal(false);
  readonly fn = signal(false);
  readonly keys = computed(() => (this.fn() ? FN_KEYS : MAIN_KEYS));
  /** A full-screen / mouse-driven program (vim, htop, opencode …) owns the terminal. */
  readonly tui = signal(false);
  readonly suggestions = signal<Suggestion[]>([]);
  readonly exited = signal<number | null | undefined>(undefined);
  readonly searching = signal(false);
  readonly showKeys = signal(matchMedia('(pointer: coarse)').matches);
  /** Touch selection mode: handles + copy bar, keyboard stays closed. */
  readonly selecting = signal(false);
  readonly handles = signal<{ start: HandlePos; end: HandlePos; barBottom: boolean } | null>(null);

  private term?: Terminal;
  private webgl?: WebglAddon;
  private webglFailures = 0;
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
  /** The shell ended because the connection dropped (not by `exit`). */
  private lostConnection = false;
  private seenGeneration = 0;
  private sentSize = '';
  private repeatDelay?: ReturnType<typeof setTimeout>;
  private repeatTimer?: ReturnType<typeof setInterval>;
  private repeatFired = false;
  private cleanup: (() => void)[] = [];
  /** Selection ends (inclusive). `selAnchor` stays put while the other end moves. */
  private selAnchor: CellPos = { col: 0, row: 0 };
  private selFocus: CellPos = { col: 0, row: 0 };
  /** Word picked by the long-press; dragging extends from its far side. */
  private selWord?: [CellPos, CellPos];
  private applyingSelection = false;
  private lastTouch = 0;
  private dragHandle?: { pointerId: number; offsetY: number };
  private autoScroll?: ReturnType<typeof setInterval>;

  constructor() {
    afterNextRender(() => void this.init());
    effect(() => {
      const gen = this.session().generation();
      if (gen === this.seenGeneration) return;
      this.seenGeneration = gen;
      void this.resumeAfterReconnect();
    });
    effect(() => {
      // Refit when the tab becomes visible again.
      if (this.active()) setTimeout(() => this.refit(), 30);
    });
    effect(() => {
      const gpu = this.store.settings().gpuRendering;
      if (!this.term?.element) return;
      if (gpu && !this.webgl) {
        this.webglFailures = 0;
        this.loadWebgl(this.term);
      } else if (!gpu && this.webgl) {
        this.webgl.dispose();
        this.webgl = undefined;
      }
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
      // Wide glyphs (emoji, CJK, Nerd-Font icons) must not bleed into the next cell.
      rescaleOverlappingGlyphs: true,
      // Let TUIs query the window/cell size (CSI 14/16/18 t) - read-only, harmless.
      windowOptions: { getWinSizePixels: true, getCellSizePixels: true, getWinSizeChars: true },
    });
    this.term = term;
    term.loadAddon(this.fit);
    term.loadAddon(this.search);
    term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, '_blank')));
    const unicode = new Unicode11Addon();
    term.loadAddon(unicode);
    term.unicode.activeVersion = '11';
    // OSC 52: lets vim/tmux/opencode copy to the device clipboard. Reading the
    // clipboard from the remote side is deliberately not allowed.
    term.loadAddon(
      new ClipboardAddon(undefined, {
        readText: () => '',
        writeText: (_sel, text) => navigator.clipboard?.writeText(text).catch(() => undefined),
      }),
    );
    term.open(this.host().nativeElement);
    this.loadWebgl(term);
    void document.fonts?.ready.then(() => {
      this.webgl?.clearTextureAtlas();
      this.refit();
    });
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
    // Legacy (X10) mouse reports with coordinates > 95 are raw bytes.
    term.onBinary((d) => {
      if (this.shellId && this.exited() === undefined)
        void this.backend.writeShell(this.shellId, d, true).catch(() => undefined);
    });
    term.onWriteParsed(() => {
      this.updateTuiState();
      this.scheduleSuggestions();
    });
    term.buffer.onBufferChange(() => this.updateTuiState());
    term.onResize(() => this.scheduleResize());
    this.setupTouchScroll(this.host().nativeElement);
    this.setupSelectionGuards(this.host().nativeElement);
    term.onSelectionChange(() => {
      if (this.applyingSelection || !this.selecting()) return;
      // Cleared by the terminal itself (buffer switch, reset, mouse click).
      if (!term.hasSelection()) this.exitSelection();
      else this.updateHandles();
    });
    term.onRender(() => this.selecting() && this.updateHandles());
    term.onResize(() => this.selecting() && this.applySelection());
    term.textarea?.addEventListener('focus', () => (session.lastTerminal = this.tabId()));

    session.registerSink(this.tabId(), {
      write: (data) => this.send(data),
      focus: () => this.term?.focus(),
    });

    this.resizeObs = new ResizeObserver(() => this.refit());
    this.resizeObs.observe(this.host().nativeElement);
    // The on-screen keyboard shrinks the visual viewport; refit so the TUI's
    // bottom lines (status bar, input box) stay visible above it.
    const vv = window.visualViewport;
    if (vv) {
      const onVv = () => this.refit();
      vv.addEventListener('resize', onVv);
      this.cleanup.push(() => vv.removeEventListener('resize', onVv));
    }
    // Android drops the WebView's GPU surface while the app is in the
    // background; on return the canvas stays blank until something forces a
    // redraw (e.g. a touch). Repaint as soon as the page is visible again.
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      this.repaint();
      // The surface is sometimes restored a few frames late.
      setTimeout(() => this.repaint(), 250);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    window.addEventListener('focus', onVisible);
    this.cleanup.push(() => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
      window.removeEventListener('focus', onVisible);
    });

    const restored = session.terminals().find((t) => t.id === this.tabId())?.shellId;
    await this.startShell(term, restored);
  }

  /** Opens a new shell, or re-attaches to `attachTo` (a shell that kept running natively). */
  private async startShell(term: Terminal, attachTo?: string) {
    const session = this.session();
    const generation = session.generation();
    const handlers = {
      onData: (bytes: Uint8Array) => {
        term.write(bytes);
        this.armIntegration();
      },
      onExit: (code: number | null) => {
        this.exited.set(code);
        // No exit status: the channel vanished, i.e. the connection dropped.
        this.lostConnection = code === null;
        // The reconnect may already have happened before this exit arrived.
        if (this.lostConnection && session.generation() !== generation) {
          setTimeout(() => void this.resumeAfterReconnect(), 0);
        }
        term.write(
          code === null
            ? `\r\n\x1b[33m[Verbindung unterbrochen]\x1b[0m\r\n`
            : `\r\n\x1b[2m[Sitzung beendet, Exit-Code ${code}]\x1b[0m\r\n`,
        );
      },
    };
    if (attachTo) {
      try {
        await this.backend.attachShell(attachTo, handlers);
        this.shellId = attachTo;
        // Shell integration and the startup command already ran in this shell.
        this.integrated = true;
        this.exited.set(undefined);
        this.redrawRemote();
        if (this.active()) term.focus();
        return;
      } catch {
        /* the shell is gone: open a new one below */
      }
    }
    try {
      this.sentSize = `${term.cols}x${term.rows}`;
      this.shellId = await this.backend.openShell(session.connId, term.cols, term.rows, handlers, this.pixelSize());
      this.exited.set(undefined);
      if (this.disposed) void this.backend.closeShell(this.shellId);
      // The view may have been refitted while the channel was opening.
      this.scheduleResize();
      if (this.active()) term.focus();
    } catch (e) {
      term.write(
        `\x1b[31mShell konnte nicht geöffnet werden: ${e instanceof Error ? e.message : e}\x1b[0m\r\n`,
      );
      this.exited.set(null);
    }
  }

  /** After the connection was re-established: replace the dropped shell. */
  private async resumeAfterReconnect() {
    const term = this.term;
    if (!term || this.disposed || !this.lostConnection) return;
    this.lostConnection = false;
    this.integrated = false;
    this.tracker.reset();
    // Undo modes a program that died with the old shell may have left on
    // (alternate screen, mouse tracking, hidden cursor …) without wiping the scrollback.
    const leaveAlt = term.buffer.active.type === 'alternate' ? '\x1b[?1049l' : '';
    term.write(
      leaveAlt +
        '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1l\x1b[?25h\x1b[0m' +
        '\x1b[2m[Neu verbunden]\x1b[0m\r\n',
    );
    await this.startShell(term);
  }

  /** Makes a re-attached TUI (vim, htop …) repaint: a size change sends SIGWINCH. */
  private redrawRemote() {
    const term = this.term;
    if (!term || !this.shellId) return;
    const id = this.shellId;
    this.sentSize = `${term.cols}x${term.rows}`;
    void this.backend
      .resizeShell(id, term.cols, Math.max(4, term.rows - 1), this.pixelSize())
      .then(() => new Promise((r) => setTimeout(r, 80)))
      .then(() => this.backend.resizeShell(id, term.cols, term.rows, this.pixelSize()))
      .catch(() => undefined);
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
      if (
        this.store.settings().shellIntegration &&
        (shell === 'bash' || shell === 'zsh') &&
        !this.backend.isDemo
      ) {
        const probe = shellIntegrationScript(9);
        const x = this.term.buffer.active.cursorX;
        const rows = Math.floor((x + probe.length - 1) / this.term.cols) + 1;
        this.backend.writeShell(this.shellId!, shellIntegrationScript(rows)).catch(() => undefined);
      }
      const startup = session.profile.startupCommand?.trim();
      if (startup) setTimeout(() => this.send(startup + '\r'), 250);
    }, 450);
  }

  private loadWebgl(term: Terminal) {
    // GPU renderer: much faster for full-screen TUIs. Falls back to the DOM
    // renderer when WebGL2 is unavailable or the context keeps getting lost.
    if (this.webglFailures > 2 || !this.store.settings().gpuRendering) return;
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => {
        this.webglFailures++;
        gl.dispose();
        this.webgl = undefined;
        setTimeout(() => !this.disposed && this.term && this.loadWebgl(this.term), 500);
      });
      term.loadAddon(gl);
      this.webgl = gl;
    } catch {
      this.webglFailures = 99;
      this.webgl = undefined;
    }
  }

  /** Alternate screen or mouse tracking ⇒ a TUI is running. */
  private updateTuiState() {
    const term = this.term;
    if (!term) return;
    const tui = term.buffer.active.type === 'alternate' || term.modes.mouseTrackingMode !== 'none';
    if (tui === this.tui()) return;
    this.tui.set(tui);
    // Whatever was typed inside the TUI says nothing about the shell's line.
    this.tracker.reset();
    if (tui) {
      clearTimeout(this.suggestTimer);
      this.suggestSeq++;
      this.suggestions.set([]);
    }
  }

  /**
   * Touch scrolling. xterm.js' own viewport only reacts to its scrollbar on
   * touch devices, so vertical drags are handled here, with momentum:
   * - normal screen: scrolls the scrollback,
   * - TUI (alternate screen / mouse tracking): wheel events, which xterm.js
   *   turns into mouse-wheel reports or arrow keys.
   * Taps are left alone (focus, clicks into TUIs, links).
   */
  private setupTouchScroll(el: HTMLElement) {
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastT = 0;
    let velocity = 0; // px per ms, positive = finger moves up = scroll down
    let acc = 0;
    let tracking = false;
    let dragging = false;
    let clientX = 0;
    let clientY = 0;
    let raf = 0;
    let pressTimer: ReturnType<typeof setTimeout> | undefined;
    /** The long-press fired during this touch. */
    let pressed = false;
    /** Touch sequence started while the selection mode was on. */
    let wasSelecting = false;

    const cancelPress = () => {
      clearTimeout(pressTimer);
      pressTimer = undefined;
    };

    const stopMomentum = () => {
      cancelAnimationFrame(raf);
      raf = 0;
    };

    /** Applies a pixel delta, emitting whole lines. */
    const scrollBy = (dy: number) => {
      const term = this.term;
      if (!term) return;
      acc += dy;
      const step = Math.max(8, this.cellHeight());
      const lines = Math.trunc(acc / step);
      if (!lines) return;
      acc -= lines * step;
      if (this.tui()) {
        const target = term.element;
        for (let i = 0; i < Math.abs(lines); i++) {
          target?.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: Math.sign(lines),
              deltaMode: WheelEvent.DOM_DELTA_LINE,
              clientX,
              clientY,
              bubbles: true,
              cancelable: true,
            }),
          );
        }
      } else {
        term.scrollLines(lines);
      }
    };

    const start = (e: TouchEvent) => {
      stopMomentum();
      cancelPress();
      this.lastTouch = Date.now();
      tracking = e.touches.length === 1;
      dragging = false;
      pressed = false;
      if (!tracking) return;
      wasSelecting = this.selecting();
      const t = e.touches[0];
      startX = t.clientX;
      startY = lastY = clientY = t.clientY;
      clientX = t.clientX;
      lastT = e.timeStamp;
      velocity = 0;
      acc = 0;
      pressTimer = setTimeout(() => {
        pressTimer = undefined;
        if (!tracking || dragging) return;
        pressed = true;
        this.startSelectionAt(startX, startY);
      }, LONG_PRESS_MS);
    };

    const move = (e: TouchEvent) => {
      this.lastTouch = Date.now();
      if (e.touches.length !== 1) cancelPress();
      if (!tracking || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (pressed) {
        // Finger still down after the long-press: drag to extend the selection.
        e.preventDefault();
        e.stopPropagation();
        this.extendSelectionTo(t.clientX, t.clientY);
        return;
      }
      if (pressTimer && Math.hypot(t.clientX - startX, t.clientY - startY) > 8) cancelPress();
      if (!dragging) {
        const dy = Math.abs(t.clientY - startY);
        const dx = Math.abs(t.clientX - startX);
        if (dy < 8 || dy < dx) {
          if (dx > 12) tracking = false; // horizontal gesture: not ours
          return;
        }
        dragging = true;
        lastY = t.clientY;
      }
      e.preventDefault();
      e.stopPropagation();
      const dy = lastY - t.clientY;
      const dt = Math.max(1, e.timeStamp - lastT);
      // Smoothed velocity for the fling.
      velocity = 0.75 * (dy / dt) + 0.25 * velocity;
      lastY = t.clientY;
      lastT = e.timeStamp;
      clientX = t.clientX;
      clientY = t.clientY;
      scrollBy(dy);
    };

    const end = (e: TouchEvent) => {
      this.lastTouch = Date.now();
      cancelPress();
      if (!tracking) return;
      tracking = false;
      if (pressed) {
        pressed = false;
        this.stopAutoScroll();
        // No synthetic mouse events: they would focus the textarea (soft
        // keyboard) or click into a TUI.
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!dragging) {
        if (wasSelecting && this.selecting()) {
          // A tap ends the selection mode without opening the keyboard.
          if (e.cancelable) e.preventDefault();
          e.stopPropagation();
          this.exitSelection();
        }
        return;
      }
      dragging = false;
      e.stopPropagation();
      // No fling if the finger rested before lifting.
      if (e.timeStamp - lastT > 80 || Math.abs(velocity) < 0.25) return;
      let v = Math.max(-6, Math.min(6, velocity));
      let prev = performance.now();
      const step = (now: number) => {
        const dt = Math.min(48, now - prev);
        prev = now;
        scrollBy(v * dt);
        v *= Math.pow(0.95, dt / 16);
        raf = Math.abs(v) > 0.03 ? requestAnimationFrame(step) : 0;
      };
      raf = requestAnimationFrame(step);
    };

    el.addEventListener('touchstart', start, { capture: true, passive: true });
    el.addEventListener('touchmove', move, { capture: true, passive: false });
    el.addEventListener('touchend', end, { capture: true });
    el.addEventListener('touchcancel', end, { capture: true });
    this.cleanup.push(stopMomentum, cancelPress);
  }

  /**
   * On touch devices xterm.js' context menu handler (fired by a long-press)
   * moves its textarea under the finger and selects it, which pops up the
   * soft keyboard. The selection mode replaces it.
   */
  private setupSelectionGuards(el: HTMLElement) {
    const recentTouch = () => Date.now() - this.lastTouch < 1200;
    const onContext = (e: Event) => {
      if (!recentTouch()) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onMouseDown = (e: MouseEvent) => {
      // Compatibility mouse events of a touch while selecting.
      if (this.selecting() && recentTouch()) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    el.addEventListener('contextmenu', onContext, { capture: true });
    el.addEventListener('mousedown', onMouseDown, { capture: true });
  }

  // ---- touch selection ---------------------------------------------------

  private screenRect(): DOMRect | undefined {
    return this.term?.element?.querySelector<HTMLElement>('.xterm-screen')?.getBoundingClientRect();
  }

  /** Buffer cell under a client point (clamped to the visible screen). */
  private posFromPoint(x: number, y: number): CellPos | undefined {
    const term = this.term;
    const r = this.screenRect();
    if (!term || !r || !r.width || !r.height) return undefined;
    const cw = r.width / term.cols;
    const ch = r.height / term.rows;
    const col = Math.min(term.cols - 1, Math.max(0, Math.floor((x - r.left) / cw)));
    const vrow = Math.min(term.rows - 1, Math.max(0, Math.floor((y - r.top) / ch)));
    return { col, row: vrow + term.buffer.active.viewportY };
  }

  private startSelectionAt(x: number, y: number) {
    const term = this.term;
    const pos = this.posFromPoint(x, y);
    if (!term || !pos) return;
    this.selWord = wordAt(term.buffer.active, pos, term.cols);
    [this.selAnchor, this.selFocus] = this.selWord;
    this.selecting.set(true);
    this.applySelection();
    // Close the keyboard: the terminal gets its full height back.
    term.blur();
    (document.activeElement as HTMLElement | null)?.blur?.();
    try {
      navigator.vibrate?.(12);
    } catch {
      // not allowed - fine
    }
  }

  /** Long-press drag: extends from the word that was pressed. */
  private extendSelectionTo(x: number, y: number) {
    this.autoScrollFor(y, () => this.extendSelectionTo(x, y));
    const pos = this.posFromPoint(x, y);
    if (!pos || !this.selWord) return;
    const [ws, we] = this.selWord;
    if (pos.row < ws.row || (pos.row === ws.row && pos.col < ws.col)) {
      this.selAnchor = we;
    } else {
      this.selAnchor = ws;
    }
    this.selFocus = pos;
    if (pos.row === ws.row && pos.col >= ws.col && pos.col <= we.col) {
      this.selAnchor = ws;
      this.selFocus = we;
    }
    this.applySelection();
  }

  private applySelection() {
    const term = this.term;
    if (!term) return;
    const [s, e] = orderPos(this.selAnchor, this.selFocus);
    this.applyingSelection = true;
    try {
      term.select(s.col, s.row, selectionLength(s, e, term.cols));
    } finally {
      this.applyingSelection = false;
    }
    this.updateHandles();
  }

  private updateHandles() {
    const term = this.term;
    const r = this.screenRect();
    if (!term || !r) return;
    const a = this.area().nativeElement.getBoundingClientRect();
    const [s, e] = orderPos(this.selAnchor, this.selFocus);
    const cw = r.width / term.cols;
    const ch = r.height / term.rows;
    const top = term.buffer.active.viewportY;
    const place = (p: CellPos, right: boolean): HandlePos => {
      const vrow = p.row - top;
      return {
        x: r.left - a.left + (p.col + (right ? 1 : 0)) * cw,
        y: r.top - a.top + (vrow + 1) * ch,
        visible: vrow >= 0 && vrow < term.rows,
      };
    };
    const start = place(s, false);
    const end = place(e, true);
    // Keep the action bar away from the selected text.
    const barBottom = start.visible && start.y < 70;
    const cur = this.handles();
    if (
      cur &&
      cur.barBottom === barBottom &&
      [cur.start, cur.end].every((h, i) => {
        const n = i ? end : start;
        return h.x === n.x && h.y === n.y && h.visible === n.visible;
      })
    )
      return;
    this.handles.set({ start, end, barBottom });
  }

  handleDown(e: PointerEvent, which: 'start' | 'end') {
    e.preventDefault();
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const [s, en] = orderPos(this.selAnchor, this.selFocus);
    // The other end stays fixed.
    this.selAnchor = which === 'start' ? en : s;
    this.selFocus = which === 'start' ? s : en;
    this.selWord = undefined;
    // The finger sits below the handle; aim at the text line above it.
    const ch = this.cellHeight();
    const h = this.handles();
    const hy = which === 'start' ? h?.start.y : h?.end.y;
    const a = this.area().nativeElement.getBoundingClientRect();
    this.dragHandle = {
      pointerId: e.pointerId,
      offsetY: hy !== undefined ? e.clientY - (a.top + hy - ch / 2) : ch,
    };
  }

  handleMove(e: PointerEvent) {
    const d = this.dragHandle;
    if (!d || d.pointerId !== e.pointerId) return;
    e.preventDefault();
    const x = e.clientX;
    const y = e.clientY - d.offsetY;
    const move = () => {
      const pos = this.posFromPoint(x, y);
      if (!pos) return;
      this.selFocus = pos;
      this.applySelection();
    };
    this.autoScrollFor(y, move);
    move();
  }

  handleUp(e: PointerEvent) {
    if (this.dragHandle?.pointerId !== e.pointerId) return;
    this.dragHandle = undefined;
    this.stopAutoScroll();
  }

  /** Scrolls the scrollback while a selection drag sits at the top / bottom edge. */
  private autoScrollFor(y: number, step: () => void) {
    const term = this.term;
    const r = this.screenRect();
    if (!term || !r) return;
    const ch = r.height / term.rows;
    const dir = y < r.top + ch * 0.5 ? -1 : y > r.bottom - ch * 0.5 ? 1 : 0;
    this.stopAutoScroll();
    if (!dir || term.buffer.active.type !== 'normal') return;
    this.autoScroll = setInterval(() => {
      term.scrollLines(dir);
      step();
    }, 70);
  }

  private stopAutoScroll() {
    clearInterval(this.autoScroll);
    this.autoScroll = undefined;
  }

  selectAll() {
    const term = this.term;
    if (!term) return;
    const buf = term.buffer.active;
    this.selAnchor = { col: 0, row: 0 };
    this.selFocus = { col: term.cols - 1, row: buf.length - 1 };
    this.selWord = undefined;
    this.selecting.set(true);
    this.applySelection();
  }

  selectScreen() {
    const term = this.term;
    if (!term) return;
    const top = term.buffer.active.viewportY;
    this.selAnchor = { col: 0, row: top };
    this.selFocus = { col: term.cols - 1, row: top + term.rows - 1 };
    this.selWord = undefined;
    this.selecting.set(true);
    this.applySelection();
  }

  exitSelection() {
    this.stopAutoScroll();
    this.dragHandle = undefined;
    this.selWord = undefined;
    this.selecting.set(false);
    this.handles.set(null);
    this.applyingSelection = true;
    try {
      this.term?.clearSelection();
    } finally {
      this.applyingSelection = false;
    }
  }

  private cellHeight(): number {
    const term = this.term;
    const screen = term?.element?.querySelector<HTMLElement>('.xterm-screen');
    return term && screen ? screen.clientHeight / term.rows : 16;
  }

  private pixelSize(): PixelSize | undefined {
    const screen = this.term?.element?.querySelector<HTMLElement>('.xterm-screen');
    return screen && screen.clientWidth
      ? { width: screen.clientWidth, height: screen.clientHeight }
      : undefined;
  }

  private takeModifiers() {
    const mods = { ctrl: this.ctrl(), alt: this.alt(), shift: this.shift() };
    this.ctrl.set(false);
    this.alt.set(false);
    this.shift.set(false);
    return mods;
  }

  /** Input from xterm.js (soft or hardware keyboard), with sticky modifiers applied. */
  private userInput(data: string) {
    if (this.exited() !== undefined) return;
    if (!this.ctrl() && !this.alt() && !this.shift()) {
      this.send(data);
      return;
    }
    const mods = this.takeModifiers();
    let out = data;
    if (data.length === 1) {
      if (mods.shift) out = out.toUpperCase();
      if (mods.ctrl) out = applyCtrl(out);
      if (mods.alt) out = '\x1b' + out;
    }
    this.send(out);
  }

  /** Sends data to the shell and keeps the line tracker in sync. */
  send(data: string) {
    if (!this.shellId) return;
    const session = this.session();
    session.lastTerminal = this.tabId();
    if (this.tui()) {
      // Keystrokes for a TUI: no line tracking, no history, no suggestions.
      this.backend.writeShell(this.shellId, data).catch((e) => this.dialogs.error(e));
      return;
    }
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
      !this.tui() &&
      this.tracker.reliable &&
      term.buffer.active.type === 'normal' &&
      this.exited() === undefined &&
      this.cursorLineMatches(line);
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
    if (seq === this.suggestSeq && !this.tui()) this.suggestions.set(list);
  }

  applySuggestion(s: Suggestion) {
    this.send(s.insert);
    this.term?.focus();
  }

  pressKey(k: ExtraKey) {
    if (k.mod) {
      const sig = { ctrl: this.ctrl, alt: this.alt, shift: this.shift, fn: this.fn }[k.mod];
      sig.update((v) => !v);
      this.term?.focus();
      return;
    }
    if (this.exited() !== undefined) return;
    const data = this.encodeKey(k, this.takeModifiers());
    if (data) this.send(data);
    this.term?.focus();
  }

  private encodeKey(k: ExtraKey, mods: { ctrl: boolean; alt: boolean; shift: boolean }): string {
    if (k.key) {
      return encodeSpecialKey(k.key, mods, {
        applicationCursorKeys: this.term?.modes.applicationCursorKeysMode,
      });
    }
    let data = k.send ?? '';
    if (data.length === 1) {
      if (mods.shift) data = data.toUpperCase();
      if (mods.ctrl) data = applyCtrl(data);
    }
    return mods.alt ? '\x1b' + data : data;
  }

  /** Hold-to-repeat for arrows etc. (vim, htop and opencode need it). A short
   *  tap is handled by `keyClick`, so swiping the key bar sends nothing. */
  keyDown(e: PointerEvent, k: ExtraKey) {
    e.preventDefault();
    this.stopRepeat();
    this.repeatFired = false;
    if (!k.repeat || this.exited() !== undefined) return;
    this.repeatDelay = setTimeout(() => {
      const data = this.encodeKey(k, this.takeModifiers());
      this.repeatFired = true;
      this.send(data);
      this.repeatTimer = setInterval(() => this.send(data), 55);
    }, 400);
  }

  keyClick(k: ExtraKey) {
    this.stopRepeat();
    if (this.repeatFired) {
      this.repeatFired = false;
      return;
    }
    this.pressKey(k);
  }

  stopRepeat() {
    clearTimeout(this.repeatDelay);
    clearInterval(this.repeatTimer);
    this.repeatDelay = this.repeatTimer = undefined;
  }

  isOn(k: ExtraKey): boolean {
    switch (k.mod) {
      case 'ctrl':
        return this.ctrl();
      case 'alt':
        return this.alt();
      case 'shift':
        return this.shift();
      case 'fn':
        return this.fn();
    }
    return false;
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

  async copySelection() {
    const sel = this.term?.getSelection();
    if (!sel) {
      this.dialogs.toast('Nichts markiert. Zum Markieren lange auf den Text drücken.');
      return;
    }
    const ok = await writeClipboard(sel);
    if (ok) {
      const lines = sel.split('\n').length;
      this.dialogs.toast(lines > 1 ? `Kopiert (${lines} Zeilen)` : 'Kopiert', 'success');
      if (this.selecting()) this.exitSelection();
    } else {
      this.dialogs.toast('Zwischenablage nicht verfügbar', 'error');
    }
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
    const opts = {
      caseSensitive: false,
      decorations: {
        matchOverviewRuler: '#a78bfa',
        activeMatchColorOverviewRuler: '#facc15',
        matchBackground: '#7c5cff66',
        activeMatchBackground: '#facc1588',
      },
    };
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

  /** Redraws the whole viewport; recreates the WebGL renderer if its context died. */
  private repaint() {
    const term = this.term;
    if (!term || this.disposed) return;
    if (this.webgl) {
      const canvas = term.element?.querySelector<HTMLCanvasElement>('.xterm-screen canvas:not(.xterm-link-layer)');
      const gl = canvas?.getContext('webgl2') as WebGL2RenderingContext | null | undefined;
      if (!gl || gl.isContextLost()) {
        // Lost without a contextlost event: start over with a fresh renderer.
        this.webgl.dispose();
        this.webgl = undefined;
        this.loadWebgl(term);
      } else {
        this.webgl.clearTextureAtlas();
      }
    }
    this.refit();
    term.refresh(0, term.rows - 1);
  }

  private refit() {
    if (!this.term || !this.active()) return;
    const el = this.host().nativeElement;
    if (!el.offsetWidth || !el.offsetHeight) return;
    this.fit.fit();
    // fit() only fires onResize when cols/rows changed; the pixel size may
    // still differ, but that alone is not worth a SIGWINCH.
  }

  /** Sends window-change to the server (debounced, only on real changes). */
  private scheduleResize() {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      const term = this.term;
      if (!this.shellId || !term || this.exited() !== undefined) return;
      const size = `${term.cols}x${term.rows}`;
      if (size === this.sentSize) return;
      this.sentSize = size;
      void this.backend
        .resizeShell(this.shellId, term.cols, term.rows, this.pixelSize())
        .catch(() => undefined);
    }, 60);
  }

  ngOnDestroy() {
    this.disposed = true;
    this.stopAutoScroll();
    this.resizeObs?.disconnect();
    this.cleanup.forEach((fn) => fn());
    this.stopRepeat();
    clearTimeout(this.suggestTimer);
    clearTimeout(this.resizeTimer);
    clearTimeout(this.idleTimer);
    this.session().unregisterSink(this.tabId());
    if (this.shellId) void this.backend.closeShell(this.shellId).catch(() => undefined);
    this.term?.dispose();
  }
}

export function shellQuote(p: string): string {
  return /^[\w@%+=:,./~-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}
