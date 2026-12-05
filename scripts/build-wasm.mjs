import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const WASM_SRC = path.join(ROOT, 'target', 'wasm32-unknown-unknown', 'release', 'scammer_wasm.wasm');
const WASM_OUT_DIR = path.join(ROOT, 'public', 'wasm');
const WASM_OUT = path.join(WASM_OUT_DIR, 'scammer_wasm.wasm');

execFileSync(
  'cargo',
  ['build', '--release', '--target', 'wasm32-unknown-unknown', '-p', 'scammer-wasm'],
  { cwd: ROOT, stdio: 'inherit' }
);

fs.mkdirSync(WASM_OUT_DIR, { recursive: true });
fs.copyFileSync(WASM_SRC, WASM_OUT);

const stat = fs.statSync(WASM_OUT);
const kb = (stat.size / 1024).toFixed(1);
console.log(`Built WASM module: ${path.relative(ROOT, WASM_OUT)} (${kb} KiB)`);
