# Safira — Zero-Knowledge Document Vault & P2P QR Share

![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-6.x-646CFF?style=for-the-badge&logo=vite&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-Edge_API-F38020?style=for-the-badge&logo=cloudflareworkers&logoColor=white)
![Cloudflare KV & R2](https://img.shields.io/badge/Cloudflare_KV_%2B_R2-Encrypted_Sync-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![WebRTC](https://img.shields.io/badge/WebRTC-P2P_Transfer-333333?style=for-the-badge&logo=webrtc&logoColor=white)
![Web Crypto API](https://img.shields.io/badge/Web_Crypto-AES--256--GCM-10B981?style=for-the-badge)
![Node.js](https://img.shields.io/badge/Node.js-Express_%2B_WS-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![PWA](https://img.shields.io/badge/PWA-Offline_Ready-5A0FC8?style=for-the-badge&logo=pwa&logoColor=white)

Safira is a cross-platform, zero-knowledge encrypted document vault built with modular **TypeScript**, **Vite**, **Web Crypto API (AES-256-GCM + PBKDF2)**, **Cloudflare Workers / KV / R2**, and a **Node.js + WebSocket WebRTC Signaling & Relay Server** for instant QR file sharing across iOS, Android, and Desktop with zero app install required for senders.

---

## Key Features

- **Zero-Knowledge Client-Side Encryption** — Files and notes are encrypted locally with **AES-256-GCM** using **PBKDF2** (`100,000` iterations) before leaving the browser; neither Cloudflare KV/R2 nor the relay server ever sees plaintext data.
- **High-Capacity Local Vault (IndexedDB)** — Streams binary `Blob` storage for large media files (>12 MB) alongside encrypted IndexedDB records, with persistent browser storage opt-in and `.vault` encrypted backup export/import.
- **Safe Union-Merge Cloud Sync + Deletion Tombstones** — Merges local and remote vaults non-destructively across devices using `updatedAt` timestamps and `deletedIds` tombstones, plus one-click recovery from Cloudflare KV rolling backups (`/api/vault/backup`).
- **Two-Way Cross-Platform QR Share** — Peer-to-peer **WebRTC DataChannel** streaming (64 KB chunks + backpressure flow control + Screen Wake Lock + automatic HTTP relay fallback) between any phone browser and desktop vault.
- **Rich Universal Previews** — Client-side PDF.js canvas viewer & auto-thumbnails, HTML5 blob video streaming & frame thumbnails, Markdown/JSON/CSV/Audio inspection, right-click context menus, custom color-coded folders, and expiry tracking alerts.
- **Pure-JS ZIP Batch Export & Biometric Passkeys** — Multi-select download into a browser-generated ZIP archive and device-native **WebAuthn** biometric unlock + configurable auto-lock timer.
- **Installable Offline-First PWA** — Versioned Service Worker cache (`safira-vault-v9`), manifest icons, and responsive desktop/mobile split layout.

---

## System Architecture

```mermaid
flowchart LR
  subgraph Client["Frontend SPA (Vite + TypeScript)"]
    UI["Vault UI & Previews\n(src/modules/vault-ui.ts, previews.ts)"]
    Crypto["Web Crypto E2EE Engine\n(AES-256-GCM + PBKDF2)"]
    IDB["IndexedDB + Blob Store\n(src/modules/storage.ts)"]
    QR["QR Quick Share Client\n(WebRTC DataChannel)"]
    UI --> Crypto
    Crypto --> IDB
    UI --> QR
  end

  subgraph Edge["Edge API & Asset Gateway (worker.ts)"]
    Worker["Cloudflare Worker\n(/api/vault, /api/vault/backup, /api/r2/file)"]
    KV[("Cloudflare KV\nEncrypted Vaults")]
    R2[("Cloudflare R2\nLarge Blob Objects")]
    Worker --> KV
    Worker --> R2
  end

  subgraph Signaling["Real-Time Signaling & Relay (server/)"]
    Express["Node.js + Express + ws\n(WSS Signaling & QR Gen)"]
    Relay["Temporary Relay Store\n(Auto-Expire Fallback)"]
    Express --> Relay
  end

  Crypto <-->|"HTTPS JSON + X-Vault-Auth"| Worker
  QR <-->|"WSS Offer / Answer / ICE"| Express
  QR <-->|"Direct P2P 64KB Chunks"| Peer["Phone Browser (/s/:sessionId)"]
  Peer <-->|"Fallback Upload/Download"| Express
```

---

## Directory Structure

```text
Safira/
├── index.html                 # Lean Vite entry shell & semantic modals
├── vite.config.ts             # Vite build & worker proxy configuration
├── tsconfig.json              # Shared TypeScript config (src + worker.ts)
├── wrangler.json              # Cloudflare Workers + Assets + KV config
├── vercel.json                # Static Vite output configuration for Vercel
├── worker.ts                  # Typed Cloudflare Worker API gateway
├── public/                    # Static PWA assets copied into dist/
│   ├── manifest.json
│   ├── sw.js
│   ├── icon-192.png
│   ├── icon-512.png
│   ├── favicon.ico
│   └── safira.ico
├── src/
│   ├── main.ts                # App bootstrap & window handler bridge
│   ├── types/vault.ts         # Core TypeScript domain interfaces
│   ├── styles/                # Modular stylesheets
│   │   ├── base.css
│   │   ├── cloud.css
│   │   ├── vault.css
│   │   └── qr-share.css
│   └── modules/               # Domain modules
│       ├── auth.ts
│       ├── cloud.ts
│       ├── crypto.ts
│       ├── icons.ts
│       ├── previews.ts
│       ├── qr-share.ts
│       ├── state.ts
│       ├── storage.ts
│       ├── vault-ui.ts
│       └── zip.ts
└── server/                    # Node.js + TypeScript WebRTC signaling & relay
    ├── package.json
    ├── tsconfig.json
    └── src/
        ├── index.ts
        ├── senderPage.ts
        └── types.ts
```

---

## Local Development & Verification

```bash
# Install root dependencies
npm install

# Run Vite frontend dev server (proxies /api & /health to Wrangler on :8787)
npm run dev

# Run Cloudflare Worker locally in another terminal
npm run dev:worker

# Run TypeScript type check & production bundle
npm run typecheck
npm run build
```

To run the QR Share WebRTC signaling & relay server locally:

```bash
cd server
npm install
npm run build
npm start
```

---

## Deployment

- **Cloudflare Workers + Static Assets**: `npx wrangler deploy` (automatically runs `npm run build` and deploys `worker.ts` + `./dist` with `VAULT_KV` and optional `VAULT_R2`).
- **Vercel**: Uses `vercel.json` (`npm run build` -> `dist/`).
- **Render (QR Signaling Server)**: Deployed via `render.yaml` (`rootDir: server`, `npm run build && npm start`).
