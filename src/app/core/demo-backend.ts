import { Backend, ShellHandlers } from './backend';
import { ConnectRequest, ConnectResponse, ExecOutput, FileEntry, GeneratedKey, LiveSession } from './models';

/**
 * In-browser simulation of an SSH server. Used when the app runs outside of
 * Tauri (e.g. `npm start`) so the UI can be developed and tried without a
 * native build. It is intentionally simple: a fake filesystem and a tiny shell.
 */

interface Node {
  dir: boolean;
  content?: Uint8Array;
  mode: number;
  mtime: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const now = () => Math.floor(Date.now() / 1000);

const SAMPLE_FILES: Record<string, string> = {
  '/home/demo/README.md': '# Demo-Server\n\nDies ist ein **simulierter** Server im Browser.\n\n- Terminal mit Vorschlägen\n- Dateibrowser\n- Editor mit Syntax-Highlighting\n',
  '/home/demo/app/server.py':
    'from http.server import HTTPServer, SimpleHTTPRequestHandler\n\n\ndef main(port: int = 8080) -> None:\n    """Start a tiny web server."""\n    httpd = HTTPServer(("", port), SimpleHTTPRequestHandler)\n    print(f"Serving on :{port}")\n    httpd.serve_forever()\n\n\nif __name__ == "__main__":\n    main()\n',
  '/home/demo/app/package.json': '{\n  "name": "demo-app",\n  "version": "1.0.0",\n  "scripts": { "start": "node index.js" }\n}\n',
  '/home/demo/app/index.ts':
    "import express from 'express';\n\nconst app = express();\n\napp.get('/', (_req, res) => {\n  res.json({ hello: 'world' });\n});\n\napp.listen(3000, () => console.log('ready'));\n",
  '/home/demo/deploy.sh': '#!/usr/bin/env bash\nset -euo pipefail\n\necho "Deploying $(git rev-parse --short HEAD)..."\nrsync -az ./dist/ server:/var/www/app/\nsystemctl restart app\n',
  '/home/demo/.bashrc': "# ~/.bashrc\nalias ll='ls -alF'\nexport EDITOR=nano\n",
  '/home/demo/docker-compose.yml':
    'services:\n  web:\n    image: nginx:alpine\n    ports:\n      - "80:80"\n    volumes:\n      - ./html:/usr/share/nginx/html:ro\n',
  '/etc/nginx/nginx.conf':
    'worker_processes auto;\n\nevents {\n    worker_connections 1024;\n}\n\nhttp {\n    server {\n        listen 80;\n        server_name example.com;\n        location / {\n            proxy_pass http://127.0.0.1:3000;\n        }\n    }\n}\n',
  '/etc/hostname': 'demo-server\n',
  '/var/log/app.log': Array.from({ length: 40 }, (_, i) => `2026-11-29T10:${String(i).padStart(2, '0')}:00Z INFO request handled in ${(i * 7) % 90}ms`).join('\n') + '\n',
};

const COMMANDS = [
  'ls', 'cd', 'pwd', 'keytest', 'cat', 'echo', 'clear', 'mkdir', 'touch', 'rm', 'help', 'whoami', 'uname', 'date', 'tail', 'head',
  'git', 'docker', 'systemctl', 'journalctl', 'nano', 'vim', 'less', 'grep', 'find', 'htop', 'top', 'ssh', 'scp', 'tar',
  'unzip', 'curl', 'wget', 'python3', 'node', 'npm', 'kubectl', 'sudo', 'apt', 'chmod', 'chown', 'cp', 'mv', 'df', 'du',
];

export class DemoBackend extends Backend {
  readonly isDemo = true;
  private fs = new Map<string, Node>();
  private shells = new Map<string, DemoShell>();

  constructor() {
    super();
    for (const d of ['/', '/home', '/home/demo', '/home/demo/app', '/home/demo/html', '/etc', '/etc/nginx', '/var', '/var/log', '/tmp']) {
      this.fs.set(d, { dir: true, mode: 0o755, mtime: now() });
    }
    for (const [p, c] of Object.entries(SAMPLE_FILES)) {
      this.fs.set(p, { dir: false, content: enc.encode(c), mode: p.endsWith('.sh') ? 0o755 : 0o644, mtime: now() - Math.floor(Math.random() * 90000) });
    }
  }

