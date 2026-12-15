<img src="assets/logo.png" width="72" height="72" alt="Scammer logo">

# Scammer

[![Release v1.7.0](https://img.shields.io/github/v/release/tamaraw01/scammer?color=B82218)](https://github.com/tamaraw01/scammer/releases/latest)
[![Web App](https://img.shields.io/badge/Web_App-tamaraw01.github.io-0D5E0A)](https://tamaraw01.github.io/scammer/)
[![Android APK](https://img.shields.io/badge/Android_APK-ARM64-181A19)](https://github.com/tamaraw01/scammer/releases/latest/download/scammer-android-arm64.apk)
[![License: MIT](https://img.shields.io/badge/License-MIT-181A19.svg)](LICENSE)

**Free, offline, open-source document scanner for Web, Android, and iPhone/iPad. An open CamScanner alternative with no watermarks, no accounts, and no ads.**

Scammer turns photos and PDFs of receipts, IDs, contracts, or book pages into clean PDF, JPEG, PNG, WebP, ZIP, or stitched long-image files directly on your device using Rust and WebAssembly. Everything stays local and works offline. Imported PDF pages become images, so text is not selectable after export. Unlock password-protected PDFs before importing.

![Scammer: offline PDF document scanner with corner crop guides and shadow removal](public/og-image.png)

## Install or use in a browser

[Open Scammer](https://tamaraw01.github.io/scammer/) and select **Get App** for instructions on your device.

- **iPhone and iPad:** In Safari, tap **Share**, then **Add to Home Screen**. Turn on **Open as Web App** if available and tap **Add**.
- **Android:** [Download the signed ARM64 APK](https://github.com/tamaraw01/scammer/releases/latest/download/scammer-android-arm64.apk) or choose **Install app** or **Add to Home Screen** in a supporting browser.
- **Windows, macOS and Linux:** Use the browser's install option if available. In Safari on Mac, look for **File > Add to Dock**. Otherwise, keep using the browser tab.

For offline use, open Scammer online in the browser or from the installed icon and let it finish loading. Browser updates take effect after you close all Scammer windows and tabs and reopen the app. Clearing site data removes offline files and local scan history. Export important scans first.

**Advanced iOS builds:** The unsigned IPA in [GitHub Releases](https://github.com/tamaraw01/scammer/releases/latest) requires separate signing. You cannot install it directly from Safari.

## Save a scan to Photos on iPhone or iPad

1. Open Scammer from the Home Screen. Tap **Download** and choose PNG or JPEG.
2. Select one page or **Stitch into 1 long image**. Scammer packs multiple separate images into a ZIP file.
3. Under **Save location**, select **Photos / Share**. Tap **Prepare PNG** or **Prepare JPEG**.
4. Tap **Open Share Sheet**, then choose **Save Image**. Check Photos to confirm.

If you close the share sheet, tap **Open Share Sheet** again or **Download Instead** for Files. If sharing isn't available, use the regular download.

## Scammer vs Typical Cloud Scanners

| Feature | Scammer | Typical Cloud Scanners |
| --- | --- | --- |
| Watermark on saved files | None (optional yours) | Locked behind paid plans |
| File privacy | Stays on your device, works offline | Uploaded to external servers |
| Accounts & ads | No sign-in, no ads | Sign-in prompts and ads |
| Cost & transparency | Free & open MIT license | Subscriptions, closed source |

## Key Features

- **Corner & Edge Crop + 90-Degree Rotation:** Detects paper edges automatically, lets you drag either individual corner points or entire edge lines with a zoom loupe and keyboard arrows, keeps crops, book splits, and annotations aligned across 90-degree rotations, and splits two-page open books (`Split 2`).
- **9 Document Filters:** Switch between `Original`, `Smart HD`, `Enhance`, `Brighten`, `Deshadow`, `Grayscale`, `B&W`, `Ink Save`, and `Sharpen` to clear hand shadows and sharpen text, plus fine brightness, contrast, and sharpness sliders.
- **Built-In Camera & Markup:** Capture pages in a full-screen camera view with framing guides and flash toggle, then add solid redactions, draw ink signatures, or place draggable multi-line text notes directly on the page.
- **One Export Setup with Live Preview:** Preview the page on its sheet before saving, then export PDF, JPEG, PNG, WebP, ZIP, or one stitched long image from the same 12 paper sizes, orientation, 0–72 pt margin, quality, and optional watermark controls. Defaults are Original size, 0 pt margin, and All pages. Pick `Page range…` in the Pages menu and an input appears for typing `1,3,5-8`; the preview follows that selection.
- **Local History & Light/Dark Themes:** Stores recent documents locally in IndexedDB with lightweight home thumbnails, accessible high-contrast Light and Dark themes, and GitHub release alerts in native apps.

## Frequently Asked Questions

- **Are my scans uploaded anywhere?** No. Processing runs locally in Rust/WASM or natively on your device and works offline.
- **Are there watermarks or page limits?** No. You can scan and export unlimited pages for free with no watermark added unless you enable your own.
- **Why is the app so small compared to other scanners?** Scammer bundles only the Rust scanner engine and interface without ads, trackers, or sign-in bloat.

## Architecture

| Component | Path | Purpose |
| --- | --- | --- |
| Rust Core | `crates/scammer-core` | Pure-Rust geometry, perspective warp, 9 filters, and PDF 1.4 binary writer |
| WebAssembly Bridge | `crates/scammer-wasm` | Compact `cdylib` (`wasm32-unknown-unknown`) compiled to `public/wasm/scammer_wasm.wasm` |
| Web UI & Engine Switcher | `src/` | TypeScript + HTML5 Canvas frontend selecting `rust-native`, `rust-wasm` (module worker), or `ts-fallback` |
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

## Contributing, Security & License

- Contribution rules & local checks: [CONTRIBUTING.md](CONTRIBUTING.md)
- Community expectations: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- Vulnerability reporting: [SECURITY.md](SECURITY.md)
- Released under the [MIT License](LICENSE).
