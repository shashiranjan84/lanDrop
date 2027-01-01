# lanDrop — Encrypted File Transfer, Multi-Pool Sync & Secret Sharing over LAN / VPN

Cross-platform encrypted **file transfer**, **Multiple Named Sync Pools (FastCDC Delta + Resume)**, **Device Tags / Groups**, **self-expiring secret / password sharing**, and **direct right-click sending** for **macOS**, **Windows**, **Linux**, **Android**, and **iPhone/iPad** over local LAN or VPNs like **Tailscale** — with zero cloud relays.

> **Downloads**: Grab the prebuilt **macOS (`.dmg`)**, **Windows (`.exe`)**, **Linux (`.AppImage`)**, and **Android (`.apk`)** binaries from [Releases](https://github.com/shashiranjan84/lanDrop/releases/latest).

## Screenshots

### Drop & Send — macOS Sequoia Layout (Vibrancy Sidebar, `#tag` Groups & AirDrop-Style Tiles)
![lanDrop Drop and Send with Device Tags](docs/screenshots/drop-and-send.png)

### Multiple Named Sync Pools — Finder-Style File Table, 1-Click Join & FastCDC Delta Progress
![lanDrop Multi-Pool Folder Sync](docs/screenshots/pool-sync.png)

### Encrypted Password & Secret Sharing — Apple Passwords Master-Detail Split View
![lanDrop Encrypted Secrets Vault](docs/screenshots/secrets-vault.png)

### System Settings-Style Preferences (Identity, Tags, Bind Interface, Right-Click & Trusted Devices)
![lanDrop Sequoia Settings](docs/screenshots/settings-sequoia.png)

### Direct Right-Click & Windows "Send to" (Send to `#tag` Groups or Devices Without Switching Windows)
![lanDrop Right-Click and Send To](docs/screenshots/right-click-send.png)

---

## What's New in v3.1.1 — Android Battery & Background Efficiency Fix
- **Foreground-Only `MulticastLock` & Adaptive Discovery**: Releases `WifiManager.MulticastLock` when backgrounded and eliminates background TLS peer polling and `/api/pool/list` discovery on Android while staying passively reachable on `:53317`.
- **Battery-Safe Pool Sync & Exponential Backoff**: Zero background polling when Sync Pools are OFF; push-driven + 5-min fallback when ON; per-file exponential backoff (`1m → 5m → 15m → 60m`) on failed downloads + SAF `COLUMN_LAST_MODIFIED` fix to prevent re-hash/re-download loops.
- **Cached TLS `SSLContext` & Calmer Desktop Polling**: Enables TLS session reuse on Android and reduces Desktop idle polling & `/api/announce` bursts toward sleeping phones.

## What's New in v3.1.0 — macOS Sequoia Desktop & Android 4-Tab Redesign

- **macOS Sequoia Native Desktop Layout** (`.dmg`, `.exe`, `.AppImage`):
  - Full-height translucent macOS vibrancy sidebar (`titleBarStyle: 'hiddenInset'`, traffic lights inset) paired with a unified 48px toolbar.
  - **Finder-Style Sidebar**: Your **Sync Pools** (`+` modal to create new pools) and colored **`#tag` Groups** live right in the sidebar — click a tag to filter/select, or **drop files straight onto a sidebar `#tag`**.
  - **AirDrop-Inspired Drop & Send**: Clean device tiles, refined drop well, and hairline-divided recent transfers list.
  - **Finder-Style Sync Pools Table**: Columnar file list (`Name | Origin | Size | Actions`), live FastCDC delta progress row, and 1-click Peer Pool Join.
  - **Apple Passwords-Style Secrets Vault**: Master-detail split view with RAM-only secrets on the left and Touch ID / OS Auth reveal, copy, burn, or `+ New Secret` composer on the right.
  - **System Settings-Style Preferences**: Centered inset grouped rows with native green toggles + a clean **Pairing PIN & iPhone Portal** sheet modal accessible from the sidebar footer.
- **Android 4-Tab Bottom Navigation Redesign** (`.apk`):
  - Replaces the single long vertical scroll page with a clean sticky top bar (with 1-tap **Pairing PIN** dialog) and **4 dedicated tabs**: **Drop**, **Pools**, **Secrets**, and **Settings**.
  - Collapsible `+ Add IP`, horizontally scrollable `#tag` group & Pool switcher pills, live 1-second Secrets countdown, and Trusted Devices revoke management in Settings.

## Device Tags & Multi-Pool Sync (Introduced in v3.0.0)

### 1. Device Tags (Groups)
Organize your machines with flexible tags (e.g. `#work`, `#personal`, `#phones`, `#studio`) and use them everywhere:
- **Self-Advertised + Local Tags**: Assign tags to **This Device** in the sidebar (automatically broadcast to paired peers) **and** add private local tags (`+ tag`) on any paired peer card.
- **Drop & Send by Group**: Click a `#tag` pill (e.g. `#work (2)`) to select every online paired device in that group — or **drag & drop files straight onto a `#tag` pill** to send in parallel to the whole group immediately!
- **Right-Click / Windows "Send to" Groups**: Tag groups appear right at the top of the native Finder Quick Action and Windows Explorer / Send To picker (e.g. `[Group] #work (2 devices)`).
- **Secrets by Group**: Click any `#tag` pill in the **Secrets** tab to share a password with every device in that group at once.

### 2. Multiple Independent Sync Pools (with 1-Click Peer Join)
Create as many separate Sync Pools as you need — each with its own local folder, ON/OFF toggle, FastCDC delta engine, `.pool-trash`, `.landropignore`, and **All Paired vs. Specific Tags** scope:
- **Auto-Discovery + 1-Click Join**: When one machine creates a new pool (e.g. **Work Docs** scoped to `#work`), every paired `#work` peer automatically discovers it under **Available Pools from Paired Peers** and clicks **Join & Pick Folder** to start syncing — zero manual Pool ID typing and zero surprise folders.
- **Backwards-Compatible**: Your existing `Default Pool` automatically migrates and stays 100% compatible with `v2.2.0` peers.
- **iPhone / iPad Web Portal Multi-Pool**: Safari Web Portal displays a Pool switcher dropdown so iPhone users can upload photos/files to **any** enabled Pool and browse/download files from any Pool.

### Real-World Example Setup
Suppose you have 4 devices on Tailscale:
| Device | Platform | Tags |
|--------|----------|------|
| `MacBook-Pro` | macOS | `#work`, `#personal` |
| `Workstation-PC` | Windows | `#work`, `#studio` |
| `Studio-Mac-Mini` | macOS | `#work`, `#studio` |
| `Pixel-9-Pro` | Android | `#personal`, `#phones` |

With **v3.0.0**, you can:
1. Create a **`Work Docs`** pool scoped to **`#work`** → `Workstation-PC` and `Studio-Mac-Mini` click **Join & Pick Folder**; `Pixel-9-Pro` never sees or downloads work files.
2. Create a **`Phone Captures`** pool scoped to **`#personal`** → syncs photos between `Pixel-9-Pro` and `MacBook-Pro` only.
3. Drag a release zip straight onto the **`#studio`** pill (or right-click → **Send via lanDrop** → `[Group] #studio`) to transfer in parallel to `Workstation-PC` and `Studio-Mac-Mini`.

---

## Core Features
- **Send & Receive on All Platforms**: macOS, Windows, Linux (Electron desktop app), Android (native APK with foreground service), and **iPhone / iPad / Any Browser** via the built-in HTTPS **Web Portal** (`https://<mac-or-windows-ip>:53317`, unlocked with the 6-digit PIN — zero sideloading required!).
- **Direct Right-Click & "Send to" Menu**: Enable with one click in the sidebar — no need to switch to the `lanDrop` window:
  - **macOS Finder**: Right-click any file(s) or folder(s) → **Quick Actions** → **Send via lanDrop** → pick `#tag` group(s) or device(s) (`⌘`-click) right over Finder and send in the background with native completion notifications.
  - **Windows Explorer & "Send to"**: Right-click any file/folder → **Send via lanDrop**, or select multiple files/folders → **Send to** → **lanDrop** → check `#tag` group(s) or device(s) in a native Windows dialog with zero console flash and background TLS transfer.
  - **Loopback-Authenticated Local RPC**: Right-click scripts talk only to `127.0.0.1` using a per-session 192-bit token (`0600` permissions) and auto-launch `lanDrop` if it isn't running yet.
- **macOS Always-On Background Mode**: Closing the `lanDrop` window with the red **×** button keeps the TLS server (`:53317`), discovery, Multi-Pool Sync, and Finder Quick Action active in the Dock (quit with **⌘Q** to stop). Automatically rebinds and re-announces after sleep/wake or VPN reconnects.
- **FastCDC Delta Sync + Automatic Resume**:
  - **Content-Defined Chunking**: Files `≥ 1 MB` split into deterministic 512 KB–4 MB chunks (bit-for-bit identical across Desktop & Android); editing or replacing a large file only transfers changed chunks over TLS and reuses unchanged chunks locally.
  - **Automatic Resume**: Dropped Wi-Fi or Tailscale transfers resume from the last verified chunk instead of restarting from 0%.
  - **Cross-Machine In-Place Updates (`baseSha256`)**: Replacing a file from *any* synced machine updates in place across the mesh; `(conflict - peer)` copies are only created on true simultaneous edits.
  - **Scalable**: Incremental manifests (`sinceRev`), small-files-first queue, optional `.landropignore` rules, live Pool delta progress bar, safe-delete `.pool-trash`, and permanent mesh delete from the UI.
- **Encrypted Password / Secret Sharing**: Share passwords, usernames, and notes between paired devices or `#tag` groups double-encrypted with **TLS 1.3 + AES-256-GCM**:
  - **RAM-Only Vault**: Never written to disk; wiped on expiry or app quit.
  - **Native OS Authentication Gate**: Requires Touch ID / macOS login password, Windows Hello / Windows password, Linux Polkit, or Android PIN / biometrics before revealing (`👁`) or copying.
  - **Self-Expiring & One-Time**: `1m`, `5m`, `15m`, or `1h` expiry timers, optional **Burn after first view/copy**, **Burn Now**, CSPRNG strong password generator, and **30-second clipboard auto-clear**.
- **Bind Interface Control**: Bind strictly to **Tailscale (`100.x.y.z`)**, a specific **LAN** interface, or **All Interfaces**, with automatic Tailscale tailnet discovery and peer-to-peer announce.
- **Encrypted in Transit**:
  - Every device generates its own RSA-2048 X.509 certificate and communicates exclusively over **HTTPS (TLS 1.2/1.3)**.
  - **6-digit Pairing PIN + Bidirectional Trust**: Pair once using the receiver's rotating 6-digit PIN; both devices exchange 256-bit bearer tokens and pin each other's TLS SHA-256 certificate fingerprints.
  - **SHA-256 Integrity Verification** on every transferred file and chunk.

---

## Using Direct Right-Click / "Send to" (macOS & Windows)

1. Open **lanDrop** and scroll to the **Right-Click Menu** card at the bottom of the left sidebar.
2. Click **Enable Finder Quick Action** (macOS) or **Enable Explorer Right-Click & Send To** (Windows).
3. Send files without leaving your file manager:
   - **macOS**: Right-click one or more files/folders in Finder → **Quick Actions** → **Send via lanDrop** → select `#tag` group(s) or device(s) (`⌘`-click) → **Send**.
   - **Windows**: Right-click a file/folder → **Send via lanDrop** — or select multiple files/folders → **Send to** → **lanDrop** → check `#tag` group(s) or device(s) → **Send**.
4. Disable and remove all right-click entries cleanly at any time with **Remove Right-Click Menu**.

---

## Using on iPhone / iPad (Safari Web Portal — No Sideloading)

You can use **lanDrop** from any iPhone, iPad, or browser without installing an app or sideloading via Xcode:

1. Run **lanDrop** on your Mac, Windows PC, or Linux desktop.
2. Open **Safari** on your iPhone/iPad and visit `https://<mac-or-pc-ip>:53317` (using either your **Tailscale `100.x.y.z`** IP or local **LAN** IP shown in the sidebar).
3. Tap **Show Details → Visit this website** once to accept the local device's self-signed TLS certificate.
4. Enter the **6-digit Pairing PIN** shown in `lanDrop` on your desktop — you only need to pair once.
5. **Send** photos, videos, or files straight to the host's **Drop Folder** or pick any enabled **Sync Pool** from the dropdown (auto-syncing to all matching devices), or **Download** any file from any Pool onto your iPhone.

---

## Running & Building from Source

### 1. Desktop (macOS, Windows & Linux)
```bash
cd desktop
npm install
npm start
```

Run all automated tests (TLS, pairing, multi-device, Pool Sync v2 FastCDC delta + resume, Multi-Pool & Device Tags, Encrypted Secrets, Right-Click Local RPC):
```bash
cd desktop
node test/transfer.test.js
node test/pool.test.js
node test/multipool-tags.test.js
node test/secrets.test.js
node test/context-menu.test.js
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
The signed APK is output to `android/dist/lanDrop-v3.1.1.apk`.

---

## Network Ports
| Port | Protocol | Purpose |
|------|----------|---------|
| `53317` | TCP (HTTPS / TLS) | Pairing, encrypted streaming uploads, Multi-Pool Sync (`list`, `manifest`, `chunks`, `file`), Secrets, Web Portal |
| `53318` | UDP (Broadcast) | Automatic local LAN device & tag discovery |

> **Windows Firewall tip**: On first launch on Windows, allow `lanDrop` on Private networks (and the Tailscale interface) when prompted by Windows Defender Firewall.

## License
[MIT](LICENSE)
