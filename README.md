<img src="assets/logo.png" width="72" height="72" alt="Scammer logo">

# Scammer

[![Release v1.5.4](https://img.shields.io/github/v/release/tamaraw01/scammer?color=B82218)](https://github.com/tamaraw01/scammer/releases/latest)
[![Web App](https://img.shields.io/badge/Web_App-tamaraw01.github.io-0D5E0A)](https://tamaraw01.github.io/scammer/)
[![License: MIT](https://img.shields.io/badge/License-MIT-181A19.svg)](LICENSE)

**Free offline document scanner for Web, Android, and iPhone/iPad. No watermarks, no accounts, and no ads.**

Scammer turns photos of receipts, IDs, contracts, or book pages into clean PDF or image files right on your device. Everything stays local and works without an internet connection.

## Download & Use

- **Web (Desktop, Android, iPhone & iPad):** Open [https://tamaraw01.github.io/scammer/](https://tamaraw01.github.io/scammer/) in your browser. You can also add it to your home screen to use offline.
- **Android (`4.0 MB`):** [Download for Android](https://github.com/tamaraw01/scammer/releases/latest/download/scammer-android-arm64.apk)
- **iPhone & iPad (`2.5 MB`):** [Download for iOS](https://github.com/tamaraw01/scammer/releases/latest/download/scammer-ios-unsigned.ipa)
- **All releases:** [GitHub Releases](https://github.com/tamaraw01/scammer/releases/latest)

## Scammer vs Typical Cloud Scanners

| Feature | Scammer | Typical Cloud Scanners |
| --- | --- | --- |
| Watermark on saved files | None (optional yours) | Locked behind paid plans |
| File privacy | Stays on your device, works offline | Uploaded to external servers |
| Accounts & ads | No sign-in, no ads | Sign-in prompts and ads |
| App size | Android 4.0 MB · iOS 2.5 MB | Often 40 MB to 150 MB+ |
| Cost & transparency | Free & open | Subscriptions, closed code |

## What You Can Do

- **Auto Crop & Book Split:** Finds page corners automatically, straightens tilted shots by dragging either corners or edges with a zoom loupe, and splits open two-page books into separate pages.
- **9 Clean Scan Filters:** Switch between `Original`, `Smart HD`, `Enhance`, `Brighten`, `Deshadow`, `Grayscale`, `B&W`, `Ink Save`, and `Sharpen` to clear hand shadows and keep text sharp.
- **Built-In Camera & Markup:** Capture pages in a full-screen camera view with framing guides and flash toggle, then hide private info, draw signatures, or place text notes directly on the page.
- **Flexible Export:** Save multi-page PDFs (A4, Letter, or original size) or export as JPEG, PNG, WebP, ZIP archive, or one stitched long image, with folder selection on Android, iOS, Desktop, and supported browsers.
- **Offline History & Light/Dark Themes:** Keeps your saved scans in local history across desktop, Android, and iOS, with high-contrast Light and Dark modes and automatic update notices.

## Architecture

| Component | Path | Purpose |
| --- | --- | --- |
| Rust Core | `crates/scammer-core` | Pure-Rust geometry, perspective warp, 9 filters, and PDF 1.4 binary writer |
| WebAssembly Bridge | `crates/scammer-wasm` | Compact `cdylib` (`wasm32-unknown-unknown`) compiled to `public/wasm/scammer_wasm.wasm` |
| Web UI & Engine Switcher | `src/` | TypeScript + HTML5 Canvas frontend selecting `rust-native`, `rust-wasm`, or `ts-fallback` |
| Mobile & Desktop Shell | `src-tauri/` | Tauri v2 wrapper exposing `scammer-core` natively over IPC (`rust-native`) for Android APK & iOS IPA |
| Offline Web Manifest & SW | `public/manifest.webmanifest`, `public/sw.js` | Installable PWA and local asset cache |

## Build & Run Locally

### Prerequisites

- Rust toolchain (`rustc` + `cargo`) with `wasm32-unknown-unknown`:
  ```bash
  rustup target add wasm32-unknown-unknown
  ```
- Node.js 22+ or 24 LTS (`npm`)
- Google Chrome (only required for `npm run test:e2e`)

### Commands

```bash
# Install frontend dev tools
npm install

# Run Rust unit tests (geometry, in-place filters, PDF writer)
npm run test:rust

# Build release WASM module + TypeScript check + Vite production bundle
npm run build

# Start local dev server after building WASM
npm run dev

# Run TypeScript + compiled WASM Vitest suite
npm test

# Run full Playwright headless Chrome end-to-end verification
npm run test:e2e
```

## Contributing

Contributions are welcome under a strict clean-room policy. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

Released under the [MIT License](LICENSE).
