import { Injectable, computed, inject, signal } from '@angular/core';
import { Backend } from './backend';
import { AuthConfig, HostKeyError, Profile } from './models';
import { StoreService } from './store.service';
import { DialogService } from '../ui/dialog.service';

export interface TerminalTab {
  id: string;
  title: string;
}

export interface OpenFile {
  id: string;
  path: string;
  name: string;
  kind: 'text' | 'image' | 'binary';
  /** Text as loaded from the server (to detect unsaved changes). */
  original: string;
  /** Current text inside the editor. */
  text: string;
  imageUrl?: string;
  size: number;
  readOnly: boolean;
}

export type MobilePane = 'terminal' | 'files' | 'editor';

/** Something that can receive text from the file browser (a terminal tab). */
export interface TerminalSink {
  write(data: string): void;
  focus(): void;
}

export class Session {
  readonly terminals = signal<TerminalTab[]>([]);
  readonly files = signal<OpenFile[]>([]);
  /** `term:<id>` or `file:<id>` */
  readonly activeTab = signal<string>('');
  readonly mobilePane = signal<MobilePane>('terminal');
  /** Current working directory reported by the active shell (OSC 7). */
  readonly cwd = signal<string>('');
  readonly connected = signal(true);
  readonly commands = signal<string[]>([]);
  /** Incremented when something may have changed files (command run, file saved). */
  readonly fsTick = signal(0);
  shellName = 'sh';
  private sinks = new Map<string, TerminalSink>();
  private termCounter = 0;
  lastTerminal = '';

  readonly dirtyCount = computed(() => this.files().filter((f) => f.text !== f.original).length);

  constructor(
    readonly id: string,
    readonly profile: Profile,
    readonly connId: string,
    readonly home: string,
    readonly hostKey: string,
  ) {
    this.cwd.set(home);
    this.addTerminal();
  }

  get title() {
    return this.profile.name || `${this.profile.username}@${this.profile.host}`;
  }

  addTerminal() {
    const id = crypto.randomUUID();
    this.termCounter++;
    this.terminals.update((t) => [...t, { id, title: `Shell ${this.termCounter}` }]);
    this.activeTab.set('term:' + id);
    this.lastTerminal = id;
    return id;
  }

  closeTerminal(id: string) {
    this.sinks.delete(id);
    this.terminals.update((t) => t.filter((x) => x.id !== id));
    if (this.activeTab() === 'term:' + id) this.activateFallback();
    if (this.lastTerminal === id) this.lastTerminal = this.terminals()[0]?.id ?? '';
  }

  registerSink(id: string, sink: TerminalSink) {
    this.sinks.set(id, sink);
  }
  unregisterSink(id: string) {
    this.sinks.delete(id);
  }

  /** Send text to the terminal the user worked with last. */
  sendToTerminal(text: string, opts: { run?: boolean; focus?: boolean } = {}) {
    let id = this.lastTerminal;
    if (!this.sinks.has(id)) id = this.terminals()[0]?.id ?? '';
    const sink = this.sinks.get(id);
    if (!sink) return false;
    sink.write(text + (opts.run ? '\r' : ''));
    if (opts.focus !== false) {
      this.activeTab.set('term:' + id);
      this.mobilePane.set('terminal');
      setTimeout(() => sink.focus(), 50);
    }
    return true;
  }

  openFile(file: OpenFile) {
    const existing = this.files().find((f) => f.path === file.path);
    if (existing) {
      this.activeTab.set('file:' + existing.id);
    } else {
      this.files.update((f) => [...f, file]);
      this.activeTab.set('file:' + file.id);
    }
    this.mobilePane.set('editor');
  }

  updateFile(id: string, patch: Partial<OpenFile>) {
    this.files.update((list) => list.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  }

  closeFile(id: string) {
    const f = this.files().find((x) => x.id === id);
    if (f?.imageUrl) URL.revokeObjectURL(f.imageUrl);
    this.files.update((list) => list.filter((x) => x.id !== id));
    if (this.activeTab() === 'file:' + id) this.activateFallback();
  }

  private activateFallback() {
    const file = this.files().at(-1);
    const term = this.terminals().find((t) => t.id === this.lastTerminal) ?? this.terminals()[0];
    this.activeTab.set(term ? 'term:' + term.id : file ? 'file:' + file.id : '');
    if (!file && this.mobilePane() === 'editor') this.mobilePane.set('terminal');
  }
}

@Injectable({ providedIn: 'root' })
export class SessionService {
  private backend = inject(Backend);
  private store = inject(StoreService);
  private dialogs = inject(DialogService);

  readonly sessions = signal<Session[]>([]);
  readonly activeId = signal<string | null>(null);
  readonly active = computed(() => this.sessions().find((s) => s.id === this.activeId()) ?? null);
  readonly connecting = signal<string | null>(null);

