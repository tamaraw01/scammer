# DESIGN.md: Scammer

## Product & Audience
- **Name:** Scammer
- **Purpose:** Local-first Web, Android, and iOS document scanner with perspective correction, 9 image enhancement filters, annotations, and unified multi-format export (PDF, JPEG, PNG, WebP, ZIP, stitched long image).
- **Audience:** Everyday desktop and mobile users scanning documents locally without cloud uploads, accounts, paywalls, or developer jargon.
- **Language:** English (`en`), minimal UI copy, icon-led workspace controls, zero em dashes, zero marketing buzzwords.

## Design Read & Dials
> Reading this as: editorial document scanner workspace for desktop and mobile users, in a Swiss Risograph Print Studio style matching the Scammer logo, dial ENERGY 3 / RHYTHM 2 / MOTION 1.

- **Dial:** `ENERGY 3 / RHYTHM 2 / MOTION 1`
- **Identity Motifs:**
  1. Vermilion halftone dot mat (`#EE3C30` + crisp Cream `#FAF5EB` dots) framing the poster dropzone artwork, echoed cleanly from `assets/logo.png`.
  2. Real-state overprint green dot (`#10CE12` bordered in `#181A19` ink) used exclusively on genuine status indicators (`#crop-status` and `#export-done-dialog`).
  3. Hard `2px` charcoal-ink structural rules and crisp solid-offset stamp shadows (`3px 3px 0` on primary CTAs, `6px 6px 0` on poster frame, dialogs, mobile drawer, and magnifier loupe).
  4. Full-viewport `#0E0F0E` scanner viewfinder for `#camera-dialog` with safe-area padding, crisp white L-bracket framing guides, optional hardware torch button, and a centered 68px circular shutter button.
- **Logo:** `assets/logo.png` / `public/logo.png` (from `Scammper-logo.jpg`) paired with bold `"Scammer"` wordmark.

## Palette Tokens (WCAG AA Verified via `contrast-check.py`)

### Light Mode (Default: Swiss Risograph Cream)
- `--bg-canvas`: `#F2E7D5` (warm print stock from logo background)
- `--bg-surface`: `#FAF5EB` (crisp cream sheet for header, panels, and active cards)
- `--bg-subtle`: `#E6D9C2` (halftone paper rail & comparison tray)
- `--bg-stage-well`: `#DDD0B8` (recessed drafting stage well framing scanned white pages)
- `--text-primary`: `#181A19` (`14.30:1` on `#F2E7D5`, `16.10:1` on `#FAF5EB`)
- `--text-secondary`: `#47443E` (`7.93:1` on `#F2E7D5`, `8.93:1` on `#FAF5EB`, `6.96:1` on `#E6D9C2`)
- `--border-ink`: `#181A19` (`14.30:1` non-text boundary contrast)
- `--border-control`: `#5E584E` (`5.76:1` on `#F2E7D5`, `6.48:1` on `#FAF5EB`)
- `--border-subtle`: `#CBBDA6`
- `--accent`: `#B82218` (print-safe vermilion ink for accessible text & primary CTAs: `#FFFFFF` on `#B82218` = `6.40:1`, `#B82218` on `#FAF5EB` = `5.89:1`, `#B82218` on `#F2E7D5` = `5.23:1`, `#B82218` on `#E6D9C2` = `4.59:1`)
- `--accent-hover`: `#961A12`
- `--accent-fg`: `#FFFFFF`
- `--brand-red`: `#EE3C30` (exact logo vermilion for graphic poster frames, halftone backdrop, and active crop polygon strokes `>= 3.22:1` non-text contrast)
- `--signal-green`: `#10CE12` (exact logo overprint dot for real live state dots only)
- `--signal-green-text`: `#0D5E0A` (`7.37:1` on `#FAF5EB`, `6.55:1` on `#F2E7D5`)
- `--danger`: `#B31E14` (`5.86:1` on `#FDEBE8`)
- `--danger-bg`: `#FDEBE8`

### Dark Mode (Carbon Press)
- `--bg-canvas`: `#141514`
- `--bg-surface`: `#1D1F1D`
- `--bg-subtle`: `#262926`
- `--bg-stage-well`: `#0D0E0D`
- `--text-primary`: `#F4ECE0` (`15.62:1` on `#141514`, `14.16:1` on `#1D1F1D`)
- `--text-secondary`: `#BEB5A5` (`9.02:1` on `#141514`, `8.17:1` on `#1D1F1D`, `7.24:1` on `#262926`)
- `--border-ink`: `#E8DEC9`
- `--border-control`: `#827B6F` (`3.96:1` non-text on `#1D1F1D`)
- `--border-subtle`: `#343734`
- `--accent`: `#FF5A4E` (`#141514` on `#FF5A4E` = `5.95:1`, `#FF5A4E` on `#1D1F1D` = `5.39:1`)
- `--accent-hover`: `#FF7A70`
- `--accent-fg`: `#141514`
- `--brand-red`: `#EE3C30`
- `--signal-green`: `#2EE630` (`9.86:1` on `#1D1F1D`)
- `--signal-green-text`: `#2EE630`
- `--danger`: `#FF8A80` (`7.41:1` on `#2E1614`)
- `--danger-bg`: `#2E1614`

