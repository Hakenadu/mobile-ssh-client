import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Backend, ShellHandlers, PixelSize } from './backend';
import {
  ConnectRequest,
  ConnectResponse,
  ExecOutput,
  FileEntry,
  GeneratedKey,
  HostKeyError,
  LiveSession,
  SessionMeta,
} from './models';

function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Uint8Array.from(data as number[]);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  return new Uint8Array();
}

function normalizeError(e: unknown): Error {
  const msg = typeof e === 'string' ? e : e instanceof Error ? e.message : JSON.stringify(e);
  if (msg.startsWith('HOSTKEY|')) {
    const [, state, fp, alg] = msg.split('|');
    return new HostKeyError(state as 'unknown' | 'changed', fp, alg);
  }
  return new Error(msg);
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw normalizeError(e);
  }
}

export class TauriBackend extends Backend {
  readonly isDemo = false;
  private exitHandlers = new Map<string, (code: number | null) => void>();

  constructor() {
    super();
    void listen<{ shellId: string; code: number | null }>('shell-exit', (ev) => {
      this.exitHandlers.get(ev.payload.shellId)?.(ev.payload.code);
      this.exitHandlers.delete(ev.payload.shellId);
    });
  }

  connect(request: ConnectRequest, meta?: SessionMeta) {
    return call<ConnectResponse>('ssh_connect', { request, meta: meta ?? null });
  }
  reconnect(id: string) {
    return call<ConnectResponse>('ssh_reconnect', { id });
  }
  liveSessions() {
    return call<LiveSession[]>('ssh_sessions');
  }
  onConnectionLost(cb: (id: string) => void) {
    void listen<string>('connection-lost', (ev) => cb(ev.payload));
  }
  configureKeepAlive(keepAwake: boolean) {
    return call<void>('keepalive_configure', { keepAwake });
  }
  disconnect(id: string) {
    return call<void>('ssh_disconnect', { id });
  }
  exec(id: string, command: string, timeoutMs?: number) {
    return call<ExecOutput>('ssh_exec', { id, command, timeoutMs });
  }

  async openShell(id: string, cols: number, rows: number, handlers: ShellHandlers, px?: PixelSize) {
    const onData = new Channel<unknown>();
    onData.onmessage = (msg) => handlers.onData(toBytes(msg));
    const shellId = await call<string>('shell_open', {
      id,
      cols,
      rows,
      pixelWidth: px ? Math.round(px.width) : null,
      pixelHeight: px ? Math.round(px.height) : null,
      onData,
    });
    this.exitHandlers.set(shellId, handlers.onExit);
    return shellId;
  }
  async attachShell(shellId: string, handlers: ShellHandlers) {
    const onData = new Channel<unknown>();
    onData.onmessage = (msg) => handlers.onData(toBytes(msg));
    this.exitHandlers.set(shellId, handlers.onExit);
    try {
      await call<void>('shell_attach', { shellId, onData });
    } catch (e) {
      this.exitHandlers.delete(shellId);
      throw e;
    }
  }
  writeShell(shellId: string, data: string, binary = false) {
    return call<void>('shell_write', { shellId, data, binary });
  }
  resizeShell(shellId: string, cols: number, rows: number, px?: PixelSize) {
    return call<void>('shell_resize', {
      shellId,
      cols,
      rows,
      pixelWidth: px ? Math.round(px.width) : null,
      pixelHeight: px ? Math.round(px.height) : null,
    });
  }
  closeShell(shellId: string) {
    this.exitHandlers.delete(shellId);
    return call<void>('shell_close', { shellId });
  }

  list(id: string, path: string) {
    return call<FileEntry[]>('sftp_list', { id, path });
  }
  realpath(id: string, path: string) {
    return call<string>('sftp_realpath', { id, path });
  }
  async read(id: string, path: string, maxBytes?: number) {
    return toBytes(await call<ArrayBuffer>('sftp_read', { id, path, maxBytes }));
  }
  async write(id: string, path: string, data: Uint8Array) {
    try {
      await invoke('sftp_write', data, {
        headers: { 'x-id': encodeURIComponent(id), 'x-path': encodeURIComponent(path) },
      });
    } catch (e) {
      throw normalizeError(e);
    }
  }
  mkdir(id: string, path: string) {
    return call<void>('sftp_mkdir', { id, path });
  }
  createFile(id: string, path: string) {
    return call<void>('sftp_create_file', { id, path });
  }
  rename(id: string, from: string, to: string) {
    return call<void>('sftp_rename', { id, from, to });
  }
  chmod(id: string, path: string, mode: number) {
    return call<void>('sftp_chmod', { id, path, mode });
  }
  delete(id: string, paths: string[]) {
    return call<void>('sftp_delete', { id, paths });
  }
  copy(id: string, paths: string[], targetDir: string) {
    return call<void>('sftp_copy', { id, paths, targetDir });
  }

  generateKey(comment?: string) {
    return call<GeneratedKey>('key_generate', { comment });
  }
  publicKey(privateKey: string, passphrase?: string) {
    return call<string>('key_public', { privateKey, passphrase });
  }

  storeGet<T>(name: string) {
    return call<T | null>('store_get', { name });
  }
  storeSet(name: string, value: unknown) {
    return call<void>('store_set', { name, value });
  }

  async saveLocal(fileName: string, data: Uint8Array) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const { writeFile } = await import('@tauri-apps/plugin-fs');
    const target = await save({ defaultPath: fileName });
    if (!target) return false;
    await writeFile(target, data);
    return true;
  }
}
