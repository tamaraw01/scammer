import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

function stripWebAssetsForNativeTauri(): Plugin {
  return {
    name: 'strip-web-assets-for-native-tauri',
    closeBundle() {
      if (!process.env.TAURI_ENV_PLATFORM) return;
      const distDir = resolve(process.cwd(), 'dist');
      for (const rel of [
        '404.html',
        'og-image.png',
        'robots.txt',
        'sitemap.xml',
        'sw.js',
        'manifest.webmanifest',
        'icons',
        'wasm',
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
  plugins: [stripWebAssetsForNativeTauri()],
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
