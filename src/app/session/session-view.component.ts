import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { MobilePane, Session, SessionService } from '../core/session.service';
import { DialogService } from '../ui/dialog.service';
import { IconComponent } from '../ui/icon.component';
import { TerminalComponent } from '../terminal/terminal.component';
import { FileBrowserComponent } from '../files/file-browser.component';
import { EditorComponent } from '../editor/editor.component';
import { LayoutService } from '../ui/layout.service';

@Component({
  selector: 'app-session-view',
  imports: [IconComponent, TerminalComponent, FileBrowserComponent, EditorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './session-view.component.html',
  styleUrl: './session-view.component.scss',
})
export class SessionViewComponent {
  readonly session = input.required<Session>();
  readonly sessions = inject(SessionService);
  private dialogs = inject(DialogService);
  readonly layout = inject(LayoutService);

  readonly split = signal(false);
  readonly sidebarWidth = signal(Number(safeGet('mssh.sidebar')) || 340);

  readonly activeFile = computed(() => {
    const s = this.session();
    const tab = s.activeTab();
    const files = s.files();
    if (tab.startsWith('file:')) return files.find((f) => 'file:' + f.id === tab) ?? null;
    return null;
  });

  /** On phones the editor pane shows the last active file even while a terminal tab is "active". */
  private lastFileId = '';
  readonly paneFile = computed(() => {
    const s = this.session();
    const active = this.activeFile();
    if (active) {
      this.lastFileId = active.id;
      return active;
    }
    return s.files().find((f) => f.id === this.lastFileId) ?? s.files().at(-1) ?? null;
  });

  readonly activeTerminal = computed(() => {
    const tab = this.session().activeTab();
    return tab.startsWith('term:') ? tab.slice(5) : this.session().lastTerminal;
  });

  /** Which content the main area shows. */
  readonly showEditor = computed(() => {
    if (this.layout.wide()) return !!this.activeFile();
    return this.session().mobilePane() === 'editor' && !!this.paneFile();
  });

  setPane(p: MobilePane) {
    const s = this.session();
    s.mobilePane.set(p);
    if (p === 'terminal') s.activeTab.set('term:' + (s.lastTerminal || s.terminals()[0]?.id));
    if (p === 'editor') {
      const f = this.paneFile();
      if (f) s.activeTab.set('file:' + f.id);
    }
  }

  activateTab(tab: string) {
    const s = this.session();
    s.activeTab.set(tab);
    if (tab.startsWith('term:')) {
      s.lastTerminal = tab.slice(5);
      s.mobilePane.set('terminal');
    } else s.mobilePane.set('editor');
  }

  newTerminal() {
    this.session().addTerminal();
    this.session().mobilePane.set('terminal');
  }

  async closeTerminal(id: string, ev?: Event) {
    ev?.stopPropagation();
    const s = this.session();
    if (s.terminals().length === 1) {
      const ok = await this.dialogs.confirm('Letzte Shell schließen', 'Die Verbindung bleibt bestehen (Dateien & Editor). Neue Shell jederzeit über +.', 'Schließen');
      if (!ok) return;
    }
    s.closeTerminal(id);
  }

  closeFile(id: string, ev: Event) {
    ev.stopPropagation();
    const s = this.session();
    const f = s.files().find((x) => x.id === id);
    if (f && f.text !== f.original) {
      // Let the editor ask (it knows how to save).
      this.activateTab('file:' + id);
      this.dialogs.toast('Ungespeicherte Änderungen: bitte im Editor speichern oder verwerfen.', 'info');
      return;
    }
    s.closeFile(id);
  }

  async menu() {
    const s = this.session();
    const choice = await this.dialogs.actionSheet(s.title, [
      { label: 'Neue Shell', icon: 'plus', value: 'new' },
      { label: this.split() ? 'Split-Ansicht beenden' : 'Terminal + Dateien teilen', icon: 'split', value: 'split' },
      { label: 'Host-Fingerprint anzeigen', icon: 'shield', value: 'fp', hint: s.hostKey.slice(0, 22) + '…' },
      { label: 'Trennen', icon: 'logout', value: 'close', danger: true },
    ], `${s.profile.username}@${s.profile.host}:${s.profile.port}`);
    if (choice === 'new') this.newTerminal();
    if (choice === 'split') this.split.update((v) => !v);
    if (choice === 'fp') await this.dialogs.open({ title: 'Host-Schlüssel', detail: s.hostKey, actions: [{ label: 'OK', value: 'ok', kind: 'primary' }] });
    if (choice === 'close') await this.sessions.close(s);
  }

  startResize(ev: PointerEvent) {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = this.sidebarWidth();
    const move = (e: PointerEvent) => this.sidebarWidth.set(Math.min(700, Math.max(220, startW + e.clientX - startX)));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      try {
        localStorage.setItem('mssh.sidebar', String(this.sidebarWidth()));
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }
}

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