## Decision Reasons (R-31)
- **Color Palette (R-01, R-29):** Warm print cream (`#F2E7D5`), charcoal ink (`#181A19`), vermilion (`#B82218` / `#EE3C30`), and overprint green (`#10CE12`) directly inherit the Scammer logo palette with strict AA text contrast.
- **Halftone Backdrop (R-07):** A radial dot pattern appears strictly behind the empty-state poster artwork to echo the world halftone map inside the logo, never across content or editing surfaces.
- **Icons (R-04):** Sharp `stroke-linecap="square"` stroke SVGs provide instant tool recognition across rotate, compare, upload, download, camera, and mode tabs so panels avoid wordy paragraphs.
- **Typography (R-06):** Bold system sans headings with `-0.025em` tracking and `tabular-nums` render instantly offline while keeping page numbers and slider values aligned.
- **Offset Shadows (R-12):** Solid `2px` ink borders with hard offset print shadows appear solely on stamped primary CTAs and elevated overlays (poster box, dialogs, mobile drawer, crop loupe).
- **3-State Layout & Zero-Redundancy Controls (R-03):** Home keeps strictly Primary CTA (`Camera`), Secondary CTA (`Choose Photos`), full-width `50px` thumb-friendly CTAs on phones, a visible topbar `Get App` button opening a compact `#install-dialog` with visually identical, description-free `.install-tile` buttons for Android (`3.4 MB`) and iPhone & iPad (`1.9 MB`) (plus an identical browser install tile when prompted), and lightweight `doc_summaries` IndexedDB `History` cards. Desktop workspace (`>= 1024px`) locks `body[data-view='workspace']` to `100dvh` (`184px` page rail with `+ Camera`/`+ Photos`, central stage canvas, `304px` inspector) with independent scrolling on `#page-rail` and `.inspector-pane`, pointer-fine studio sizing (`38px` toolbar buttons, `32px` calm page-card micro-actions, custom Risograph range sliders); tablet (`680px-1023px`) switches pages to a top filmstrip; mobile (`< 680px`) fits the workspace topbar on one single row (`< [Logo]`, `Pages (N)`, `Download`, `Theme`) above the full-width document title, keeps `>= 44x44px` tap targets everywhere, uses a horizontal swipeable filter strip so the page preview stays in view, suppresses `.rail-footer` in favor of `+ Add Page`, uses `16px` input text to avoid iOS Safari auto-zoom, runs `scammer_wasm.wasm` off-main-thread inside a Web Worker with staged caching, and shows download completion in its own modal `#export-done-dialog` (with `Stay Here` and `Back to Home` + Escape/Back handling) rather than shifting the canvas with an inline banner.
- **Unified Export Modal & Live Preview (R-03, R-25, R-27):** `#export-dialog` uses one shared setup (`Pages` defaulting to `All pages`, an optional `Page range` field (`1,3,5-8`) that narrows whichever scope is picked without changing it, `File name`, `Save location`, `Size` defaulting to `Original` with 12 paper sizes, `Orientation`, `Margin` defaulting to `0 pt` with 8 steps, always-visible `Quality` showing `Lossless` when PNG is selected, and optional `Text watermark`) paired with a live paper-sheet preview well (2-column split `>= 860px`, compact top preview `< 860px`, page stepper for multi-page/ZIP, vertical scroll for stitched long image, explicit loading/error states).
- **Motion (R-19):** Crisp press offset (`120ms ease`) reacts strictly to hover/active input and stops completely under `prefers-reduced-motion: reduce`.
- **Collapsible Web About Disclosure, Spec Strip, Comparison & FAQ (R-03, R-05, C-3):** Desktop Home keeps a single-screen Swiss poster dropzone plus a compact collapsed-by-default `<details id="about-disclosure">` bar aligned to `780px` (`About Scammer` / `Offline · Web, Android & iOS · Free` with `Show +` / `Hide -`), backed by a 1-row `.site-footer` (`footerAboutLink` auto-opens it). Expanding reveals plain everyday copy (no developer jargon), a 4-cell `.spec-strip`, 3 highlights, a concise 4-row comparison table presenting Android (`3.4 MB`) and iOS (`1.9 MB`) equally, and nested FAQ `<details>` matching JSON-LD `FAQPage`. Installed native Tauri apps (`html[data-runtime='tauri']`) and standalone PWAs (`html[data-runtime='standalone']` + `@media (display-mode: standalone)`) hide `#btn-get-app` and `.web-seo-about` completely, and `#export-dialog` provides native Save As / folder picking (`tauri-plugin-dialog` + `tauri-plugin-fs` on Android/iOS/Desktop and `showSaveFilePicker` / Web Share on supported browsers).
- **Minimal Open Graph Poster (`public/og-image.png`, R-05, R-07, R-12):** Full-bleed asymmetric `#F2E7D5` | `#EE3C30` Swiss Risograph poster holding strictly 4 words (`Scammer`, `Offline PDF Scanner.`) paired with a rotated paper scan graphic showing 4-corner `#10CE12` crop handles and shadow normalization rather than cluttered pill/spec templates.
- **Crop Edges & Corners (R-32, R-39):** Crop overlay exposes both 4 corner dots (`44x44px` hit box) and 4 full-length edge hit lines paired with angle-matched midpoint pill handles (`44x44px` touch target), perpendicular resize cursors, parallel normal-clamped sliding, and keyboard arrow nudging with the magnifier loupe. Rotated pages align stage previews, crop/split geometry, annotations, status dimensions, and lazy History thumbnails cleanly while keeping icon/WASM footprints minimal.
