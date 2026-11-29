export type AuthConfig =
  | { kind: 'password'; password: string }
  | { kind: 'key'; privateKey: string; passphrase?: string };

export interface ConnectRequest {
  host: string;
  port: number;
  username: string;
  auth: AuthConfig;
  acceptHostKey?: string | null;
  knownHostKey?: string | null;
}

/** Stored with a connection on the native side, handed back on restore. */
export interface SessionMeta {
  profileId: string;
  name: string;
  host: string;
  port: number;
  username: string;
}

/** A session that is still held by the native side (see `ssh_sessions`). */
export interface LiveSession {
  id: string;
  meta: SessionMeta | null;
  home: string;
  hostKey: string;
  hostKeyAlgorithm: string;
  /** false: the connection dropped and waits for a reconnect. */
  connected: boolean;
  /** Shells that are still running, oldest first. */
  shells: { shellId: string }[];
}

export interface ConnectResponse {
  id: string;
  hostKey: string;
  hostKeyAlgorithm: string;
  home: string;
}

export interface ExecOutput {
  stdout: string;
  stderr: string;
  code: number | null;
}

export type FileKind = 'dir' | 'file' | 'symlink' | 'other';

export interface FileEntry {
  name: string;
  path: string;
  kind: FileKind;
  targetIsDir: boolean;
  size: number;
  mtime: number | null;
  permissions: number | null;
  user: string | null;
  group: string | null;
}

export interface GeneratedKey {
  privateKey: string;
  publicKey: string;
  fingerprint: string;
}

/** A saved connection ("host profile"). */
export interface Profile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authKind: 'password' | 'key';
  /** Only stored when the user ticks "Passwort speichern". */
  password?: string;
  keyId?: string;
  /** Directory the file browser starts in (defaults to home). */
  startDir?: string;
  /** Command sent to the shell right after login. */
  startupCommand?: string;
  color: string;
  lastUsed?: number;
}

export interface StoredKey {
  id: string;
  name: string;
  privateKey: string;
  publicKey: string;
  passphrase?: string;
  created: number;
}

export interface KnownHost {
  /** host:port */
  id: string;
  fingerprint: string;
  algorithm: string;
  added: number;
}

export interface Settings {
  fontSize: number;
  shellIntegration: boolean;
  /** WebGL renderer for the terminal (much faster for TUIs). */
  gpuRendering: boolean;
  suggestions: boolean;
  showHidden: boolean;
  followTerminal: boolean;
  editorWrap: boolean;
  confirmDelete: boolean;
  /** Reconnect automatically when the network dropped a connection. */
  autoReconnect: boolean;
  /** Android: keep CPU and Wi-Fi awake while sessions are open (more reliable, uses more battery). */
  keepAwake: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  fontSize: 14,
  shellIntegration: true,
  gpuRendering: true,
  suggestions: true,
  showHidden: false,
  followTerminal: true,
  editorWrap: false,
  confirmDelete: true,
  autoReconnect: true,
  keepAwake: true,
};

export class HostKeyError extends Error {
  constructor(
    readonly state: 'unknown' | 'changed',
    readonly fingerprint: string,
    readonly algorithm: string,
  ) {
    super(state === 'unknown' ? 'Unbekannter Host-Schlüssel' : 'Host-Schlüssel hat sich geändert');
  }
}
