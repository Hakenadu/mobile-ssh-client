import { Injectable, inject } from '@angular/core';
import { Backend } from '../core/backend';
import { Session } from '../core/session.service';
import { DialogService } from '../ui/dialog.service';
import { baseName, isImage, looksBinary, mimeFor } from './file-utils';

const MAX_TEXT = 8 * 1024 * 1024;
const MAX_IMAGE = 25 * 1024 * 1024;

@Injectable({ providedIn: 'root' })
export class FileOpenService {
  private backend = inject(Backend);
  private dialogs = inject(DialogService);

  async open(session: Session, path: string, opts: { force?: boolean } = {}) {
    const existing = session.files().find((f) => f.path === path);
    if (existing) {
      session.openFile(existing);
      return;
    }
    const name = baseName(path);
    try {
      const image = isImage(name);
      const data = await this.backend.read(session.connId, path, image ? MAX_IMAGE : MAX_TEXT);
      const id = crypto.randomUUID();
      if (image) {
        const url = URL.createObjectURL(new Blob([data as BlobPart], { type: mimeFor(name) }));
        session.openFile({ id, path, name, kind: 'image', original: '', text: '', imageUrl: url, size: data.length, readOnly: true });
        return;
      }
      if (looksBinary(data) && !opts.force) {
        const ok = await this.dialogs.confirm('Binärdatei', `${name} scheint keine Textdatei zu sein. Trotzdem als Text öffnen (schreibgeschützt)?`, 'Öffnen');
        if (!ok) return;
        const text = new TextDecoder().decode(data);
        session.openFile({ id, path, name, kind: 'binary', original: text, text, size: data.length, readOnly: true });
        return;
      }
      const text = new TextDecoder().decode(data);
      session.openFile({ id, path, name, kind: 'text', original: text, text, size: data.length, readOnly: false });
    } catch (e) {
      this.dialogs.error(e);
    }
  }

  async save(session: Session, fileId: string): Promise<boolean> {
    const f = session.files().find((x) => x.id === fileId);
    if (!f || f.readOnly) return false;
    try {
      const text = f.text;
      await this.backend.write(session.connId, f.path, new TextEncoder().encode(text));
      session.updateFile(fileId, { original: text });
      session.fsTick.update((v) => v + 1);
      this.dialogs.toast(`${f.name} gespeichert`, 'success', 1600);
      return true;
    } catch (e) {
      this.dialogs.error(e);
      return false;
    }
  }
}
