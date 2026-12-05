<img src="assets/logo.png" width="72" height="72" alt="Scammer logo">

# Scammer

Local-first document scanner powered by a zero-dependency Rust core (`crates/scammer-core`). Runs directly in your browser via WebAssembly (PWA) and on Android via Tauri v2 with native ARM64 Rust execution. Every edge detection pass, perspective warp, image filter, annotation, and export (PDF, JPEG, PNG, WebP, ZIP, or stitched long image) runs offline on your device without server uploads, accounts, paywalls, or ads.

## Use Now

- **Web App (Desktop & Mobile PWA):** [https://tamaraw01.github.io/scammer/](https://tamaraw01.github.io/scammer/) (works offline once loaded and can be installed to your home screen)
- **Android APK Download:** [GitHub Releases](https://github.com/tamaraw01/scammer/releases/latest) (download `scammer-android-arm64.apk`, or track updates automatically with [Obtainium](https://github.com/ImranR98/Obtainium))

## Capabilities

- **4-Corner Edge Detection & Perspective Warp:** Automatic Sobel gradient boundary detection (`scammer_core::geometry`) with draggable 44px touch targets, keyboard arrow-key nudging, magnifier loupe, 3x3 homography + bilinear resampling, and 2-page book spread splitting.
- **9 Document Filters (`scammer_core::filters`):** `Asli`, `Smart HD`, `Magic Enhance`, `Cerahkan`, `Hapus Bayangan`, `Abu-Abu`, `Hitam & Putih`, `Hemat Tinta`, and `Tajamkan`, using a `u32` integral image and an in-place 2-row unsharp mask to keep RAM usage low on mobile devices.
- **Annotations & Redaction:** Draw ink signatures, solid redaction blocks, or custom text notes on the document canvas with undo and per-item deletion.
- **Unified Multi-Format Export (`scammer_core::pdf` + Local Packagers):** Single export button supporting `%PDF-1.4` (`DCTDecode`, A4 / Letter / Auto-fit page sizing, margins), JPEG, PNG, and WebP, with single-page, multi-page ZIP archive, or stitched long-image output plus quality and custom text watermark controls.
- **Accessible, Offline-First & Built-In Update Check:** Indonesian UI, WCAG AA contrast-checked Light and Dark themes, responsive desktop/tablet/mobile drawer layout, keyboard navigation, local IndexedDB persistence, and non-blocking GitHub Releases update checks on launch.

## Architecture

| Component | Path | Purpose |
| --- | --- | --- |
| Rust Core | `crates/scammer-core` | Pure-Rust geometry, perspective warp, 9 filters, and PDF 1.4 binary writer |
| WebAssembly Bridge | `crates/scammer-wasm` | Compact `cdylib` (`wasm32-unknown-unknown`) compiled to `public/wasm/scammer_wasm.wasm` |
| Web UI & Engine Switcher | `src/` | TypeScript + HTML5 Canvas frontend selecting `rust-native`, `rust-wasm`, or `ts-fallback` |
| Android & Desktop Shell | `src-tauri/` | Tauri v2 wrapper exposing `scammer-core` natively over IPC (`rust-native`) |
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