  async connect(profile: Profile): Promise<Session | null> {
    if (this.connecting()) return null;
    const auth = await this.resolveAuth(profile);
    if (!auth) return null;
    this.connecting.set(profile.id);
    try {
      let accept: string | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const known = this.store.knownHost(profile.host, profile.port);
          const res = await this.backend.connect({
            host: profile.host,
            port: profile.port,
            username: profile.username,
            auth,
            knownHostKey: known?.fingerprint ?? null,
            acceptHostKey: accept,
          });
          if (!known || known.fingerprint !== res.hostKey) {
            await this.store.trustHost(profile.host, profile.port, res.hostKey, res.hostKeyAlgorithm);
          }
          await this.store.touchProfile(profile.id);
          const session = new Session(crypto.randomUUID(), profile, res.id, profile.startDir || res.home, res.hostKey);
          this.sessions.update((s) => [...s, session]);
          this.activeId.set(session.id);
          void this.loadCompletionData(session);
          return session;
        } catch (e) {
          if (e instanceof HostKeyError && attempt === 0) {
            const ok = await this.askHostKey(profile, e);
            if (!ok) return null;
            accept = e.fingerprint;
            continue;
          }
          throw e;
        }
      }
      return null;
    } catch (e) {
      this.dialogs.error(e);
      return null;
    } finally {
      this.connecting.set(null);
    }
  }

  private async resolveAuth(profile: Profile): Promise<AuthConfig | null> {
    if (profile.authKind === 'key') {
      const key = this.store.keys().find((k) => k.id === profile.keyId);
      if (!key) {
        this.dialogs.toast('Kein Schlüssel ausgewählt', 'error');
        return null;
      }
      return { kind: 'key', privateKey: key.privateKey, passphrase: key.passphrase };
    }
    if (profile.password) return { kind: 'password', password: profile.password };
    const pw = await this.dialogs.prompt(`${profile.username}@${profile.host}`, 'Passwort', '', 'password', 'Verbinden');
    return pw === null ? null : { kind: 'password', password: pw };
  }

  private async askHostKey(profile: Profile, e: HostKeyError) {
    const changed = e.state === 'changed';
    const r = await this.dialogs.open({
      title: changed ? 'Achtung: Host-Schlüssel geändert!' : 'Neuer Server',
      tone: changed ? 'danger' : 'warning',
      message: changed
        ? `Der Schlüssel von ${profile.host} stimmt nicht mehr mit dem gespeicherten überein. Das kann eine Neuinstallation sein, aber auch ein Angriff (Man-in-the-Middle). Nur fortfahren, wenn du den neuen Fingerabdruck geprüft hast.`
        : `Die Echtheit von ${profile.host} ist noch unbekannt. Prüfe den Fingerabdruck (${e.algorithm}) und vertraue dem Server nur, wenn er übereinstimmt.`,
      detail: e.fingerprint,
      actions: [
        { label: 'Abbrechen', value: 'cancel', kind: 'plain' },
        { label: changed ? 'Trotzdem vertrauen' : 'Vertrauen & verbinden', value: 'ok', kind: changed ? 'danger' : 'primary' },
      ],
    });
    return r.action === 'ok';
  }

  /** Loads command names for autocompletion (once per connection). */
  private async loadCompletionData(session: Session) {
    try {
      const shell = await this.backend.exec(session.connId, 'echo $SHELL', 5000);
      session.shellName = shell.stdout.trim().split('/').pop() || 'sh';
      const out = await this.backend.exec(
        session.connId,
        `if command -v bash >/dev/null 2>&1; then bash -c 'compgen -c'; else (IFS=:; for d in $PATH; do ls -1 "$d"; done); fi 2>/dev/null | sort -u | head -n 8000`,
        10000,
      );
      const cmds = out.stdout.split('\n').map((s) => s.trim()).filter((s) => s && /^[\w.+-]+$/.test(s));
      session.commands.set(cmds);
    } catch {
      /* completion is best effort */
    }
  }

  activate(id: string | null) {
    this.activeId.set(id);
  }

  async close(session: Session) {
    if (session.dirtyCount() > 0) {
      const ok = await this.dialogs.confirm('Ungespeicherte Änderungen', `${session.dirtyCount()} Datei(en) haben ungespeicherte Änderungen. Trotzdem trennen?`, 'Trennen', true);
      if (!ok) return;
    }
    await this.backend.disconnect(session.connId).catch(() => undefined);
    for (const f of session.files()) if (f.imageUrl) URL.revokeObjectURL(f.imageUrl);
    this.sessions.update((l) => l.filter((s) => s.id !== session.id));
    if (this.activeId() === session.id) this.activeId.set(this.sessions()[0]?.id ?? null);
  }
}
