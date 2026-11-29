import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Backend } from '../core/backend';
import { Profile, StoredKey } from '../core/models';
import { SessionService } from '../core/session.service';
import { StoreService } from '../core/store.service';
import { DialogService } from '../ui/dialog.service';
import { IconComponent } from '../ui/icon.component';

type Tab = 'hosts' | 'keys' | 'known' | 'settings';

const COLORS = ['#7c5cff', '#22d3ee', '#4ade80', '#facc15', '#fb923c', '#f472b6', '#60a5fa', '#a3a3a3'];

@Component({
  selector: 'app-home',
  imports: [IconComponent, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './home.component.html',
  styleUrl: './home.component.scss',
})
export class HomeComponent {
  readonly store = inject(StoreService);
  readonly sessions = inject(SessionService);
  readonly backend = inject(Backend);
  private dialogs = inject(DialogService);

  readonly tab = signal<Tab>('hosts');
  readonly query = signal('');
  readonly editing = signal<Profile | null>(null);
  readonly colors = COLORS;

  readonly profiles = computed(() => {
    const q = this.query().toLowerCase();
    return [...this.store.profiles()]
      .filter((p) => !q || `${p.name} ${p.username}@${p.host}`.toLowerCase().includes(q))
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || a.name.localeCompare(b.name));
  });

  initials(p: Profile) {
    const src = p.name || p.host;
    return src
      .split(/[\s.-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((s) => s[0]!.toUpperCase())
      .join('');
  }

  lastUsed(p: Profile) {
    if (!p.lastUsed) return 'noch nie verbunden';
    const diff = (Date.now() - p.lastUsed) / 1000;
    if (diff < 60) return 'gerade eben';
    if (diff < 3600) return `vor ${Math.round(diff / 60)} min`;
    if (diff < 86400) return `vor ${Math.round(diff / 3600)} h`;
    return `vor ${Math.round(diff / 86400)} Tagen`;
  }

  connect(p: Profile) {
    void this.sessions.connect(p);
  }

  newProfile() {
    this.editing.set({
      id: crypto.randomUUID(),
      name: '',
      host: '',
      port: 22,
      username: '',
      authKind: 'password',
      color: COLORS[this.store.profiles().length % COLORS.length],
    });
  }

  edit(p: Profile) {
    this.editing.set({ ...p });
  }

  async profileMenu(p: Profile, ev: Event) {
    ev.stopPropagation();
    const c = await this.dialogs.actionSheet(p.name || p.host, [
      { label: 'Verbinden', icon: 'zap', value: 'connect' },
      { label: 'Bearbeiten', icon: 'pencil', value: 'edit' },
      { label: 'Duplizieren', icon: 'copy', value: 'dup' },
      { label: 'Löschen', icon: 'trash', value: 'delete', danger: true },
    ], `${p.username}@${p.host}:${p.port}`);
    if (c === 'connect') this.connect(p);
    if (c === 'edit') this.edit(p);
    if (c === 'dup') this.editing.set({ ...p, id: crypto.randomUUID(), name: `${p.name} (Kopie)`, lastUsed: undefined });
    if (c === 'delete' && (await this.dialogs.confirm('Verbindung löschen', `"${p.name || p.host}" löschen?`, 'Löschen', true))) {
      await this.store.deleteProfile(p.id);
    }
  }

  async saveProfile(p: Profile, connect = false) {
    if (!p.host.trim() || !p.username.trim()) {
      this.dialogs.toast('Host und Benutzer sind Pflichtfelder', 'error');
      return;
    }
    // "user@host:port" in the host field is a common shortcut.
    const m = /^(?:([^@\s]+)@)?([^:\s]+)(?::(\d+))?$/.exec(p.host.trim());
    if (m) {
      if (m[1] && !p.username) p.username = m[1];
      p.host = m[2];
      if (m[3]) p.port = Number(m[3]);
    }
    p.port = Number(p.port) || 22;
    if (!p.name.trim()) p.name = p.host;
    if (p.authKind === 'key') delete p.password;
    await this.store.saveProfile(p);
    this.editing.set(null);
    if (connect) this.connect(p);
  }

  // --- keys -----------------------------------------------------------------

  async generateKey(attachTo?: Profile) {
    const name = await this.dialogs.prompt('Neuer Schlüssel (Ed25519)', 'Name', `mobile-ssh-${new Date().toISOString().slice(0, 10)}`, 'text', 'Erzeugen');
    if (!name) return;
    try {
      const k = await this.backend.generateKey(name);
      const stored: StoredKey = { id: crypto.randomUUID(), name, privateKey: k.privateKey, publicKey: k.publicKey, created: Date.now() };
      await this.store.saveKey(stored);
      if (attachTo) attachTo.keyId = stored.id;
      await this.showPublicKey(stored);
    } catch (e) {
      this.dialogs.error(e);
    }
  }

  async importKey(attachTo?: Profile) {
    const r = await this.dialogs.open({
      title: 'Schlüssel importieren',
      message: 'OpenSSH- oder PEM-Format (z. B. Inhalt von ~/.ssh/id_ed25519). PuTTY-.ppk bitte vorher mit PuTTYgen nach OpenSSH exportieren.',
      fields: [
        { key: 'name', label: 'Name', value: 'Importierter Schlüssel' },
        { key: 'key', label: 'Privater Schlüssel', type: 'textarea', placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----' },
        { key: 'pass', label: 'Passphrase (optional)', type: 'password' },
      ],
      actions: [
        { label: 'Abbrechen', value: 'cancel', kind: 'plain' },
        { label: 'Importieren', value: 'ok', kind: 'primary' },
      ],
    });
    if (r.action !== 'ok') return;
    try {
      const privateKey = r.values['key'].trim() + '\n';
      const publicKey = await this.backend.publicKey(privateKey, r.values['pass'] || undefined);
      const stored: StoredKey = {
        id: crypto.randomUUID(),
        name: r.values['name'] || 'Schlüssel',
        privateKey,
        publicKey,
        passphrase: r.values['pass'] || undefined,
        created: Date.now(),
      };
      await this.store.saveKey(stored);
      if (attachTo) attachTo.keyId = stored.id;
      this.dialogs.toast('Schlüssel importiert', 'success');
    } catch (e) {
      this.dialogs.error(e);
    }
  }

  async showPublicKey(k: StoredKey) {
    const r = await this.dialogs.open({
      title: k.name,
      message: 'Öffentlicher Schlüssel: auf dem Server in ~/.ssh/authorized_keys eintragen.',
      detail: k.publicKey,
      actions: [
        { label: 'Schließen', value: 'close', kind: 'plain' },
        { label: 'Kopieren', value: 'copy', kind: 'primary' },
      ],
    });
    if (r.action === 'copy') {
      await navigator.clipboard.writeText(k.publicKey).then(
        () => this.dialogs.toast('Kopiert', 'success', 1500),
        () => this.dialogs.toast('Zwischenablage nicht verfügbar', 'error'),
      );
    }
  }

  async deleteKey(k: StoredKey) {
    const used = this.store.profiles().filter((p) => p.keyId === k.id).length;
    const ok = await this.dialogs.confirm('Schlüssel löschen', `"${k.name}" löschen?${used ? ` Wird von ${used} Verbindung(en) verwendet.` : ''}`, 'Löschen', true);
    if (ok) await this.store.deleteKey(k.id);
  }

  async forgetHost(id: string) {
    if (await this.dialogs.confirm('Host vergessen', `Gespeicherten Fingerabdruck für ${id} löschen? Beim nächsten Verbinden wird erneut gefragt.`, 'Vergessen', true)) {
      await this.store.forgetHost(id);
    }
  }

  isExisting(p: Profile) {
    return this.store.profiles().some((x) => x.id === p.id);
  }

  keyName(id?: string) {
    return this.store.keys().find((k) => k.id === id)?.name ?? '–';
  }

  date(ms: number) {
    return new Date(ms).toLocaleDateString('de-DE');
  }

  setFont(delta: number) {
    const size = Math.min(28, Math.max(8, this.store.settings().fontSize + delta));
    void this.store.updateSettings({ fontSize: size });
  }
}
