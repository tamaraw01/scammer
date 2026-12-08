import { applyFilterPipeline, rotateRgba } from './filters';
import { computeOutputDimensions, detectDocumentCorners, warpPerspective } from './geometry';
import { exportPagesToPdf, type RenderedPdfPage } from './pdfExporter';
import {
  DEFAULT_ADJUSTMENTS,
  FILTER_META,
  type Adjustments,
  type FilterPreset,
  type PdfExportOptions,
  type PdfPageSize,
  type Point,
  type Quad,
  type Rotation,
} from './types';

export type RustEngineKind = 'rust-native' | 'rust-wasm' | 'ts-fallback';

interface WasmExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  result_ptr(): number;
  result_len(): number;
  result_width(): number;
  result_height(): number;
  free_result(): void;
  detect_corners_rgba(ptr: number, width: number, height: number): number;
  process_page_rgba(
    ptr: number,
    srcW: number,
    srcH: number,
    tlX: number,
    tlY: number,
    trX: number,
    trY: number,
    brX: number,
    brY: number,
    blX: number,
    blY: number,
    maxDim: number,
    preset: number,
    brightness: number,
    contrast: number,
    sharpness: number,
    rotation: number,
  ): number;
  warp_rotate_rgba(
    ptr: number,
    srcW: number,
    srcH: number,
    tlX: number,
    tlY: number,
    trX: number,
    trY: number,
    brX: number,
    brY: number,
    blX: number,
    blY: number,
    maxDim: number,
    rotation: number,
  ): number;
  apply_preset_rgba(ptr: number, width: number, height: number, preset: number): number;
  apply_adjustments_rgba(
    ptr: number,
    width: number,
    height: number,
    brightness: number,
    contrast: number,
    sharpness: number,
  ): number;
  export_pdf_pack(ptr: number, len: number): number;
}

interface TauriInternals {
  invoke<T = unknown>(
    cmd: string,
    payload?: unknown,
    options?: { headers?: Record<string, string> },
  ): Promise<T>;
}

const PRESET_TO_CODE: Record<FilterPreset, number> = {
  original: 0,
  smart_hd: 1,
  enhance: 2,
  brighten: 3,
  deshadow: 4,
  grayscale: 5,
  bw: 6,
  ink_save: 7,
  sharpen: 8,
};

const PAGE_SIZE_CODE: Record<PdfPageSize, number> = {
  auto: 0,
  a4: 1,
  letter: 2,
  legal: 3,
  f4: 4,
  a5: 5,
  a3: 6,
  b5: 7,
  executive: 8,
  a6: 9,
  photo_4x6: 10,
  square: 11,
};
const ORIENTATION_CODE = { auto: 0, portrait: 1, landscape: 2 } as const;

let activeKind: RustEngineKind = 'ts-fallback';
let wasmExports: WasmExports | null = null;
let initPromise: Promise<RustEngineKind> | null = null;

interface WorkerPendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

let worker: Worker | null = null;
let workerReady = false;
let workerSeq = 0;
const pendingWorkerCalls = new Map<number, WorkerPendingCall>();
const workerKnownSources: string[] = [];

export type NativeSaveMode = 'pick' | 'quick';

export interface NativeSaveResult {
  status: 'saved' | 'cancelled';
  location: string;
}

function getTauriInternals(): TauriInternals | null {
  if (typeof window === 'undefined') return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === 'function' ? internals : null;
}

export function isTauriRuntime(): boolean {
  if (getTauriInternals() !== null) return true;
  if (typeof window === 'undefined') return false;
  if ((window as unknown as { __TAURI__?: unknown }).__TAURI__) return true;
  const proto = window.location?.protocol || '';
  const host = window.location?.hostname || '';
  return proto === 'tauri:' || host === 'tauri.localhost' || host.endsWith('.tauri.localhost');
}

export function isAndroidDevice(): boolean {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
  if (typeof document !== 'undefined' && document.referrer.startsWith('android-app://')) return true;
  if (typeof window.matchMedia !== 'function') return false;
  for (const mode of ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay']) {
    if (window.matchMedia(`(display-mode: ${mode})`).matches) return true;
  }
  return false;
}

export function isInstalledApp(): boolean {
  return isTauriRuntime() || isStandalonePwa();
}

