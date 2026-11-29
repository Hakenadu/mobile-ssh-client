import { Injectable, signal } from '@angular/core';

/** Breakpoint state: phones get a single pane with bottom navigation. */
@Injectable({ providedIn: 'root' })
export class LayoutService {
  private mq = matchMedia('(min-width: 900px)');
  readonly wide = signal(this.mq.matches);

  constructor() {
    this.mq.addEventListener('change', (e) => this.wide.set(e.matches));
  }
}
