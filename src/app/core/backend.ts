import { ConnectRequest, ConnectResponse, ExecOutput, FileEntry, GeneratedKey, LiveSession, SessionMeta } from './models';

/** Size of the terminal's text area in CSS pixels (sent along with cols/rows). */
export interface PixelSize {
  width: number;
  height: number;
}

export interface ShellHandlers {
  onData: (data: Uint8Array) => void;
  onExit: (code: number | null) => void;
}

/**
 * Everything the UI needs from the native side. The Tauri implementation talks
 * to the Rust core; the demo implementation simulates a server so the UI can
 * be tried in any browser (`npm start`).
 */
export abstract class Backend {
  abstract readonly isDemo: boolean;

  abstract connect(req: ConnectRequest, meta?: SessionMeta): Promise<ConnectResponse>;
  /** Re-establishes a dropped connection under the same id. */
  abstract reconnect(id: string): Promise<ConnectResponse>;
  abstract disconnect(id: string): Promise<void>;
  /** Sessions the native side still holds (after the WebView was recreated). */
  abstract liveSessions(): Promise<LiveSession[]>;
  /** Called with the connection id when a connection dropped. */
  abstract onConnectionLost(cb: (id: string) => void): void;
  /** Android background service options. */
  abstract configureKeepAlive(keepAwake: boolean): Promise<void>;
  abstract exec(id: string, command: string, timeoutMs?: number): Promise<ExecOutput>;

  abstract openShell(id: string, cols: number, rows: number, handlers: ShellHandlers, px?: PixelSize): Promise<string>;
  /** Re-attaches to a running shell: replays its recent output, then streams. */
  abstract attachShell(shellId: string, handlers: ShellHandlers): Promise<void>;
  /** `binary`: every char of `data` is one raw byte (xterm.js `onBinary`). */
  abstract writeShell(shellId: string, data: string, binary?: boolean): Promise<void>;
  abstract resizeShell(shellId: string, cols: number, rows: number, px?: PixelSize): Promise<void>;
  abstract closeShell(shellId: string): Promise<void>;

  abstract list(id: string, path: string): Promise<FileEntry[]>;
  abstract realpath(id: string, path: string): Promise<string>;
  abstract read(id: string, path: string, maxBytes?: number): Promise<Uint8Array>;
  abstract write(id: string, path: string, data: Uint8Array): Promise<void>;
  abstract mkdir(id: string, path: string): Promise<void>;
  abstract createFile(id: string, path: string): Promise<void>;
  abstract rename(id: string, from: string, to: string): Promise<void>;
  abstract chmod(id: string, path: string, mode: number): Promise<void>;
  abstract delete(id: string, paths: string[]): Promise<void>;
  abstract copy(id: string, paths: string[], targetDir: string): Promise<void>;

  abstract generateKey(comment?: string): Promise<GeneratedKey>;
  abstract publicKey(privateKey: string, passphrase?: string): Promise<string>;

  abstract storeGet<T>(name: string): Promise<T | null>;
  abstract storeSet(name: string, value: unknown): Promise<void>;

  /** Saves bytes to the local device (save dialog). Returns false if cancelled. */
  abstract saveLocal(fileName: string, data: Uint8Array): Promise<boolean>;
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}
