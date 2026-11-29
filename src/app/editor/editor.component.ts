import { ChangeDetectionStrategy, Component, ElementRef, OnDestroy, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { basicSetup } from 'codemirror';
import { Compartment, EditorState, Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { indentWithTab, redo, undo } from '@codemirror/commands';
import { openSearchPanel, closeSearchPanel, searchPanelOpen } from '@codemirror/search';
import { oneDark } from '@codemirror/theme-one-dark';
import { LanguageDescription } from '@codemirror/language';
import { OpenFile, Session } from '../core/session.service';
import { StoreService } from '../core/store.service';
import { DialogService } from '../ui/dialog.service';
import { IconComponent } from '../ui/icon.component';
import { FileOpenService } from '../files/file-open.service';
import { LANGUAGES, detectLanguage } from './languages';
import { formatSize } from '../files/file-utils';
import { shellQuote } from '../terminal/terminal.component';

const editorTheme = EditorView.theme(
  {
    '&': { height: '100%', fontSize: 'var(--editor-font-size, 14px)', backgroundColor: 'var(--term-bg)' },
    '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
    '.cm-gutters': { backgroundColor: 'var(--term-bg)', borderRight: '1px solid var(--line)', color: 'var(--text-3)' },
    '.cm-activeLine': { backgroundColor: 'rgb(124 92 255 / 8%)' },
    '.cm-activeLineGutter': { backgroundColor: 'rgb(124 92 255 / 14%)' },
    '.cm-panels': { backgroundColor: 'var(--surface-2)', color: 'var(--text-1)' },
    '.cm-panel.cm-search': { padding: '8px', fontSize: '14px' },
    '.cm-panel.cm-search input, .cm-panel.cm-search button': { fontSize: '14px', minHeight: '32px', borderRadius: '8px' },
    '.cm-textfield': { backgroundColor: 'var(--surface-3)', border: '1px solid var(--line)', color: 'var(--text-1)' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--surface-3)', border: '1px solid var(--line)', color: 'var(--text-1)' },
    '.cm-tooltip': { backgroundColor: 'var(--surface-4)', border: '1px solid var(--line)' },
    '.cm-selectionBackground, ::selection': { backgroundColor: 'rgb(124 92 255 / 35%) !important' },
    '.cm-cursor': { borderLeftColor: 'var(--accent-2)', borderLeftWidth: '2px' },
  },
  { dark: true },
);

@Component({
  selector: 'app-editor',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './editor.component.html',
  styleUrl: './editor.component.scss',
})
export class EditorComponent implements OnDestroy {
  readonly session = input.required<Session>();
  readonly file = input.required<OpenFile>();

  private store = inject(StoreService);
  private dialogs = inject(DialogService);
  private opener = inject(FileOpenService);
  private host = viewChild<ElementRef<HTMLDivElement>>('host');

  readonly languages = LANGUAGES;
  readonly language = signal<string>('Plain Text');
  readonly wrap = computed(() => this.store.settings().editorWrap);
  readonly dirty = computed(() => this.file().text !== this.file().original);
  readonly cursor = signal('1:1');
  readonly sizeLabel = computed(() => formatSize(this.file().size));

  private view?: EditorView;
  private states = new Map<string, EditorState>();
  private currentId = '';
  private langConf = new Compartment();
  private wrapConf = new Compartment();
  private roConf = new Compartment();
  private syncTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => {
      const file = this.file();
      const host = this.host();
      if (!host || file.kind === 'image') return;
      untracked(() => this.show(file, host.nativeElement));
    });
    effect(() => {
      const wrap = this.wrap();
      this.view?.dispatch({ effects: this.wrapConf.reconfigure(wrap ? EditorView.lineWrapping : []) });
    });
    effect(() => {
      document.documentElement.style.setProperty('--editor-font-size', `${this.store.settings().fontSize}px`);
    });
  }

  private show(file: OpenFile, el: HTMLElement) {
    if (this.currentId === file.id && this.view) return;
    this.flush();
    if (this.view && this.currentId) this.states.set(this.currentId, this.view.state);
    this.currentId = file.id;
    let state = this.states.get(file.id);
    if (!state) state = EditorState.create({ doc: file.text, extensions: this.extensions(file) });
    if (!this.view) {
      this.view = new EditorView({ state, parent: el });
    } else {
      this.view.setState(state);
    }
    if (!this.states.has(file.id)) void this.loadLanguage(detectLanguage(file.path, file.text.slice(0, 200).split('\n')[0]));
    this.updateCursor();
  }

  private extensions(file: OpenFile): Extension[] {
    return [
      editorTheme,
      basicSetup,
      oneDark,
      keymap.of([
        indentWithTab,
        { key: 'Mod-s', preventDefault: true, run: () => (void this.save(), true) },
      ]),
      this.langConf.of([]),
      this.wrapConf.of(this.wrap() ? EditorView.lineWrapping : []),
      this.roConf.of([EditorState.readOnly.of(file.readOnly), EditorView.editable.of(!file.readOnly)]),
      EditorView.contentAttributes.of({ autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) this.scheduleSync();
        if (u.selectionSet || u.docChanged) this.updateCursor();
      }),
    ];
  }

  private async loadLanguage(desc: LanguageDescription | null) {
    this.language.set(desc?.name ?? 'Plain Text');
    if (!desc) {
      this.view?.dispatch({ effects: this.langConf.reconfigure([]) });
      return;
    }
    try {
      const support = await desc.load();
      this.view?.dispatch({ effects: this.langConf.reconfigure(support) });
    } catch {
      /* language failed to load: plain text */
    }
  }

  setLanguage(name: string) {
    void this.loadLanguage(LANGUAGES.find((l) => l.name === name) ?? null);
  }

  private scheduleSync() {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => this.flush(), 200);
  }

  /** Copies the editor content into the session model (dirty tracking). */
  private flush() {
    clearTimeout(this.syncTimer);
    if (!this.view || !this.currentId) return;
    const text = this.view.state.doc.toString();
    const f = this.session().files().find((x) => x.id === this.currentId);
    if (f && f.text !== text) this.session().updateFile(this.currentId, { text });
  }

  private updateCursor() {
    if (!this.view) return;
    const pos = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(pos);
    this.cursor.set(`${line.number}:${pos - line.from + 1}`);
  }

  async save() {
    this.flush();
    await this.opener.save(this.session(), this.file().id);
  }

  undo() {
    if (this.view) undo(this.view);
  }
  redo() {
    if (this.view) redo(this.view);
  }

  toggleSearch() {
    if (!this.view) return;
    if (searchPanelOpen(this.view.state)) closeSearchPanel(this.view);
    else openSearchPanel(this.view);
  }

  toggleWrap() {
    void this.store.updateSettings({ editorWrap: !this.wrap() });
  }

  async reload() {
    const f = this.file();
    if (this.dirty() && !(await this.dialogs.confirm('Neu laden', 'Ungespeicherte Änderungen verwerfen und Datei neu vom Server laden?', 'Neu laden', true))) return;
    this.states.delete(f.id);
    this.session().closeFile(f.id);
    await this.opener.open(this.session(), f.path);
  }

  insertPath() {
    this.session().sendToTerminal(shellQuote(this.file().path) + ' ');
  }

  async close() {
    const f = this.file();
    this.flush();
    const current = this.session().files().find((x) => x.id === f.id);
    if (current && current.text !== current.original) {
      const r = await this.dialogs.open({
        title: 'Ungespeicherte Änderungen',
        message: `${f.name} wurde geändert.`,
        actions: [
          { label: 'Abbrechen', value: 'cancel', kind: 'plain' },
          { label: 'Verwerfen', value: 'discard', kind: 'danger' },
          { label: 'Speichern', value: 'save', kind: 'primary' },
        ],
      });
      if (r.action === 'cancel' || !r.action) return;
      if (r.action === 'save' && !(await this.opener.save(this.session(), f.id))) return;
    }
    this.states.delete(f.id);
    if (this.currentId === f.id) this.currentId = '';
    this.session().closeFile(f.id);
  }

  ngOnDestroy() {
    this.flush();
    this.view?.destroy();
  }
}
