<img src="assets/logo.png" width="72" height="72" alt="Scammer logo">

# Scammer

[![License: MIT](https://img.shields.io/badge/License-MIT-181A19.svg)](LICENSE)
[![Release v1.4.0](https://img.shields.io/github/v/release/tamaraw01/scammer?color=B82218)](https://github.com/tamaraw01/scammer/releases/latest)
[![Web PWA](https://img.shields.io/badge/Web_PWA-tamaraw01.github.io-0D5E0A)](https://tamaraw01.github.io/scammer/)

**Free, offline, open-source document scanner & CamScanner alternative without watermarks, accounts, or ads.**

Scammer runs 100% locally on your device using a zero-dependency Rust core (`crates/scammer-core`). Use it directly in any desktop, Android, or iOS browser via WebAssembly (installable PWA), install the native Android APK (**3.9 MB** ARM64 via Tauri v2), or sideload the unsigned iOS IPA. Every edge detection pass, perspective warp, shadow removal filter, canvas annotation, and PDF build runs offline on your hardware.

## Use & Install

- **Web App & Offline PWA (Desktop, Android, iPhone/iPad):** Open [https://tamaraw01.github.io/scammer/](https://tamaraw01.github.io/scammer/). On iOS Safari, tap **Share -> Add to Home Screen** to install the offline PWA.
- **Android APK (`v1.4.0`, 3.9 MB ARM64):** [Download scammer-android-arm64.apk](https://github.com/tamaraw01/scammer/releases/download/v1.4.0/scammer-android-arm64.apk) or open [GitHub Releases](https://github.com/tamaraw01/scammer/releases/latest)
- **iOS IPA (`v1.4.0`, unsigned ARM64):** [Download scammer-ios-unsigned.ipa](https://github.com/tamaraw01/scammer/releases/download/v1.4.0/scammer-ios-unsigned.ipa) for sideloading via AltStore, SideStore, or Sideloadly.
- **Auto-Updates:** Track releases in [Obtainium](https://github.com/ImranR98/Obtainium) using `https://github.com/tamaraw01/scammer`; the native app also checks GitHub Releases silently on startup and displays an update banner when a newer tag is available.

## Scammer vs Typical Cloud Scanners

| Feature | Scammer | Typical Free Cloud Scanners |
| --- | --- | --- |
| Watermark on exported PDF | None (optional user watermark available) | Locked behind paid tiers |
| Server / cloud uploads | Never, 100% local in Rust | Files uploaded to cloud servers |
| Accounts & ads | No login, no ads | Account prompts and ads |
| Android APK size | 3.9 MB (`scammer-android-arm64.apk`) | Often 40 MB to 150 MB+ |
| Source code & license | MIT open source | Closed source |

## Capabilities

- **4-Corner Edge Detection & Perspective Warp:** Automatic Sobel gradient boundary detection (`scammer_core::geometry`) with draggable 44px touch targets, keyboard arrow-key nudging, magnifier loupe, 3x3 homography + bilinear resampling, and 2-page book spread splitting.
- **9 Document Filters (`scammer_core::filters`):** `Original`, `Smart HD`, `Enhance`, `Brighten`, `Deshadow`, `Grayscale`, `B&W`, `Ink Save`, and `Sharpen`, using per-channel separable morphological closing (`Dilate -> Erode` via `O(N)` monotonic deque) illumination normalization to remove sharp paper/hand shadows without halos, plus an in-place 2-row unsharp mask.
- **Full-Screen Scanner Viewfinder & Live Annotations:** Edge-to-edge camera viewfinder with framing guides and optional torch toggle, plus live-preview ink strokes, solid redaction blocks, and inline multi-line canvas text notes.
- **Unified Multi-Format Export (`scammer_core::pdf` + Local Packagers):** Single export button supporting `%PDF-1.4` (`DCTDecode`, A4 / Letter / Auto-fit page sizing, margins), JPEG, PNG, and WebP, with single-page, multi-page ZIP archive, or stitched long-image output plus quality and custom text watermark controls.
- **Multi-Document History & Android Ergonomics:** Global English UI, WCAG AA contrast Light and Dark themes, multi-document IndexedDB `History` persistence, Android hardware Back navigation (`popstate` layer stack), Android 15 safe-area insets, and silent background GitHub Releases APK update checks.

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
