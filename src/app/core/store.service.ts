import { Injectable, inject, signal } from '@angular/core';
import { Backend } from './backend';
import { DEFAULT_SETTINGS, KnownHost, Profile, Settings, StoredKey } from './models';

const HISTORY_LIMIT = 500;

/** Persistent app data (profiles, keys, known hosts, settings, history). */
@Injectable({ providedIn: 'root' })
export class StoreService {
  private backend = inject(Backend);

  readonly profiles = signal<Profile[]>([]);
  readonly keys = signal<StoredKey[]>([]);
  readonly knownHosts = signal<KnownHost[]>([]);
  readonly settings = signal<Settings>(DEFAULT_SETTINGS);
  private history: Record<string, string[]> = {};
  readonly ready: Promise<void>;

  constructor() {
    this.ready = this.load();
  }

  private async load() {
    const [profiles, keys, known, settings, history] = await Promise.all([
      this.backend.storeGet<Profile[]>('profiles'),
      this.backend.storeGet<StoredKey[]>('keys'),
      this.backend.storeGet<KnownHost[]>('known_hosts'),
      this.backend.storeGet<Partial<Settings>>('settings'),
      this.backend.storeGet<Record<string, string[]>>('history'),
    ]);
    this.profiles.set(profiles ?? (this.backend.isDemo ? [demoProfile()] : []));
    this.keys.set(keys ?? []);
    this.knownHosts.set(known ?? []);
    this.settings.set({ ...DEFAULT_SETTINGS, ...(settings ?? {}) });
    this.history = history ?? {};
  }

  async saveProfile(p: Profile) {
    const list = this.profiles().filter((x) => x.id !== p.id);
    this.profiles.set([p, ...list]);
    await this.backend.storeSet('profiles', this.profiles());
  }

  async touchProfile(id: string) {
    this.profiles.update((l) => l.map((p) => (p.id === id ? { ...p, lastUsed: Date.now() } : p)));
    await this.backend.storeSet('profiles', this.profiles());
  }

  async deleteProfile(id: string) {
    this.profiles.update((l) => l.filter((p) => p.id !== id));
    await this.backend.storeSet('profiles', this.profiles());
  }

  async saveKey(k: StoredKey) {
    this.keys.update((l) => [k, ...l.filter((x) => x.id !== k.id)]);
    await this.backend.storeSet('keys', this.keys());
  }

  async deleteKey(id: string) {
    this.keys.update((l) => l.filter((k) => k.id !== id));
    await this.backend.storeSet('keys', this.keys());
  }

  knownHost(host: string, port: number) {
    return this.knownHosts().find((h) => h.id === `${host}:${port}`);
  }

  async trustHost(host: string, port: number, fingerprint: string, algorithm: string) {
    const id = `${host}:${port}`;
    this.knownHosts.update((l) => [{ id, fingerprint, algorithm, added: Date.now() }, ...l.filter((h) => h.id !== id)]);
    await this.backend.storeSet('known_hosts', this.knownHosts());
  }

  async forgetHost(id: string) {
    this.knownHosts.update((l) => l.filter((h) => h.id !== id));
    await this.backend.storeSet('known_hosts', this.knownHosts());
  }

  async updateSettings(patch: Partial<Settings>) {
    this.settings.update((s) => ({ ...s, ...patch }));
    await this.backend.storeSet('settings', this.settings());
  }

  getHistory(profileId: string): string[] {
    return this.history[profileId] ?? [];
  }

  private historyTimer?: ReturnType<typeof setTimeout>;
  addHistory(profileId: string, command: string) {
    const cmd = command.trim();
    if (!cmd || cmd.startsWith(' ')) return;
    const list = (this.history[profileId] ?? []).filter((c) => c !== cmd);
    list.unshift(cmd);
    this.history[profileId] = list.slice(0, HISTORY_LIMIT);
    clearTimeout(this.historyTimer);
    this.historyTimer = setTimeout(() => void this.backend.storeSet('history', this.history), 1500);
  }
}

function demoProfile(): Profile {
  return {
    id: 'demo',
    name: 'Demo-Server',
    host: 'demo.local',
    port: 22,
    username: 'demo',
    authKind: 'password',
    password: 'demo',
    color: '#7c5cff',
  };
}
