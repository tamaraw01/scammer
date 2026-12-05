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
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        width: 1200px;
        height: 630px;
        background: #F2E7D5;
        color: #181A19;
        font-family: 'Plus Jakarta Sans', 'Ubuntu', 'Segoe UI', system-ui, sans-serif;
      }
      body {
        padding: 28px;
        display: flex;
      }
      .frame {
        position: relative;
        width: 100%;
        height: 100%;
        background: #FAF5EB;
        border: 3px solid #181A19;
        border-radius: 14px;
        box-shadow: 10px 10px 0 #181A19;
        padding: 46px 52px;
        display: grid;
        grid-template-columns: 330px 1fr;
        align-items: center;
        gap: 48px;
      }
      .mark {
        position: absolute;
        width: 26px;
        height: 26px;
        border-color: #EE3C30;
        border-style: solid;
      }
      .mark.tl { top: 14px; left: 14px; border-width: 4px 0 0 4px; }
      .mark.tr { top: 14px; right: 14px; border-width: 4px 4px 0 0; }
      .mark.bl { bottom: 14px; left: 14px; border-width: 0 0 4px 4px; }
      .mark.br { bottom: 14px; right: 14px; border-width: 0 4px 4px 0; }
      .art {
        width: 330px;
        height: 360px;
        border: 3px solid #181A19;
        border-radius: 10px;
        background-color: #EE3C30;
        background-image: radial-gradient(rgba(250, 245, 235, 0.36) 2px, transparent 2px);
        background-size: 12px 12px;
        box-shadow: 8px 8px 0 #181A19;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .art img {
        width: 244px;
        height: 244px;
        border: 3px solid #181A19;
        border-radius: 6px;
        box-shadow: 6px 6px 0 #181A19;
      }
      .copy {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .eyebrow {
        margin: 0;
        font-size: 17px;
        font-weight: 800;
        letter-spacing: 0.08em;
        color: #B82218;
      }
      .brand {
        margin: 0;
        font-size: 68px;
        font-weight: 800;
        line-height: 0.98;
        letter-spacing: -0.03em;
        color: #181A19;
      }
      .headline {
        margin: 4px 0 0;
        font-size: 36px;
        font-weight: 800;
        line-height: 1.18;
        letter-spacing: -0.02em;
        color: #181A19;
      }
      .specs {
        margin: 8px 0 0;
        padding-top: 16px;
        border-top: 2px solid #CBBDA6;
        font-size: 21px;
        font-weight: 600;
        line-height: 1.4;
        color: #47443E;
      }
      .url {
        margin: 6px 0 0;
        font-size: 18px;
        font-weight: 800;
        color: #181A19;
        letter-spacing: 0.01em;
      }
    </style>
  </head>
  <body>
    <div class="frame">
      <span class="mark tl"></span>
      <span class="mark tr"></span>
      <span class="mark bl"></span>
      <span class="mark br"></span>
      <div class="art">
        <img src="${logoUri}" alt="Logo Scammer" width="244" height="244" />
      </div>
      <div class="copy">
        <p class="eyebrow">OPEN SOURCE · RUST + WEBASSEMBLY</p>
        <h1 class="brand">Scammer</h1>
        <p class="headline">Scan Dokumen ke PDF Gratis & Offline</p>
        <p class="specs">Tanpa Watermark · Hapus Bayangan · Web & APK Android 3,9 MB · Rust</p>
        <p class="url">tamaraw01.github.io/scammer</p>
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
