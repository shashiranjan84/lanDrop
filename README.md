# lanDrop — Encrypted Local Network & Tailscale VPN File Transfer

Cross-platform encrypted file transfer for **macOS**, **Windows**, and **Android** over local LAN or VPNs like **Tailscale**.

## Features
- **Send & Receive on all platforms**: macOS, Windows (Electron desktop app), and Android (native APK with foreground service).
- **Custom Drop Folder**: Pick any destination folder on macOS, Windows, or Android (via Storage Access Framework) — all received files save straight there with automatic filename deduplication (`photo (1).jpg`).
- **Auto-save or Confirm**: Auto-saves to your Drop Folder by default, with a toggle to require manual Accept/Decline before saving.
- **Drag & Drop**:
  - **Desktop**: Drag & drop single files, multiple files, or entire folders onto any device card or the main drop zone.
  - **Android**: Supports split-screen/tablet Drag & Drop, Android System Share Sheet (`Share -> lanDrop`), and multi-file picker.
- **Encrypted in Transit**:
  - Every device generates its own RSA-2048 X.509 certificate and communicates exclusively over **HTTPS (TLS 1.2/1.3)**.
  - **6-digit Pairing PIN + Bidirectional Trust**: Pair once using the receiver's rotating 6-digit PIN; both devices exchange 256-bit bearer tokens and pin each other's TLS SHA-256 certificate fingerprints.
  - **SHA-256 Integrity Verification** on every transferred file.
- **LAN + Tailscale / VPN**:
  - Automatic UDP broadcast discovery on local Wi-Fi/Ethernet (port `53318`).
  - Automatic detection and display of **Tailscale (`100.x.y.z`)** IPs + persistent **Add Peer** by IP or MagicDNS hostname.

---

## Running & Building

### 1. Desktop (macOS & Windows)
```bash
cd landrop/desktop
npm install
npm start
```

Run automated TLS + pairing + encrypted transfer tests:
```bash
cd landrop/desktop
npm test
```

Package installers:
- **macOS (`.dmg` / `.zip`)**: `npm run build:mac`
- **Windows (`.exe` NSIS installer & portable)**: `npm run build:win`

### 2. Android (`.apk`)
```bash
cd landrop/android
chmod +x build.sh
./build.sh
```
The signed APK is output to `landrop/android/dist/lanDrop-v1.0.0.apk`.

---

## Network Ports
| Port | Protocol | Purpose |
|------|----------|---------|
| `53317` | TCP (HTTPS / TLS) | Pairing, transfer handshake, encrypted streaming uploads |
| `53318` | UDP (Broadcast) | Automatic local LAN device discovery |

> **Windows Firewall tip**: On first launch on Windows, allow lanDrop on Private networks (and Tailscale interface) when prompted by Windows Defender Firewall.
