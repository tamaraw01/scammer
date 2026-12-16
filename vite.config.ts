import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

function prepareWebAssets(): Plugin {
  return {
    name: 'prepare-web-assets',
    apply: 'build',
    closeBundle() {
      const distDir = resolve(process.cwd(), 'dist');
      const pdfFiles = ['pdfjs/LICENSE'];
      cpSync('node_modules/pdfjs-dist/LICENSE', resolve(distDir, 'pdfjs/LICENSE'));
      for (const dir of ['cmaps', 'standard_fonts', 'iccs', 'wasm']) {
        const dest = resolve(distDir, 'pdfjs', dir);
        cpSync(`node_modules/pdfjs-dist/${dir}`, dest, {
          recursive: true,
          // Only the PDF scripting sandbox uses QuickJS. Scammer renders static pages.
          filter: path => !path.endsWith('quickjs-eval.js') && !path.endsWith('quickjs-eval.wasm'),
        });
        pdfFiles.push(...readdirSync(dest).sort().map(name => `pdfjs/${dir}/${name}`));
      }
      if (!process.env.TAURI_ENV_PLATFORM) {
        const files = [
          ...pdfFiles,
          'index.html', 'logo.png', 'manifest.webmanifest', 'wasm/scammer_wasm.wasm',
          'icons/icon-192.png', 'icons/icon-512.png',
          ...readdirSync(resolve(distDir, 'assets')).sort().map(name => `assets/${name}`),
        ];
        const manifest = JSON.stringify(Object.fromEntries(files.map(file => {
          const digest = createHash('sha256').update(readFileSync(resolve(distDir, file))).digest('base64');
          return [file, `sha256-${digest}`];
        })));
        const worker = readFileSync(resolve(distDir, 'sw.js'), 'utf8').replace('__PRECACHE__', manifest);
        const revision = createHash('sha256').update(worker).digest('hex');
        writeFileSync(resolve(distDir, 'sw.js'), worker.replace('__REVISION__', revision));
        return;
      }
      for (const rel of [
        '404.html',
        'og-image.png',
        'robots.txt',
        'sitemap.xml',
        'sw.js',
        'manifest.webmanifest',
        'icons',
      ]) {
        const target = resolve(distDir, rel);
        if (existsSync(target)) {
          rmSync(target, { recursive: true, force: true });
        }
      }
    },
  };
}

export default defineConfig({
  base: process.env.VITE_BASE ?? './',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [prepareWebAssets()],
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
