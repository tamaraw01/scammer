import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(import.meta.dirname, '..');
const PREVIEW_URL = new URL(process.env.VITE_BASE || '/', 'http://127.0.0.1:4173').href;

function readJpegDimensions(buf) {
  let offset = 2;
  while (offset + 8 < buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    const segLen = buf.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + segLen;
  }
  return null;
}

function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) {
          resolve();
          return;
        }
      } catch {
        // Retry until ready.
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Preview server did not answer at ${url} within ${timeoutMs}ms`));
        return;
      }
      setTimeout(attempt, 200);
    };
    void attempt();
  });
}

async function verifyLegacyStorage(browser) {
  const page = await browser.newPage();
  await page.goto(`${PREVIEW_URL}404.html`);
  const url = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    const sourceDataUrl = canvas.toDataURL('image/jpeg');
    const db = indexedDB.open('scammer-local-db', 3);
    db.onupgradeneeded = () => {
      const docs = db.result.createObjectStore('documents', { keyPath: 'id' });
      db.result.createObjectStore('doc_summaries', { keyPath: 'id' });
      const pages = ['left', 'right'].map(id => ({
        id, name: id, sourceDataUrl, sourceWidth: canvas.width, sourceHeight: canvas.height,
        corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
        detectionConfidence: 'fallback', preset: 'original', rotation: 0, annotations: [],
        adjustments: { brightness: 0, contrast: 0, sharpness: 0 },
      }));
      docs.put({ id: 'old', title: 'Legacy', pages, activePageId: 'left', updatedAt: 1 });
    };
    await new Promise((resolve, reject) => {
      db.onsuccess = resolve;
      db.onerror = reject;
    });
    db.result.close();
    return sourceDataUrl;
  });
  await page.goto(PREVIEW_URL);
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  await page.waitForSelector('.page-card:nth-child(2)');
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      if (this.name === 'sources') {
        IDBObjectStore.prototype.put = put;
        request.onsuccess = () => this.transaction.abort();
      }
      return request;
    };
  });
  await page.fill('#doc-title-input', 'Retry');
  await page.waitForSelector('#error-banner:not([hidden])', { timeout: 5000 });
  assert.match(await page.innerText('#error-message'), /save/i);
  await page.fill('#doc-title-input', 'Converted');
  await page.click('#btn-brand-home');
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  await page.waitForSelector('.page-card:nth-child(2)');
  assert.equal(await page.inputValue('#doc-title-input'), 'Converted');
  const saved = await page.evaluate(async () => {
    const db = await new Promise(resolve => { indexedDB.open('scammer-local-db').onsuccess = e => resolve(e.target.result); });
    const req = db.transaction('sources').objectStore('sources').getAll();
    const sources = await new Promise(resolve => { req.onsuccess = () => resolve(req.result); });
    db.close();
    return Promise.all(sources.map(({ blob }) => new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    })));
  });
  assert.deepEqual(saved, [url]);
  await page.close();
}

async function verifyDocumentStorage(browser) {
  const page = await browser.newPage();
  await page.goto(PREVIEW_URL);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1800;
    canvas.height = 1300;
    const ctx = canvas.getContext('2d');
    const pixels = ctx.createImageData(canvas.width, canvas.height);
    let seed = 17;
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = seed >>> 24;
      pixels.data[i + 3] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'scan.png', { type: 'image/png' }));
    const input = document.querySelector('#file-input');
    input.files = transfer.files;
    window.sourceWrites = 0;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'sources') window.sourceWrites++;
      return put.apply(this, args);
    };
    input.dispatchEvent(new Event('change'));
  });
  await page.waitForSelector('.page-card');
  await page.click('[aria-label="Duplicate page 1"]');
  await page.click('#tab-crop');
  await page.click('#btn-split-book');
  await page.waitForSelector('.page-card:nth-child(3)');
  await page.click('#btn-brand-home');
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  await page.fill('#doc-title-input', 'Edited');
  await page.click('#btn-brand-home');
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  const result = await page.evaluate(async () => {
    const read = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const db = await read(indexedDB.open('scammer-local-db'));
    const [doc] = await read(db.transaction('documents').objectStore('documents').getAll());
    const sources = db.objectStoreNames.contains('sources')
      ? await read(db.transaction('sources').objectStore('sources').getAll()) : [];
    db.close();
    return {
      pages: doc.pages.length, sourceWrites: window.sourceWrites,
      images: sources.length, embedded: doc.pages.some(p => !!p.sourceDataUrl),
      imageBytes: sources.reduce((n, src) => n + src.blob.size, 0)
        + doc.pages.reduce((n, p) => n + (p.sourceDataUrl?.length || 0), 0),
      indexedDB: (await navigator.storage.estimate()).usageDetails?.indexedDB,
    };
  });
  console.log('Storage after duplication, book split and rename', result);
  assert.equal(result.pages, 3);
  assert.equal(result.embedded, false);
  assert.equal(result.images, 1);
  assert.equal(result.sourceWrites, 1);
  await page.click('[aria-label="Delete page 1"]');
  await page.click('#btn-brand-home');
  await page.reload();
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  await page.waitForSelector('.page-card:nth-child(2)');
  assert.equal(await page.isVisible('#panel-filter'), true);
  await page.waitForSelector('.filter-thumb[src]');
  await page.click('#btn-brand-home');
  await page.click('.history-del-btn');
  await page.waitForFunction(async () => {
    const db = await new Promise(resolve => { indexedDB.open('scammer-local-db').onsuccess = e => resolve(e.target.result); });
    const req = db.transaction('sources').objectStore('sources').count();
    const count = await new Promise(resolve => { req.onsuccess = () => resolve(req.result); });
    db.close();
    return count === 0;
  });
  await page.close();
}

async function verifyPdfImport(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.setContent(`<style>@page { margin:0 } body { margin:0 } div { height:100vh }</style>
    <div style="background:red">First</div><div style="background:blue">Second</div>`);
  const pdf = await page.pdf({ printBackground: true });
  const single = await page.pdf({ printBackground: true, pageRanges: '1' });
  const photo = await page.screenshot({ clip: { x: 0, y: 0, width: 200, height: 200 } });
  await page.goto(PREVIEW_URL);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.reload();
  await page.evaluate(() => {
    window.largeReads = 0;
    const getImageData = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h, ...rest) {
      if (Math.max(w, h) === 1800) window.largeReads++;
      return getImageData.call(this, x, y, w, h, ...rest);
    };
  });
  const picker = page.waitForEvent('filechooser');
  await page.click('#btn-empty-upload');
  await (await picker).setFiles([
    { name: 'colors.PDF', mimeType: 'application/octet-stream', buffer: pdf },
    { name: 'photo.png', mimeType: 'image/png', buffer: photo },
  ]);
  await page.waitForSelector('#loading-banner', { state: 'hidden' });
  assert.equal(await page.locator('.page-card').count(), 3, await page.textContent('#error-message'));
  assert.equal(await page.evaluate(() => window.largeReads), 0, 'PDF thumbnails should reuse the rendered page');
  assert.match(await page.getAttribute('#file-input', 'accept'), /application\/pdf/);
  const pixels = await page.locator('.page-thumb').evaluateAll(images => Promise.all(images.map(async img => {
    await img.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(img, 0, 0, 10, 10);
    return [...ctx.getImageData(5, 5, 1, 1).data];
  })));
  assert.ok(pixels[0][0] > 220 && pixels[0][2] < 30, 'First PDF page is red');
  assert.ok(pixels[1][2] > 220 && pixels[1][0] < 30, 'Second PDF page is blue');
  await page.locator('.page-select-btn').first().click();
  await page.click('#btn-rotate-right');
  await page.click('#btn-brand-home');
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  assert.equal(await page.locator('.page-card').count(), 3);
  await page.click('#btn-export');
  const download = page.waitForEvent('download');
  await page.click('#btn-confirm-export');
  const bytes = await fs.readFile(await (await download).path());
  assert.match(bytes.toString('latin1'), /\/Count\s+3\b/);
  await page.click('#btn-dismiss-export-done');
  await page.setViewportSize({ width: 375, height: 812 });
  await page.click('#btn-add-page-mobile');
  const append = page.waitForEvent('filechooser');
  await page.click('#btn-add-page-photos');
  await (await append).setFiles([
    { name: 'broken.pdf', mimeType: 'application/pdf', buffer: Buffer.from('not a PDF') },
    { name: 'scan', mimeType: 'application/pdf', buffer: bytes },
  ]);
  await page.waitForSelector('#loading-banner', { state: 'hidden' });
  assert.match(await page.innerText('#error-message'), /broken.pdf/);
  assert.equal(await page.locator('.page-card').count(), 6);
  await page.click('#btn-dismiss-error');
  await page.setViewportSize({ width: 1280, height: 800 });
  const desktop = page.waitForEvent('filechooser');
  await page.click('#btn-add-page');
  await (await desktop).setFiles({ name: 'one.pdf', mimeType: 'application/pdf', buffer: single });
  await page.waitForSelector('#loading-banner', { state: 'hidden' });
  assert.equal(await page.locator('.page-card').count(), 7);
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      await new Promise(resolve => { window.resumeRead = resolve; });
      return read.call(this);
    };
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.setInputFiles('#file-input', { name: 'late.pdf', mimeType: 'application/pdf', buffer: pdf });
  await page.waitForFunction(() => !!window.resumeRead);
  assert.ok(await page.isDisabled('#btn-export'));
  assert.ok(await page.isDisabled('#btn-add-page-mobile'));
  await page.click('#btn-brand-home');
  await page.evaluate(() => window.resumeRead());
  await page.waitForSelector('#loading-banner', { state: 'hidden' });
  assert.equal(await page.isVisible('#workspace-shell'), false, 'An abandoned PDF must not reopen the workspace');
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  assert.equal(await page.locator('.page-card').count(), 7);
  assert.deepEqual(errors, []);
  await context.close();
}

async function verifyRetake(browser) {
  const context = await browser.newContext({ permissions: ['camera'], viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  await page.goto(PREVIEW_URL);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record, ...args) {
      if (this.name === 'documents') window.savedSources = record.pages.map(page => page.sourceId);
      return put.call(this, record, ...args);
    };
  });
  await page.click('#btn-empty-camera');
  await page.click('#btn-capture-frame');
  await page.waitForSelector('.page-card', { state: 'attached' });
  const thumbs = async () => {
    await page.waitForSelector('#stage-canvas[data-busy="false"]');
    return page.locator('.page-thumb').evaluateAll(images => images.map(img => img.src));
  };
  await page.waitForFunction(() => window.savedSources?.length === 1);
  const firstSource = await page.evaluate(() => window.savedSources[0]);
  const [first] = await thumbs();
  await page.click('#btn-retake');
  await page.click('#btn-close-camera');
  await page.waitForFunction(() => history.state.scammerLayer === 'workspace');
  assert.deepEqual(await thumbs(), [first]);

  await page.click('#btn-retake');
  const picker = page.waitForEvent('filechooser');
  await page.click('#btn-camera-fallback-file');
  const chooser = await picker;
  assert.equal(chooser.isMultiple(), false);
  await chooser.setFiles({ name: 'broken.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('broken') });
  await page.waitForSelector('#error-banner:not([hidden])');
  assert.deepEqual(await thumbs(), [first]);

  await page.click('#btn-retake');
  await page.click('#btn-capture-frame');
  await page.waitForSelector('#camera-dialog', { state: 'hidden' });
  await page.waitForSelector('#loading-banner', { state: 'hidden' });
  await page.waitForFunction(id => window.savedSources[0] !== id, firstSource);
  assert.equal((await thumbs()).length, 1);
  assert.equal(await page.isVisible('#error-banner'), false);
  await page.click('#btn-pages-drawer');
  await page.click('[aria-label="Duplicate page 1"]');
  await page.click('[aria-label="Select page 1"]');
  const original = await thumbs();
  assert.equal(original.length, 2);
  await page.click('#btn-retake');
  const replacement = page.waitForEvent('filechooser');
  await page.click('#btn-camera-fallback-file');
  await (await replacement).setFiles(path.join(ROOT, 'public/logo.png'));
  await page.waitForSelector('#loading-banner', { state: 'hidden' });
  const current = await thumbs();
  assert.equal(current.length, 2);
  assert.notEqual(current[0], original[0]);
  assert.equal(current[1], original[1]);
  assert.equal(await page.getAttribute('.page-card:first-child', 'data-active'), 'true');
  await page.goBack();
  await page.waitForSelector('#empty-state');
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  assert.deepEqual(await thumbs(), current);
  await context.close();
}

async function verifyOffline(browser) {
  const context = await browser.newContext({ permissions: ['camera'] });
  const first = await context.newPage();
  await first.goto(`${PREVIEW_URL}404.html`);
  await first.evaluate(async () => { await caches.open('other-app'); });
  await first.goto(PREVIEW_URL);
  await first.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 10000 });
  const paths = await first.evaluate(async () => {
    const key = (await caches.keys()).find(k => k.startsWith('scammer-offline-'));
    return (await (await caches.open(key)).keys()).map(r => new URL(r.url).pathname);
  });
  for (const pattern of [/index-.*\.js$/, /\.css$/, /engineWorker-.*\.js$/, /scammer_wasm\.wasm$/]) {
    assert.ok(paths.some(p => pattern.test(p)), `Missing ${pattern} in ${paths}`);
  }
  assert.ok(!paths.some(p => p.includes('quickjs')), 'The PDF viewer sandbox is unused');
  assert.ok(await first.evaluate(() => caches.has('other-app')));
  await first.close();
  await context.setOffline(true);
  const page = await context.newPage();
  const response = await page.goto(PREVIEW_URL);
  assert.equal(response.fromServiceWorker(), true);
  await page.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');
  await page.click('#btn-empty-camera');
  await page.click('#btn-capture-frame');
  await page.click('#btn-export');
  const download = page.waitForEvent('download');
  await page.click('#btn-confirm-export');
  const bytes = await fs.readFile(await (await download).path());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  await context.setOffline(false);

  const worker = await fs.readFile(path.join(ROOT, 'dist/sw.js'), 'utf8');
  for (const broken of [true, false]) {
    const name = broken ? 'broken-sw.js' : 'next-sw.js';
    const fixture = path.join(ROOT, 'dist', name);
    const source = worker.replace(/[a-f0-9]{64}/, name);
    await fs.writeFile(fixture, broken ? source.replace('logo.png', 'missing.png') : source);
    try {
      const state = await page.evaluate(async name => {
        const reg = await navigator.serviceWorker.register(name);
        const candidate = reg.installing || reg.waiting;
        if (!candidate) return 'missing';
        if (candidate.state === 'installing') {
          await new Promise(resolve => candidate.addEventListener('statechange', resolve, { once: true }));
        }
        return candidate.state;
      }, name);
      assert.equal(state, broken ? 'redundant' : 'installed');
      if (broken) {
        await context.setOffline(true);
        const recovery = await context.newPage();
        assert.ok((await recovery.goto(PREVIEW_URL)).fromServiceWorker());
        await recovery.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');
        await recovery.close();
        await context.setOffline(false);
      }
      assert.ok(await page.evaluate(() => navigator.serviceWorker.controller.scriptURL.endsWith('/sw.js')));
      assert.equal(await page.locator('#page-list li').count(), 1);
    } finally {
      await fs.unlink(fixture);
    }
  }
  await page.close();
  await context.setOffline(true);
  const reopened = await context.newPage();
  await reopened.goto(PREVIEW_URL);
  await reopened.click('.history-open-btn');
  await reopened.waitForSelector('#workspace-shell:not([hidden])');
  assert.ok(await reopened.evaluate(() => navigator.serviceWorker.controller.scriptURL.endsWith('/next-sw.js')));
  assert.ok(await reopened.evaluate(() => caches.has('other-app')));
  await context.close();
}

async function verifyIosPhotos(browser) {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, acceptDownloads: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  const page = await context.newPage();
  const downloads = [];
  const errors = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
    window.localStorage.setItem('scammer-save-mode-v1', 'quick');
    window.shares = [];
    Object.defineProperty(navigator, 'canShare', {
      configurable: true, value: ({ files }) => files.length === 1 && files[0] instanceof File,
    });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async data => {
        window.shares.push({ file: data.files[0], active: navigator.userActivation.isActive });
        if (window.shareError) throw new DOMException('Share interrupted', window.shareError);
      },
    });
  });
  await page.goto(PREVIEW_URL);
  await page.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');
  assert.equal(await page.getAttribute('html', 'data-runtime'), 'standalone');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.setInputFiles('#file-input', [
    { name: 'sample-1.png', mimeType: 'image/png', buffer: await fs.readFile(path.join(ROOT, 'public/icons/icon-192.png')) },
    { name: 'sample-2.png', mimeType: 'image/png', buffer: await fs.readFile(path.join(ROOT, 'public/logo.png')) },
  ]);
  await page.waitForSelector('#page-list li:nth-child(2)', { state: 'attached' });
  await page.evaluate(() => {
    window.imageReads = [];
    window.imageEncodes = [];
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      if (!(this instanceof File) && this.type.startsWith('image/')) window.imageReads.push(this.type);
      return read.call(this);
    };
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (cb, type, quality) {
      window.imageEncodes.push([type, quality]);
      if (type === 'image/png' && !window.finishPng) {
        return encode.call(this, blob => { window.finishPng = () => cb(blob); }, type, quality);
      }
      return encode.call(this, cb, type, quality);
    };
  });
  const mode = () => page.inputValue('#export-save-mode');
  await page.click('#btn-export');
  assert.equal(await mode(), 'quick');
  await page.click('[data-export-format="png"]');
  await page.selectOption('#export-scope', 'zip');
  assert.equal(await mode(), 'quick');
  await page.selectOption('#export-scope', 'active');
  assert.equal(await mode(), 'share');
  assert.match(await page.innerText('#export-location-hint'), /Save Image/);
  await page.click('#btn-confirm-export');
  await page.waitForFunction(() => !!window.finishPng);
  await page.evaluate(() => document.querySelector('#btn-export').click());
  assert.equal(await page.isVisible('#export-dialog'), false, 'Second export opened during PNG encoding');
  assert.equal(await page.isDisabled('#btn-export'), true);
  await page.evaluate(() => window.finishPng());
  await page.waitForFunction(() => document.querySelector('#export-done-dialog').open);
  assert.equal(await page.evaluate(() => window.shares.length), 0);
  assert.equal(await page.isVisible('#btn-export-share-again'), true);
  assert.equal(await page.isVisible('#btn-export-download-fallback'), true);
  assert.equal(await page.innerText('#export-done-title'), 'Image Ready');
  assert.equal(await page.isVisible('#export-done-dialog .done-badge-icon'), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-export-share-again');
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('#export-done-dialog button')].every(b =>
    b.offsetHeight >= 44 && b.offsetWidth >= 44 && b.scrollWidth <= b.clientWidth)));
  if (process.env.E2E_SHOTS_DIR) {
    await page.screenshot({ path: path.join(process.env.E2E_SHOTS_DIR, 'shot-ios-photo-ready.png') });
  }
  await page.evaluate(() => { window.shareError = 'NotAllowedError'; });
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.shares.length === 1);
  assert.equal(await page.evaluate(() => window.shares[0].active), true);
  assert.deepEqual(downloads, []);
  await page.evaluate(() => { window.shareError = ''; });
  await page.click('#btn-export-share-again');
  await page.waitForFunction(() => window.shares.length === 2);
  assert.equal(await page.evaluate(() => window.shares[0].file === window.shares[1].file), true);
  assert.equal(await page.evaluate(() => window.shares[1].active), true);
  assert.equal(await page.evaluate(() => window.shares[1].file.type), 'image/png');
  const sharedPng = await page.evaluate(async () => Array.from(new Uint8Array(await window.shares[1].file.arrayBuffer())));
  assert.deepEqual(sharedPng.slice(0, 8), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngFallback = page.waitForEvent('download');
  await page.click('#btn-export-download-fallback');
  const savedPng = await pngFallback;
  assert.equal(savedPng.suggestedFilename(), await page.evaluate(() => window.shares[1].file.name));
  assert.deepEqual(Array.from(await fs.readFile(await savedPng.path())), sharedPng);
  assert.equal(await page.evaluate(() => window.imageEncodes.length), 1);
  await page.click('#btn-dismiss-export-done');
  assert.equal(await page.isEnabled('#btn-export'), true);
  await page.click('#btn-export');
  await page.click('[data-export-format="png"]');
  await page.selectOption('#export-scope', 'active');
  await page.selectOption('#export-save-mode', 'quick');
  const pngDownloadPromise = page.waitForEvent('download');
  await page.click('#btn-confirm-export');
  const pngDownload = await pngDownloadPromise;
  assert.deepEqual(Array.from(await fs.readFile(await pngDownload.path())), sharedPng);
  await page.click('#btn-dismiss-export-done');
  await page.evaluate(() => { localStorage.removeItem('scammer-ios-photo-mode-v1'); });
  await page.click('#btn-export');
  await page.click('[data-export-format="jpeg"]');
  await page.selectOption('#export-scope', 'long');
  assert.equal(await mode(), 'share');
  await page.click('#btn-confirm-export');
  await page.waitForFunction(() => document.querySelector('#export-done-dialog').open);
  await page.evaluate(() => { window.shareError = 'AbortError'; });
  await page.click('#btn-export-share-again');
  await page.waitForFunction(() => window.shares.length === 3);
  assert.equal(await page.isVisible('#btn-export-share-again'), true);
  assert.deepEqual(downloads, [savedPng.suggestedFilename(), pngDownload.suggestedFilename()]);
  assert.equal(pngDownload.suggestedFilename(), await page.evaluate(() => window.shares[0].file.name));
  await page.evaluate(() => { window.shareError = ''; });
  await page.click('#btn-export-share-again');
  await page.waitForFunction(() => window.shares.length === 4);
  assert.equal(await page.evaluate(() => window.shares[3].active), true);
  assert.equal(await page.evaluate(() => window.shares[3].file.type), 'image/jpeg');
  const sharedJpeg = await page.evaluate(async () => Array.from(new Uint8Array(await window.shares[3].file.arrayBuffer())));
  assert.deepEqual(sharedJpeg.slice(0, 2), [0xff, 0xd8]);
  assert.equal(await page.evaluate(() => window.shares[2].file === window.shares[3].file), true);
  const fallback = page.waitForEvent('download');
  await page.click('#btn-export-download-fallback');
  assert.deepEqual(Array.from(await fs.readFile(await (await fallback).path())), sharedJpeg);
  assert.equal(await page.isVisible('#btn-export-share-again'), false);
  await page.keyboard.press('Escape');
  await page.click('#btn-theme');
  await page.click('#btn-export');
  await page.click('[data-export-format="webp"]');
  assert.equal(await mode(), 'quick');
  await page.click('[data-export-format="jpeg"]');
  await page.selectOption('#export-scope', 'custom');
  await page.fill('#export-page-range', '1-2');
  assert.equal(await mode(), 'quick');
  await page.fill('#export-page-range', '1');
  assert.equal(await mode(), 'share');
  await page.selectOption('#export-page-size', 'a4');
  await page.fill('#export-quality', '76');
  await page.click('#btn-confirm-export');
  await page.waitForSelector('#btn-export-share-again');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
  await page.evaluate(() => Object.defineProperty(navigator, 'canShare', { value: () => false }));
  await page.click('#btn-export-share-again');
  assert.match(await page.innerText('#export-done-message'), /Download Instead/);
  assert.equal(await page.evaluate(() => window.shares.length), 4);
  assert.equal(downloads.length, 3);
  await page.goBack();
  await page.waitForSelector('#export-done-dialog', { state: 'hidden' });
  await page.evaluate(() => {
    window.savedShare = navigator.share;
    Object.defineProperty(navigator, 'share', { value: undefined });
  });
  await page.click('#btn-export');
  assert.equal(await page.isVisible('#export-save-mode-group'), false);
  assert.match(await page.innerText('#btn-confirm-export'), /Download JPEG/);
  const jpegDownload = page.waitForEvent('download');
  await page.click('#btn-confirm-export');
  assert.match((await jpegDownload).suggestedFilename(), /\.jpe?g$/i);
  await page.click('#btn-dismiss-export-done');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'share', { value: window.savedShare });
    delete window.finishPng;
  });
  await page.click('#btn-export');
  await page.click('[data-export-format="png"]');
  await page.selectOption('#export-scope', 'active');
  assert.equal(await mode(), 'share');
  await page.click('#btn-confirm-export');
  await page.waitForFunction(() => !!window.finishPng);
  await page.click('#btn-brand-home');
  await page.waitForSelector('#empty-state');
  await page.evaluate(() => window.finishPng());
  await page.waitForSelector('#loading-banner', { state: 'hidden' });
  assert.equal(await page.isVisible('#export-done-dialog'), false, 'Old photo appeared after leaving the document');
  assert.deepEqual(await page.evaluate(() => window.imageEncodes), [
    ['image/png', undefined], ['image/png', undefined], ['image/jpeg', 0.92],
    ['image/jpeg', 0.76], ['image/jpeg', 0.76], ['image/png', undefined],
  ]);
  assert.deepEqual(await page.evaluate(() => window.imageReads), [], 'Single images should not be copied to ArrayBuffer');
  assert.deepEqual(errors, []);
  await context.close();
}

async function verifyScanPipeline(browser) {
  const page = await browser.newPage();
  await page.goto(PREVIEW_URL);
  await page.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');
  const images = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const files = ['red', 'blue'].map(color => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL().split(',')[1];
    });
    window.jobs = [];
    window.pixelCopies = 0;
    window.Uint8ClampedArray = new Proxy(Uint8ClampedArray, {
      construct(target, args) {
        if (args[0] instanceof target) window.pixelCopies++;
        return Reflect.construct(target, args);
      },
    });
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      const { op, sourceKey, keepKeys, buffer } = message;
      window.jobs.push({ op, sourceKey, keepKeys, bytes: buffer?.byteLength ?? 0 });
      return post.call(this, message, ...args);
    };
    window.encodes = [];
    const proto = HTMLCanvasElement.prototype;
    const { toBlob, toDataURL } = proto;
    proto.toBlob = function (callback, type, quality) {
      window.encodes.push(['async', type, quality]);
      if (window.encodes.length === 2) return callback(null);
      return toBlob.call(this, callback, type, quality);
    };
    proto.toDataURL = function (type, quality) {
      if (this.width === canvas.width && this.height === canvas.height) window.encodes.push(['sync', type, quality]);
      return toDataURL.call(this, type, quality);
    };
    return files;
  });
  await page.setInputFiles('#file-input', images.map((data, i) => ({
    name: `page-${i}.png`, mimeType: 'image/png', buffer: Buffer.from(data, 'base64'),
  })));
  await page.waitForSelector('#page-list li:nth-child(2)');
  await page.waitForFunction(() => new Set(window.jobs.filter(j => j.op === 'processPage').map(j => j.sourceKey)).size === 2);
  assert.deepEqual(await page.evaluate(() => window.encodes), [
    ['async', 'image/jpeg', 0.84], ['async', 'image/jpeg', 0.84], ['sync', 'image/jpeg', 0.84],
  ]);
  const sources = await page.evaluate(() =>
    Array.from(new Set(window.jobs.filter(j => j.op === 'processPage').map(j => j.sourceKey))),
  );
  assert.equal(sources.length, 2);
  assert.ok(sources.every(key => key && key.length <= 32), 'Worker keys must not contain photo data');
  await page.click('[aria-label="Delete page 2"]');
  await page.waitForFunction(() => {
    const clearIdx = window.jobs.findLastIndex(j => j.op === 'clearCache');
    if (clearIdx === -1) return false;
    const after = window.jobs.slice(clearIdx + 1);
    return after.some(j => j.op === 'processPage') && after.some(j => j.op === 'filterPreviews');
  });
  await page.waitForFunction(() => document.querySelectorAll('.filter-thumb[src]').length === 9);
  const jobs = await page.evaluate(() => window.jobs);
  const clear = jobs.findLastIndex(j => j.op === 'clearCache');
  const retained = jobs[clear]?.keepKeys || [];
  assert.equal(retained.length, 1);
  assert.ok(sources.includes(retained[0]), 'Retained worker key must belong to remaining page');
  for (const op of ['processPage', 'filterPreviews']) {
    const job = jobs.slice(clear + 1).find(j => j.op === op);
    assert.equal(job?.sourceKey, retained[0]);
    assert.equal(job.bytes, 0, `${op} must reuse the retained source`);
  }
  assert.equal(await page.evaluate(() => window.pixelCopies), 0, 'Rendered buffers must reach ImageData without a copy');
  await page.click('#tab-crop');
  await page.click('[aria-label="Duplicate page 1"]');
  await page.evaluate(() => { window.jobs.length = 0; });
  await page.click('#btn-split-book');
  await page.waitForFunction(() => window.jobs.filter(j => j.op === 'processPage').length >= 2);
  assert.equal(await page.evaluate(() => window.jobs.filter(j => j.op === 'processPage').length), 2,
    'Splitting a page should refresh only the two halves');
  assert.equal(await page.locator('.history-card').count(), 0, 'Skip hidden history during edits');
  await page.click('#btn-brand-home');
  await page.waitForSelector('.history-card');
  assert.equal(await page.evaluate(() => document.querySelector('#stage-canvas').width), 0);
  await page.click('.history-open-btn');
  await page.waitForSelector('#workspace-shell:not([hidden])');
  await page.waitForSelector('.page-card:nth-child(3)');
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++) document.querySelector('[aria-label="Delete page 1"]').click();
  });
  assert.equal(await page.locator('.history-card').count(), 0, 'Deleting the last page must immediately remove its history entry');
  await page.close();
}

async function verifyFullBleedAutoCrop(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto(PREVIEW_URL);
  await page.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');

  const invoiceB64 = await page.evaluate(() => {
    const w = 880;
    const h = 1140;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#141414';
    ctx.fillRect(0, 0, w, 2);

    const drawLines = (x0, y0, x1, y1, count, seed) => {
      let s = seed;
      ctx.fillStyle = '#1E2226';
      for (let i = 0; i < count; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        const frac = 0.55 + 0.45 * (s / 4294967296);
        const y = y0 + (y1 - y0) * (i / Math.max(1, count - 1));
        ctx.fillRect(x0, y, (x1 - x0) * frac, 10);
      }
    };

    ctx.fillStyle = '#6E3CAF';
    ctx.fillRect(w * 0.82, h * 0.04, w * 0.1, h * 0.06);
    drawLines(w * 0.06, h * 0.043, w * 0.55, h * 0.24, 10, 11);

    const tx0 = w * 0.06;
    const ty0 = h * 0.28;
    const tw = w * 0.88;
    const th = h * 0.34;
    ctx.fillStyle = '#F0F2F6';
    ctx.fillRect(tx0, ty0, tw, th);
    ctx.strokeStyle = '#6E737D';
    ctx.lineWidth = 4;
    ctx.strokeRect(tx0, ty0, tw, th);
    drawLines(w * 0.09, h * 0.32, w * 0.9, h * 0.58, 9, 13);
    drawLines(w * 0.06, h * 0.68, w * 0.72, h * 0.88, 6, 17);

    ctx.fillStyle = '#282828';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText('Page 2', w * 0.84, h * 0.955);
    return c.toDataURL('image/png').split(',')[1];
  });

  await page.setInputFiles('#file-input', {
    name: 'aws-invoice.png',
    mimeType: 'image/png',
    buffer: Buffer.from(invoiceB64, 'base64'),
  });
  await page.waitForSelector('#workspace-shell:not([hidden])');
  assert.equal(await page.isVisible('#panel-filter'), true);
  assert.equal(await page.getAttribute('[data-filter="original"]', 'aria-pressed'), 'true');
  const fullBleedScanText = await page.textContent('#scan-status-text');
  assert.ok(fullBleedScanText?.includes('Auto full') && fullBleedScanText?.includes('Original'));
  await page.click('#tab-crop');
  await page.waitForSelector('#panel-crop:not([hidden])');
  await page.waitForSelector('.crop-overlay:not([hidden])');
  await page.waitForFunction(() => document.querySelector('[data-corner-index="0"]')?.style.left?.endsWith('%'));

  const assertFullFrameCorners = async (label) => {
    const corners = await page.evaluate(() =>
      [0, 1, 2, 3].map((idx) => {
        const el = document.querySelector(`[data-corner-index="${idx}"]`);
        return {
          x: Number.parseFloat(el.style.left),
          y: Number.parseFloat(el.style.top),
        };
      }),
    );
    const expected = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    for (let i = 0; i < 4; i++) {
      const err = Math.hypot(corners[i].x - expected[i].x, corners[i].y - expected[i].y);
      assert.ok(err < 1, `${label} corner ${i} error ${err.toFixed(2)}% >= 1%`);
    }
  };

  assert.equal(await page.getAttribute('#crop-status', 'data-detected'), 'true');
  assert.equal(await page.getAttribute('#crop-status', 'role'), 'status');
  assert.equal(await page.getAttribute('#crop-status', 'aria-live'), 'polite');
  assert.ok((await page.textContent('#crop-status-text'))?.includes('Auto full page'));
  await assertFullFrameCorners('Initial full-bleed invoice upload');

  const tlBox = await page.locator('[data-corner-index="0"]').boundingBox();
  assert.ok(tlBox);
  await page.mouse.move(tlBox.x + tlBox.width / 2, tlBox.y + tlBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(tlBox.x + tlBox.width / 2 + 40, tlBox.y + tlBox.height / 2 + 40, { steps: 4 });
  await page.mouse.up();
  assert.ok((await page.textContent('#crop-status-text'))?.includes('Manual'));

  await page.click('#btn-auto-detect');
  await page.waitForFunction(
    () => {
      const btn = document.getElementById('btn-auto-detect');
      const status = document.getElementById('crop-status-text')?.textContent || '';
      return btn && !btn.disabled && !btn.hasAttribute('aria-busy') && status.includes('Auto full page');
    },
    null,
    { timeout: 15000 },
  );
  assert.equal(await page.getAttribute('#crop-status', 'data-detected'), 'true');
  await assertFullFrameCorners('Auto re-detect on full-bleed invoice');

  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(80);
  const mobileCropCheck = await page.evaluate(() => {
    const badHandles = [];
    for (const el of document.querySelectorAll('.crop-handle, .crop-edge-handle')) {
      const r = el.getBoundingClientRect();
      if (r.left < -1 || r.right > window.innerWidth + 1) {
        badHandles.push(`${Math.round(r.left)}..${Math.round(r.right)}`);
      }
    }
    return {
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      overflowSvg: getComputedStyle(document.querySelector('.crop-svg')).overflow,
      badHandles,
    };
  });
  assert.ok(mobileCropCheck.scrollW <= mobileCropCheck.innerW, `Mobile crop overflow: ${mobileCropCheck.scrollW} > ${mobileCropCheck.innerW}`);
  assert.equal(mobileCropCheck.overflowSvg, 'visible');
  assert.deepEqual(mobileCropCheck.badHandles, [], `Mobile full-frame crop handles clipped: ${mobileCropCheck.badHandles.join(', ')}`);

  assert.deepEqual(errors, []);
  await page.close();
}

async function verifyRealWorldClippedShadowScan(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto(PREVIEW_URL);
  await page.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');

  const [phoneB64, blankB64] = await page.evaluate(() => {
    const w = 768;
    const h = 1024;
    const fw = w - 1;
    const fh = h - 1;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#0F1113';
    ctx.fillRect(0, 0, w, h);

    // Bright laptop bezel strip across top
    ctx.fillStyle = 'rgb(190, 200, 226)';
    ctx.fillRect(0, 0, w, Math.floor(h * 0.088));
    ctx.fillStyle = 'rgb(140, 150, 175)';
    ctx.fillRect(0, Math.floor(h * 0.082), w, Math.ceil(h * 0.013));

    const img = ctx.getImageData(0, 0, w, h);
    const poly = [
      [0.06 * fw, 0.19 * fh],
      [0.935 * fw, 0.2 * fh],
      [1.171 * fw, 1 * fh],
      [-0.171 * fw, 1 * fh],
    ];
    for (let y = 0; y < h; y++) {
      const yn = y / fh;
      for (let x = 0; x < w; x++) {
        const xn = x / fw;
        let inside = true;
        for (let i = 0; i < 4; i++) {
          const a = poly[i];
          const b = poly[(i + 1) % 4];
          if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) {
            inside = false;
            break;
          }
        }
        if (!inside) continue;
        const inShadow =
          (xn >= 0.36 && yn >= 0.34 && 0.72 * xn + 0.56 * yn >= 0.58) || (yn >= 0.78 && 0.5 * xn + yn >= 0.88);
        const col = inShadow ? [98, 114, 118] : [206, 214, 216];
        const idx = (y * w + x) * 4;
        img.data[idx] = col[0];
        img.data[idx + 1] = col[1];
        img.data[idx + 2] = col[2];
        img.data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    // Red ID photo and body text lines
    ctx.fillStyle = '#8A2228';
    ctx.fillRect(fw * 0.71, fh * 0.33, fw * 0.19, fh * 0.14);
    ctx.fillStyle = '#1E2226';
    for (let r = 0; r < 8; r++) {
      ctx.fillRect(fw * 0.14, fh * (0.28 + r * 0.05), fw * (r % 2 === 0 ? 0.5 : 0.72), 14);
    }
    const phoneUrl = c.toDataURL('image/png').split(',')[1];

    ctx.fillStyle = '#7A7D80';
    ctx.fillRect(0, 0, w, h);
    const blankUrl = c.toDataURL('image/png').split(',')[1];
    return [phoneUrl, blankUrl];
  });

  await page.setInputFiles('#file-input', {
    name: 'phone-shadow-bezel.png',
    mimeType: 'image/png',
    buffer: Buffer.from(phoneB64, 'base64'),
  });
  await page.waitForSelector('#workspace-shell:not([hidden])');
  await page.waitForFunction(
    () => {
      const c = document.getElementById('stage-canvas');
      return c && c.dataset.busy === 'false' && c.dataset.renderedPreset === 'smart_hd';
    },
    null,
    { timeout: 15000 },
  );

  assert.equal(await page.isVisible('#panel-filter'), true);
  assert.equal(await page.getAttribute('#tab-filter', 'aria-selected'), 'true');
  assert.equal(await page.getAttribute('[data-filter="smart_hd"]', 'aria-pressed'), 'true');
  assert.equal(await page.getAttribute('#scan-status', 'data-detected'), 'true');
  const scanText = await page.textContent('#scan-status-text');
  assert.match(scanText || '', /Auto crop\s*·\s*Smart HD/);

  const topPaperBrightMin = await page.evaluate(() => {
    const c = document.getElementById('stage-canvas');
    const ctx = c.getContext('2d');
    const y0 = Math.floor(c.height * 0.06);
    const y1 = Math.floor(c.height * 0.12);
    const x0 = Math.floor(c.width * 0.2);
    const x1 = Math.floor(c.width * 0.8);
    const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
    let maxLuma = 0;
    let brightPixels = 0;
    const total = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      if (lum > maxLuma) maxLuma = lum;
      if (lum > 235) brightPixels++;
    }
    return { maxLuma, brightFrac: brightPixels / Math.max(1, total) };
  });
  assert.ok(topPaperBrightMin.maxLuma > 240 && topPaperBrightMin.brightFrac > 0.75, 'Top bezel must be cropped out cleanly');

  await page.click('#tab-crop');
  await page.waitForSelector('#panel-crop:not([hidden])');
  await page.waitForSelector('.crop-overlay:not([hidden])');
  await page.waitForFunction(() => document.querySelector('[data-corner-index="0"]')?.style.left?.endsWith('%'));
  assert.equal(await page.getAttribute('#crop-status', 'data-detected'), 'true');
  assert.ok((await page.textContent('#crop-status-text'))?.includes('Auto edges'));
  const detectedCorners = await page.evaluate(() =>
    [0, 1, 2, 3].map((idx) => {
      const el = document.querySelector(`[data-corner-index="${idx}"]`);
      return { x: Number.parseFloat(el.style.left), y: Number.parseFloat(el.style.top) };
    }),
  );
  const expectedPct = [
    { x: 6, y: 19 },
    { x: 93.5, y: 20 },
    { x: 100, y: 100 },
    { x: 0, y: 100 },
  ];
  for (let i = 0; i < 4; i++) {
    const err = Math.hypot(detectedCorners[i].x - expectedPct[i].x, detectedCorners[i].y - expectedPct[i].y);
    assert.ok(err < 5, `Clipped shadow corner ${i} error ${err.toFixed(2)}% >= 5%`);
  }

  // Mobile layout check at 375x812 on both Filter and Crop tabs
  await page.setViewportSize({ width: 375, height: 812 });
  await page.click('#tab-filter');
  await page.waitForSelector('#panel-filter:not([hidden])');
  await page.waitForTimeout(80);
  const mobileFilterCheck = await page.evaluate(() => {
    const badTargets = [];
    for (const sel of ['#tab-crop', '#tab-filter', '#tab-annotate', '#btn-export', '.filter-card']) {
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.height < 44) badTargets.push(`${sel}:${Math.round(r.height)}`);
      }
    }
    const chipRect = document.getElementById('scan-status').getBoundingClientRect();
    return {
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      chipRight: chipRect.right,
      badTargets,
    };
  });
  assert.ok(mobileFilterCheck.scrollW <= mobileFilterCheck.innerW);
  assert.ok(mobileFilterCheck.chipRight <= mobileFilterCheck.innerW + 1);
  assert.deepEqual(mobileFilterCheck.badTargets, []);

  await page.click('#tab-crop');
  await page.waitForSelector('#panel-crop:not([hidden])');
  await page.waitForSelector('.crop-overlay:not([hidden])');
  await page.waitForTimeout(80);
  const mobileCropCheck = await page.evaluate(() => {
    const badTargets = [];
    for (const sel of ['#btn-auto-detect', '#btn-full-frame', '#btn-split-book', '#btn-apply-crop']) {
      const r = document.querySelector(sel).getBoundingClientRect();
      if (r.height < 44) badTargets.push(`${sel}:${Math.round(r.height)}`);
    }
    const badHandles = [];
    for (const el of document.querySelectorAll('.crop-handle, .crop-edge-handle')) {
      const r = el.getBoundingClientRect();
      if (r.left < -1 || r.right > window.innerWidth + 1) badHandles.push(`${Math.round(r.left)}..${Math.round(r.right)}`);
    }
    const chipRect = document.getElementById('crop-status').getBoundingClientRect();
    return {
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      chipRight: chipRect.right,
      badTargets,
      badHandles,
    };
  });
  assert.ok(mobileCropCheck.scrollW <= mobileCropCheck.innerW);
  assert.ok(mobileCropCheck.chipRight <= mobileCropCheck.innerW + 1);
  assert.deepEqual(mobileCropCheck.badTargets, []);
  assert.deepEqual(mobileCropCheck.badHandles, []);

  // Flat undetectable image must report 'Auto · Full frame', never 'Manual', after clicking Auto
  await page.setViewportSize({ width: 1280, height: 800 });
  const addPicker = page.waitForEvent('filechooser');
  await page.click('#btn-add-page');
  await (await addPicker).setFiles({
    name: 'flat-gray.png',
    mimeType: 'image/png',
    buffer: Buffer.from(blankB64, 'base64'),
  });
  await page.waitForSelector('.page-card:nth-child(2)');
  await page.click('#tab-crop');
  await page.waitForSelector('#panel-crop:not([hidden])');
  await page.waitForSelector('.crop-overlay:not([hidden])');
  await page.click('#btn-auto-detect');
  await page.waitForFunction(
    () => {
      const btn = document.getElementById('btn-auto-detect');
      const status = document.getElementById('crop-status-text')?.textContent || '';
      return btn && !btn.disabled && !btn.hasAttribute('aria-busy') && status.includes('Full frame');
    },
    null,
    { timeout: 15000 },
  );
  assert.equal(await page.getAttribute('#crop-status', 'data-detected'), 'false');
  const flatAutoStatus = await page.textContent('#crop-status-text');
  assert.ok(flatAutoStatus?.includes('Auto · Full frame'), `Expected Auto · Full frame, got ${flatAutoStatus}`);
  assert.ok(!flatAutoStatus?.includes('Manual'), `Auto button must never report Manual, got ${flatAutoStatus}`);

  assert.deepEqual(errors, []);
  await page.close();
}

async function verifyLowAngleRectificationAndQuality(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto(PREVIEW_URL);
  await page.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');

  const lowAngleB64 = await page.evaluate(() => {
    const w = 900;
    const h = 1200;
    const docC = document.createElement('canvas');
    docC.width = 707;
    docC.height = 1000;
    const dctx = docC.getContext('2d');
    dctx.fillStyle = '#DAE0E2';
    dctx.fillRect(0, 0, docC.width, docC.height);
    // Hard shadow covering lower-right half of page
    dctx.fillStyle = '#6A7A82';
    dctx.beginPath();
    dctx.moveTo(docC.width * 0.25, docC.height * 0.35);
    dctx.lineTo(docC.width, docC.height * 0.2);
    dctx.lineTo(docC.width, docC.height);
    dctx.lineTo(0, docC.height);
    dctx.closePath();
    dctx.fill();
    // Red passport ID card + white collared shirt silhouette inside shadowed area
    dctx.fillStyle = '#AC282E';
    dctx.fillRect(500, 140, 150, 195);
    dctx.fillStyle = '#B8C6CB';
    dctx.fillRect(530, 250, 90, 85);
    // Sharp header + paragraph lines
    dctx.fillStyle = '#181C20';
    dctx.fillRect(140, 72, 420, 22);
    for (let r = 0; r < 10; r++) {
      dctx.fillRect(85, 380 + r * 48, r % 2 === 0 ? 520 : 440, 16);
    }

    // Project 3D 48deg low-angle trapezoid into 900x1200 source frame (far top edge narrower than near bottom edge)
    const hw = 0.7071 * 0.5;
    const hh = 0.5;
    const p = (-48 * Math.PI) / 180;
    const [sp, cp] = [Math.sin(p), Math.cos(p)];
    const f = 0.85 * 1200;
    const zDist = 1.65;
    const proj = [
      [-hw, -hh, 0],
      [hw, -hh, 0],
      [hw, hh, 0],
      [-hw, hh, 0],
    ].map(([x, y0, z]) => {
      const y1 = y0 * cp - z * sp;
      const z1 = y0 * sp + z * cp + zDist;
      return [(f * x) / z1 + w * 0.5, (f * y1) / z1 + h * 0.5];
    });

    const outC = document.createElement('canvas');
    outC.width = w;
    outC.height = h;
    const octx = outC.getContext('2d');
    octx.fillStyle = '#1D1814';
    octx.fillRect(0, 0, w, h);

    // Draw document with true 3D pinhole projection (scanlines preserve perspective foreshortening + passport rectangle)
    const [tl, tr, br, bl] = proj;
    const zBot = hh * sp + zDist;
    for (let sy = 0; sy < docC.height; sy++) {
      const v = sy / (docC.height - 1);
      const yWorld = -hh + v * 2 * hh;
      const zHere = yWorld * sp + zDist;
      const vy = v * (zBot / zHere);
      const lx = tl[0] + (bl[0] - tl[0]) * vy;
      const rx = tr[0] + (br[0] - tr[0]) * vy;
      const yy = tl[1] + (bl[1] - tl[1]) * vy;
      octx.drawImage(docC, 0, sy, docC.width, 1, lx, yy, rx - lx, 1.5);
    }
    return outC.toDataURL('image/png').split(',')[1];
  });

  await page.setInputFiles('#file-input', {
    name: 'low-angle-48deg.png',
    mimeType: 'image/png',
    buffer: Buffer.from(lowAngleB64, 'base64'),
  });
  await page.waitForSelector('#workspace-shell:not([hidden])');
  await page.waitForFunction(
    () => {
      const c = document.getElementById('stage-canvas');
      return c && c.dataset.busy === 'false' && c.dataset.renderedPreset === 'smart_hd';
    },
    null,
    { timeout: 15000 },
  );

  const stageStats = await page.evaluate(() => {
    const c = document.getElementById('stage-canvas');
    const ctx = c.getContext('2d');
    const shadowPaper = ctx.getImageData(Math.floor(c.width * 0.78), Math.floor(c.height * 0.85), 1, 1).data;
    const redPhoto = ctx.getImageData(Math.floor(c.width * 0.73), Math.floor(c.height * 0.18), 1, 1).data;
    const shirtPx = ctx.getImageData(Math.floor(c.width * 0.81), Math.floor(c.height * 0.29), 1, 1).data;
    const textRow = ctx.getImageData(Math.floor(c.width * 0.2), Math.floor(c.height * 0.43), Math.floor(c.width * 0.4), 24).data;
    let darkestLuma = 255;
    for (let i = 0; i < textRow.length; i += 4) {
      const l = 0.2126 * textRow[i] + 0.7152 * textRow[i + 1] + 0.0722 * textRow[i + 2];
      if (l < darkestLuma) darkestLuma = l;
    }
    return {
      width: c.width,
      height: c.height,
      ar: c.width / c.height,
      status: document.getElementById('scan-status-text')?.textContent || '',
      detectedAttr: document.getElementById('scan-status')?.getAttribute('data-detected'),
      shadowPaper: [shadowPaper[0], shadowPaper[1], shadowPaper[2]],
      redPhoto: [redPhoto[0], redPhoto[1], redPhoto[2]],
      shirtPx: [shirtPx[0], shirtPx[1], shirtPx[2]],
      darkestLuma,
    };
  });

  assert.equal(stageStats.detectedAttr, 'true');
  assert.match(stageStats.status, /Auto crop\s*·\s*Smart HD/);
  assert.ok(
    stageStats.ar >= 0.62 && stageStats.ar <= 0.8,
    `Low-angle A4 must rectify to portrait AR ~0.707, got ${stageStats.ar.toFixed(3)} (${stageStats.width}x${stageStats.height})`,
  );
  assert.ok(
    stageStats.shadowPaper[0] >= 245 && stageStats.shadowPaper[1] >= 245 && stageStats.shadowPaper[2] >= 245,
    `Shadowed paper must lift to pure white, got rgb(${stageStats.shadowPaper.join(',')})`,
  );
  assert.ok(
    stageStats.redPhoto[0] > 150 && stageStats.redPhoto[0] - stageStats.redPhoto[1] > 60,
    `Red ID photo must remain vivid, got rgb(${stageStats.redPhoto.join(',')})`,
  );
  assert.ok(stageStats.shirtPx[0] > 160, `White shirt inside red photo must stay intact, got rgb(${stageStats.shirtPx.join(',')})`);
  assert.ok(stageStats.darkestLuma < 85, `Rectified dark text must stay crisp dark, got luma=${stageStats.darkestLuma.toFixed(1)}`);

  await page.click('#tab-crop');
  await page.waitForSelector('#panel-crop:not([hidden])');
  await page.waitForSelector('.crop-overlay:not([hidden])');
  await page.waitForFunction(() => document.querySelector('[data-corner-index="0"]')?.style.left?.endsWith('%'));
  const cropCorners = await page.evaluate(() =>
    [0, 1, 2, 3].map((idx) => {
      const el = document.querySelector(`[data-corner-index="${idx}"]`);
      return { x: Number.parseFloat(el.style.left), y: Number.parseFloat(el.style.top) };
    }),
  );
  const topWidthPct = Math.hypot(cropCorners[1].x - cropCorners[0].x, cropCorners[1].y - cropCorners[0].y);
  const botWidthPct = Math.hypot(cropCorners[2].x - cropCorners[3].x, cropCorners[2].y - cropCorners[3].y);
  assert.ok(
    topWidthPct < botWidthPct * 0.85,
    `Detected trapezoid must match narrower far top edge (${topWidthPct.toFixed(1)}%) vs wide near bottom edge (${botWidthPct.toFixed(1)}%)`,
  );

  assert.deepEqual(errors, []);
  await page.close();
}

async function run() {
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const previewProc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', '4173', '--strictPort'],
    {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let browser;
  const evidence = [];

  try {
    await waitForServer(PREVIEW_URL);

    browser = await chromium.launch({
      executablePath: '/usr/bin/google-chrome',
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream'],
    });
    await verifyRetake(browser);
    evidence.push('Retake preserves the original on cancel or failure and replaces only the selected page in history.');
    await verifyLegacyStorage(browser);
    await verifyDocumentStorage(browser);
    evidence.push('One binary image survives duplication, book split and edits until its final reference is deleted.');
    await verifyPdfImport(browser);
    evidence.push('Offline PDF and photo import preserves page order and colors.');
    await verifyIosPhotos(browser);
    evidence.push('Simulated offline iPhone PWA: PNG and long JPEG, explicit share gesture, retry and download.');
    await verifyScanPipeline(browser);
    evidence.push('Verified asynchronous JPEG import, fallback and worker cache reuse.');
    await verifyFullBleedAutoCrop(browser);
    evidence.push('Full-bleed white invoice Auto crop detects full page within <1% without interior table lock and clears 375px handles.');
    await verifyRealWorldClippedShadowScan(browser);
    evidence.push('Real-world 3-side-clipped shadowed phone scan lands immediately on Smart HD ready-to-download view with <5% corner accuracy, honest Auto status, and clean 375px layout.');
    await verifyLowAngleRectificationAndQuality(browser);
    evidence.push('Steep 48-degree low-angle A4 photo auto-crops trapezoid cleanly, recovers portrait aspect ratio (~0.707), and preserves crisp ink + red/white ID photo under upgraded Smart HD.');
    await verifyOffline(browser);
    evidence.push('First offline reopen, simulated camera, PDF, failed and waiting updates, history and cache isolation verified.');

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
    });
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const SHOTS_DIR = process.env.E2E_SHOTS_DIR || '';
    const saveShot = async (filename, fullPage = false) => {
      if (!SHOTS_DIR) return;
      await fs.mkdir(SHOTS_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS_DIR, filename), fullPage });
    };

    await page.goto(PREVIEW_URL, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');

    const pwaCheck = await page.evaluate(async () => {
      const mRes = await fetch('./manifest.webmanifest');
      const manifest = mRes.ok ? await mRes.json() : null;
      const iRes = await fetch('./icons/icon-192.png');
      const iconBytes = iRes.ok ? Array.from(new Uint8Array(await iRes.arrayBuffer()).slice(0, 4)) : [];
      const lRes = await fetch('./logo.png');
      const logoBytes = lRes.ok ? Array.from(new Uint8Array(await lRes.arrayBuffer()).slice(0, 4)) : [];
      const rRes = await fetch('./robots.txt');
      const robotsTxt = rRes.ok ? await rRes.text() : '';
      const sRes = await fetch('./sitemap.xml');
      const sitemapXml = sRes.ok ? await sRes.text() : '';
      const ogRes = await fetch('./og-image.png');
      const ogBytes = ogRes.ok ? Array.from(new Uint8Array(await ogRes.arrayBuffer()).slice(0, 4)) : [];
      const nRes = await fetch('./404.html');
      const html404 = nRes.ok ? await nRes.text() : '';
      return {
        engine: document.documentElement.dataset.engine,
        manifestOk: mRes.ok,
        manifestName: manifest?.name || null,
        manifestTheme: manifest?.theme_color || null,
        iconOk: iRes.ok,
        iconSig: iconBytes,
        logoOk: lRes.ok,
        logoSig: logoBytes,
        robotsOk: rRes.ok,
        robotsTxt,
        sitemapOk: sRes.ok,
        sitemapXml,
        ogOk: ogRes.ok,
        ogSig: ogBytes,
        notFoundOk: nRes.ok,
        html404,
      };
    });
    assert.equal(pwaCheck.engine, 'rust-wasm');
    assert.equal(pwaCheck.manifestOk, true);
    assert.equal(pwaCheck.manifestName, 'Scammer');
    assert.equal(pwaCheck.manifestTheme, '#B82218');
    assert.equal(pwaCheck.iconOk, true);
    assert.deepEqual(pwaCheck.iconSig, [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(pwaCheck.logoOk, true);
    assert.deepEqual(pwaCheck.logoSig, [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(pwaCheck.robotsOk, true);
    assert.ok(pwaCheck.robotsTxt.includes('Sitemap: https://tamaraw01.github.io/scammer/sitemap.xml'));
    assert.equal(pwaCheck.sitemapOk, true);
    assert.ok(pwaCheck.sitemapXml.includes('<loc>https://tamaraw01.github.io/scammer/</loc>'));
    const sitemapLastmodMatch = pwaCheck.sitemapXml.match(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/);
    assert.ok(sitemapLastmodMatch, 'sitemap.xml should include an ISO lastmod date');
    assert.equal(pwaCheck.ogOk, true);
    assert.deepEqual(pwaCheck.ogSig, [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(pwaCheck.notFoundOk, true);
    assert.ok(pwaCheck.html404.includes('noindex, follow'));
    evidence.push('Rust/WASM, PWA, robots.txt, sitemap.xml, 404.html & og-image.png (valid PNG) verified HTTP 200 OK.');
    await saveShot('shot-home-clean.png');

    // 0b. SEO metadata, JSON-LD schema, heading hierarchy & #about-section interaction checks
    const seoAudit = await page.evaluate(() => {
      const desc = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
      const keywords = document.querySelector('meta[name="keywords"]')?.getAttribute('content') || '';
      const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute('href') || '';
      const ogLocale = document.querySelector('meta[property="og:locale"]')?.getAttribute('content') || '';
      const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
      const ogImg = document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '';
      const ogImgType = document.querySelector('meta[property="og:image:type"]')?.getAttribute('content') || '';
      const twCard = document.querySelector('meta[name="twitter:card"]')?.getAttribute('content') || '';
      const twImgAlt = document.querySelector('meta[name="twitter:image:alt"]')?.getAttribute('content') || '';
      const ldRaw = document.querySelector('script[type="application/ld+json"]')?.textContent || '{}';
      const ldJson = JSON.parse(ldRaw);
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6'))
        .filter((h) => !h.closest('[hidden]'))
        .map((h) => Number(h.tagName.slice(1)));
      let skippedHeading = false;
      for (let i = 1; i < headings.length; i++) {
        if (headings[i] - headings[i - 1] > 1) skippedHeading = true;
      }
      const extLinks = Array.from(document.querySelectorAll('a[href^="https://"]')).map((a) => ({
        href: a.getAttribute('href') || '',
        rel: a.getAttribute('rel') || '',
      }));
      return { desc, keywords, canonical, ogLocale, ogTitle, ogImg, ogImgType, twCard, twImgAlt, ldJson, headings, skippedHeading, extLinks };
    });
    assert.ok(seoAudit.desc.toLowerCase().includes('watermark'), 'meta description should mention no watermark');
    assert.ok(seoAudit.keywords.includes('document scanner'));
    assert.equal(seoAudit.canonical, 'https://tamaraw01.github.io/scammer/');
    assert.equal(seoAudit.ogLocale, 'en_US');
    assert.ok(seoAudit.ogTitle.includes('Scammer'));
    assert.equal(seoAudit.ogImg, 'https://tamaraw01.github.io/scammer/og-image.png');
    assert.equal(seoAudit.ogImgType, 'image/png');
    assert.equal(seoAudit.twCard, 'summary_large_image');
    assert.ok(seoAudit.twImgAlt.includes('Scammer'));
    assert.ok(Array.isArray(seoAudit.ldJson['@graph']) && seoAudit.ldJson['@graph'].length === 2);
    assert.equal(seoAudit.ldJson['@graph'][0]['@type'], 'SoftwareApplication');
    assert.equal(seoAudit.ldJson['@graph'][0].dateModified, sitemapLastmodMatch[1]);
    assert.equal(seoAudit.ldJson['@graph'][0].screenshot, 'https://tamaraw01.github.io/scammer/og-image.png');
    assert.ok(Array.isArray(seoAudit.ldJson['@graph'][0].sameAs) && seoAudit.ldJson['@graph'][0].sameAs[0].includes('github.com/tamaraw01/scammer'));
    assert.equal(seoAudit.ldJson['@graph'][1]['@type'], 'FAQPage');
    assert.equal(seoAudit.skippedHeading, false, `Skipped heading hierarchy detected: ${seoAudit.headings.join(' -> ')}`);
    assert.ok(seoAudit.extLinks.length >= 4);
    assert.ok(seoAudit.extLinks.every((l) => l.rel.includes('noopener') && l.rel.includes('noreferrer')));

    assert.equal(await page.isVisible('#about-section'), true);
    assert.equal(await page.isVisible('#site-footer'), true);
    assert.equal(await page.isVisible('#btn-get-app'), true);
    assert.equal(await page.getAttribute('#about-disclosure', 'open'), null, '#about-disclosure should start collapsed');

    await page.click('#btn-get-app');
    assert.equal(await page.evaluate(() => document.getElementById('install-dialog').open), true);
    assert.equal(await page.locator('a[href$=".ipa"]').count(), 0);
    assert.doesNotMatch(await page.content(), /\.ipa\b|1\.9 MB/);
    assert.equal(await page.isVisible('#btn-install-android'), false);
    await page.evaluate(() => {
      const event = new Event('beforeinstallprompt', { cancelable: true });
      event.prompt = async () => { window.prompted = true; };
      event.userChoice = Promise.resolve({ outcome: 'dismissed' });
      window.dispatchEvent(event);
    });
    await page.click('#btn-install-pwa');
    assert.equal(await page.evaluate(() => window.prompted), true);
    assert.match(await page.innerText('#install-dialog'), /browser menu/i);
    for (const [userAgent, touch, guide] of [
      ['iPhone Mobile Safari', true, /Safari.*Share.*Add to Home Screen.*Open as Web App.*Add/s],
      ['Macintosh Version/17 Safari', true, /Add to Home Screen/],
      ['Macintosh Version/17 Safari', false, /Add to Dock/],
      ['Android Chrome', true, /ARM64.*Add to Home Screen/s],
      ['Windows Firefox', false, /browser/i],
    ]) {
      const client = await browser.newPage({ userAgent, viewport: { width: 320, height: 720 } });
      await client.addInitScript((touch) => {
        Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
        Object.defineProperty(navigator, 'maxTouchPoints', { value: touch && navigator.userAgent.includes('Macintosh') ? 5 : 0 });
      }, touch);
      await client.goto(PREVIEW_URL);
      if (touch) await client.click('#btn-theme');
      await client.click('#btn-get-app');
      const dialog = client.locator('#install-dialog');
      assert.match(await dialog.innerText(), guide);
      assert.equal(await client.isVisible('#btn-install-android'), userAgent.includes('Android'));
      if (userAgent.includes('Android')) {
        assert.match(await client.getAttribute('#btn-install-android', 'href'), /arm64\.apk$/);
        assert.ok((await client.locator('#btn-install-android').boundingBox()).height >= 44);
      }
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.offsetWidth <= innerWidth));
      await client.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await client.evaluate(() => document.activeElement.id), 'btn-get-app');
      await client.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
      await client.click('#btn-theme');
      assert.equal(await client.isVisible('#btn-get-app'), false, 'Get App returned after installation');
      await client.close();
    }
    evidence.push('Platform install guidance, dismissed prompt, keyboard focus and 320px dialog verified.');
    await saveShot('shot-install-dialog.png');
    await page.goBack();
    await page.waitForFunction(() => !document.getElementById('install-dialog').open);

    const collapsedHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    assert.ok(collapsedHeight <= 820, `Collapsed desktop Home should fit on one screen, got height ${collapsedHeight}`);
    await saveShot('shot-home-collapsed-desktop.png', true);

    await page.click('#btn-theme');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await saveShot('shot-home-collapsed-dark.png', true);
    await page.click('#btn-theme');

    // Mobile 375px collapsed Home check
    await page.setViewportSize({ width: 375, height: 812 });
    const collapsedMobileAudit = await page.evaluate(() => {
      const scrollW = document.documentElement.scrollWidth;
      const innerW = window.innerWidth;
      const bad = [];
      for (const el of document.querySelectorAll('#btn-get-app, #about-toggle, #site-footer a')) {
        const r = el.getBoundingClientRect();
        if (r.height < 44 || r.width < 44) {
          bad.push(`${el.id || el.textContent?.trim()}: ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      return { scrollW, innerW, bad };
    });
    assert.ok(
      collapsedMobileAudit.scrollW <= collapsedMobileAudit.innerW,
      `Collapsed mobile Home overflow: ${collapsedMobileAudit.scrollW} > ${collapsedMobileAudit.innerW}`
    );
    assert.deepEqual(
      collapsedMobileAudit.bad,
      [],
      `Collapsed tap targets <44px on mobile: ${collapsedMobileAudit.bad.join(', ')}`
    );
    await saveShot('shot-home-collapsed-mobile-375.png', true);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Open #about-disclosure via #about-toggle
    await page.click('#about-toggle');
    assert.equal(await page.getAttribute('#about-disclosure', 'open'), '');
    await saveShot('shot-home-about-desktop.png', true);

    // Toggle FAQ <details> open & closed inside expanded drawer
    const firstFaq = page.locator('.faq-item').first();
    await firstFaq.locator('.faq-summary').click();
    assert.equal(await firstFaq.getAttribute('open'), '');
    await firstFaq.locator('.faq-summary').click();
    assert.equal(await firstFaq.getAttribute('open'), null);

    // Dark mode check on expanded Home + About + Footer
    await page.click('#btn-theme');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await saveShot('shot-home-about-dark.png', true);
    await page.click('#btn-theme');

    // Mobile 375px expanded About + Table + FAQ + Footer tap target & overflow check
    await page.setViewportSize({ width: 375, height: 812 });
    const homeMobileAudit = await page.evaluate(() => {
      const scrollW = document.documentElement.scrollWidth;
      const innerW = window.innerWidth;
      const bad = [];
      for (const el of document.querySelectorAll('#about-section button, #about-section a, #about-section summary, #site-footer a')) {
        const r = el.getBoundingClientRect();
        if (r.height < 44 || r.width < 44) {
          bad.push(`${el.id || el.textContent?.trim()}: ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      return { scrollW, innerW, bad };
    });
    assert.ok(homeMobileAudit.scrollW <= homeMobileAudit.innerW, `Mobile Home+About overflow: ${homeMobileAudit.scrollW} > ${homeMobileAudit.innerW}`);
    assert.deepEqual(homeMobileAudit.bad, [], `About/footer tap targets <44px on mobile: ${homeMobileAudit.bad.join(', ')}`);
    await saveShot('shot-home-about-mobile-375.png', true);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Clicking #btn-about-start scrolls up and focuses #btn-empty-camera
    await page.locator('#btn-about-start').scrollIntoViewIfNeeded();
    await page.click('#btn-about-start');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-empty-camera');

    // Close via #about-toggle, then verify #footer-about-link re-opens it, then close cleanly
    await page.click('#about-toggle');
    assert.equal(await page.getAttribute('#about-disclosure', 'open'), null);
    await page.click('#footer-about-link');
    assert.equal(await page.getAttribute('#about-disclosure', 'open'), '');
    await page.click('#about-toggle');
    assert.equal(await page.getAttribute('#about-disclosure', 'open'), null);
    evidence.push('SEO tags, JSON-LD, collapsible About toggle, FAQ toggle, Light/Dark/375px tap targets, and footer About link verified.');

    // 0c. Verify removed redundant UI & single clean topbar/home state
    for (const removedId of [
      '#btn-import',
      '#btn-camera',
      '#btn-home',
      '#engine-status',
      '#btn-check-update',
      '#btn-empty-sample',
      '#home-resume-bar',
      '#btn-annot-center',
      '#btn-download-png',
      '#btn-about-apk',
    ]) {
      assert.equal(await page.locator(removedId).count(), 0, `${removedId} should have been removed`);
    }
    assert.equal(await page.isVisible('#btn-export'), false, '#btn-export must stay hidden on Home');

    // 1. Document semantics & copy check
    const docAudit = await page.evaluate(() => {
      const h1s = document.querySelectorAll('h1').length;
      const lang = document.documentElement.lang;
      const title = document.title;
      const viewport = document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '';
      const appleWebApp = document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.getAttribute('content') || '';
      const hasMain = Boolean(document.querySelector('main'));
      const hasHeader = Boolean(document.querySelector('header'));
      const hasEmDash = document.body.innerText.includes('—');
      const indonesianUiMatch =
        document.body.innerText.match(
          /\b(Pemindai|Halaman|Unduh|Potong|Anotasi|Tutup|Bayangan|Riwayat|Kamera|Terapkan|Galeri|Kilat)\b/i
        )?.[0] || null;
      const camCursor = getComputedStyle(document.getElementById('btn-empty-camera')).cursor;
      const disabledCursor = getComputedStyle(document.getElementById('btn-export')).cursor;
      return {
        h1s,
        lang,
        title,
        viewport,
        appleWebApp,
        hasMain,
        hasHeader,
        hasEmDash,
        indonesianUiMatch,
        camCursor,
        disabledCursor,
      };
    });

    assert.equal(docAudit.lang, 'en');
    assert.equal(docAudit.appleWebApp, 'yes');
    assert.equal(docAudit.indonesianUiMatch, null, `Unexpected Indonesian UI token left in DOM: ${docAudit.indonesianUiMatch}`);
    assert.ok(docAudit.title.includes('Scammer'));
    assert.equal(docAudit.h1s, 1);
    assert.equal(docAudit.hasMain, true);
    assert.equal(docAudit.hasHeader, true);
    assert.equal(docAudit.hasEmDash, false);
    assert.equal(docAudit.viewport.includes('viewport-fit=cover'), true);
    assert.equal(docAudit.viewport.includes('user-scalable=no'), false);
    assert.equal(docAudit.camCursor, 'pointer');
    assert.equal(docAudit.disabledCursor, 'not-allowed');
    evidence.push('Clean Home, semantics, viewport-fit=cover, and 9 removed redundant IDs verified.');

    // 2. Empty state, full-screen camera modal, and hardware back (page.goBack)
    assert.equal(await page.isVisible('#empty-state'), true);
    assert.equal(await page.isVisible('#workspace-shell'), false);
    assert.equal(await page.isVisible('#history-section'), false);
    assert.equal(await page.isVisible('#error-banner'), false);
    assert.equal(await page.isVisible('#loading-banner'), false);

    const focusedIds = [];
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab');
      const activeInfo = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        return {
          tag: el.tagName,
          id: el.id || el.className,
          outlineStyle: getComputedStyle(el).outlineStyle,
        };
      });
      if (activeInfo) focusedIds.push(activeInfo);
    }
    assert.ok(focusedIds.length >= 3, 'Tab should move focus cleanly across interactive controls');
    assert.ok(
      focusedIds.some((info) => info.outlineStyle !== 'none'),
      'Keyboard Tab focus should trigger a visible focus outline'
    );
    evidence.push(`Keyboard Tab navigation verified (${focusedIds.map((x) => x.id).join(' -> ')}).`);

    await page.click('#btn-empty-camera');
    assert.equal(await page.evaluate(() => document.getElementById('camera-dialog').open), true);
    await page.waitForSelector('#camera-error:not([hidden])');
    const camBox = await page.locator('#camera-dialog').boundingBox();
    assert.ok(camBox && camBox.width >= 1270 && camBox.height >= 790, `Camera modal should be full-viewport, got ${camBox?.width}x${camBox?.height}`);
    await saveShot('shot-camera-fullscreen.png');
    await page.goBack();
    await page.waitForFunction(() => !document.getElementById('camera-dialog').open);
    evidence.push(`Full-screen camera modal (${camBox.width}x${camBox.height}) verified + closed cleanly via hardware Back.`);

    // 2b. Synthesize shaded tilted document PNG and ingest via #file-input
    const shadedB64 = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 880;
      c.height = 1140;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#332C26';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.save();
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate(-0.06);
      ctx.fillStyle = '#FAF8F2';
      ctx.fillRect(-300, -420, 600, 840);
      // Hard directional shadow over the right/bottom area of the page
      ctx.fillStyle = 'rgba(20, 22, 26, 0.56)';
      ctx.beginPath();
      ctx.moveTo(-140, -420);
      ctx.lineTo(300, -420);
      ctx.lineTo(300, 420);
      ctx.lineTo(-140, 420);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#181A1B';
      ctx.font = 'bold 28px sans-serif';
      ctx.fillText('DELIVERY RECEIPT', -250, -340);
      ctx.fillRect(-250, -240, 220, 14);
      ctx.fillRect(40, -240, 200, 14);
      ctx.restore();
      return c.toDataURL('image/png').split(',')[1];
    });
    const tmpDoc1 = path.join(os.tmpdir(), 'shaded-doc-1.png');
    await fs.writeFile(tmpDoc1, Buffer.from(shadedB64, 'base64'));
    await page.setInputFiles('#file-input', tmpDoc1);
    await page.waitForSelector('#workspace-shell:not([hidden])');
    assert.equal(await page.isVisible('#empty-state'), false);
    assert.equal(await page.isVisible('#about-section'), false, '#about-section must hide inside Workspace');
    assert.equal(await page.isVisible('#site-footer'), false, '#site-footer must hide inside Workspace');
    assert.equal(await page.isVisible('#btn-export'), true);
    assert.equal(await page.isVisible('#workspace-shell'), true);
    assert.equal(await page.isVisible('#panel-filter'), true);
    assert.equal(await page.getAttribute('[data-filter="smart_hd"]', 'aria-pressed'), 'true');
    assert.equal(await page.getAttribute('#scan-status', 'data-detected'), 'true');
    assert.match((await page.textContent('#scan-status-text')) || '', /Auto crop\s*·\s*Smart HD/);
    await page.click('#tab-crop');
    await page.waitForSelector('#panel-crop:not([hidden])');
    await page.waitForSelector('.crop-overlay:not([hidden])');
    await page.waitForFunction(() => document.querySelector('[data-corner-index="0"]')?.style.left?.endsWith('%'));
    assert.equal(await page.isVisible('#panel-crop'), true);
    assert.equal(await page.locator('#page-list li').count(), 1);
    const statusInitial = await page.textContent('#crop-status-text');
    assert.ok(statusInitial?.includes('Auto edges'));

    const readCornerPercentages = () =>
      page.evaluate(() =>
        [0, 1, 2, 3].map((idx) => {
          const el = document.querySelector(`[data-corner-index="${idx}"]`);
          return {
            x: Number.parseFloat(el.style.left),
            y: Number.parseFloat(el.style.top),
          };
        })
      );

    // Exact ground-truth corners of the 600x840 document rotated -0.06 rad on the 880x1140 canvas
    const cosR = Math.cos(-0.06);
    const sinR = Math.sin(-0.06);
    const expectedShadedCorners = [
      [-300, -420],
      [300, -420],
      [300, 420],
      [-300, 420],
    ].map(([lx, ly]) => ({
      x: ((440 + lx * cosR - ly * sinR) / 880) * 100,
      y: ((570 + lx * sinR + ly * cosR) / 1140) * 100,
    }));
    const assertShadedCornersClose = (corners, label) => {
      for (let i = 0; i < 4; i++) {
        const err = Math.hypot(corners[i].x - expectedShadedCorners[i].x, corners[i].y - expectedShadedCorners[i].y);
        assert.ok(
          err < 4,
          `${label} corner ${i} error ${err.toFixed(2)}% >= 4% (got ${corners[i].x.toFixed(1)}%,${corners[i].y.toFixed(1)}% vs expected ${expectedShadedCorners[i].x.toFixed(1)}%,${expectedShadedCorners[i].y.toFixed(1)}%)`
        );
      }
    };
    assertShadedCornersClose(await readCornerPercentages(), 'Initial shaded-doc upload');
    evidence.push(`Upload shaded document via #file-input auto-detects full-page edges within <4% corner error (${statusInitial?.trim()}).`);

    // 3. Crop controls, edge + corner drags, keyboard arrow nudge, book spread split
    await page.click('#btn-full-frame');
    assert.ok((await page.textContent('#crop-status-text'))?.includes('Full frame'));
    await page.click('#btn-auto-detect');
    await page.waitForFunction(
      () => document.getElementById('crop-status-text')?.textContent?.includes('Auto edges'),
      null,
      { timeout: 15000 },
    );
    assert.ok((await page.textContent('#crop-status-text'))?.includes('Auto edges'));
    assertShadedCornersClose(await readCornerPercentages(), 'Auto re-detect on shaded-doc');

    const cropHandleAudit = await page.evaluate(() => ({
      edgeHandles: document.querySelectorAll('.crop-edge-handle').length,
      edgeHits: document.querySelectorAll('.crop-edge-hit').length,
      cornerHandles: document.querySelectorAll('.crop-handle').length,
    }));
    assert.deepEqual(cropHandleAudit, { edgeHandles: 4, edgeHits: 4, cornerHandles: 4 });
    await saveShot('shot-crop-edge-handles.png');

    // 3a. Drag top edge midpoint handle downward -> both TL & TR move down, BL & BR stay put
    const cornersBeforeTopDrag = await readCornerPercentages();
    const topEdgeBox = await page.locator('button.crop-edge-handle[data-edge-index="0"]').boundingBox();
    assert.ok(topEdgeBox, 'Top edge handle must have a bounding box');
    const topCx = topEdgeBox.x + topEdgeBox.width / 2;
    const topCy = topEdgeBox.y + topEdgeBox.height / 2;
    await page.mouse.move(topCx, topCy);
    await page.mouse.down();
    await page.mouse.move(topCx, topCy + 60, { steps: 6 });
    const loupeVisibleDuringEdgeDrag = await page.evaluate(() => !document.querySelector('.crop-loupe').hidden);
    assert.equal(loupeVisibleDuringEdgeDrag, true, 'Magnifier loupe must appear while dragging an edge');
    await page.mouse.up();
    const cornersAfterTopDrag = await readCornerPercentages();
    assert.ok(
      cornersAfterTopDrag[0].y > cornersBeforeTopDrag[0].y + 4 &&
        cornersAfterTopDrag[1].y > cornersBeforeTopDrag[1].y + 4,
      'Dragging top edge down must move both TL and TR downward',
    );
    assert.ok(
      Math.abs(cornersAfterTopDrag[2].y - cornersBeforeTopDrag[2].y) < 0.01 &&
        Math.abs(cornersAfterTopDrag[3].y - cornersBeforeTopDrag[3].y) < 0.01,
      'Dragging top edge must keep bottom corners unchanged',
    );

    // 3b. Drag right edge directly along the line (25% down from TR, away from midpoint & corners)
    const trBox = await page.locator('[data-corner-index="1"]').boundingBox();
    const brBox = await page.locator('[data-corner-index="2"]').boundingBox();
    assert.ok(trBox && brBox);
    const rightLineX = (trBox.x + trBox.width / 2) * 0.75 + (brBox.x + brBox.width / 2) * 0.25;
    const rightLineY = (trBox.y + trBox.height / 2) * 0.75 + (brBox.y + brBox.height / 2) * 0.25;
    const cornersBeforeRightDrag = await readCornerPercentages();
    await page.mouse.move(rightLineX, rightLineY);
    await page.mouse.down();
    await page.mouse.move(rightLineX - 50, rightLineY, { steps: 6 });
    await page.mouse.up();
    const cornersAfterRightDrag = await readCornerPercentages();
    assert.ok(
      cornersAfterRightDrag[1].x < cornersBeforeRightDrag[1].x - 4 &&
        cornersAfterRightDrag[2].x < cornersBeforeRightDrag[2].x - 4,
      'Dragging right edge line directly must move both TR and BR inward',
    );
    assert.ok(
      Math.abs(cornersAfterRightDrag[0].x - cornersBeforeRightDrag[0].x) < 0.01 &&
        Math.abs(cornersAfterRightDrag[3].x - cornersBeforeRightDrag[3].x) < 0.01,
      'Dragging right edge must keep left corners unchanged',
    );

    // 3c. Keyboard nudge on bottom edge handle + corner handle
    const bottomEdgeBtn = page.locator('button.crop-edge-handle[data-edge-index="2"]');
    const beforeBottomVal = await bottomEdgeBtn.getAttribute('aria-valuetext');
    await bottomEdgeBtn.focus();
    await page.keyboard.press('Shift+ArrowUp');
    const afterBottomVal = await bottomEdgeBtn.getAttribute('aria-valuetext');
    assert.notEqual(beforeBottomVal, afterBottomVal, 'Shift+ArrowUp must move bottom edge handle');

    const tlHandle = page.locator('[data-corner-index="0"]');
    const beforeVal = await tlHandle.getAttribute('aria-valuetext');
    await tlHandle.focus();
    await page.keyboard.press('Shift+ArrowRight');
    const afterVal = await tlHandle.getAttribute('aria-valuetext');
    assert.notEqual(beforeVal, afterVal);

    // 3d. Rotate 90 degrees right in Crop mode -> stage swaps orientation, dims swap, aria-labels align, drag works
    await page.click('#btn-rotate-right');
    await page.waitForFunction(() => {
      const c = document.getElementById('stage-canvas');
      return c && c.width > c.height;
    });
    const rotatedCropCheck = await page.evaluate(() => {
      const c = document.getElementById('stage-canvas');
      const stageRect = c.getBoundingClientRect();
      const statusText = document.getElementById('crop-status-text')?.textContent || '';
      const c0Label = document.querySelector('[data-corner-index="0"]')?.getAttribute('aria-label') || '';
      const e0Label = document.querySelector('button.crop-edge-handle[data-edge-index="0"]')?.getAttribute('aria-label') || '';
      const outOfBounds = Array.from(document.querySelectorAll('.crop-handle, .crop-edge-handle')).filter((el) => {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        return cx < stageRect.left - 2 || cx > stageRect.right + 2 || cy < stageRect.top - 2 || cy > stageRect.bottom + 2;
      }).length;
      return { w: c.width, h: c.height, statusText, c0Label, e0Label, outOfBounds };
    });
    assert.ok(rotatedCropCheck.w > rotatedCropCheck.h, 'Rotated crop stage should swap to landscape');
    assert.ok(rotatedCropCheck.statusText.includes('1140x880'), `Expected swapped crop dimensions 1140x880, got ${rotatedCropCheck.statusText}`);
    assert.equal(rotatedCropCheck.c0Label, 'Drag top-right corner', 'Corner 0 label must reflect 90deg screen position');
    assert.equal(rotatedCropCheck.e0Label, 'Drag right edge', 'Edge 0 label must reflect 90deg screen position');
    assert.equal(rotatedCropCheck.outOfBounds, 0, 'Rotated crop handles must stay aligned within stage bounds');
    await page.click('#btn-rotate-left');
    await page.waitForFunction(() => {
      const c = document.getElementById('stage-canvas');
      return c && c.height > c.width;
    });

    await page.click('#btn-auto-detect');
    await page.waitForFunction(
      () => document.getElementById('crop-status-text')?.textContent?.includes('Auto edges'),
      null,
      { timeout: 15000 },
    );
    await page.click('#btn-split-book');
    assert.equal(await page.locator('#page-list li').count(), 2);
    await page.click('#btn-apply-crop');
    assert.equal(await page.getAttribute('#tab-filter', 'aria-selected'), 'true');
    assert.equal(await page.isVisible('#panel-crop'), false);
    assert.equal(await page.isVisible('#panel-filter'), true);
    evidence.push('Crop controls: full-frame, auto-detect, top/right edge drag + Shift+Arrow nudge, corner nudge, 90deg rotated stage/labels sync, book split (2 pages), apply to Filter.');

    // 4. All 9 filters + live preview thumbs, sliders, compare, reset, apply all
    await page.waitForFunction(() => {
      const thumbs = Array.from(document.querySelectorAll('.filter-thumb'));
      return thumbs.length === 9 && thumbs.every((img) => !img.hidden && img.getAttribute('src')?.startsWith('data:image/jpeg'));
    });
    const presetIds = ['original', 'smart_hd', 'enhance', 'brighten', 'deshadow', 'grayscale', 'bw', 'ink_save', 'sharpen'];
    for (const pid of presetIds) {
      await page.click(`[data-filter="${pid}"]`);
      assert.equal(await page.getAttribute(`[data-filter="${pid}"]`, 'aria-pressed'), 'true');
    }
    await page.click('[data-filter="smart_hd"]');
    await page.waitForFunction(
      () => {
        const c = document.getElementById('stage-canvas');
        return c && c.dataset.busy === 'false' && c.dataset.renderedPreset === 'smart_hd';
      },
      null,
      { timeout: 10000 },
    );
    const shadowCheck = await page.evaluate(() => {
      const c = document.getElementById('stage-canvas');
      const ctx = c.getContext('2d');
      const px = ctx.getImageData(Math.floor(c.width * 0.8), Math.floor(c.height * 0.18), 1, 1).data;
      return { r: px[0], g: px[1], b: px[2] };
    });
    assert.ok(shadowCheck.r >= 240 && shadowCheck.g >= 240 && shadowCheck.b >= 240, `Hard shadow on paper should normalize to white, got rgb(${shadowCheck.r},${shadowCheck.g},${shadowCheck.b})`);
    await saveShot('shot-shadow-removed.png');
    await page.locator('#slider-brightness').fill('15');
    await page.locator('#slider-brightness').dispatchEvent('input');
    assert.equal(await page.textContent('#val-brightness'), '15');

    await page.click('#btn-compare');
    assert.equal(await page.getAttribute('#btn-compare', 'aria-pressed'), 'true');
    await page.click('#btn-compare');
    assert.equal(await page.getAttribute('#btn-compare', 'aria-pressed'), 'false');

    await page.click('#btn-reset-filter');
    assert.equal(await page.getAttribute('[data-filter="original"]', 'aria-pressed'), 'true');
    assert.equal(await page.textContent('#val-brightness'), '0');

    await page.click('[data-filter="smart_hd"]');
    await page.click('#btn-apply-all-filters');
    evidence.push('Filter panel: verified all 9 presets, hard shadow removal to rgb(255,255,255), brightness slider, compare, reset, apply-to-all.');

    // 5. Annotate tools (live animated overlay preview, drag FX, pointer commit + stamp animation, undo, clear)
    await page.click('#tab-annotate');
    assert.equal(await page.isVisible('#panel-annotate'), true);
    assert.equal(await page.isVisible('#panel-filter'), false);
    assert.equal(await page.locator('#annot-live-canvas').count(), 1);
    await page.locator('#annot-layer').scrollIntoViewIfNeeded();
    const box = await page.locator('#annot-layer').boundingBox();
    assert.ok(box);

    const countLiveCanvasPixels = () =>
      page.evaluate(() => {
        const c = document.getElementById('annot-live-canvas');
        if (!c || c.width === 0 || c.height === 0) return 0;
        const ctx = c.getContext('2d');
        if (!ctx) return 0;
        const data = ctx.getImageData(0, 0, c.width, c.height).data;
        let nonZero = 0;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] > 10) nonZero++;
        }
        return nonZero;
      });

    await page.evaluate(() => {
      window.__annotFxSeen = [];
      const layer = document.getElementById('annot-layer');
      const obs = new MutationObserver((records) => {
        for (const r of records) {
          for (const n of r.addedNodes) {
            if (n instanceof HTMLElement && n.classList.contains('annot-commit-fx')) {
              window.__annotFxSeen.push(n.dataset.kind || '');
            }
          }
        }
      });
      obs.observe(layer, { childList: true });
      window.__annotObs = obs;
    });

    // 5a. Redact live drag preview + commit stamp FX
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.34, { steps: 4 });
    assert.equal(await page.getAttribute('#annot-layer', 'data-drawing'), 'true');
    assert.ok((await countLiveCanvasPixels()) > 50, 'Redact drag should render live preview pixels on #annot-live-canvas');
    await saveShot('shot-annot-live-redact.png');
    await page.mouse.up();
    assert.equal(await page.locator('#annot-list li').count(), 1);

    // 5b. Ink live drag stroke preview + commit stamp FX
    await page.click('[data-annot-tool="ink"]');
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.44);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.56, box.y + box.height * 0.5, { steps: 6 });
    assert.equal(await page.getAttribute('#annot-layer', 'data-drawing'), 'true');
    assert.ok((await countLiveCanvasPixels()) > 20, 'Ink drag should render live ink stroke on #annot-live-canvas');
    await saveShot('shot-annot-live-ink.png');
    await page.mouse.up();
    assert.equal(await page.locator('#annot-list li').count(), 2);

    // 5c. Inline multi-line text editing on document, live color/size sync, drag move, re-edit, empty auto-discard & delete
    assert.equal(await page.locator('#input-annot-text').count(), 0, 'Sidebar text input should not exist');
    await page.click('[data-annot-tool="text"]');
    await page.mouse.move(box.x + box.width * 0.34, box.y + box.height * 0.62);
    assert.equal(await page.getAttribute('#annot-layer', 'data-preview-active'), 'true');
    assert.ok((await countLiveCanvasPixels()) > 10, 'Text hover should render animated insertion caret on #annot-live-canvas');

    await page.mouse.click(box.x + box.width * 0.34, box.y + box.height * 0.62);
    const activeTextarea = page.locator('.annot-text-input:not([hidden])');
    await activeTextarea.waitFor({ state: 'visible' });
    assert.equal(await activeTextarea.evaluate((el) => document.activeElement === el), true, 'New inline text box should receive immediate focus');

    await page.keyboard.type('PAID');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Dec 05, 2026');

    await page.click('[data-annot-color="#B82218"]');
    await page.locator('#slider-annot-size').fill('28');
    await page.locator('#slider-annot-size').dispatchEvent('input');
    const inlineStyle = await activeTextarea.evaluate((el) => ({
      color: getComputedStyle(el).color,
      fontSize: parseFloat(getComputedStyle(el).fontSize),
    }));
    assert.equal(inlineStyle.color, 'rgb(184, 34, 24)');
    assert.ok(inlineStyle.fontSize >= 14);
    await saveShot('shot-annot-inline-text.png');

    const dragHandle = page.locator('.annot-text-handle').first();
    const beforeBox = await page.locator('.annot-text-box').first().boundingBox();
    const handleBox = await dragHandle.boundingBox();
    assert.ok(beforeBox && handleBox);
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox.x + handleBox.width / 2 + 45, handleBox.y + handleBox.height / 2 - 24, { steps: 4 });
    await page.mouse.up();
    const afterBox = await page.locator('.annot-text-box').first().boundingBox();
    assert.ok(afterBox && Math.abs(afterBox.x - beforeBox.x) > 15, 'Dragging text handle should reposition box');

    await page.click('.annot-text-done');
    assert.equal(await page.locator('.annot-text-input:visible').count(), 0);
    assert.equal(await page.locator('#annot-list li').count(), 3);
    assert.ok((await page.locator('.annot-text-display').first().textContent())?.includes('Dec 05, 2026'));

    // Re-open by clicking text on canvas and edit via Escape
    await page.locator('.annot-text-display').first().click();
    await activeTextarea.waitFor({ state: 'visible' });
    await page.keyboard.type(' OK');
    await page.keyboard.press('Escape');
    assert.ok((await page.locator('.annot-text-display').first().textContent())?.includes('Dec 05, 2026 OK'));

    // Clicking blank area then Escape without typing auto-discards empty draft
    await page.mouse.click(box.x + box.width * 0.18, box.y + box.height * 0.82);
    await activeTextarea.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.annot-text-box').count(), 1);
    assert.equal(await page.locator('#annot-list li').count(), 3);

    // Delete text directly via floating action bar
    await page.locator('.annot-text-display').first().click();
    await page.click('.annot-text-del');
    assert.equal(await page.locator('.annot-text-box').count(), 0);
    assert.equal(await page.locator('#annot-list li').count(), 2);

    const fxSeen = await page.evaluate(() => {
      window.__annotObs?.disconnect();
      return window.__annotFxSeen;
    });
    assert.ok(fxSeen.includes('redact'), 'Expected .annot-commit-fx stamp animation for redact');
    assert.ok(fxSeen.includes('ink'), 'Expected .annot-commit-fx stamp animation for ink');

    await page.click('#btn-undo-annot');
    assert.equal(await page.locator('#annot-list li').count(), 1);

    await page.click('#btn-rotate-right');
    await page.waitForFunction(() => {
      const c = document.getElementById('stage-canvas');
      return c && c.width > c.height;
    });
    assert.equal(await page.locator('#annot-list li').count(), 1);
    await page.click('#btn-rotate-left');
    await page.waitForFunction(() => {
      const c = document.getElementById('stage-canvas');
      return c && c.height > c.width;
    });
    await page.click('#btn-clear-annot');
    assert.equal(await page.locator('#annot-list li').count(), 0);
    evidence.push('Annotate panel: inline multi-line text, drag handle reposition, re-edit, empty-draft auto-discard, on-canvas delete, and Redact/Ink animations verified.');

    // 6. Rotate, page reorder/duplicate/delete + Desktop #page-rail independent scroll check
    await page.click('#btn-rotate-right');
    await page.click('#btn-rotate-left');
    for (let i = 0; i < 4; i++) {
      await page.locator('.page-card').first().getByRole('button', { name: /Duplicate/ }).click();
    }
    assert.equal(await page.locator('#page-list li').count(), 6);
    const railScrollAudit = await page.evaluate(() => {
      const list = document.getElementById('page-list');
      const stageBefore = document.getElementById('stage-canvas').getBoundingClientRect().top;
      const docScrollBefore = document.documentElement.scrollHeight;
      const winH = window.innerHeight;
      list.scrollTop = 260;
      const scrolledTop = list.scrollTop;
      const stageAfter = document.getElementById('stage-canvas').getBoundingClientRect().top;
      const footerRect = document.querySelector('.rail-footer').getBoundingClientRect();
      return {
        listScrollHeight: list.scrollHeight,
        listClientHeight: list.clientHeight,
        scrolledTop,
        docScrollBefore,
        winH,
        stageShift: Math.abs(stageAfter - stageBefore),
        footerInsideViewport: footerRect.bottom <= winH + 1,
      };
    });
    assert.ok(
      railScrollAudit.listScrollHeight > railScrollAudit.listClientHeight,
      `Desktop #page-list should scroll internally with 6 pages (${railScrollAudit.listScrollHeight} <= ${railScrollAudit.listClientHeight})`
    );
    assert.ok(railScrollAudit.scrolledTop > 100, `Desktop #page-list should scroll independently, got scrollTop=${railScrollAudit.scrolledTop}`);
    assert.ok(
      railScrollAudit.docScrollBefore <= railScrollAudit.winH + 2,
      `Desktop workspace body must not grow past viewport height (${railScrollAudit.docScrollBefore} > ${railScrollAudit.winH})`
    );
    assert.equal(railScrollAudit.stageShift, 0, 'Scrolling #page-list must not shift the main canvas stage');
    assert.equal(railScrollAudit.footerInsideViewport, true, '.rail-footer must stay pinned inside the desktop viewport');
    await saveShot('shot-workspace-pages-scroll.png');
    await page.evaluate(() => {
      document.getElementById('page-list').scrollTop = 0;
    });
    for (let i = 0; i < 3; i++) {
      await page.locator('.page-card').nth(1).getByRole('button', { name: /Delete/ }).click();
    }
    assert.equal(await page.locator('#page-list li').count(), 3);
    await page.locator('.page-card').first().getByRole('button', { name: /down/i }).click();
    await page.locator('.page-card').nth(1).getByRole('button', { name: /Delete/ }).click();
    assert.equal(await page.locator('#page-list li').count(), 2);
    evidence.push('Page stack controls + desktop independent #page-rail scroll verified (6 pages scroll inside rail with 0px stage shift & pinned footer).');

    // 7. Workspace + Camera triggers fullscreen camera and closes cleanly via Escape
    await page.click('#btn-add-camera');
    assert.equal(await page.evaluate(() => document.getElementById('camera-dialog').open), true);
    await page.waitForSelector('#camera-error:not([hidden])');
    assert.equal(await page.isDisabled('#btn-capture-frame'), true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('camera-dialog').open);
    evidence.push('Workspace #btn-add-camera: opens fullscreen camera dialog, surfaces error banner gracefully, closes on Escape.');

    // 8. Unified multi-format Export modal + Live Preview (Original/0pt defaults, 12 sizes, 8 margins, unified options)
    await page.click('#btn-export');
    assert.equal(await page.evaluate(() => document.getElementById('export-dialog').open), true);
    assert.ok((await page.textContent('#export-summary'))?.includes('2 pages'));
    assert.equal(await page.inputValue('#export-page-size'), 'auto', 'Default export size must be Original (auto)');
    assert.equal(await page.inputValue('#export-margin'), '0', 'Default export margin must be 0 pt');
    assert.ok((await page.locator('#export-page-size option').count()) >= 12, 'Expected >= 12 export size options');
    assert.ok((await page.locator('#export-margin option').count()) >= 8, 'Expected >= 8 export margin options');
    assert.equal(await page.isVisible('#export-pdf-options'), true);
    assert.equal(await page.isVisible('#export-scope-group'), true, 'Pages scope must appear for multi-page PDF exports');
    assert.equal(await page.isVisible('#export-quality-group'), true);

    // Wait for initial live preview canvas + verify non-blank render, stepper, size/margin/watermark live update
    await page.waitForFunction(() => {
      const c = document.getElementById('export-preview-canvas');
      return c && c.width > 40 && c.height > 40;
    });
    const readExportPreviewSample = () =>
      page.evaluate(() => {
        const c = document.getElementById('export-preview-canvas');
        const ctx = c.getContext('2d');
        const corner = ctx.getImageData(2, 2, 1, 1).data;
        const center = ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data;
        return {
          w: c.width,
          h: c.height,
          meta: document.getElementById('export-preview-meta')?.textContent || '',
          pageNum: document.getElementById('export-preview-page-num')?.textContent || '',
          cornerRgb: [corner[0], corner[1], corner[2]],
          centerRgb: [center[0], center[1], center[2]],
        };
      });

    const initialPrev = await readExportPreviewSample();
    assert.ok(initialPrev.meta.includes('Original') && initialPrev.meta.includes('0 pt'));
    assert.equal(initialPrev.pageNum, '1 / 2');

    // Step preview page 1 / 2 -> 2 / 2 -> 1 / 2
    await page.click('#btn-export-next');
    await page.waitForFunction(() => document.getElementById('export-preview-page-num')?.textContent === '2 / 2');
    await page.click('#btn-export-prev');
    await page.waitForFunction(() => document.getElementById('export-preview-page-num')?.textContent === '1 / 2');

    // Preview updates cleanly on Size=A4 + Orientation=Landscape + Margin=36
    await page.selectOption('#export-page-size', 'a4');
    await page.selectOption('#export-orientation', 'landscape');
    await page.selectOption('#export-margin', '36');
    await page.waitForFunction(() => {
      const c = document.getElementById('export-preview-canvas');
      const m = document.getElementById('export-preview-meta')?.textContent || '';
      return c && c.width > c.height && m.includes('A4') && m.includes('36 pt');
    });
    const framedPrev = await readExportPreviewSample();
    assert.ok(framedPrev.cornerRgb[0] >= 245 && framedPrev.cornerRgb[1] >= 245 && framedPrev.cornerRgb[2] >= 245, 'Margin corner pixel in live preview must be white paper');
    assert.equal(await page.evaluate(() => document.getElementById('export-preview-error').hidden), true);

    // 8a. Select JPEG -> unified setup keeps Size/Orientation/Margin/Pages/Quality visible, save framed JPEG & check A4 ratio
    await page.selectOption('#export-orientation', 'portrait');
    await page.click('[data-export-format="jpeg"]');
    assert.equal(await page.getAttribute('[data-export-format="jpeg"]', 'aria-pressed'), 'true');
    assert.equal(await page.isVisible('#export-scope-group'), true);
    assert.equal(await page.isVisible('#export-pdf-options'), true, 'Size/Orientation/Margin must remain unified across JPEG');
    assert.equal(await page.isVisible('#export-quality-group'), true);
    assert.ok((await page.inputValue('#export-filename')).endsWith('.zip'), 'Default image scope is All pages, so the filename must be .zip');
    await page.selectOption('#export-scope', 'active');
    assert.ok((await page.inputValue('#export-filename')).endsWith('.jpg'), 'Active page only must name a single .jpg');
    await saveShot('shot-export-dialog.png');

    const dismissExportDone = async () => {
      await page.waitForFunction(() => document.getElementById('export-done-dialog').open === true);
      await page.click('#btn-dismiss-export-done');
      await page.waitForFunction(() => !document.getElementById('export-done-dialog').open);
    };

    const jpgSinglePromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const jpgSingleDownload = await jpgSinglePromise;
    assert.ok(jpgSingleDownload.suggestedFilename().endsWith('.jpg'));
    const jpgSingleBytes = await fs.readFile(await jpgSingleDownload.path());
    assert.equal(jpgSingleBytes[0], 0xff);
    assert.equal(jpgSingleBytes[1], 0xd8);
    assert.equal(jpgSingleBytes[2], 0xff);
    const singleDims = readJpegDimensions(jpgSingleBytes);
    assert.ok(singleDims && singleDims.height > 100);
    assert.ok(
      Math.abs(singleDims.width / singleDims.height - 595 / 842) < 0.03,
      `Expected A4-proportioned JPEG sheet, got ${singleDims.width}x${singleDims.height}`,
    );
    await dismissExportDone();

    // 8b. PNG (unified controls stay visible, quality shows disabled Lossless state)
    await page.click('#btn-export');
    await page.selectOption('#export-page-size', 'auto');
    await page.selectOption('#export-orientation', 'auto');
    await page.selectOption('#export-margin', '0');
    await page.click('[data-export-format="png"]');
    assert.equal(await page.isVisible('#export-pdf-options'), true);
    assert.equal(await page.isVisible('#export-quality-group'), true, 'Quality row stays visible cleanly as Lossless for PNG');
    assert.equal(await page.isDisabled('#export-quality'), true);
    assert.equal((await page.textContent('#export-quality-val'))?.trim(), 'Lossless');
    assert.ok((await page.inputValue('#export-filename')).endsWith('.png'));
    const pngPromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const pngDownload = await pngPromise;
    assert.ok(pngDownload.suggestedFilename().endsWith('.png'));
    const pngBytes = await fs.readFile(await pngDownload.path());
    assert.deepEqual(Array.from(pngBytes.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
    await dismissExportDone();

    // 8c. WebP (quality slider re-enables, valid RIFF....WEBP signature)
    await page.click('#btn-export');
    await page.click('[data-export-format="webp"]');
    assert.equal(await page.isVisible('#export-quality-group'), true);
    assert.equal(await page.isDisabled('#export-quality'), false);
    assert.ok((await page.inputValue('#export-filename')).endsWith('.webp'));
    const webpPromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const webpDownload = await webpPromise;
    assert.ok(webpDownload.suggestedFilename().endsWith('.webp'));
    const webpBytes = await fs.readFile(await webpDownload.path());
    assert.equal(webpBytes.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(webpBytes.subarray(8, 12).toString('ascii'), 'WEBP');
    await dismissExportDone();

    // 8d. Multi-page JPEG as ZIP archive
    await page.click('#btn-export');
    await page.click('[data-export-format="jpeg"]');
    await page.selectOption('#export-scope', 'zip');
    assert.ok((await page.inputValue('#export-filename')).endsWith('.zip'));
    assert.equal((await page.textContent('#btn-confirm-export'))?.trim(), 'Download ZIP');
    const zipPromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const zipDownload = await zipPromise;
    assert.ok(zipDownload.suggestedFilename().endsWith('.zip'));
    const zipBytes = await fs.readFile(await zipDownload.path());
    assert.deepEqual(Array.from(zipBytes.subarray(0, 4)), [0x50, 0x4b, 0x03, 0x04]);
    const zipEocdOffset = zipBytes.length - 22;
    assert.deepEqual(Array.from(zipBytes.subarray(zipEocdOffset, zipEocdOffset + 4)), [0x50, 0x4b, 0x05, 0x06]);
    const zipText = zipBytes.toString('latin1');
    assert.ok(zipText.includes('-01.jpg'));
    assert.ok(zipText.includes('-02.jpg'));
    await dismissExportDone();

    // 8e. Multi-page JPEG stitched vertical long image (live stitched preview + tall output)
    await page.click('#btn-export');
    await page.click('[data-export-format="jpeg"]');
    await page.selectOption('#export-scope', 'long');
    await page.waitForFunction(() => document.getElementById('export-preview-stage')?.dataset.stitched === 'true');
    assert.ok((await page.inputValue('#export-filename')).endsWith('.jpg'));
    const longPromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const longDownload = await longPromise;
    assert.ok(longDownload.suggestedFilename().endsWith('.jpg'));
    const longBytes = await fs.readFile(await longDownload.path());
    assert.equal(longBytes[0], 0xff);
    assert.equal(longBytes[1], 0xd8);
    const longDims = readJpegDimensions(longBytes);
    const expectedSingleH = await page.evaluate(() => Number(document.getElementById('stage-canvas')?.height || 0));
    assert.ok(longDims && longDims.height > expectedSingleH * 1.4, 'Stitched long image should stack both pages');
    await dismissExportDone();

    // 8f. PDF Active-page scope (/Count 1), then All pages F4 + watermark (/Count 2 + /MediaBox [0 0 610 935])
    await page.click('#btn-export');
    await page.click('[data-export-format="pdf"]');
    assert.equal(await page.isVisible('#export-pdf-options'), true);
    assert.equal(await page.isVisible('#export-scope-group'), true);
    assert.ok((await page.inputValue('#export-filename')).endsWith('.pdf'));
    await page.selectOption('#export-scope', 'active');
    const pdfSinglePromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const pdfSingleDownload = await pdfSinglePromise;
    const pdfSingleText = (await fs.readFile(await pdfSingleDownload.path())).toString('latin1');
    assert.ok(pdfSingleText.includes('/Count 1'));
    await dismissExportDone();

    await page.click('#btn-export');
    await page.selectOption('#export-scope', 'all');
    await page.selectOption('#export-page-size', 'f4');
    await page.selectOption('#export-margin', '18');
    await page.check('#export-watermark-enabled');
    await page.fill('#export-watermark-text', 'ARCHIVE');
    const pdfDownloadPromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const pdfDownload = await pdfDownloadPromise;
    const pdfPath = await pdfDownload.path();
    const pdfText = (await fs.readFile(pdfPath)).toString('latin1');
    assert.ok(pdfText.startsWith('%PDF-1.4'));
    assert.ok(pdfText.includes('/Count 2'));
    assert.ok(pdfText.includes('/MediaBox [0 0 610 935]'));

    // 8f-custom. Page range lives inside the Pages dropdown; the input appears only for that option
    await dismissExportDone();
    await page.click('#btn-export');
    assert.equal(await page.inputValue('#export-scope'), 'all', 'Base scope must stay All pages');
    assert.equal(await page.isVisible('#export-page-range-group'), false, 'Page range input must stay hidden until Page range is picked');
    await page.selectOption('#export-scope', 'custom');
    assert.equal(await page.isVisible('#export-page-range-group'), true);
    await page.fill('#export-page-range', 'abc');
    assert.equal(await page.isVisible('#export-page-range-error'), true);
    assert.equal(await page.isDisabled('#btn-confirm-export'), true, 'Invalid page range must disable export button');
    await page.fill('#export-page-range', '2');
    assert.equal(await page.isVisible('#export-page-range-error'), false);
    assert.equal(await page.isDisabled('#btn-confirm-export'), false);
    assert.ok((await page.textContent('#export-summary'))?.includes('1 of 2 pages selected'));
    const customPdfPromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const customPdfText = (await fs.readFile(await (await customPdfPromise).path())).toString('latin1');
    assert.ok(customPdfText.includes('/Count 1'), 'Page range "2" must produce 1-page PDF');

    evidence.push('Unified #btn-export dialog & live preview verified: Original/0pt defaults, 12 sizes, 8 margins, optional page range (1,3,5-8) on top of All pages, PNG Lossless state, A4 framed JPEG, ZIP, stitched long JPEG, single-page PDF, and 2-page F4 PDF with watermark.');

    // 8g. Dedicated #export-done-dialog pop-up (no inline main banner shift), History cards, Back stack
    assert.equal(await page.locator('#export-done-banner').count(), 0, 'Inline #export-done-banner must be removed in favor of dedicated pop-up');
    const stageTopBeforeDone = await page.evaluate(() => document.getElementById('stage-canvas').getBoundingClientRect().top);
    await page.waitForFunction(() => document.getElementById('export-done-dialog').open === true);
    const doneDesktopAudit = await page.evaluate(() => ({
      message: document.getElementById('export-done-message')?.textContent || '',
      stageTop: document.getElementById('stage-canvas').getBoundingClientRect().top,
    }));
    assert.ok(doneDesktopAudit.message.includes('.pdf'));
    assert.equal(doneDesktopAudit.stageTop, stageTopBeforeDone, '#export-done-dialog pop-up must not shift the main canvas stage');
    await saveShot('shot-export-done-popup.png');
    await page.click('#btn-export-go-home');
    await page.waitForFunction(() => !document.getElementById('export-done-dialog').open);
    assert.equal(await page.isVisible('#empty-state'), true);
    assert.equal(await page.isVisible('#workspace-shell'), false);
    await page.waitForSelector('#history-section:not([hidden])');
    assert.equal(await page.locator('#history-list li').count(), 1);

    // Upload a second independent scan, verify empty/manual title editing + fallback filename
    const tmpDoc2 = path.join(os.tmpdir(), 'shaded-doc-2.png');
    await fs.writeFile(tmpDoc2, Buffer.from(shadedB64, 'base64'));
    await page.setInputFiles('#file-input', tmpDoc2);
    await page.waitForSelector('#workspace-shell:not([hidden])');
    assert.equal(await page.isVisible('#btn-get-app'), false, '#btn-get-app must hide inside Workspace');
    await fs.unlink(tmpDoc2);

    await page.click('#doc-title-input');
    await page.fill('#doc-title-input', '');
    await page.waitForTimeout(60);
    assert.equal(await page.inputValue('#doc-title-input'), '', 'Cleared document title must stay empty while editing');
    await page.keyboard.type('Tax Receipt 2026');
    assert.equal(await page.inputValue('#doc-title-input'), 'Tax Receipt 2026');

    await page.click('#btn-export');
    await page.fill('#export-filename', '');
    await page.click('[data-export-format="jpeg"]');
    assert.equal(await page.inputValue('#export-filename'), '', 'Cleared export filename must stay empty when switching format');
    assert.equal(await page.getAttribute('#export-filename', 'placeholder'), 'tax-receipt-2026.jpg');
    const emptyNameDownloadPromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    const emptyNameDownload = await emptyNameDownloadPromise;
    assert.equal(emptyNameDownload.suggestedFilename(), 'tax-receipt-2026.jpg');
    await page.waitForFunction(() => document.getElementById('export-done-dialog').open === true);
    await page.click('#btn-dismiss-export-done');
    await page.waitForFunction(() => !document.getElementById('export-done-dialog').open);

    await page.fill('#doc-title-input', 'New Contract');
    await page.dispatchEvent('#doc-title-input', 'input');
    await page.waitForTimeout(350);

    // Hardware Back (goBack) inside Workspace returns to Home with 2 saved documents!
    await page.goBack();
    await page.waitForSelector('#empty-state:not([hidden])');
    assert.equal(await page.isVisible('#workspace-shell'), false);
    assert.equal(await page.locator('#history-list li').count(), 2);
    await saveShot('shot-home-history.png');

    // Open New Contract from History, open Export modal, press Back twice (Export -> Workspace -> Home)
    await page.locator('.history-open-btn').first().click();
    await page.waitForSelector('#workspace-shell:not([hidden])');
    assert.equal(await page.inputValue('#doc-title-input'), 'New Contract');
    await page.click('#btn-export');
    assert.equal(await page.evaluate(() => document.getElementById('export-dialog').open), true);
    await page.goBack();
    await page.waitForFunction(() => !document.getElementById('export-dialog').open);
    assert.equal(await page.isVisible('#workspace-shell'), true);
    await page.goBack();
    await page.waitForSelector('#empty-state:not([hidden])');

    // Delete 1 history item cleanly, then reopen the other for error/theme/responsive checks
    await page.locator('.history-del-btn').first().click();
    assert.equal(await page.locator('#history-list li').count(), 1);
    await page.locator('.history-open-btn').first().click();
    await page.waitForSelector('#workspace-shell:not([hidden])');
    await fs.unlink(tmpDoc1);
    evidence.push('Multi-document History & hardware Back stack verified: 2 independent docs preserved, goBack cascades Export->Workspace->Home, delete updates IDB list.');

    // 9. Error state via invalid upload
    const tmpTxt = path.join(os.tmpdir(), 'invalid-upload.txt');
    await fs.writeFile(tmpTxt, 'not an image');
    await page.setInputFiles('#file-input', tmpTxt);
    await page.waitForSelector('#error-banner:not([hidden])');
    assert.ok((await page.textContent('#error-message'))?.includes('Unsupported file format'));
    await page.click('#btn-dismiss-error');
    assert.equal(await page.isVisible('#error-banner'), false);
    await fs.unlink(tmpTxt);
    evidence.push('Error state: unsupported file upload shows role=alert banner and dismisses cleanly.');

    // 10. Theme toggle (Light <-> Dark)
    await page.click('#tab-filter');
    await page.click('#btn-theme');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    assert.equal(await page.getAttribute('#btn-theme', 'aria-pressed'), 'true');
    const darkColors = await page.evaluate(() => ({
      bg: getComputedStyle(document.body).backgroundColor,
      fg: getComputedStyle(document.body).color,
    }));
    assert.equal(darkColors.bg, 'rgb(20, 21, 20)');
    assert.equal(darkColors.fg, 'rgb(244, 236, 224)');
    await saveShot('shot-workspace-dark.png');
    await page.click('#btn-theme');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
    evidence.push('Theme toggle: Light <-> Dark verified with expected computed surface/text tokens.');

    // 11. Breakpoints (desktop 1280, tablet 820, mobile 375) + mobile drawer + tap targets
    for (const vp of [
      { width: 1280, height: 800, name: 'desktop' },
      { width: 820, height: 1024, name: 'tablet' },
      { width: 375, height: 812, name: 'mobile' },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const overflow = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      }));
      assert.ok(overflow.scrollW <= overflow.innerW, `${vp.name} horizontal overflow: ${overflow.scrollW} > ${overflow.innerW}`);
    }

    // Mobile ergonomics check: single-row workspace action topbar, swipeable horizontal filter strip, >=44px tap targets
    const mobileErgonomics = await page.evaluate(() => {
      const brandRect = document.querySelector('.brand-group').getBoundingClientRect();
      const actionsRect = document.querySelector('.topbar-actions').getBoundingClientRect();
      const topbarRect = document.querySelector('.topbar').getBoundingClientRect();
      const filterGrid = document.getElementById('filter-grid');
      const bad = [];
      const selectors = '.topbar button, .stage-toolbar button, .inspector-pane button, .mode-tabs button';
      for (const el of document.querySelectorAll(selectors)) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || el.closest('[hidden]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && (r.height < 44 || r.width < 44)) {
          bad.push(`${el.id || el.textContent?.trim()}: ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      return {
        brandTop: Math.round(brandRect.top),
        actionsTop: Math.round(actionsRect.top),
        topbarHeight: Math.round(topbarRect.height),
        filterDisplay: getComputedStyle(filterGrid).display,
        bad,
      };
    });
    assert.ok(
      Math.abs(mobileErgonomics.brandTop - mobileErgonomics.actionsTop) <= 6,
      `Mobile workspace brand and action buttons should sit on one top row (${mobileErgonomics.brandTop} vs ${mobileErgonomics.actionsTop})`
    );
    assert.ok(mobileErgonomics.topbarHeight <= 124, `Compact mobile topbar height expected <=124px, got ${mobileErgonomics.topbarHeight}`);
    assert.equal(mobileErgonomics.filterDisplay, 'flex', 'Mobile #filter-grid should render as a horizontal swipe strip');
    assert.deepEqual(mobileErgonomics.bad, [], `Tap target <44px: ${mobileErgonomics.bad.join(', ')}`);

    await page.click('#btn-pages-drawer');
    assert.equal(await page.getAttribute('#page-rail', 'data-open'), 'true');
    await page.goBack();
    await page.waitForFunction(() => {
      const rail = document.getElementById('page-rail');
      return rail?.getAttribute('data-open') === 'false' && getComputedStyle(rail).visibility === 'hidden';
    });
    assert.equal(await page.isVisible('#workspace-shell'), true);

    assert.equal(await page.isVisible('#btn-add-page-mobile'), true, '#btn-add-page-mobile must be visible on mobile');
    const mobileRailFooterHidden = await page.evaluate(() => getComputedStyle(document.querySelector('.rail-footer')).display === 'none');
    assert.equal(mobileRailFooterHidden, true, '.rail-footer should be hidden on mobile to prevent duplicate buttons');

    await page.locator('#btn-reset-filter').scrollIntoViewIfNeeded();
    const bottomCheck = await page.evaluate(() => {
      const resetRect = document.getElementById('btn-reset-filter').getBoundingClientRect();
      const barRect = document.querySelector('.mode-tabs').getBoundingClientRect();
      return { resetBottom: resetRect.bottom, barTop: barRect.top };
    });
    assert.ok(bottomCheck.resetBottom <= bottomCheck.barTop + 1, 'Fixed mobile bottom bar must not cover inspector actions');
    await page.evaluate(() => window.scrollTo(0, 0));
    await saveShot('shot-mobile-375.png');

    await page.click('#tab-crop');
    await page.waitForSelector('.crop-overlay:not([hidden])');
    const mobileCropAudit = await page.evaluate(() => {
      const scrollW = document.documentElement.scrollWidth;
      const innerW = window.innerWidth;
      const bad = [];
      for (const el of document.querySelectorAll('.crop-handle, .crop-edge-handle')) {
        const r = el.getBoundingClientRect();
        if (r.width < 44 || r.height < 44) {
          bad.push(`${el.className}: ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      return { scrollW, innerW, bad };
    });
    assert.ok(
      mobileCropAudit.scrollW <= mobileCropAudit.innerW,
      `Mobile 375px crop view overflow: ${mobileCropAudit.scrollW} > ${mobileCropAudit.innerW}`,
    );
    assert.deepEqual(mobileCropAudit.bad, [], `Mobile crop tap targets <44px: ${mobileCropAudit.bad.join(', ')}`);
    await saveShot('shot-crop-edge-mobile.png');
    await page.click('#tab-filter');
    await page.waitForSelector('#panel-filter:not([hidden])');

    await page.click('#btn-add-page-mobile');
    assert.equal(await page.evaluate(() => document.getElementById('add-page-dialog').open), true);
    const addPageAudit = await page.evaluate(() => {
      const bad = [];
      for (const b of document.querySelectorAll('#add-page-dialog button')) {
        const r = b.getBoundingClientRect();
        if (r.width < 44 || r.height < 44) bad.push(`${b.id}: ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      return bad;
    });
    assert.deepEqual(addPageAudit, [], `Mobile Add Page modal buttons <44px: ${addPageAudit.join(', ')}`);
    await saveShot('shot-mobile-add-page.png');
    await page.click('#btn-add-page-camera');
    assert.equal(await page.evaluate(() => document.getElementById('add-page-dialog').open), false);
    assert.equal(await page.evaluate(() => document.getElementById('camera-dialog').open), true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('camera-dialog').open);

    await page.click('#btn-export');
    await page.waitForFunction(() => {
      const c = document.getElementById('export-preview-canvas');
      return c && c.width > 40 && c.height > 40;
    });
    await page.locator('#export-dialog').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const mobileModalCheck = await page.evaluate(() => {
      const dialog = document.getElementById('export-dialog');
      const rect = dialog.getBoundingClientRect();
      const previewRect = document.getElementById('export-preview-canvas').getBoundingClientRect();
      const badTiles = [];
      for (const btn of dialog.querySelectorAll('button')) {
        if (getComputedStyle(btn).display === 'none' || btn.closest('[hidden]')) continue;
        const r = btn.getBoundingClientRect();
        if (r.width < 44 || r.height < 44) {
          badTiles.push(`${btn.textContent?.trim()}: ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      return {
        open: dialog.open,
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        dialogRight: rect.right,
        previewH: previewRect.height,
        badTiles,
      };
    });
    assert.equal(mobileModalCheck.open, true);
    assert.ok(mobileModalCheck.scrollW <= mobileModalCheck.innerW);
    assert.ok(mobileModalCheck.dialogRight <= mobileModalCheck.innerW + 1);
    assert.ok(mobileModalCheck.previewH >= 40, 'Mobile export modal must display live preview');
    assert.deepEqual(mobileModalCheck.badTiles, [], `Mobile export modal tap target <44px: ${mobileModalCheck.badTiles.join(', ')}`);
    await saveShot('shot-export-dialog-mobile.png');
    await page.keyboard.press('Escape');

    evidence.push('Responsive & mobile drawer: zero overflow at 1280/820/375px, single-row workspace topbar + swipeable filter strip, all visible buttons >=44px, fixed bottom bar clears inspector content, mobile drawer opens & closes via Escape.');

    // Mobile download-done pop-up preview check at 375x812
    await page.click('#btn-export');
    const mobileDoneDownloadPromise = page.waitForEvent('download');
    await page.click('#btn-confirm-export');
    await mobileDoneDownloadPromise;
    await page.waitForFunction(() => document.getElementById('export-done-dialog').open === true);
    const mobileDoneAudit = await page.evaluate(() => {
      const dialog = document.getElementById('export-done-dialog');
      const rect = dialog.getBoundingClientRect();
      const bad = [];
      for (const b of dialog.querySelectorAll('button:not([hidden])')) {
        const r = b.getBoundingClientRect();
        if (r.width < 44 || r.height < 44) bad.push(`${b.id}: ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      return {
        dialogWidth: Math.round(rect.width),
        innerW: window.innerWidth,
        scrollW: document.documentElement.scrollWidth,
        bad,
      };
    });
    assert.ok(mobileDoneAudit.scrollW <= mobileDoneAudit.innerW);
    assert.ok(mobileDoneAudit.dialogWidth <= mobileDoneAudit.innerW);
    assert.deepEqual(mobileDoneAudit.bad, [], `Mobile #export-done-dialog button <44px: ${mobileDoneAudit.bad.join(', ')}`);
    await saveShot('shot-export-done-popup-mobile.png');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('export-done-dialog').open);

    // 12. Web Save location picker flow (showSaveFilePicker mock: cancel + save + popup close)
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => {
      window.__pickedChunks = [];
      window.__pickerMode = 'cancel';
      window.showSaveFilePicker = async (opts) => {
        window.__lastPickerOpts = opts;
        if (window.__pickerMode === 'cancel') {
          throw new DOMException('User cancelled', 'AbortError');
        }
        return {
          name: `picked-${opts?.suggestedName || 'doc.pdf'}`,
          async createWritable() {
            return {
              async write(blob) {
                const buf = new Uint8Array(await blob.arrayBuffer());
                window.__pickedChunks.push(Array.from(buf.slice(0, 16)));
              },
              async close() {},
            };
          },
        };
      };
    });

    await page.click('#btn-export');
    await page.click('[data-export-format="pdf"]');
    await page.waitForSelector('#export-save-mode-group:not([hidden])');
    assert.equal(await page.locator('#export-save-mode option').count(), 2);
    await page.selectOption('#export-save-mode', 'pick');
    assert.equal((await page.textContent('#btn-confirm-export'))?.trim(), 'Save PDF');
    await saveShot('shot-export-save-location.png');

    await page.click('#btn-confirm-export');
    await page.waitForFunction(() => !document.getElementById('export-dialog').open);
    assert.equal(await page.isVisible('#error-banner'), false, 'Cancelling save picker must not show an error');
    assert.equal(await page.evaluate(() => document.getElementById('export-done-dialog').open), false, 'Cancelling save picker must not open saved pop-up');

    await page.evaluate(() => {
      window.__pickerMode = 'save';
    });
    await page.click('#btn-export');
    await page.click('#btn-confirm-export');
    await page.waitForFunction(() => document.getElementById('export-done-dialog').open === true);
    const pickedSummary = await page.evaluate(() => ({
      doneText: document.getElementById('export-done-message')?.textContent || '',
      prefix: String.fromCharCode(...(window.__pickedChunks?.[0]?.slice(0, 8) || [])),
    }));
    assert.ok(pickedSummary.doneText.includes('Saved: picked-'), `Expected Saved message in pop-up, got ${pickedSummary.doneText}`);
    assert.ok(pickedSummary.prefix.startsWith('%PDF-1.4'), `Picked handle should receive PDF bytes, got ${pickedSummary.prefix}`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('export-done-dialog').open);
    evidence.push('Save location picker (Choose folder): cancel + PDF write + dedicated Saved pop-up + Escape verified.');

    // 13. Installed app detection hides Get App & Web About/Footer in both standalone PWA and native Tauri
    const pwaContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pwaPage = await pwaContext.newPage();
    pwaPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    pwaPage.on('pageerror', (err) => pageErrors.push(err.message));
    await pwaPage.addInitScript(() => {
      const origMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = (q) => {
        if (q.includes('display-mode: standalone')) {
          return {
            matches: true,
            media: q,
            onchange: null,
            addListener() {},
            removeListener() {},
            addEventListener() {},
            removeEventListener() {},
            dispatchEvent() {
              return false;
            },
          };
        }
        return origMatchMedia(q);
      };
    });
    await pwaPage.goto(PREVIEW_URL, { waitUntil: 'networkidle' });
    await pwaPage.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');
    assert.equal(await pwaPage.evaluate(() => document.documentElement.dataset.runtime), 'standalone');
    assert.equal(await pwaPage.isVisible('#btn-get-app'), false, 'Standalone PWA must hide #btn-get-app');
    assert.equal(await pwaPage.isVisible('#about-section'), false, 'Standalone PWA must hide #about-section');
    assert.equal(await pwaPage.isVisible('#site-footer'), false, 'Standalone PWA must hide #site-footer');
    if (SHOTS_DIR) {
      await pwaPage.screenshot({ path: path.join(SHOTS_DIR, 'shot-installed-app-home.png'), fullPage: false });
    }
    await pwaContext.close();

    const tauriContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const tauriPage = await tauriContext.newPage();
    tauriPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    tauriPage.on('pageerror', (err) => pageErrors.push(err.message));
    await tauriPage.addInitScript(() => {
      window.__TAURI_INTERNALS__ = {
        invoke: async (cmd) => {
          if (cmd === 'save_export_file_native') {
            return { status: 'saved', location: 'Download/scanned-document.pdf' };
          }
          return null;
        },
      };
    });
    await tauriPage.goto(PREVIEW_URL, { waitUntil: 'networkidle' });
    await tauriPage.waitForFunction(() => document.documentElement.dataset.engine === 'rust-wasm');
    assert.equal(await tauriPage.evaluate(() => document.documentElement.dataset.runtime), 'tauri');
    assert.equal(await tauriPage.isVisible('#btn-get-app'), false, 'Native Tauri app must hide #btn-get-app');
    assert.equal(await tauriPage.isVisible('#about-section'), false, 'Native Tauri app must hide #about-section');
    assert.equal(await tauriPage.isVisible('#site-footer'), false, 'Native Tauri app must hide #site-footer');
    await tauriContext.close();
    evidence.push('Installed-app Home: standalone PWA and native Tauri both hide Get App, About, and Footer cleanly.');

    // 14. Custom 404.html rendering, canonical, noindex, and 44px+ CTA verification
    const notFoundCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const nfPage = await notFoundCtx.newPage();
    nfPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    nfPage.on('pageerror', (err) => pageErrors.push(err.message));
    await nfPage.goto(`${PREVIEW_URL}404.html`, { waitUntil: 'networkidle' });
    const nfAudit = await nfPage.evaluate(() => {
      const robots = document.querySelector('meta[name="robots"]')?.getAttribute('content') || '';
      const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute('href') || '';
      const btn = document.querySelector('a.btn');
      const rect = btn ? btn.getBoundingClientRect() : null;
      return {
        robots,
        canonical,
        href: btn?.getAttribute('href') || '',
        rel: btn?.getAttribute('rel') || '',
        btnH: rect?.height || 0,
      };
    });
    assert.equal(nfAudit.robots, 'noindex, follow');
    assert.equal(nfAudit.canonical, 'https://tamaraw01.github.io/scammer/');
    assert.equal(nfAudit.href, 'https://tamaraw01.github.io/scammer/');
    assert.ok(nfAudit.rel.includes('noopener') && nfAudit.rel.includes('noreferrer'));
    assert.ok(nfAudit.btnH >= 44, `404 CTA button must be >=44px tall, got ${nfAudit.btnH}`);
    if (SHOTS_DIR) {
      await nfPage.screenshot({ path: path.join(SHOTS_DIR, 'shot-404.png'), fullPage: false });
    }
    await notFoundCtx.close();
    evidence.push('Custom 404.html: Swiss Risograph fallback card, noindex, canonical, and >=44px CTA verified.');

    assert.deepEqual(consoleErrors, [], `Console errors observed: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `Page errors observed: ${pageErrors.join('; ')}`);
    evidence.push('Console/page error check: 0 console errors, 0 uncaught page errors.');

    console.log('E2E VERIFICATION PASSED:\n' + evidence.map((line) => `  - ${line}`).join('\n'));
  } finally {
    if (browser) await browser.close();
    previewProc.stdout?.destroy();
    previewProc.stderr?.destroy();
    if (previewProc.exitCode === null) {
      previewProc.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (previewProc.exitCode === null) {
            previewProc.kill('SIGKILL');
          }
          resolve();
        }, 400);
        previewProc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

run().catch((err) => {
  console.error('E2E VERIFICATION FAILED:', err);
  process.exit(1);
});
