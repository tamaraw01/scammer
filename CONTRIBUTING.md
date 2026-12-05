# Contributing to Scammer

Thank you for helping improve Scammer.

## Clean-Room Policy

- All code and assets in this repository must be original work or compatibly licensed open-source software (MIT compatible).
- Never commit proprietary binaries, disassembled code, decompiler databases, proprietary model weights, or signing keystores.

## Local Development Workflow

1. Add the WebAssembly target once:
   ```bash
   rustup target add wasm32-unknown-unknown
   ```
2. Install JavaScript tooling:
   ```bash
   npm install
   ```
3. Make changes in `crates/scammer-core`, `crates/scammer-wasm`, `src-tauri`, or `src`.
4. Before submitting a pull request, verify every layer passes:
   ```bash
   cargo test --workspace
   npm run build
   npm test
   npm run test:e2e
   ```

## UI & Accessibility Guidelines

- Keep all contrast ratios at or above WCAG AA (`4.5:1` normal text, `3:1` large text) in both Light and Dark themes.
- Ensure every interactive element works via keyboard (`Tab`, `Shift+Tab`, arrows, `Escape`) and maintains `>=44px` tap targets on mobile viewports.
- Avoid blocking third-party network scripts so offline PWA mode stays fast and private.