function isAndroidUserAgent(): boolean {
  return isAndroidDevice();
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

function toUint8ArrayResponse(resp: unknown): Uint8Array {
  if (resp instanceof Uint8Array) return resp;
  if (resp instanceof ArrayBuffer) return new Uint8Array(resp);
  if (Array.isArray(resp)) return new Uint8Array(resp as number[]);
  throw new Error('Unexpected binary IPC response format');
}

function markWorkerSourceKnown(key?: string): void {
  if (!key) return;
  const idx = workerKnownSources.indexOf(key);
  if (idx >= 0) workerKnownSources.splice(idx, 1);
  workerKnownSources.push(key);
  while (workerKnownSources.length > 2) {
    workerKnownSources.shift();
  }
}

function forgetWorkerSource(key?: string): void {
  if (!key) return;
  const idx = workerKnownSources.indexOf(key);
  if (idx >= 0) workerKnownSources.splice(idx, 1);
}

function isWorkerSourceKnown(key?: string): key is string {
  return Boolean(key && workerKnownSources.includes(key));
}

function teardownWorker(reason?: string): void {
  const err = new Error(reason || 'WASM worker terminated');
  for (const pending of pendingWorkerCalls.values()) {
    pending.reject(err);
  }
  pendingWorkerCalls.clear();
  workerKnownSources.length = 0;
  workerReady = false;
  if (worker) {
    worker.terminate();
    worker = null;
  }
}

function callWorker<T>(payload: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
  if (!worker) {
    return Promise.reject(new Error('Worker unavailable'));
  }
  const id = ++workerSeq;
  return new Promise<T>((resolve, reject) => {
    pendingWorkerCalls.set(id, {
      resolve: resolve as (v: unknown) => void,
      reject,
    });
    try {
      worker!.postMessage({ ...payload, id }, transfer);
    } catch (err) {
      pendingWorkerCalls.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

async function startWasmWorker(wasmBytes: ArrayBuffer): Promise<boolean> {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') {
    return false;
  }

  let candidate: Worker;
  try {
    candidate = new Worker(new URL('./engineWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return false;
  }

  worker = candidate;
  workerReady = false;

  candidate.addEventListener('message', (event: MessageEvent<{ id: number; ok: boolean; error?: string }>) => {
    const data = event.data;
    const pending = pendingWorkerCalls.get(data.id);
    if (!pending) return;
    pendingWorkerCalls.delete(data.id);
    if (data.ok) {
      pending.resolve(data);
    } else {
      pending.reject(new Error(data.error || 'Worker operation failed'));
    }
  });

  candidate.addEventListener('error', (e) => {
    teardownWorker(e.message || 'Worker error');
  });

  candidate.addEventListener('messageerror', () => {
    teardownWorker('Worker message serialization error');
  });

  try {
    const copy = wasmBytes.slice(0);
    await Promise.race([
      callWorker({ op: 'init', wasmBytes: copy }, [copy]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Worker init timeout')), 5000)),
    ]);
    workerReady = true;
    return true;
  } catch {
    teardownWorker('Worker init failed');
    return false;
  }
}

async function fetchBrowserWasmBytes(): Promise<ArrayBuffer | null> {
  if (typeof fetch !== 'function') return null;
  const envBase =
    typeof import.meta !== 'undefined' && (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL;
  const base = envBase || './';
  const wasmUrl = `${base.endsWith('/') ? base : `${base}/`}wasm/scammer_wasm.wasm`;
  try {
    const res = await fetch(wasmUrl);
    if (!res.ok) return null;
    return await res.arrayBuffer();
  } catch {
    return null;
  }
}

async function loadWasmInNode(): Promise<WasmExports | null> {
  if (typeof WebAssembly === 'undefined') return null;
  const nodeProc = (globalThis as unknown as { process?: { versions?: { node?: string }; cwd(): string } }).process;
  if (typeof window !== 'undefined' || !nodeProc?.versions?.node) return null;

  try {
    const nodeFsMod = 'node:fs/promises';
    const nodePathMod = 'node:path';
    const fs = await import(/* @vite-ignore */ nodeFsMod);
    const path = await import(/* @vite-ignore */ nodePathMod);
    const wasmPath = path.resolve(nodeProc.cwd(), 'public', 'wasm', 'scammer_wasm.wasm');
    const wasmBytes = await fs.readFile(wasmPath);
    const instantiated = await WebAssembly.instantiate(wasmBytes);
    return instantiated.instance.exports as unknown as WasmExports;
  } catch {
    return null;
  }
}

export async function initRustEngine(): Promise<RustEngineKind> {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const nodeExports = await loadWasmInNode();
    if (nodeExports && typeof nodeExports.process_page_rgba === 'function') {
      wasmExports = nodeExports;
      activeKind = 'rust-wasm';
      return activeKind;
    }

    if (typeof WebAssembly !== 'undefined') {
      const bytes = await fetchBrowserWasmBytes();
      if (bytes) {
        const started = await startWasmWorker(bytes);
        if (started) {
          activeKind = 'rust-wasm';
          return activeKind;
        }
        try {
          const instantiated = await WebAssembly.instantiate(bytes);
          const exports = instantiated.instance.exports as unknown as WasmExports;
          if (typeof exports.process_page_rgba === 'function') {
            wasmExports = exports;
            activeKind = 'rust-wasm';
            return activeKind;
          }
        } catch {
          // Fall through cleanly below.
        }
      }
    }

    if (getTauriInternals()) {
      activeKind = 'rust-native';
      return activeKind;
    }

    activeKind = 'ts-fallback';
    return activeKind;
  })();

  return initPromise;
}

export function getActiveEngineKind(): RustEngineKind {
  return activeKind;
}

export function clearEngineCaches(keepKeys?: ReadonlySet<string>): void {
  if (!keepKeys || keepKeys.size === 0) {
    workerKnownSources.length = 0;
  } else {
    for (let i = workerKnownSources.length - 1; i >= 0; i--) {
      if (!keepKeys.has(workerKnownSources[i])) {
        workerKnownSources.splice(i, 1);
      }
    }
  }

  if (worker && workerReady) {
    const id = ++workerSeq;
    try {
      worker.postMessage({
        id,
        op: 'clearCache',
        keepKeys: keepKeys ? Array.from(keepKeys) : undefined,
      });
    } catch {
      // Ignore closed worker state.
    }
  }
}

export function resetRustEngineForTest(): void {
  teardownWorker('Reset for test');
  activeKind = 'ts-fallback';
  wasmExports = null;
  initPromise = null;
}

function copyIntoWasm(wasm: WasmExports, data: Uint8Array): number {
  const ptr = wasm.alloc(data.byteLength);
  if (!ptr) {
    throw new Error('WASM allocation failed');
  }
  new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

function takeWasmResultBytes(wasm: WasmExports): { data: Uint8Array; width: number; height: number } {
  const ptr = wasm.result_ptr();
  const len = wasm.result_len();
  const width = wasm.result_width();
  const height = wasm.result_height();
  const copied = len > 0 && ptr !== 0 ? new Uint8Array(wasm.memory.buffer, ptr, len).slice() : new Uint8Array(0);
  wasm.free_result();
  return { data: copied, width, height };
}

export async function detectDocumentCornersAccelerated(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<{ corners: Quad; confidence: 'detected' | 'fallback' }> {
  await initRustEngine();
  const raw = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);

  if (activeKind === 'rust-wasm' && worker && workerReady) {
    try {
      const copy = raw.slice();
      const res = await callWorker<{ corners: Quad; confidence: 'detected' | 'fallback' }>(
        { op: 'detectCorners', buffer: copy.buffer, width, height },
        [copy.buffer],
      );
      if (res?.corners?.length === 4) {
        return { corners: res.corners, confidence: res.confidence };
      }
    } catch {
      // Fall back to main-thread WASM or TS detector cleanly.
    }
  }

  const tauri = getTauriInternals();
  if (activeKind === 'rust-native' && tauri) {
    try {
      const dto = await (isAndroidUserAgent()
        ? tauri.invoke<{ corners: Point[]; confidence: 'detected' | 'fallback' }>('detect_corners_native', {
            payloadB64: uint8ToBase64(raw),
            width,
            height,
          })
        : tauri.invoke<{ corners: Point[]; confidence: 'detected' | 'fallback' }>('detect_corners_native', raw, {
            headers: {
              'x-width': String(width),
              'x-height': String(height),
            },
          }));
      if (dto?.corners?.length === 4) {
        return {
          corners: dto.corners as Quad,
          confidence: dto.confidence,
        };
      }
    } catch {
      // Fall back cleanly to WASM or TS implementation below.
    }
  }

  if (wasmExports) {
    const ptr = copyIntoWasm(wasmExports, raw);
    try {
      const status = wasmExports.detect_corners_rgba(ptr, width, height);
      if (status >= 0) {
        const res = takeWasmResultBytes(wasmExports);
        if (res.data.byteLength === 32) {
          const dv = new DataView(res.data.buffer, res.data.byteOffset, 32);
          const corners: Quad = [
            { x: dv.getFloat32(0, true), y: dv.getFloat32(4, true) },
            { x: dv.getFloat32(8, true), y: dv.getFloat32(12, true) },
            { x: dv.getFloat32(16, true), y: dv.getFloat32(20, true) },
            { x: dv.getFloat32(24, true), y: dv.getFloat32(28, true) },
          ];
          return {
            corners,
            confidence: status === 1 ? 'detected' : 'fallback',
          };
        }
      } else {
        wasmExports.free_result();
      }
    } finally {
      wasmExports.dealloc(ptr, raw.byteLength);
    }
  }

  return detectDocumentCorners(rgba, width, height);
}

async function runWorkerWithSourceCache<T>(
  op: 'processPage' | 'filterPreviews',
  raw: Uint8Array,
  sourceKey: string | undefined,
  extra: Record<string, unknown>,
): Promise<T | null> {
  if (activeKind !== 'rust-wasm' || !worker || !workerReady) return null;

  const attempt = async (sendBytes: boolean): Promise<T> => {
    const copy = sendBytes ? raw.slice() : null;
    if (copy && sourceKey) markWorkerSourceKnown(sourceKey);
    return callWorker<T>(
      {
        op,
        sourceKey,
        buffer: copy ? copy.buffer : null,
        ...extra,
      },
      copy ? [copy.buffer] : [],
    );
  };

  try {
    return await attempt(!isWorkerSourceKnown(sourceKey));
  } catch (err) {
    if (err instanceof Error && err.message === 'SOURCE_CACHE_MISS') {
      forgetWorkerSource(sourceKey);
      return await attempt(true);
    }
    throw err;
  }
}

export async function processPageAccelerated(
  srcRgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  quad: Quad,
  maxDim: number,
  preset: FilterPreset,
  adj: Adjustments,
  rotation: Rotation,
  sourceKey?: string,
): Promise<{ data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number }> {
  await initRustEngine();
  const raw = new Uint8Array(srcRgba.buffer, srcRgba.byteOffset, srcRgba.byteLength);

  if (activeKind === 'rust-wasm' && worker && workerReady) {
    try {
      const res = await runWorkerWithSourceCache<{ width: number; height: number; buffer: ArrayBuffer }>(
        'processPage',
        raw,
        sourceKey,
        { srcW, srcH, quad, maxDim, preset, adj, rotation },
      );
      if (res && res.buffer) {
        return {
          data: new Uint8ClampedArray(res.buffer),
          width: res.width,
          height: res.height,
        };
      }
    } catch {
      // Fall back cleanly if Worker crashes or rejects.
    }
  }

  const tauri = getTauriInternals();
  if (activeKind === 'rust-native' && tauri) {
    try {
      const params = {
        srcW,
        srcH,
        quad,
        maxDim,
        preset,
        adj,
        rotation,
      };
      const resp = await (isAndroidUserAgent()
        ? tauri.invoke('process_page_native', {
            payloadB64: uint8ToBase64(raw),
            params,
          })
        : tauri.invoke('process_page_native', raw, {
            headers: {
              'x-params': JSON.stringify(params),
            },
          }));
      const packed = toUint8ArrayResponse(resp);
      if (packed.byteLength >= 8) {
        const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
        const outW = dv.getUint32(0, true);
        const outH = dv.getUint32(4, true);
        const rgbaOut = new Uint8ClampedArray(packed.subarray(8));
        if (rgbaOut.byteLength === outW * outH * 4) {
          return { data: rgbaOut, width: outW, height: outH };
        }
      }
    } catch {
      // Fall back to WASM or TypeScript pipeline on IPC error.
    }
  }

  if (wasmExports) {
    const ptr = copyIntoWasm(wasmExports, raw);
    try {
      const ok = wasmExports.process_page_rgba(
        ptr,
        srcW,
        srcH,
        quad[0].x,
        quad[0].y,
        quad[1].x,
        quad[1].y,
        quad[2].x,
        quad[2].y,
        quad[3].x,
        quad[3].y,
        maxDim,
        PRESET_TO_CODE[preset],
        adj.brightness,
        adj.contrast,
        adj.sharpness,
        rotation,
      );
      if (ok === 1) {
        const res = takeWasmResultBytes(wasmExports);
        return {
          data: new Uint8ClampedArray(res.data),
          width: res.width,
          height: res.height,
        };
      }
      wasmExports.free_result();
    } finally {
      wasmExports.dealloc(ptr, raw.byteLength);
    }
  }

  const dims = computeOutputDimensions(srcW, srcH, quad, maxDim);
  const warped = warpPerspective(srcRgba, srcW, srcH, quad, dims.width, dims.height);
  const filtered = applyFilterPipeline(warped, dims.width, dims.height, preset, adj);
  return rotateRgba(filtered, dims.width, dims.height, rotation);
}

/**
 * Generates all 9 filter preset thumbnails from a single warp+rotation pass inside the Worker when available.
 */
export async function generateFilterPreviewsAccelerated(
  srcRgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  quad: Quad,
  rotation: Rotation,
  maxDim: number,
  sourceKey?: string,
): Promise<{ width: number; height: number; frames: Map<FilterPreset, Uint8ClampedArray<ArrayBuffer>> }> {
  await initRustEngine();
  const raw = new Uint8Array(srcRgba.buffer, srcRgba.byteOffset, srcRgba.byteLength);
  const frames = new Map<FilterPreset, Uint8ClampedArray<ArrayBuffer>>();

  if (activeKind === 'rust-wasm' && worker && workerReady) {
    try {
      const res = await runWorkerWithSourceCache<{
        width: number;
        height: number;
        frames: Array<{ preset: FilterPreset; buffer: ArrayBuffer }>;
      }>('filterPreviews', raw, sourceKey, { srcW, srcH, quad, rotation, maxDim });
      if (res && Array.isArray(res.frames)) {
        for (const entry of res.frames) {
          frames.set(entry.preset, new Uint8ClampedArray(entry.buffer));
        }
        return { width: res.width, height: res.height, frames };
      }
    } catch {
      // Fall through cleanly below.
    }
  }

  if (wasmExports && typeof wasmExports.warp_rotate_rgba === 'function') {
    const srcPtr = copyIntoWasm(wasmExports, raw);
    let base: { data: Uint8Array; width: number; height: number } | null = null;
    try {
      const ok = wasmExports.warp_rotate_rgba(
        srcPtr,
        srcW,
        srcH,
        quad[0].x,
        quad[0].y,
        quad[1].x,
        quad[1].y,
        quad[2].x,
        quad[2].y,
        quad[3].x,
        quad[3].y,
        maxDim,
        rotation,
      );
      if (ok === 1) {
        base = takeWasmResultBytes(wasmExports);
      } else {
        wasmExports.free_result();
      }
    } finally {
      wasmExports.dealloc(srcPtr, raw.byteLength);
    }

    if (base && base.data.byteLength > 0) {
      const workPtr = wasmExports.alloc(base.data.byteLength);
      if (workPtr) {
        try {
          for (const meta of FILTER_META) {
            if (meta.id === 'original') {
              frames.set(meta.id, new Uint8ClampedArray(base.data));
              continue;
            }
            new Uint8Array(wasmExports.memory.buffer, workPtr, base.data.byteLength).set(base.data);
            const ok = wasmExports.apply_preset_rgba(
              workPtr,
              base.width,
              base.height,
              PRESET_TO_CODE[meta.id],
            );
            if (ok === 1) {
              frames.set(
                meta.id,
                new Uint8ClampedArray(
                  new Uint8Array(wasmExports.memory.buffer, workPtr, base.data.byteLength),
                ),
              );
            }
          }
          if (frames.size === FILTER_META.length) {
            return { width: base.width, height: base.height, frames };
          }
        } finally {
          wasmExports.dealloc(workPtr, base.data.byteLength);
        }
      }
    }
  }

  const dims = computeOutputDimensions(srcW, srcH, quad, maxDim);
  const warped = warpPerspective(srcRgba, srcW, srcH, quad, dims.width, dims.height);
  const base = rotateRgba(warped, dims.width, dims.height, rotation);
  for (const meta of FILTER_META) {
    const styled =
      meta.id === 'original'
        ? base.data
        : applyFilterPipeline(base.data, base.width, base.height, meta.id, DEFAULT_ADJUSTMENTS);
    frames.set(meta.id, styled);
  }
  return { width: base.width, height: base.height, frames };
}

export function packPdfPagesBinary(pages: RenderedPdfPage[], options: PdfExportOptions): Uint8Array {
  let totalSize = 8;
  for (const page of pages) {
    totalSize += 12 + page.jpegBytes.byteLength;
  }
  const pack = new Uint8Array(totalSize);
  const dv = new DataView(pack.buffer);
  dv.setUint32(0, pages.length, true);
  dv.setUint8(4, PAGE_SIZE_CODE[options.pageSize]);
  dv.setUint8(5, ORIENTATION_CODE[options.orientation]);
  dv.setUint16(6, Math.max(0, options.marginPt), true);

  let offset = 8;
  for (const page of pages) {
    dv.setUint32(offset, page.pixelWidth, true);
    dv.setUint32(offset + 4, page.pixelHeight, true);
    dv.setUint32(offset + 8, page.jpegBytes.byteLength, true);
    offset += 12;
    pack.set(page.jpegBytes, offset);
    offset += page.jpegBytes.byteLength;
  }
  return pack;
}

export async function exportPagesToPdfAccelerated(
  pages: RenderedPdfPage[],
  options: PdfExportOptions,
): Promise<Uint8Array> {
  if (pages.length === 0) {
    throw new Error('No pages to export to PDF.');
  }
  await initRustEngine();
  const pack = packPdfPagesBinary(pages, options);

  if (activeKind === 'rust-wasm' && worker && workerReady) {
    try {
      const copy = pack.slice();
      const res = await callWorker<{ buffer: ArrayBuffer }>(
        { op: 'exportPdf', packBuffer: copy.buffer },
        [copy.buffer],
      );
      if (res?.buffer && res.buffer.byteLength > 16) {
        return new Uint8Array(res.buffer);
      }
    } catch {
      // Fall back cleanly below.
    }
  }

  const tauri = getTauriInternals();
  if (activeKind === 'rust-native' && tauri) {
    try {
      const resp = await (isAndroidUserAgent()
        ? tauri.invoke('export_pdf_native', { payloadB64: uint8ToBase64(pack) })
        : tauri.invoke('export_pdf_native', pack));
      const pdf = toUint8ArrayResponse(resp);
      if (pdf.byteLength > 16) return pdf;
    } catch {
      // Fall back to WASM or TS PDF exporter.
    }
  }

  if (wasmExports) {
    const ptr = copyIntoWasm(wasmExports, pack);
    try {
      const ok = wasmExports.export_pdf_pack(ptr, pack.byteLength);
      if (ok === 1) {
        const res = takeWasmResultBytes(wasmExports);
        if (res.data.byteLength > 16) {
          return res.data;
        }
      } else {
        wasmExports.free_result();
      }
    } finally {
      wasmExports.dealloc(ptr, pack.byteLength);
    }
  }

  return exportPagesToPdf(pages, options);
}

function normalizeNativeSaveResult(raw: unknown): NativeSaveResult | null {
  if (typeof raw === 'string') {
    return { status: 'saved', location: raw };
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as { status?: unknown; location?: unknown };
    if (rec.status === 'cancelled') {
      return { status: 'cancelled', location: '' };
    }
    if (typeof rec.location === 'string') {
      return { status: 'saved', location: rec.location };
    }
  }
  return null;
}

export async function saveExportFileNative(
  bytes: Uint8Array,
  filename: string,
  mode: NativeSaveMode = 'pick',
): Promise<NativeSaveResult | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  const raw = await (isAndroidUserAgent()
    ? tauri.invoke<unknown>('save_export_file_native', {
        payloadB64: uint8ToBase64(bytes),
        filename,
        mode,
      })
    : tauri.invoke<unknown>('save_export_file_native', bytes, {
        headers: {
          'x-filename': filename,
          'x-save-mode': mode,
        },
      }));
  return normalizeNativeSaveResult(raw);
}

export async function openExternalUrlNative(url: string): Promise<boolean> {
  const tauri = getTauriInternals();
  if (!tauri) return false;
  await tauri.invoke('open_external_url_native', { url });
  return true;
}