  private delay<T>(v: T, ms = 120): Promise<T> {
    return new Promise((r) => setTimeout(() => r(v), ms));
  }

  async connect(req: ConnectRequest): Promise<ConnectResponse> {
    await this.delay(null, 500);
    if (req.auth.kind === 'password' && req.auth.password === 'wrong') {
      throw new Error('Anmeldung fehlgeschlagen: Benutzername oder Passwort falsch');
    }
    return { id: crypto.randomUUID(), hostKey: 'SHA256:dEm0+hOsTkEy/AAAAexampleFingerprint0000', hostKeyAlgorithm: 'ssh-ed25519', home: '/home/demo' };
  }
  async disconnect() {}
  async reconnect(id: string): Promise<ConnectResponse> {
    await this.delay(null, 700);
    return { id, hostKey: 'SHA256:dEm0+hOsTkEy/AAAAexampleFingerprint0000', hostKeyAlgorithm: 'ssh-ed25519', home: '/home/demo' };
  }
  async liveSessions(): Promise<LiveSession[]> {
    return [];
  }
  private lostHandlers: ((id: string) => void)[] = [];
  onConnectionLost(cb: (id: string) => void) {
    this.lostHandlers.push(cb);
  }
  /** `netdrop` in the demo shell: simulates the network dropping the connection. */
  dropConnection(connId: string) {
    for (const [id, s] of [...this.shells]) {
      if (s.connId !== connId) continue;
      this.shells.delete(id);
      s.kill();
    }
    setTimeout(() => this.lostHandlers.forEach((cb) => cb(connId)), 300);
  }
  async configureKeepAlive() {}
  async attachShell(): Promise<void> {
    throw new Error('Terminal-Sitzung nicht gefunden');
  }

  async exec(_id: string, command: string): Promise<ExecOutput> {
    if (command.includes('compgen') || command.includes('$PATH')) {
      return { stdout: COMMANDS.join('\n'), stderr: '', code: 0 };
    }
    if (command.includes('echo $SHELL')) return { stdout: '/bin/bash\n', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 0 };
  }

  async openShell(connId: string, cols: number, _rows: number, handlers: ShellHandlers) {
    const id = crypto.randomUUID();
    const shell = new DemoShell(this, handlers, cols, connId);
    this.shells.set(id, shell);
    shell.start();
    return id;
  }
  async writeShell(shellId: string, data: string) {
    this.shells.get(shellId)?.input(data);
  }
  async resizeShell(shellId: string, cols: number) {
    const s = this.shells.get(shellId);
    if (s) s.cols = cols;
  }
  async closeShell(shellId: string) {
    this.shells.delete(shellId);
  }

  // --- filesystem ---------------------------------------------------------
  norm(path: string): string {
    const parts: string[] = [];
    for (const p of path.split('/')) {
      if (!p || p === '.') continue;
      if (p === '..') parts.pop();
      else parts.push(p);
    }
    return '/' + parts.join('/');
  }
  node(path: string) {
    return this.fs.get(this.norm(path));
  }
  children(path: string): string[] {
    const base = this.norm(path);
    const prefix = base === '/' ? '/' : base + '/';
    return [...this.fs.keys()].filter((k) => k !== base && k.startsWith(prefix) && !k.slice(prefix.length).includes('/'));
  }

