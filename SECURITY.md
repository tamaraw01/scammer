# Security Policy

## Privacy Architecture

Scammer processes documents locally inside your browser (Rust compiled to WebAssembly) or directly on your device (Rust native inside Android, iOS, and desktop apps). Scans are never uploaded to external servers, and the app does not include accounts, telemetry, or third-party tracking scripts.

## Supported Versions

Only the latest release line receives security fixes:

| Version | Supported |
| --- | --- |
| 1.5.x | Yes |
| < 1.5.0 | No |

## Reporting a Vulnerability

Do not open public GitHub issues for unpatched security vulnerabilities.

Instead, submit a private report via [GitHub Security Advisories](https://github.com/tamaraw01/scammer/security/advisories/new) with:

- A short summary of the issue and affected component (`crates/scammer-core`, `crates/scammer-wasm`, `src-tauri`, `src/`, or `.github/`).
- Steps to reproduce or a minimal proof of concept.
- Affected environment (Web/PWA browser, Android APK, iOS IPA, or Desktop).
