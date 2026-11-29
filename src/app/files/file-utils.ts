import { FileEntry } from '../core/models';

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function formatDate(sec: number | null): string {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString('de-DE', sameYear ? { day: '2-digit', month: 'short' } : { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function permString(mode: number | null, kind: FileEntry['kind']): string {
  if (mode == null) return '';
  const t = kind === 'dir' ? 'd' : kind === 'symlink' ? 'l' : '-';
  const bits = 'rwxrwxrwx';
  let s = '';
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? bits[i] : '-';
  return t + s;
}

export function isDirLike(e: FileEntry) {
  return e.kind === 'dir' || (e.kind === 'symlink' && e.targetIsDir);
}

export function extension(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);
const ARCHIVE = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar']);
const CODE = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'php',
  'swift', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'lua', 'pl', 'r', 'scala', 'dart', 'sql', 'html', 'htm', 'css', 'scss', 'less',
  'vue', 'svelte', 'xml', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'dockerfile', 'tf', 'nix', 'gradle', 'groovy', 'ex', 'exs',
  'erl', 'hs', 'clj', 'elm', 'ml', 'zig', 'v', 'sv', 'vhdl', 'asm', 'proto', 'graphql',
]);

export function isImage(name: string) {
  return IMAGE.has(extension(name));
}

export function isArchive(name: string) {
  return ARCHIVE.has(extension(name)) || /\.tar\.(gz|bz2|xz|zst)$/i.test(name);
}

export function fileIcon(e: FileEntry): { icon: string; color: string } {
  if (isDirLike(e)) return { icon: 'folder', color: 'var(--blue)' };
  const ext = extension(e.name);
  if (IMAGE.has(ext)) return { icon: 'file-image', color: 'var(--pink)' };
  if (isArchive(e.name)) return { icon: 'file-archive', color: 'var(--yellow)' };
  if (ext === 'json' || ext === 'jsonc') return { icon: 'file-json', color: 'var(--yellow)' };
  if (ext === 'log') return { icon: 'file-text', color: 'var(--text-3)' };
  if (['sh', 'bash', 'zsh', 'fish'].includes(ext) || (e.permissions ?? 0) & 0o111) return { icon: 'file-terminal', color: 'var(--green)' };
  if (CODE.has(ext) || /^(dockerfile|makefile|jenkinsfile|vagrantfile)$/i.test(e.name)) return { icon: 'file-code', color: 'var(--cyan)' };
  if (['md', 'txt', 'rst', 'adoc'].includes(ext)) return { icon: 'file-text', color: 'var(--text-2)' };
  return { icon: 'file', color: 'var(--text-3)' };
}

export function parentDir(path: string): string {
  if (path === '/' || !path) return '/';
  const p = path.replace(/\/+$/, '');
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

export function joinPath(dir: string, name: string) {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
}

export function baseName(path: string) {
  return path.replace(/\/+$/, '').split('/').pop() || '/';
}

/** Heuristic: binary if the first 8 KB contain NUL bytes or are not valid UTF-8. */
export function looksBinary(data: Uint8Array): boolean {
  const sample = data.subarray(0, 8192);
  if (sample.includes(0)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample.length < data.length ? sample.subarray(0, Math.max(0, sample.length - 4)) : sample);
    return false;
  } catch {
    return true;
  }
}

export function mimeFor(name: string) {
  const ext = extension(name);
  return ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
}
