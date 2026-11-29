import { Injectable, signal } from '@angular/core';

export interface DialogField {
  key: string;
  label: string;
  type?: 'text' | 'password' | 'textarea';
  value?: string;
  placeholder?: string;
}

export interface DialogAction {
  label: string;
  value: string;
  kind?: 'primary' | 'danger' | 'plain';
}

export interface DialogRequest {
  title: string;
  message?: string;
  /** Monospace detail block, e.g. a fingerprint. */
  detail?: string;
  tone?: 'normal' | 'warning' | 'danger';
  fields?: DialogField[];
  actions: DialogAction[];
  resolve: (result: DialogResult) => void;
}

export interface DialogResult {
  action: string | null;
  values: Record<string, string>;
}

export interface SheetAction {
  label: string;
  icon?: string;
  value: string;
  danger?: boolean;
  hint?: string;
}

export interface SheetRequest {
  title: string;
  subtitle?: string;
  actions: SheetAction[];
  resolve: (value: string | null) => void;
}

export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'success' | 'error';
}

/** Signal based modal dialogs, action sheets and toasts. */
@Injectable({ providedIn: 'root' })
export class DialogService {
  readonly dialog = signal<DialogRequest | null>(null);
  readonly sheet = signal<SheetRequest | null>(null);
  readonly toasts = signal<Toast[]>([]);
  private toastId = 0;

  open(req: Omit<DialogRequest, 'resolve'>): Promise<DialogResult> {
    return new Promise((resolve) => {
      this.dialog.set({
        ...req,
        resolve: (r) => {
          this.dialog.set(null);
          resolve(r);
        },
      });
    });
  }

  async confirm(title: string, message: string, confirmLabel = 'OK', danger = false): Promise<boolean> {
    const r = await this.open({
      title,
      message,
      tone: danger ? 'danger' : 'normal',
      actions: [
        { label: 'Abbrechen', value: 'cancel', kind: 'plain' },
        { label: confirmLabel, value: 'ok', kind: danger ? 'danger' : 'primary' },
      ],
    });
    return r.action === 'ok';
  }

  async prompt(title: string, label: string, value = '', type: DialogField['type'] = 'text', confirmLabel = 'OK'): Promise<string | null> {
    const r = await this.open({
      title,
      fields: [{ key: 'v', label, value, type }],
      actions: [
        { label: 'Abbrechen', value: 'cancel', kind: 'plain' },
        { label: confirmLabel, value: 'ok', kind: 'primary' },
      ],
    });
    return r.action === 'ok' ? r.values['v'] ?? '' : null;
  }

  actionSheet(title: string, actions: SheetAction[], subtitle?: string): Promise<string | null> {
    return new Promise((resolve) => {
      this.sheet.set({
        title,
        subtitle,
        actions,
        resolve: (v) => {
          this.sheet.set(null);
          resolve(v);
        },
      });
    });
  }

  toast(text: string, tone: Toast['tone'] = 'info', ms = 2800) {
    const id = ++this.toastId;
    this.toasts.update((t) => [...t, { id, text, tone }]);
    setTimeout(() => this.toasts.update((t) => t.filter((x) => x.id !== id)), ms);
  }

  error(e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    this.toast(msg, 'error', 5000);
  }
}
