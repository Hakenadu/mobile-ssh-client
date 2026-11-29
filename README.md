# Mobile SSH

Ein moderner, mobile-first SSH-Client: **Terminal, Dateibrowser (SFTP) und Code-Editor in einer App**. Läuft auf Android (zuerst), iOS, Windows, macOS und Linux. Ziel: PuTTY + WinSCP ersetzen.

## Architektur

| Schicht | Technik | Warum |
| --- | --- | --- |
| Native Kern | **Tauri 2 + Rust** ([`russh`](https://crates.io/crates/russh), [`russh-sftp`](https://crates.io/crates/russh-sftp)) | SSH braucht rohe TCP-Sockets, die es im WebView nicht gibt. Eine einzige SSH-Implementierung für alle Plattformen statt Kotlin + Swift + Electron. |
| UI | **Angular 22** (Standalone, Signals, zoneless) | Moderne Web-UI, einmal geschrieben, überall gleich. |
| Terminal | **xterm.js 6** (+ webgl, fit, search, web-links, unicode11, clipboard) | De-facto-Standard (VS Code nutzt es). |
| Editor | **CodeMirror 6** + `@codemirror/language-data` | 143 Sprachen, lazy geladen, sehr gut auf Touch-Geräten (besser als Monaco auf Mobile). |

Warum nicht Capacitor? Capacitor wäre für eine Angular-App naheliegend, aber SSH/SFTP müsste dann pro Plattform nativ implementiert werden (sshj auf Android, NMSSH/Citadel auf iOS) und Desktop bräuchte zusätzlich Electron. Tauri 2 deckt Mobile und Desktop mit demselben Rust-Kern ab und die Apps bleiben klein.

```
src/app/                 Angular UI
  core/                  Backend-Abstraktion (Tauri bzw. Browser-Demo), Sessions, Speicher
  terminal/              xterm.js, Sondertasten, Autovervollständigung, Shell-Integration
  files/                 SFTP-Dateibrowser
  editor/                CodeMirror 6 + Spracherkennung
  home/                  Server, Schlüssel, bekannte Hosts, Einstellungen
src-tauri/src/
  ssh.rs                 Verbindung, Auth, Host-Key-Prüfung, exec, SFTP-Helfer
  commands.rs            Tauri-Commands (Shell-Streaming, SFTP, Keys, Speicher)
```

## Features

**Terminal**
- Mehrere Shells pro Verbindung (Tabs), mehrere Verbindungen gleichzeitig
- Vorschläge als Chips über der Tastatur: History (pro Server), Befehle des Servers (`compgen -c`), Unterbefehle (git, docker, systemctl, kubectl, …), Pfade per SFTP
- Passwörter landen nie in der History (nur Zeilen, die das Terminal auch angezeigt hat)
- Vollwertiges Terminal für TUIs (vim, htop, tmux, opencode, …): echtes PTY (`xterm-256color`, Terminal-Modes inkl. UTF-8), Resize bei Drehung/Tastatur, alternativer Bildschirm, Maus (Klicks, Wischen = Mausrad), Bracketed Paste, OSC 52 (Kopieren vom Server in die Zwischenablage), GPU-Rendering per WebGL
- Sondertasten-Leiste für Mobile: Esc, Tab, Ctrl/Alt/Shift (sticky), Pfeile (gedrückt halten = Wiederholung), Home/End, PgUp/PgDn, Del, `Fn` für F1–F12, `^C ^D ^Z ^R ^L`, `/ - | ~`. Kodierung wie xterm, inkl. Application-Cursor-Mode und Modifiern (z. B. Ctrl+→)
- Vorschläge-Chips verschwinden automatisch, solange eine TUI läuft
- Suche im Scrollback, Kopieren/Einfügen, Zoom, klickbare Links, Truecolor (`COLORTERM` wird über die Shell-Integration gesetzt), Unicode 11
- Startbefehl pro Server (z. B. `tmux attach || tmux`)

**Dateibrowser (SFTP), verbunden mit dem Terminal**
- Folgt automatisch dem Arbeitsverzeichnis der Shell (bash/zsh-Integration via OSC 7, unsichtbar injiziert)
- „cd hierher", Pfad(e) ins Terminal einfügen, Skript ausführen, `tail -f` für Logs, `less`, Archive entpacken, `df`/`du`
- Desktop: Dateien aus dem Browser ins Terminal ziehen fügt den Pfad ein; Dateien vom Rechner hineinziehen lädt hoch
- Hochladen, Herunterladen, Neu (Datei/Ordner), Umbenennen, Kopieren/Ausschneiden/Einfügen, Rechte (chmod), Löschen (rekursiv)
- Mehrfachauswahl (Long-Press), Filter, Sortierung, versteckte Dateien, Breadcrumbs
- Aktualisiert sich nach Befehlen im Terminal von selbst

**Editor**
- Syntax-Highlighting für 143 Sprachen inkl. Server-Configs (nginx, systemd, `.env`, `.bashrc`, sshd_config, Dockerfile, YAML, TOML, …) und Shebang-Erkennung
- Suchen & Ersetzen, Undo/Redo-Buttons, Zeilenumbruch, Falten, Klammer-Matching, Mehrfachcursor, `Strg+S`
- Mehrere Dateien als Tabs, Änderungsmarker, Warnung bei ungespeicherten Änderungen
- Bildvorschau, Binärdatei-Erkennung

**Sicherheit & Verwaltung**
- Host-Key-Prüfung (SHA256-Fingerprint, Trust-on-first-use, laute Warnung bei geändertem Schlüssel)
- Passwort- und Keyboard-Interactive-Login, Public-Key-Login (Ed25519, ECDSA, RSA mit SHA-2)
- Ed25519-Schlüssel direkt in der App erzeugen, öffentlichen Schlüssel kopieren, vorhandene Schlüssel importieren
- Keepalive für instabile Mobilfunkverbindungen

**Sitzungen im Hintergrund**
- Android: Verbindungen bleiben offen, wenn die App minimiert ist (Foreground-Service mit Benachrichtigung „N SSH-Sitzungen aktiv", wie Termux/JuiceSSH). Optional werden CPU und WLAN wach gehalten (Einstellung „Im Hintergrund wach halten"). „Alle trennen & beenden" direkt in der Benachrichtigung
- Der Rust-Kern puffert die letzten 256 KB jeder Shell. Baut Android die Oberfläche neu auf, stellt die App Sitzungen, Tabs und Terminal-Inhalt wieder her und hängt sich an die laufenden Shells (TUIs wie vim/htop werden neu gezeichnet)
- Bricht eine Verbindung trotzdem ab (WLAN ↔ Mobilfunk, Funkloch), verbindet die App automatisch neu, sobald sie wieder sichtbar ist: gleiche Tabs, offene Dateien und Scrollback bleiben, die Shells starten neu. Für Sitzungen, die einen Abbruch überleben sollen: Startbefehl `tmux attach || tmux`

**Layout**
- Phone: Bottom-Navigation (Terminal / Dateien / Editor) plus Split-Ansicht (Terminal oben, Dateien unten)
- Tablet/Desktop: Dateibrowser als verstellbare Seitenleiste, Terminals und Dateien als Tabs

## Entwickeln

Voraussetzungen: Node 22, Rust (stable), für Linux-Desktop `libwebkit2gtk-4.1-dev`. Für Android zusätzlich Android SDK + NDK ([Tauri-Anleitung](https://v2.tauri.app/start/prerequisites/#android)).

```bash
npm install

npm start                 # UI im Browser mit simuliertem Demo-Server (kein SSH)
npm run tauri dev         # Desktop-App mit echtem SSH

npx tauri android init    # einmalig
python3 src-tauri/android-overrides/apply.py  # MainActivity, Hintergrund-Service, Manifest
npm run tauri android dev # auf Gerät/Emulator
npx tauri android build --apk
```

Tests:

```bash
cd src-tauri
cargo test                                   # Unit-Tests
MSSH_TEST_HOST=127.0.0.1 MSSH_TEST_PORT=22 \
MSSH_TEST_USER=me MSSH_TEST_PASSWORD=… \
cargo test --test live_server                # gegen einen echten SSH-Server
```

Die GitHub-Action `Build` baut bei jedem PR die Web-UI, führt die Rust-Tests gegen einen echten `sshd` aus und erzeugt eine signierte **Android-APK** als Artefakt. Auf `main` wird die APK außerdem als GitHub-Release veröffentlicht (fester Link: `releases/latest/download/mobile-ssh.apk`) und es werden Desktop-Installer für Windows, macOS und Linux gebaut.

### Android-Updates ohne Neuinstallation

Jeder Build bekommt als `versionCode` die Workflow-Laufnummer und wird mit einem festen Release-Schlüssel signiert. Neue APKs lassen sich dadurch einfach über die alte Version installieren, Einstellungen bleiben erhalten. Der Schlüssel liegt in zwei Repository-Secrets (*Settings → Secrets and variables → Actions*):

- `ANDROID_KEYSTORE_BASE64`: der Keystore (PKCS12, Alias `mobilessh`) als Base64
- `ANDROID_KEYSTORE_PASSWORD`: Passwort von Keystore und Schlüssel

Fehlen die Secrets, signiert CI mit einem Wegwerf-Schlüssel (Warnung im Log); solche APKs lassen sich nicht als Update installieren. Den Keystore gut aufbewahren: geht er verloren, muss die App einmal neu installiert werden.

## Nächste Schritte

- Passwörter/Schlüssel im Android Keystore / iOS Keychain statt im privaten App-Speicher
- Port-Forwarding (lokal/remote), Jump-Hosts, SSH-Agent
- Mosh
- Fortschrittsanzeige und Streaming für sehr große Up-/Downloads
- PuTTY-`.ppk`-Import
