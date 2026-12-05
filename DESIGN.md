# DESIGN.md: Scammer

## Product & Audience
- **Name:** Scammer
- **Purpose:** Local-first browser and Android document scanner with perspective correction, 9 image enhancement filters, annotations, and multi-page PDF export.
- **Audience:** Desktop and mobile users who want fast, private document scanning in the browser without cloud uploads, accounts, paywalls, or forced brand watermarks.
- **Language:** Indonesian (`id`), natural technical wording, zero em dashes, zero marketing buzzwords.

## Design Read & Dials
> Reading this as: local-first document scanner workspace for desktop and mobile users, in a Warm Paper Studio archival drafting style, dial ENERGY 2 / RHYTHM 2 / MOTION 1.

- **Dial:** `ENERGY 2 / RHYTHM 2 / MOTION 1`
- **Identity Motif:** Archival drafting corner registration marks (`[ ]`) on the dropzone frame, active page thumbnail indicator, and interactive 4-point perspective handles.
- **Logo:** Existing `assets/icon.svg` (copied to `public/icon.svg`) paired with `"Scammer"` wordmark.

## Palette Tokens (WCAG AA Verified via `contrast-check.py`)

### Light Mode (Default: Warm Paper Studio)
- `--bg-canvas`: `#F6F4EF` (warm archival paper surface; reduces harsh glare while framing scanned white documents)
- `--bg-surface`: `#FFFFFF` (active sheet, top bar, inspector panel)
- `--bg-subtle`: `#ECE8DF` (secondary drafting rail, comparison well)
- `--text-primary`: `#181A1B` (`15.89:1` on `#F6F4EF`, `17.46:1` on `#FFFFFF`, `14.28:1` on `#ECE8DF`)
- `--text-secondary`: `#4B5257` (`7.23:1` on `#F6F4EF`, `7.94:1` on `#FFFFFF`, `6.50:1` on `#ECE8DF`)
- `--border-control`: `#737A80` (`>=3.96:1` non-text boundary contrast on paper and white surfaces)
- `--border-subtle`: `#D6D1C7`
- `--accent`: `#0D6A62` (focused archival teal; `5.87:1` on `#F6F4EF`, `5.28:1` on `#ECE8DF`, `#FFFFFF` on `#0D6A62` = `6.45:1`)
- `--accent-hover`: `#09524C`
- `--accent-fg`: `#FFFFFF`
- `--danger`: `#B91C1C` (`6.47:1` on `#FFFFFF`, `5.91:1` on `#FEF2F2`)
- `--danger-bg`: `#FEF2F2`

### Dark Mode (Preserves Document Contrast)
- `--bg-canvas`: `#121415`
- `--bg-surface`: `#1B1F21`
- `--bg-subtle`: `#242A2D`
- `--text-primary`: `#F3F4F6` (`16.79:1` on `#121415`, `15.09:1` on `#1B1F21`, `13.21:1` on `#242A2D`)
- `--text-secondary`: `#B8C0C6` (`10.02:1` on `#121415`, `9.01:1` on `#1B1F21`, `7.89:1` on `#242A2D`)
- `--border-control`: `#7E8890` (`4.60:1` on `#1B1F21`, `5.11:1` on `#121415`)
- `--border-subtle`: `#31383D`
- `--accent`: `#2DD4BF` (`9.93:1` on `#121415`, `8.92:1` on `#1B1F21`, `7.81:1` on `#242A2D`; `#072B28` on `#2DD4BF` = `8.14:1`)
- `--accent-hover`: `#5EEAD4` (`#072B28` on `#5EEAD4` = `10.25:1`)
- `--accent-fg`: `#072B28`
- `--danger`: `#FCA5A5` (`8.75:1` on `#1B1F21`, `9.11:1` on `#2B1416`)
- `--danger-bg`: `#2B1416`
- `--danger-btn`: `#B91C1C` (`#FFFFFF` on `#B91C1C` = `6.47:1`)

## Typography & Layout Reasons (R-31)
- **Typography:** System sans stack (`'Plus Jakarta Sans', 'Ubuntu', 'Segoe UI', system-ui, sans-serif`) with `font-variant-numeric: tabular-nums` for page indices, dimensions, and slider values; zero blocking external font requests for instant offline launch.
- **Layout:** Asymmetric 3-pane studio on desktop (`184px` page rail, flexible stage canvas, `320px` contextual tool inspector) so the active document canvas stays the single focal point, collapsing to a horizontal filmstrip on tablet (`680px–1023px`) and a stacked canvas + slide-over drawer on mobile (`<680px`).
- **Radius & Shadow:** Sharp drafting radii (`4px` badges/tags, `8px` buttons/controls, `12px` frames/dialogs) and flat surfaces; shadow is reserved strictly for modals and the crop magnifier loupe.
- **Motion:** Functional hover/focus transitions (`140ms ease`) only, disabled under `prefers-reduced-motion: reduce`.
