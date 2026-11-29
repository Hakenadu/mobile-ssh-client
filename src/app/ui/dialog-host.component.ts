import { ChangeDetectionStrategy, Component, ElementRef, effect, inject, viewChild } from '@angular/core';
import { DialogService } from './dialog.service';
import { IconComponent } from './icon.component';

@Component({
  selector: 'app-dialog-host',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (d.sheet(); as sh) {
      <div class="scrim" (click)="sh.resolve(null)"></div>
      <div class="sheet" role="menu">
        <div class="grab"></div>
        <div class="sheet-head">
          <strong>{{ sh.title }}</strong>
          @if (sh.subtitle) { <span>{{ sh.subtitle }}</span> }
        </div>
        <div class="sheet-actions">
          @for (a of sh.actions; track a.value) {
            <button role="menuitem" [class.danger]="a.danger" (click)="sh.resolve(a.value)">
              @if (a.icon) { <ui-icon [name]="a.icon" /> }
              <span class="label">{{ a.label }}</span>
              @if (a.hint) { <span class="hint">{{ a.hint }}</span> }
            </button>
          }
        </div>
      </div>
    }

    @if (d.dialog(); as dl) {
      <div class="scrim" (click)="dl.resolve({ action: null, values: {} })"></div>
      <form class="dialog" [class]="'tone-' + (dl.tone ?? 'normal')" (submit)="$event.preventDefault(); submit()" #form>
        @if (dl.tone === 'warning' || dl.tone === 'danger') {
          <span class="tone-icon"><ui-icon [name]="dl.tone === 'danger' ? 'shield-alert' : 'shield'" /></span>
        }
        <h3>{{ dl.title }}</h3>
        @if (dl.message) { <p>{{ dl.message }}</p> }
        @if (dl.detail) { <pre class="detail">{{ dl.detail }}</pre> }
        @for (f of dl.fields ?? []; track f.key; let first = $first) {
          <label class="field">
            <span>{{ f.label }}</span>
            @if (f.type === 'textarea') {
              <textarea [name]="f.key" rows="6" [value]="f.value ?? ''" [placeholder]="f.placeholder ?? ''" spellcheck="false" autocapitalize="off"></textarea>
            } @else {
              <input [name]="f.key" [type]="f.type ?? 'text'" [value]="f.value ?? ''" [placeholder]="f.placeholder ?? ''" autocapitalize="off" autocorrect="off" spellcheck="false" [attr.data-first]="first ? '' : null" />
            }
          </label>
        }
        <div class="actions">
          @for (a of dl.actions; track a.value; let last = $last) {
            <button [type]="last ? 'submit' : 'button'" class="btn" [class.ghost]="a.kind === 'plain'" [class.danger]="a.kind === 'danger'" (click)="last ? null : choose(a.value)">{{ a.label }}</button>
          }
        </div>
      </form>
    }

    <div class="toasts">
      @for (t of d.toasts(); track t.id) {
        <div class="toast" [class]="'toast ' + t.tone">
          <ui-icon [name]="t.tone === 'error' ? 'shield-alert' : t.tone === 'success' ? 'check' : 'info'" />
          <span>{{ t.text }}</span>
        </div>
      }
    </div>
  `,
  styleUrl: './dialog-host.component.scss',
})
export class DialogHostComponent {
  readonly d = inject(DialogService);
  private form = viewChild<ElementRef<HTMLFormElement>>('form');

  constructor() {
    effect(() => {
      const el = this.form()?.nativeElement;
      if (el) setTimeout(() => (el.querySelector('input, textarea') as HTMLElement | null)?.focus(), 30);
    });
  }

  private values(): Record<string, string> {
    const el = this.form()?.nativeElement;
    const out: Record<string, string> = {};
    if (!el) return out;
    for (const input of Array.from(el.querySelectorAll('input, textarea')) as (HTMLInputElement | HTMLTextAreaElement)[]) {
      out[input.name] = input.value;
    }
    return out;
  }

  choose(action: string) {
    this.d.dialog()?.resolve({ action, values: this.values() });
  }

  submit() {
    const dl = this.d.dialog();
    if (!dl) return;
    dl.resolve({ action: dl.actions.at(-1)!.value, values: this.values() });
  }
}
