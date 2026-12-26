# lanDrop — Encrypted File Transfer, Pool Sync & Secret Sharing over LAN / VPN

Cross-platform encrypted **file transfer**, **Pool Folder mesh sync**, and **self-expiring secret / password sharing** for **macOS**, **Windows**, **Linux**, **Android**, and **iPhone/iPad** over local LAN or VPNs like **Tailscale** — with zero cloud relays.

> **Downloads**: Grab the prebuilt **macOS (`.dmg`)**, **Windows (`.exe`)**, **Linux (`.AppImage`)**, and **Android (`.apk`)** binaries from [Releases](https://github.com/shashiranjan84/lanDrop/releases/latest).

## Screenshots

### Drop & Send (Multi-Device Parallel Transfers + Custom Drop Folder)
![lanDrop Drop and Send](docs/screenshots/drop-and-send.png)

### Pool Folder Mesh Sync (Auto-Sync Shared Folder Across Devices)
![lanDrop Pool Folder Sync](docs/screenshots/pool-sync.png)

### Encrypted Password & Secret Sharing (RAM-Only + Native OS Auth)
![lanDrop Encrypted Secrets Vault](docs/screenshots/secrets-vault.png)

---

## Features
- **Send & Receive on All Platforms**: macOS, Windows (Electron desktop app), Android (native APK with foreground service), and **iPhone / iPad / Any Browser** via the built-in HTTPS **Web Portal** (`https://<mac-or-windows-ip>:53317`, unlocked with the 6-digit PIN — zero sideloading required!).
- **Multi-Device Parallel Send**: Check multiple paired devices (or click **Select All Paired**) to send files in parallel, or drop directly onto a single device card to target just that machine.
- **Custom Drop Folder**: Pick any destination folder on macOS, Windows, or Android (via Storage Access Framework) — all received files save straight there with extension-preserving deduplication (`photo (1).jpg`), plus one-click **Show** and **Delete**.
- **Pool Folder Mesh Sync**: Designate a shared **Pool Folder** on each device and toggle **Sync ON** — files and nested subfolders automatically sync across every synced device over TLS, with safe-delete `.pool-trash` on filesystem deletes, permanent mesh delete from the UI, and keep-both conflict copies (`file (conflict - peer).ext`).
- **Encrypted Password / Secret Sharing (`v2.0.0`)**: Share passwords, usernames, and notes between paired devices double-encrypted with **TLS 1.3 + AES-256-GCM**:
  - **RAM-Only Vault**: Never written to disk; wiped on expiry or app quit.
  - **Native OS Authentication Gate**: Requires Touch ID / macOS login password, Windows Hello / Windows password, Linux Polkit, or Android PIN / biometrics before revealing (`👁`) or copying.
  - **Self-Expiring & One-Time**: `1m`, `5m`, `15m`, or `1h` expiry timers, optional **Burn after first view/copy**, **Burn Now**, CSPRNG strong password generator, and **30-second clipboard auto-clear**.
- **Bind Interface Control**: Bind strictly to **Tailscale (`100.x.y.z`)**, a specific **LAN** interface, or **All Interfaces**, with automatic Tailscale tailnet discovery and peer-to-peer announce.
- **Drag & Drop + Share Sheet**:
  - **Desktop**: Drag & drop single files, multiple files, or folders onto any device card, the main drop zone, or the Pool drop zone.
  - **Android**: Supports split-screen/tablet Drag & Drop, Android System Share Sheet (`Share -> lanDrop`), and multi-file picker.
- **Encrypted in Transit**:
  - Every device generates its own RSA-2048 X.509 certificate and communicates exclusively over **HTTPS (TLS 1.2/1.3)**.
  - **6-digit Pairing PIN + Bidirectional Trust**: Pair once using the receiver's rotating 6-digit PIN; both devices exchange 256-bit bearer tokens and pin each other's TLS SHA-256 certificate fingerprints.
  - **SHA-256 Integrity Verification** on every transferred and synced file.

---

## Using on iPhone / iPad (Safari Web Portal — No Sideloading)

You can use **lanDrop** from any iPhone, iPad, or browser without installing an app or sideloading via Xcode:

1. Run **lanDrop v1.1.0+** on your Mac or Windows PC.
2. Open **Safari** on your iPhone/iPad and visit `https://<mac-or-pc-ip>:53317` (using either your **Tailscale `100.x.y.z`** IP or local **LAN** IP shown in the sidebar).
3. Tap **Show Details → Visit this website** once to accept the local device's self-signed TLS certificate.
4. Enter the **6-digit Pairing PIN** shown in `lanDrop` on your Mac/PC — you only need to pair once.
5. **Send** photos, videos, or files straight to the host's **Drop Folder** or **Pool Folder** (auto-syncing to all devices), or **Download** any file from the **Pool Folder** onto your iPhone.

---

## Running & Building from Source

### 1. Desktop (macOS & Windows)
```bash
cd desktop
npm install
npm start
```

Run automated TLS + pairing + multi-device + 3-device Pool Sync + Encrypted Secrets tests:
```bash
cd desktop
node test/transfer.test.js
node test/pool.test.js
node test/secrets.test.js
```

Package installers:
- **macOS (`.dmg` / `.zip`)**: `npm run build:mac`
- **Windows (`.exe` NSIS installer & portable)**: `npm run build:win`
- **Linux (`.AppImage`)**: `npm run build:linux`

### 2. Android (`.apk`)
```bash
cd android
chmod +x build.sh
./build.sh
```
The signed APK is output to `android/dist/lanDrop-v2.0.0.apk`.

---

## Network Ports
| Port | Protocol | Purpose |
|------|----------|---------|
| `53317` | TCP (HTTPS / TLS) | Pairing, transfer handshake, encrypted streaming uploads, Pool Sync |
| `53318` | UDP (Broadcast) | Automatic local LAN device discovery |

> **Windows Firewall tip**: On first launch on Windows, allow `lanDrop` on Private networks (and the Tailscale interface) when prompted by Windows Defender Firewall.

## License
[MIT](LICENSE)
