import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(import.meta.dirname, '..');
const LOGO_PATH = path.join(ROOT, 'public', 'logo.png');
const OUT_PATH = path.join(ROOT, 'public', 'og-image.png');

async function generate() {
  const logoBytes = await fs.readFile(LOGO_PATH);
  const logoUri = `data:image/png;base64,${logoBytes.toString('base64')}`;

  const html = `<!doctype html>
<html lang="id">
  <head>
    <meta charset="UTF-8" />
    <style>
      * {
        box-sizing: border-box;
      }

      html,
      body {
        margin: 0;
        padding: 0;
        width: 1200px;
        height: 630px;
        overflow: hidden;
        background: #F2E7D5;
        color: #181A19;
        font-family: 'Ubuntu', 'Noto Sans', 'Liberation Sans', sans-serif;
      }

      .poster {
        width: 1200px;
        height: 630px;
        display: grid;
        grid-template-columns: 720px 480px;
      }

      .left-panel {
        background: #F2E7D5;
        padding: 64px 72px 72px;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        border-right: 4px solid #181A19;
      }

      .brand-mark {
        display: block;
        width: 68px;
        height: 68px;
        border: 2px solid #181A19;
        border-radius: 4px;
      }

      .title-lockup {
        display: flex;
        flex-direction: column;
        gap: 20px;
      }

      .title {
        margin: 0;
        font-size: 112px;
        font-weight: 700;
        line-height: 0.94;
        letter-spacing: -0.045em;
        color: #181A19;
      }

      .subtitle {
        margin: 0;
        font-size: 34px;
        font-weight: 500;
        line-height: 1.2;
        letter-spacing: -0.015em;
        color: #47443E;
      }

      .right-panel {
        position: relative;
        background-color: #EE3C30;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
      }

      /* Subtle halftone dot band echoing public/logo.png along outer corners */
      .halftone-edge {
        position: absolute;
        inset: 0;
        background-image: radial-gradient(rgba(242, 231, 213, 0.34) 2px, transparent 2px);
        background-size: 14px 14px;
        mask-image: linear-gradient(135deg, transparent 36%, rgba(0, 0, 0, 0.9) 100%);
        -webkit-mask-image: linear-gradient(135deg, transparent 36%, rgba(0, 0, 0, 0.9) 100%);
      }

      .art-stage {
        position: relative;
        width: 310px;
        height: 400px;
      }

      .scan-sheet {
        position: absolute;
        left: 21px;
        top: 22px;
        width: 268px;
        height: 356px;
        transform: rotate(-3deg);
        transform-origin: center center;
        border: 3px solid #181A19;
        border-radius: 4px;
        box-shadow: 12px 12px 0 #181A19;
        overflow: hidden;
        background: #FFFFFF;
      }

      .sheet-clean {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        height: 52%;
        background: #FFFFFF;
        padding: 28px 24px 0;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }

      .sheet-shaded {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 48%;
        background: #D5CCB9;
        padding: 22px 24px 0;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }

      .bar-header {
        width: 62%;
        height: 16px;
        background: #181A19;
        margin-bottom: 8px;
      }

      .bar-line {
        height: 9px;
        background: #181A19;
      }

      .bar-muted {
        background: #5E584E;
      }

      .bar-accent {
        width: 44%;
        height: 10px;
        background: #B82218;
      }

      .scan-beam {
        position: absolute;
        left: 0;
        right: 0;
        top: 52%;
        height: 7px;
        transform: translateY(-50%);
        background: #10CE12;
        border-top: 2px solid #181A19;
        border-bottom: 2px solid #181A19;
        z-index: 2;
      }

      .crop-overlay {
        position: absolute;
        inset: 0;
        width: 310px;
        height: 400px;
        overflow: visible;
        pointer-events: none;
        z-index: 3;
      }
    </style>
  </head>
  <body>
    <div class="poster">
      <div class="left-panel">
        <img class="brand-mark" src="${logoUri}" alt="Logo Scammer" width="68" height="68" />
        <div class="title-lockup">
          <h1 class="title">Scammer</h1>
          <p class="subtitle">Pemindai PDF Offline.</p>
        </div>
      </div>

      <div class="right-panel">
        <div class="halftone-edge"></div>
        <div class="art-stage">
          <div class="scan-sheet">
            <div class="sheet-clean">
              <div class="bar-header"></div>
              <div class="bar-line" style="width: 100%"></div>
              <div class="bar-line" style="width: 88%"></div>
              <div class="bar-line" style="width: 94%"></div>
              <div class="bar-accent"></div>
            </div>
            <div class="scan-beam"></div>
            <div class="sheet-shaded">
              <div class="bar-line bar-muted" style="width: 96%"></div>
              <div class="bar-line bar-muted" style="width: 78%"></div>
              <div class="bar-line bar-muted" style="width: 90%"></div>
              <div class="bar-line bar-muted" style="width: 56%"></div>
            </div>
          </div>

          <svg class="crop-overlay" viewBox="0 0 310 400" fill="none">
            <polygon
              points="12,29 280,15 298,371 31,385"
              stroke="#181A19"
              stroke-width="2.5"
              stroke-dasharray="7 5"
            />
            <rect x="4" y="21" width="16" height="16" fill="#10CE12" stroke="#181A19" stroke-width="3" />
            <rect x="272" y="7" width="16" height="16" fill="#10CE12" stroke="#181A19" stroke-width="3" />
            <rect x="290" y="363" width="16" height="16" fill="#10CE12" stroke="#181A19" stroke-width="3" />
            <rect x="23" y="377" width="16" height="16" fill="#10CE12" stroke="#181A19" stroke-width="3" />
          </svg>
        </div>
      </div>
    </div>
  </body>
</html>`;

  const browser = await chromium.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
    await page.setContent(html, { waitUntil: 'load' });
    await page.screenshot({ path: OUT_PATH });
    const stat = await fs.stat(OUT_PATH);
    console.log(`Generated ${OUT_PATH} (${stat.size} bytes)`);
  } finally {
    await browser.close();
  }
}

generate().catch((err) => {
  console.error(err);
  process.exit(1);
});
