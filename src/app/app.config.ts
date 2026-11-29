import { ApplicationConfig, provideBrowserGlobalErrorListeners, provideZonelessChangeDetection } from '@angular/core';
import { Backend, isTauri } from './core/backend';
import { DemoBackend } from './core/demo-backend';
import { TauriBackend } from './core/tauri-backend';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideZonelessChangeDetection(),
    // Native SSH via the Rust core inside Tauri, otherwise an in-browser demo server.
    { provide: Backend, useFactory: () => (isTauri() ? new TauriBackend() : new DemoBackend()) },
  ],
};