  async list(_id: string, path: string): Promise<FileEntry[]> {
    const n = this.node(path);
    if (!n?.dir) throw new Error(`Kein Verzeichnis: ${path}`);
    return this.delay(
      this.children(path).map((p) => {
        const c = this.fs.get(p)!;
        return {
          name: p.slice(p.lastIndexOf('/') + 1),
          path: p,
          kind: c.dir ? 'dir' : 'file',
          targetIsDir: false,
          size: c.content?.length ?? 4096,
          mtime: c.mtime,
          permissions: (c.dir ? 0o040000 : 0o100000) | c.mode,
          user: 'demo',
          group: 'demo',
        } satisfies FileEntry;
      }),
    );
  }
  async realpath(_id: string, path: string) {
    return this.norm(path);
  }
  async read(_id: string, path: string) {
    const n = this.node(path);
    if (!n || n.dir) throw new Error(`Datei nicht gefunden: ${path}`);
    return this.delay(n.content ?? new Uint8Array());
  }
  async write(_id: string, path: string, data: Uint8Array) {
    this.fs.set(this.norm(path), { dir: false, content: data, mode: this.node(path)?.mode ?? 0o644, mtime: now() });
  }
  async mkdir(_id: string, path: string) {
    if (this.node(path)) throw new Error('Existiert bereits');
    this.fs.set(this.norm(path), { dir: true, mode: 0o755, mtime: now() });
  }
  async createFile(id: string, path: string) {
    if (this.node(path)) throw new Error('Datei existiert bereits');
    await this.write(id, path, new Uint8Array());
  }
  async rename(_id: string, from: string, to: string) {
    const f = this.norm(from);
    const t = this.norm(to);
    for (const k of [...this.fs.keys()]) {
      if (k === f || k.startsWith(f + '/')) {
        const n = this.fs.get(k)!;
        this.fs.delete(k);
        this.fs.set(t + k.slice(f.length), n);
      }
    }
  }
  async chmod(_id: string, path: string, mode: number) {
    const n = this.node(path);
    if (n) n.mode = mode & 0o7777;
  }
  async delete(_id: string, paths: string[]) {
    for (const p of paths.map((x) => this.norm(x))) {
      for (const k of [...this.fs.keys()]) if (k === p || k.startsWith(p + '/')) this.fs.delete(k);
    }
  }
  async copy(_id: string, paths: string[], targetDir: string) {
    for (const p of paths.map((x) => this.norm(x))) {
      const name = p.slice(p.lastIndexOf('/') + 1);
      const dest = this.norm(targetDir + '/' + name);
      for (const [k, n] of [...this.fs.entries()]) {
        if (k === p || k.startsWith(p + '/')) this.fs.set(dest + k.slice(p.length), { ...n, mtime: now() });
      }
    }
  }

  async generateKey(comment = 'mobile-ssh'): Promise<GeneratedKey> {
    const rnd = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    return {
      privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n(Demo-Schlüssel ${rnd})\n-----END OPENSSH PRIVATE KEY-----\n`,
      publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${rnd.slice(0, 40)} ${comment}`,
      fingerprint: 'SHA256:' + rnd.slice(0, 43),
    };
  }
  async publicKey() {
    return 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemoPublicKey demo';
  }

  async storeGet<T>(name: string): Promise<T | null> {
    try {
      const raw = localStorage.getItem('mssh.' + name);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }
  async storeSet(name: string, value: unknown) {
    try {
      localStorage.setItem('mssh.' + name, JSON.stringify(value));
    } catch {
      /* private mode */
    }
  }

  async saveLocal(fileName: string, data: Uint8Array) {
    const url = URL.createObjectURL(new Blob([data as BlobPart]));
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }
}

/** A very small line-based shell with readline-ish editing. */
class DemoShell {
  private line = '';
  private cwd = '/home/demo';
  private history: string[] = [];
  private histIdx = 0;
  private escBuf = '';
  /** `keytest`: a tiny full-screen TUI (alternate screen, mouse, DECCKM) that echoes raw input. */
  private keytest = false;
  private keylog: string[] = [];

  constructor(
    private backend: DemoBackend,
    private handlers: ShellHandlers,
    public cols: number,
    readonly connId: string,
  ) {}

  private dead = false;
  /** Connection dropped: no exit status, like a real SSH channel that vanished. */
  kill() {
    this.dead = true;
    this.handlers.onExit(null);
  }

  private out(s: string) {
    if (this.dead) return;
    this.handlers.onData(enc.encode(s));
  }

