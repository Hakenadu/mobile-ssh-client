import { ChangeDetectionStrategy, Component, ElementRef, effect, inject, input } from '@angular/core';
import { ICONS } from './icons';

const NS = 'http://www.w3.org/2000/svg';

@Component({
  selector: 'ui-icon',
  template: '',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'ui-icon', 'aria-hidden': 'true' },
  styles: `
    :host { display: inline-flex; width: 1.25em; height: 1.25em; flex: none; }
    :host ::ng-deep svg { width: 100%; height: 100%; }
    :host(.spin) ::ng-deep svg { animation: spin 0.9s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
  `,
})
export class IconComponent {
  readonly name = input.required<string>();
  readonly stroke = input(2);
  private el = inject(ElementRef<HTMLElement>);

  constructor() {
    effect(() => {
      const node = ICONS[this.name()] ?? ICONS['file'];
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', String(this.stroke()));
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      for (const [tag, attrs] of node) {
        const child = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) if (v !== undefined) child.setAttribute(k, String(v));
        svg.appendChild(child);
      }
      const host = this.el.nativeElement as HTMLElement;
      host.replaceChildren(svg);
    });
  }
}
