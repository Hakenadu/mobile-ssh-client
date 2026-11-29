import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { Backend } from '../core/backend';
import { FileEntry } from '../core/models';
import { Session } from '../core/session.service';
import { StoreService } from '../core/store.service';
import { DialogService, SheetAction } from '../ui/dialog.service';
import { IconComponent } from '../ui/icon.component';
import { shellQuote } from '../terminal/terminal.component';
import { FileOpenService } from './file-open.service';
import { baseName, extension, fileIcon, formatDate, formatSize, isArchive, isDirLike, joinPath, parentDir, permString } from './file-utils';

type SortKey = 'name' | 'size' | 'mtime';

interface Clip {
  mode: 'copy' | 'cut';
  paths: string[];
}

@Component({
  selector: 'app-file-browser',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './file-browser.component.html',
  styleUrl: './file-browser.component.scss',
})
export class FileBrowserComponent {
  readonly session = input.required<Session>();
  readonly compact = input(false);

  private backend = inject(Backend);
  private store = inject(StoreService);
  private dialogs = inject(DialogService);
  private opener = inject(FileOpenService);
  private uploadInput = viewChild.required<ElementRef<HTMLInputElement>>('upload');

  readonly path = signal('');
  readonly entries = signal<FileEntry[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly filter = signal('');
  readonly showFilter = signal(false);
  readonly sort = signal<SortKey>('name');
  readonly sortDesc = signal(false);
  readonly selected = signal<Set<string>>(new Set());
  readonly selecting = computed(() => this.selected().size > 0);
  readonly clip = signal<Clip | null>(null);
  readonly dropping = signal(false);
  readonly busy = signal<string | null>(null);

  readonly showHidden = computed(() => this.store.settings().showHidden);
  readonly follow = computed(() => this.store.settings().followTerminal);

  readonly crumbs = computed(() => {
    const p = this.path();
    const parts = p.split('/').filter(Boolean);
    const out = [{ name: '/', path: '/' }];
    let acc = '';
    for (const part of parts) {
      acc += '/' + part;
      out.push({ name: part, path: acc });
    }
    return out;
  });

  readonly visible = computed(() => {
    const q = this.filter().toLowerCase();
    const hidden = this.showHidden();
    const key = this.sort();
    const dir = this.sortDesc() ? -1 : 1;
    return this.entries()
      .filter((e) => (hidden || !e.name.startsWith('.')) && (!q || e.name.toLowerCase().includes(q)))
      .sort((a, b) => {
        const d = Number(isDirLike(b)) - Number(isDirLike(a));
        if (d) return d;
        if (key === 'size') return (a.size - b.size) * dir;
        if (key === 'mtime') return ((a.mtime ?? 0) - (b.mtime ?? 0)) * dir;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * dir;
      });
  });

  readonly icon = fileIcon;
  readonly size = formatSize;
  readonly date = formatDate;
  readonly perms = permString;
  readonly isDir = isDirLike;

  private longPressTimer?: ReturnType<typeof setTimeout>;
  private longPressed = false;
  private crumbBar = viewChild<ElementRef<HTMLElement>>('crumbBar');

  constructor() {
    effect(() => {
      const s = this.session();
      untracked(() => void this.navigate(s.cwd() || s.home));
    });
    // Refresh quietly after commands ran or files were saved.
    effect(() => {
      const tick = this.session().fsTick();
      if (tick !== this.lastTick && untracked(() => this.path())) {
        this.lastTick = tick;
        untracked(() => void this.refresh());
      }
    });
    // Follow the terminal's working directory (reported via OSC 7).
    effect(() => {
      const cwd = this.session().cwd();
      if (untracked(() => this.follow()) && cwd && cwd !== untracked(() => this.path())) {
        untracked(() => void this.navigate(cwd));
      }
    });
  }

  private lastTick = 0;

  async navigate(path: string, opts: { quiet?: boolean } = {}) {
    if (!opts.quiet) this.loading.set(true);
    try {
      const list = await this.backend.list(this.session().connId, path);
      this.path.set(path);
      this.entries.set(list);
      this.error.set(null);
      this.selected.set(new Set());
      if (!opts.quiet) this.filter.set('');
      setTimeout(() => {
        const bar = this.crumbBar()?.nativeElement;
        if (bar) bar.scrollLeft = bar.scrollWidth;
      });
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
      if (!this.path()) this.path.set(path);
    } finally {
      this.loading.set(false);
    }
  }

  refresh() {
    return this.navigate(this.path(), { quiet: true });
  }

  up() {
    void this.navigate(parentDir(this.path()));
  }

  home() {
    void this.navigate(this.session().home);
  }

  toggleFollow() {
    const next = !this.follow();
    void this.store.updateSettings({ followTerminal: next });
    if (next) void this.navigate(this.session().cwd());
    this.dialogs.toast(next ? 'Dateibrowser folgt dem Terminal' : 'Dateibrowser unabhängig vom Terminal', 'info', 1800);
  }

  toggleHidden() {
    void this.store.updateSettings({ showHidden: !this.showHidden() });
  }

  setSort(key: SortKey) {
    if (this.sort() === key) this.sortDesc.update((v) => !v);
    else {
      this.sort.set(key);
      this.sortDesc.set(key !== 'name');
    }
  }

  // --- interaction --------------------------------------------------------

  onPointerDown(e: FileEntry, ev: PointerEvent) {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    this.longPressed = false;
    clearTimeout(this.longPressTimer);
    this.longPressTimer = setTimeout(() => {
      this.longPressed = true;
      navigator.vibrate?.(15);
      if (this.selecting()) this.toggleSelect(e);
      else void this.showActions(e);
    }, 480);
  }

  cancelLongPress() {
    clearTimeout(this.longPressTimer);
  }

  onClick(e: FileEntry, ev: MouseEvent) {
    clearTimeout(this.longPressTimer);
    if (this.longPressed) {
      this.longPressed = false;
      return;
    }
    if (this.selecting() || ev.ctrlKey || ev.metaKey) {
      this.toggleSelect(e);
      return;
    }
    void this.activate(e);
  }

  onContextMenu(e: FileEntry, ev: MouseEvent) {
    ev.preventDefault();
    clearTimeout(this.longPressTimer);
    void this.showActions(e);
  }

  async activate(e: FileEntry) {
    if (isDirLike(e)) {
      await this.navigate(e.path);
      return;
    }
    await this.opener.open(this.session(), e.path);
  }

  toggleSelect(e: FileEntry) {
    this.selected.update((s) => {
      const n = new Set(s);
      if (n.has(e.path)) n.delete(e.path);
      else n.add(e.path);
      return n;
    });
  }

  selectAll() {
    this.selected.set(new Set(this.visible().map((e) => e.path)));
  }

  clearSelection() {
    this.selected.set(new Set());
  }

  onDragStart(e: FileEntry, ev: DragEvent) {
    const paths = this.selected().has(e.path) ? [...this.selected()] : [e.path];
    ev.dataTransfer?.setData('application/x-mssh-paths', JSON.stringify(paths));
    ev.dataTransfer?.setData('text/plain', paths.map(shellQuote).join(' '));
  }

  // --- terminal integration ----------------------------------------------

  cdHere(path = this.path()) {
    this.session().sendToTerminal(`cd ${shellQuote(path)}`, { run: true });
  }

  insertPaths(paths: string[]) {
    this.session().sendToTerminal(paths.map(shellQuote).join(' ') + ' ');
  }

  private runInTerminal(cmd: string, cdFirst = true) {
    const prefix = cdFirst && this.session().cwd() !== this.path() ? `cd ${shellQuote(this.path())} && ` : '';
    this.session().sendToTerminal(prefix + cmd, { run: true });
  }

  // --- actions --------------------------------------------------------------

  async showActions(e: FileEntry) {
    const dir = isDirLike(e);
    const exec = !dir && ((e.permissions ?? 0) & 0o111) !== 0;
    const ext = extension(e.name);
    const actions: SheetAction[] = [];
    if (dir) {
      actions.push({ label: 'Öffnen', icon: 'folder-open', value: 'open' });
      actions.push({ label: 'Im Terminal: cd hierher', icon: 'terminal', value: 'cd' });
    } else {
      actions.push({ label: 'Im Editor öffnen', icon: 'pencil', value: 'open' });
      if (exec || ['sh', 'bash', 'py'].includes(ext)) actions.push({ label: 'Im Terminal ausführen', icon: 'play', value: 'run' });
      if (ext === 'log' || e.name.includes('log')) actions.push({ label: 'Live verfolgen (tail -f)', icon: 'zap', value: 'tail' });
      actions.push({ label: 'Mit less anzeigen', icon: 'file-text', value: 'less' });
      if (isArchive(e.name)) actions.push({ label: 'Hier entpacken', icon: 'file-archive', value: 'extract' });
    }
    actions.push(
      { label: 'Pfad ins Terminal einfügen', icon: 'square-terminal', value: 'insert' },
      { label: 'Pfad kopieren', icon: 'copy', value: 'copy-path' },
    );
    if (!dir) actions.push({ label: 'Herunterladen', icon: 'download', value: 'download' });
    actions.push(
      { label: 'Umbenennen', icon: 'type', value: 'rename' },
      { label: 'Kopieren', icon: 'copy', value: 'clip-copy' },
      { label: 'Ausschneiden', icon: 'cut', value: 'clip-cut' },
      { label: 'Rechte ändern', icon: 'lock', value: 'chmod', hint: permString(e.permissions, e.kind) },
      { label: 'Auswählen', icon: 'select', value: 'select' },
      { label: 'Löschen', icon: 'trash', value: 'delete', danger: true },
    );
    const sub = [e.kind === 'symlink' ? 'Symlink' : dir ? 'Ordner' : formatSize(e.size), formatDate(e.mtime), e.user].filter(Boolean).join(' · ');
    const choice = await this.dialogs.actionSheet(e.name, actions, sub);
    if (!choice) return;
    await this.runAction(choice, [e]);
  }

  async runAction(action: string, items: FileEntry[]) {
    const paths = items.map((i) => i.path);
    const first = items[0];
    const id = this.session().connId;
    try {
      switch (action) {
        case 'open':
          return this.activate(first);
        case 'cd':
          return this.cdHere(first.path);
        case 'run':
          return this.runInTerminal(((first.permissions ?? 0) & 0o111 ? './' : extension(first.name) === 'py' ? 'python3 ' : 'bash ') + shellQuote(first.name));
        case 'tail':
          return this.runInTerminal(`tail -n 200 -f ${shellQuote(first.path)}`, false);
        case 'less':
          return this.runInTerminal(`less ${shellQuote(first.path)}`, false);
        case 'extract':
          return this.runInTerminal(extractCommand(first.name));
        case 'insert':
          return this.insertPaths(paths);
        case 'copy-path':
          await navigator.clipboard.writeText(paths.join('\n'));
          return this.dialogs.toast('Pfad kopiert', 'success', 1500);
        case 'download':
          return this.download(items.filter((i) => !isDirLike(i)));
        case 'rename': {
          const name = await this.dialogs.prompt('Umbenennen', 'Neuer Name', first.name, 'text', 'Umbenennen');
          if (!name || name === first.name) return;
          await this.backend.rename(id, first.path, joinPath(parentDir(first.path), name));
          break;
        }
        case 'clip-copy':
        case 'clip-cut':
          this.clip.set({ mode: action === 'clip-copy' ? 'copy' : 'cut', paths });
          this.clearSelection();
          return this.dialogs.toast(`${paths.length} Element(e) ${action === 'clip-copy' ? 'kopiert' : 'ausgeschnitten'}. Im Zielordner "Einfügen" tippen.`, 'info');
        case 'chmod': {
          const current = ((first.permissions ?? 0o644) & 0o7777).toString(8);
          const v = await this.dialogs.prompt('Rechte ändern', 'Oktal, z. B. 644 oder 755', current, 'text', 'Übernehmen');
          if (!v) return;
          if (!/^[0-7]{3,4}$/.test(v)) return this.dialogs.toast('Ungültiger Wert', 'error');
          for (const p of paths) await this.backend.chmod(id, p, parseInt(v, 8));
          break;
        }
        case 'select':
          return this.toggleSelect(first);
        case 'delete': {
          const label = items.length === 1 ? `"${first.name}"` : `${items.length} Elemente`;
          if (this.store.settings().confirmDelete) {
            const ok = await this.dialogs.confirm('Löschen', `${label} endgültig löschen? Ordner werden mit Inhalt gelöscht.`, 'Löschen', true);
            if (!ok) return;
          }
          this.busy.set('Lösche…');
          await this.backend.delete(id, paths);
          this.dialogs.toast(`${label} gelöscht`, 'success', 1500);
          break;
        }
      }
      await this.refresh();
    } catch (e) {
      this.dialogs.error(e);
    } finally {
      this.busy.set(null);
    }
  }

  selectionAction(action: string) {
    const items = this.entries().filter((e) => this.selected().has(e.path));
    if (items.length) void this.runAction(action, items);
  }

  async paste() {
    const clip = this.clip();
    if (!clip) return;
    const id = this.session().connId;
    try {
      this.busy.set(clip.mode === 'copy' ? 'Kopiere…' : 'Verschiebe…');
      if (clip.mode === 'copy') {
        await this.backend.copy(id, clip.paths, this.path());
      } else {
        for (const p of clip.paths) await this.backend.rename(id, p, joinPath(this.path(), baseName(p)));
        this.clip.set(null);
      }
      await this.refresh();
    } catch (e) {
      this.dialogs.error(e);
    } finally {
      this.busy.set(null);
    }
  }

  async create() {
    const choice = await this.dialogs.actionSheet('Neu', [
      { label: 'Neue Datei', icon: 'file-plus', value: 'file' },
      { label: 'Neuer Ordner', icon: 'folder-plus', value: 'dir' },
      { label: 'Dateien hochladen', icon: 'upload', value: 'upload' },
    ]);
    if (choice === 'upload') return this.uploadInput().nativeElement.click();
    if (!choice) return;
    const name = await this.dialogs.prompt(choice === 'file' ? 'Neue Datei' : 'Neuer Ordner', 'Name', '', 'text', 'Erstellen');
    if (!name) return;
    const path = joinPath(this.path(), name);
    try {
      if (choice === 'file') {
        await this.backend.createFile(this.session().connId, path);
        await this.refresh();
        await this.opener.open(this.session(), path);
      } else {
        await this.backend.mkdir(this.session().connId, path);
        await this.refresh();
      }
    } catch (e) {
      this.dialogs.error(e);
    }
  }

  async onUpload(ev: Event) {
    const input = ev.target as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    await this.uploadFiles(files);
  }

  async uploadFiles(files: File[]) {
    if (!files.length) return;
    try {
      let i = 0;
      for (const f of files) {
        this.busy.set(`Lade hoch ${++i}/${files.length}: ${f.name}`);
        await this.backend.write(this.session().connId, joinPath(this.path(), f.name), new Uint8Array(await f.arrayBuffer()));
      }
      this.dialogs.toast(`${files.length} Datei(en) hochgeladen`, 'success');
      await this.refresh();
    } catch (e) {
      this.dialogs.error(e);
    } finally {
      this.busy.set(null);
    }
  }

  async download(items: FileEntry[]) {
    try {
      for (const it of items) {
        this.busy.set(`Lade ${it.name}…`);
        const data = await this.backend.read(this.session().connId, it.path);
        this.busy.set(null);
        const ok = await this.backend.saveLocal(it.name, data);
        if (ok) this.dialogs.toast(`${it.name} gespeichert`, 'success', 1500);
      }
    } catch (e) {
      this.dialogs.error(e);
    } finally {
      this.busy.set(null);
    }
  }

  onDragOver(ev: DragEvent) {
    if (ev.dataTransfer?.types.includes('Files')) {
      ev.preventDefault();
      this.dropping.set(true);
    }
  }

  onDrop(ev: DragEvent) {
    this.dropping.set(false);
    const files = [...(ev.dataTransfer?.files ?? [])];
    if (!files.length) return;
    ev.preventDefault();
    void this.uploadFiles(files);
  }

  async pathMenu() {
    const choice = await this.dialogs.actionSheet(this.path(), [
      { label: 'Im Terminal: cd hierher', icon: 'terminal', value: 'cd' },
      { label: 'Pfad einfügen', icon: 'square-terminal', value: 'insert' },
      { label: 'Pfad kopieren', icon: 'copy', value: 'copy' },
      { label: 'Gehe zu…', icon: 'arrow-right', value: 'goto' },
      { label: this.showHidden() ? 'Versteckte Dateien ausblenden' : 'Versteckte Dateien zeigen', icon: this.showHidden() ? 'eye-off' : 'eye', value: 'hidden' },
      { label: 'Speicherplatz anzeigen (df -h)', icon: 'info', value: 'df' },
      { label: 'Ordnergrößen (du)', icon: 'info', value: 'du' },
    ]);
    switch (choice) {
      case 'cd':
        return this.cdHere();
      case 'insert':
        return this.insertPaths([this.path()]);
      case 'copy':
        await navigator.clipboard.writeText(this.path()).catch(() => undefined);
        return this.dialogs.toast('Pfad kopiert', 'success', 1500);
      case 'goto': {
        const p = await this.dialogs.prompt('Gehe zu', 'Pfad', this.path(), 'text', 'Öffnen');
        if (p) await this.navigate(p.startsWith('~') ? this.session().home + p.slice(1) : p);
        return;
      }
      case 'hidden':
        return this.toggleHidden();
      case 'df':
        return this.runInTerminal(`df -h ${shellQuote(this.path())}`, false);
      case 'du':
        return this.runInTerminal('du -sh -- * .[!.]* 2>/dev/null | sort -h');
    }
  }
}

function extractCommand(name: string): string {
  const q = shellQuote(name);
  if (/\.zip$/i.test(name)) return `unzip ${q}`;
  if (/\.(tar\.gz|tgz)$/i.test(name)) return `tar -xzf ${q}`;
  if (/\.tar\.bz2$/i.test(name)) return `tar -xjf ${q}`;
  if (/\.tar\.xz$/i.test(name)) return `tar -xJf ${q}`;
  if (/\.tar\.zst$/i.test(name)) return `tar --zstd -xf ${q}`;
  if (/\.tar$/i.test(name)) return `tar -xf ${q}`;
  if (/\.gz$/i.test(name)) return `gunzip -k ${q}`;
  if (/\.7z$/i.test(name)) return `7z x ${q}`;
  if (/\.rar$/i.test(name)) return `unrar x ${q}`;
  return `tar -xf ${q}`;
}