  private prompt() {
    const p = this.cwd.replace(/^\/home\/demo/, '~') || '/';
    // OSC 7 so the file browser can follow the terminal, like the real shell integration.
    this.out(`\x1b]7;file://demo-server${encodeURI(this.cwd)}\x1b\\`);
    this.out(`\x1b[1;32mdemo@demo-server\x1b[0m:\x1b[1;34m${p}\x1b[0m$ `);
  }

  start() {
    setTimeout(() => {
      this.out('\x1b[1;35mWillkommen auf dem Demo-Server\x1b[0m (läuft komplett im Browser)\r\n');
      this.out('Tippe \x1b[1mhelp\x1b[0m für verfügbare Befehle.\r\n\r\n');
      this.prompt();
    }, 200);
  }

  private startKeytest() {
    this.keytest = true;
    this.keylog = [];
    // alt screen, app cursor keys, SGR mouse with button tracking, bracketed paste
    this.out('\x1b[?1049h\x1b[?1h\x1b[?1002h\x1b[?1006h\x1b[?2004h');
    this.drawKeytest();
  }

  private drawKeytest() {
    const lines = [
      '\x1b[2J\x1b[H\x1b[48;2;124;92;255m\x1b[38;2;255;255;255m\x1b[1m keytest \x1b[0m  Alternativer Bildschirm · Maus · Truecolor · ✓ 日本語 🚀',
      '\x1b[2mTasten, Mausklicks, Scrollen und Einfügen werden roh angezeigt. q beendet.\x1b[0m',
      '',
      ...this.keylog.slice(-12),
    ];
    this.out(lines.join('\r\n'));
  }

  private keytestInput(data: string) {
    if (data === 'q') {
      this.keytest = false;
      this.out('\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1l\x1b[?1049l');
      this.prompt();
      return;
    }
    const shown = JSON.stringify(data).slice(1, -1).replace(/\\u001b/g, 'ESC');
    this.keylog.push(`\x1b[38;2;250;204;21m${shown}\x1b[0m`);
    this.drawKeytest();
  }

  input(data: string) {
    if (this.keytest) {
      this.keytestInput(data);
      return;
    }
    for (const ch of data) {
      if (this.escBuf || ch === '\x1b') {
        this.escBuf += ch;
        if (this.escBuf.length >= 3 && /[A-Za-z~]$/.test(this.escBuf)) {
          this.handleEscape(this.escBuf);
          this.escBuf = '';
        }
        continue;
      }
      if (ch === '\r') {
        this.out('\r\n');
        const cmd = this.line;
        this.line = '';
        if (cmd.trim()) {
          this.history.push(cmd);
        }
        this.histIdx = this.history.length;
        this.run(cmd.trim());
        this.prompt();
      } else if (ch === '\x7f' || ch === '\b') {
        if (this.line) {
          this.line = this.line.slice(0, -1);
          this.out('\b \b');
        }
      } else if (ch === '\x03') {
        this.out('^C\r\n');
        this.line = '';
        this.prompt();
      } else if (ch === '\x0c') {
        this.out('\x1b[2J\x1b[H');
        this.prompt();
        this.out(this.line);
      } else if (ch === '\x15') {
        this.out('\b \b'.repeat(this.line.length));
        this.line = '';
      } else if (ch === '\t') {
        this.complete();
      } else if (ch >= ' ') {
        this.line += ch;
        this.out(ch);
      }
    }
  }

  private handleEscape(seq: string) {
    if (seq === '\x1b[A' || seq === '\x1b[B') {
      if (!this.history.length) return;
      this.histIdx = Math.max(0, Math.min(this.history.length, this.histIdx + (seq === '\x1b[A' ? -1 : 1)));
      const next = this.history[this.histIdx] ?? '';
      this.out('\b \b'.repeat(this.line.length) + next);
      this.line = next;
    }
  }

  private complete() {
    const parts = this.line.split(' ');
    const last = parts[parts.length - 1];
    const dir = last.includes('/') ? last.slice(0, last.lastIndexOf('/') + 1) : '';
    const base = last.slice(dir.length);
    const abs = this.resolve(dir || '.');
    const matches = this.backend.children(abs).map((p) => p.slice(p.lastIndexOf('/') + 1)).filter((n) => n.startsWith(base));
    if (matches.length === 1) {
      const isDir = this.backend.node(abs + '/' + matches[0])?.dir;
      const add = matches[0].slice(base.length) + (isDir ? '/' : ' ');
      this.line += add;
      this.out(add);
    } else if (matches.length > 1) {
      this.out('\r\n' + matches.join('  ') + '\r\n');
      this.prompt();
      this.out(this.line);
    }
  }

  private resolve(p: string) {
    if (p.startsWith('~')) p = '/home/demo' + p.slice(1);
    return this.backend.norm(p.startsWith('/') ? p : this.cwd + '/' + p);
  }

  private println(s = '') {
    this.out(s.replace(/\n/g, '\r\n') + '\r\n');
  }

  private run(cmd: string) {
    if (!cmd) return;
    const [name, ...args] = cmd.split(/\s+/);
    const files = args.filter((a) => !a.startsWith('-'));
    switch (name) {
      case 'keytest':
        this.startKeytest();
        return;
      case 'netdrop':
        this.println('Simuliere Verbindungsabbruch …');
        this.backend.dropConnection(this.connId);
        return;
      case 'help':
        this.println('Demo-Befehle: ls, cd, pwd, cat, tail, echo, mkdir, touch, rm, whoami, uname, date, clear, keytest');
        break;
      case 'pwd':
        this.println(this.cwd);
        break;
      case 'whoami':
        this.println('demo');
        break;
      case 'uname':
        this.println('Linux demo-server 6.8.0 x86_64 GNU/Linux');
        break;
      case 'date':
        this.println(new Date().toString());
        break;
      case 'clear':
        this.out('\x1b[2J\x1b[H');
        break;
      case 'echo':
        this.println(args.join(' '));
        break;
      case 'cd': {
        const target = this.resolve(files[0] ?? '~');
        if (this.backend.node(target)?.dir) this.cwd = target;
        else this.println(`bash: cd: ${files[0]}: Datei oder Verzeichnis nicht gefunden`);
        break;
      }
      case 'ls':
      case 'll': {
        const target = this.resolve(files[0] ?? '.');
        const all = args.some((a) => a.includes('a')) || name === 'll';
        const long = args.some((a) => a.includes('l')) || name === 'll';
        const names = this.backend.children(target).map((p) => p.slice(p.lastIndexOf('/') + 1)).filter((n) => all || !n.startsWith('.')).sort();
        const fmt = (n: string) => {
          const node = this.backend.node(target + '/' + n)!;
          const color = node.dir ? '\x1b[1;34m' : node.mode & 0o111 ? '\x1b[1;32m' : '';
          return `${color}${n}\x1b[0m`;
        };
        if (long) {
          for (const n of names) {
            const node = this.backend.node(target + '/' + n)!;
            const size = String(node.content?.length ?? 4096).padStart(6);
            this.println(`${node.dir ? 'd' : '-'}rw-r--r-- 1 demo demo ${size} Nov 29 10:00 ${fmt(n)}`);
          }
        } else this.println(names.map(fmt).join('  '));
        break;
      }
      case 'cat':
      case 'tail':
      case 'head':
      case 'less': {
        for (const f of files) {
          const node = this.backend.node(this.resolve(f));
          if (!node || node.dir) {
            this.println(`${name}: ${f}: Datei oder Verzeichnis nicht gefunden`);
            continue;
          }
          let text = dec.decode(node.content);
          if (name === 'tail') text = text.trimEnd().split('\n').slice(-10).join('\n');
          if (name === 'head') text = text.split('\n').slice(0, 10).join('\n');
          this.println(text.trimEnd());
        }
        break;
      }
      case 'mkdir':
        for (const f of files) void this.backend.mkdir('', this.resolve(f)).catch((e) => this.println(String(e.message)));
        break;
      case 'touch':
        for (const f of files) if (!this.backend.node(this.resolve(f))) void this.backend.write('', this.resolve(f), new Uint8Array());
        break;
      case 'rm':
        void this.backend.delete('', files.map((f) => this.resolve(f)));
        break;
      default:
        this.println(`${name}: Befehl im Demo-Modus nicht verfügbar`);
    }
  }
}
